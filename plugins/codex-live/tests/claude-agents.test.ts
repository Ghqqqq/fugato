import { test, expect } from 'claude-code/testing';
import type { AgentInfo, EngineInterface, SessionMessage, ToolUseSummary } from 'claude-code';
import type { CodexLiveLine, CodexLiveState } from '../types';
import { createPoller } from '../hooks/poll';
import { boundState, clearFinished, glyph, jobLifecycle, liveLine, providerLabel, runtimeLabel, sessionId,
  validView, visibleJobs } from '../hooks/model';
import { feedLines, footerLayout, selectedJob, sessionFooter } from '../hooks/layout';

const epoch = Date.parse('2026-11-05T08:00:00Z');
const iso = (ms: number) => new Date(ms).toISOString();
const agent = (id: string, fields: Partial<AgentInfo> = {}): AgentInfo => ({
  id, description: `Review ${id}`, type: 'Explore', kind: 'local_agent', status: 'running', taskStatus: 'running',
  label: `Review ${id}`, startTime: epoch - 30000, cwd: '/project', model: 'claude-example', effort: 'high',
  tokenCount: 0, tokenSamples: [], hasRow: true, ...fields,
});
const row = (uuid: string, role: SessionMessage['role'], text: string, toolUses: ToolUseSummary[] = []): SessionMessage =>
  ({ uuid, role, text, toolUses });
type Range = { agentId: string; last?: number; after?: string };

// Only the two read APIs and the existing pane machinery are available.
// All messages, tools, workers and session transitions here are invented.
function fixture() {
  const f = {
    now: epoch, session: 'session-a', shown: false, placed: true, opens: 0, lists: 0, writes: 0,
    state: { jobs: [], selectedId: null, nowMs: 0 } as CodexLiveState, line: null as CodexLiveLine | null,
    agents: [] as AgentInfo[], rows: [] as SessionMessage[], calls: [] as Range[], logs: [] as string[],
    listError: false, readError: '', files: new Map<string, string>(),
  };
  const engine = {
    env: { get: async (key: string) => key === 'HOME' ? '/home' : undefined },
    clock: { now: async () => f.now },
    ui: {
      panes: async () => [{ id: 'fugato-live', isShown: f.shown, isPlaced: f.placed }],
      open: async () => { f.opens++; f.shown = true; },
      status: (message: string) => { if (message) f.logs.push(message); },
      log: (message: string) => { f.logs.push(message); }, invalidate: () => {},
    },
    agent: { list: async () => {
      f.lists++;
      if (f.listError) throw new Error('private agent error');
      return f.agents;
    } },
    session: {
      id: async () => f.session,
      messages: async (range: Range) => {
        f.calls.push(range);
        if (f.readError === 'deny') return { deny: 'private reason' };
        if (f.readError === 'throw') throw new Error('private message error');
        return range.last ? f.rows.slice(-range.last) : f.rows.slice(f.rows.findIndex(r => r.uuid === range.after) + 1);
      },
    },
    state: {
      get: async ({ key }: { key: string }) => ({ version: f.writes,
        value: key === 'view' ? f.state : key === 'line' ? f.line : undefined }),
      set: async ({ key }: { key: string }, value: unknown) => {
        if (key === 'view') f.state = JSON.parse(JSON.stringify(value));
        if (key === 'line') f.line = value as CodexLiveLine | null;
        return { isSet: true, version: ++f.writes };
      },
    },
    fs: {
      exists: async () => false,
      list: async (dir: string) => {
        const files = [...f.files.keys()].filter(file => file.startsWith(`${dir}/`));
        if (!files.length) throw new Error('ENOENT');
        return files.map(path => ({ name: path.slice(dir.length + 1), kind: 'file' }));
      },
      stat: async (file: string) => ({ size: f.files.get(file)?.length ?? 0, mtimeMs: 1 }),
      read: async (file: string) => f.files.get(file),
    },
  };
  const reload = () => createPoller(engine as unknown as EngineInterface, { includeClaudeAgents: true });
  const poll = reload();
  const worker = (id: string, name: string, backend = 'codex', status = 'running') => {
    const jobFile = `/jobs/${id}.json`, createdAt = iso(epoch - 1000);
    f.files.set(`/home/.claude/codex-isolated/duet/sessions/${f.session}/${id}.json`,
      JSON.stringify({ v: 1, jobId: id, jobFile, name, createdAt, summary: 'Index pages' }));
    f.files.set(jobFile, JSON.stringify({ id, status, backend, threadId: id, agentName: name, createdAt,
      ...(status === 'failed' ? { completedAt: iso(epoch) } : {}) }));
  };
  return Object.assign(f, { engine, reload, worker, poll: () => poll(true),
    find: (id: string) => f.state.jobs.find(job => job.agentId === id)! });
}

