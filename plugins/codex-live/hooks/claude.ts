import type { AgentInfo, EngineInterface, SessionMessage, ToolResultSummary, ToolUseSummary } from 'claude-code';
import type { CodexLiveEvent, CodexLiveJob, CodexLiveState, CodexLiveUsageEntry } from '../types';
import { CLAUDE_AGENT_PREFIX, clean, cleanBody, jobLifecycle, jobSummary, usageView } from './model';
import { limitChars } from './text';

const short = (value: unknown, length = 100) => limitChars(clean(value), length);
const count = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
const identity = (id: unknown): id is string =>
  typeof id === 'string' && id.length > 0 && id.length <= 180 && clean(id) === id;
const statuses = ['pending', 'running', 'waiting', 'idle', 'completed', 'failed', 'killed'];

// Claude's input counter excludes both kinds of cache traffic. In the pane
// input includes them, and cachedInputTokens is the subset served from cache.
function usageEntries(agent: AgentInfo, sessionId: string): CodexLiveUsageEntry[] {
  if (!Array.isArray(agent.usage)) return [];
  return agent.usage.flatMap(u => {
    if (!u || !count(u.input_tokens) || !count(u.output_tokens) || !count(u.cache_read_input_tokens) ||
        !count(u.cache_creation_input_tokens)) return [];
    const inputTokens = u.input_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens;
    const usage = usageView({ inputTokens, cachedInputTokens: u.cache_read_input_tokens,
      outputTokens: u.output_tokens, totalTokens: inputTokens + u.output_tokens });
    return usage ? [{ model: short(u.model) || 'unknown', backend: 'claude' as const, sessionId, usage }] : [];
  });
}

function agentView(agent: AgentInfo, previous: CodexLiveJob | undefined, now: number): CodexLiveJob {
  const status = agent.status === 'pending' ? 'queued' : agent.status === 'killed' ? 'cancelled'
    : agent.status === 'waiting' ? 'running' : agent.status;
  const lifecycle = jobLifecycle({ status, completedAt: '' });
  // No engine end timestamp. Don't make a run first discovered in history
  // recent or invent a duration for it. A resumed turn clears the old end.
  const completedAt = lifecycle.finished && previous
    ? previous.finished ? previous.completedAt : new Date(now).toISOString() : '';
  const startedAt = new Date(agent.startTime).toISOString();
  const label = short(agent.description, 1000);
  const progress = short(agent.label, 1000);
  const agentName = short(agent.name);
  return {
    id: CLAUDE_AGENT_PREFIX + agent.id, backend: 'claude', agentId: agent.id,
    ...(identity(agent.parentId) ? { parentId: agent.parentId } : {}), ...(agentName ? { agentName } : {}),
    label, role: short(agent.type), cwd: short(agent.cwd, 1000), model: short(agent.model),
    effort: typeof agent.effort === 'number' ? String(agent.effort) : short(agent.effort, 40),
    ...lifecycle, finalStatus: status, createdAt: startedAt, startedAt, completedAt,
    currentOperation: agent.status === 'waiting' ? 'Waiting for its background work'
      : progress !== label ? limitChars(progress, 60) : '',
    tokenCount: previous?.tokenCount, lastUpdateMs: previous?.lastUpdateMs,
    fast: false, sandbox: '', question: null, fileCount: null, events: [],
    detailsUnavailable: false, detailsLoaded: false, toolUses: previous?.toolUses ?? 0,
  };
}

