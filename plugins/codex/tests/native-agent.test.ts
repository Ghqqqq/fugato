import { test, expect, mock } from 'claude-code/testing';
import { captures } from './native-captures.mjs';
import { register as registerNative, logEntry, foldEntries, eventRow, logRows, proseRows, headerRow, statusRow, reportMarkdown, textWidth } from '../hooks/native-agent.mjs';
import { cleanCommand } from '../hooks/command-display.mjs';
import { PRESETS, applyPreset, isNativeType } from '../hooks/presets.mjs';

const root = '/private/tmp/duet14-g-fixture';
const TYPE = 'fugato:codex-native';
const clone = (value: any) => JSON.parse(JSON.stringify(value));

test('presets pin Gemini backend, preserve raw role/sandbox choices, and filter Antigravity logs', () => {
  const gemini = PRESETS['fugato:gemini-native'], impl = PRESETS['fugato:codex-implementer'];
  expect(isNativeType('fugato:gemini-native')).toBe(true);
  expect(applyPreset({ flags: [], brief: 'Complete the task.' }, gemini)).toEqual({ flags: ['--backend', 'antigravity'], brief: 'Complete the task.' });
  expect(applyPreset({ flags: ['--effort', 'high', '--sandbox', 'read-only'], brief: 'Read.' }, gemini).flags)
    .toEqual(['--effort', 'high', '--sandbox', 'read-only', '--backend', 'antigravity']);
  let code: string | undefined;
  try { applyPreset({ flags: ['--backend', 'codex'], brief: 'Wrong backend.' }, gemini); } catch (error: any) { code = error.code; }
  expect(code).toBe('native_preset_backend');
  expect(applyPreset({ flags: ['--role', 'implement', '--effort', 'medium'], brief: 'Build.' }, impl).flags)
    .toEqual(['--role', 'implement', '--effort', 'medium', '--sandbox', 'workspace-write']);
  expect(applyPreset({ flags: ['--high-stakes'], brief: 'Build.' }, impl).flags).toEqual(['--high-stakes', '--sandbox', 'workspace-write']);
  expect(logEntry('Antigravity: Checking the workspace.')).toEqual({ kind: 'message', title: 'Checking the workspace.' });
  expect(logEntry('Antigravity worker Gemini started · job task-1')).toBe(null);
  expect(logEntry('Open Antigravity activity: /fugato-live Gemini')).toBe(null);
});

test('command display follows representative spec vectors without changing shell words', () => {
  const vectors: [string, string, string, string?][] = [
    [String.raw`/bin/zsh -lc "rg -n --hidden -g '!native-captures.mjs' 'codex:|codex@fugato' plugins"`, 'rg', "-n --hidden -g '!native-captures.mjs' 'codex:|codex@fugato' plugins"],
    [String.raw`/bin/zsh -lc "git -c user.name=Ghqqqq -c user.email=a@b commit -m \"Rename main\""`, 'git', "commit -m 'Rename main'"],
    [String.raw`/bin/zsh -lc "nl -ba plugins/codex-live/hooks/poll.ts | sed -n '1,80p'"`, 'nl', '-ba plugins/codex-live/hooks/poll.ts +1'],
    [String.raw`/bin/zsh -lc "N=/x/node env -u CLAUDE_CONFIG_DIR npm_config_offline=true node --test a.mjs"`, 'node', '--test a.mjs'],
    ['/bin/zsh -lc "cd /work/repo && npm test"', 'cd', '. +1'],
    [String.raw`env -i -u HOME FOO='a b' /bin/bash -l -c 'git -C /work/repo -c x=y status'`, 'git', '-C . status'],
    [String.raw`rg 'a|b' "c;d" a\ b a'bc'"de" 'it'\''s' /home/me/x /work/repository/x`, 'rg', String.raw`'a|b' 'c;d' 'a b' abcde 'it'\''s' ~/x /work/repository/x`],
    ['echo one && echo two || echo three; echo four | cat', 'echo', 'one +4'],
    ['echo $(printf "a && b") && node a.mjs', 'echo', '\'$(printf "a && b")\' +1'],
    ["cat <<'A' <<\\B\nbody && hidden\nA\nmore | hidden\nB\necho done", 'cat', "<<'A' <<\\B +1", '/x'],
    ['node a.mjs >out.txt >>more.txt <in.txt 2>err.txt 1>&2 0<&3 &>all.txt &>>log.txt >|force.txt',
      'node', 'a.mjs > out.txt >> more.txt < in.txt 2> err.txt 1>&2 0<&3 &> all.txt &>> log.txt >| force.txt', '/x'],
    ['sort <<< "b a"', 'sort', "<<< 'b a'", '/x'],
    ['npm test 2>\\\n&1 |\\\n| echo failed', 'npm', 'test 2>&1 +1', '/x'],
    ['echo "a\nb"\necho done', 'echo', "'a\nb' +1", '/x'],
  ];
  const plain = (node: any): string => typeof node === 'string' ? node : (node.children ?? []).map(plain).join('');
  for (const [raw, verb, args, cwd = '/work/repo'] of vectors) {
    const context = { cwd, home: '/home/me' };
    const actual = cleanCommand(raw, context);
    expect({ raw, verb: actual.verb, args: actual.args }).toEqual({ raw, verb, args });
    if (cwd === '/x' && verb.length + args.length < 90 && !args.includes('\n')) {
      const row = eventRow({ viewport: { columns: 100 } },
        { kind: 'event', title: `Bash(${raw})`, result: 'Done', running: false }, context);
      expect(plain(row)).toBe(`  ✓ ${verb} ${args}`);
    }
  }
});