test('Claude identities, progress and lifecycle share the pane without opening it', async () => {
  const f = fixture();
  f.agents = [
    agent('one', { name: 'Lin', label: 'Inspecting\nindices', effort: 42 }),
    agent('one'), agent('two', { parentId: 'one', status: 'pending' }),
    agent('wait', { status: 'waiting' }), agent('rest', { status: 'idle', kind: 'in_process_teammate' }),
    agent('past', { status: 'failed' }), agent('k', { status: 'killed' }),
    agent('adapter', { type: 'fugato:codex-native' }), agent('other', { type: 'fugato:future' }),
  ];
  await f.poll();
  expect(f.opens).toBe(0);
  expect(f.calls.length).toBe(0);
  expect(f.state.jobs.length).toBe(6);
  const one = f.find('one'), two = f.find('two');
  expect([one.backend, one.id, one.agentName, one.label, one.role, one.currentOperation]).toEqual(
    ['claude', 'claude:agent:one', 'Lin', 'Review one', 'Explore', 'Inspecting indices']);
  expect([one.model, one.effort, one.cwd, one.createdAt, one.startedAt]).toEqual(
    ['claude-example', '42', '/project', iso(epoch - 30000), iso(epoch - 30000)]);
  expect([two.parentId, two.agentName, two.status, two.active, two.currentOperation]).toEqual(['one', undefined, 'queued', true, '']);
  expect(f.find('wait').currentOperation).toContain('background work');
  expect([f.find('wait').active, f.find('wait').question, glyph(f.find('wait'))]).toEqual([true, null, '●']);
  expect(jobLifecycle(f.find('rest'))).toEqual({ status: 'idle', active: false, finished: false });
  expect([f.find('k').status, f.find('k').finished, f.find('past').finished]).toEqual(['cancelled', true, true]);
  expect(f.state.recentEndedIds).toEqual([]);
  expect(f.line).toBe(null);
  expect(f.state.autoOpenedJobIds).toEqual([]);
  expect([providerLabel(one.backend), runtimeLabel(one.backend)]).toEqual(['Anthropic Claude', 'Claude']);
  expect(validView(f.state)).toBe(true);
  expect(validView({ ...f.state, jobs: [{ ...one, parentId: 4 }] })).toBe(false);
  expect(validView({ ...f.state, jobs: [{ ...one, agentId: '' }] })).toBe(false);
  expect(validView({ ...f.state, jobs: [{ ...one, claudeCursor: { after: 'a' } }] })).toBe(false);
});

test('a watched failure alerts until shown, then a resumed row can end and be cleared again', async () => {
  const f = fixture();
  const a = agent('index', { name: 'Pat' });
  f.agents = [a];
  await f.poll();
  const id = f.state.selectedId!;
  a.status = 'failed'; f.now += 1000;
  await f.poll();
  expect(f.line?.alerts).toEqual([{ text: 'Pat failed', color: 'error' }]);
  expect(f.find('index').completedAt).toBe(iso(f.now));
  expect(f.state.firstEndedAtMs?.[id]).toBe(f.now);
  f.now += 180000;
  await f.reload()(true);
  expect(f.line?.alerts.length).toBe(1);
  expect(f.state.recentEndedIds).toEqual([id]);
  f.shown = true;
  await f.poll();
  expect(f.line).toBe(null);
  f.shown = false;
  a.status = 'running'; f.now += 1000;
  await f.poll();
  expect(f.state.selectedId).toBe(id);
  expect(f.state.jobs.length).toBe(1);
  expect([f.find('index').active, f.find('index').completedAt, f.state.firstEndedAtMs?.[id]]).toEqual([true, '', undefined]);
  expect(f.state.recentEndedIds).toEqual([]);
  a.status = 'completed'; f.now += 1000;
  await f.poll();
  expect(f.find('index').completedAt).toBe(iso(f.now));
  expect(f.state.recentEndedIds).toEqual([id]);
  f.state = clearFinished(f.state, f.now);
  expect(visibleJobs(f.state)).toEqual([]);
  await f.reload()(true);
  expect(f.state.jobs).toEqual([]);
  a.status = 'running'; f.now += 1000;
  await f.poll();
  expect(f.state.selectedId).toBe(id);
  expect(f.state.hiddenJobIds).toEqual([]);
  a.status = 'killed'; f.now += 1000;
  await f.poll();
  expect(visibleJobs(f.state)[0]?.status).toBe('cancelled');
  expect(f.logs).toEqual([]);
  expect(f.opens).toBe(0);
});