// A failed listing is not an empty listing. Retain the last view without
// publishing engine errors, which can include material from the conversation.
export async function readClaudeAgents($: EngineInterface, current: CodexLiveState, now: number, enabled: boolean) {
  const previous = new Map(current.jobs.filter(job => job.backend === 'claude').map(job => [job.id, job]));
  const nativeRows = new Set<string>();
  const listed = new Set<string>();
  const usage: Record<string, CodexLiveUsageEntry> = {};
  const jobs: CodexLiveJob[] = [];
  let agents: AgentInfo[] | undefined;
  let incomplete = false;
  try {
    if (enabled) {
      const result = await $.agent.list();
      if (Array.isArray(result)) agents = result;
    }
  } catch { /* Optional on older hosts. */ }
  for (const agent of agents ?? []) {
    if (typeof agent?.type !== 'string') { incomplete = true; continue; }
    if (agent.type.startsWith('fugato:')) {
      if (agent.hasRow === true && typeof agent.name === 'string' && agent.name) nativeRows.add(agent.name);
      continue;
    }
    if (!identity(agent.id) || !statuses.includes(agent.status) || typeof agent.description !== 'string' ||
        !count(agent.startTime) || agent.startTime > 8.64e15) { incomplete = true; continue; }
    if (listed.has(agent.id)) continue;
    listed.add(agent.id);
    const before = previous.get(CLAUDE_AGENT_PREFIX + agent.id);
    const job = agentView(agent, before, now);
    // Freeze counters between samples. A real lifecycle change (including a
    // final reading) is published immediately and never waits on the clock.
    if (!before || before.status !== job.status || now - (before.lastUpdateMs ?? -Infinity) >= 5000) {
      if (count(agent.tokenCount)) job.tokenCount = agent.tokenCount;
      const entries = usageEntries(agent, job.id);
      let changed = job.tokenCount !== before?.tokenCount;
      entries.forEach((entry, i) => {
        // Additional models share the same sessionId. Never add an aggregate
        // job.usage as well: both footers sum these entries directly.
        const key = i ? `claude:usage:${i}:${agent.id}` : job.id;
        usage[key] = entry;
        if (JSON.stringify(current.usageByJob?.[key]) !== JSON.stringify(entry)) changed = true;
      });
      if (changed) job.lastUpdateMs = now;
    }
    jobs.push(job);
  }
  for (const before of previous.values()) {
    if (listed.has(before.agentId!)) continue;
    const job = jobSummary(before);
    if (agents && !incomplete && !job.finished) {
      // Gone between two polls. Nothing here attests to a successful result.
      Object.assign(job, { status: 'stopped', finalStatus: 'stopped', active: false, finished: true,
        completedAt: new Date(now).toISOString(), currentOperation: '' });
    }
    jobs.push(job);
  }
  return { jobs, previous, nativeRows, listed, available: !!agents, usage };
}

// A replacement may have fewer models than the last sample. Remove only
// those surplus entries, preserving any totals outside the retained rows.
export function mergeClaudeUsage(previous: CodexLiveState['usageByJob'], usage: Record<string, CodexLiveUsageEntry>) {
  if (!Object.keys(usage).length) return previous;
  const merged = { ...previous, ...usage };
  for (const [id, entry] of Object.entries(previous ?? {})) {
    if (entry.backend === 'claude' && entry.sessionId && usage[entry.sessionId] && !usage[id]) delete merged[id];
  }
  return merged;
}

const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};

function toolEvent(use: ToolUseSummary, result: ToolResultSummary | undefined, seq: number): CodexLiveEvent {
  const input = object(use.input);
  const raw = result?.result ?? use.result;
  const record = object(raw);
  const name = short(use.tool);
  const output = short(result?.text ?? use.text ?? record.stdout ?? record.stderr ?? raw, 300);
  const done = !!result || use.text !== undefined || use.result !== undefined || use.isError === true;
  const error = result?.isError || use.isError;
  const event: CodexLiveEvent = { seq, type: 'dynamicToolCall', lifecycle: done ? 'completed' : 'started',
    status: error ? 'failed' : done ? 'completed' : 'inProgress',
    ...(output ? { text: output } : {}), ...(count(use.durationMs) ? { durationMs: use.durationMs } : {}) };
  if (name === 'Bash' || name === 'PowerShell') {
    const code = record.exitCode ?? record.exit_code;
    const reported = error && /^Exit code (\d+)\b/i.exec(output);
    const exitCode = count(code) ? code : reported ? Number(reported[1]) : done && !error ? 0 : undefined;
    return { ...event, type: 'commandExecution', command: limitChars(cleanBody(input.command), 2000),
      ...(exitCode ? { status: 'failed' } : {}),
      ...(count(exitCode) ? { exitCode } : {}) };
  }
  if (['Edit', 'Write', 'MultiEdit', 'NotebookEdit'].includes(name)) {
    return { ...event, type: 'fileChange', kind: name, path: short(input.file_path ?? input.notebook_path, 1000) };
  }
  if (name === 'TodoWrite' && Array.isArray(input.todos)) {
    const todos = input.todos.slice(0, 50).map(object);
    return { ...event, type: 'plan', steps: todos.map(todo => short(todo.content, 200)),
      statuses: todos.map(todo => todo.status === 'completed' ? 'completed' : todo.status === 'in_progress' ? 'inProgress' : 'pending') };
  }
  if (name === 'ExitPlanMode' && typeof record.plan === 'string') {
    const steps = cleanBody(record.plan).split('\n').map(clean).filter(Boolean).slice(0, 50);
    return { ...event, type: 'plan', steps: steps.map(step => limitChars(step, 200)) };
  }
  const mcp = /^mcp__(.+?)__(.+)$/.exec(name);
  if (mcp) return { ...event, type: 'mcpToolCall', server: mcp[1], tool: mcp[2] };
  const detail = name === 'Read' ? input.file_path : name === 'Grep' || name === 'Glob' ? input.pattern
    : name === 'WebSearch' ? input.query : name === 'WebFetch' ? input.url
      : name === 'Agent' || name === 'Task' ? input.description ?? input.subagent_type : '';
  return { ...event, tool: [name, short(detail, 200)].filter(Boolean).join(' ') };
}