test('agent rows use a left status gutter, trailing detail and the full viewport', () => {
  const plain = (node: any): string => typeof node === 'string' ? node : (node.children ?? []).map(plain).join('');
  const nodes = (node: any): any[] => typeof node === 'string' ? [] : [node, ...(node.children ?? []).flatMap(nodes)];
  const view = { name: 'Carnot', role: 'reviewer', model: 'gpt-6-astra', effort: 'xhigh', sandbox: 'read-only',
    cwd: '/work/rc-main', status: 'running', elapsedMs: 105000, pane: true };
  const context = { view, cwd: view.cwd, home: '/home/me' };
  const entries = [
    ...foldEntries(['Bash(rg --files) · Done', 'Bash(git status --short) · Done'].map(logEntry)),
    logEntry('Bash(node --test plugins/codex/tests/native-integration.mjs) · Done (2s)'),
    logEntry('Bash(git diff HEAD -- plugins/codex/hooks/native-agent.mjs) · Done (0.3s)'),
    logEntry('Bash(nl -ba plugins/codex-live/hooks/poll.ts | sed -n 1,80p) · Error: exit 1'),
    logEntry('Update(/work/rc-main/plugins/codex/hooks/native-agent.mjs) · +6 −1'),
    logEntry('Bash(npm test) · running'),
    logEntry('Bash(npm test) · cancelled'),
    logEntry('Bash(node ' + 'word '.repeat(40) + ') · Error: exit 3'),
  ];
  for (const columns of [0, 1, 10, 28, 60, 100, 120, 200]) {
    const e = { viewport: { columns } }, rows = entries.map(entry => eventRow(e, entry, context));
    const all = [headerRow(e, view), ...logRows(e, logEntry('Codex: I’ll check the native adapter and keep its execution behavior unchanged.'), context).children,
      ...rows, statusRow(e, view)];
    expect(all.every(row => textWidth(plain(row)) <= columns)).toBe(true);
    expect(all.some(row => plain(row).includes('  › ') || /[└⎿] Done/.test(plain(row)))).toBe(false);
    expect(nodes({ children: all }).filter(node => node.props?.color).every(node =>
      ['text', 'subtle', 'inactive', 'success', 'error', 'warning', 'claude', 'suggestion', 'diffAdded', 'diffRemoved'].includes(node.props.color))).toBe(true);
    if (columns >= 60) {
      expect(plain(rows[0])).toBe('  ✓ explored 2 commands · rg, git');
      expect(plain(rows[1])).toMatch(/^  ✓ .* · 2s$/);
      expect(plain(rows[2])).not.toContain(' · ');
      expect(plain(rows[3])).toMatch(/^  ✗ .* · exit 1$/);
      expect(plain(rows[4])).toMatch(/^  ✓ edit .*  \+6 −1$/);
      expect(plain(rows[5])).toBe('  ● npm test · running 1m 45s');
      expect(plain(rows[6])).toBe('  ■ npm test · cancelled');
      expect(plain(rows[7])).toMatch(/^  ✗ node .*… · exit 3$/);
      expect(plain(headerRow(e, view))).toBe('Carnot · reviewer · astra xhigh · read-only · rc-main');
      expect(plain(statusRow(e, view))).toBe('running · 1m 45s · /fugato-live Carnot');
    }
  }
  const coloured = entries.map(entry => eventRow({ viewport: { columns: 120 } }, entry, context));
  for (const [index, glyph, color] of [[0, '✓', 'success'], [3, '✗', 'error'], [5, '●', 'claude'], [6, '■', 'inactive']] as const) {
    expect(nodes(coloured[index]).some(node => node.props?.color === color && plain(node) === glyph)).toBe(true);
  }
  for (const [index, detail, color] of [[1, ' · 2s', 'subtle'], [3, ' · exit 1', 'error'],
    [5, ' · running 1m 45s', 'claude'], [6, ' · cancelled', 'inactive'], [4, '+6', 'diffAdded'], [4, '−1', 'diffRemoved']] as const) {
    expect(nodes(coloured[index]).some(node => node.props?.color === color && plain(node) === detail)).toBe(true);
  }
  const pathRow = (columns: number, text: string) => plain(eventRow({ viewport: { columns } }, logEntry(text), context));
  expect([
    pathRow(100, 'Bash(node --test plugins/codex/tests/native-integration.mjs) · Done (2m 44s)'),
    pathRow(60, 'Bash(node --test plugins/codex/tests/native-integration.mjs) · Done (2m 44s)'),
    pathRow(100, 'Update(plugins/codex/scripts/codex-companion.mjs) · +6 −1'),
  ]).toEqual([
    '  ✓ node --test plugins/codex/tests/native-integration.mjs · 2m 44s',
    '  ✓ node --test …/tests/native-integration.mjs · 2m 44s',
    '  ✓ edit plugins/codex/scripts/codex-companion.mjs  +6 −1',
  ]);
  const status = (text: string, extra = {}) => plain(eventRow({ viewport: { columns: 60 } }, logEntry(text), { ...context, ...extra })).trimEnd();
  expect(status('Bash(npm test) · running', { interruption: 'cancelled' })).toMatch(/ cancelled$/);
  expect(status('Bash(npm test) · Error')).toBe('  ✗ npm test · error');
  expect(status('Bash(npm test) · exit unknown')).toBe('  ! npm test · exit ?');
  expect(plain(eventRow({ viewport: { columns: 100 } }, logEntry('Bash(node ' + 'a'.repeat(50) + '🇺🇸🇨) · Done'), context)))
    .toContain("'" + 'a'.repeat(24) + '…' + 'a'.repeat(11) + "🇺🇸🇨'");
  const final = proseRows({ viewport: { columns: 28 } }, '**Renamed** the plugin and kept `DUET:` unchanged.', { marker: 'success', limit: 12 });
  expect(final.every(row => plain(row).startsWith('▏') && textWidth(plain(row)) <= 28)).toBe(true);
  expect(nodes({ children: final }).some(node => node.props?.bold && plain(node) === 'Renamed')).toBe(true);
  expect(['first\rsecond', 'first\r\nsecond'].map(text =>
    proseRows({ viewport: { columns: 60 } }, text, { marker: 'success' }).map(plain)))
    .toEqual([['▏first', '▏second'], ['▏first', '▏second']]);
  expect(status('Bash(node ' + 'a'.repeat(100) + ' b'.repeat(20) + ' && npm test) · Done')).toMatch(/^  ✓ .*… \+1$/);
  expect(plain(logRows({ viewport: { columns: 120 } }, { kind: 'question', title: 'Which branch?' }))).toBe('  ? asks Claude · Which branch?');
  expect([logRows({}, logEntry('Codex: [completed] Final summary.')), logRows({}, logEntry('Codex: [needs_input] Choose.')),
    logRows({}, logEntry('Codex: [notes] Ordinary progress.'))].map(plain)).toEqual(['', '', '[notes] Ordinary progress.']);
  expect(plain(logRows({ viewport: { columns: 60 } }, logEntry('Write(/work/rc-main/new.mjs) · +2 −0'), context)).trimEnd()).toBe('  ✓ edit new.mjs  +2');
  expect([logEntry('└ Done (0.0s)'), logEntry('⎿ Done')]).toEqual([null, null]);
});

test('report blocks preserve summary lines, ordered facts, colours and the sixty-row budget', () => {
  const plain = (node: any): string => typeof node === 'string' ? node : (node.children ?? []).map(plain).join('');
  const nodes = (node: any): any[] => typeof node === 'string' ? [] : [node, ...(node.children ?? []).flatMap(nodes)];
  const report = { status: 'completed', worker: 'Benett', jobId: 'task-display',
    summary: 'Updated the native view.\n\nKept the report readable.\n- Preserved line breaks.\n- Added bounded facts.',
    changedFiles: ['src/view.mjs', 'notes.txt', 'src/a.mjs', 'src/b.mjs', 'src/c.mjs', 'src/d.mjs', 'src/e.mjs'],
    checks: { ran: Array(7).fill('hidden raw command'), omitted: 2, failed: 2,
      claimed: ['fixture check: passed', 'manual check: passed', 'display check: passed', 'fourth claim', 'fifth claim'] },
    keyFindings: ['Commands keep their status glyphs.', 'Reports end with one status line.'],
    assumptions: ['hidden assumption'], next: 'SendMessage to Benett to continue', details: 'fugato result task-display --details',
    usage: { totalTokens: 200000, inputTokens: 180000 } };
  const question = { ...report, status: 'needs_input', summary: 'A branch choice is needed.',
    changedFiles: [], checks: undefined, keyFindings: [], usage: undefined,
    blockers: [{ code: 'branch_required', message: 'Choose a destination branch.' }],
    question: { text: 'Which branch should I use?', options: ['main', 'rc-int'] } };
  const input = JSON.stringify(report);
  for (const columns of [0, 1, 20, 60, 120, 200]) {
    for (const value of [report, question, { ...report, summary: Array(90).fill('More summary.').join('\n') }]) {
      const rows = reportMarkdown({ text: JSON.stringify(value) }, { viewport: { columns } }).children;
      expect(rows.length <= 60).toBe(true);
      expect(rows.every((row: any) => textWidth(plain(row)) <= columns)).toBe(true);
    }
  }
  const drawn = reportMarkdown({ text: input }, { viewport: { columns: 120 } });
  const rows = drawn.children.map(plain);
  expect(rows.slice(0, 6)).toEqual(['▏Updated the native view.', '▏', '▏Kept the report readable.',
    '▏- Preserved line breaks.', '▏- Added bounded facts.', ' ']);
  expect(rows.filter((row: string) => /^  [a-z]/.test(row)).map((row: string) => row.slice(2, 12).trim()))
    .toEqual(['changed', 'checks', 'claimed', 'findings']);
  expect(rows.find((row: string) => row.startsWith('  changed'))).toContain('src/c.mjs · +2 more');
  expect(rows).toContain('  checks    7 shown · 2 failed · 2 not shown');
  expect(rows).toContain('            +2 more');
  expect(rows.slice(-2)).toEqual([' ', 'done · 200k tokens']);
  expect(nodes(drawn).some(node => node.props?.color === 'error' && plain(node) === '2 failed')).toBe(true);
  expect(nodes(drawn).some(node => node.props?.color === 'subtle' && plain(node) === 'src/')).toBe(true);
  expect(nodes(drawn).some(node => node.props?.color === 'text' && plain(node) === 'view.mjs')).toBe(true);
  expect(rows.join('\n')).not.toMatch(/hidden|Checks run|provider:|SendMessage|details|job task/);
  const asked = reportMarkdown({ text: JSON.stringify(question) }, { viewport: { columns: 60 } });
  expect(asked.children.map(plain).slice(-4)).toEqual(['  question  Which branch should I use?',
    '            1. main  2. rc-int', ' ', 'asks Claude']);
  expect(nodes(asked).some(node => node.props?.color === 'warning' && plain(node) === 'Which branch should I use?')).toBe(true);
  const passed = reportMarkdown({ text: JSON.stringify({ ...question, checks: { ran: ['check'], failed: 0 } }) });
  expect(passed.children.map(plain)).toContain('  checks    1 shown');
  expect(JSON.stringify(report)).toBe(input);
  expect(reportMarkdown({ text: input, isSummary: true })).toBe(null);
});