test('a lost agent keeps its last view and a neutral end through reload, until the session changes', async () => {
  const f = fixture();
  f.shown = true;
  f.agents = [agent('lost'), agent('known', { status: 'completed' })];
  f.rows = [row('a', 'user', 'Map the orchard'), row('b', 'assistant', 'Found three trees')];
  await f.poll();
  const id = f.state.selectedId!;
  f.agents = []; f.now += 4000;
  await f.poll();
  const stopped = f.find('lost');
  expect([stopped.id, stopped.status, stopped.active, stopped.finished, stopped.completedAt]).toEqual(
    [id, 'stopped', false, true, iso(f.now)]);
  expect(stopped.events[0]?.body).toBe('Found three trees');
  expect(f.find('known').status).toBe('completed');
  f.now += 7000;
  await f.reload()(true);
  expect(f.find('lost').completedAt).toBe(iso(epoch + 4000));
  expect(f.state.selectedId).toBe(id);
  expect(f.calls.length).toBe(1);
  f.session = 'session-after-clear';
  await f.poll();
  expect(f.state.jobs).toEqual([]);
  expect(f.state.selectedId).toBe(null);
  expect(JSON.stringify(f.state).includes('orchard')).toBe(false);
  expect(f.logs).toEqual([]);
});

test('only the shown selection reads messages, refreshing the streaming tail and late results once a poll', async () => {
  const f = fixture();
  f.agents = [agent('apple'), agent('pear')];
  f.rows = [row('p', 'user', 'List\n\x1b[31mfruit'), row('a', 'assistant', 'Counting')];
  await f.poll();
  f.shown = true; f.placed = false;
  await f.poll();
  expect(f.calls).toEqual([]);
  f.placed = true;
  await f.poll();
  expect(f.calls).toEqual([{ agentId: 'pear', last: 200 }]);
  expect(f.find('pear').prompt).toBe('List\nfruit');
  f.rows[1]!.text = 'Counting pears';
  f.rows.push(row('tool', 'assistant', '', [{ tool_use_id: 'run', tool: 'Bash', input: { command: 'count pears' } }]));
  await f.poll();
  expect(f.calls[1]).toEqual({ agentId: 'pear', after: 'p' });
  expect(f.find('pear').events.map(e => e.body ?? e.command)).toEqual(['Counting pears', 'count pears']);
  const pending = f.find('pear').events[1]!;
  expect(pending.lifecycle).toBe('started');
  f.rows.push(row('extra', 'assistant', 'Inspecting baskets'));
  await f.poll();
  f.rows.push({ ...row('result', 'user', ''), toolResults: [
    { tool_use_id: 'run', isError: true, text: 'Exit code 7\n\x1b[0mno pears' },
  ] });
  await f.poll();
  expect(f.calls[3]).toEqual({ agentId: 'pear', after: 'a' });
  const finished = f.find('pear').events[1]!;
  expect([finished.seq, finished.lifecycle, finished.status, finished.exitCode, finished.text]).toEqual(
    [pending.seq, 'completed', 'failed', 7, 'Exit code 7 no pears']);
  expect(f.find('pear').toolUses).toBe(1);
  expect(f.find('pear').events.length).toBe(3);
  const feed = feedLines(selectedJob(f.state)!, f.now, 100).flatMap(line => line.spans.map(span => span.text)).join('');
  expect(feed).toContain('exit 7');
  expect(feed).toContain('Counting pears');
  f.shown = false;
  await f.poll();
  expect(f.calls.length).toBe(4);
  f.state.selectedId = f.find('apple').id;
  f.shown = true;
  f.rows = [row('fresh', 'user', 'Sort apples')];
  await f.poll();
  expect(f.calls[4]).toEqual({ agentId: 'apple', last: 200 });
  expect(f.find('pear').events).toEqual([]);
  expect(f.find('pear').claudeCursor).toBe(undefined);
  expect(f.find('apple').prompt).toBe('Sort apples');
  expect(f.logs).toEqual([]);
});