const MESSAGE_LIMIT = 200;
type Cursor = NonNullable<CodexLiveJob['claudeCursor']>;

// Anchor just before the mutable tail, including the earliest unanswered
// tool. The next read replaces that suffix at its original sequence numbers.
// No raw messages, tool arguments or result objects are cached.
function projectMessages(job: CodexLiveJob, rows: SessionMessage[], cursor?: Cursor): CodexLiveJob {
  const results = new Map<string, ToolResultSummary>();
  for (const row of rows) if (Array.isArray(row.toolResults)) {
    for (const result of row.toolResults) if (result?.tool_use_id) results.set(result.tool_use_id, result);
  }
  let seq = cursor?.seq ?? 0;
  let toolUses = cursor?.toolUses ?? 0;
  let prompt = cursor || rows.length === MESSAGE_LIMIT ? job.prompt : undefined;
  const events = cursor ? job.events.filter(event => event.seq <= seq) : [];
  let stable = true;
  let next = cursor;
  rows.forEach((row, index) => {
    const text = cleanBody(row.text);
    if (!index && !cursor && rows.length < MESSAGE_LIMIT && row.role === 'user' && !row.toolResults?.length) {
      prompt = limitChars(text, 20_000);
    } else if (text.trim()) {
      const body = row.role === 'user' ? `Claude › ${text}` : text;
      events.push({ seq: ++seq, type: 'agentMessage', body: limitChars(body, 4000) });
    }
    if (Array.isArray(row.toolUses)) for (const use of row.toolUses) {
      if (!use || typeof use.tool !== 'string') continue;
      const event = toolEvent(use, results.get(use.tool_use_id), ++seq);
      if (event.lifecycle === 'started') stable = false;
      events.push(event);
      toolUses++;
    }
    if (stable && index < rows.length - 1 && identity(row.uuid)) next = { after: row.uuid, seq, toolUses };
  });
  return { ...job, events: events.slice(-200), prompt, toolUses, detailsLoaded: true, claudeCursor: next };
}

export async function claudeDetails($: EngineInterface, job: CodexLiveJob, previous: CodexLiveJob | undefined, read: boolean) {
  const last = { ...job, events: previous?.events ?? [], prompt: previous?.prompt, claudeCursor: previous?.claudeCursor,
    detailsLoaded: previous?.detailsLoaded || read };
  if (!read || !job.agentId) return last;
  try {
    const cursor = last.claudeCursor;
    const rows = await $.session.messages(cursor ? { agentId: job.agentId, after: cursor.after }
      : { agentId: job.agentId, last: MESSAGE_LIMIT });
    if (Array.isArray(rows) && rows.length && rows.every(row => identity(row?.uuid) &&
        (row.role === 'assistant' || row.role === 'user') && typeof row.text === 'string')) {
      return projectMessages(last, rows.slice(-MESSAGE_LIMIT), rows.length > MESSAGE_LIMIT ? undefined : cursor);
    }
  } catch { /* Keep the last readable tail, without logging private data. */ }
  // Compaction invalidates an 'after' cursor. Retry a bounded read next poll.
  return { ...last, claudeCursor: undefined };
}