test('action-approval cards show verbatim Gemini and Codex operations before decisions while clipping ordinary questions', () => {
  const leaves = (node: any): string[] => typeof node === 'string' ? [node] : (node.children ?? []).flatMap(leaves);
  const nodes = (node: any): any[] => typeof node === 'string' ? [] : [node, ...(node.children ?? []).flatMap(nodes)];
  const gemText = 'Edit report  file.txt\n\nReplacement:\n    ' + 'long value  '.repeat(110) + '`**literal  end**`';
  const gemReport = { status: 'needs_answer', jobId: 'task-action', worker: 'Gemini', summary: 'Permission requested.',
    backend: 'antigravity', provider: 'Google Antigravity', details: null,
    next: 'SendMessage to Gemini: "Answer q1\nAllow once" (or Deny)',
    question: { id: 'q1', kind: 'action-approval', text: gemText, options: ['Allow once', 'Deny'] } };
  const gemContent = leaves(reportMarkdown({ text: JSON.stringify(gemReport) }, { viewport: { columns: 32 } }));
  expect(gemContent).toContain(gemText);
  expect(gemContent).toContain(gemReport.next);
  expect(gemContent.indexOf('1. Allow once  2. Deny') > gemContent.indexOf(gemText)).toBe(true);

  const codexText = ['Codex file-change approval. Cwd: "/work/repo"', '', 'Files/diff:',
    '  --- a/src/example.mjs', '  +++ b/src/example.mjs', '  @@ -1,4 +1,6 @@',
    '    ' + 'changed line  '.repeat(60), '  TAIL_LINE: `**verbatim  end**`'].join('\n');
  expect(codexText.length > 600 && codexText.includes('\n\n')).toBe(true);
  const codexReport = { status: 'needs_answer', jobId: 'task-codex-approval', worker: 'Ada', summary: 'Permission requested.',
    details: "fugato result 'task-codex-approval' --details", next: 'SendMessage to Ada: "Answer q-codex\nAllow once" (or Deny)',
    question: { id: 'q-codex', kind: 'action-approval', text: codexText, options: ['Allow once', 'Deny'] } };
  for (const columns of [32, 60, 120]) {
    const card = reportMarkdown({ text: JSON.stringify(codexReport) }, { viewport: { columns } });
    const content = leaves(card);
    expect(content).toContain(codexText);
    expect(content.indexOf('1. Allow once  2. Deny') > content.indexOf(codexText)).toBe(true);
    expect(nodes(card).find(node => node.children?.[0] === codexText)?.props).toMatchObject({ color: 'warning', wrap: 'wrap' });
  }
  const ordinary = reportMarkdown({ text: JSON.stringify({ ...codexReport, question: { id: 'q-ord', kind: 'question', text: codexText, options: ['A', 'B'] } }) }, { viewport: { columns: 80 } });
  const ordinaryText = leaves(ordinary).join('');
  expect(ordinaryText).not.toContain('TAIL_LINE');
  expect(ordinaryText).toContain('…');
});

async function drain(stream: any) {
  const chunks = []; let item;
  do { item = await stream.next(); if (!item.done) chunks.push(item.value); } while (!item.done);
  return { chunks, result: item.value };
}

// A held companion keeps a real native flight open while ancillary work fails.
async function faultKeepalives(fault: 'append' | 'queue') {
  const capture: any = captures[3], hooks = new Map(), store = new Map(), timers = new Set<any>();
  registerNative((name: string, matcher: any, handler: any) => {
    hooks.set(name, typeof matcher === 'function' ? matcher : handler);
    return { catch() {} };
  });
  let now = 1800000000000, releaseOwner!: () => void, faultActive = true;
  const owner = new Promise<void>(resolve => { releaseOwner = resolve; });
  const notices: any[] = [], chunks: any[] = [];
  store.set('native:v2:native-session:native-agent', { type: TYPE, session: 'native-session', agentId: 'native-agent',
    name: 'native-worker', v: 2, cwd: root + '/repo', permissionMode: 'default', incoming: { turnId: 'turn-1', text: 'Held fixture task.' } });
  const timer = (ms: number, fn: any, once = false) => {
    const item = { ms, fn, once, due: now + ms }; timers.add(item);
    return { cancel: () => timers.delete(item) };
  };
  const $: any = {
    plugin: { root: '/plugin' }, ui: { invalidate() {}, log() {} }, env: { get: async () => undefined },
    session: { id: async () => 'native-session', root: async () => root + '/repo', append: async (row: any) => {
      if (faultActive && fault === 'append' && notices.length) return { deny: 'Fixture refusal' };
      notices.push(clone(row)); return {};
    } },
    agent: { list: async () => [{ id: 'native-agent', name: 'native-worker', type: TYPE }] },
    store: { get: async (key: string) => clone(store.get(key) ?? null), set: async (key: string, value: any) => { store.set(key, clone(value)); } },
    clock: { now: async () => now, every: (ms: number, fn: any) => timer(ms, fn), after: (ms: number, fn: any) => timer(ms, fn, true) },
    process: { run: async (argv: string[], init: any) => {
      if (argv[0] === 'node') return { exitCode: 0, stdout: '/host/node\n' };
      expect(argv[2]).toBe('status');
      expect(init.timeoutMs > 0 && init.timeoutMs <= 15000).toBe(true);
      return capture.processes.find((p: any) => p.kind === 'run' && p.request.argv[2] === 'status'
        && (p.request.argv[3] === '--all') === (argv[3] === '--all')).value;
    }, spawn: (request: any) => {
      const command = request.argv[2];
      const record = capture.processes.find((p: any) => p.kind === 'spawn' && p.request.argv[2] === command
        && (command !== 'status' || (p.request.argv[3] === '--all') === (request.argv[3] === '--all')));
      const stream = (async function* () {
        if (command === 'task') await owner;
        for (const chunk of record.chunks) yield chunk;
      })();
      return Object.assign(stream, { result: Promise.resolve({ code: 0 }) });
    } },
  };
  const stream = hooks.get('turn.step')($, { agentId: 'native-agent', turnId: 'turn-1', index: 0 }, () => { throw new Error('Unexpected model'); });
  let resumeReader!: () => void, heartbeatPending = 0, maxHeartbeatPending = 0;
  const readerGate = new Promise<void>(resolve => { resumeReader = resolve; });
  const pending = (async () => {
    let item;
    do {
      item = await stream.next();
      if (!item.done) chunks.push(item.value);
      if (fault === 'queue' && faultActive) await readerGate;
    } while (!item.done);
    return item.value;
  })();
  const settle = () => new Promise(resolve => setTimeout(resolve, 0));
  const advance = async (offset: number) => {
    now = 1800000000000 + offset;
    for (const item of [...timers].sort((a, b) => a.due - b.due)) if (item.due <= now) {
      if (item.once) timers.delete(item); else item.due = now + item.ms;
      if (item.ms === 30000) heartbeatPending++;
      void Promise.resolve(item.fn()).catch(() => {}).finally(() => { if (item.ms === 30000) heartbeatPending--; });
    }
    await settle();
    maxHeartbeatPending = Math.max(maxHeartbeatPending, heartbeatPending);
  };
  let observed;
  try {
    await settle();
    await advance(1500);
    let liveUpdates = 0;
    for (let tick = 1; tick <= (fault === 'queue' ? 210 : 4); tick++) {
      const before = chunks.length;
      await advance(tick * 30000);
      if (tick > 1 && chunks.length > before) liveUpdates++;
    }
    observed = fault === 'queue' ? { maxHeartbeatPending, heartbeatPending }
      : { thinking: chunks.filter(chunk => chunk.kind === 'thinking').length,
        notices: notices.length, finalChunks: chunks.filter(chunk => chunk.kind !== 'thinking').length, liveUpdates };
  } finally {
    faultActive = false; resumeReader(); releaseOwner();
    const result = await pending;
    expect({ fault, report: JSON.parse(result.answer) }).toEqual({ fault, report: expect.objectContaining({ status: 'completed' }) });
    expect(timers.size).toBe(0);
  }
  return observed;
}