test('tool summaries, follow-ups, plans and results are bounded display data', async () => {
  const f = fixture();
  f.shown = true; f.agents = [agent('tree')];
  const use = (tool: string, input: Record<string, unknown>, extra = {}): ToolUseSummary =>
    ({ tool, input, tool_use_id: tool, text: 'ok', ...extra });
  f.rows = [row('a', 'user', 'Check leaves'), row('b', 'assistant', '', [
    use('Bash', { command: 'ls' }, { result: { exitCode: 0 }, text: 'a'.repeat(1500) }),
    use('Edit', { file_path: '/project/tree', new_string: 'private change' }),
    use('Read', { file_path: '/project/leaf' }), use('Grep', { pattern: 'oak' }), use('Glob', { pattern: '*.md' }),
    use('WebSearch', { query: 'birch' }), use('mcp__garden__water', { password: 'private argument' }),
    use('Agent', { description: 'Count saplings', prompt: 'private brief' }, { durationMs: 3000 }),
    use('Mystery', {}, { isError: true }), use('TodoWrite', { todos: [
      { content: 'Count', status: 'completed' }, { content: 'Plant', status: 'in_progress' },
    ] }),
  ]), row('c', 'user', 'Now count flowers'), row('d', 'assistant', 'There are four.')];
  await f.poll();
  const job = f.find('tree'), events = job.events;
  expect(events.map(event => event.type)).toEqual(['commandExecution', 'fileChange', 'dynamicToolCall', 'dynamicToolCall',
    'dynamicToolCall', 'dynamicToolCall', 'mcpToolCall', 'dynamicToolCall', 'dynamicToolCall', 'plan', 'agentMessage', 'agentMessage']);
  expect([events[0]?.exitCode, events[0]?.text?.length, events[1]?.path]).toEqual([0, 300, '/project/tree']);
  expect(events.slice(2, 9).map(e => e.tool)).toEqual(['Read /project/leaf', 'Grep oak', 'Glob *.md', 'WebSearch birch',
    'water', 'Agent Count saplings', 'Mystery']);
  expect([events[6]?.server, events[7]?.durationMs, events[8]?.status]).toEqual(['garden', 3000, 'failed']);
  expect(events[9]?.statuses).toEqual(['completed', 'inProgress']);
  expect(events[10]?.body).toContain('Now count flowers');
  expect(JSON.stringify(f.state).includes('private')).toBe(false);
});

test('missing, denied, rejected and partial reads never publish a warning or private reason', async () => {
  const f = fixture();
  const api = f.engine.agent;
  Reflect.deleteProperty(f.engine, 'agent');
  f.shown = true;
  await f.poll();
  expect(f.state.jobs).toEqual([]);
  Object.assign(f.engine, { agent: api });
  f.agents = [agent('book')];
  f.rows = [row('p', 'user', 'Pick a page'), row('a', 'assistant', 'Opening')];
  await f.poll();
  f.listError = true;
  await f.poll();
  expect(f.find('book').active).toBe(true);
  expect(f.calls.length).toBe(1);
  f.listError = false;
  f.readError = 'deny';
  await f.poll();
  f.readError = 'throw';
  await f.poll();
  expect(f.calls[2]).toEqual({ agentId: 'book', last: 200 });
  f.readError = '';
  f.rows = [{ role: 'user', text: 'private unqualified row', toolUses: [] }];
  await f.poll();
  Reflect.deleteProperty(f.engine.session, 'messages');
  await f.poll();
  expect(f.find('book').events[0]?.body).toBe('Opening');
  expect(JSON.stringify(f.state).includes('private')).toBe(false);
  expect(f.logs).toEqual([]);
});