// Exercise append/start orderings, coordinator echoes, normalized render ids, and header projection.
async function displayReplay(exercise?: (api: any) => Promise<void>) {
  const hooks = new Map(), store = new Map(), engine = { type: 'engine', ref: 0 };
  registerNative((name: string, matcher: any, handler: any) => {
    const key = name === 'ui.render' ? matcher.component : name;
    const callback = typeof matcher === 'function' ? matcher : handler;
    hooks.set(key, callback);
    return { catch(fallback: any) {
      if (name === 'ui.render') hooks.set(key, async (...args: any[]) => {
        try { return await callback(...args); } catch { return fallback(...args); }
      });
    } };
  });
  const capture: any = captures[3], text = 'Identical native brief.';
  let current: any, phaseTrees: any[] = [], summaryTrees: any[] = [], forwarded: any, columns = 120, now = 1800000000000;
  const renderAccess: string[] = [];
  const renderHost = new Proxy({}, { get(_, key) { renderAccess.push(String(key)); throw new Error('Render must use display state only'); } });
  const $: any = {
    plugin: { root: '/plugin' }, ui: { invalidate() {} }, env: { get: async () => undefined },
    session: { id: async () => 'native-session', root: async () => root + '/repo', append: async () => ({}) },
    fs: { stat: async (path: string) => ({ kind: 'dir', realPath: path }) },
    agent: { list: async () => [{ id: current.agentId, name: current.agentId, type: TYPE }] },
    store: { delete: async (key: string) => { store.delete(key); }, get: async (key: string) => clone(store.get(key) ?? null), set: async (key: string, value: any) => { store.set(key, clone(value)); } },
    clock: { now: async () => now, every: () => ({ cancel() {} }), after: () => ({ cancel() {} }) },
    process: { run: async (argv: string[], init: any) => {
      if (argv[0] === 'node') return { exitCode: 0, stdout: '/host/node\n' };
      expect(argv[2]).toBe('status');
      expect(init.timeoutMs > 0 && init.timeoutMs <= 15000).toBe(true);
      const value = capture.processes.find((p: any) => p.kind === 'run' && p.request.argv[2] === 'status'
        && (p.request.argv[3] === '--all') === (argv[3] === '--all')).value;
      return { ...value, stdout: value.stdout.replaceAll('native-session:native-agent:turn-1',
        `native-session:${current.agentId}:${current.turnId}`) };
    }, spawn: (request: any) => {
      const command = request.argv[2];
      const record = capture.processes.find((p: any) => p.kind === 'spawn' && p.request.argv[2] === command
        && (command !== 'status' || (p.request.argv[3] === '--all') === (request.argv[3] === '--all')));
      const stream = (async function* () {
        if (command === 'task') for (const line of current.lines) {
          yield { stream: 'stdout', text: `[0] ${line}\n` };
          phaseTrees.push(await render(current.requestId, current.kind, current.text));
          if (exercise) summaryTrees.push(await hooks.get('ToolUse')(renderHost, { component: 'ToolUse', surface: 'terminal',
            viewport: { columns }, props: { tool: 'Agent', tool_use_id: current.uuid, input: { subagent_type: TYPE } } }, async () => engine));
        }
        if (command === 'task') now += current.elapsedMs || 0;
        for (const chunk of record.chunks) {
          let text = chunk.text.replaceAll('native-session:native-agent:turn-1', `native-session:${current.agentId}:${current.turnId}`);
          if (command === 'task' && chunk.stream === 'stdout' && current.report) text = text.split('\n').map((line: string) => {
            try { const value = JSON.parse(line); return value.status ? JSON.stringify({ ...value, ...current.report }) : line; }
            catch { return line; }
          }).join('\n');
          yield { ...chunk, text };
        }
      })();
      return Object.assign(stream, { result: Promise.resolve({ code: 0 }) });
    } },
  };
  const render = async (uuid: string, kind = 'unclassified', body = text, isExpanded = true) => {
    const input = { component: 'UserMessage', surface: 'terminal', requestId: uuid, viewport: { columns },
      props: { text: body, origin: { kind }, isExpanded } };
    const original = clone(input);
    let drawing: any;
    const tree = await hooks.get('UserMessage')(renderHost, input, async (e: any) => { drawing = forwarded = clone(e); return engine; });
    expect(input).toEqual(original);
    expect(drawing).toEqual({ ...original, props: { ...original.props, text: drawing.props.text } });
    return tree;
  };
  let appendCalls = 0;
  const append = async (uuid: string, agentId?: string, door = 'prompt', body = text, plain = false) => {
    const input = { uuid, agentId, door, origin: { kind: plain ? 'coordinator' : agentId ? 'unclassified' : 'composer' },
      message: { type: 'user', content: plain ? body : [{ type: 'text', text: body }] } };
    const result = { uuid, message: input.message };
    const next = async (e: any) => { expect(e).toEqual(input); appendCalls++; return result; };
    expect(await (hooks.has('session.append') ? hooks.get('session.append')($, input, next) : next(input))).toEqual(result);
  };
  const run = async (agentId: string, turnId: string, before: boolean, lines: string[], body = text, appended = body, plain = false,
    row: { uuid?: string, echo?: boolean, append?: boolean, report?: any, elapsedMs?: number } = {}) => {
    const uuid = row.uuid ?? `${agentId}:${turnId}`;
    current = { agentId, turnId, uuid, requestId: row.echo ? `${uuid}-echo` : uuid,
      kind: row.echo ? 'coordinator' : 'unclassified', lines, text: body, report: row.report, elapsedMs: row.elapsedMs };
    const started = plain ? appended : body;
    store.set(`native:v2:native-session:${agentId}`, { type: TYPE, session: 'native-session', agentId, name: agentId,
      v: 2, cwd: root + '/repo', permissionMode: 'default', incoming: { turnId, text: started } });
    if (exercise) {
      await hooks.get('agent.spawn')($, { subagentType: TYPE, tool_use_id: current.uuid }, async () => ({ agentId }));
      store.delete(`native:binding-failed:v1:native-session:${agentId}`);
    }
    const write = (body: string) => row.append === false ? Promise.resolve() : append(current.uuid, agentId, 'prompt', body, plain);
    if (before) await write(appended);
    await hooks.get('classic.SubagentStart')($, { session_id: 'native-session', agent_id: agentId, agent_type: TYPE }, async () => ({}));
    await hooks.get('turn.start')($, { agentId, turnId, text: started }, async () => ({ turnId }));
    if (!before) await write(body);
    await write(body);
    phaseTrees = []; summaryTrees = [];
    const result = await drain(hooks.get('turn.step')($, { agentId, turnId, index: 0 }, () => { throw new Error('Unexpected model'); }));
    const report = JSON.parse(result.result.answer), requestId = current.requestId, kind = current.kind;
    expect({ agentId, turnId, report }).toEqual({ agentId, turnId, report: expect.objectContaining({ status: row.report?.status || 'completed' }) });
    return { tree: clone(await render(requestId, kind, body)), phases: clone(phaseTrees), summaries: clone(summaryTrees), report,
      redraw: () => render(requestId, kind, body),
      drawReport: (fields = {}) => hooks.get('AssistantMessage')(renderHost, { component: 'AssistantMessage', viewport: { columns },
        props: { text: JSON.stringify({ ...report, ...fields }) } }, async () => engine),
      spinner: () => hooks.get('Spinner')(renderHost, { requestId: agentId, viewport: { columns } }, async () => engine) };
  };
  if (exercise) {
    await exercise({ run, setColumns: (value: number) => { columns = value; },
      setPane: () => { $.command = { list: async () => [{ name: 'fugato-live' }] }; } });
    return;
  }
  await append('parent');
  const first = await run('agent-a', 'turn-1', true,
    ['Bash(same) · running', 'Bash(same) · running', 'Bash(same) · Done (1s)', 'Bash(same) · Done (1s)']);
  const parent = await render('parent', 'composer'), unidentified = await render('unidentified');
  const second = await run('agent-b', 'turn-1', false, ['Codex: second agent']);
  const firstRetained = JSON.stringify(await render('agent-a:turn-1')) === JSON.stringify(first.tree);
  const frame = (body: string) => `The coordinator sent a message while you were working:\n${body}\n\nAddress this before completing your current task.`;
  const followup = await run('agent-a', 'turn-2', true, ['Codex: follow-up'], text, frame(text), true, { echo: true });
  const followupLog = JSON.stringify(followup.tree) === JSON.stringify(await render('agent-a:turn-2', 'coordinator', text));
  const uuid = '12345678-1234-1234-1234-123456789abc';
  const normalized = await run('agent-normalized', 'turn-1', true, ['Codex: normalized id'], text, text, false, { uuid });
  const normalizedId = normalized.tree.type === 'Box'
    && JSON.stringify(await render(uuid.slice(0, 24) + '000000000001')) === JSON.stringify(normalized.tree);
  await run('agent-prefix-collision', 'turn-1', true, ['Codex: colliding prefix'], text, text, false,
    { uuid: uuid.slice(0, 24) + 'bbbbbbbbbbbb' });
  const ambiguousPrefix = await render(uuid.slice(0, 24) + '000000000001');
  const repeated = 'Identical follow-up message.';
  await run('agent-repeat', 'turn-1', true, ['Codex: first repeat'], repeated, frame(repeated), true);
  await run('agent-repeat', 'turn-2', true, ['Codex: second repeat', 'Codex: another entry'], repeated, frame(repeated), true);
  const nonCoordinator = await render('repeat-unclassified', 'unclassified', repeated);
  const unmatchedCoordinator = await render('unmatched-coordinator', 'coordinator', 'No recorded turn matches this message.');
  const echoOrder = [await render('repeat-echo-2', 'coordinator', repeated), await render('repeat-echo-1', 'coordinator', repeated)];
  const echoRetained = [await render('repeat-echo-1', 'coordinator', repeated), await render('repeat-echo-2', 'coordinator', repeated)];
  const bareFallback = await render('bare-echo', 'coordinator', text);
  const unappended = await run('agent-unappended', 'turn-1', true, ['Codex: unappended'], 'Unappended follow-up.',
    frame('Unappended follow-up.'), true, { echo: true, append: false });
  const oldTurnsRetained = [first, second].map((value, i) =>
    render(`${i ? 'agent-b' : 'agent-a'}:turn-1`).then((tree: any) => JSON.stringify(tree) === JSON.stringify(value.tree)));
  const plainText = (node: any): string => typeof node === 'string' ? node : (node.children ?? []).map(plainText).join('');
  const events = (tree: any) => (tree.children ?? []).filter((row: any) => row.props?.flexDirection === 'column' && /^  [✓✗●■!]/.test(plainText(row)));
  const phases = first.phases.map(tree => events(tree).map((entry: any) => entry.children[0].children[0].children.find((node: any) => /^(?:✓|✗|●)/.test(node.children?.[0])).props.color));
  const baseAppends = appendCalls;
  const brief = '\nKeep this brief.\n\n  Preserve its indentation.\n';
  const header = "DUET: --model=gpt-6-astra --effort xhigh --fast --sandbox read-only --cwd '/very/long/absolute path/int-145/'\r\n";
  const projected = await run('agent-header', 'turn-1', true, ['Codex: header fixture'], header + brief);
  expect(forwarded.props.text).toBe(brief);
  const nodes = (tree: any): any[] => typeof tree === 'object' ? [tree, ...(tree.children ?? []).flatMap(nodes)] : [];
  const plain = await render(current.uuid, 'unclassified', brief);
  expect(forwarded.props.text).toBe(brief);
  const collapsed = await render(current.uuid, 'unclassified', header + brief, false);
  expect({ expanded: projected.tree.children[1], collapsed: collapsed.children[1].children[0].children.map((node: any) => node.children[0]) })
    .toEqual({ expanded: engine, collapsed: ['Claude › ', 'Keep this brief.'] });
  const nonNative = await render('unidentified', 'unclassified', header + brief);
  expect(forwarded.props.text).toBe(header + brief);
  const invalid = 'DUET: --unsupported\n' + brief;
  const fallback = await render(current.uuid, 'unclassified', invalid);
  expect(forwarded.props.text).toBe(invalid);
  return { parent, unidentified, decorated: [first, second, followup].map(value => value.tree.type === 'Box'),
    firstRetained, oldTurnsRetained: await Promise.all(oldTurnsRetained), phases, appendCalls: baseAppends,
    binding: { followupLog, normalizedId, ambiguousPrefix, nonCoordinator, unmatchedCoordinator, echoOrder, echoRetained,
      bareFallback, unappended: unappended.tree.type === 'Box' },
    projection: {
      hostNodes: nodes(projected.tree).filter(node => node.type === 'engine').length,
      promptAndLogKept: nodes(plain).every(node => nodes(projected.tree).some(other => JSON.stringify(node) === JSON.stringify(other)) || node === plain),
      nonNative, fallback, renderAccess
    } };
}

function fixture(on: any, observeProgress?: (notices: any) => Promise<void>) {
  let agents: any[] = [], store = new Map(), processes: any[] = [], expectedPrompt: string;
  let permissionMode = 'unknown';
  let modelCalls = 0, calls = 0, listFailure = false, processFailure = false, getFailure = false, missingNode = false;
  let sessionId = 'native-session';
  const problems: string[] = [];
  mock.env(on, {});
  const clock = mock.clock(on, { now: 1800000000000 });
  const transcript = mock.session(on);
  on('fs.stat', (_: any, e: any) => ({ value: { kind: 'dir', realPath: e.path } }));
  on('store.keys', () => ({ value: [...store.keys()] }));
  on('store.delete', (_: any, e: any) => { store.delete(e.key); return { value: undefined }; });
  on('session.id', () => ({ value: sessionId }));
  on('session.cwd', () => ({ value: root + '/repo' }));
  on('session.root', () => ({ value: root + '/repo' }));
  on('prompt.submit', (_: any, e: any) => ({ text: e.text, context: e.context, origin: e.origin }));
  on('prompt.compose', () => ({ sections: [{ id: 'intro', text: 'Intro', scope: 'shared' }] }));
  on('store.get', (_: any, e: any) => {
    if (getFailure) { getFailure = false; throw new Error('Injected hook failure'); }
    return { value: store.get(e.key) };
  });
  on('store.set', (_: any, e: any) => {
    store.set(e.key, clone(e.value));
    if (observeProgress && e.value.notices?.count) return observeProgress(clone(e.value.notices)).then(() => ({ value: undefined }));
    return { value: undefined };
  });
  on('agent.list', () => {
    if (listFailure) throw new Error('Injected agent-list failure');
    return { value: agents };
  });
  on('classic.SubagentStart', () => ({}));
  on('tool.call', () => ({ result: {} }));
  on('agent.spawn', (_: any, e: any) => {
    if (e.subagentType === TYPE) {
      permissionMode = e.permissionMode ?? 'unknown';
      expect(e.prompt).toBe(expectedPrompt);
      agents = [{ id: 'native-agent', type: TYPE, name: e.name, description: e.description, status: 'running' }];
    }
    return { model: 'haiku', agentId: 'native-agent' };
  });
  on('turn.start', (_: any, e: any) => ({ turnId: e.turnId }));
  on('turn.complete', (_: any, e: any) => ({ text: e.answer }));
  on('turn.step', async function* (_: any, e: any) {
    modelCalls++;
    yield { kind: 'text', index: 0, text: 'unchanged model bottom' };
    yield { kind: 'stop', stopReason: 'end_turn', usage: null };
    return { turnId: e.turnId, index: e.index, answer: 'unchanged model bottom',
      stopReason: 'end_turn', toolUses: [], usage: null };
  });
  function take(kind: string, request: any) {
    calls++;
    const expected = processes.shift();
    const normalized = clone(request);
    if (expected && !expected.request.argv.includes('--claude-permission-mode') && normalized.argv.includes('--claude-permission-mode')) {
      const at = normalized.argv.indexOf('--claude-permission-mode');
      expect(normalized.argv.slice(at, at + 4)).toEqual(['--claude-permission-mode', permissionMode, '--native-cwd', root + '/repo']);
      normalized.argv.splice(at, 4);
    }
    if (normalized.argv[1]?.endsWith('/plugins/codex/scripts/codex-companion.mjs') && normalized.argv[2] === 'reserve-name') {
      if (normalized.argv[0] !== 'node') normalized.argv[0] = '/host/node';
      normalized.argv[1] = '/plugin/scripts/codex-companion.mjs';
    } else if (normalized.argv[0] !== 'node') {
      if (!normalized.argv[1].endsWith('/plugins/codex/bin/fugato')) problems.push('Wrong launcher');
      normalized.argv[0] = '/host/node';
      normalized.argv[1] = '/plugin/bin/fugato';
    } else if (normalized.argv[1]?.endsWith('/plugins/codex/scripts/lib/report-delivery.mjs') && normalized.argv[2] === '--mark-emitted') {
      normalized.argv[1] = '/plugin/scripts/lib/report-delivery.mjs';
    }
    if (!expected || expected.kind !== kind || JSON.stringify(expected.request) !== JSON.stringify(normalized)) {
      try { expect({ kind, request: normalized }).toEqual({ kind: expected?.kind, request: expected?.request }); }
      catch (e) { problems.push(String(e)); throw e; }
    }
    return expected;
  }
  on('process.spawn', async function* (_: any, e: any) {
    if (processFailure) throw new Error('Injected process failure');
    const record = take('spawn', e);
    for (const step of record.timeline || record.chunks.map((chunk: any) => ({ chunk }))) {
      if (step.advance) await clock.advance(step.advance);
      else yield step.chunk;
    }
    if (record.error) yield { stream: 'stdout', text: '\n' + JSON.stringify({ status: 'error', summary: record.error }) + '\n' };
    return { value: record.error ? { ...record.exit, code: null } : record.exit };
  });
  on('process.run', (_: any, e: any) => {
    const argv = [...e.argv];
    if (argv[1]?.endsWith('/plugins/codex/scripts/codex-companion.mjs') && argv[2] === 'help') {
      expect(argv.slice(2)).toEqual(['help', '--native-capabilities']);
      return { value: { exitCode: 0, stdout: JSON.stringify({ nativeReportFlags: ['native-defer-ack', 'native-inspect'] }),
        stderr: '', isStdoutTruncated: false, isStderrTruncated: false } };
    }
    if (argv[1]?.endsWith('/plugins/codex/scripts/lib/report-delivery.mjs')) argv[1] = '/plugin/scripts/lib/report-delivery.mjs';
    if (JSON.stringify(argv) === JSON.stringify(['node', '/plugin/scripts/lib/report-delivery.mjs', '--claim-unreported'])) {
      return { value: { exitCode: 0, stdout: '[]', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } };
    }
    return { value: missingNode
      ? { exitCode: 127, stdout: '', stderr: 'Node unavailable', isStdoutTruncated: false, isStderrTruncated: false }
      : take('run', e).value };
  });
  return {
    notices: () => transcript.appended(),
    store: () => store,
    seed: (entries: Record<string, any>) => { store = new Map(Object.entries(clone(entries))); },
    expectPrompt: (text: string) => { expectedPrompt = text; },
    modelCalls: () => modelCalls,
    async replay($: any, capture: any, discoveryDown = false) {
      const replayedChunks: any[] = [];
      store = new Map(); processes = clone(capture.processes); agents = [];
      listFailure = discoveryDown;
      if (discoveryDown) await $.classic.SubagentStart({ session_id: sessionId, agent_id: 'native-agent', agent_type: TYPE });
      for (let index = 0; index < capture.events.length; index++) {
        const event = capture.events[index];
        if (event.event === 'reload') { store = new Map(Object.entries(clone(event.store))); continue; }
        if (event.event === 'agent.spawn') expectedPrompt = capture.events[index + 1].input.text;
        const [noun, verb] = event.event.split('.');
        if (event.event === 'turn.step' && processes[0]?.request.argv[0] === 'node' && calls > 0) {
          const probe = processes.shift(); expect(probe.value.stdout).toBe('/host/node\n');
        }
        if (event.event === 'turn.step') {
          const { chunks, result } = await drain($[noun][verb](event.input));
          replayedChunks.push(...chunks);
          expect(chunks).toEqual(event.chunks);
          expect(result).toEqual(event.result);
        } else expect(await $[noun][verb](event.input)).toEqual(event.result);
        if (event.event === 'turn.start') {
          const { agentId, turnId, text } = event.input;
          await $.session.append({ uuid: `${agentId}:${turnId}`, agentId, door: 'prompt', origin: { kind: 'unclassified' },
            message: { type: 'user', content: [{ type: 'text', text }] } });
        }
      }
      expect(transcript.appended().filter((row: any) => row.door !== 'prompt')
        .map((row: any) => ({ agentId: row.agentId, message: { type: row.message.type, content: row.message.content } }))).toEqual(capture.notices);
      expect(processes).toHaveLength(0);
      expect(problems).toEqual([]);
      const stored: any = clone(Object.fromEntries(store));
      for (const [key, value] of Object.entries(stored) as any) {
        if (value.nativeHostCwd !== undefined && capture.store[key]?.nativeHostCwd === undefined) {
          expect(value.nativeHostCwd).toBe(root + '/repo'); delete value.nativeHostCwd;
        }
        if (value.claudePermissionMode !== undefined && capture.store[key]?.claudePermissionMode === undefined) {
          expect(value.claudePermissionMode).toBe(value.permissionMode ?? 'unknown'); delete value.claudePermissionMode;
        }
        if (value.intent?.ownerId !== undefined && capture.store[key]?.intent?.ownerId === undefined) {
          expect(value.intent.ownerId).toBe(value.ownerId); delete value.intent.ownerId;
        }
      }
      expect(stored).toEqual(capture.store);
      expect(modelCalls).toBe(0);
      listFailure = false;
      return replayedChunks;
    },
    async isolation($: any, discoveryDown = false) {
      const before = calls;
      listFailure = discoveryDown;
      for (const type of [undefined, 'general-purpose', 'Explore', 'fork', 'other-plugin:codex-native', 'fugato:codex-worker']) {
        const agentId = type ? `other-${type}` : undefined;
        agents = type ? [{ id: agentId, type, status: 'running', description: 'unchanged' }] : [];
        if (agentId) store.set(`native:v2:native-session:${agentId}`, { type: TYPE });
        if (discoveryDown && agentId) await $.classic.SubagentStart({ session_id: sessionId, agent_id: agentId, agent_type: type });
        const start = { agentId, turnId: 'other-turn', text: 'Leave this agent alone.' };
        expect(await $.turn.start(start)).toEqual({ turnId: 'other-turn' });
        const { result } = await drain($.turn.step({ agentId, turnId: 'other-turn', index: 0, model: 'haiku', messageCount: 1 }));
        expect(result.answer).toBe('unchanged model bottom');
      }
      expect(modelCalls).toBe(6);
      expect(calls).toBe(before);
      listFailure = false;
    },
    async errors($: any) {
      const initialModelCalls = modelCalls;
      processes = [clone(captures[0].processes[0])];
      agents = [{ id: 'native-agent', type: TYPE, status: 'running', description: 'failure' }];
      const dispatch = captures[0].events[1].input;
      for (const failure of ['process', 'hook', 'missing-node']) {
        store = new Map();
        if (failure === 'missing-node') sessionId = 'missing-node-session';
        const spawn = captures[0].events.find((event: any) => event.event === 'agent.spawn').input;
        expectedPrompt = spawn.prompt;
        await $.agent.spawn(spawn);
        await $.turn.start(dispatch);
        processFailure = failure === 'process'; getFailure = failure === 'hook'; missingNode = failure === 'missing-node';
        const { result } = await drain($.turn.step(captures[0].events[2].input));
        expect(JSON.parse(result.answer).status).toBe('blocked');
        if (missingNode) expect(JSON.parse(result.answer).summary.includes('Node.js')).toBe(true);
        expect(result.usage).toBeNull();
        expect(modelCalls).toBe(initialModelCalls);
      }
    },
    async report($: any, fields: any) {
      const capture = clone(captures[3]);
      const step = capture.events.find((event: any) => event.event === 'turn.step');
      store = new Map(); agents = []; processes = capture.processes.slice(0, step.processCount);
      const task = processes.find((record: any) => record.kind === 'spawn' && record.request.argv[2] === 'task');
      const lines = task.chunks.filter((chunk: any) => chunk.stream === 'stdout').map((chunk: any) => chunk.text).join('').trimEnd().split('\n');
      const report = { ...JSON.parse(lines.pop()), ...fields };
      task.chunks = [{ stream: 'stdout', text: [...lines, JSON.stringify(report)].join('\n') + '\n' }];
      task.exit.code = report.status === 'blocked' ? 2 : 0;
      if (calls > 0 && processes[0]?.request.argv[0] === 'node') processes.shift();
      const spawn = capture.events.find((event: any) => event.event === 'agent.spawn');
      const start = capture.events.find((event: any) => event.event === 'turn.start');
      expectedPrompt = start.input.text;
      await $.agent.spawn(spawn.input);
      await $.turn.start(start.input);
      const { result } = await drain($.turn.step(step.input));
      const answer = JSON.parse(result.answer);
      expect(answer.status).toBe(report.status);
      expect(answer.blockers).toEqual(report.blockers);
      expect(processes).toHaveLength(0);
      expect(problems).toEqual([]);
      expect(modelCalls).toBe(0);
      return answer;
    },
  };
}