test('native workers are listed once and only the calm line yields to hasRow', async () => {
  const f = fixture();
  f.worker('same', 'Ada');
  f.worker('gemini', 'Max', 'antigravity');
  f.worker('shell', 'Bo');
  f.worker('bad', 'Jo', 'codex', 'failed');
  f.agents = [
    agent('same', { name: 'Bo' }),
    agent('codex', { type: 'fugato:codex-native', name: 'Ada' }),
    agent('google', { type: 'fugato:gemini-native', name: 'Max' }),
    agent('old', { type: 'fugato:codex-worker', name: 'Jo' }),
    agent('headless', { type: 'fugato:other', name: 'Bo', hasRow: false }),
  ];
  await f.poll();
  expect(f.opens).toBe(1);
  expect(f.state.jobs.length).toBe(5);
  expect(new Set(f.state.jobs.map(sessionId)).size).toBe(5);
  expect(f.find('same').id).toBe('claude:agent:same');
  expect(f.state.jobs.filter(job => job.backend === 'claude').length).toBe(1);
  f.shown = false;
  await f.poll();
  expect(f.line?.working?.names).toEqual(['Bo']);
  expect(f.line?.alerts).toEqual([{ text: 'Jo failed', color: 'error' }]);
  for (const a of f.agents) Reflect.deleteProperty(a, 'hasRow');
  await f.poll();
  expect(f.line?.working?.names.slice().sort()).toEqual(['Ada', 'Bo', 'Max']);
  expect(f.line?.alerts.length).toBe(1);
  const worker = f.state.jobs.find(job => job.id === 'same')!;
  const question = { ...worker, status: 'waiting', question: { text: 'Which file?', options: [] } };
  expect(liveLine({ jobs: [question] }, epoch, false, new Set(['Ada']))).toBe(null);
  expect(liveLine({ jobs: [question] }, epoch)?.waiting).toEqual(['Ada asks Claude']);
  expect(liveLine({ jobs: [{ ...worker, status: 'blocked' }] }, epoch, false, new Set(['Ada']))?.alerts[0]?.text)
    .toBe('Ada blocked');
});

test('per-model usage replaces sampled totals in both footers and never adds context as usage', async () => {
  const f = fixture();
  const usage = (model: string, output_tokens: number) => ({ model, input_tokens: 10, cache_read_input_tokens: 20,
    cache_creation_input_tokens: 30, output_tokens });
  const a = agent('index', { tokenCount: 9100, usage: [usage('one', 4), usage('two', 6)] });
  f.agents = [a];
  await f.poll();
  const id = f.state.selectedId!;
  const entries = () => Object.values(f.state.usageByJob!);
  expect(entries().map(e => [e.backend, e.model, e.sessionId, e.usage.totalTokens])).toEqual(
    [['claude', 'one', id, 64], ['claude', 'two', id, 66]]);
  expect(entries()[0]?.usage).toEqual({ inputTokens: 60, cachedInputTokens: 20, outputTokens: 4, totalTokens: 64 });
  expect(footerLayout(selectedJob(f.state)!, f.state, 120, true, 0).right).toMatch(/(?:^| · )130 tokens in all$/);
  expect(sessionFooter(f.state, 120).right).toContain('130 tokens');
  const writes = f.writes;
  for (let i = 1; i <= 4; i++) {
    f.now += 1000;
    a.tokenCount++; a.usage![1]!.output_tokens++;
    await f.poll();
  }
  expect(f.writes).toBe(writes);
  f.now += 1000;
  await f.poll();
  expect(f.writes).toBe(writes + 1);
  expect(f.find('index').tokenCount).toBe(9104);
  expect(sessionFooter(f.state, 120).right).toContain('134 tokens');
  a.usage = [usage('two', 19)];
  a.status = 'completed';
  f.now += 1000;
  await f.poll();
  expect(entries().length).toBe(1);
  expect(entries()[0]?.usage.totalTokens).toBe(79);
  await f.reload()(true);
  expect(footerLayout(selectedJob(f.state)!, f.state, 120, true, 0).right).toMatch(/(?:^| · )79 tokens in all$/);
  f.session = 'fresh'; f.agents = [];
  await f.poll();
  expect(f.state.usageByJob).toBe(undefined);
});