// The engine assigns opaque references when composing render hooks. Check
// that the host subtree survives exactly once, in the requested position.
function expectEngine(tree: any, child?: number) {
  const count = (node: any): number => Number(node.type === 'engine')
    + (node.children ?? []).reduce((sum: number, item: any) => sum + count(item), 0);
  const host = child === undefined ? tree : tree.children[child];
  expect(count(tree)).toBe(1);
  expect(host).toEqual({ type: 'engine', ref: expect.any(Number) });
  expect(Number.isSafeInteger(host.ref) && host.ref >= 0).toBe(true);
}

for (const [index, capture] of captures.entries()) {
  test(`native replay ${index + 1}: ${capture.behavior}`, { timeoutMs: 30000 }, async ($, on) => {
    const f = fixture(on), prompts: any[] = [];
    const engine = { type: 'engine', ref: 0 };
    if (index === 0) {
      on('ui.render', { component: 'UserMessage' }, () => engine as any);
      for (const event of capture.events.filter((event: any) => event.event === 'turn.start')) {
        prompts.push(await $.ui.mount({ plugin: 'fugato', surface: 'terminal', component: 'UserMessage',
          requestId: `${event.input.agentId}:${event.input.turnId}`,
          props: { text: event.input.text, origin: { kind: 'unclassified' }, isExpanded: true } }));
      }
    }
    try {
      for (const ui of prompts) expectEngine(await ui.drawn());
      await f.replay($, capture);
      for (const ui of prompts) {
        const tree = await ui.drawn();
        expect(tree.children[0].children[0].children[0].props.bold).toBe(true);
        expectEngine(tree, 1);
        expect(tree.children.length > 1).toBe(true);
      }
    } finally { for (const ui of prompts) await ui.unmount(); }
  });
}

test('store retention prunes old finished handles and refuses excess active records', async ($, on) => {
  const f = fixture(on);
  f.seed({
    'native:v2:old:finished': { v: 2, type: TYPE, session: 'old', agentId: 'finished', finishedAt: 1 },
    'native:closed:v1:old:finished': { at: 1 },
    'native:binding-failed:v1:old:finished': { bindingPending: true },
    'native:v2:old:parked': { v: 2, type: TYPE, status: 'needs_answer', questionId: 'parked', finishedAt: 1 },
    'other-plugin-key': { untouched: true },
  });
  const invalid = 'DUET: --unsupported\nPrune old records.';
  f.expectPrompt(invalid);
  await $.agent.spawn({ tool_use_id: 'spawn-1', prompt: invalid, description: 'Prune', subagentType: TYPE,
    provider: { plugin: 'fugato', tier: 'user' }, parentModel: 'haiku', background: true, permissionMode: 'default', fork: false, name: 'native-worker', cwd: root + '/repo' });
  await $.turn.start({ agentId: 'native-agent', turnId: 'turn-1', text: invalid });
  const pruned = JSON.parse((await drain($.turn.step({ agentId: 'native-agent', turnId: 'turn-1', index: 0, model: 'haiku', messageCount: 1 }))).result.answer);
  expect(pruned.blockers[0].code).toBe('native_adapter_error');
  expect([f.store().has('native:v2:old:finished'), f.store().has('native:v2:old:parked'), f.store().has('other-plugin-key')]).toEqual([false, true, true]);
  const full: Record<string, any> = {};
  for (let i = 0; i < 128; i++) full[`native:v2:active:${i}`] = { v: 2, type: TYPE, session: 'active', agentId: `a-${i}`, status: 'running' };
  f.seed(full);
  const cappedPrompt = 'Capacity check.';
  f.expectPrompt(cappedPrompt);
  await $.agent.spawn({ tool_use_id: 'spawn-2', prompt: cappedPrompt, description: 'Cap', subagentType: TYPE,
    provider: { plugin: 'fugato', tier: 'user' }, parentModel: 'haiku', background: true, permissionMode: 'default', fork: false, name: 'native-worker', cwd: root + '/repo' });
  await $.turn.start({ agentId: 'native-agent', turnId: 'turn-2', text: cappedPrompt });
  const capped = JSON.parse((await drain($.turn.step({ agentId: 'native-agent', turnId: 'turn-2', index: 0, model: 'haiku', messageCount: 1 }))).result.answer);
  expect([capped.status, capped.blockers[0].code, f.modelCalls()]).toEqual(['blocked', 'native_capacity', 0]);
});