test('an unchanged poll with no agents only lists them once and makes no publication', async () => {
  const f = fixture();
  await f.poll();
  const writes = f.writes;
  f.now += 5000;
  await f.poll();
  expect(f.lists).toBe(2);
  expect(f.writes).toBe(writes);
  expect(f.calls).toEqual([]);
  expect(f.logs).toEqual([]);
});

test('two hundred agents share the existing retention, feed, selection and state bounds', async () => {
  const f = fixture();
  f.agents = Array.from({ length: 200 }, (_, i) => agent(String(i), {
    startTime: epoch - 200000 + i, description: 'Check plots '.repeat(100), cwd: '/plots'.repeat(170),
    usage: [{ model: 'garden', input_tokens: 9, cache_read_input_tokens: 2, cache_creation_input_tokens: 3, output_tokens: 6 }],
  }));
  f.shown = true;
  f.rows = Array.from({ length: 220 }, (_, i) => row(String(i), 'assistant', 'x'.repeat(5000)));
  await f.poll();
  expect(f.state.jobs.length).toBe(200);
  expect(f.calls.length).toBe(1);
  expect(f.find('199').events.length).toBe(200);
  expect(f.state.jobs.filter(job => job.events.length).length).toBe(1);
  expect(JSON.stringify(f.state).length < 900000).toBe(true);
  expect(validView(boundState(f.state))).toBe(true);
  f.state.selectedId = f.find('0').id;
  f.shown = false;
  f.now += 5000;
  f.agents.forEach(a => { a.status = 'completed'; });
  await f.poll();
  expect(f.state.jobs.length).toBe(21);
  expect(f.state.selectedId).toBe('claude:agent:0');
  expect(f.state.seenJobIds?.length).toBe(21);
  expect(Object.keys(f.state.usageByJob!).length).toBe(200);
  await f.reload()(true);
  expect(f.state.jobs.length).toBe(21);
  f.state = clearFinished(f.state, f.now);
  await f.poll();
  expect(f.state.jobs).toEqual([]);
  expect(f.state.selectedId).toBe(null);
  expect(f.logs).toEqual([]);
});

test('a watched failure among older agents still has a row when the user follows its alert', async () => {
  const f = fixture();
  f.agents = Array.from({ length: 25 }, (_, i) => agent(String(i), { startTime: epoch - 10000 + i }));
  await f.poll();
  f.agents[0]!.status = 'failed';
  f.now += 1000;
  await f.poll();
  expect(f.line?.alerts[0]?.text).toBe('Review 0 failed');
  f.shown = true;
  await f.poll();
  expect(f.state.recentEndedIds).toContain(f.find('0').id);
  expect(f.state.jobs.length).toBe(25);
  f.now += 120001;
  await f.poll();
  expect(f.state.jobs.length).toBe(24);
});

test('a late answer attached to the original call corrects the same event through reload', async () => {
  const f = fixture();
  f.agents = [agent('book')]; f.shown = true;
  const task: ToolUseSummary = { tool_use_id: 'page', tool: 'Read', input: { file_path: 'notes' } };
  f.rows = [row('p', 'user', 'Read notes'), row('a', 'assistant', '', [task]), row('b', 'assistant', 'Opening notes')];
  await f.poll();
  const before = f.find('book').events[0]!;
  expect(before.lifecycle).toBe('started');
  task.text = 'Page one';
  await f.reload()(true);
  expect(f.calls[1]).toEqual({ agentId: 'book', after: 'p' });
  const updated = f.find('book');
  expect([updated.events.length, updated.toolUses]).toEqual([2, 1]);
  expect([updated.events[0]?.seq, updated.events[0]?.text, updated.events[0]?.status]).toEqual(
    [before.seq, 'Page one', 'completed']);
  await f.poll();
  expect(f.calls[2]).toEqual({ agentId: 'book', after: 'a' });
  expect(f.find('book').events).toEqual(updated.events);
});