test('prompt.compose injects session dispatch guidance and prompt.submit attaches readiness once', async ($, on) => {
  fixture(on);
  const withAgent: any = await $.prompt.compose({ model: 'm', promptModel: 'm', surfaces: [], tools: ['Agent', 'Bash'], outputStyle: null, traits: [] });
  const guide = withAgent.sections.find((section: any) => section.id === 'fugato:native-dispatch');
  expect(guide?.scope).toBe('session');
  expect(guide?.text).toContain('fugato:codex-native');
  const noAgent: any = await $.prompt.compose({ model: 'm', promptModel: 'm', surfaces: [], tools: ['Bash'], outputStyle: null, traits: [] });
  expect(noAgent.sections.some((section: any) => section.id === 'fugato:native-dispatch')).toBe(false);
  const pluginPrompt: any = await $.prompt.submit({ text: 'Hello', wait: false, origin: { kind: 'plugin' }, context: ['Existing'] });
  expect(pluginPrompt.context).toEqual(['Existing']);
  const first: any = await $.prompt.submit({ text: 'Hello', wait: false, origin: { kind: 'composer' }, context: ['Existing'] });
  expect(first.context).toHaveLength(2);
  expect(first.context[1]).toContain('fugato:codex-native');
  const second: any = await $.prompt.submit({ text: 'Hello', wait: false, origin: { kind: 'composer' }, context: ['Existing'] });
  expect(second.context).toEqual(['Existing']);
});

test('register.mjs wires Gemini session.send steering, Answer bypass, and unconsumedSteers cards', async ($, on) => {
  const store = new Map<string, any>(), steerCalls: any[] = [], hostDeliveries: string[] = [];
  const session = 'gemini-plugin-session-1234567890-abcdef', key = `native:v2:${session}:gem-1`;
  mock.env(on, {});
  mock.clock(on, { now: 1800000000000 });
  const transcript = mock.session(on);
  on('session.id', () => ({ value: session }));
  on('store.get', (_: any, e: any) => ({ value: store.get(e.key) }));
  on('agent.list', () => ({ value: [{ id: 'gem-1', name: 'Curie', type: 'fugato:gemini-native', status: 'running' }] }));
  on('session.send', (_: any, e: any) => { hostDeliveries.push(e.text); return { isDelivered: true }; });
  on('process.run', (_: any, e: any) => {
    steerCalls.push({ argv: [...e.argv], stdin: e.init?.stdin ?? '' });
    const deliveryId = e.argv[e.argv.indexOf('--delivery-id') + 1];
    return { value: { exitCode: 0, stdout: JSON.stringify({ jobId: 'task-gem-1', deliveryId, status: 'queued', fallback: false, reason: null }), stderr: '', isStdoutTruncated: false, isStderrTruncated: false } };
  });
  store.set(key, { session, cwd: '/repo', jobId: 'task-gem-1', ownerId: 'owner-gem-1', status: 'running' });
  expect(await $.session.send({ to: 'Curie', text: 'Focus on parser tests.' })).toEqual({ isDelivered: true });
  expect(steerCalls).toHaveLength(1);
  expect(steerCalls[0].argv[steerCalls[0].argv.indexOf('--delivery-id') + 1]).toMatch(/^[A-Za-z0-9._:-]{1,64}$/);
  expect(transcript.appended().at(-1)?.message.content[0].text).toBe('Gemini steering queued.');
  expect(await $.session.send({ to: 'Curie', text: 'Answer q-1\nDeny' })).toEqual({ isDelivered: true });
  expect([steerCalls.length, hostDeliveries]).toEqual([1, ['Answer q-1\nDeny']]);
  const plain = (node: any): string => typeof node === 'string' ? node : (node.children ?? []).map(plain).join('');
  const card = reportMarkdown({ text: JSON.stringify({ status: 'completed', worker: 'Curie', jobId: 'task-gem-1',
    backend: 'antigravity', provider: 'Google Antigravity', summary: 'Done.', unconsumedSteers: [{ id: 'del-1', text: 'Check EOF.' }],
    unconsumedSteersOmitted: 2, notice: '3 mid-turn steering messages were not delivered before the Gemini turn ended.', next: null, details: null }) }, { viewport: { columns: 120 } });
  expect(plain(card)).toContain('not delivered before the Gemini turn ended');
});

test('other loops pass untouched; process and hook failures block without a model', async ($, on) => {
  const f = fixture(on);
  await f.isolation($);
  await f.errors($);
});

test('typed blockers preserve runtime recovery and only native reports are projected', async ($, on) => {
  const f = fixture(on);
  let fallbackText = '';
  const plain = (node: any): string => typeof node === 'string' ? node
    : (node.props?.text || '') + (node.children ?? []).map(plain).join('');
  on('ui.render', { component: 'AssistantMessage' }, (_, e) => { fallbackText = e.props.text; return { type: 'engine', ref: 0 }; });
  const generic = await f.report($, { status: 'blocked', blockers: [{ code: 'fixture_blocker' }] });
  const recovery = await f.report($, { status: 'blocked', blockers: [{ code: 'context_window_exceeded' }] });
  expect(recovery.next).not.toBe(generic.next);
  const next = 'fugato status predecessor --json';
  expect((await f.report($, { status: 'blocked', blockers: [{ code: 'context_window_exceeded' }, { code: 'thread_busy' }], next })).next).toBe(next);
  const render = async (text: string) => {
    const ui = await $.ui.mount({ plugin: 'fugato', surface: 'terminal', component: 'AssistantMessage', requestId: 'report', props: { text } });
    try { const tree: any = await ui.drawn(); return tree.type === 'engine' ? fallbackText : plain(tree); }
    finally { await ui.unmount(); }
  };
  const native = captures[3].events.find((event: any) => event.event === 'turn.step').result.answer;
  expect(await render(native)).not.toBe(native);
  expect(await render(JSON.stringify({ ...JSON.parse(native), details: `duet result '${JSON.parse(native).jobId}' --details` }))).toBe(await render(native));
  expect(await render(JSON.stringify({ ...JSON.parse(native), status: 'needs_answer',
    question: { text: 'Choose the fixture direction?', options: ['A', 'B'] } }))).toContain('Choose the fixture direction?');
  for (const text of ['ordinary assistant text', JSON.stringify({ status: 'completed', summary: 'ordinary JSON' }),
    JSON.stringify({ ...JSON.parse(native), data: { kept: true } })]) {
    expect(await render(text)).toBe(text);
  }
});

test('SubagentStart identifies the first native turn while discovery rejects; other types still pass through', async ($, on) => {
  const f = fixture(on);
  await f.replay($, captures[3], true);
  await f.isolation($, true);
});

test('progress is bounded, split lines survive, duplicate notices collapse, and JSON stays final-only', async ($, on) => {
  const capture: any = clone(captures[3]);
  const step = capture.events.find((e: any) => e.event === 'turn.step');
  const reload = capture.events.find((e: any) => e.event === 'reload');
  capture.events = capture.events.slice(0, capture.events.indexOf(reload));
  // The acceptance marker belongs to turn.complete, after the final chunk.
  expect(capture.processes[step.processCount].request.argv[2]).toBe('--mark-emitted');
  capture.processes = capture.processes.slice(0, step.processCount + 1);
  const task = capture.processes.find((p: any) => p.kind === 'spawn' && p.request.argv[2] === 'task');
  const lines = Array.from({ length: 245 }, (_, i) => `burst ${i}`);
  lines.splice(0, 6, 'Codex: progress · running', 'Bash(example) · Done (1s)', 'Bash(example) · Error: exit 1 (1s)',
    '✓ exit 0 · 1.0s · legacy command', '✗ legacy failure', '? Waiting for Claude: discuss · running');
  const liveOnly = ['▸ legacy command', 'Bash(example) · running'];
  const longLine = 'y'.repeat(240);
  task.chunks.unshift(
    { stream: 'stderr', text: '[1] stderr must never be progress\n' },
    { stream: 'stdout', text: '[0' },
    { stream: 'stdout', text: '] repeat\n[1] repeat\n' + liveOnly.map(text => `[2] ${text}\n`).join('') + '[2] ' + 'x'.repeat(5000) },
    { stream: 'stdout', text: '\n[3] ' + longLine + '\n' + lines.map((text, i) => `[${i + 4}] ${text}\n`).join('') },
  );
  task.timeline = [
    ...task.chunks.slice(0, 4).map((chunk: any) => ({ chunk })),
    ...['burst 244', ...liveOnly, 'burst 244'].flatMap(text => [
      { advance: 15000 }, { chunk: { stream: 'stdout', text: `[250] ${text}\n` } },
    ]),
    { advance: 30000 },
    ...task.chunks.slice(4).map((chunk: any) => ({ chunk })),
  ];
  const start = capture.notices[0];
  const usage = capture.notices.filter((n: any) => n.message.content[0].text.startsWith('Codex tokens (provider: OpenAI Codex,'));
  capture.notices = [start, ...['repeat', longLine.slice(0, 200), ...lines.slice(0, 197)].map(text => ({ agentId: 'native-agent',
    message: { type: 'system', content: [{ type: 'text', text }] } })), ...usage];
  step.chunks = [...capture.notices.slice(0, 200).map((notice: any) => ({ kind: 'thinking', index: 0,
    text: notice.message.content[0].text + '\n' })),
    ...Array.from({ length: 3 }, () => ({ kind: 'thinking', index: 0, text: expect.any(String) })),
    ...step.chunks.filter((chunk: any) => chunk.kind !== 'thinking')];
  const state: any = Object.values(capture.store)[0];
  state.finishedAt += 90000;
  state.notices = { turnId: 'turn-1', count: 200, last: 'burst 196', started: true };
  if (usage.length) Object.assign(state.notices, { count: 200 + usage.length, last: usage.at(-1).message.content[0].text, usage: true });
  const engine = { type: 'engine', ref: 0 };
  let spinner: any, toolRow: any, promptRow: any, endedLog: any, refusedRow: any;
  let replayedChunks: any[] = [], nativeSpinnerHostCalls = 0;
  const counts: number[] = [];
  const f = fixture(on, async notices => {
    if (counts.at(-1) === notices.count || ![1, 5, capture.notices.length].includes(notices.count)) return;
    counts.push(notices.count);
    expect((await spinner.drawn()).type).toBe('Box');
    expect(nativeSpinnerHostCalls).toBe(0);
    const tree = await promptRow.drawn();
    expect(tree.children[0].children[0].children[0].props.bold).toBe(true);
    expectEngine(tree, 1);
    expectEngine(await toolRow.drawn(), 0);
    endedLog = clone(tree);
  });
  on('ui.render', { component: 'Spinner' }, () => { nativeSpinnerHostCalls++; return engine as any; });
  on('ui.render', { component: 'ToolUse' }, () => engine as any);
  on('ui.render', { component: 'UserMessage' }, () => engine as any);
  spinner = await $.ui.mount({ plugin: 'fugato', surface: 'terminal', component: 'Spinner', requestId: 'native-agent',
    props: { word: 'Working', message: null, suffix: '…', mode: 'thinking' } });
  promptRow = await $.ui.mount({ plugin: 'fugato', surface: 'terminal', component: 'UserMessage',
    requestId: 'native-agent:turn-1', props: { text: capture.events.find((event: any) => event.event === 'turn.start').input.text,
      origin: { kind: 'unclassified' }, isExpanded: true } });
  toolRow = await $.ui.mount({ plugin: 'fugato', surface: 'terminal', component: 'ToolUse', requestId: 'spawn-1',
    props: { tool_use_id: 'spawn-1', tool: 'Agent', input: { subagent_type: TYPE },
      isRunning: false, isErrored: false, isInterrupted: false } });
  try {
    expectEngine(await spinner.drawn());
    nativeSpinnerHostCalls = 0;
    replayedChunks = await f.replay($, capture);
    expect(counts).toEqual([1, 5, capture.notices.length]);
    const plainRow = (node: any): string => typeof node === 'string' ? node : (node.children ?? []).map(plainRow).join('');
    expect(endedLog.children.some((row: any) => /^running · /.test(plainRow(row)))).toBe(false);
    const ended = await promptRow.drawn();
    expect(ended.children).toEqual(endedLog.children);
    expect(ended.children.some((row: any) => /^done(?: · |$)/.test(plainRow(row)))).toBe(false);
    expect(f.notices().filter((notice: any) => liveOnly.includes(notice.message.content[0].text))).toHaveLength(0);
    await $.turn.start({ agentId: 'native-agent', turnId: 'refused-turn', text: 'x'.repeat(65537) });
    const refused = await drain($.turn.step({ ...step.input, turnId: 'refused-turn' }));
    expect(JSON.parse(refused.result.answer).status).toBe('blocked');
    refusedRow = await toolRow.drawn();
    expectEngine(refusedRow);
  } finally {
    for (const ui of [spinner, toolRow, promptRow]) await ui.unmount();
  }
  expect(capture.notices).toHaveLength(200 + usage.length);
  const thinking = replayedChunks.filter((chunk: any) => chunk.kind === 'thinking');
  expect(thinking).toHaveLength(203);
  expect(thinking.every((chunk: any) => chunk.text.trimEnd().length <= 200)).toBe(true);
  expect(step.result.answer.includes('burst') || step.result.answer.includes('repeat')).toBe(false);
  const append = await faultKeepalives('append'), queue = await faultKeepalives('queue'), display = await displayReplay();
  expect({ append, queue, display }).toEqual({
    append: { thinking: 4, notices: 1, finalChunks: 0, liveUpdates: 3 },
    queue: { maxHeartbeatPending: 1, heartbeatPending: 1 }, display: {
      parent: engine, unidentified: engine, decorated: [true, true, true], firstRetained: true, oldTurnsRetained: [true, true],
      phases: [['claude'], ['claude', 'claude'], ['success', 'claude'], ['success', 'success']], appendCalls: 15,
      binding: { followupLog: true, normalizedId: true, ambiguousPrefix: engine, nonCoordinator: engine, unmatchedCoordinator: engine,
        echoOrder: [engine, engine], echoRetained: [engine, engine], bareFallback: engine, unappended: true },
      projection: { hostNodes: 1, promptAndLogKept: true, nonNative: engine, fallback: engine, renderAccess: [] }
    } });
});

test('compact logs retain failed and unfamiliar commands beside folded exploration', () => {
  const cmd = (text: string, result = 'Done') => logEntry(`Bash(${text}) · ${result}`);
  const folded = foldEntries([cmd('cat a'), cmd('rg --files lib'), cmd('node change.mjs', 'Error: exit 1')]);
  expect(folded.map((e: any) => [e.title, e.detail, e.result])).toEqual([
    ['explored', '2 commands · cat, rg', 'Done'],
    ['Bash(node change.mjs)', undefined, 'Error: exit 1'],
  ]);
  for (const unsafe of ['cat b > output', 'find . -de"lete"', 'rg --pre=script x b']) {
    const entries = foldEntries(['cat a', unsafe, 'cat c'].map(v => cmd(v)));
    expect(entries).toHaveLength(3);
    expect(entries.some((e: any) => e.title === 'explored')).toBe(false);
  }
  const active = foldEntries([cmd('cat a', 'running'), cmd('cat a'), cmd('rg x b', 'Error: exit 3')]);
  expect(active).toHaveLength(3);
});

test('each turn gives its final status to the report or to the interrupted feed, never both', async () => {
  await displayReplay(async ({ run, setColumns, setPane }: any) => {
    setPane();
    const plain = (node: any): string => typeof node === 'string' ? node : (node.children ?? []).map(plain).join('');
    const rows = (node: any): string[] => typeof node === 'string' ? []
      : node.type === 'Box' && node.children?.[0]?.type === 'Text' ? [plain(node)] : (node.children ?? []).flatMap(rows);
    for (const status of ['completed', 'needs_input', 'interrupted']) {
      setColumns(120);
      const stopped = status === 'interrupted';
      const word = status === 'completed' ? 'done' : status === 'needs_input' ? 'asks Claude' : 'interrupted';
      const result = await run(`status-${status}`, 'turn-1', true,
        ['Codex: Progress stays visible.', `Codex: [${status}] Duplicate closing summary.`, 'Bash(npm test) · Done (2s)'],
        `Check ${status}.`, undefined, false, { elapsedMs: 68000, report: {
          status, worker: 'Benett', summary: `Final ${status}.`, usage: { totalTokens: 200000 },
          ...(status === 'needs_input' ? { question: { text: 'Which branch?', options: ['main', 'rc-int'] } } : {}) } });
      const final = `${word} · 1m 8s · /fugato-live Benett`;
      expect(rows(result.tree).filter(row => row === final)).toHaveLength(stopped ? 1 : 0);
      if (stopped) expect(rows(result.tree).slice(-2)).toEqual([' ', final]);
      expect(plain(result.tree)).not.toContain('Duplicate closing summary.');
      expect(plain(result.tree)).toContain('Progress stays visible.');
      expect(result.summaries.some((tree: any) => plain(tree).includes('  ✓ npm test · 2s'))).toBe(true);
      expect(plain(await result.spinner())).toBe('');
      expect(result.phases.every((phase: any) => !rows(phase).some(row => row.startsWith('running · ')))).toBe(true);
      for (const columns of [0, 20, 60, 120]) {
        setColumns(columns);
        const report = await result.drawReport();
        if (columns >= 60) {
          expect(rows(report).at(-1)).toBe(`${word} · 1m 8s · 200k tokens · /fugato-live Benett`);
          expect(rows(await result.redraw()).some(row => row === final)).toBe(false);
        }
        expect([...rows(report), ...rows(await result.redraw())].every(row => textWidth(row) <= columns)).toBe(true);
      }
    }
  });
});
