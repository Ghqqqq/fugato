// Run: node --test plugins/codex/tests/native-integration.mjs
// Replays fresh real-companion captures from a temporary plugin copy.
// Set UPDATE_NATIVE_CAPTURES=1 to also replace the tracked replay fixtures.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { installFakeCodex as installStaticFakeCodex } from '../../../tests/fake-codex-fixture.mjs';
import { installFakeAntigravity } from '../../../tests/fake-antigravity-fixture.mjs';
import { register } from '../hooks/register.mjs';
import { AGENT_TYPE, promptHeader, parsePrompt, reportMarkdown, logRows, command } from '../hooks/native-agent.mjs';
import { AGENT_NAMES } from '../scripts/lib/agent-names.mjs';
import { instructionInventory } from '../hooks/claude-memory.mjs';
import { EXECUTOR_FRAMING, writeClaudeSnapshot } from '../scripts/lib/claude-memory.mjs';
import { claimUnreported, confirmNoticed, isC2Report } from '../scripts/lib/report-delivery.mjs';
import { updateJob } from '../scripts/lib/state.mjs';
import { register as reportHooks } from '../hooks/report-delivery.mjs';
import { lifecycleStoreSize } from '../hooks/lifecycle-hooks.mjs';
import { ack as forumAck, createRoom, listRooms, postEvent, readRoom, setStatus, updateMember, pending as forumPending } from '../scripts/lib/forum.mjs';

const plugin = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const captures = [];
const roots = [];
// Every fixture retains its own state and process ledger while executable
// bytes are shared. No broker, job, adapter store or Codex thread is shared.
const suiteRoot = process.env.CODEX_COMPANION_TEST_ROOT;
const cacheRoot = fs.mkdtempSync(path.join(suiteRoot, 'native-codex-'));
let gitTemplate;
function initGitRepo(cwd) {
  if (!gitTemplate) {
    gitTemplate = path.join(cacheRoot, 'repo');
    fs.mkdirSync(gitTemplate);
    const result = spawnSync('git', ['init', '-q', gitTemplate]);
    assert.equal(result.status, 0, result.stderr?.toString());
  }
  fs.cpSync(path.join(gitTemplate, '.git'), path.join(cwd, '.git'), { recursive: true });
}
function installFakeCodex(dir, behavior, mutable) {
  return installStaticFakeCodex(dir, behavior, { mutable: Boolean(mutable) });
}
const clone = value => JSON.parse(JSON.stringify(value));
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check) {
  for (const deadline = Date.now() + 20000; Date.now() < deadline; await delay(25)) {
    const value = await check();
    if (value) return value;
  }
  throw new Error('Fixture did not reach the expected state');
}

function fixture(behavior, name = 'native-worker', { mutable = false, memoryStore = false, hostOnly = false } = {}) {
  const root = fs.mkdtempSync(path.join(suiteRoot, 'native-'));
  roots.push(root);
  for (const part of ['bin', 'repo', 'home', 'normal']) fs.mkdirSync(`${root}/${part}`);
  if (!hostOnly) {
    installFakeCodex(`${root}/bin`, behavior, mutable);
    initGitRepo(`${root}/repo`);
  }
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith('CODEX_') || key.startsWith('CLAUDE_')) delete env[key];
  Object.assign(env, { HOME: `${root}/home`, USERPROFILE: `${root}/home`, CODEX_HOME: `${root}/normal`,
    CODEX_SQLITE_HOME: `${root}/normal`, CODEX_COMPANION_NORMAL_HOME: `${root}/normal`, CODEX_COMPANION_NORMAL_SQLITE_HOME: `${root}/normal`,
    CODEX_COMPANION_HOME: `${root}/isolated`, CODEX_COMPANION_BIN: `${root}/bin/codex`,
    FUGATO_ANTIGRAVITY_BIN: `${root}/bin/missing-agy`,
    CLAUDE_PLUGIN_DATA: `${root}/data`, CODEX_COMPANION_TEST_MODE: '1', CODEX_COMPANION_TEST_ROOT: suiteRoot,
    CODEX_FIXTURE_STATE_PATH: `${root}/bin/fake-codex-state.json`,
    CODEX_COMPANION_TEST_PROCESSES: `${root}/processes`, CODEX_COMPANION_BROKER_IDLE_SEC: '2' });
  const storeFile = `${root}/adapter-store.json`;
  fs.writeFileSync(storeFile, '{}');
  // Pure host interleavings use a serialized in-memory store. Integration
  // cases retain the disk store, including reload/persistence-gap captures.
  let memory = {};
  const readStore = () => memoryStore ? clone(memory) : JSON.parse(fs.readFileSync(storeFile, 'utf8'));
  const setStore = data => {
    if (memoryStore) memory = clone(data);
    else fs.writeFileSync(storeFile, JSON.stringify(data));
  };
  const jobs = () => {
    const directory = `${root}/isolated/duet/sessions/native-session`;
    return fs.existsSync(directory) ? fs.readdirSync(directory).filter(name => name.endsWith('.json')).map(name => {
      const marker = JSON.parse(fs.readFileSync(`${directory}/${name}`, 'utf8'));
      return JSON.parse(fs.readFileSync(marker.jobFile, 'utf8'));
    }) : [];
  };
  const capture = { behavior, events: [], processes: [], notices: [] };
  const pluginState = new Map();
  let now = 1800000000000;
  const timers = new Set();
  let controller = new AbortController(), agents = [], hooks, toolHooks;
  let modelCalls = 0, onWait, syntheticUsage;
  const $ = {
    plugin: { name: 'fugato', root: plugin },
    session: { id: async () => 'native-session', cwd: async () => `${root}/repo`, root: async () => `${root}/repo`,
      append: async notice => { capture.notices.push(clone(notice)); return { message: notice.message, uuid: String(capture.notices.length) }; } },
    agent: { list: async () => agents },
    state: {
      get: async ref => clone(pluginState.get(`${ref.plugin}:${ref.key}`) ?? { version: 0 }),
      set: async (ref, value, { ifVersion } = {}) => {
        const key = `${ref.plugin}:${ref.key}`, version = pluginState.get(key)?.version ?? 0;
        if (ifVersion !== undefined && ifVersion !== version) return { isSet: false, version };
        pluginState.set(key, { value: clone(value), version: version + 1 });
        return { isSet: true, version: version + 1 };
      },
    },
    settings: { read: async () => ({}) },
    env: { get: async name => env[name], set: async (name, value) => { env[name] = value; } },
    clock: { now: async () => now, every(ms, fn) {
      const timer = { ms, due: now + ms, fn }; timers.add(timer);
      return { cancel: () => timers.delete(timer) };
    }, after(ms, fn) {
      const timer = { ms, due: now + ms, fn, once: true }; timers.add(timer);
      return { cancel: () => timers.delete(timer) };
    } },
    fs: { stat: async file => {
      const stat = fs.statSync(file);
      return { kind: stat.isDirectory() ? 'dir' : 'file', realPath: fs.realpathSync(file), size: stat.size, mtimeMs: stat.mtimeMs };
    },
      exists: async file => fs.existsSync(file),
      write: async (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); } },
    store: {
      get: async key => memoryStore ? (key in memory ? clone(memory[key]) : undefined) : readStore()[key],
      keys: async () => Object.keys(memoryStore ? memory : readStore()),
      delete: async key => {
        if (memoryStore) delete memory[key];
        else { const data = readStore(); delete data[key]; setStore(data); }
      },
      set: async (key, value) => {
        if (memoryStore) memory[key] = clone(value);
        else setStore({ ...readStore(), [key]: value });
      },
    },
    model: new Proxy({}, { get() { modelCalls++; throw new Error('Forbidden model request'); } }),
    process: {
      spawn(request) {
        const record = { kind: 'spawn', request: clone(request), chunks: [] };
        capture.processes.push(record);
        let settle, fail;
        const result = new Promise((resolve, reject) => { settle = resolve; fail = reject; });
        // Observe rejection even if the caller exits the stream early.
        result.catch(() => {});
        const signal = controller.signal;
        async function* stream() {
          const child = spawn(request.argv[0], request.argv.slice(1), {
            cwd: request.cwd, env: { ...env, ...request.env }, stdio: ['pipe', 'pipe', 'pipe'],
          });
          const queue = [];
          let wake, ended = false, error, unread = 0;
          // 2.1.302 ProcessSpawnChunk: cap unread text at 1,048,576 characters,
          // apply backpressure, and settle result after the stream is drained.
          const push = value => {
            queue.push(value); unread += value.text.length;
            if (unread >= 1048576) { child.stdout.pause(); child.stderr.pause(); }
            wake?.();
          };
          child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
          child.stdout.on('data', text => push({ stream: 'stdout', text }));
          child.stderr.on('data', text => push({ stream: 'stderr', text }));
          child.on('error', value => { error = value; ended = true; wake?.(); });
          child.on('close', (code, signal) => { record.exit = { code, signal }; ended = true; wake?.(); });
          const kill = () => child.kill('SIGTERM');
          signal.addEventListener('abort', kill, { once: true });
          child.stdin.end(request.input ?? '');
          // Stop an attached owner, even when the initial task now waits for
          // the whole turn instead of handing off to a separate wait process.
          const stopTimer = onWait && ['task', 'answer', 'wait'].includes(request.argv[2]) ? setInterval(() => {
            if (jobs().some(job => job.ownerWaitPid === child.pid && job.turnId)) { clearInterval(stopTimer); onWait(); }
          }, 25) : null;
          try {
            while (!ended || queue.length) {
              if (!queue.length) { await new Promise(resolve => { wake = resolve; }); wake = undefined; continue; }
              const chunk = queue.shift(); unread -= chunk.text.length;
              if (unread < 1048576) { child.stdout.resume(); child.stderr.resume(); }
              record.chunks.push(chunk); record.timeline?.push({ chunk }); yield chunk;
            }
            if (error) throw error;
            // The hook host rejects an aborted stream even if the child wrote
            // owner_stopped before exiting; that output is not a return value.
            if (signal.aborted) {
              record.error = `$.process.spawn(${request.argv[0]}) aborted`;
              throw Object.assign(new Error(record.error), { name: 'AbortError' });
            }
            if (syntheticUsage && request.argv[2] === 'task') {
              const report = JSON.parse(record.chunks.filter(c => c.stream === 'stdout').map(c => c.text).join('').trim().split('\n').at(-1));
              const chunk = { stream: 'stdout', text: JSON.stringify({ ...report, usage: syntheticUsage }) + '\n' };
              record.chunks.push(chunk); record.timeline?.push({ chunk }); yield chunk;
            }
            settle(record.exit); return record.exit;
          } catch (error) { fail(error); throw error; }
          finally {
            clearInterval(stopTimer); signal.removeEventListener('abort', kill);
            if (!ended) { kill(); fail(new Error('Spawn stream closed before EOF')); }
          }
        }
        return Object.assign(stream(), { result });
      },
      async run(argv, init) {
        // Claude Code 2.1.302 refuses host process calls in a dispatch aborted
        // from /tasks (observed live); turn.complete runs as its own dispatch.
        if (controller.signal.aborted) throw new Error(`$.process.run(${argv[0]}) aborted`);
        const result = spawnSync(argv[0], argv.slice(1), {
          cwd: init.cwd, env: { ...env, ...init.env }, input: init.stdin, encoding: 'utf8', timeout: init.timeoutMs,
        });
        if (result.error) throw result.error;
        const value = { exitCode: result.status, stdout: result.stdout, stderr: result.stderr,
          isStdoutTruncated: false, isStderrTruncated: false };
        capture.processes.push({ kind: 'run', request: { argv, init }, value });
        return value;
      },
    },
  };
  function reload(record = true, install = register) {
    if (record) capture.events.push({ event: 'reload', store: readStore() });
    hooks = new Map(); toolHooks = [];
    install((event, matcher, fn) => {
      if (typeof matcher === 'function') fn = matcher;
      const entry = { fn, matcher: typeof matcher === 'function' ? null : matcher };
      if (event === 'tool.call') toolHooks.push(entry);
      else hooks.set(event === 'ui.render' ? `${event}:${matcher.component}` : event, entry);
      return { catch(handler) { entry.catch = handler; } };
    });
  }
  reload(false);
  async function invoke(event, input, bottom, onChunk) {
    const e = clone(input), record = { event, input: e };
    capture.events.push(record);
    let called = false, cached;
    const next = Object.assign(input => {
      if (called && event !== 'turn.step') return cached;
      called = true;
      return cached = bottom(input);
    }, { signal: controller.signal });
    // Roundtable's unfiltered post-tool hook composes with the native Agent
    // matcher; model the host's hook frames instead of overwriting either one.
    const hook = event === 'tool.call' ? { fn: async ($, e, next) => {
      const dispatch = async (index, input) => {
        const current = toolHooks[index];
        if (!current) return next(input);
        const onward = Object.assign(value => dispatch(index + 1, value), { signal: next.signal });
        if (current.matcher?.tool && current.matcher.tool !== input.tool) return onward(input);
        try { return await current.fn($, input, onward); }
        catch (error) { if (!current.catch) throw error; return current.catch($, input, onward); }
      };
      return dispatch(0, e);
    } } : hooks.get(event === 'ui.render' ? `${event}:${e.component}` : event);
    if (event === 'turn.step') {
      const value = (async function* () {
        try { return yield* (hook ? hook.fn($, e, next) : next(e)); }
        catch (error) { if (!hook?.catch) throw error; return yield* hook.catch($, e, next); }
      })();
      const chunks = []; let step;
      do {
        step = await value.next();
        if (!step.done) {
          chunks.push(step.value); record.chunks = chunks;
          if (onChunk) await onChunk(step.value);
        }
      } while (!step.done);
      record.chunks = chunks; record.result = step.value; record.processCount = capture.processes.length;
      assert.equal(step.value.usage, null);
      assert.deepEqual(chunks.at(-1), { kind: 'stop', stopReason: 'end_turn', usage: null });
      assert.equal(chunks.filter(c => c.kind === 'text').map(c => c.text).join(''), step.value.answer);
      return step.value;
    }
    try { record.result = await (hook ? hook.fn($, e, next) : next(e)); }
    catch (error) { if (!hook?.catch) throw error; record.result = await hook.catch($, e, next); }
    return record.result;
  }
  async function turn(text, number, aborted = false, options = {}) {
    controller = new AbortController();
    let rewritten;
    const agentId = options.agentId ?? 'native-agent';
    const agentType = options.agentType ?? AGENT_TYPE;
    const toolUseId = options.agentId ? `spawn-${agentId}-${number}` : `spawn-${number}`;
    let agentName = options.name ?? (number > 1 ? agents.find(agent => agent.id === agentId)?.name ?? name : name);
    if (options.toolCall || options.effort || options.isolation || agentName === null) await invoke('tool.call', { tool: 'Agent', tool_use_id: toolUseId,
      subagent_type: agentType, description: 'Native fake task', prompt: text, effort: options.effort, isolation: options.isolation,
      ...(agentName === null ? {} : { name: agentName }), ...(number > 1 ? { resume: agentId } : {}) },
    async e => { agentName = e.name; return options.toolResult ?? { result: {} }; });
    const spawnInput = { tool_use_id: toolUseId, prompt: text, description: 'Native fake task',
      subagentType: agentType, provider: { plugin: 'fugato', tier: 'user' }, parentModel: 'haiku',
      background: options.background ?? true, permissionMode: options.permissionMode ?? 'default',
      fork: false, name: agentName, cwd: `${root}/repo`,
      ...(options.teammate ? { isTeammate: true } : {}),
      ...(number > 1 ? { resume: { agentId } } : {}) };
    const spawning = options.wake ? Promise.resolve(rewritten = text) : invoke('agent.spawn', spawnInput, async e => {
      rewritten = e.prompt;
      agents = [...agents.filter(agent => agent.id !== agentId), { id: agentId, type: agentType, name: e.name, description: e.description, status: 'running',
        ...(options.teammate ? { teammateId: `${e.name}@fixture` } : {}) }];
      return { model: 'haiku', agentId, ...(options.teammateId ? { teammateId: options.teammateId } : {}) };
    });
    await spawning;
    const recipient = agents.find(agent => agent.id === agentId);
    if (recipient?.type === 'fugato:gemini-native') recipient.status = 'running';
    await options.afterSpawn?.();
    await invoke('turn.start', { agentId, turnId: `turn-${number}`, text: rewritten }, async e => ({ turnId: e.turnId }));
    const result = await invoke('turn.step', { agentId, turnId: `turn-${number}`, index: 0, model: 'haiku', effort: 'low', messageCount: 1 }, async function* () {
      modelCalls++; throw new Error('Claude model bottom was reached');
    }, options.onChunk);
    if (aborted) controller = new AbortController();
    await options.beforeComplete?.();
    const completion = await invoke('turn.complete', { agentId, turnId: `turn-${number}`,
      answer: aborted ? '' : result.answer, durationMs: 1, isAborted: aborted, reason: aborted ? 'aborted' : 'answer' }, async e => ({ text: e.answer }));
    if (!aborted) assert.equal(completion.text, result.answer);
    assert.equal(modelCalls, 0);
    if (recipient?.type === 'fugato:gemini-native') recipient.status = 'completed';
    return JSON.parse(result.answer);
  }
  function save() {
    capture.store = readStore();
    // The engine replay has no host HOME and its own capability cache. Both
    // helper calls are tested directly below, independently of replay order.
    const replayed = process => !process.request.argv[1]?.endsWith('/scripts/lib/setup-config.mjs')
      && !(process.request.argv[2] === 'help' && process.request.argv[3] === '--native-capabilities');
    const replay = { ...capture, processes: capture.processes.filter(replayed).map(trimCaptureProcess), events: capture.events.map(event =>
      event.processCount === undefined ? event : { ...event, processCount: capture.processes.slice(0, event.processCount).filter(replayed).length }) };
    // Only fixture paths are replaced; every report/chunk originated in a child.
    const clean = JSON.stringify(replay).replaceAll(process.execPath, '/host/node').replaceAll(plugin, '/plugin').replaceAll(root, '/private/tmp/duet14-g-fixture');
    captures.push(JSON.parse(clean));
  }
  async function advance(ms) {
    const record = capture.processes.find(p => p.kind === 'spawn' && !p.exit && ['task', 'wait', 'answer'].includes(p.request.argv[2]));
    assert.ok(record, 'Heartbeat must occur while process I/O is pending');
    record.timeline ||= record.chunks.map(chunk => ({ chunk }));
    record.timeline.push({ advance: ms });
    const end = now + ms;
    for (;;) {
      const timer = [...timers].filter(t => t.due <= end).sort((a, b) => a.due - b.due)[0];
      if (!timer) break;
      now = timer.due; timer.due += timer.ms; if (timer.once) timers.delete(timer); await timer.fn();
      await delay(0);
    }
    now = end;
    await delay(0);
  }
  return { abort: () => controller.abort(), root, $, turn, reload, readStore, save, invoke, env, capture, jobs, advance, timers,
    withUsage: usage => { syntheticUsage = usage; },
    setStore,
    codexState: () => JSON.parse(fs.readFileSync(`${root}/bin/fake-codex-state.json`, 'utf8')),
    // Stop as a person would: after the early handle lookup has run.
    stopOnWait: (beforeStop = async () => {}) => { onWait = async () => { await advance(1500); await beforeStop(); controller.abort(); }; },
  };
}

function steeringInbox(f, job) {
  const marker = JSON.parse(fs.readFileSync(`${f.root}/isolated/duet/sessions/native-session/${job.id}.json`, 'utf8'));
  return JSON.parse(fs.readFileSync(marker.jobFile.replace(/\.json$/, '.steering.json'), 'utf8'));
}
function steer(f, job, deliveryId, text) {
  const result = spawnSync(process.execPath, [plugin + '/bin/fugato', 'steer', job.id,
    '--delivery-id', deliveryId, '--cwd', `${f.root}/repo`, '--session', 'native-session'],
  { env: f.env, input: text, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

function nativeRoom(f, personas = ['critic']) {
  const env = { ...f.env, CODEX_COMPANION_SESSION_ID: 'native-session' };
  const room = createRoom({ sessionId: 'native-session', workspaceRoot: `${f.root}/repo`, goal: 'Reach a checked shared result',
    members: personas.map(persona => ({ name: persona, persona, model: 'gpt-6-astra', effort: 'high' })) }, env);
  return { room, env, header: `DUET: --roundtable ${room.roomId} --persona critic\n`,
    post: (kind, mentions = [], title = 'Check the candidate') => postEvent(room.roomId, { kind: 'chair', name: 'chair' },
      { kind, mentions, title, body: 'Fixture forum update' }, env) };
}
async function notifierTick(f) {
  await f.invoke('session.start', {}, async () => ({}));
  const ticks = [...f.timers].filter(timer => timer.ms === 10000);
  assert.equal(ticks.length, 1, 'One notifier per session, including repeated registration/start');
  f.wakes ||= [];
  f.$.session.send = async input => { f.wakes.push(clone(input)); return { isDelivered: true }; };
  return async () => {
    const before = f.wakes.length;
    await ticks[0].fn();
    assert.equal(f.wakes.length, before, 'Timer-origin sends would skip every native hook');
  };
}
const roundtableWakes = f => f.wakes || [];
const wakePass = (f, input = {}, bottom = async () => ({ result: { text: 'Tool result' } })) =>
  f.invoke('tool.call', { tool: 'Bash', command: 'fugato roundtable status', tool_use_id: 'roundtable-tool', ...input }, bottom);
async function receiveNotice(f, notice, number) {
  // A tool-hook-origin send excludes only that tool frame; the member's
  // native turn hooks still run. Timer-origin sends must never reach here.
  return f.turn('The coordinator sent a message while you were working:\n' + notice.text +
    '\n\nAddress this before completing your current task.', number, false, { wake: true });
}
const okRun = payload => ({ exitCode: 0, stdout: typeof payload === 'string' ? payload : JSON.stringify(payload) + '\n',
  stderr: '', isStdoutTruncated: false, isStderrTruncated: false });
function stubRun(f, handler) {
  f.$.process.run = async (argv, init = {}) => {
    const value = await handler(argv, init);
    f.capture.processes.push({ kind: 'run', request: { argv, init }, value });
    return value;
  };
}
function stubSpawn(f, handler) {
  f.$.process.spawn = request => {
    const record = { kind: 'spawn', request: clone(request), chunks: [] };
    f.capture.processes.push(record);
    let settle, fail;
    const result = new Promise((resolve, reject) => { settle = resolve; fail = reject; });
    result.catch(() => {});
    async function* stream() {
      try {
        const { chunks = [], exit = { code: 0, signal: null }, error } = await handler(request, record);
        for (const chunk of chunks) { record.chunks.push(chunk); yield chunk; }
        record.exit = exit;
        if (error) { record.error = error.message; throw error; }
        settle(exit);
        return exit;
      } catch (err) { fail(err); throw err; }
    }
    return Object.assign(stream(), { result });
  };
}
function roundtableUnit(personas = ['critic'], name = 'critic') {
  const f = fixture('unused', name, { hostOnly: true, memoryStore: true }), rt = nativeRoom(f, personas);
  const jobs = new Map(), agents = [];
  let seq = 0;
  f.$.agent.list = async () => agents;
  const seedSeat = async (persona = 'critic', opts = {}) => {
    const agentId = opts.agentId ?? 'native-agent', jobId = opts.jobId ?? `task-${persona}-${++seq}`;
    const threadId = opts.threadId ?? `thr-${persona}`, ownerId = opts.ownerId ?? `owner-${jobId}`;
    const room = opts.room ?? rt, type = opts.type ?? AGENT_TYPE;
    const state = { v: 2, type, session: 'native-session', agentId, name: opts.name ?? persona,
      turnId: opts.turnId ?? 'turn-1', permissionMode: 'default', claudePermissionMode: 'default',
      cwd: opts.cwd ?? `${f.root}/repo`, nativeHostCwd: `${f.root}/repo`,
      roundtable: { roomId: room.room.roomId, persona },
      jobId, ownerId, threadId, worker: opts.name ?? persona, status: opts.status ?? 'completed',
      ...(type === 'fugato:gemini-native' ? { backend: 'antigravity' } : {}),
      answeredTurn: opts.turnId ?? 'turn-1', finishedAt: 1800000000000, ...opts.state };
    await f.$.store.set(`native:v2:native-session:${agentId}`, state);
    const agent = { id: agentId, type, name: state.name, status: opts.agentStatus ?? 'completed' };
    agents.push(agent);
    const job = { id: jobId, sessionId: 'native-session', dispatchSessionId: 'native-session',
      ownerId, threadId, agentName: state.name, status: opts.jobStatus ?? 'completed',
      turnEnded: (opts.jobStatus ?? 'completed') === 'completed',
      request: { cwd: state.cwd, roundtable: state.roundtable, ...(state.backend ? { backend: state.backend } : {}) }, ...opts.job };
    jobs.set(jobId, job);
    updateMember(room.room.roomId, persona, { status: 'active', jobIds: [jobId], threadId, ...(opts.member ?? {}) }, room.env);
    return { state, agent, job, key: `native:v2:native-session:${agentId}`,
      rtKey: `native:roundtable:v1:native-session:${room.room.roomId}:${persona}` };
  };
  stubRun(f, async (argv, init) => {
    if (argv[0] === 'node' && argv[1] === '-p') return okRun(`${process.execPath}\n`);
    if (argv[2] === 'forum' && argv[3] === 'pending') {
      const page = argv.includes('--delivery') ? JSON.parse(init.stdin || '{}') : null;
      const rows = listRooms('native-session', rt.env).filter(r => r.status === 'open').flatMap(r =>
        forumPending(r.roomId, { chairAfter: page?.chairs?.[r.roomId] ?? 0, limit: page ? 20 : 5000 }, rt.env)
          .map(entry => ({ roomId: r.roomId, roomStatus: r.status, ...entry })));
      return okRun(rows);
    }
    if (argv[2] === 'roundtable' && argv[3] === 'status') {
      const room = readRoom(argv[4], rt.env);
      return okRun({ roomId: argv[4], status: room.status, sessionId: 'native-session',
        members: room.members.map(({ name: m, persona, threadId, status, jobIds, abandonedJobIds }) =>
          ({ name: m, persona, threadId, status, jobIds: jobIds.slice(-20), abandonedJobIds: abandonedJobIds?.slice(-20) })) });
    }
    if (argv[2] === 'forum' && argv[3] === 'ack') {
      return okRun(forumAck(argv[4], argv[argv.indexOf('--member') + 1], Number(argv[argv.indexOf('--upto') + 1]), rt.env, { sealed: argv.includes('--sealed') }));
    }
    if (argv[2] === 'forum' && argv[3] === 'member') {
      return okRun(updateMember(argv[4], argv[argv.indexOf('--member') + 1], { status: argv[argv.indexOf('--status') + 1] }, rt.env));
    }
    if (argv[2] === 'status') {
      if (argv[3] === '--all') { const all = [...jobs.values()]; return okRun({ running: [], latestFinished: all.at(-1) ?? null, recent: all.slice(0, -1) }); }
      return okRun({ job: jobs.get(argv[3]) });
    }
    if (argv[2] === 'steer') return okRun({ jobId: argv[3], deliveryId: argv[argv.indexOf('--delivery-id') + 1], status: 'deferred', fallback: true });
    throw new Error(`Unexpected roundtableUnit run: ${argv.join(' ')}`);
  });
  stubSpawn(f, async request => {
    const jobId = `task-stub-${++seq}`, ownerId = `owner-${jobId}`;
    const nonce = request.argv.includes('--dispatch-nonce') ? request.argv[request.argv.indexOf('--dispatch-nonce') + 1] : undefined;
    const prev = [...jobs.values()].at(-1);
    const job = { id: jobId, sessionId: 'native-session', dispatchSessionId: 'native-session', ownerId,
      threadId: prev?.threadId ?? 'thr-stub', agentName: prev?.agentName ?? name, status: 'completed', turnEnded: true,
      dispatchNonce: nonce, request: { cwd: request.cwd, roundtable: prev?.request?.roundtable } };
    jobs.set(jobId, job);
    if (prev?.request?.roundtable) {
      const m = readRoom(prev.request.roundtable.roomId, rt.env).members.find(x => x.persona === prev.request.roundtable.persona);
      if (m) updateMember(prev.request.roundtable.roomId, m.persona, { jobIds: [...m.jobIds, jobId] }, rt.env);
    }
    return { chunks: [{ stream: 'stdout', text: JSON.stringify({ status: 'completed', worker: job.agentName, jobId, summary: 'Stub done.' }) + '\n' }] };
  });
  return { f, rt, jobs, agents, seedSeat };
}

test('native roundtable header preserves caller identity and same-thread binding', async () => {
  const f = fixture('review-ok', 'critic'), rt = nativeRoom(f);
  await f.turn(rt.header + 'Give an independent first result.', 1);
  const first = f.jobs()[0];
  assert.equal(first.agentName, 'critic');
  assert.deepEqual(first.request.roundtable, { roomId: rt.room.roomId, persona: 'critic' });
  assert.deepEqual(f.readStore()['native:v2:native-session:native-agent'].roundtable, first.request.roundtable);
  await f.turn(rt.header + 'Continue the same roundtable.', 2);
  const second = f.jobs().find(job => job.id !== first.id);
  assert.equal(second.threadId, first.threadId);
  assert.deepEqual(second.request.roundtable, first.request.roundtable);
  const tasks = f.capture.processes.filter(call => call.kind === 'spawn' && call.request.argv[2] === 'task');
  assert.ok(tasks[0].request.argv.includes('--roundtable'));
  assert.ok(tasks[0].request.argv.includes('--persona'));
  assert.equal(tasks[1].request.argv.includes('--roundtable'), false);
  assert.equal(tasks[1].request.argv.includes('--persona'), false);
  const invalid = fixture('review-ok', 'critic');
  assert.equal((await invalid.turn('DUET: --roundtable rt-test-room\nMissing persona.', 1)).status, 'blocked');
  assert.equal((await invalid.turn('DUET: --roundtable rt-test-room --persona unknown\nUnknown persona.', 2)).status, 'blocked');
  assert.equal(invalid.jobs().length, 0);
});

test('roundtable notifier steers a running member once through the durable inbox', async () => {
  const f = fixture('steer-applied', 'critic'), rt = nativeRoom(f);
  const pending = f.turn(rt.header + 'Work until the forum notice arrives.', 1);
  try {
    await until(() => f.jobs().find(job => job.turnId));
    await f.advance(1500);
    const event = rt.post('decision');
    const tick = await notifierTick(f);
    // Lose the steering receipt and then the ack; neither may replay the seq.
    const run = f.$.process.run;
    let ackFailed = false, receiptLost = false, release, entered;
    const gate = new Promise(resolve => { release = resolve; });
    const waiting = new Promise(resolve => { entered = resolve; });
    f.$.process.run = async (argv, init) => {
      if (argv[2] === 'forum' && argv[3] === 'pending' && !entered.done) {
        entered.done = true; entered(); await gate;
      }
      if (argv[2] === 'forum' && argv[3] === 'ack' && !ackFailed) { ackFailed = true; throw new Error('Lost ack'); }
      const result = await run(argv, init);
      if (argv[2] === 'steer' && !receiptLost) { receiptLost = true; throw new Error('Lost steering receipt'); }
      return result;
    };
    const firstTick = tick();
    await waiting;
    await tick(); await wakePass(f); // Both paths share the in-flight lease.
    release(); await firstTick;
    assert.equal((await pending).status, 'completed');
    await tick(); await tick();
    assert.equal(f.codexState().steers.length, 1);
    assert.match(f.codexState().steers[0].input[0].text, /Call forum_read/);
    assert.equal(readRoom(rt.room.roomId, rt.env).members[0].notifiedSeq, event.seq);
    assert.equal(f.jobs().length, 1);
    assert.deepEqual(roundtableWakes(f), [], 'Running members receive steering directly');
    assert.ok(f.capture.processes.filter(call => call.kind === 'run' && call.request.argv[2] === 'steer')
      .every(call => call.request.init.timeoutMs <= 12000));
  } finally { f.abort(); await pending.catch(() => {}); }
});

test('roundtable notifier settles one wake across ack failure and reload', async () => {
  const f = fixture('review-ok', 'critic'), rt = nativeRoom(f);
  await f.turn(rt.header + 'Finish the first contribution.', 1);
  const initial = postEvent(rt.room.roomId, 'critic', { kind: 'idea', body: 'Independent record' }, rt.env);
  const event = rt.post('request', ['critic']);
  const agent = (await f.$.agent.list())[0]; agent.status = 'completed';
  const run = f.$.process.run; let rejectAck = true, staleActive = true, deferredLost = false;
  f.$.process.run = async (argv, init) => {
    if (rejectAck && argv[2] === 'forum' && argv[3] === 'ack') throw new Error('Ack temporarily unavailable');
    const result = await run(argv, init);
    if (argv[2] === 'steer' && !deferredLost) { deferredLost = true; throw new Error('Deferred receipt lost'); }
    if (staleActive && argv[2] === 'status') {
      const snapshot = JSON.parse(result.stdout);
      if (snapshot.job) { snapshot.job.status = 'running'; staleActive = false; return { ...result, stdout: JSON.stringify(snapshot) }; }
    }
    return result;
  };
  let tick = await notifierTick(f);
  await tick(); await tick(); await wakePass(f);
  assert.equal(roundtableWakes(f).length, 1); assert.equal(roundtableWakes(f)[0].to, agent.id);
  assert.equal(JSON.parse(f.capture.processes.find(call => call.request.argv[2] === 'steer').value.stdout).status, 'deferred');
  assert.match(roundtableWakes(f)[0].text, /Read the forum, answer what is addressed to you/);
  await receiveNotice(f, roundtableWakes(f)[0], 2); await tick();
  assert.equal(readRoom(rt.room.roomId, rt.env).members[0].notifiedSeq, 0);
  const reply = postEvent(rt.room.roomId, 'chair', { kind: 'finding', body: 'Reply without a mention', replyTo: initial.seq }, rt.env);
  const log = `${f.root}/isolated/duet/roundtables/${rt.room.roomId}/events.jsonl`;
  fs.writeFileSync(log, fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.stringify({ ...JSON.parse(line), at: '2020-01-01T00:00:00.000Z' })).join('\n') + '\n');
  await tick(); f.reload(); rejectAck = false;
  tick = await notifierTick(f); await tick();
  assert.equal(readRoom(rt.room.roomId, rt.env).members[0].notifiedSeq, event.seq);
  await tick();
  assert.equal(roundtableWakes(f).length, 1);
  assert.equal(readRoom(rt.room.roomId, rt.env).members[0].notifiedSeq, reply.seq);
  rt.post('decision', [], 'A later notice with an uncertain send receipt');
  const send = f.$.session.send;
  f.$.session.send = async input => { await send(input); throw new Error('Send receipt lost'); };
  const now = await f.$.clock.now(); f.$.clock.now = async () => now + 5001;
  const result = { result: { text: 'Unchanged despite notification failure' } };
  assert.equal(await wakePass(f, {}, async () => result), result);
  await tick(); await wakePass(f);
  assert.equal(roundtableWakes(f).length, 2, 'An ambiguous send must not repeat before the grace period');
  assert.equal(readRoom(rt.room.roomId, rt.env).members[0].notifiedSeq, reply.seq, 'Sending without a member receipt remains unacked');
});

test('roundtable notifier never wakes stopped, closed, paused, ambiguous or unrelated agents', async () => {
  const { f, rt, seedSeat } = roundtableUnit();
  const { state, agent, key } = await seedSeat('critic');
  rt.post('decision');
  const tick = await notifierTick(f), original = f.$.agent.list;
  await tick();
  let now = await f.$.clock.now(); f.$.clock.now = async () => now;
  const check = async () => { now += 5001; await tick(); await wakePass(f); };
  await f.$.store.set('native:v2:native-session:duplicate', { ...state, agentId: 'duplicate' });
  f.$.agent.list = async () => [agent, { ...agent, id: 'duplicate' }];
  await check();
  assert.equal(readRoom(rt.room.roomId, rt.env).members[0].notifiedSeq, 0);
  f.$.agent.list = original; await f.$.store.delete('native:v2:native-session:duplicate');
  await f.$.store.set(key, { ...state, roundtable: { roomId: 'rt-other-room', persona: 'critic' } });
  await check(); await f.$.store.set(key, state);
  const run = f.$.process.run;
  const stale = await run([process.execPath, `${plugin}/bin/fugato`, 'forum', 'pending', '--session', 'native-session', '--json'], { cwd: `${f.root}/repo`, timeoutMs: 5000 });
  f.$.process.run = async (argv, init) => argv[2] === 'forum' && argv[3] === 'pending' ? stale : run(argv, init);
  setStatus(rt.room.roomId, 'paused', rt.env); await check();
  assert.equal(readRoom(rt.room.roomId, rt.env).members[0].notifiedSeq, 0);
  f.$.process.run = run; setStatus(rt.room.roomId, 'open', rt.env);
  await f.invoke('turn.complete', { agentId: agent.id, turnId: state.turnId, isAborted: true }, async () => ({}));
  assert.equal(readRoom(rt.room.roomId, rt.env).members[0].status, 'stopped');
  await check();
  const killed = nativeRoom(f);
  updateMember(killed.room.roomId, 'critic', { status: 'active', jobIds: [state.jobId], threadId: state.threadId }, killed.env);
  await f.$.store.set(key, { ...state, roundtable: { roomId: killed.room.roomId, persona: 'critic' } });
  agent.status = 'killed'; killed.post('decision'); await check();
  assert.equal(readRoom(killed.room.roomId, killed.env).members[0].status, 'stopped');
  setStatus(rt.room.roomId, 'closed', rt.env);
  f.$.process.run = async (argv, init) => argv[2] === 'forum' && argv[3] === 'pending' ? stale : run(argv, init);
  await f.$.store.set(key, state); agent.status = 'completed'; await check();
  assert.deepEqual([readRoom(rt.room.roomId, rt.env).members[0].notifiedSeq, roundtableWakes(f)], [0, []]);
});

test('roundtable notifier rebinds after an abandoned unstarted job and ignores the old agent', async () => {
  const { f, rt, seedSeat } = roundtableUnit();
  const roundtable = { roomId: rt.room.roomId, persona: 'critic' };
  await f.$.store.set('native:v2:native-session:abandoned-agent', { v: 2, type: AGENT_TYPE, session: 'native-session',
    agentId: 'abandoned-agent', name: 'critic', cwd: `${f.root}/repo`, roundtable, jobId: 'task-abandoned',
    ownerId: 'owner-old', threadId: null, status: 'failed', finishedAt: 1800000000000 });
  const rtKey = `native:roundtable:v1:native-session:${rt.room.roomId}:critic`;
  await f.$.store.set(rtKey, { attempt: { maxSeq: 1, text: 'stale', wake: true, jobId: 'task-abandoned', phase: 'ready', readyAt: 1800000000000, deliveryId: `roundtable:${rt.room.roomId}:critic:1` } });
  const { agent: replacement } = await seedSeat('critic', { agentId: 'replacement-agent' });
  const decision = rt.post('decision'), queriedJobs = [], run = f.$.process.run;
  f.$.process.run = async (argv, init) => {
    if (argv[2] === 'status' && argv[3] !== '--all') queriedJobs.push(argv[3]);
    const result = await run(argv, init);
    if (argv[2] === 'roundtable' && argv[3] === 'status' && result.exitCode === 0) {
      const status = JSON.parse(result.stdout); status.members[0].abandonedJobIds = ['task-abandoned'];
      return { ...result, stdout: JSON.stringify(status) };
    }
    return result;
  };
  f.$.agent.list = async () => [{ id: 'abandoned-agent', type: AGENT_TYPE, name: 'critic', status: 'killed' }, replacement];
  const tick = await notifierTick(f);
  await tick(); await wakePass(f);
  assert.deepEqual([queriedJobs.includes('task-abandoned'), readRoom(rt.room.roomId, rt.env).members[0].status, roundtableWakes(f).map(w => w.to)],
    [false, 'active', ['replacement-agent']]);
  f.$.agent.list = async () => [{ id: 'abandoned-agent', type: AGENT_TYPE, name: 'critic', status: 'killed' }];
  const now = await f.$.clock.now(); f.$.clock.now = async () => now + 125000;
  await tick(); await wakePass(f);
  assert.deepEqual([roundtableWakes(f).map(w => w.to), queriedJobs.includes('task-abandoned'), decision.seq],
    [['replacement-agent', 'replacement-agent'], false, 1]);
});

test('roundtable notifier coalesces chair mentions and restores cursor after append refusal', async () => {
  const { f, rt } = roundtableUnit();
  postEvent(rt.room.roomId, 'critic', { kind: 'finding', title: 'Chair evidence', body: 'Observed', mentions: ['chair'] }, rt.env);
  postEvent(rt.room.roomId, 'critic', { kind: 'question', title: 'Choose the constraint', body: 'Open request' }, rt.env);
  const append = f.$.session.append, key = `native:roundtable:v1:native-session:${rt.room.roomId}:chair`;
  let refused = true;
  f.$.session.append = async input => refused ? { deny: 'Temporarily refused' } : append(input);
  const tick = await notifierTick(f);
  await tick();
  assert.equal(f.readStore()[key].upto, undefined);
  refused = false; await tick(); await tick();
  const notices = f.capture.notices.filter(n => n.message.content[0].text.includes('chair updates'));
  assert.deepEqual([notices.length, notices[0].agentId, notices[0].message.type, f.readStore()[key].upto, readRoom(rt.room.roomId, rt.env).members[0].indexCursor],
    [1, undefined, 'user', 2, 0]);
  assert.match(notices[0].message.content[0].text, /#1 finding "Chair evidence"; #2 question "Choose the constraint"/);
});

test('roundtable deferred notices cannot answer a question that appears during steering', async () => {
  const f = fixture('parent-question-sequence', 'critic'), rt = nativeRoom(f);
  const asked = await f.turn(rt.header + 'Ask before proceeding.', 1);
  const key = 'native:v2:native-session:native-agent', state = f.readStore()[key];
  rt.post('decision');
  await f.$.store.set(key, { ...state, status: 'running', answer: undefined });
  const run = f.$.process.run; let first = true, notice;
  f.$.process.run = async (argv, init) => {
    const result = await run(argv, init);
    if (argv[2] === 'status' && first) {
      first = false;
      const value = JSON.parse(result.stdout); delete value.job.pendingQuestion;
      return { ...result, stdout: JSON.stringify(value) };
    }
    if (argv[2] === 'steer') notice = init.stdin;
    return result;
  };
  await (await notifierTick(f))(); await wakePass(f);
  assert.deepEqual(roundtableWakes(f), []);
  assert.match(notice, /^\[Fugato roundtable notice /);
  await f.$.store.set(key, state);
  const report = await receiveNotice(f, { to: 'critic', text: notice }, 2);
  assert.deepEqual(report, asked);
  assert.deepEqual(await receiveNotice(f, { to: 'critic', text: notice.replace('[Fugato roundtable notice ', '[Duet roundtable notice ') }, 3), asked,
    'A legacy notice remains a notice-only turn and cannot answer the pending question');
  assert.equal(f.readStore()[`native:roundtable:v1:native-session:${rt.room.roomId}:critic`].receipt.status, 'deferred');
  assert.equal(f.jobs()[0].pendingQuestion.answer, undefined);
  assert.equal(f.capture.processes.filter(call => call.request.argv[2] === 'answer').length, 0);
  assert.equal(readRoom(rt.room.roomId, rt.env).members[0].notifiedSeq, 0);
});

test('roundtable wake claims reconcile receipts or retry once on the same idle job', async () => {
  const { f, rt, jobs, seedSeat } = roundtableUnit();
  const { job, rtKey } = await seedSeat('critic');
  const event = rt.post('decision');
  let tick = await notifierTick(f); await tick(); await wakePass(f);
  assert.deepEqual([roundtableWakes(f).length, readRoom(rt.room.roomId, rt.env).members[0].notifiedSeq], [1, 0]);
  const claimed = f.readStore()[rtKey];
  await f.$.store.set(rtKey, { ...claimed, receipt: { deliveryId: claimed.attempt.deliveryId, turnId: 'never-launched', status: 'received' } });
  f.reload(); tick = await notifierTick(f);
  let now = await f.$.clock.now(); f.$.clock.now = async () => now;
  await tick(); await wakePass(f);
  assert.deepEqual([roundtableWakes(f).length, readRoom(rt.room.roomId, rt.env).members[0].notifiedSeq], [1, 0]);
  now += 120001;
  job.status = 'running';
  await tick(); await wakePass(f); assert.equal(roundtableWakes(f).length, 1, 'Never retry an active job');
  job.status = 'completed'; now += 5001;
  await tick(); await wakePass(f); await tick();
  assert.equal(roundtableWakes(f).length, 2);
  assert.deepEqual(roundtableWakes(f)[0], roundtableWakes(f)[1]);
  now += 120001; f.reload(); tick = await notifierTick(f);
  await tick(); await wakePass(f); await tick();
  assert.equal(roundtableWakes(f).length, 2, 'No third send even after another grace period and reload');
  await receiveNotice(f, roundtableWakes(f)[1], 2);
  const claim = f.readStore()[rtKey];
  assert.deepEqual([claim.receipt.deliveryId, claim.receipt.status], [claim.attempt.deliveryId, 'accepted']);
  await tick();
  assert.equal(readRoom(rt.room.roomId, rt.env).members[0].notifiedSeq, event.seq);
  await receiveNotice(f, roundtableWakes(f)[0], 3);
  assert.equal(jobs.size, 2, 'A duplicate host delivery cannot dispatch twice');
});

test('a stalled wake send releases the chair tool result and later notifier passes', async () => {
  const { f, rt, seedSeat } = roundtableUnit();
  await seedSeat('critic'); rt.post('decision');
  const tick = await notifierTick(f); await tick();
  const send = f.$.session.send; let release, entered;
  const sending = new Promise(resolve => { entered = resolve; });
  f.$.session.send = async input => { entered(); await new Promise(resolve => { release = resolve; }); return send(input); };
  const result = { result: { text: 'Tool result' } }, pass = wakePass(f, {}, async () => result);
  await sending;
  const bound = [...f.timers].find(timer => timer.once && timer.ms === 12000);
  f.timers.delete(bound); await bound.fn();
  assert.equal(await pass, result, 'A stalled host send cannot hold the chair tool result');
  const processes = f.capture.processes.length;
  await tick();
  assert.ok(f.capture.processes.length > processes);
  release(); await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual([roundtableWakes(f).length, readRoom(rt.room.roomId, rt.env).members[0].notifiedSeq], [1, 0]);
});

test('roundtable callbacks cannot send or write after session end or session change', async () => {
  const { f, rt, seedSeat } = roundtableUnit();
  await seedSeat('critic'); rt.post('decision');
  const run = f.$.process.run; let release, entered;
  const waiting = new Promise(r => { entered = r; }), gate = new Promise(r => { release = r; });
  f.$.process.run = async (argv, init) => {
    const result = await run(argv, init);
    if (argv[2] === 'forum' && argv[3] === 'pending') { entered(); await gate; }
    return result;
  };
  const tick = await notifierTick(f), pending = tick(); await waiting;
  await f.invoke('session.end', {}, async () => ({}));
  const store = f.readStore(), processes = f.capture.processes.length;
  release(); await pending; await tick();
  assert.deepEqual([f.readStore(), f.capture.processes.length], [store, processes]);
  f.$.process.run = run;
  await wakePass(f, {}, async () => { await f.invoke('session.end', {}, async () => ({})); return {}; });
  assert.deepEqual([f.readStore(), f.capture.processes.length], [store, processes]);
  const second = await notifierTick(f);
  f.$.agent.list = async () => { f.$.session.id = async () => 'replacement-session'; return []; };
  await second();
  assert.deepEqual([f.readStore(), roundtableWakes(f)], [store, []]);
});

test('roundtable chair work rotates with bounded ticks and reserves member delivery', async () => {
  const { f, rt: member, seedSeat } = roundtableUnit();
  await seedSeat('critic'); member.post('decision');
  const rooms = Array.from({ length: 5 }, () => nativeRoom(f));
  for (const rt of rooms) postEvent(rt.room.roomId, 'critic', { kind: 'question', body: 'Chair must choose' }, rt.env);
  const tick = await notifierTick(f);
  await tick();
  const notices = () => f.capture.notices.filter(n => n.message.content[0].text.includes('chair updates'));
  assert.equal(notices().length, 2);
  assert.equal(f.readStore()[`native:roundtable:v1:native-session:${member.room.roomId}:critic`].attempt.phase, 'ready');
  await wakePass(f); assert.equal(roundtableWakes(f).length, 1);
  await receiveNotice(f, roundtableWakes(f)[0], 2);
  const run = f.$.process.run; let now = await f.$.clock.now();
  f.$.clock.now = async () => now;
  f.$.process.run = async (argv, init) => {
    const result = await run(argv, init);
    if (argv[2] === 'roundtable' && rooms.some(rt => rt.room.roomId === argv[4])) now += 10000;
    return result;
  };
  await tick(); await tick(); await tick();
  assert.equal(notices().length, 5);
  for (const rt of rooms) assert.equal(notices().filter(n => n.message.content[0].text.includes(rt.room.roomId)).length, 1);
});

test('roundtable notifier records share a bounded budget and prune closed rooms and ended sessions', async () => {
  const f = fixture('review-ok', 'critic', { hostOnly: true, memoryStore: true }), rt = nativeRoom(f);
  const prefix = 'native:roundtable:v1:native-session:', stopped = 'native:roundtable-stopped:v1:native-session:critic';
  await f.$.store.set(prefix + rt.room.roomId + ':critic', { upto: 1, receipt: { deliveryId: 'old', status: 'accepted' } });
  await f.$.store.set(prefix + rt.room.roomId + ':chair', { upto: 1 });
  await f.$.store.set(stopped, { session: 'native-session', roomId: rt.room.roomId, persona: 'critic', synced: true });
  setStatus(rt.room.roomId, 'closed', rt.env);
  const tick = await notifierTick(f); await tick();
  assert.equal(Object.keys(f.readStore()).filter(key => key.startsWith('native:roundtable')).length, 0);
  const open = nativeRoom(f);
  postEvent(open.room.roomId, 'critic', { kind: 'question', body: 'Needs room in the store' }, open.env);
  for (let i = 0; i < 256; i++) await f.$.store.set(prefix + `rt-retained-${i}:critic`, { attempt: { deliveryId: `pending-${i}` } });
  await tick();
  assert.equal(Object.keys(f.readStore()).filter(key => key.startsWith(prefix)).length, 256);
  assert.equal(f.capture.notices.filter(notice => notice.message.content[0].text.includes('chair updates')).length, 0);
  await f.invoke('session.end', {}, async () => ({}));
  assert.equal(Object.keys(f.readStore()).filter(key => key.startsWith('native:roundtable')).length, 0);
  await f.$.store.set('unrelated:large', 'x'.repeat(800 * 1024));
  const restarted = await notifierTick(f); await restarted();
  assert.equal(f.capture.notices.filter(notice => notice.message.content[0].text.includes('chair updates')).length, 0);
  await f.$.store.delete('unrelated:large'); await restarted();
  assert.equal(f.capture.notices.filter(notice => notice.message.content[0].text.includes('chair updates')).length, 1);
});

test('roundtable timer ticks spawn no companion without open rooms', async () => {
  const f = fixture('unused', 'critic', { hostOnly: true, memoryStore: true });
  const tick = await notifierTick(f), before = f.capture.processes.length;
  await tick();
  assert.equal(f.capture.processes.length, before, 'No roundtables directory must start zero processes');
  fs.mkdirSync(`${f.root}/isolated/duet/roundtables`, { recursive: true });
  let reads = 0;
  f.$.fs.list = async dir => fs.readdirSync(dir, { withFileTypes: true }).map(entry => ({ name: entry.name, kind: entry.isDirectory() ? 'dir' : 'file' }));
  f.$.fs.read = async file => { reads++; return fs.readFileSync(file, 'utf8'); };
  await tick();
  assert.equal(f.capture.processes.length, before, 'Empty roundtables directory must start zero processes');
  const staleChair = 'native:roundtable:v1:native-session:rt-vanished-1:chair';
  await f.$.store.set(staleChair, { upto: 1 });
  const closed = nativeRoom(f); setStatus(closed.room.roomId, 'closed', closed.env);
  await tick();
  assert.equal(f.readStore()[staleChair], undefined, 'Missing-room chair cursor is pruned');
  const closedReads = reads;
  await tick();
  assert.deepEqual([reads, f.capture.processes.length], [closedReads, before], 'Cached closed room neither re-reads nor spawns');
  let polls = 0;
  stubRun(f, async argv => argv[0] === 'node' ? okRun(`${process.execPath}\n`) : (polls++, okRun([])));
  nativeRoom(f);
  await tick();
  const openReads = reads;
  await tick();
  assert.deepEqual([reads, polls], [openReads, 2], 'Cached open room skips re-read and still polls pending updates');
});

test('roundtable main-loop tool hook delivers once to the bound id and continues its thread', async () => {
  const f = fixture('review-ok', 'critic'), rt = nativeRoom(f);
  await f.turn(rt.header + 'Finish first.', 1);
  const first = f.jobs()[0], agent = (await f.$.agent.list())[0]; agent.status = 'completed';
  postEvent(rt.room.roomId, 'critic', { kind: 'idea', body: 'Independent record' }, rt.env);
  f.$.agent.list = async () => [];
  const run = f.$.process.run;
  f.$.process.run = async (argv, init) => {
    const result = await run(argv, init);
    if (argv[2] === 'forum' && argv[3] === 'pending') {
      const entries = JSON.parse(result.stdout);
      for (const entry of entries) if (entry.name === 'critic') entry.text = 'Long forum summary. '.repeat(1000);
      return { ...result, stdout: JSON.stringify(entries) };
    }
    return result;
  };
  const tick = await notifierTick(f);
  await wakePass(f, { agentId: 'subagent' }, async () => { rt.post('request', ['critic']); return {}; });
  assert.deepEqual(roundtableWakes(f), [], 'Subagent tool calls cannot deliver idle wakes');
  const result = { result: { text: 'Chair post completed' } };
  assert.equal(await wakePass(f, {}, async () => {
    assert.deepEqual(roundtableWakes(f), [], 'Delivery runs after the tool completes');
    rt.post('request', ['critic']); return result;
  }), result);
  const [notice] = roundtableWakes(f);
  assert.equal(notice.to, agent.id); assert.equal(notice.text.length, 8192);
  assert.match(notice.text, /^\[Fugato roundtable notice roundtable:/);
  assert.match(notice.text, /…\n\nRead the forum, answer what is addressed to you, and continue toward the roundtable goal\.$/);
  const processes = f.capture.processes.length;
  await wakePass(f); assert.equal(f.capture.processes.length, processes, 'Main-loop passes are throttled');
  await receiveNotice(f, notice, 2); await tick();
  assert.equal(f.jobs().length, 2);
  const followup = f.jobs().find(job => job.id !== first.id);
  assert.equal(followup.threadId, first.threadId);
  assert.deepEqual(followup.request.roundtable, first.request.roundtable);
  const task = f.capture.processes.filter(call => call.kind === 'spawn' && call.request.argv[2] === 'task').at(-1);
  assert.equal(task.request.input, notice.text);
  assert.equal(roundtableWakes(f).length, 1);
});

test('roundtable chair mentions bypass coalescing while member mentions wait', () => {
  const f = fixture('review-ok', 'critic', { hostOnly: true, memoryStore: true }), rt = nativeRoom(f, ['critic', 'improver']);
  postEvent(rt.room.roomId, 'critic', { kind: 'idea', body: 'Independent critic record' }, rt.env);
  postEvent(rt.room.roomId, 'improver', { kind: 'idea', body: 'Independent improver record' }, rt.env);
  const peer = postEvent(rt.room.roomId, 'improver', { kind: 'request', body: 'Peer request', mentions: ['critic'] }, rt.env);
  assert.deepEqual(forumPending(rt.room.roomId, { now: Date.parse(peer.at) + 29999 }, rt.env), []);
  const chair = rt.post('request', ['improver']);
  const immediate = forumPending(rt.room.roomId, { now: Date.parse(chair.at) }, rt.env);
  assert.deepEqual(immediate.map(entry => entry.name), ['improver']);
  assert.equal(immediate[0].wake, true);
  assert.deepEqual(forumPending(rt.room.roomId, { now: Date.parse(peer.at) + 30000 }, rt.env).map(entry => entry.name), ['critic', 'improver']);
});

test('roundtable undelivered ready wake prompts the chair once after the grace period', async () => {
  const { f, rt, seedSeat } = roundtableUnit();
  await seedSeat('critic'); rt.post('decision');
  const notices = () => f.capture.notices.filter(n => n.message.content[0].text.includes('have updates waiting'));
  let tick = await notifierTick(f); await tick();
  let now = await f.$.clock.now(); f.$.clock.now = async () => now;
  now += 119999; await tick(); assert.equal(notices().length, 0);
  now += 2; await tick();
  assert.equal(notices().length, 1);
  assert.equal(notices()[0].message.content[0].text, `Roundtable ${rt.room.roomId}: critic have updates waiting; run \`fugato roundtable status ${rt.room.roomId}\` to deliver them.`);
  now += 120001; f.reload(); tick = await notifierTick(f); await tick(); await tick();
  assert.deepEqual([notices().length, roundtableWakes(f)], [1, []]);
  await wakePass(f); assert.equal(roundtableWakes(f).length, 1);
});

test('roundtable wake reports a removed member workspace once to the chair', async () => {
  const { f, rt, seedSeat } = roundtableUnit();
  await seedSeat('critic', { cwd: `${f.root}/removed-worktree` }); rt.post('decision');
  const tick = await notifierTick(f); await tick(); await tick(); await wakePass(f);
  const notices = f.capture.notices.filter(n => n.message.content[0].text.includes('workspace was removed'));
  assert.deepEqual([notices.length, roundtableWakes(f)], [1, []]);
  assert.match(notices[0].message.content[0].text, /critic cannot continue/);
});

async function geminiSeat(f, rt, isActive = () => false) {
  f.env.FUGATO_ANTIGRAVITY_BIN = installFakeAntigravity(`${f.root}/acp`, { behavior: 'worker-report' }).binary;
  const first = await f.turn('Give an independent first result.', 1, false, { agentType: 'fugato:gemini-native' });
  assert.equal(first.status, 'completed', JSON.stringify(first));
  const initial = f.jobs()[0], roundtable = { roomId: rt.room.roomId, persona: 'critic' };
  const bindingKey = 'native:v2:native-session:native-agent', rtKey = `native:roundtable:v1:native-session:${rt.room.roomId}:critic`;
  await f.$.store.set(bindingKey, { ...f.readStore()[bindingKey], roundtable });
  updateMember(rt.room.roomId, 'critic', { status: 'active', jobIds: [initial.id], threadId: initial.threadId }, rt.env);
  const run = f.$.process.run;
  f.$.process.run = async (argv, init) => {
    const result = await run(argv, init);
    if (argv[2] === 'status' && argv[3] !== '--all' && result.exitCode === 0) {
      const snapshot = JSON.parse(result.stdout);
      if (snapshot.job) {
        snapshot.job.request = { ...snapshot.job.request, roundtable };
        if (isActive(snapshot.job)) snapshot.job.status = 'running';
        return { ...result, stdout: JSON.stringify(snapshot) };
      }
    }
    return result;
  };
  return { first, initial, bindingKey, rtKey };
}

test('roundtable notifier holds Gemini notices while active, finishes non-wake and wakes after turn end', async () => {
  const f = fixture('review-ok', 'critic'), rt = nativeRoom(f);
  let activeJob = true;
  const { initial, rtKey } = await geminiSeat(f, rt, job => activeJob && job.id === initial.id);
  const idea = postEvent(rt.room.roomId, 'critic', { kind: 'idea', body: 'Independent record' }, rt.env);
  const reply = postEvent(rt.room.roomId, 'chair', { kind: 'finding', body: 'Reply without mention', replyTo: idea.seq }, rt.env);
  const log = `${f.root}/isolated/duet/roundtables/${rt.room.roomId}/events.jsonl`;
  fs.writeFileSync(log, fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.stringify({ ...JSON.parse(line), at: '2020-01-01T00:00:00.000Z' })).join('\n') + '\n');
  let now = await f.$.clock.now(); f.$.clock.now = async () => now;
  const tick = await notifierTick(f);
  await tick(); now += 125000; await tick(); await wakePass(f);
  assert.equal(f.capture.processes.filter(call => call.request.argv[2] === 'steer').length, 0);
  assert.equal(f.readStore()[rtKey], undefined);
  assert.equal(readRoom(rt.room.roomId, rt.env).members[0].notifiedSeq, 0);
  assert.equal(f.capture.notices.filter(notice => notice.message.content[0].text.includes('have updates waiting')).length, 0);
  assert.deepEqual(roundtableWakes(f), []);
  activeJob = false; now += 5001; await tick();
  assert.equal(readRoom(rt.room.roomId, rt.env).members[0].notifiedSeq, reply.seq);
  assert.deepEqual(roundtableWakes(f), []);
  const decision = rt.post('decision');
  activeJob = true; now += 5001; await tick(); now += 125000; await tick(); await wakePass(f);
  assert.equal(f.capture.processes.filter(call => call.request.argv[2] === 'steer').length, 0);
  assert.equal(f.readStore()[rtKey].attempt, undefined);
  assert.equal(f.capture.notices.filter(notice => notice.message.content[0].text.includes('have updates waiting')).length, 0);
  assert.deepEqual(roundtableWakes(f), []);
  activeJob = false; now += 5001; await tick();
  assert.equal(f.readStore()[rtKey].attempt.phase, 'ready');
  await wakePass(f);
  assert.equal(roundtableWakes(f).length, 1);
  const followup = await receiveNotice(f, roundtableWakes(f)[0], 2);
  assert.equal(followup.status, 'completed', JSON.stringify(followup));
  const second = f.jobs().find(job => job.id === followup.jobId);
  assert.equal(second.threadId, initial.threadId);
  assert.equal(second.request.backend, 'antigravity');
  assert.equal(f.readStore()[rtKey].receipt.status, 'accepted');
  updateMember(rt.room.roomId, 'critic', { jobIds: [second.id] }, rt.env);
  await tick();
  assert.equal(readRoom(rt.room.roomId, rt.env).members[0].notifiedSeq, decision.seq);
});

test('roundtable notifier reverts undelivered wakes to ready without consuming the single retry', async () => {
  const { f, rt, seedSeat } = roundtableUnit();
  const { agent, rtKey } = await seedSeat('critic', { type: 'fugato:gemini-native', agentStatus: 'running' });
  rt.post('decision');
  let now = await f.$.clock.now(); f.$.clock.now = async () => now;
  const tick = await notifierTick(f);
  let refuse = false;
  f.$.session.send = input => refuse ? Promise.resolve({ isDelivered: false, reason: 'host_busy' })
    : f.invoke('session.send', { ...input, origin: { kind: 'plugin' } }, async e => { f.wakes.push(clone(e)); return { isDelivered: true }; });
  await tick(); await wakePass(f);
  assert.deepEqual([roundtableWakes(f).length, f.readStore()[rtKey].attempt.phase, f.readStore()[rtKey].attempt.retried], [0, 'ready', undefined]);
  agent.status = 'completed'; refuse = true; now += 5001; await wakePass(f);
  assert.deepEqual([roundtableWakes(f).length, f.readStore()[rtKey].attempt.phase, f.readStore()[rtKey].attempt.retried], [0, 'ready', undefined]);
  refuse = false; now += 5001; await wakePass(f);
  assert.deepEqual([roundtableWakes(f).length, f.readStore()[rtKey].attempt.phase, f.readStore()[rtKey].attempt.retried], [1, 'wake', undefined]);
  now += 120001; await tick(); await wakePass(f);
  assert.deepEqual([roundtableWakes(f).length, f.readStore()[rtKey].attempt.retried], [2, true]);
});

test('roundtable notifier reads room status once per pass for delivery and once fresh per actual wake', async () => {
  const personas = ['conjecturer', 'critic', 'improver'];
  const { f, rt, seedSeat } = roundtableUnit(personas);
  for (const persona of personas) await seedSeat(persona, { agentId: `agent-${persona}`, name: persona });
  postEvent(rt.room.roomId, 'critic', { kind: 'question', title: 'Chair input', body: 'Need choice', mentions: ['chair'] }, rt.env);
  rt.post('decision');
  const tick = await notifierTick(f);
  const subcommands = since => f.capture.processes.slice(since)
    .filter(c => c.kind === 'run' && c.request.argv[1]?.endsWith('/bin/fugato'))
    .map(c => c.request.argv[2] === 'status' ? 'status' : `${c.request.argv[2]} ${c.request.argv[3]}`);
  const count = (list, name) => list.filter(item => item === name).length;
  const beforeTick = f.capture.processes.length;
  await tick();
  const tickCalls = subcommands(beforeTick);
  assert.deepEqual([count(tickCalls, 'forum pending'), count(tickCalls, 'roundtable status'), count(tickCalls, 'status')], [1, 1, 3]);
  assert.equal(f.capture.notices.filter(n => n.message.content[0].text.includes('chair updates')).length, 1);
  const beforeWake = f.capture.processes.length;
  await wakePass(f);
  const wakeCalls = subcommands(beforeWake);
  assert.deepEqual([roundtableWakes(f).length, count(wakeCalls, 'forum pending'), count(wakeCalls, 'roundtable status')], [3, 1, 4]);
});

test('a message during the Codex answer wait steers once without answering the old question again', async () => {
  const f = fixture('unused', 'native-worker', { hostOnly: true, memoryStore: true });
  const job = { id: 'task-answer', sessionId: 'native-session', ownerId: 'owner', threadId: 'thr-answer',
    status: 'running', pendingQuestion: { id: 'q1', text: 'Choose?' } };
  f.setStore({ 'native:v2:native-session:native-agent': { v: 2, type: AGENT_TYPE, session: 'native-session',
    agentId: 'native-agent', cwd: `${f.root}/repo`, jobId: job.id, ownerId: job.ownerId, threadId: job.threadId,
    turnId: 'turn-1', answeredTurn: 'turn-1', questionId: 'q1', status: 'needs_answer',
    answer: { status: 'needs_answer', jobId: job.id, question: job.pendingQuestion } } });
  f.$.agent.list = async () => [{ id: 'native-agent', type: AGENT_TYPE, status: 'running' }];
  const queue = [], send = text => f.invoke('session.send', { to: 'native-agent', text }, async e => {
    queue.push(e.text); return { isDelivered: true };
  });
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  stubRun(f, async argv => argv[1] === '-p' ? okRun(process.execPath)
    : argv[2] === 'steer' ? okRun({ jobId: job.id, deliveryId: argv[argv.indexOf('--delivery-id') + 1], status: 'applied' })
    : okRun({ job }));
  stubSpawn(f, async () => {
    delete job.pendingQuestion;
    await gate;
    job.status = 'completed';
    return { chunks: [{ stream: 'stdout', text: JSON.stringify({ jobId: job.id, status: job.status, summary: 'Done.' }) }] };
  });
  assert.deepEqual(await send('Blue'), { isDelivered: true });
  assert.match(queue[0], /^\[Fugato queued answer task-answer q1\]\nBlue$/);
  const pending = f.turn(queue.shift(), 2);
  await until(() => !job.pendingQuestion);
  try { assert.deepEqual(await send('Also check rollback.'), { isDelivered: true }); }
  finally { release(); }
  assert.equal((await pending).status, 'completed');
  assert.deepEqual(f.capture.processes.filter(p => p.kind === 'spawn').map(p => [p.request.argv[2], p.request.input]), [['answer', 'Blue']]);
  assert.deepEqual(f.capture.processes.filter(p => p.request.argv[2] === 'steer').map(p => p.request.init.stdin), ['Also check rollback.']);
  assert.deepEqual(queue, []);
});

// Quiet tasks can finish before the first progress line or early handle timer.
function quietTaskHost() {
  const f = fixture('unused', 'native-worker', { hostOnly: true, memoryStore: true });
  let job = null, launches = 0;
  stubSpawn(f, async request => {
    job = { id: 'task-quiet-' + ++launches, sessionId: 'native-session', ownerId: 'owner', threadId: 'thread', workspaceRoot: request.cwd,
      status: 'completed', turnEnded: true, dispatchNonce: request.argv[request.argv.indexOf('--dispatch-nonce') + 1] };
    return { chunks: [{ stream: 'stdout', text: JSON.stringify({ jobId: job.id, status: job.status,
      summary: 'Fixed the issue.', keyFindings: ['Checked rollback.'] }) + '\n' }] };
  });
  stubRun(f, async argv => argv[1] === '-p' ? okRun(process.execPath) : argv[2] === 'help'
    ? okRun({ nativeReportFlags: ['native-defer-ack', 'native-inspect'] }) : argv[2] === 'status'
    ? okRun(argv[3] === '--all' ? { running: [], latestFinished: job, recent: [] } : { job }) : okRun({ ok: true }));
  return f;
}

function admissionHost() {
  const f = quietTaskHost(), agentId = 'native-agent';
  const start = (turnId, text = turnId) => f.invoke('turn.start', { agentId, turnId, text }, async e => e);
  const step = turnId => f.invoke('turn.step', { agentId, turnId, index: 0 },
    async function* () { assert.fail('Admission probe reached the model'); }).then(result => JSON.parse(result.answer));
  const complete = (turnId, answer) => f.invoke('turn.complete', { agentId, turnId, answer: JSON.stringify(answer), isAborted: false },
    async e => ({ text: e.answer }));
  const launches = () => f.capture.processes.filter(p => p.kind === 'spawn').map(p => [p.request.argv[2], p.request.input]);
  const hold = (target, key, matches = () => true) => {
    const original = target[key];
    let release, signal;
    const gate = new Promise(resolve => { release = resolve; }), entered = new Promise(resolve => { signal = resolve; });
    target[key] = async (...args) => {
      if (matches(...args)) {
        target[key] = original;
        signal(); await gate;
      }
      return original(...args);
    };
    return { entered, release };
  };
  return { f, start, step, complete, launches, hold };
}

test('a fresh step waits for its own admission, coalesces duplicates and refuses a different turn', async () => {
  const { f, start, step, hold, launches } = admissionHost();
  await f.invoke('agent.spawn', { subagentType: AGENT_TYPE, tool_use_id: 'spawn' }, async () => ({ agentId: 'native-agent' }));
  const barrier = hold(f.$.store, 'keys'), admission = start('first');
  await barrier.entered;
  const one = step('first'), duplicate = step('first');
  let settled = false;
  one.then(() => { settled = true; });
  try {
    await start('second');
    const other = await step('second');
    assert.equal(other.status, 'blocked');
    assert.equal(settled, false, 'the early step must still be waiting');
    assert.match(other.summary, /nothing was started.*safe to send again/i);
    assert.deepEqual(launches(), []);
  } finally { barrier.release(); await admission; }
  assert.deepEqual((await Promise.all([one, duplicate, step('first')])).map(r => r.status), ['completed', 'completed', 'completed']);
  assert.deepEqual(launches(), [['task', 'first']]);
  assert.equal(f.timers.size, 0);
});

test('a competing start cannot replace an admitted brief before its first step', async () => {
  const { f, start, step, launches } = admissionHost();
  await f.invoke('agent.spawn', { subagentType: AGENT_TYPE, tool_use_id: 'spawn' }, async () => ({ agentId: 'native-agent' }));
  await start('first');
  await start('second');
  const other = await step('second');
  assert.equal(other.status, 'blocked');
  assert.match(other.summary, /nothing was started.*safe to send again/i);
  assert.equal((await step('first')).status, 'completed');
  assert.deepEqual(launches(), [['task', 'first']]);
});

test('a timed out admission cannot start a late job, and a failed admission releases its waiter', async () => {
  for (const mode of ['timeout', 'write-timeout', 'error', 'capacity']) {
    const { f, start, step, hold, launches } = admissionHost();
    await f.turn('Initial.', 1);
    const prior = f.readStore(), keys = f.$.store.keys;
    if (mode === 'error') f.$.store.keys = async () => { throw new Error('Injected admission failure'); };
    if (mode === 'capacity') f.setStore({ ...prior, 'native:v2:other:large': { v: 2, status: 'running', padding: 'x'.repeat(524288) } });
    const barrier = mode === 'write-timeout' ? hold(f.$.store, 'set', (_, value) => !!value.incoming) : hold(f.$.store, 'keys');
    const admission = start('late');
    await barrier.entered;
    const early = step('late');
    await delay(0);
    try {
      if (mode.endsWith('timeout')) {
        const timer = [...f.timers].find(t => t.once && t.ms === 20000);
        assert.ok(timer);
        await timer.fn();
      } else barrier.release();
      const result = await early;
      assert.equal(result.status, 'blocked');
      if (mode === 'capacity') assert.equal(result.blockers[0].code, 'native_capacity');
      else assert.match(result.summary, /nothing was started.*safe to send again/i);
    } finally { barrier.release(); await admission; }
    f.$.store.keys = keys;
    if (mode === 'capacity') f.setStore(prior);
    assert.equal(f.readStore()['native:v2:native-session:native-agent'].incoming, undefined);
    assert.deepEqual(launches(), [['task', 'Initial.']]);
    assert.equal((await f.turn('Retry.', 3)).status, 'completed');
    assert.deepEqual(launches(), [['task', 'Initial.'], ['task', 'Retry.']]);
  }
});

test('admission with space skips speculative status inventories for expired questions across workspaces', async () => {
  const { f, start, step, launches } = admissionHost();
  f.setStore(Object.fromEntries(Array.from({ length: 12 }, (_, i) => ['native:v2:old:' + i,
    { v: 2, type: AGENT_TYPE, session: 'old', agentId: String(i), cwd: f.root + '/repo/' + i, jobId: 'old-' + i,
      status: 'needs_answer', answer: { status: 'needs_answer', question: { expiresAt: 1 } } }])));
  await f.invoke('agent.spawn', { subagentType: AGENT_TYPE, tool_use_id: 'spawn' }, async () => ({ agentId: 'native-agent' }));
  await start('fast');
  assert.equal(f.capture.processes.length, 0);
  assert.equal((await step('fast')).status, 'completed');
  assert.deepEqual(launches(), [['task', 'fast']]);
});

test('an earlier stream only yields its lock to a follow-up after a verified ending', async () => {
  for (const status of ['completed', 'running']) {
    const { f, hold, launches } = admissionHost();
    // The task has returned but its host stream is stuck in postflight.
    const run = f.$.process.run;
    let held = true;
    f.$.process.run = async (argv, init) => {
      const value = await run(argv, init);
      if (held && argv[2] === 'status') {
        const snapshot = JSON.parse(value.stdout), job = snapshot.job || snapshot.latestFinished;
        Object.assign(job, { status, turnEnded: status === 'completed' });
        return okRun(snapshot);
      }
      return value;
    };
    const barrier = hold(f.$.process, 'run', argv => argv[2] === 'status');
    const first = f.turn('First.', 1);
    await barrier.entered;
    let follow;
    try {
      follow = await f.turn('Follow-up.', 2, false, { wake: true });
      assert.equal(follow.status, status === 'running' ? 'blocked' : 'completed');
      if (status === 'running') assert.match(follow.summary, /nothing was started.*safe to send again/i);
    } finally { held = false; barrier.release(); await first; }
    assert.deepEqual(launches(), status === 'running' ? [['task', 'First.']] : [['task', 'First.'], ['task', 'Follow-up.']]);
    if (status === 'completed') assert.equal(f.readStore()['native:v2:native-session:native-agent'].jobId, follow.jobId);
  }
});

test('two SendMessage follow-ups after an answered question each survive slow admission exactly once', async () => {
  const { f, start, step, complete, hold, launches } = admissionHost();
  const spawn = f.$.process.spawn, run = f.$.process.run;
  const job = { id: 'task-question', sessionId: 'native-session', ownerId: 'owner', threadId: 'thread',
    status: 'running', pendingQuestion: { id: 'choice', text: 'Choose?' } };
  stubRun(f, async (argv, init) => argv[2] !== 'status' ? run(argv, init)
    : okRun(argv[3] === '--all' ? { running: [job], recent: [], latestFinished: null } : { job }));
  stubSpawn(f, async ({ argv }) => {
    if (argv[2] === 'task') job.dispatchNonce = argv[argv.indexOf('--dispatch-nonce') + 1];
    else { job.status = 'completed'; job.turnEnded = true; delete job.pendingQuestion; }
    return { chunks: [{ stream: 'stdout', text: JSON.stringify({ jobId: job.id, question: job.pendingQuestion,
      status: job.pendingQuestion ? 'needs_answer' : 'completed', summary: 'Result.' }) }] };
  });
  const send = async text => {
    let message;
    await f.invoke('session.send', { to: 'native-agent', text }, async e => { message = e.text; return { isDelivered: true }; });
    return message;
  };
  assert.equal((await f.turn('Ask.', 1)).status, 'needs_answer');
  assert.equal((await f.turn(await send('Blue'), 2, false, { wake: true })).status, 'completed');
  f.$.process.spawn = spawn; f.$.process.run = run;
  for (const id of ['third', 'fourth']) {
    const barrier = hold(f.$.store, 'keys'), admission = start(id, await send(id));
    await barrier.entered;
    const pending = step(id);
    await delay(0);
    barrier.release(); await admission;
    const result = await pending;
    assert.equal(result.status, 'completed', result.summary);
    await complete(id, result);
  }
  assert.deepEqual(launches(), [['task', 'Ask.'], ['answer', 'Blue'], ['task', 'third'], ['task', 'fourth']]);
});

test('postflight retries unavailable reads with and without early handles and refuses owner rotation', async () => {
  for (const early of [false, true]) for (const fault of ['nonce', 'exact', 'rotated', 'moved', 'offline']) {
    const f = quietTaskHost(), run = f.$.process.run, spawn = f.$.process.spawn;
    let finished = false, failures = 0;
    f.$.process.spawn = request => {
      const child = spawn(request);
      return Object.assign((async function* () {
        for await (const chunk of child) {
          if (early) yield { stream: 'stdout', text: '[1] Started.\n' };
          yield chunk;
        }
        finished = true;
      })(), { result: child.result });
    };
    f.$.process.run = async (argv, init) => {
      if (finished && argv[2] === 'status') {
        if (fault === 'offline' || (failures === 0 && fault === (argv[3] === '--all' ? 'nonce' : 'exact'))) {
          failures++; throw new Error('Transient read failure');
        }
        if (fault === 'rotated' && argv[3] !== '--all') {
          const { job } = JSON.parse((await run(argv, init)).stdout);
          return okRun({ job: { ...job, ownerId: 'replacement', retiredOwnerIds: [job.ownerId] } });
        }
        if (fault === 'moved' && argv[3] !== '--all' && failures === 0) {
          failures++;
          return { ...okRun({ status: 'ownership_moved', jobId: argv[3] }), exitCode: 2 };
        }
      }
      return run(argv, init);
    };
    const report = await f.turn('Check the fix.', 1);
    const marks = f.capture.processes.filter(p => p.request.argv.includes('--mark-emitted'));
    assert.equal(f.capture.processes.filter(p => p.kind === 'spawn').length, 1);
    if (fault === 'rotated' || fault === 'moved' || fault === 'offline') {
      assert.equal(report.status, 'blocked');
      assert.equal(marks.length, 0);
      if (fault !== 'offline') assert.match(report.summary, /ownership/i);
      else {
        assert.equal(failures, 2);
        assert.equal(report.jobId, 'task-quiet-1');
        assert.match(report.details, /task-quiet-1/);
      }
    } else {
      assert.equal(failures, 1);
      assert.deepEqual([report.status, report.summary, report.keyFindings], ['completed', 'Fixed the issue.', ['Checked rollback.']]);
      assert.equal(marks.length, 1);
    }
  }
});

test('native completion marks only a terminal report accepted by Claude', async () => {
  const f = fixture('review-ok');
  let before;
  const result = await f.turn('Complete this job.', 1, false, { beforeComplete: () => { before = f.jobs()[0].reportEmittedAt; } });
  assert.equal(result.status, 'completed', result.summary);
  assert.equal(before, undefined);
  assert.ok(f.jobs()[0].reportEmittedAt);
  const mark = f.capture.processes.filter(p => p.request.argv.includes('--mark-emitted'));
  assert.equal(mark.length, 1);
  assert.deepEqual(JSON.parse(mark[0].request.init.stdin), { sessionId: 'native-session', jobIds: [result.jobId],
    ownerId: f.jobs()[0].ownerId, workspaceRoot: f.jobs()[0].workspaceRoot });
  const outage = fixture('review-ok'), run = outage.$.process.run;
  outage.$.process.run = async (argv, init) => {
    if (argv[2] === 'status' && outage.capture.processes.some(p => p.kind === 'spawn' && p.exit)) throw new Error('Postflight unavailable.');
    return run(argv, init);
  };
  const blocked = await outage.turn('Finish while status is unavailable.', 1);
  const job = outage.jobs()[0];
  assert.deepEqual([blocked.status, blocked.jobId, job.status, job.reportEmittedAt], ['blocked', job.id, 'completed', undefined]);
  assert.match(blocked.details, new RegExp(job.id));
  assertClaimableOnce(outage, job.id);
  outage.$.process.run = run;
  outage.reload();
  const turn = { agentId: 'native-agent', turnId: 'turn-1' };
  const { answer } = await outage.invoke('turn.step', { ...turn, index: 0 }, async function* () { assert.fail('Unexpected model'); });
  assert.equal(JSON.parse(answer).status, 'completed');
  assert.deepEqual(outage.capture.processes.filter(p => p.kind === 'spawn').map(p => p.request.argv[2]), ['task', 'wait']);
  assert.equal(outage.jobs()[0].reportEmittedAt, undefined);
  await outage.invoke('turn.complete', { ...turn, answer, isAborted: false }, async e => ({ text: e.answer }));
  assert.ok(outage.jobs()[0].reportEmittedAt);
});

test('a replaced native answer never acknowledges the original report', async () => {
  const f = quietTaskHost(), agentId = 'native-agent', turnId = 'turn-1';
  await f.invoke('agent.spawn', { subagentType: AGENT_TYPE, tool_use_id: 'replaced' }, async () => ({ agentId }));
  await f.invoke('turn.start', { agentId, turnId, text: 'Complete.' }, async e => e);
  const { answer } = await f.invoke('turn.step', { agentId, turnId, index: 0 }, async function* () { assert.fail('Unexpected model'); });
  assert.equal(JSON.parse(answer).status, 'completed');
  await f.invoke('turn.complete', { agentId, turnId, answer, isAborted: false }, async () => ({ text: 'Replacement.' }));
  assert.equal(f.capture.processes.some(p => p.request.argv.includes('--mark-emitted')), false);
});

test('a lost acknowledgement retries only the idempotent delivery marker', async () => {
  const f = quietTaskHost(), run = f.$.process.run, attempts = [];
  f.$.process.run = async (argv, init) => {
    if (argv.includes('--mark-emitted')) {
      attempts.push(init);
      if (attempts.length === 1) throw new Error('Marker process timed out');
    }
    return run(argv, init);
  };
  assert.equal((await f.turn('Deliver.', 1)).status, 'completed');
  assert.equal(f.capture.processes.filter(p => p.kind === 'spawn').length, 1);
  assert.equal(attempts.length, 2);
  assert.equal(attempts[0].stdin, attempts[1].stdin);
  assert.ok(attempts[1].timeoutMs > attempts[0].timeoutMs && attempts[0].timeoutMs + attempts[1].timeoutMs <= 2000);
});

test('an aborted stream cannot acknowledge a stop that was cached but never returned', async () => {
  const f = quietTaskHost(), agentId = 'native-agent', turnId = 'turn-1';
  const job = { id: 'task-stop', sessionId: 'native-session', dispatchNonce: 'nonce', ownerId: 'owner',
    status: 'interrupted', interruptionConfirmed: true };
  f.setStore({ 'native:v2:native-session:native-agent': { v: 2, type: AGENT_TYPE, session: job.sessionId,
    agentId, turnId, cwd: `${f.root}/repo`, jobId: job.id, ownerId: job.ownerId,
    intent: { turnId, kind: 'task', nonce: job.dispatchNonce }, answer: { status: 'interrupted', jobId: job.id } } });
  stubRun(f, async argv => argv[1] === '-p' ? okRun(process.execPath) : okRun({ job }));
  await f.invoke('turn.complete', { agentId, turnId, answer: '', isAborted: true }, async e => e);
  assert.ok(f.capture.processes.some(p => p.request.argv.includes('--wait')));
  assert.equal(f.capture.processes.some(p => p.request.argv.includes('--mark-emitted')), false);
});

function assertClaimableOnce(f, id) {
  const request = { sessionId: 'native-session' }, now = Date.now() + 60000;
  const claims = claimUnreported(request, f.env, now);
  assert.deepEqual(claims.map(entry => entry.jobId), [id]);
  assert.deepEqual(claimUnreported(request, f.env, now), []);
  assert.deepEqual(confirmNoticed({ ...request, claims }, f.env, now), { ok: true });
  assert.deepEqual(claimUnreported(request, f.env, now + 1000000), []);
}

for (const inspect of ['pruning', 'stop']) test(`internal ${inspect} inspection leaves a completed unseen report claimable once`, async () => {
  const f = fixture('review-ok');
  const result = await f.turn('Finish without an observer.', 1);
  assert.equal(result.status, 'completed', result.summary);
  const job = f.jobs()[0], key = 'native:v2:native-session:native-agent', state = f.readStore()[key];
  // Simulate completion after a parked question expired, with no waiter.
  const previous = process.env.CODEX_COMPANION_HOME;
  try {
    process.env.CODEX_COMPANION_HOME = f.env.CODEX_COMPANION_HOME;
    updateJob(job.workspaceRoot, job.id, () => ({ reportEmittedAt: undefined, completedAt: new Date(0).toISOString() }));
  } finally { process.env.CODEX_COMPANION_HOME = previous; }
  delete state.finishedAt;
  state.status = 'needs_answer';
  state.answer = { status: 'needs_answer', jobId: job.id, question: { id: 'q1', expiresAt: 1 } };
  f.setStore({ [key]: state });
  f.reload();
  if (inspect === 'pruning') {
    // Unresolved history is inspected only when a launch actually needs room.
    f.setStore({ [key]: state, ...Object.fromEntries(Array.from({ length: 127 }, (_, i) =>
      ['native:v2:other:' + i, { v: 2, status: 'running' }])) });
    await f.invoke('agent.spawn', { subagentType: AGENT_TYPE, tool_use_id: 'other' }, async () => ({ agentId: 'other' }));
    await f.invoke('turn.start', { agentId: 'other', turnId: 'other', text: 'Next' }, async e => e);
    assert.equal(f.readStore()[key], undefined);
  } else {
    // No confirmation from cancel. stopJob must inspect the terminal record.
    const run = f.$.process.run;
    f.$.process.run = (argv, init) => argv[2] === 'cancel'
      ? okRun({ jobId: job.id, status: 'interrupt_unconfirmed', confirmation: 'unconfirmed' }) : run(argv, init);
    await f.invoke('turn.complete', { agentId: state.agentId, turnId: state.turnId, isAborted: true, answer: '' }, async e => e);
  }
  assert.equal(f.capture.processes.filter(p => p.request.argv[2] === 'result' && p.request.argv.includes('--report')).length, 1);
  assert.equal(f.jobs()[0].reportEmittedAt, undefined);
  assertClaimableOnce(f, job.id);
});

test('ordinary tool calls skip repeated scans of sixteen non-room bindings and notice a new admission', async () => {
  const f = quietTaskHost();
  f.setStore(Object.fromEntries(Array.from({ length: 16 }, (_, i) => [`native:v2:native-session:idle-${i}`, {
    type: AGENT_TYPE, session: 'native-session', agentId: 'idle-' + i, v: 2, status: 'running',
  }])));
  const get = f.$.store.get;
  let reads = 0;
  f.$.store.get = async key => { if (key.startsWith('native:v2:')) reads++; return get(key); };
  await wakePass(f);
  reads = 0;
  await wakePass(f);
  assert.equal(reads, 0);
  assert.equal(f.capture.processes.length, 0);
  assert.equal((await f.turn('DUET: --roundtable rt-a-b --persona critic\nJoin.', 1)).status, 'completed');
  const polls = () => f.capture.processes.filter(p => p.request.argv[2] === 'forum').length;
  await wakePass(f);
  assert.equal(polls(), 1);
  f.reload();
  const now = await f.$.clock.now();
  f.$.clock.now = async () => now + 6000;
  await wakePass(f);
  assert.equal(polls(), 2);
});

test('a quiet task uses the verified exact job once for progress', async () => {
  const f = quietTaskHost();
  assert.equal((await f.turn('Silent assignment.', 1)).status, 'completed');
  assert.deepEqual(f.capture.processes.filter(p => p.request.argv[2] === 'status').map(p => p.request.argv[3]), ['--all', 'task-quiet-1']);
  assert.match(f.capture.notices[0].message.content[0].text, /started · job task-quiet-1/);
});

test('a rejected fork leaves relative cwd rooted at the host across reload', async () => {
  for (const nested of [false, true]) {
    const f = quietTaskHost(), src = `${f.root}/repo/src`;
    fs.mkdirSync(nested ? src + '/src' : src, { recursive: true });
    const spawn = f.$.process.spawn;
    stubSpawn(f, async () => ({ exit: { code: 1 }, chunks: [{ stream: 'stdout',
      text: JSON.stringify({ status: 'error', summary: 'Missing transcript. Retry with --source <path-to-claude-jsonl>.' }) }] }));
    const rejected = await f.turn('DUET: --cwd src --fork\nTry the fork.', 1);
    assert.match(rejected.summary, /without --fork/);
    f.reload();
    f.$.session.cwd = async () => src;
    f.$.process.spawn = spawn;
    const retry = await f.turn('DUET: --cwd src\nRetry.', 2);
    assert.equal(retry.status, 'completed', retry.summary);
    assert.deepEqual(f.capture.processes.filter(p => p.kind === 'spawn').map(p => p.request.cwd), [src, src]);
  }
});

test('aborting admitted briefs releases capacity immediately and retains prior threads and newer turns', async () => {
  const f = quietTaskHost(), ids = Array.from({ length: 8 }, (_, i) => 'idle-' + i);
  const start = (agentId, turnId, text) => f.invoke('turn.start', { agentId, turnId, text }, async e => e);
  const abort = (agentId, turnId) => f.invoke('turn.complete', { agentId, turnId, isAborted: true, answer: '' }, async e => e);
  for (const id of ids) {
    await f.invoke('agent.spawn', { subagentType: AGENT_TYPE, tool_use_id: id }, async () => ({ agentId: id }));
    await start(id, id, 'x'.repeat(65000));
  }
  assert.equal(Object.values(f.readStore()).filter(s => s.incoming).length, 8);
  for (const id of ids) await abort(id, id);
  assert.equal(f.capture.processes.length, 0);
  assert.equal(Object.keys(f.readStore()).filter(k => k.startsWith('native:v2:')).length, 0);
  assert.equal((await f.turn('y'.repeat(12000), 1)).status, 'completed');
  const key = 'native:v2:native-session:native-agent', prior = f.readStore()[key];
  await start('native-agent', 'unstarted', 'Stop here.');
  await abort('native-agent', 'unstarted');
  const retained = f.readStore()[key];
  assert.equal(retained.incoming, undefined);
  assert.deepEqual([retained.threadId, retained.turnId, retained.answer], [prior.threadId, prior.turnId, prior.answer]);
  await start('native-agent', 'newer', 'Keep me.');
  await abort('native-agent', 'unstarted');
  assert.equal(f.readStore()[key].incoming.text, 'Keep me.');
  const now = await f.$.clock.now();
  f.$.clock.now = async () => now + 8 * 86400000;
  f.reload();
  assert.equal((await f.turn('z'.repeat(12000), 1, false, { agentId: 'next' })).status, 'completed');
  assert.equal(f.readStore()[key].incoming.text, 'Keep me.');
});

test('fresh recycled ids keep repeated SubagentStart instructions and discard late predecessor context in either order', async () => {
  for (const early of [false, true]) for (const reload of [false, true]) {
    const f = quietTaskHost(), reviewer = 'fugato:codex-reviewer';
    const context = (type, text) => f.invoke('classic.SubagentStart', {
      session_id: 'native-session', agent_id: 'native-agent', agent_type: type,
    }, async () => ({ additionalContext: [text] }));
    const required = 'Verify rollback.';
    await f.turn('Implement.', 1, false, { afterSpawn: () => context(AGENT_TYPE, required) });
    await context(AGENT_TYPE, 'Old private guidance.');
    let release;
    const held = f.invoke('classic.SubagentStart', { session_id: 'native-session', agent_id: 'native-agent', agent_type: AGENT_TYPE },
      () => new Promise(resolve => { release = resolve; }));
    if (reload) f.reload();
    if (early) await context(reviewer, required);
    const report = await f.turn('Review.', 1, false, { agentType: reviewer, afterSpawn: async () => {
      if (!early) await context(reviewer, required);
      release({ additionalContext: ['Previous result arrived late.'] });
      await held;
    } });
    assert.equal(report.status, 'completed');
    const tasks = f.capture.processes.filter(p => p.kind === 'spawn');
    assert.equal(tasks.length, 2);
    assert.ok(tasks[1].request.argv.includes('--fresh'));
    assert.match(tasks[1].request.input, /Codex reviewer role:/);
    assert.equal(tasks[1].request.input.split(required).length, 2);
    assert.ok(!tasks[1].request.input.includes('Old private guidance.'));
    assert.ok(!tasks[1].request.input.includes('Previous result arrived late.'));
  }
});

test('running Codex workers refuse role headers before steering or queuing a delivery', async () => {
  const f = fixture('unused', 'steering-roles', { hostOnly: true, memoryStore: true });
  const agent = { id: 'native-agent', name: 'steering-roles', type: AGENT_TYPE, status: 'running' };
  f.$.agent.list = async () => [agent];
  f.setStore({ 'native:v2:native-session:native-agent': { session: 'native-session', cwd: `${f.root}/repo`, jobId: 'job', ownerId: 'owner' } });
  const steered = [];
  f.$.process.run = async (argv, init) => {
    assert.equal(argv[2], 'steer');
    steered.push(init.stdin);
    return { exitCode: 0, stdout: JSON.stringify({ jobId: 'job', deliveryId: argv[argv.indexOf('--delivery-id') + 1], status: 'applied' }) };
  };
  const send = text => f.invoke('session.send', { to: agent.id, text, origin: { kind: 'model' } }, () => assert.fail('Unexpected host delivery'));
  const refused = { isDelivered: false, reason: 'role flags apply to a fresh dispatch; follow-ups keep the recorded model and effort (use --model/--effort to change them)' };
  for (const text of ['DUET: --role debug\nReview again.', '  DUET:\t--normal --high-stakes\r\nCheck this.',
    'DUET: --role=debug\nReview again.', 'DUET: --role debug --cwd "unfinished']) assert.deepEqual(await send(text), refused);
  agent.type = 'fugato:gemini-native';
  assert.deepEqual(await send('DUET: --high-stakes\nReview again.'), refused);
  assert.deepEqual(steered, []);
  agent.type = AGENT_TYPE;
  const literal = ['Use these settings as an example:\nDUET: --role debug', 'DUET: --cwd "/tmp/example --role debug"\nKeep working.'];
  for (const text of literal) assert.deepEqual(await send(text), { isDelivered: true });
  assert.deepEqual(steered, literal);
});

test('role-looking pending answers, oversized messages, roster gaps and unbound sends keep verbatim host delivery', async () => {
  const f = fixture('unused', 'parked', { hostOnly: true, memoryStore: true });
  const key = 'native:v2:native-session:native-agent';
  const binding = { session: 'native-session', jobId: 'job', ownerId: 'owner', cwd: `${f.root}/repo` };
  const answer = 'DUET: --role debug\nKeep this answer verbatim.', oversized = answer.padEnd(65537, 'x');
  const defaultList = async () => [{ id: 'native-agent', type: AGENT_TYPE, status: 'running' }];
  for (const [state, text, sender, list] of [
    [{ ...binding, status: 'needs_answer' }, answer, {}, defaultList],
    [{ ...binding, answer: { status: 'needs_answer' } }, answer, {}, defaultList],
    [binding, oversized, {}, defaultList], [binding, answer, { agentId: 'peer' }, defaultList],
    [{ ...binding, bindingPending: true }, answer, {}, defaultList], [null, answer, {}, defaultList],
    [binding, '[Fugato Gemini assignment]\nKeep literal.', {}, async () => { throw new Error('Roster unavailable'); }],
    [binding, '[Fugato Gemini assignment]\nKeep literal.', {}, async () => [
      { id: 'native-agent', type: AGENT_TYPE, name: 'Curie', status: 'running' },
      { id: 'gemini-id', type: 'fugato:gemini-native', name: 'native-agent', status: 'running' }]]
  ]) {
    f.$.agent.list = list;
    f.setStore(state ? { [key]: state } : {});
    const delivered = [];
    const receipt = await f.invoke('session.send', { to: 'native-agent', text, origin: { kind: 'model' }, ...sender }, async e => {
      delivered.push(e.text); return { isDelivered: true };
    });
    assert.deepEqual([receipt, delivered], [{ isDelivered: true }, [text]]);
  }
  assert.deepEqual(f.capture.processes, []);
});

test('native steering applies to the running turn without a continuation', async () => {
  const f = fixture('steer-applied');
  const pending = f.turn('Work until steered.', 1);
  try {
    const job = await until(() => f.jobs().find(job => job.turnId));
    await f.advance(1500);
    const peer = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import { CodexAppServerClient } from ${JSON.stringify(new URL('../scripts/lib/app-server.mjs', import.meta.url).href)};
      const client = await CodexAppServerClient.connect(process.cwd(), { reuseExistingBroker: true });
      try {
        assert.equal(client.transport, 'broker');
        await assert.rejects(client.request('turn/steer', ${JSON.stringify({ threadId: job.threadId, expectedTurnId: job.turnId, input: [{ type: 'text', text: 'Foreign steer.', text_elements: [] }] })}),
          error => error.rpcCode === -32001);
      } finally { await client.close(); }
    `], { cwd: `${f.root}/repo`, env: f.env, encoding: 'utf8' });
    assert.equal(peer.status, 0, peer.stderr);
    let queued = 0;
    const receipt = await f.invoke('session.send', { to: 'native-agent', text: 'Use the revised requirement.', origin: { kind: 'model' } },
      async () => { queued++; return { isDelivered: true }; });
    assert.equal(queued, 0);
    assert.equal(receipt.isDelivered, true);
    const result = await pending;
    assert.match(result.summary, /Applied steering: Use the revised requirement\./);
    assert.equal(f.jobs().length, 1);
    assert.equal(f.codexState().nextTurnId, 2);
    assert.equal(f.codexState().steers.length, 1);
    assert.equal(f.codexState().steers[0].expectedTurnId, f.jobs()[0].turnId);
    assert.equal(f.jobs()[0].turnSubmission.transport, 'broker');
    const delivery = steeringInbox(f, f.jobs()[0]).deliveries[0];
    assert.equal(delivery.text, undefined);
    assert.equal(delivery.textHash, createHash('sha256').update('Use the revised requirement.').digest('hex'));
    assert.equal(steer(f, f.jobs()[0], delivery.deliveryId, 'Use the revised requirement.').status, 'applied');
    assert.equal(f.codexState().steers.length, 1);
  } finally { f.abort(); await pending; }
});

test('native steering rejection queues one ordinary continuation on the same thread', async () => {
  const f = fixture('steer-reject');
  const pending = f.turn('Work until steered.', 1);
  try {
    await until(() => f.jobs().find(job => job.turnId));
    await f.advance(1500);
    const queued = [];
    await f.invoke('session.send', { to: 'native-agent', text: 'Continue with the revised requirement.', origin: { kind: 'model' } },
      async e => { queued.push(e.text); return { isDelivered: true }; });
    assert.deepEqual(queued, ['Continue with the revised requirement.']);
    const first = await pending;
    const continued = await f.turn(queued.shift(), 2);
    assert.equal(continued.status, 'completed');
    assert.equal(f.jobs().length, 2);
    assert.equal(new Set(f.jobs().map(job => job.threadId)).size, 1);
    assert.notEqual(first.jobId, continued.jobId);
    assert.equal(f.codexState().nextTurnId, 3);
    assert.equal(f.codexState().steers.length, 1);
    const job = f.jobs().find(job => job.id === first.jobId), delivery = steeringInbox(f, job).deliveries[0];
    assert.equal(delivery.reason, 'turn_rejected');
    assert.equal(steer(f, job, delivery.deliveryId, 'Continue with the revised requirement.').fallback, false);
  } finally { f.abort(); await pending; }
});

test('native steering delivery IDs are idempotent, including lost acknowledgements', async () => {
  const f = fixture('steer-unknown');
  f.env.CODEX_COMPANION_APP_SERVER_ENDPOINT = `unix:${f.root}/absent.sock`;
  const pending = f.turn('Work until steered.', 1, true);
  try {
    const job = await until(() => f.jobs().find(job => job.turnId));
    await f.advance(1500);
    let queued = 0;
    const receipt = await f.invoke('session.send', { to: 'native-agent', text: 'Apply this once.', origin: { kind: 'model' } },
      async () => { queued++; return { isDelivered: true }; });
    assert.equal(queued, 0);
    assert.equal(receipt.isDelivered, false);
    assert.equal(receipt.reason, 'Codex steering outcome unknown; the message may or may not have reached the running turn and will not be resent automatically. Inspect the Fugato job before resending.');
    assert.ok(f.capture.notices.some(notice => notice.message.content.some(item => item.text?.includes('Codex steering unknown'))));
    const inbox = steeringInbox(f, job);
    assert.equal(inbox.deliveries.length, 1);
    assert.equal(inbox.deliveries[0].status, 'unknown');
    assert.equal(inbox.deliveries[0].text, undefined);
    assert.equal(steer(f, job, inbox.deliveries[0].deliveryId, 'Apply this once.').status, 'unknown');
    assert.equal(job.turnSubmission.transport, 'direct');
    assert.equal(f.codexState().steers.length, 1);
    assert.equal(f.codexState().nextTurnId, 2);
    assert.equal(f.jobs().length, 1);
  } finally { f.abort(); await pending; }
});

test('native steering never queues a failed delivery, even with a stale fallback flag', async () => {
  const f = fixture('unused', 'steer-failed', { hostOnly: true, memoryStore: true });
  f.$.agent.list = async () => [{ id: 'native-agent', name: 'steer-failed', type: AGENT_TYPE, status: 'running' }];
  f.setStore({ 'native:v2:native-session:native-agent': { session: 'native-session', cwd: `${f.root}/repo`, jobId: 'job', ownerId: 'owner' } });
  f.$.process.run = async argv => okRun({ jobId: 'job', deliveryId: argv[argv.indexOf('--delivery-id') + 1],
    status: 'failed', fallback: true, reason: 'steer_rejected' });
  const receipt = await f.invoke('session.send', { to: 'native-agent', text: 'Failed steering.', origin: { kind: 'model' } },
    async () => assert.fail('Failed steering must never enter the host queue'));
  assert.equal(receipt.isDelivered, false);
  assert.match(receipt.reason, /steer_rejected.*Inspect the Fugato job before resending/);
});

test('native steering delivery IDs survive same-clock sends and hook reloads without store writes', async () => {
  const f = fixture('unused', 'steering-ids', { hostOnly: true, memoryStore: true });
  f.$.agent.list = async () => [{ id: 'native-agent', name: 'steering-ids', type: AGENT_TYPE, status: 'running' }];
  f.setStore({ 'native:v2:native-session:native-agent': { session: 'native-session', cwd: `${f.root}/repo`, jobId: 'job', ownerId: 'owner' } });
  const before = f.readStore(), ids = [];
  f.$.process.run = async argv => {
    const id = argv[argv.indexOf('--delivery-id') + 1]; ids.push(id);
    return { exitCode: 0, stdout: JSON.stringify({ jobId: 'job', deliveryId: id, status: 'applied', fallback: false }) };
  };
  const send = () => f.invoke('session.send', { to: 'native-agent', text: 'Same clock.', origin: { kind: 'model' } },
    async () => assert.fail('Expected steering'));
  await Promise.all([send(), send()]);
  f.reload(); await send();
  assert.equal(new Set(ids).size, 3);
  assert.ok(ids.every(id => /^native-session:native-agent:1800000000000:[a-z0-9]+$/.test(id)));
  assert.deepEqual(f.readStore(), before);
});

test('native steering resolves early nonce handles and pins answers for roster-absent bindings', async () => {
  const f = fixture('unused', 'early-steer', { hostOnly: true, memoryStore: true });
  const key = 'native:v2:native-session:native-agent', nonce = 'native-session:native-agent:turn-1';
  f.$.agent.list = async () => [{ id: 'native-agent', name: 'early-steer', type: AGENT_TYPE, status: 'running' }];
  const initial = { v: 2, type: AGENT_TYPE, session: 'native-session', agentId: 'native-agent', name: 'early-steer',
    cwd: `${f.root}/repo`, intent: { kind: 'task', nonce } };
  f.setStore({ [key]: initial });
  const seen = [];
  stubRun(f, async (argv, init) => {
    seen.push({ cmd: argv[2], stdin: init.stdin });
    if (argv[2] === 'status') {
      assert.equal(argv[argv.indexOf('--dispatch-nonce') + 1], nonce);
      return okRun({ running: [{ id: 'task-early', sessionId: 'native-session', dispatchSessionId: 'native-session',
        ownerId: 'owner-early', dispatchNonce: nonce, status: 'running' }], latestFinished: null, recent: [] });
    }
    assert.deepEqual([argv[2], argv[3], argv[argv.indexOf('--owner') + 1]], ['steer', 'task-early', 'owner-early']);
    return okRun({ jobId: 'task-early', deliveryId: argv[argv.indexOf('--delivery-id') + 1], status: 'applied', fallback: false });
  });
  assert.deepEqual(await f.invoke('session.send', { to: 'native-agent', text: 'Adjust early.', origin: { kind: 'model' } },
    async () => assert.fail('Expected early nonce-resolved steering')), { isDelivered: true });
  assert.deepEqual([seen.map(s => s.cmd), f.readStore()[key]], [['status', 'steer'], initial]);
  f.$.agent.list = async () => [];
  f.setStore({ [key]: { ...initial, jobId: 'task-early', ownerId: 'owner-early', status: 'needs_answer',
    questionId: 'q-1', answer: { status: 'needs_answer' } } });
  const queued = [];
  assert.deepEqual(await f.invoke('session.send', { to: 'native-agent', text: 'Small', origin: { kind: 'model' } },
    async e => { queued.push(e.text); return { isDelivered: true }; }), { isDelivered: true });
  assert.deepEqual(queued, ['[Fugato queued answer task-early q-1]\nSmall']);
});

test('native steering defers permission-mapped jobs once and re-derives permissions on continuation', async () => {
  const f = fixture('steer-applied');
  const setup = spawnSync(process.execPath, [plugin + '/bin/fugato', 'setup', '--permission-mapping', 'claude', '--json'],
    { cwd: `${f.root}/repo`, env: f.env, encoding: 'utf8' });
  assert.equal(setup.status, 0, setup.stderr);
  const pending = f.turn('Work until interrupted.', 1, true);
  try {
    const job = await until(() => f.jobs().find(job => job.turnId));
    assert.ok(job.request.permissionPolicy);
    await f.advance(1500);
    const queued = [];
    await f.invoke('session.send', { to: 'native-agent', text: 'Continue planning.', origin: { kind: 'model' } },
      async e => { queued.push(e.text); return { isDelivered: true }; });
    assert.deepEqual(queued, ['Continue planning.']);
    const delivery = steeringInbox(f, job).deliveries[0];
    assert.equal(delivery.status, 'deferred');
    assert.equal(delivery.reason, 'permission_mapping');
    assert.equal(steer(f, job, delivery.deliveryId, queued[0]).fallback, false);
    assert.equal(f.codexState().steers, undefined);
    f.abort(); await pending;
    const continued = await f.turn(queued.shift(), 2, false, { permissionMode: 'plan' });
    assert.equal(continued.status, 'completed');
    assert.equal(new Set(f.jobs().map(job => job.threadId)).size, 1);
    assert.equal(f.codexState().lastTurnStart.sandboxPolicy.type, 'readOnly');
    assert.equal(f.codexState().steers, undefined);
  } finally { f.abort(); await pending; }
});

test('native steering drain cancels a late always-approval after turn completion', () => {
  const f = fixture('steer-applied');
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import { writeJobFile } from ${JSON.stringify(new URL('../scripts/lib/state.mjs', import.meta.url).href)};
    import { CodexAppServerClient } from ${JSON.stringify(new URL('../scripts/lib/app-server.mjs', import.meta.url).href)};
    import { runAppServerTurn } from ${JSON.stringify(new URL('../scripts/lib/codex.mjs', import.meta.url).href)};
    const cwd = process.cwd(), jobId = 'late-approval', sessionId = 'native-session';
    const file = writeJobFile(cwd, jobId, { id: jobId, status: 'running', sessionId, ownerId: 'owner' });
    fs.writeFileSync(file.replace(/\\.json$/, '.steering.json'), JSON.stringify({ version: 1,
      deliveries: [{ deliveryId: 'steer', text: 'Finish the turn.', status: 'queued', sessionId, ownerId: 'owner' }] }));
    let answer, releaseSteer, approval, decision;
    const choice = new Promise(resolve => { answer = resolve; });
    const drainGate = new Promise(resolve => { releaseSteer = resolve; });
    const connect = CodexAppServerClient.connect;
    CodexAppServerClient.connect = async (...args) => {
      const client = await connect(...args), request = client.request.bind(client), context = client.setServerRequestContext.bind(client);
      client.request = async (method, ...params) => {
        if (method !== 'turn/steer') return request(method, ...params);
        approval = client.options.onApprovalRequest({ kind: 'computer-use-app', app: 'com.example.Late', threadId: params[0].threadId });
        const response = await request(method, ...params);
        await drainGate;
        return response;
      };
      client.setServerRequestContext = (threadId, turnId) => {
        context(threadId, turnId);
        if (threadId !== null || turnId !== null || !approval) return;
        setImmediate(async () => { answer('always'); decision = await approval; releaseSteer(); });
      };
      return client;
    };
    const result = await runAppServerTurn(cwd, { jobId, prompt: 'Work until steered.', sandbox: 'read-only',
      persistThread: true, onApprovalRequest: () => choice });
    assert.equal(result.turnEnded, true);
    assert.deepEqual(decision, { action: 'cancel', reason: 'turn-ended' });
    const config = process.env.CODEX_COMPANION_HOME + '/computer-use/config.toml';
    assert.ok(!fs.existsSync(config) || !fs.readFileSync(config, 'utf8').includes('com.example.Late'));
  `], { cwd: `${f.root}/repo`, env: f.env, encoding: 'utf8', timeout: 30000 });
  assert.equal(result.status, 0, result.error?.message || result.stderr);
});

test('native teammate identity survives named classic events, suffixed addresses, SendMessage wakes and stop', async () => {
  const f = fixture('review-ok', 'identity-scout');
  f.env.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS = '1';
  const classic = () => f.invoke('classic.SubagentStart', { session_id: 'native-session', agent_id: 'native-agent',
    agent_type: 'identity-scout-2' }, async () => ({}));
  const first = await f.turn('Investigate through an in-process teammate.', 1, false, {
    teammate: true, teammateId: 'identity-scout-2@fixture', afterSpawn: async () => {
      f.$.agent.list = async () => { throw new Error('Fixture discovery outage'); };
      await classic();
    }
  });
  assert.deepEqual([first.status, first.worker, f.readStore()['native:v2:native-session:native-agent'].name],
    ['completed', 'identity-scout-2', 'identity-scout-2']);
  const firstTask = f.capture.processes.find(p => p.kind === 'spawn' && p.request.argv[2] === 'task');
  assert.equal(firstTask.request.argv[firstTask.request.argv.indexOf('--agent-name') + 1], 'identity-scout-2');
  f.reload();
  f.$.agent.list = async () => { throw new Error('Fixture discovery outage'); };
  const second = await f.turn('The coordinator sent a message while you were working:\nContinue the investigation.\n\nAddress this before completing your current task.',
    2, false, { wake: true, afterSpawn: classic });
  assert.equal(second.status, 'completed');
  assert.equal(f.jobs().find(job => job.id === first.jobId).threadId, f.jobs().find(job => job.id === second.jobId).threadId);
  const stopped = fixture('interruptible-slow-task', 'identity-stopped');
  stopped.stopOnWait();
  const report = await stopped.turn('Wait for the owner stop.', 1, true, { teammate: true, afterSpawn: () =>
    stopped.invoke('classic.SubagentStart', { session_id: 'native-session', agent_id: 'native-agent', agent_type: 'identity-stopped' }, async () => ({})) });
  assert.ok(['interrupted', 'cancelled', 'owner_stopped'].includes(report.status));
  assert.equal(stopped.jobs()[0].result.interruptionConfirmed, true);
});

test('reused host ids pass non-native spawns and classic starts through during discovery outages', async () => {
  const f = fixture('unused', 'reused-worker', { hostOnly: true, memoryStore: true });
  const key = 'native:v2:native-session:native-agent';
  const original = { v: 2, type: AGENT_TYPE, session: 'native-session', agentId: 'native-agent', name: 'reused-worker',
    cwd: `${f.root}/repo`, jobId: 'task-prev', ownerId: 'owner-prev', threadId: 'thr-prev', status: 'completed', finishedAt: 1800000000000 };
  f.setStore({ [key]: original });
  f.$.agent.list = async () => { throw new Error('Fixture discovery outage'); };
  const explore = { session_id: 'native-session', agent_id: 'native-agent', agent_type: 'Explore' };
  await f.invoke('classic.SubagentStart', explore, async () => ({ additionalContext: ['Explore context'] }));
  const start = { agentId: 'native-agent', turnId: 'explore-turn', text: 'Explore without Codex.' };
  await f.invoke('turn.start', start, async e => ({ turnId: e.turnId }));
  assert.deepEqual(f.readStore()[key], original);
  await f.invoke('classic.SubagentStart', { ...explore, agent_type: AGENT_TYPE }, async () => ({}));
  await f.invoke('agent.spawn', { subagentType: 'Explore', tool_use_id: 'explore-spawn' }, async () => ({ model: 'haiku', agentId: 'native-agent' }));
  await f.invoke('turn.start', start, async e => ({ turnId: e.turnId }));
  const answer = 'Explore handled the assignment.';
  assert.equal((await f.invoke('turn.step', { ...start, index: 0 }, async function* () {
    yield { kind: 'text', index: 0, text: answer };
    yield { kind: 'stop', stopReason: 'end_turn', usage: null };
    return { answer, usage: null };
  })).answer, answer);
  assert.deepEqual([f.readStore()[key], f.readStore()['native:lifecycle:v1:native-session:native-agent'], f.capture.processes.length], [original, undefined, 0]);
});

test('Agent worktree isolation reaches custom host paths and durable permission mapping', async () => {
  const f = fixture('review-ok', 'worktree-worker');
  const custom = `${f.root}/custom-worktree`;
  fs.mkdirSync(custom); initGitRepo(custom);
  const setup = spawnSync(process.execPath, [plugin + '/bin/fugato', 'setup', '--permission-mapping', 'claude'],
    { env: f.env, cwd: `${f.root}/repo`, encoding: 'utf8' });
  assert.equal(setup.status, 0, setup.stderr);
  f.$.session.cwd = async () => custom;
  const first = await f.turn('Stay in the custom worktree.', 1, false, { isolation: 'worktree' });
  assert.equal(first.status, 'completed');
  const request = f.jobs().find(job => job.id === first.jobId).request;
  assert.equal(request.permissionPolicy.worktree, custom);
  assert.deepEqual(request.permissionPolicy.writableRoots, [custom]);
  assert.equal(f.readStore()['native:v2:native-session:native-agent'].isolation, 'worktree');
  const task = f.capture.processes.find(p => p.kind === 'spawn' && p.request.argv[2] === 'task');
  assert.equal(task.request.argv[task.request.argv.indexOf('--native-isolation') + 1], 'worktree');
  f.reload();
  const escape = await f.turn(`DUET: --cwd ${f.root}/repo\nRefuse the main checkout.`, 2, false, { wake: true });
  assert.equal(escape.status, 'blocked');
  assert.equal(f.jobs().length, 1);
});

test('native Codex remote and Gemini isolation modes refuse before names, jobs or host spawn', async () => {
  const f = fixture('unused', 'remote-worker', { hostOnly: true, memoryStore: true });
  const codexRes = await f.invoke('tool.call', { tool: 'Agent', tool_use_id: 'remote-call', subagent_type: AGENT_TYPE,
    name: 'remote-worker', prompt: 'Never start remotely.', isolation: 'remote' }, () => { throw new Error('Remote host spawn reached'); });
  const codexReport = JSON.parse(codexRes.deny);
  assert.deepEqual([codexReport.status, codexReport.blockers[0].code, codexReport.next],
    ['blocked', 'native_remote_isolation', 'Start a local native agent, optionally with isolation: "worktree".']);
  for (const isolation of ['worktree', 'remote']) {
    const gemRes = await f.invoke('tool.call', { tool: 'Agent', subagent_type: 'fugato:gemini-native', isolation },
      async () => assert.fail('Unsupported Gemini isolation reached Agent spawn'));
    const gemReport = JSON.parse(gemRes.deny);
    assert.match(gemReport.summary, new RegExp(isolation));
    assert.match(gemReport.next, /without isolation/);
  }
  assert.deepEqual([f.capture.processes, f.readStore()], [[], {}]);
});

test('native teammate mailbox guard rejects peers and unverified deliveries, preserving coordinator and other loops', async () => {
  const f = fixture('review-ok', 'mailbox-worker', { hostOnly: true });
  f.$.agent.list = async () => [{ id: 'native-agent', type: AGENT_TYPE, name: 'mailbox-worker', teammateId: 'mailbox-worker@fixture' },
    { id: 'other-agent', type: 'Explore' }];
  const input = { agentId: 'native-agent', text: 'Bounded mailbox assignment.', origin: { kind: 'coordinator', teammate: 'team-lead', isVerified: true } };
  let queued = 0;
  const receive = (value = input) => f.invoke('session.receive', value, async e => {
    queued++; assert.deepEqual(e, value); return { text: e.text };
  });
  assert.deepEqual(await receive(), { text: input.text });
  const peer = await receive({ ...input, origin: { kind: 'peer', teammate: 'peer-worker', isVerified: true } });
  assert.equal(JSON.parse(peer.consumed).blockers[0].code, 'native_teammate_unsupported');
  const unverified = await receive({ ...input, origin: { ...input.origin, isVerified: false } });
  assert.equal(JSON.parse(unverified.consumed).status, 'blocked');
  assert.deepEqual(await receive({ ...input, agentId: 'other-agent', origin: { kind: 'peer', teammate: 'peer-worker', isVerified: true } }), { text: input.text });
  f.$.session.id = async () => { throw new Error('Mailbox identity unavailable'); };
  const unavailable = await receive({ ...input, origin: { kind: 'peer', teammate: 'peer-worker', isVerified: true } });
  assert.equal(JSON.parse(unavailable.consumed).blockers[0].code, 'native_teammate_unsupported');
  assert.equal(queued, 2);
  assert.equal(f.capture.processes.length, 0);
});

test('native pane teammates refuse explicitly and auto panes return a teams-specific blocked report', async () => {
  const f = fixture('review-ok', 'pane-worker', { hostOnly: true });
  f.env.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS = '1';
  f.$.settings = { read: async () => ({ teammateMode: 'tmux' }) };
  const input = { tool: 'Agent', tool_use_id: 'pane-call', subagent_type: AGENT_TYPE, name: 'pane-worker', prompt: 'Never use panes.' };
  const refused = await f.invoke('tool.call', input, () => { throw new Error('Pane host spawn reached'); });
  assert.equal(JSON.parse(refused.deny).blockers[0].code, 'native_teammate_unsupported');
  assert.match(JSON.parse(refused.deny).next, /in-process teammate mode/);
  assert.equal(f.capture.processes.length, 0);
  f.$.settings.read = async () => ({ teammateMode: 'auto' });
  f.$.process.run = async argv => argv[0] === 'node' ? { exitCode: 0, stdout: process.execPath }
    : { exitCode: 0, stdout: '{"name":"pane-worker"}' };
  const automatic = await f.invoke('tool.call', input, async e => {
    const address = `${e.name}@fixture`;
    await f.invoke('agent.spawn', { subagentType: AGENT_TYPE, tool_use_id: input.tool_use_id, isTeammate: true,
      name: e.name, prompt: e.prompt }, async () => ({ model: 'haiku', agentId: address, teammateId: address }));
    return { result: { status: 'teammate_spawned', agentId: address, agent_id: address, teammate_id: address, name: e.name, prompt: e.prompt } };
  });
  assert.equal(JSON.parse(automatic.deny).blockers[0].code, 'native_teammate_unsupported');
  assert.match(JSON.parse(automatic.deny).next, /stop any pane teammate/);
  assert.deepEqual(f.readStore(), {});
  assert.equal(f.jobs().length, 0);
  assert.equal(fs.existsSync(`${f.root}/isolated/duet/native-unavailable.json`), false);
  const missing = fixture('review-ok', 'missing-loop', { hostOnly: true });
  await missing.invoke('agent.spawn', { subagentType: AGENT_TYPE, tool_use_id: 'missing-loop-call', isTeammate: true,
    name: 'missing-loop', prompt: 'No local start.' }, async () => ({ model: 'haiku', agentId: 'missing-loop' }));
  missing.reload();
  const noStart = await missing.invoke('turn.step', { agentId: 'missing-loop', turnId: 'missing-loop-turn', index: 0 },
    async function* () { throw new Error('Missing teammate loop reached Claude'); });
  assert.equal(JSON.parse(noStart.answer).blockers[0].code, 'native_teammate_unsupported');
  assert.equal(missing.capture.processes.length, 0);
  assert.equal(fs.existsSync(`${missing.root}/isolated/duet/native-unavailable.json`), false);
});

test('native caller names survive reservation, case collisions and resume', async () => {
  const f = fixture('review-ok', 'identity-review');
  const original = { result: {}, context: ['Original context'] };
  const first = await f.turn('Keep the caller label.', 1, false, { toolCall: true, toolResult: original });
  assert.equal(first.worker, 'identity-review');
  assert.deepEqual(f.capture.events.find(event => event.event === 'tool.call').result, original);
  const second = await f.turn('Avoid the same name.', 1, false, { toolCall: true, agentId: 'second-review', name: 'IDENTITY-REVIEW' });
  assert.notEqual(second.worker.toLowerCase(), first.worker.toLowerCase());
  assert.match(f.capture.events.filter(event => event.event === 'tool.call').at(-1).result.context[0], /requested "IDENTITY-REVIEW"/);
  f.reload();
  const resumed = await f.turn('Keep the existing name on resume.', 2, false, { toolCall: true });
  assert.equal(resumed.worker, first.worker);
  assert.equal(f.capture.processes.filter(p => p.request.argv[2] === 'reserve-name').length, 2);
  const reserved = fixture('review-ok', 'TaSk-review');
  const named = await reserved.turn('Assign an admissible name before spawn.', 1, false, { toolCall: true });
  const reserve = reserved.capture.processes.find(p => p.request.argv[2] === 'reserve-name');
  assert.equal(reserve.request.argv.includes('--preferred'), false);
  const spawned = reserved.capture.events.find(e => e.event === 'agent.spawn').input.name;
  assert.ok(AGENT_NAMES.includes(spawned));
  assert.equal(named.worker, spawned);
  assert.equal(reserved.readStore()['native:v2:native-session:native-agent'].name, spawned);
});

test('native role presets dispatch and persist roles, sandbox ceilings and saved defaults', async () => {
  const type = 'fugato:codex-implementer', f = fixture('review-ok', 'preset-implementer');
  const first = await f.turn('DUET: --model fixture-model --effort high --fast\nFirst role assignment.', 1, false, { agentType: type });
  assert.equal(first.status, 'completed');
  const initial = f.jobs().find(job => job.id === first.jobId);
  assert.deepEqual([initial.request.sandbox, initial.request.agentType, initial.request.model, initial.request.effort, initial.request.serviceTier],
    ['workspace-write', type, 'fixture-model', 'high', 'priority']);
  assert.match(initial.request.prompt, /Codex implementer role/);
  f.reload();
  const second = await f.turn('Continue the role assignment.', 2, false, { wake: true });
  const followup = f.jobs().find(job => job.id === second.jobId);
  assert.deepEqual([followup.threadId, followup.request.sandbox, followup.request.agentType, followup.request.model, followup.request.effort, followup.request.serviceTier],
    [initial.threadId, 'workspace-write', type, 'fixture-model', 'high', 'priority']);
  assert.match(followup.request.prompt, /Codex implementer role/);
  const conflict = await f.turn('DUET: --sandbox danger-full-access\nRefuse the sandbox override.', 3, false, { wake: true });
  assert.deepEqual([conflict.blockers[0].code, f.jobs().length], ['native_preset_sandbox', 2]);
});

test('fresh native headers forward roles to the companion and keep Agent effort out of role selection', async () => {
  const f = fixture('review-ok');
  const report = await f.turn('DUET: --role implement\nComplete this assignment.', 1, false, { effort: 'low' });
  assert.equal(report.status, 'completed', JSON.stringify(report));
  const { request } = f.jobs()[0];
  assert.deepEqual([request.model, request.effort, request.role], ['gpt-6.2-sol', 'high', 'implement']);
  assert.ok(!('role' in report) && !('highStakes' in report));
  const launch = f.capture.processes.find(p => p.kind === 'spawn' && p.request.argv[2] === 'task').request.argv;
  assert.deepEqual([launch.includes('--role'), launch.includes('--model'), launch.includes('--effort')], [true, false, false]);
  f.reload();
  const refused = await f.turn('DUET: --role debug\nContinue the assignment.', 2, false, { wake: true });
  assert.deepEqual([refused.status, refused.summary, f.jobs().length],
    ['blocked', 'role flags apply to a fresh dispatch; follow-ups keep the recorded model and effort (use --model/--effort to change them)', 1]);
});

test('a role header after a refused first turn or intent+closure replay is rejected as a follow-up', async () => {
  const f = fixture('unused', 'native-worker', { hostOnly: true, memoryStore: true });
  const initial = await f.turn('DUET: --sandbox workspace-write\nReview the change.', 1, false, { agentType: 'fugato:codex-reviewer' });
  assert.deepEqual([initial.blockers[0].code, initial.jobId], ['native_preset_sandbox', null]);
  f.reload();
  const reply = await f.turn('The coordinator sent a message while you were working:\nDUET: --role debug\nReview again.\n\nAddress this before completing your current task.',
    2, false, { wake: true });
  assert.equal(reply.status, 'blocked');
  assert.equal(reply.summary, 'role flags apply to a fresh dispatch; follow-ups keep the recorded model and effort (use --model/--effort to change them)');
  // Intent + closure without cached answer still enforces follow-up role refusal after reload.
  const f2 = fixture('unused', 'native-worker', { hostOnly: true, memoryStore: true });
  f2.setStore({
    'native:v2:native-session:native-agent': { v: 2, type: AGENT_TYPE, session: 'native-session', agentId: 'native-agent',
      cwd: `${f2.root}/repo`, intent: { session: 'native-session', agentId: 'native-agent', turnId: 'turn-1', kind: 'task', nonce: 'n1' } },
    'native:closed:v1:native-session:native-agent': { turnId: 'turn-1', at: 1800000000000 },
  });
  const reply2 = await f2.turn('DUET: --role debug\nReview again.', 2, false, { wake: true });
  assert.equal(reply2.status, 'blocked');
  assert.equal(reply2.summary, 'role flags apply to a fresh dispatch; follow-ups keep the recorded model and effort (use --model/--effort to change them)');
  assert.deepEqual([f.capture.processes, f2.capture.processes], [[], []]);
});

test('native Gemini worker dispatches ACP, keeps its backend on reload and omits Codex defaults', async () => {
  const f = fixture('review-ok', 'gemini-worker');
  const acp = installFakeAntigravity(`${f.root}/antigravity`, { behavior: 'worker-report' });
  f.env.FUGATO_ANTIGRAVITY_BIN = acp.binary;
  f.env.CODEX_COMPANION_BIN = `${f.root}/bin/unavailable-codex`;
  const type = 'fugato:gemini-native';
  const first = await f.turn('Check this assignment with Gemini.', 1, false, { agentType: type, effort: 'max' });
  assert.equal(first.status, 'completed', JSON.stringify(first));
  const initial = f.jobs().find(job => job.id === first.jobId);
  assert.equal(initial.request.backend, 'antigravity');
  assert.equal(initial.request.agentType, type);
  const launch = f.capture.processes.find(record => record.kind === 'spawn' && record.request.argv[2] === 'task').request;
  assert.equal(launch.argv[launch.argv.indexOf('--backend') + 1], 'antigravity');
  assert.equal(launch.argv.includes('--effort'), false, 'Claude shell effort must not configure Gemini');
  assert.equal(launch.argv.includes('--model'), false);
  assert.equal(launch.argv.includes('--fast'), false);
  assert.equal(launch.argv.includes('--sandbox'), false, 'The preset must not override a configured sandbox');
  assert.deepEqual(acp.requests().filter(request => request.method === 'session/set_config_option').map(request => request.params.value), ['xhigh']);
  assert.equal(fs.existsSync(f.env.CODEX_FIXTURE_STATE_PATH), false, 'Codex must not run for a Gemini task');
  assert.equal(first.usage.totalTokens, 9652, 'Use the prompt result, not the context occupation update');
  const notices = f.capture.notices.map(notice => notice.message.content[0].text).join('\n');
  assert.match(notices, /Antigravity worker .* started/);
  assert.doesNotMatch(notices, /provider: OpenAI Codex/);
  f.reload();
  const followup = await f.turn('DUET: --effort high\nContinue the same Gemini assignment.', 2, false, { wake: true });
  assert.equal(followup.status, 'completed', JSON.stringify(followup));
  const continued = f.jobs().find(job => job.id === followup.jobId);
  assert.equal(continued.threadId, initial.threadId);
  assert.equal(continued.request.backend, 'antigravity');
  assert.equal(continued.request.agentType, type);
  assert.equal(continued.request.effort, 'high');
  assert.ok(acp.requests().some(request => request.method === 'session/load' && request.params.sessionId === initial.threadId));
  assert.doesNotMatch(JSON.stringify(followup), /OLD REPLAY MUST BE EXCLUDED/);
  const conflict = await f.turn('DUET: --backend codex\nChange this worker backend.', 3, false, { wake: true });
  assert.equal(conflict.blockers[0].code, 'native_preset_backend');
  assert.equal(f.jobs().length, 2);
});

const yieldSpawn = chunks => Object.assign((async function* () { for (const chunk of chunks) yield chunk; })(), { result: Promise.resolve({ code: 0, signal: null }) });
const nodeOr = fn => async argv => argv[0] === 'node' && argv[1] === '-p' ? okRun(`${process.execPath}\n`) : (fn(argv) ?? okRun({}));

test('native Gemini roundtable header parses, binds state.roundtable, and rejects agent-type/backend mismatches', async () => {
  const f = fixture('review-ok', 'critic', { hostOnly: true, memoryStore: true });
  const ws = fs.mkdtempSync(path.join(f.root, 'seat-ws-')), realWs = fs.realpathSync(ws);
  const roomId = 'rt-test-gemini', spawns = [], stubJobs = [];
  let seq = 0;
  f.$.process.spawn = request => {
    spawns.push(clone(request));
    const nonce = request.argv[request.argv.indexOf('--dispatch-nonce') + 1], jobId = `task-gem-${++seq}`;
    stubJobs.push({ id: jobId, sessionId: 'native-session', status: 'completed', dispatchNonce: nonce,
      threadId: 'acp-thread-1', ownerId: 'owner-1', agentName: 'critic',
      request: { backend: 'antigravity', cwd: realWs, roundtable: { roomId, persona: 'critic' } } });
    return yieldSpawn([{ stream: 'stdout', text: JSON.stringify({ status: 'completed', worker: 'critic', jobId,
      backend: 'antigravity', provider: 'Google Antigravity', summary: 'Done.', next: null, details: null }) + '\n' }]);
  };
  f.$.process.run = nodeOr(argv => {
    if (argv[2] === 'status' && argv[3] === '--all') return okRun({ running: [], latestFinished: stubJobs.at(-1) ?? null, recent: stubJobs.slice(0, -1) });
    if (argv[2] === 'status') return okRun({ job: stubJobs.find(item => item.id === argv[3]) });
  });
  const header = `DUET: --backend antigravity --model gemini-4-neon --effort high --roundtable ${roomId} --persona critic --cwd "${ws}"\n`;
  assert.equal((await f.turn(header + 'Give an independent first result.', 1, false, { agentType: 'fugato:gemini-native' })).status, 'completed');
  const state = f.readStore()['native:v2:native-session:native-agent'];
  assert.deepEqual([state.roundtable, state.backend, state.cwd], [{ roomId, persona: 'critic' }, 'antigravity', realWs]);
  for (const [flag, value] of [['--backend', 'antigravity'], ['--model', 'gemini-4-neon'], ['--effort', 'high'],
    ['--roundtable', roomId], ['--persona', 'critic'], ['--agent-type', 'fugato:gemini-native']]) {
    assert.equal(spawns[0].argv[spawns[0].argv.indexOf(flag) + 1], value);
  }
  assert.equal((await f.turn(header + 'Continue the same roundtable.', 2, false, { agentType: 'fugato:gemini-native' })).status, 'completed');
  assert.deepEqual([spawns[1].argv.includes('--roundtable'), spawns[1].argv.includes('--persona'),
    spawns[1].argv[spawns[1].argv.indexOf('--thread') + 1]], [false, false, 'acp-thread-1']);
  for (const [agentType, flags] of [
    [AGENT_TYPE, `--backend antigravity --roundtable ${roomId} --persona critic`],
    ['fugato:codex-reviewer', '--backend antigravity'],
    ['fugato:gemini-native', '--backend codex']
  ]) {
    const mismatch = fixture('review-ok', 'critic', { hostOnly: true, memoryStore: true });
    const refused = await mismatch.turn(`DUET: ${flags}\nWrong backend.`, 1, false, { agentType });
    assert.deepEqual([refused.status, refused.blockers[0].code, mismatch.capture.processes.length,
      mismatch.readStore()['native:v2:native-session:native-agent'].roundtable], ['blocked', 'native_preset_backend', 0, undefined]);
  }
});

const geminiType = 'fugato:gemini-native';
test('the native Gemini header shows dispatch settings and refreshes them after ACP selection', async () => {
  const f = fixture('review-ok', 'gemini-display', { hostOnly: true, memoryStore: true });
  let nonce = '', selected = false, release;
  const gate = new Promise(resolve => { release = resolve; });
  const job = () => ({ id: 'task-gd', sessionId: 'native-session', dispatchSessionId: 'native-session', status: 'running',
    dispatchNonce: nonce, ownerId: 'own-gd', agentName: 'gemini-display',
    request: { backend: 'antigravity', model: 'gemini-4-neon', effort: 'xhigh', cwd: `${f.root}/repo` },
    ...(selected ? { selectedModel: 'gemini-3.8-flash', selectedEffort: 'medium' } : {}) });
  f.$.process.spawn = request => {
    nonce = request.argv[request.argv.indexOf('--dispatch-nonce') + 1];
    const record = { kind: 'spawn', request: clone(request), chunks: [] };
    f.capture.processes.push(record);
    return Object.assign((async function* () {
      yield { stream: 'stdout', text: '[1] Antigravity: Starting ACP...\n' };
      await gate;
      yield { stream: 'stdout', text: JSON.stringify({ status: 'completed', worker: 'gemini-display', jobId: 'task-gd',
        backend: 'antigravity', provider: 'Google Antigravity', summary: 'Done.', next: null, details: null }) + '\n' };
      record.exit = { code: 0, signal: null };
    })(), { result: Promise.resolve({ code: 0, signal: null }) });
  };
  f.$.process.run = nodeOr(argv => {
    if (argv[2] === 'status' && argv[3] === '--all') return okRun({ running: [job()], latestFinished: null, recent: [] });
    if (argv[2] === 'status') return okRun({ job: job() });
  });
  const prompt = 'Show the settings for this turn.';
  const pending = f.turn(prompt, 1, false, { agentType: geminiType, ...appendRenderPrompt(f, prompt) });
  const header = async () => renderLeaves(await renderNativePrompt(f, prompt, 120)).join('');
  try {
    await until(() => Boolean(f.readStore()['native:v2:native-session:native-agent']?.jobId));
    assert.match(await header(), /worker · gemini-4-neon xhigh/);
    selected = true;
    await f.advance(2000);
    assert.match(await header(), /worker · gemini-3\.8-flash medium/);
  } finally { release(); await pending; }
});

const renderCard = async (f, report) => {
  const card = await f.invoke('ui.render', { component: 'AssistantMessage', viewport: { columns: 120 },
    props: { text: JSON.stringify(report) } }, async () => assert.fail('Native report fell through to raw JSON'));
  assert.equal(card.type, 'Box');
  return card.children.map(row => renderLeaves(row).join('')).join('\n');
};

test('a rejected Antigravity launch leaves a fresh Codex retry with its original effort', async () => {
  const f = fixture('review-ok', 'native-worker', { hostOnly: true, memoryStore: true });
  const spawns = [];
  let nonce = '';
  f.$.process.spawn = request => {
    spawns.push(clone(request));
    nonce = request.argv[request.argv.indexOf('--dispatch-nonce') + 1];
    return yieldSpawn([{ stream: 'stdout', text: JSON.stringify({ status: 'completed', worker: 'native-worker',
      jobId: 'task-retry-1', summary: 'Done.', next: null, details: null }) + '\n' }]);
  };
  const job = () => ({ id: 'task-retry-1', sessionId: 'native-session', dispatchSessionId: 'native-session', status: 'completed',
    turnEnded: true, dispatchNonce: nonce, threadId: 'thr-retry', ownerId: 'own-retry', agentName: 'native-worker',
    request: { cwd: `${f.root}/repo`, effort: 'high' } });
  f.$.process.run = nodeOr(argv => {
    if (argv[2] === 'status' && argv[3] === '--all') return okRun({ running: [], latestFinished: nonce ? job() : null, recent: [] });
    if (argv[2] === 'status') return okRun({ job: job() });
  });
  const refused = await f.turn('DUET: --backend antigravity --sandbox read-only\nUse a sandbox.', 1, false, { effort: 'high' });
  assert.deepEqual([refused.status, spawns.length], ['blocked', 0]);
  assert.notEqual(f.readStore()['native:v2:native-session:native-agent'].backend, 'antigravity');
  f.reload();
  const report = await f.turn('Retry with Codex.', 2, false, { wake: true });
  assert.equal(report.status, 'completed', JSON.stringify(report));
  const args = spawns.at(-1).argv;
  assert.deepEqual([args.includes('--fresh'), args.includes('--backend'), args[args.indexOf('--effort') + 1],
    'backend' in report, 'provider' in report], [true, false, 'high', false, false]);
});

test('a fresh Gemini capacity refusal points to the Antigravity fallback', async () => {
  const f = fixture('review-ok', 'gemini-full', { hostOnly: true });
  f.setStore({ 'native:v2:foreign:busy': { v: 2, type: AGENT_TYPE, session: 'foreign', agentId: 'busy',
    incoming: { turnId: 'running', text: 'x'.repeat(524288) } } });
  const refused = await f.turn('Start a Gemini worker.', 1, false, { agentType: geminiType });
  assert.equal(refused.blockers[0].code, 'native_capacity');
  assert.match(refused.next, /fugato task --backend antigravity/);
  assert.doesNotMatch(refused.next, /native-fallback/);
  assert.match(await renderCard(f, refused), /fugato task --backend\s+antigravity/);
  assert.equal(f.jobs().length, 0);
});

test('native Gemini usage identifies Google Antigravity and the reported model only when usage exists', async () => {
  const f = fixture('review-ok', 'gemini-usage', { hostOnly: true, memoryStore: true });
  const stubJobs = [];
  let seq = 0;
  f.$.process.spawn = request => {
    const nonce = request.argv[request.argv.indexOf('--dispatch-nonce') + 1], jobId = `task-gu-${++seq}`;
    const usage = seq === 2 ? { inputTokens: 1200, cachedInputTokens: 0, outputTokens: 452, reasoningOutputTokens: 0, totalTokens: 9652 } : undefined;
    const report = { status: 'completed', worker: 'gemini-usage', jobId, backend: 'antigravity', provider: 'Google Antigravity',
      ...(usage ? { model: 'gemini-4-neon', usage } : {}), summary: 'Done.', next: null, details: null };
    stubJobs.push({ id: jobId, sessionId: 'native-session', dispatchSessionId: 'native-session', status: 'completed', turnEnded: true,
      dispatchNonce: nonce, threadId: 'acp-gu', ownerId: `own-${seq}`, agentName: 'gemini-usage',
      request: { backend: 'antigravity', cwd: `${f.root}/repo` } });
    return yieldSpawn([{ stream: 'stdout', text: JSON.stringify(report) + '\n' }]);
  };
  f.$.process.run = nodeOr(argv => {
    if (argv[2] === 'status' && argv[3] === '--all') return okRun({ running: [], latestFinished: stubJobs.at(-1) ?? null, recent: stubJobs.slice(0, -1) });
    if (argv[2] === 'status') return okRun({ job: stubJobs.find(item => item.id === argv[3]) });
  });
  const first = await f.turn('Finish without reporting token usage.', 1, false, { agentType: geminiType });
  assert.ok(!first.usage);
  assert.doesNotMatch(await renderCard(f, first), /tokens/);
  assert.doesNotMatch(JSON.stringify(f.capture.notices), /tokens \(provider:/);

  const report = await f.turn('Report tokens.', 2, false, { wake: true });
  const notices = f.capture.notices.map(notice => notice.message.content[0].text).join('\n');
  assert.match(notices, /Antigravity tokens \(provider: Google Antigravity, model gemini-4-neon\).*9,652 total/);
  assert.doesNotMatch(notices, /OpenAI Codex/);
  assert.match(await renderCard(f, report), /Google Antigravity · gemini-4-neon · 9.65k tokens/);
  f.reload();
  assert.ok(isC2Report(report));
  assert.match(await renderCard(f, report), /Google Antigravity · gemini-4-neon · 9.65k tokens/);
});

const busyGemini = { isDelivered: false, reason: 'This Gemini worker is in the middle of a turn and cannot take new instructions. Wait for its report, then send again.' };
function geminiInbox(f) {
  const messages = [];
  const send = (text, to = 'native-agent') => f.invoke('session.send', { to, text, origin: { kind: 'model' } }, async e => {
    messages.push(e.text);
    return { isDelivered: true };
  });
  const receive = number => {
    assert.ok(messages.length);
    return f.turn(`The coordinator sent a message while you were working:\n${messages.shift()}\n\nAddress this before completing your current task.`, number, false, { wake: true });
  };
  return { send, receive, messages };
}

const answerTo = (id, body) => `Answer ${id}\n${body}`;
const permissionRequest = (toolCallId, content = 'replacement') => ({ method: 'session/request_permission', params: {
  toolCall: { toolCallId, name: 'edit_file', kind: 'edit', rawInput: { Path: 'report  file.txt', Replacement: content } },
  options: [{ optionId: 'allow', kind: 'allow_once', name: 'Allow' }, { optionId: 'deny', kind: 'reject_once', name: 'Deny' }]
} });
const literalGrant = 'Allow "npm run test:sk-demo" for this job';
function grantRequest() {
  const request = permissionRequest('grant'), rawInput = { CommandLine: 'npm run test:sk-demo' };
  request.params.toolCall = { toolCallId: 'grant', name: 'run_command', kind: 'execute', rawInput, args: rawInput };
  return request;
}

// A running host keeps the loaded JS modules while the installation behind
// $.plugin.root can change. Exercise both actual trees, including their parsers.
test('native 1.12.1 and current adapter/CLI pairings deliver each report once', async t => {
  const archive = spawnSync('git', ['archive', '--format=tar', 'a6ac07a', 'plugins/codex'],
    { cwd: path.resolve(plugin, '../..'), maxBuffer: 16 * 1024 * 1024 });
  assert.equal(archive.status, 0, archive.stderr?.toString());
  const extracted = spawnSync('tar', ['-xf', '-', '-C', cacheRoot], { input: archive.stdout });
  assert.equal(extracted.status, 0, extracted.stderr?.toString());
  const previous = path.join(cacheRoot, 'plugins/codex');
  const oldAdapter = await import(pathToFileURL(path.join(previous, 'hooks/register.mjs')));
  const sessionId = 'native-session';
  for (const [adapter, installed] of [[oldAdapter.register, plugin], [register, previous]]) {
    const { claimUnreported: claim } = await import(pathToFileURL(path.join(installed, 'scripts/lib/report-delivery.mjs')));
    let probes = 0;
    for (const verb of ['task', 'answer', 'wait', 'result', 'stop']) await t.test(
      `1.12.1 ${installed === plugin ? 'adapter' : 'CLI'} · ${verb}`, async () => {
        const f = fixture(verb === 'stop' ? 'interruptible-slow-task' : ['wait', 'result'].includes(verb) ? 'w5-parent' : 'review-ok');
        f.$.plugin.root = installed;
        f.reload(false, adapter);
        const spawnVerbs = () => f.capture.processes.filter(p => p.kind === 'spawn').map(p => p.request.argv[2]);
        let report;
        if (verb === 'answer') {
          const acp = installFakeAntigravity(`${f.root}/acp`, { serverRequests: [grantRequest()] });
          f.env.FUGATO_ANTIGRAVITY_BIN = acp.binary;
          const asked = await f.turn('Run the test.', 1, false, { agentType: geminiType });
          assert.equal(asked.status, 'needs_answer', asked.summary);
          assert.deepEqual(asked.question.options, ['Allow once', literalGrant, 'Deny']);
          assert.ok(asked.next.includes(literalGrant));
          assert.equal(f.jobs()[0].reportEmittedAt, undefined);
          const inbox = geminiInbox(f);
          assert.deepEqual(await inbox.send(answerTo(asked.question.id, asked.question.options[1])), { isDelivered: true });
          report = await inbox.receive(2);
          assert.equal(report.status, 'completed', JSON.stringify(report));
          assert.deepEqual(acp.state().serverResponses.map(r => r.result.outcome.optionId), ['allow']);
          assert.equal(f.capture.processes.filter(p => p.request.argv[2] === 'result').length, 1);
        } else if (verb === 'wait' || verb === 'result') {
          const asked = await f.turn('Ask about scope.', 1);
          assert.equal(asked.status, 'needs_answer', asked.summary);
          const job = f.jobs()[0];
          // Resolve the slot externally, without attaching another waiter.
          const answer = spawnSync(process.execPath, [installed + '/scripts/codex-companion.mjs', 'answer', job.id,
            '--question', asked.question.id, '--owner', job.ownerId, '--json', '--session', sessionId, '--cwd', job.workspaceRoot],
          { input: 'Small', env: f.env, encoding: 'utf8' });
          assert.equal(answer.status, 0, answer.stderr || answer.stdout);
          await until(() => f.jobs()[0].status === 'completed');
          assert.equal(f.jobs()[0].reportEmittedAt, undefined);
          if (verb === 'wait') {
            // Recover an intent whose response was lost, without a second task.
            const store = f.readStore(), binding = store['native:v2:native-session:native-agent'];
            delete binding.answeredTurn; delete binding.answer;
            f.setStore(store);
            const turn = { agentId: 'native-agent', turnId: 'turn-1' };
            const { answer } = await f.invoke('turn.step', { ...turn, index: 0 }, async function* () { assert.fail('Unexpected model'); });
            await f.invoke('turn.complete', { ...turn, answer, isAborted: false }, async e => ({ text: e.answer }));
            report = JSON.parse(answer);
          } else report = await f.turn('Late answer', 2);
        } else {
          if (verb === 'stop') f.stopOnWait();
          report = await f.turn('Run this assignment.', 1, verb === 'stop');
        }
        assert.equal(report.status, verb === 'stop' ? 'interrupted' : 'completed', JSON.stringify(report));
        assert.deepEqual(spawnVerbs(), ['task', ...(['answer', 'wait', 'result'].includes(verb) ? [verb] : [])]);
        const jobs = f.jobs();
        assert.equal(jobs.length, 1);
        assert.equal(jobs[0].id, report.jobId);
        assert.ok(Number.isFinite(Date.parse(jobs[0].reportEmittedAt)), 'A terminal report must be acknowledged');
        const calls = f.capture.processes.map(p => p.request.argv);
        probes += calls.filter(argv => argv.includes('--native-capabilities')).length;
        assert.equal(calls.some(argv => argv.includes('--native-inspect') || argv.includes('--native-defer-ack')), false);
        assert.equal(calls.filter(argv => argv.includes('--mark-emitted')).length, Number(verb === 'stop'));
        assert.deepEqual(claim({ sessionId }, f.env, Date.now() + 60000), []);
      });
    assert.equal(probes, installed === previous ? 1 : 0);
  }
  // One already-loaded adapter, with a warm cache, observes both replacements
  // at the same path. Concurrent callers share the non-dispatching probe.
  const f = fixture('unused', 'probe', { hostOnly: true });
  const link = path.join(cacheRoot, 'installed');
  f.$.plugin.root = link;
  const state = { session: sessionId, cwd: f.root + '/repo' };
  for (const installed of [plugin, previous, plugin]) {
    fs.symlinkSync(installed, link + '-next', 'dir');
    fs.renameSync(link + '-next', link);
    const flags = { task: '--native-defer-ack', answer: '--native-defer-ack', wait: '--native-defer-ack', result: '--native-inspect' };
    await Promise.all(Object.entries(flags).map(async ([verb, flag]) => {
      const request = await command(f.$, state, [verb]);
      assert.equal(request.argv.includes(flag), installed === plugin);
    }));
  }
  assert.deepEqual(f.capture.processes.filter(p => p.request.argv.includes('--native-capabilities')).map(p => p.value.exitCode), [0, 0, 0]);
  assert.equal(f.jobs().length, 0);
});

test('the Gemini job grant displayed on a native card is accepted verbatim, then redacted in history', async () => {
  const f = fixture('review-ok', 'gemini-literal');
  const acp = installFakeAntigravity(`${f.root}/acp`, { serverRequests: [grantRequest()] });
  f.env.FUGATO_ANTIGRAVITY_BIN = acp.binary;
  const asked = await f.turn('Run the test.', 1, false, { agentType: geminiType });
  assert.equal(asked.status, 'needs_answer', asked.summary);
  assert.deepEqual(asked.question.options, ['Allow once', literalGrant, 'Deny']);
  assert.ok(asked.next.includes(literalGrant));
  assert.ok((await renderCard(f, asked)).includes(literalGrant));
  const inbox = geminiInbox(f);
  await inbox.send(answerTo(asked.question.id, asked.question.options[1]));
  const result = await inbox.receive(2);
  assert.equal(result.status, 'completed', JSON.stringify(result));
  assert.deepEqual(acp.state().serverResponses.map(r => r.result.outcome.optionId), ['allow']);
  assert.match(f.jobs()[0].questionHistory.at(-1).options[1], /REDACTED/);
  assert.doesNotMatch(JSON.stringify([f.jobs()[0].questionHistory, result]), /sk-demo/);
});

test('queued Gemini answers keep their question ID across a reload and a second permission request', async () => {
  const f = fixture('review-ok', 'gemini-two-questions');
  const acp = installFakeAntigravity(`${f.root}/acp`, { serverRequests: [permissionRequest('one'), permissionRequest('two')] });
  f.env.FUGATO_ANTIGRAVITY_BIN = acp.binary;
  const inbox = geminiInbox(f);
  const q1 = await f.turn('Review both changes.', 1, false, { agentType: geminiType });
  assert.equal(q1.status, 'needs_answer');
  assert.equal(q1.next, `SendMessage to ${q1.worker}: "Answer ${q1.question.id}\nAllow once" (or Deny, or Deny: <guidance>)`);
  const card = await renderCard(f, q1);
  assert.ok(card.includes('  question') && card.includes('report  file.txt') && card.includes(q1.next), card);
  assert.ok(q1.question.options.every((opt, i) => card.includes(`${i + 1}. ${opt}`)), card);
  const allow = answerTo(q1.question.id, 'Allow once'), deny = answerTo(q1.question.id, 'Deny');
  for (const message of [allow, deny]) assert.deepEqual(await inbox.send(message), { isDelivered: true });
  assert.deepEqual(inbox.messages, [allow, deny]);
  // Leave another Q1 send in roster lookup while the first answer opens Q2
  // and the host re-registers the hooks.
  const list = f.$.agent.list;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  f.$.agent.list = async () => { f.$.agent.list = list; await gate; return list(); };
  const delayed = inbox.send(allow);
  let q2;
  try { q2 = await inbox.receive(2); f.reload(); } finally { release(); }
  assert.deepEqual(await delayed, { isDelivered: true });
  assert.deepEqual(inbox.messages, [deny, allow]);
  assert.equal(q2.status, 'needs_answer');
  assert.notEqual(q2.question.id, q1.question.id);
  for (const turn of [3, 4]) {
    const stale = await inbox.receive(turn);
    assert.equal(stale.question.id, q2.question.id);
    assert.equal(stale.next, `SendMessage to ${q2.worker}: "Answer ${q2.question.id}\nAllow once" (or Deny, or Deny: <guidance>)`);
    assert.ok(stale.notice.includes(stale.next));
    assert.equal(f.jobs()[0].pendingQuestion.id, q2.question.id);
  }
  assert.deepEqual(acp.state().serverResponses.map(r => r.result.outcome.optionId), ['allow']);
  // Old hook versions retained the last displayed question in the binding.
  // Even a stale completed report cannot change the recipient of this answer.
  const store = f.readStore(), binding = store['native:v2:native-session:native-agent'];
  Object.assign(binding, { status: 'completed', answer: { status: 'completed' }, questionId: q1.question.id, returnedTurn: null });
  f.setStore(store);
  await inbox.send(answerTo(q2.question.id, 'Deny'));
  assert.equal((await inbox.receive(5)).blockers[0].code, 'approval_denied');
  assert.deepEqual(acp.state().serverResponses.map(r => r.result.outcome.optionId), ['allow', 'deny']);
  assert.equal(f.jobs().length, 1);
});

test('a Gemini answer that loses the companion lock re-shows the new question', async () => {
  const f = fixture('review-ok', 'gemini-answer-race');
  const acp = installFakeAntigravity(`${f.root}/acp`, { serverRequests: [permissionRequest('one'), permissionRequest('two')] });
  f.env.FUGATO_ANTIGRAVITY_BIN = acp.binary;
  const first = await f.turn('Review both changes.', 1, false, { agentType: geminiType });
  const inbox = geminiInbox(f), spawn = f.$.process.spawn;
  await inbox.send(answerTo(first.question.id, 'Deny'));
  let second;
  f.$.process.spawn = request => {
    if (request.argv[2] === 'answer') {
      f.$.process.spawn = spawn;
      const winner = spawnSync(process.execPath, [plugin + '/bin/fugato', 'answer', first.jobId, '--question', first.question.id,
        '--cwd', `${f.root}/repo`, '--session', 'native-session'], { env: f.env, input: 'Allow once', encoding: 'utf8' });
      assert.equal(winner.status, 0, winner.stderr || winner.stdout);
      second = JSON.parse(winner.stdout.trim().split('\n').at(-1)).question.id;
    }
    return spawn(request);
  };
  const retry = await inbox.receive(2);
  assert.deepEqual([retry.status, retry.question.id], ['needs_answer', second]);
  assert.notEqual(second, first.question.id);
  assert.ok(retry.notice.includes(retry.next));
  assert.deepEqual(acp.state().serverResponses.map(r => r.result.outcome.optionId), ['allow']);
  // A lost final save leaves the unanswered Gemini question reachable via recheck().
  const store = f.readStore(), binding = store['native:v2:native-session:native-agent'];
  delete binding.answeredTurn; delete binding.answer;
  f.setStore(store); f.reload();
  await inbox.send(answerTo(second, 'Deny'));
  assert.equal((await inbox.receive(3)).blockers[0].code, 'approval_denied');
  assert.equal(f.jobs().length, 1);
});

test('the native follow-up size limit counts the extracted body on Gemini and Codex', async () => {
  for (const type of [geminiType, AGENT_TYPE]) {
    const f = fixture('review-ok', 'message-limit', { hostOnly: true, memoryStore: true });
    const inputs = [], stubJobs = [];
    let seq = 0;
    f.$.process.spawn = request => {
      inputs.push(request.input);
      const nonce = request.argv[request.argv.indexOf('--dispatch-nonce') + 1], jobId = `task-ml-${++seq}`;
      const extra = type === geminiType ? { backend: 'antigravity', provider: 'Google Antigravity' } : {};
      stubJobs.push({ id: jobId, sessionId: 'native-session', dispatchSessionId: 'native-session', status: 'completed', turnEnded: true,
        dispatchNonce: nonce, threadId: 'thr-ml', ownerId: `own-${seq}`, agentName: 'message-limit',
        request: { ...(type === geminiType ? { backend: 'antigravity' } : {}), cwd: `${f.root}/repo` } });
      return yieldSpawn([{ stream: 'stdout', text: JSON.stringify({ status: 'completed', worker: 'message-limit', jobId,
        ...extra, summary: 'Done.', next: null, details: null }) + '\n' }]);
    };
    f.$.process.run = nodeOr(argv => {
      if (argv[2] === 'status' && argv[3] === '--all') return okRun({ running: [], latestFinished: stubJobs.at(-1) ?? null, recent: stubJobs.slice(0, -1) });
      if (argv[2] === 'status') return okRun({ job: stubJobs.find(item => item.id === argv[3]) });
    });
    assert.equal((await f.turn('First assignment.', 1, false, { agentType: type })).status, 'completed');
    const inbox = geminiInbox(f), brief = '[Fugato Gemini assignment]\n'.padEnd(65536, 'z');
    (await f.$.agent.list())[0].status = 'completed';
    await inbox.send(brief);
    assert.equal((await inbox.receive(2)).status, 'completed');
    assert.equal(inputs[1], brief);
    await inbox.send(brief + 'z');
    assert.equal((await inbox.receive(3)).blockers[0].code, 'native_message_too_large');
    assert.equal(inputs.length, 2);
  }
});

test('a Gemini ask_parent question remains answerable after oversized input and rejects a late answer', async () => {
  const f = fixture('review-ok', 'gemini-parent-question');
  const acp = installFakeAntigravity(`${f.root}/acp`, { behavior: 'hold' });
  f.env.FUGATO_ANTIGRAVITY_BIN = acp.binary;
  const first = f.turn('Ask the parent for a directory.', 1, false, { agentType: geminiType });
  const job = await until(() => f.jobs().find(job => job.turnId));
  const [config] = acp.requests().find(request => request.method === 'session/new').params.mcpServers;
  const env = { ...f.env, ...Object.fromEntries(config.env.map(item => [item.name, item.value])) };
  const bridge = spawn(config.command, config.args, { cwd: job.workspaceRoot, env, stdio: ['pipe', 'pipe', 'pipe'] });
  let output = '', answer, expiredId;
  bridge.stdout.on('data', chunk => { output += chunk; });
  try {
    bridge.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'ask_parent', arguments: { question: 'Which directory?' } } }) + '\n');
    const question = await first;
    assert.equal(question.question.kind, 'question');
    const inbox = geminiInbox(f);
    assert.equal(question.next, `SendMessage to ${question.worker}: "Answer ${question.question.id}\n<your answer>"`);
    const before = f.capture.processes.filter(p => p.request.argv[2] === 'answer').length;
    await inbox.send(answerTo(question.question.id, 'x'.repeat(8001)));
    const retry = await inbox.receive(2);
    assert.equal(retry.question.id, question.question.id);
    assert.match(retry.notice, /8000-character limit/);
    assert.equal(f.capture.processes.filter(p => p.request.argv[2] === 'answer').length, before);
    const body = '[Fugato Gemini] docs\nSecond line.'.padEnd(8000, 'x');
    await inbox.send(answerTo(question.question.id, body));
    answer = inbox.receive(3);
    await until(() => output.includes('\n'));
    assert.equal(JSON.parse(output).result.content[0].text, body);
    // End the job outside the adapter with another ordinary question still
    // displayed. Its cached report will survive the reload below.
    bridge.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call',
      params: { name: 'ask_parent', arguments: { question: 'Which directory next?' } } }) + '\n');
    const pending = await answer;
    assert.equal(pending.status, 'needs_answer');
    expiredId = pending.question.id;
    assert.notEqual(expiredId, question.question.id);
  } finally {
    bridge.stdin.end();
    const cancelled = spawnSync(process.execPath, [plugin + '/bin/fugato', 'cancel', job.id, '--json', '--cwd', job.workspaceRoot],
      { env: f.env, encoding: 'utf8' });
    assert.equal(cancelled.status, 0, cancelled.stderr);
    if (answer) assert.equal((await answer).jobId, job.id);
  }

  const inbox = geminiInbox(f);
  f.reload();
  await inbox.send(answerTo(expiredId, 'docs'));
  assert.match((await inbox.receive(4)).summary, /stale/);
  assert.equal(f.jobs().length, 1);
});

test('a running Gemini turn refuses a send and a delivery that slipped past roster discovery', async () => {
  const f = fixture('review-ok', 'gemini-busy', { hostOnly: true, memoryStore: true });
  let nonce = '', spawns = 0, release;
  const gate = new Promise(resolve => { release = resolve; });
  const activeJob = () => ({ id: 'task-gbusy', sessionId: 'native-session', dispatchSessionId: 'native-session', status: 'running',
    dispatchNonce: nonce, ownerId: 'own-gbusy', agentName: 'gemini-busy',
    request: { backend: 'antigravity', cwd: `${f.root}/repo` } });
  f.$.process.spawn = request => {
    spawns++;
    nonce = request.argv[request.argv.indexOf('--dispatch-nonce') + 1];
    return Object.assign((async function* () {
      yield { stream: 'stdout', text: '[1] Antigravity: Working...\n' };
      await gate;
      yield { stream: 'stdout', text: JSON.stringify({ status: 'completed', worker: 'gemini-busy', jobId: 'task-gbusy',
        backend: 'antigravity', provider: 'Google Antigravity', summary: 'Done.', next: null, details: null }) + '\n' };
    })(), { result: Promise.resolve({ code: 0, signal: null }) });
  };
  f.$.process.run = nodeOr(argv => {
    if (argv[2] === 'steer') return okRun({ jobId: 'task-gbusy', deliveryId: argv[argv.indexOf('--delivery-id') + 1], status: 'deferred', fallback: true, reason: 'no_active_turn' });
    if (argv[2] === 'status' && argv[3] === '--all') return okRun({ running: [activeJob()], latestFinished: null, recent: [] });
    if (argv[2] === 'status') return okRun({ job: activeJob() });
  });
  const inbox = geminiInbox(f);
  const running = f.turn('Run until the fixture exits.', 1, false, { agentType: geminiType });
  try {
    await until(() => f.readStore()['native:v2:native-session:native-agent']?.jobId === 'task-gbusy');
    assert.deepEqual(await inbox.send('During the turn', 'GEMINI-BUSY'), busyGemini);
    const list = f.$.agent.list, get = f.$.store.get;
    f.$.agent.list = async () => { throw new Error('Roster unavailable'); };
    f.$.store.get = async () => { throw new Error('Binding unavailable'); };
    assert.deepEqual(await inbox.send('Another assignment'), { isDelivered: true });
    assert.deepEqual(inbox.messages, ['Another assignment']);
    f.$.store.get = get; f.$.agent.list = list;
    f.reload(); // force the receiver to consult the job, without a local flight
    assert.equal((await inbox.receive(2)).summary, busyGemini.reason);
    assert.equal(spawns, 1);
  } finally { release(); await running; }
  assert.deepEqual(inbox.messages, []);
});

test('a Gemini answer followed by a brief before the host drains either runs the brief exactly once', async () => {
  const f = fixture('review-ok', 'gemini-inbox');
  const acp = installFakeAntigravity(`${f.root}/acp`, { behavior: 'permission' });
  f.env.FUGATO_ANTIGRAVITY_BIN = acp.binary;
  const inbox = geminiInbox(f);
  const question = await f.turn('Request permission.', 1, false, { agentType: geminiType });
  assert.equal(question.status, 'needs_answer');
  const brief = 'Inspect the second file.';
  await inbox.send(answerTo(question.question.id, 'Allow once'));
  await inbox.send(brief);
  assert.deepEqual(inbox.messages, [answerTo(question.question.id, 'Allow once'), brief]);
  const answered = await inbox.receive(2);
  assert.deepEqual(inbox.messages, [brief]);
  assert.equal(answered.jobId, question.jobId);
  assert.equal(answered.status, 'completed');
  assert.equal(acp.state().serverResponses[0].result.outcome.optionId, 'allow');
  f.reload();
  f.env.FUGATO_ANTIGRAVITY_BIN = installFakeAntigravity(`${f.root}/next-acp`).binary;
  const next = await inbox.receive(3);
  assert.equal(next.status, 'completed', JSON.stringify(next));
  assert.notEqual(next.jobId, question.jobId);
  assert.equal(f.jobs().length, 2);
  assert.equal(f.jobs().find(job => job.id === next.jobId).request.prompt, brief);
  assert.deepEqual(inbox.messages, []);
});

test('Antigravity accepts partial usage while Codex requires every counter', () => {
  const report = { jobId: 'task-usage', status: 'completed', worker: 'Gemini', backend: 'antigravity',
    provider: 'Google Antigravity', summary: 'Completed.', next: null, details: null };
  const { backend, provider, ...codex } = report;
  assert.equal(isC2Report({ ...codex, usage: { inputTokens: 5, outputTokens: 7, totalTokens: 12 } }), false);
  assert.equal(isC2Report({ ...codex, usage: { inputTokens: 5, cachedInputTokens: 0, outputTokens: 7, reasoningOutputTokens: 0, totalTokens: 12 } }), true);
  for (const usage of [{ inputTokens: 5, outputTokens: 7, totalTokens: 12 }, { cachedInputTokens: 0 }, { reasoningOutputTokens: 4 }]) {
    assert.equal(isC2Report({ ...report, usage }), true);
  }
  for (const usage of [{}, null, [], { totalTokens: 12, other: 0 }, { inputTokens: -1 }, { outputTokens: 1.5 },
    { totalTokens: Number.MAX_SAFE_INTEGER + 1 }, { cachedInputTokens: '5' }]) {
    assert.equal(isC2Report({ ...report, usage }), false);
  }
});

test('native Gemini requests fail closed for plan mode and unknown backends', async () => {
  const f = fixture('review-ok', 'gemini-restrictions', { hostOnly: true, memoryStore: true });
  const planned = await f.turn('Investigate from plan mode.', 1, false, { agentType: geminiType, permissionMode: 'plan' });
  assert.equal(planned.blockers[0].code, 'native_plan_mode_read_only');
  const invalid = await f.turn('DUET: --backend made-up\nReject an unknown backend.', 2, false, { agentType: geminiType });
  assert.equal(invalid.status, 'blocked');
  assert.match(invalid.summary, /Invalid DUET header/);
  assert.deepEqual(f.capture.processes, []);
});

test('native Gemini /tasks stop cancels ACP and confirms interruption on the job binding', async () => {
  const stopped = fixture('review-ok', 'gemini-stop');
  const held = installFakeAntigravity(`${stopped.root}/antigravity`, { behavior: 'hold' });
  stopped.env.FUGATO_ANTIGRAVITY_BIN = held.binary;
  stopped.stopOnWait();
  const report = await stopped.turn('Work until the owner stops this task.', 1, true, { agentType: geminiType });
  assert.ok(['interrupted', 'cancelled'].includes(report.status), JSON.stringify(report));
  const job = await until(() => stopped.jobs().find(job => job.result?.interruptionConfirmed));
  assert.equal(job.request.backend, 'antigravity');
  assert.equal(job.result.interruptionConfirmed, true);
  assert.equal(stopped.readStore()['native:v2:native-session:native-agent'].cancellation?.confirmation, 'confirmed');
  assert.ok(held.requests().some(request => request.method === 'session/cancel' && request.params.sessionId === job.threadId));
  assert.doesNotMatch(report.summary, /Codex turn/);
});

test('real companion: dispatch, completion and reload follow-up reuse the Codex thread/cwd without a model', async () => {
  const f = fixture('slow-recovery-task', 'f7-x');
  f.env.CODEX_FIXTURE_TURN_GATE = `${f.root}/finish-turn`;
  const pending = f.turn('Perform the first fake assignment.', 1);
  const attached = await until(() => f.jobs().find(job => job.ownerAttached && job.turnId));
  assert.equal(attached.agentName, 'f7-x');
  const ownerCalls = f.capture.processes.filter(p => p.kind === 'spawn' && ['task', 'wait'].includes(p.request.argv[2]));
  assert.equal(ownerCalls.length, 1);
  assert.equal(ownerCalls[0].request.argv[2], 'task');
  assert.equal(ownerCalls[0].request.argv[ownerCalls[0].request.argv.indexOf('--timeout-sec') + 1], '3600');
  assert.equal(ownerCalls[0].exit, undefined);
  // Advance 1 silent minute (2 default 30 s heartbeats) while the sole owner stays live.
  await f.advance(60000);
  const live = f.capture.events.find(e => e.event === 'turn.step').chunks;
  assert.equal(live.length, 3);
  assert.deepEqual(live[0], { kind: 'thinking', index: 0, text: f.capture.notices[0].message.content[0].text + '\n' });
  assert.ok(live.slice(1).every(c => c.kind === 'thinking' && /^Codex worker .+ running · /.test(c.text)));
  assert.ok(live.at(-1).text.trimEnd().endsWith(' running · 1m 0s'));
  assert.equal(attached.dispatchNonce, Object.values(f.readStore())[0].intent.nonce);
  fs.writeFileSync(f.env.CODEX_FIXTURE_TURN_GATE, 'finish');
  const first = await pending;
  assert.equal(first.status, 'completed'); assert.ok(first.summary);
  assert.equal(first.worker, attached.agentName);
  const status = spawnSync(process.execPath, [plugin + '/bin/fugato', 'status', first.worker,
    '--cwd', `${f.root}/repo`, '--session', 'native-session', '--json'], { env: f.env, encoding: 'utf8' });
  assert.equal(status.status, 0, status.stderr);
  assert.equal(JSON.parse(status.stdout).job.agentName, first.worker);
  assert.equal(f.timers.size, 0);
  const step = f.capture.events.find(e => e.event === 'turn.step');
  const thinking = step.chunks.filter(c => c.kind === 'thinking');
  assert.ok(thinking.length <= 200 && thinking.every(c => c.index === 0 && c.text.trimEnd().length <= 200));
  assert.deepEqual(step.chunks.slice(0, -2), thinking);
  assert.equal(step.chunks.at(-2).index, 1);
  const companionReport = JSON.parse(ownerCalls[0].chunks.filter(c => c.stream === 'stdout').map(c => c.text).join('').trimEnd().split('\n').at(-1));
  assert.equal(step.result.answer, JSON.stringify({ ...companionReport, next: first.next }));
  assert.ok(!step.result.answer.includes('running ·'));
  assert.ok(f.capture.notices[0].message.content[0].text.startsWith(`Codex worker ${first.worker} started · job ${first.jobId} · gpt-6-astra / xhigh /`));
  const recorded = f.jobs()[0], saved = Object.values(f.readStore())[0];
  assert.deepEqual([saved.jobId, saved.ownerId, saved.threadId, recorded.ownerDetachReason, recorded.result.interruptionReason],
    [recorded.id, recorded.ownerId, recorded.threadId, 'returned', null]);
  const initial = f.codexState();
  assert.equal(initial.threads[0].cwd, `${f.root}/repo`);
  f.reload();
  f.$.session.cwd = async () => `${f.root}/different-context`;
  const second = await f.turn('Continue the same fake assignment.', 2);
  assert.equal(second.status, 'completed');
  assert.equal(second.worker, first.worker);
  const final = f.codexState();
  assert.deepEqual([final.threads.length, final.lastTurnStart.threadId, final.threads[0].cwd, final.nextTurnId],
    [1, initial.lastTurnStart.threadId, `${f.root}/repo`, 3]);
  assert.equal(f.capture.processes.filter(p => p.kind === 'spawn' && p.request.argv[2] === 'wait').length, 0);
  assert.notEqual(second.jobId, first.jobId);
  assert.equal(first.details, `fugato result '${first.jobId}' --details`);
  assert.deepEqual(Object.keys(first).slice(0, 4), ['status', 'worker', 'jobId', 'summary']);
  for (const child of f.capture.processes.filter(p => p.kind === 'spawn' && p.request.argv[2] === 'task')) {
    assert.equal(child.request.argv[child.request.argv.indexOf('--session-cwd') + 1], `${f.root}/repo`);
    assert.equal(child.request.argv.includes('--agent-name'), child.request.argv.includes('--fresh'));
    assert.ok(!child.request.argv.includes('--quiet'));
  }
  f.save();

  // Host-side reservation failures preserve the call without retrying; concurrent probes share one lookup.
  const original = { result: { status: 'completed', content: 'Fixture report' }, context: ['Fixture context'] };
  const fallback = fixture('unused', null, { hostOnly: true, memoryStore: true });
  const nonNative = { tool: 'Agent', subagent_type: 'Explore', name: 'Fixture label', prompt: 'Fixture.' };
  assert.equal(await fallback.invoke('tool.call', nonNative, async e => { assert.deepEqual(e, nonNative); return original; }), original);
  assert.equal(fallback.capture.processes.length, 0);
  for (const failure of ['exit', 'timeout', 'malformed', 'truncated']) {
    let attempts = 0, forwarded;
    fallback.$.process.run = async argv => {
      if (argv[0] === 'node') return { exitCode: 0, stdout: process.execPath };
      attempts++;
      if (failure === 'timeout') throw Object.assign(new Error('Fixture timeout'), { code: 'ETIMEDOUT' });
      return { exitCode: failure === 'exit' ? 1 : 0, stdout: failure === 'malformed' ? '{' : '{"name":"Ada"}', isStdoutTruncated: failure === 'truncated' };
    };
    const input = { tool: 'Agent', tool_use_id: `reservation-${failure}`, subagent_type: AGENT_TYPE, name: 'Fixture label', prompt: 'Fixture.' };
    assert.equal(await fallback.invoke('tool.call', input, async e => { forwarded = e; return original; }), original);
    assert.deepEqual([forwarded, attempts], [input, 1]);
  }
  const sharedProbe = fixture('unused', 'native-worker', { hostOnly: true, memoryStore: true }), deadlines = [];
  let probes = 0, reservations = 0, forwarded = 0;
  sharedProbe.$.clock.after = (ms, fn) => { deadlines.push(fn); return { cancel() {} }; };
  sharedProbe.$.process.run = argv => {
    if (argv[2] === 'reserve-name') { reservations++; throw new Error('Unexpected reservation'); }
    probes++; return new Promise(() => {});
  };
  const probeWaiters = [0, 1].map(i => {
    const input = { tool: 'Agent', tool_use_id: `shared-probe-${i}`, subagent_type: AGENT_TYPE, name: 'f7-view', prompt: 'Fixture.' };
    return sharedProbe.invoke('tool.call', input, async e => { forwarded++; assert.deepEqual(e, input); return original; });
  });
  await until(() => probes === 1 && deadlines.length === 2);
  deadlines.forEach(expire => expire());
  assert.deepEqual(await Promise.all(probeWaiters), [original, original]);
  assert.deepEqual([forwarded, reservations], [2, 0]);
});

test('SubagentStart context is bounded, injected after header parsing once, and late context waits for a follow-up', async () => {
  const f = fixture('unused', 'native-worker', { hostOnly: true, memoryStore: true });
  let seq = 0, lastJob = null;
  f.$.process.run = async argv => argv[0] === 'node' ? { exitCode: 0, stdout: `${process.execPath}\n` }
    : { exitCode: 0, stdout: JSON.stringify(argv.includes('--all') ? { running: [], recent: [], latestFinished: lastJob } : { job: lastJob }) };
  f.$.process.spawn = req => {
    const id = `task-ss-${++seq}`, nonce = req.argv[req.argv.indexOf('--dispatch-nonce') + 1];
    lastJob = { id, sessionId: 'native-session', dispatchSessionId: 'native-session', ownerId: `o-${id}`,
      threadId: 'thr-ss', agentName: 'native-worker', status: 'completed', turnEnded: true, dispatchNonce: nonce, request: { cwd: req.cwd } };
    f.capture.processes.push({ kind: 'spawn', request: clone(req), chunks: [], exit: { code: 0, signal: null } });
    return Object.assign((async function* () { yield { stream: 'stdout', text: JSON.stringify({ status: 'completed', worker: 'native-worker', jobId: id, summary: 'Done.' }) + '\n' }; })(),
      { result: Promise.resolve({ code: 0, signal: null }) });
  };
  const start = { session_id: 'native-session', agent_id: 'native-agent', agent_type: AGENT_TYPE };
  const early = { additionalContext: ['Use the fixture conventions.', 'Use the fixture conventions.'] };
  assert.deepEqual(await f.invoke('classic.SubagentStart', start, async () => early), early);
  f.reload();
  let release, late;
  const oversized = 'Late fixture guidance. ' + 'x'.repeat(20000);
  await f.turn('DUET: --model fixture-model --effort high --fast\nFirst assignment.', 1, false, {
    afterSpawn: () => { late = f.invoke('classic.SubagentStart', start, () => new Promise(resolve => { release = resolve; })); },
    beforeComplete: async () => { release({ additionalContext: [oversized] }); await late; },
  });
  const tasks = () => f.capture.processes.filter(p => p.kind === 'spawn' && p.request.argv[2] === 'task');
  assert.equal(tasks()[0].request.input, 'Context from SubagentStart hooks:\nUse the fixture conventions.\n\nFirst assignment.');
  assert.ok(tasks()[0].request.argv.includes('fixture-model') && tasks()[0].request.argv.includes('--fast'));
  f.reload();
  await f.invoke('classic.SubagentStart', start, async () => ({ additionalContext: [...early.additionalContext, oversized] }));
  await f.turn('Second assignment.', 2);
  assert.match(tasks()[1].request.input, /^Context from SubagentStart hooks:\nLate fixture guidance\./);
  assert.ok(tasks()[1].request.input.length < 17000 && !tasks()[1].request.input.includes('Use the fixture conventions.'));
  assert.ok(tasks()[1].request.input.endsWith('\n\nSecond assignment.'));
  f.reload();
  await f.invoke('classic.SubagentStart', start, async () => ({ additionalContext: [oversized] }));
  await f.turn('Third assignment.', 3);
  assert.equal(tasks()[2].request.input, 'Third assignment.');
});

test('refused starts release lifecycle context and abandoned sidecars expire after ten minutes', async () => {
  const f = fixture('review-ok', 'refused-context', { hostOnly: true });
  f.$.agent.list = async () => [{ id: 'refused', type: AGENT_TYPE }];
  f.setStore({ 'native:v2:foreign:active': { v: 2, session: 'foreign', agentId: 'active', type: AGENT_TYPE,
    incoming: { turnId: 'held', text: 'x'.repeat(524288) } } });
  await f.invoke('agent.spawn', { subagentType: AGENT_TYPE, tool_use_id: 'refused-spawn', name: 'refused-context' },
    async () => ({ model: 'haiku', agentId: 'refused' }));
  const start = { session_id: 'native-session', agent_id: 'refused', agent_type: AGENT_TYPE };
  const sidecar = 'native:lifecycle:v1:native-session:refused';
  await f.invoke('classic.SubagentStart', start, async () => ({ additionalContext: ['x'.repeat(16384)] }));
  await f.invoke('turn.start', { agentId: 'refused', turnId: 'full', text: 'No room.' }, async e => ({ turnId: e.turnId }));
  assert.equal(f.readStore()[sidecar], undefined);
  assert.equal(JSON.parse((await f.invoke('turn.step', { agentId: 'refused', turnId: 'full', index: 0 },
    async function* () { throw new Error('Refused start reached Claude'); })).answer).blockers[0].code, 'native_capacity');
  f.setStore({}); f.reload();
  await f.invoke('agent.spawn', { subagentType: AGENT_TYPE, tool_use_id: 'resume-missing', resume: { agentId: 'refused' } },
    async () => ({ model: 'haiku', agentId: 'refused' }));
  await f.invoke('classic.SubagentStart', start, async () => ({ additionalContext: ['x'.repeat(16384)] }));
  await f.invoke('turn.start', { agentId: 'refused', turnId: 'missing', text: 'No binding.' }, async e => ({ turnId: e.turnId }));
  assert.equal(f.readStore()[sidecar], undefined);
  assert.equal(JSON.parse((await f.invoke('turn.step', { agentId: 'refused', turnId: 'missing', index: 0 },
    async function* () { throw new Error('Missing binding reached Claude'); })).answer).blockers[0].code, 'native_binding_gone');
  const now = await f.$.clock.now(), prefix = 'native:lifecycle:v1:native-session:';
  f.setStore({ [prefix + 'orphan']: { at: now - 600000, contexts: [{ text: 'Expired' }] },
    [prefix + 'pending']: { at: now - 600000, contexts: [{ text: 'Pending' }] },
    [prefix + 'bound']: { at: now - 600000, contexts: [{ text: 'Bound' }] },
    'native:v2:native-session:bound': { type: AGENT_TYPE },
    [prefix + 'recent']: { at: now - 599999, contexts: [{ text: 'Recent' }] } });
  await lifecycleStoreSize(f.$, { keys: Object.keys(f.readStore()), now,
    pending: key => key === 'native:v2:native-session:pending' });
  assert.equal(f.readStore()[prefix + 'orphan'], undefined);
  assert.ok(f.readStore()[prefix + 'pending']);
  assert.ok(f.readStore()[prefix + 'bound']);
  assert.ok(f.readStore()[prefix + 'recent']);
});

test('SubagentStop feedback gets one durable Codex attempt per job, on the same thread, up to the cap', async () => {
  const f = fixture('review-ok');
  const journal = spawnSync(process.execPath, [plugin + '/bin/fugato', 'journal', 'start', '--session', 'native-session',
    '--cwd', `${f.root}/repo`, '--json'], { env: f.env, input: JSON.stringify({ goal: 'Lifecycle fixture', criteria: [] }), encoding: 'utf8' });
  assert.equal(journal.status, 0, journal.stderr);
  const first = await f.turn('Initial assignment.', 1);
  const feedback = { block: 'Verify the fixture again.', additionalContext: ['Preserve this host field.'] };
  const alreadyActive = await f.invoke('classic.SubagentStop', { session_id: 'native-session', agent_id: 'native-agent', agent_type: AGENT_TYPE,
    stop_hook_active: true, last_assistant_message: JSON.stringify(first) }, async () => feedback);
  assert.deepEqual(alreadyActive, { additionalContext: feedback.additionalContext });
  const ev = { session_id: 'native-session', agent_id: 'native-agent', agent_type: AGENT_TYPE,
    stop_hook_active: false, last_assistant_message: JSON.stringify(first) };
  assert.deepEqual(await f.invoke('classic.SubagentStop', ev, async () => feedback), feedback);
  const continued = JSON.parse((await f.invoke('turn.step', { agentId: 'native-agent', turnId: 'turn-1', index: 1, model: 'haiku', messageCount: 2 },
    async function* () { throw new Error('Unexpected Claude request'); })).answer);
  assert.equal(continued.status, 'completed');
  const jobs = f.jobs();
  assert.equal(jobs.length, 2);
  assert.equal(new Set(jobs.map(job => job.threadId)).size, 1);
  assert.equal(f.capture.processes.filter(p => p.kind === 'spawn' && p.request.argv[2] === 'task').at(-1).request.input,
    'Feedback from SubagentStop hooks:\nVerify the fixture again.');
  const entries = fs.readFileSync(path.join(jobs[0].runStateDir, 'runs', jobs[0].runId, 'journal.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(entries.filter(e => e.type === 'job_finished').map(e => e.jobId).sort(), [first.jobId, continued.jobId].sort());

  // 3-attempt cap + simultaneous-step dedupe in hostOnly mode.
  const u = fixture('unused', 'native-worker', { hostOnly: true, memoryStore: true });
  let seq = 0, lastJob = null;
  u.$.process.run = async argv => argv[0] === 'node' ? { exitCode: 0, stdout: `${process.execPath}\n` }
    : { exitCode: 0, stdout: JSON.stringify(argv.includes('--all') ? { running: [], recent: [], latestFinished: lastJob } : { job: lastJob }) };
  u.$.process.spawn = req => {
    const id = `task-cap-${++seq}`, nonce = req.argv[req.argv.indexOf('--dispatch-nonce') + 1];
    lastJob = { id, sessionId: 'native-session', dispatchSessionId: 'native-session', ownerId: `o-${id}`,
      threadId: 'thr-cap', agentName: 'native-worker', status: 'completed', turnEnded: true, dispatchNonce: nonce, request: { cwd: req.cwd } };
    return Object.assign((async function* () { yield { stream: 'stdout', text: JSON.stringify({ status: 'completed', worker: 'native-worker', jobId: id, summary: 'Done.' }) + '\n' }; })(),
      { result: Promise.resolve({ code: 0, signal: null }) });
  };
  let report = await u.turn('Initial.', 1);
  const step = index => u.invoke('turn.step', { agentId: 'native-agent', turnId: 'turn-1', index, model: 'haiku', messageCount: index + 1 },
    async function* () { throw new Error('Unexpected Claude request'); });
  for (let index = 1; index <= 3; index++) {
    const event = { session_id: 'native-session', agent_id: 'native-agent', agent_type: AGENT_TYPE,
      stop_hook_active: index > 1, last_assistant_message: JSON.stringify(report) };
    assert.deepEqual(await u.invoke('classic.SubagentStop', event, async () => feedback), feedback);
    const simultaneous = await Promise.all([step(index), step(index)]);
    assert.deepEqual(simultaneous[0], simultaneous[1]);
    report = JSON.parse(simultaneous[0].answer);
    u.reload();
    assert.deepEqual(JSON.parse((await step(index)).answer), report);
  }
  const capped = await u.invoke('classic.SubagentStop', { session_id: 'native-session', agent_id: 'native-agent', agent_type: AGENT_TYPE,
    stop_hook_active: true, last_assistant_message: JSON.stringify(report) }, async () => feedback);
  assert.deepEqual(capped, { additionalContext: feedback.additionalContext });
  assert.ok(u.capture.notices.some(n => /SubagentStop.*cap reached/.test(n.message.content[0].text)));
  assert.equal(seq, 4);
});

test('SubagentStop cannot answer a pending question or continue an unresolved Codex turn', async () => {
  const f = fixture('unused', 'native-worker', { hostOnly: true, memoryStore: true });
  const report = { status: 'needs_answer', worker: 'native-worker', jobId: 'task-q', summary: 'Waiting.', question: { id: 'q-1', text: 'Pick?' } };
  const key = 'native:v2:native-session:native-agent';
  f.$.agent.list = async () => [{ id: 'native-agent', type: AGENT_TYPE, name: 'native-worker', status: 'running' }];
  f.setStore({ [key]: { v: 2, type: AGENT_TYPE, session: 'native-session', agentId: 'native-agent', name: 'native-worker',
    cwd: `${f.root}/repo`, turnId: 'turn-1', jobId: 'task-q', ownerId: 'o-q', threadId: 'thr-q', status: 'needs_answer',
    questionId: 'q-1', answeredTurn: 'turn-1', answer: report } });
  const feedback = { block: 'Keep working without an answer.', additionalContext: ['Preserve host context.'] };
  const event = { session_id: 'native-session', agent_id: 'native-agent', agent_type: AGENT_TYPE,
    stop_hook_active: false, last_assistant_message: JSON.stringify(report) };
  assert.deepEqual(await f.invoke('classic.SubagentStop', event, async () => feedback), { additionalContext: feedback.additionalContext });
  assert.ok(f.capture.notices.some(n => /SubagentStop.*question pending/.test(n.message.content[0].text)));
  f.reload();
  const step = await f.invoke('turn.step', { agentId: 'native-agent', turnId: 'turn-1', index: 1, model: 'haiku', messageCount: 2 },
    async function* () { throw new Error('Unexpected Claude request'); });
  assert.deepEqual(JSON.parse(step.answer), report);
  assert.equal(f.capture.processes.length, 0);
  const unresolved = { status: 'blocked', jobId: 'task-q', blockers: [{ code: 'thread_busy' }] };
  f.setStore({ [key]: { ...f.readStore()[key], status: 'unknown', answeredTurn: undefined, answer: unresolved } });
  assert.deepEqual(await f.invoke('classic.SubagentStop', { ...event, last_assistant_message: JSON.stringify(unresolved) }, async () => feedback),
    { additionalContext: feedback.additionalContext });
  assert.ok(f.capture.notices.some(n => /SubagentStop.*unresolved turn/.test(n.message.content[0].text)));
});

test('real companion: question/answer stays on the job; abort interrupts fake Codex and persists cancellation', async t => {
  const question = fixture('parent-question-sequence');
  const asked = await question.turn('Ask the fake parent a question.', 1);
  assert.equal(asked.status, 'needs_answer'); assert.ok(asked.question.id);
  const deferred = steer(question, question.jobs()[0], 'question-answer', 'Small');
  assert.deepEqual([deferred.status, deferred.reason, deferred.fallback], ['deferred', 'pending_question', true]);
  assert.equal(question.codexState().steers, undefined);
  assert.ok(question.capture.notices.some(n => n.message.content[0].text === `? Waiting for Claude: ${asked.question.text}`));
  question.reload();
  const inPlan = await question.turn('Do not resume writes from plan mode.', 2, false, { permissionMode: 'plan' });
  assert.equal(inPlan.blockers[0].code, 'native_plan_mode_read_only');
  assert.equal(question.capture.processes.filter(p => p.request.argv[2] === 'answer').length, 0);
  const jobBeforeAnswer = question.jobs()[0];
  const external = spawnSync(process.execPath, [plugin + '/bin/fugato', 'answer', asked.jobId,
    '--question', asked.question.id, '--owner', jobBeforeAnswer.ownerId, '--timeout-sec', '5',
    '--cwd', `${question.root}/repo`, '--session', 'native-session'], { env: question.env, input: 'Small', encoding: 'utf8' });
  assert.equal(external.status, 0, external.stderr);
  const current = await until(() => question.jobs().find(job => job.pendingQuestion?.id !== asked.question.id)?.pendingQuestion);
  const stale = await question.turn('Late Q1 answer', 3);
  assert.deepEqual([stale.status, stale.question.id, stale.question.text], ['needs_answer', current.id, current.text]);
  assert.equal(question.capture.processes.filter(p => p.request.argv[2] === 'answer').length, 0);
  assert.equal(question.codexState().serverRequestReplies.length, 1);
  const answered = await question.turn('Small', 4, false, {
    beforeComplete: () => assert.equal(question.jobs()[0].reportEmittedAt, undefined),
  });
  assert.deepEqual([answered.status, answered.jobId, question.codexState().nextTurnId], ['completed', asked.jobId, 2]);
  assert.ok(question.jobs()[0].reportEmittedAt);
  question.save();

  // Deterministic hostOnly check for question store.set fault injection (pre-commit retry vs post-commit return).
  for (const finalWrite of [false, true]) {
    const qf = fixture('unused', 'native-worker', { hostOnly: true, memoryStore: true });
    const qJob = { id: 'task-qf', sessionId: 'native-session', dispatchSessionId: 'native-session', ownerId: 'o-qf',
      threadId: 'thr-qf', agentName: 'native-worker', status: 'running', pendingQuestion: { id: 'q-2', kind: 'question', text: 'Q2?', options: ['Small'] },
      request: { cwd: `${qf.root}/repo` } };
    const q2Report = { status: 'needs_answer', worker: 'native-worker', jobId: qJob.id, summary: 'Waiting.', question: qJob.pendingQuestion };
    qf.setStore({ 'native:v2:native-session:native-agent': { v: 2, type: AGENT_TYPE, session: 'native-session', agentId: 'native-agent',
      name: 'native-worker', cwd: `${qf.root}/repo`, turnId: 'turn-1', jobId: qJob.id, ownerId: qJob.ownerId, threadId: qJob.threadId,
      status: 'needs_answer', questionId: 'q-1', answeredTurn: 'turn-1', answer: { status: 'needs_answer', jobId: qJob.id, question: { id: 'q-1' } } } });
    qf.$.process.run = async argv => ({ exitCode: 0, stdout: argv[0] === 'node' ? `${process.execPath}\n`
      : JSON.stringify(argv[2] === 'result' ? q2Report : { job: qJob }) });
    qf.$.process.spawn = () => Object.assign((async function* () { yield { stream: 'stdout', text: JSON.stringify(q2Report) + '\n' }; })(),
      { result: Promise.resolve({ code: 0, signal: null }) });
    const baseSet = qf.$.store.set;
    let writes = 0, injected = false;
    qf.$.store.set = async (key, value) => {
      if (key.startsWith('native:v2:') && value.intent?.turnId === 'turn-2' && value.status === 'needs_answer') {
        if (finalWrite ? value.answer?.status === 'needs_answer' : ++writes === 2) {
          injected = true; if (finalWrite) await baseSet(key, value); throw new Error('Injected question save failure');
        }
      }
      return baseSet(key, value);
    };
    const res = await qf.turn('Late Q1 answer', 2);
    const saved = Object.values(qf.readStore()).find(s => s.agentId === 'native-agent');
    assert.equal(injected, true);
    assert.deepEqual([res.status, saved.questionId], finalWrite ? ['needs_answer', 'q-2'] : ['blocked', 'q-1']);
  }

  // Late answer to an expired/resolved Codex question waits on a running job or reports an ended job with a notice.
  for (const running of [true, false]) {
    const lf = fixture('unused', 'native-worker', { hostOnly: true, memoryStore: true });
    let status = running ? 'running' : 'completed';
    const job = () => ({ id: 'task-late', sessionId: 'native-session', dispatchSessionId: 'native-session',
      ownerId: 'o-late', threadId: 'thr-late', agentName: 'native-worker', status, turnEnded: status === 'completed',
      request: { cwd: `${lf.root}/repo` } });
    lf.setStore({ 'native:v2:native-session:native-agent': { v: 2, type: AGENT_TYPE, session: 'native-session',
      agentId: 'native-agent', name: 'native-worker', cwd: `${lf.root}/repo`, turnId: 'turn-1', jobId: 'task-late',
      ownerId: 'o-late', threadId: 'thr-late', status: 'needs_answer', questionId: 'q-1', answeredTurn: 'turn-1',
      answer: { status: 'needs_answer', jobId: 'task-late', question: { id: 'q-1' } } } });
    stubRun(lf, async argv => okRun(argv[0] === 'node' ? `${process.execPath}\n` : { job: job() }));
    const spawned = [];
    stubSpawn(lf, async req => {
      spawned.push({ cmd: req.argv[2], input: req.input });
      status = 'completed';
      return { chunks: [{ stream: 'stdout', text: JSON.stringify({ status: 'completed', worker: 'native-worker', jobId: 'task-late', summary: 'Finished.' }) + '\n' }] };
    });
    const res = await lf.turn('Late Q1 answer', 2);
    assert.deepEqual([res.status, res.jobId, spawned], ['completed', 'task-late', [{ cmd: running ? 'wait' : 'result', input: '' }]]);
    assert.equal(res.notice, running
      ? 'The earlier question had already expired or been answered; this message was not delivered to Codex. Waited for the running job instead.'
      : 'The earlier question was already resolved or ended. Send a new brief to start new work.');
  }

  const cancellation = fixture('interruptible-slow-task');
  cancellation.stopOnWait();
  const stopped = await cancellation.turn('Run until stopped.', 1, true);
  const job = cancellation.jobs()[0];
  assert.ok(isC2Report(stopped));
  assert.deepEqual([job.status, job.result.interruptionReason, stopped.status, stopped.worker, stopped.jobId, job.ownerAttached],
    ['interrupted', 'owner_stopped', 'interrupted', job.agentName, job.id, false]);
  assert.equal(stopped.details, `fugato result '${job.id}' --details`);
  assert.ok(!stopped.blockers?.some(b => b.code === 'native_adapter_error') && cancellation.codexState().lastInterrupt);
  const state = Object.values(cancellation.readStore())[0];
  assert.deepEqual([state.jobId, state.cancellation.confirmation, state.cancellation.reason, state.status],
    [job.id, 'confirmed', 'owner_stopped', job.status]);
  const endingNotices = async (f, job) => {
    const keys = ['HOME', 'USERPROFILE', 'CODEX_COMPANION_HOME', 'CODEX_COMPANION_TEST_MODE',
      'CODEX_COMPANION_TEST_ROOT', 'CODEX_HOME', 'CODEX_SQLITE_HOME', 'CLAUDE_PLUGIN_DATA'];
    const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
    try {
      for (const key of keys) process.env[key] = f.env[key];
      updateJob(`${f.root}/repo`, job.id, () => ({ completedAt: new Date(Date.now() - 30000).toISOString() }));
    } finally {
      for (const key of keys) {
        if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key];
      }
    }
    const hooks = new Map();
    reportHooks((event, fn) => { hooks.set(event, fn); return { catch() {} }; });
    const submit = () => hooks.get('prompt.submit')(f.$, { text: 'Status', origin: { kind: 'composer' }, context: [] }, async e => e);
    return [(await submit()).context.length, (await submit()).context.length];
  };
  assert.ok(job.reportEmittedAt);
  assert.equal(cancellation.capture.processes.filter(p => p.kind === 'run' && p.request.argv.includes('--mark-emitted')).length, 1);
  assert.ok(Object.entries(cancellation.readStore()).some(([key, value]) => key.startsWith('native:closed:v1:') && value.turnId === 'turn-1'));
  cancellation.save();
  assert.deepEqual(await endingNotices(cancellation, job), [0, 0]);

  // Required regression: stopping a never-submitted turn leaves reportEmittedAt undefined and endingNotices [1, 0].
  const startup = fixture('review-ok', 'native-worker', { mutable: true }), binary = startup.env.CODEX_COMPANION_BIN;
  const starting = `${startup.root}/starting`, release = `${startup.root}/release`;
  const source = fs.readFileSync(binary, 'utf8');
  const gated = source.replace('case "thread/start": {', `case "thread/start": {
    fs.writeFileSync(${JSON.stringify(starting)}, 'ready');
    while (!fs.existsSync(${JSON.stringify(release)})) await new Promise(resolve => setTimeout(resolve, 25));`);
  assert.notEqual(gated, source);
  fs.writeFileSync(binary, gated);
  const pending = startup.turn('Stop before startup completes.', 1, true);
  await until(() => fs.existsSync(starting));
  assert.equal(startup.jobs().length, 1);
  assert.equal(startup.jobs()[0].dispatchNonce, 'native-session:native-agent:turn-1');
  assert.equal(Object.values(startup.readStore()).some(state => !!state.jobId), false);
  startup.abort();
  await until(() => startup.jobs().some(job => job.ownerAttached === false));
  fs.writeFileSync(release, 'continue');
  const unconfirmed = await pending;
  const startupJob = await until(() => startup.jobs().find(job => !['queued', 'running'].includes(job.status)));
  assert.deepEqual([unconfirmed.jobId, unconfirmed.status, startupJob.status, startup.codexState().nextTurnId, startupJob.reportEmittedAt],
    [null, 'blocked', 'interrupted', 1, undefined]);
  assert.equal(startup.capture.processes.filter(p => p.kind === 'run' && p.request.argv.includes('--mark-emitted')).length, 0);
  assert.deepEqual(await endingNotices(startup, startupJob), [1, 0]);

  // Deterministic hostOnly check: dead wrapper cannot confirm owner stop, so status --wait precedes fallback fugato cancel.
  const dead = fixture('unused', 'native-worker', { hostOnly: true, memoryStore: true }), deadOrder = [];
  const deadJob = { id: 'task-dead', sessionId: 'native-session', dispatchSessionId: 'native-session', ownerId: 'owner-dead',
    threadId: 'thr-dead', agentName: 'native-worker', status: 'running', dispatchNonce: 'native-session:native-agent:turn-1' };
  dead.$.agent.list = async () => [{ id: 'native-agent', type: AGENT_TYPE }];
  dead.setStore({ 'native:v2:native-session:native-agent': { v: 2, type: AGENT_TYPE, session: 'native-session', agentId: 'native-agent',
    cwd: `${dead.root}/repo`, jobId: deadJob.id, ownerId: deadJob.ownerId, threadId: deadJob.threadId, status: 'running',
    intent: { kind: 'task', turnId: 'turn-1', nonce: deadJob.dispatchNonce, ownerId: deadJob.ownerId } } });
  let failCancel = true;
  dead.$.process.run = async argv => {
    if (argv[0] === 'node') return { exitCode: 0, stdout: `${process.execPath}\n` };
    if (argv[2] === 'status' && argv.includes('--wait')) { deadOrder.push('wait'); return { exitCode: 0, stdout: JSON.stringify({ job: deadJob }) }; }
    if (argv[2] === 'cancel') {
      deadOrder.push('cancel');
      if (failCancel) { failCancel = false; throw new Error('Cancel RPC unavailable'); }
      Object.assign(deadJob, { status: 'interrupted', interruptionConfirmed: true, interruptionReason: 'cancelled_by_user' });
      return { exitCode: 0, stdout: JSON.stringify({ jobId: deadJob.id, status: 'interrupted', confirmation: 'confirmed', turnInterrupted: true }) };
    }
    return { exitCode: 0, stdout: JSON.stringify({ job: deadJob }) };
  };
  await dead.invoke('turn.complete', { agentId: 'native-agent', turnId: 'turn-1', isAborted: true }, async () => ({}));
  assert.deepEqual([dead.readStore()['native:v2:native-session:native-agent'].cancellation.status,
    dead.readStore()['native:v2:native-session:native-agent'].cancellation.error], ['unconfirmed', 'Cancel RPC unavailable']);
  deadOrder.length = 0;
  await dead.invoke('turn.complete', { agentId: 'native-agent', turnId: 'turn-1', isAborted: true }, async () => ({}));
  assert.deepEqual(deadOrder, ['wait', 'cancel']);
  assert.equal(dead.readStore()['native:v2:native-session:native-agent'].cancellation.confirmation, 'confirmed');
});

// Job reads are independent test assertions, outside the captured hook boundary.
function inspect(f, id) {
  const result = spawnSync(process.execPath, [plugin + '/bin/fugato', 'status', ...(id ? [id] : []), '--all', '--json',
    '--cwd', `${f.root}/repo`, '--session', 'native-session'], { env: f.env, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test('dispatch intent survives the response/persistence gap and nonce retries reserve only one job', async () => {
  const f = fixture('review-ok');
  const first = await f.turn('Dispatch exactly once.', 1);
  assert.equal(first.status, 'completed');
  const before = inspect(f, first.jobId).job;
  assert.equal(before.sessionId, 'native-session');
  const marker = JSON.parse(fs.readFileSync(`${f.root}/isolated/duet/sessions/native-session/${first.jobId}.json`, 'utf8'));
  assert.equal(marker.jobId, first.jobId);
  assert.equal(JSON.parse(fs.readFileSync(marker.jobFile, 'utf8')).dispatchNonce, before.dispatchNonce);
  assert.equal(before.dispatchNonce, 'native-session:native-agent:turn-1');
  assert.equal(before.request.model, 'gpt-6-astra');
  assert.equal(before.request.effort, 'xhigh');
  assert.equal(f.capture.processes.find(p => p.request.argv[2] === 'task').request.argv.includes('--effort'), false);
  assert.equal(before.request.serviceTier, null);
  const data = f.readStore(), state = Object.values(data)[0];
  for (const key of ['answer', 'answeredTurn', 'jobId', 'threadId', 'ownerId', 'worker', 'status', 'questionId', 'finishedAt']) delete state[key];
  f.setStore(data); f.reload();
  const repeated = await f.turn('Dispatch exactly once.', 1);
  assert.equal(repeated.jobId, first.jobId);
  assert.equal(repeated.status, 'completed');
  assert.equal(f.codexState().nextTurnId, 2);
  const retry = spawnSync(process.execPath, [plugin + '/bin/fugato', 'task', '--fresh', '--dispatch-nonce', before.dispatchNonce,
    '--quiet', '--timeout-sec', '1', '--cwd', `${f.root}/repo`, '--session', 'native-session'],
    { env: f.env, input: 'Dispatch exactly once.', encoding: 'utf8' });
  assert.equal(retry.status, 0, retry.stderr);
  assert.equal(JSON.parse(retry.stdout.trim()).jobId, first.jobId);
  assert.equal(f.codexState().nextTurnId, 2);
  const listed = inspect(f);
  assert.equal([...(listed.running || []), listed.latestFinished, ...(listed.recent || [])].filter(Boolean).length, 1);
  f.save();
});

const renderLeaves = node => typeof node === 'string' ? [node] : node && typeof node === 'object'
  ? [...(typeof node.props?.text === 'string' ? [node.props.text] : []), ...(node.children ?? []).flatMap(renderLeaves)] : [];
const renderNativePrompt = (f, text, columns = 80) => f.invoke('ui.render', {
  component: 'UserMessage', requestId: 'render-row', props: { text }, viewport: { columns },
}, async e => ({ type: 'Engine', props: { text: e.props.text } }));
const appendRenderPrompt = (f, text) => ({ afterSpawn: () => f.invoke('session.append', {
  agentId: 'native-agent', door: 'prompt', uuid: 'render-row', message: { type: 'user' },
}, async () => ({ message: { content: text } })) });

test('native question and blocker displays neutralize controls without changing the worker payload', () => {
  const raw = 'MARK\x1b[2K\x1b]marker\x07\x85\u202e\r\n\tTAIL';
  const report = { status: 'blocked', worker: 'native-worker', jobId: 'task-ctl', summary: raw,
    changedFiles: ['src/shared.mjs'], changedFilesShared: true, changedFilesNote: "changedFiles may include other workers' edits.",
    blockers: [{ code: raw, message: raw }], question: { text: raw }, next: null, details: null };
  const markdown = renderLeaves(reportMarkdown({ text: JSON.stringify(report) }, { viewport: { columns: 120 } })).join('');
  assert.ok(markdown.includes('  changed   src/shared.mjs'));
  assert.ok(markdown.includes('  blocker   MARK TAIL: MARK TAIL'), JSON.stringify(markdown));
  assert.ok(!markdown.includes(report.changedFilesNote));
  assert.equal(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/.test(markdown), false);
  const qLines = renderLeaves(logRows({ viewport: { columns: 120 } }, { kind: 'question', title: raw.replace(/\r?\n/g, ' ') })).join('');
  assert.ok(/MARK\s+TAIL/.test(qLines) && !/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/.test(qLines));
  assert.equal(report.blockers[0].code, raw);
  const outlined = reportMarkdown({ text: JSON.stringify({ ...report, summary: 'First paragraph.\n\nSecond paragraph.\n- Kept list marker.\n' + Array(80).fill('More summary.').join('\n') }) }, { viewport: { columns: 60 } });
  const summaryRows = outlined.children.map(row => renderLeaves(row).join('')).filter(row => row.startsWith('▏'));
  assert.deepEqual([summaryRows.slice(0, 4), summaryRows.length > 12, outlined.children.length <= 60, summaryRows.at(-1).endsWith('…')],
    [['▏First paragraph.', '▏', '▏Second paragraph.', '▏- Kept list marker.'], true, true, true]);
});

test('native ToolUse renders live activity, questions, and fugato-live pane hints', async () => {
  const f = fixture('unused', 'native-worker', { hostOnly: true, memoryStore: true });
  f.$.command = { list: async () => [{ name: 'fugato-live' }] };
  const engine = { type: 'Engine' };
  const renderTool = (props = { tool: 'Agent', tool_use_id: 'spawn-1', input: { subagent_type: AGENT_TYPE } }) =>
    f.invoke('ui.render', { component: 'ToolUse', viewport: { columns: 120 }, props }, async () => engine);
  assert.equal(await renderTool({ tool: 'Bash', tool_use_id: 'spawn-1', input: {} }), engine);
  assert.equal(await renderTool({ tool: 'Agent', tool_use_id: 'unknown', input: { subagent_type: AGENT_TYPE } }), engine);
  let nonce = '', release, ready, preStep;
  const gate = new Promise(r => { release = r; }), atActivity = new Promise(r => { ready = r; });
  const job = () => ({ id: 'task-ui', sessionId: 'native-session', dispatchSessionId: 'native-session', status: 'running',
    dispatchNonce: nonce, ownerId: 'o-ui', threadId: 'thr-ui', agentName: 'native-worker',
    pendingQuestion: { id: 'q-ui', kind: 'question', text: 'Need decision?' },
    request: { cwd: `${f.root}/repo`, model: 'gpt-6-astra', effort: 'xhigh', sandbox: 'danger-full-access' } });
  stubRun(f, async argv => okRun(argv[0] === 'node' ? `${process.execPath}\n`
    : argv.includes('--all') ? { running: [job()], latestFinished: null, recent: [] } : { job: job() }));
  f.$.process.spawn = req => {
    nonce = req.argv[req.argv.indexOf('--dispatch-nonce') + 1];
    return Object.assign((async function* () {
      yield { stream: 'stdout', text: `[1] Bash(rg foo) · Done\n[2] Bash(ls src) · Done\n[3] Update(${f.root}/repo/src/app.mjs) · +3 −2\n` };
      ready();
      await gate;
      yield { stream: 'stdout', text: JSON.stringify({ status: 'completed', worker: 'native-worker', jobId: 'task-ui',
        summary: 'Done.', usage: { inputTokens: 150, cachedInputTokens: 40, outputTokens: 30, reasoningOutputTokens: 10, totalTokens: 180 },
        next: null, details: null }) + '\n' };
    })(), { result: Promise.resolve({ code: 0, signal: null }) });
  };
  const prompt = 'Show ToolUse progress.';
  const pending = f.turn(prompt, 1, false, {
    afterSpawn: async () => {
      await appendRenderPrompt(f, prompt).afterSpawn();
      preStep = await renderTool();
    },
  });
  let report;
  try {
    await atActivity;
    assert.equal(preStep, engine);
    const liveTool = renderLeaves(await renderTool()).join('');
    assert.ok(liveTool.includes('edit src/app.mjs') && liveTool.includes('? asks Claude · Need decision?') && liveTool.includes('running'), liveTool);
    const liveFeed = renderLeaves(await renderNativePrompt(f, prompt, 120)).join('');
    assert.ok(liveFeed.includes('explored 2 commands · rg, ls') && liveFeed.includes('edit src/app.mjs'), liveFeed);
  } finally { release(); report = await pending; }
  assert.ok(renderLeaves(await renderTool()).join('').includes('edit src/app.mjs'));
  assert.ok(f.capture.notices.some(n => n.message.content[0].text.includes('Open Codex activity: /fugato-live native-worker')));
  assert.match(await renderCard(f, report), /done · .* · 180 tokens · \/fugato-live native-worker/);
});

test('native run logs settle unmatched starts after confirmed cancellation', async () => {
  const f = fixture('unused', 'native-worker', { hostOnly: true, memoryStore: true }), text = 'Run until stopped.';
  let releaseStream, startedBoth;
  const hold = new Promise(r => { releaseStream = r; }), ready = new Promise(r => { startedBoth = r; });
  const job = { id: 'task-log', sessionId: 'native-session', dispatchSessionId: 'native-session', ownerId: 'o-log',
    threadId: 'thr-log', agentName: 'native-worker', status: 'running', dispatchNonce: 'native-session:native-agent:turn-1',
    request: { cwd: `${f.root}/repo`, model: 'gpt-6-astra', effort: 'xhigh', sandbox: 'danger-full-access' } };
  f.$.process.run = async argv => {
    if (argv[0] === 'node') return { exitCode: 0, stdout: `${process.execPath}\n` };
    if (argv[2] === 'status' && argv.includes('--all')) return { exitCode: 0, stdout: JSON.stringify({ running: [job], recent: [], latestFinished: null }) };
    return { exitCode: 0, stdout: JSON.stringify({ job }) };
  };
  f.$.process.spawn = () => Object.assign((async function* () {
    yield { stream: 'stdout', text: '[1] Bash(npm test) · running\n[2] Bash(npm test) · Done\n[3] Bash(npm test) · running\n' };
    startedBoth();
    await hold;
    throw Object.assign(new Error('$.process.spawn aborted'), { name: 'AbortError' });
  })(), { result: Promise.resolve({ code: 130, signal: null }) });
  const pending = f.turn(text, 1, true, { ...appendRenderPrompt(f, text), beforeComplete: () => {
    Object.assign(job, { status: 'cancelled', interruptionConfirmed: true, interruptionReason: 'cancelled_by_user' });
  } });
  await ready;
  await until(async () => renderLeaves(await renderNativePrompt(f, text)).some(v => v.includes('running 0s')));
  f.abort(); releaseStream();
  const report = await pending;
  assert.ok(['interrupted', 'cancelled'].includes(report.status));
  const leaves = renderLeaves(await renderNativePrompt(f, text));
  assert.ok(leaves.includes(' · cancelled'), JSON.stringify(leaves));
  assert.equal(leaves.filter(v => v === 'interrupted' || v === 'cancelled').length, 1);
  assert.ok(!leaves.some(v => v.startsWith('running ')));
  assert.ok(leaves.some(v => /^✓/.test(v)));
});

test('native headers project flags, preserve ordinary briefs and reject malformed input before dispatch', async () => {
  const brief = '  Inspect only.\nDUET: this later line remains brief text.\n';
  const parsed = parsePrompt(` \tDUET:\t--sandbox danger-full-access --effort xhigh --model gpt-6-sol --fast --max-minutes 5 --max-tokens=1000 --cwd "/tmp/work dir"\r\n${brief}`);
  assert.deepEqual(parsed, { brief, cwd: '/tmp/work dir',
    flags: ['--sandbox', 'danger-full-access', '--effort', 'xhigh', '--model', 'gpt-6-sol', '--fast', '--max-minutes', '5', '--max-tokens', '1000'] });
  const ordinary = "Fugato's native adapter needs review.\nDUET:--sandbox read-only\n";
  assert.deepEqual(parsePrompt(ordinary), { brief: ordinary, flags: [] });
  assert.equal(promptHeader(ordinary), null);
  for (const bad of ['DUET:--sandbox read-only', 'duet: --fast', 'DUET :', 'DUET: "unterminated', 'DUET: --source /tmp/session.jsonl', 'DUET: --fast --normal', 'DUET: --roundtable rt-1']) {
    assert.throws(() => parsePrompt(`${bad}\nNever dispatch.`), /Invalid DUET header/, bad);
  }
  // Coordinator framing stays literal on turn 1, unwraps only on follow-ups (never on partial framing).
  const frame = body => `The coordinator sent a message while you were working:\n${body}\n\nAddress this before completing your current task.`;
  const f = fixture('unused', 'native-worker', { hostOnly: true, memoryStore: true }), seen = [];
  let seq = 0, lastJob = null;
  f.$.process.run = async argv => argv[0] === 'node' ? { exitCode: 0, stdout: `${process.execPath}\n` }
    : { exitCode: 0, stdout: JSON.stringify(argv.includes('--all') ? { running: [], recent: [], latestFinished: lastJob } : { job: lastJob }) };
  f.$.process.spawn = req => {
    seen.push({ argv: req.argv, input: req.input });
    const id = `task-h-${++seq}`, nonce = req.argv[req.argv.indexOf('--dispatch-nonce') + 1];
    lastJob = { id, sessionId: 'native-session', dispatchSessionId: 'native-session', ownerId: `o-${id}`,
      threadId: 'thr-h', agentName: 'native-worker', status: 'completed', turnEnded: true, dispatchNonce: nonce, request: { cwd: req.cwd } };
    return Object.assign((async function* () { yield { stream: 'stdout', text: JSON.stringify({ status: 'completed', worker: 'native-worker', jobId: id, summary: 'Done.' }) + '\n' }; })(),
      { result: Promise.resolve({ code: 0, signal: null }) });
  };
  const initial = frame(`DUET: --sandbox read-only --effort low\n${brief}`);
  await f.turn(initial, 1);
  assert.equal(seen[0].input, initial);
  assert.equal(seen[0].argv.includes('--sandbox'), false);
  await f.turn(frame(`DUET: --sandbox read-only --effort low\n${brief}`), 2);
  assert.equal(seen[1].input, brief);
  assert.equal(seen[1].argv[seen[1].argv.indexOf('--sandbox') + 1], 'read-only');
  const partialPrefix = frame(brief).slice(0, -1), partialSuffix = frame(brief).slice(1);
  await f.turn(partialPrefix, 3); await f.turn(partialSuffix, 4);
  assert.deepEqual([seen[2].input, seen[3].input], [partialPrefix, partialSuffix]);
});

test('DUET first-line flags and fork carry captured instructions to the imported thread; invalid flags dispatch nothing', async t => {
  const f = fixture('review-ok');
  const missingFork = await f.turn('DUET: --fork\nBlocked without transcript.', 1, false, { agentId: 'no-transcript' });
  assert.equal(missingFork.status, 'blocked');
  assert.equal(f.jobs().length, 0);

  const cwd = `${f.root}/work tree`;
  fs.mkdirSync(cwd); initGitRepo(cwd);
  const source = `${f.root}/home/.claude/projects/-repo/native-session.jsonl`;
  fs.mkdirSync(path.dirname(source), { recursive: true });
  fs.writeFileSync(source, JSON.stringify({ type: 'user', message: { content: 'Synthetic prior request.' } }) + '\n');
  const envFile = `${f.root}/claude-env`;
  const started = spawnSync(process.execPath, [plugin + '/scripts/session-lifecycle-hook.mjs', 'SessionStart'], {
    cwd: `${f.root}/repo`, env: { ...f.env, CLAUDE_ENV_FILE: envFile }, encoding: 'utf8',
    input: JSON.stringify({ session_id: 'native-session', transcript_path: source, cwd: `${f.root}/repo`, source: 'startup' }),
  });
  assert.equal(started.status, 0, started.stderr);
  assert.ok(fs.readFileSync(envFile, 'utf8').includes('CODEX_COMPANION_TRANSCRIPT_PATH'));
  assert.equal(f.env.CODEX_COMPANION_TRANSCRIPT_PATH, undefined);
  const files = [{ path: '/captured/CLAUDE.md', kind: 'project', content: 'FORK_RULE_SENTINEL' }];
  const snapshot = writeClaudeSnapshot({ sessionId: 'native-session', cwd: `${f.root}/repo`, ...instructionInventory(files) }, f.env);
  const brief = '  Preserve leading space.\nDUET: this second line is brief text.\n';
  const result = await f.turn(`DUET: --fork --model gpt-6-sol --effort high --sandbox read-only --fast --cwd "${cwd}"\n${brief}`, 1);
  assert.equal(result.status, 'completed', result.summary);
  assert.equal(f.codexState().threads[0].cwd, cwd);
  const dispatch = f.capture.processes.filter(p => p.kind === 'spawn' && p.request.argv[2] === 'task').at(-1).request;
  assert.equal(dispatch.input, brief);
  assert.equal(dispatch.argv[dispatch.argv.indexOf('--session-cwd') + 1], `${f.root}/repo`);
  assert.equal(dispatch.argv[dispatch.argv.indexOf('--cwd') + 1], cwd);
  const job = JSON.parse(spawnSync(process.execPath, [plugin + '/bin/fugato', 'status', result.jobId, '--json', '--cwd', cwd,
    '--session', 'native-session'], { env: f.env, encoding: 'utf8' }).stdout).job;
  assert.deepEqual([job.request.model, job.request.effort, job.request.sandbox, job.request.serviceTier, job.request.prompt],
    ['gpt-6-sol', 'high', 'read-only', 'priority', brief]);
  const runtime = f.codexState(), imported = runtime.lastExternalAgentImport;
  assert.deepEqual(runtime.threads[0].visibleMessages.map(message => message.text), ['Synthetic prior request.']);
  const instructions = EXECUTOR_FRAMING + '\n\n### /captured/CLAUDE.md\nFORK_RULE_SENTINEL';
  assert.equal(job.request.forked, true);
  assert.equal(job.request.forkImportId, imported.importId);
  assert.equal(runtime.lastTurnStart.threadId, imported.threadId);
  assert.equal(job.request.claudeMd.snapshotHash, snapshot.hash);
  assert.equal(job.request.developerInstructions, instructions);
  assert.equal(runtime.lastThreadResume.developerInstructions, instructions);
  assert.ok(!runtime.lastTurnStart.prompt.includes('FORK_RULE_SENTINEL'));
  assert.ok(isC2Report(result));
  assert.equal(/^background:\s*true$/m.test(fs.readFileSync(plugin + '/agents/codex-native.md', 'utf8')), false);

  const bin = f.env.CODEX_COMPANION_BIN, beforeJobs = f.jobs().length;
  f.env.CODEX_COMPANION_BIN = `${f.root}/bin/unavailable-codex`;
  const unavailable = await f.turn('Dispatch with unavailable Codex.', 2);
  assert.deepEqual([unavailable.status, f.jobs().length], ['blocked', beforeJobs]);
  const failedLaunch = f.capture.processes.filter(p => p.kind === 'spawn' && p.request.argv[2] === 'task').at(-1);
  assert.ok(failedLaunch.exit.code !== 0);
  assert.equal(JSON.parse(failedLaunch.chunks.filter(c => c.stream === 'stdout').map(c => c.text).join('').trim().split('\n').at(-1)).status, 'error');
  f.env.CODEX_COMPANION_BIN = bin;
  f.reload();
  assert.equal((await f.turn('Retry after restoring Codex.', 3)).status, 'completed');
  assert.equal(f.jobs().length, beforeJobs + 1);

  // Host-only adapter invariants: guard fence, permission-mode change on live question,
  // overlapping-turn fence, handle-cache failure, full-index --dispatch-nonce, and reconciliation errors.
  const hostStub = (onTask) => {
    const h = fixture('unused', 'native-worker', { hostOnly: true, memoryStore: true });
    let seq = 0, lastJob = null;
    const ok = p => ({ exitCode: 0, stdout: typeof p === 'string' ? p : JSON.stringify(p) + '\n', stderr: '', isStdoutTruncated: false, isStderrTruncated: false });
    h.$.process.run = async argv => {
      if (argv[0] === 'node') return ok(`${process.execPath}\n`);
      if (argv[2] === 'status') return ok(argv.includes('--all') ? { running: [], latestFinished: lastJob, recent: [] } : { job: lastJob });
      if (argv[2] === 'cancel') return ok({ jobId: argv[3], status: 'interrupted', confirmation: 'confirmed', turnInterrupted: true });
      return ok({ ok: true });
    };
    h.$.process.spawn = request => {
      const record = { kind: 'spawn', request: clone(request), chunks: [] };
      h.capture.processes.push(record);
      let resolveExit;
      const result = new Promise(r => { resolveExit = r; });
      const stream = (async function* () {
        if (onTask) {
          const out = await onTask(request, record);
          if (out) { for (const c of out.chunks) { record.chunks.push(c); yield c; } record.exit = out.exit ?? { code: 0, signal: null }; resolveExit(record.exit); return record.exit; }
        }
        const id = `task-u-${++seq}`, nonce = request.argv.includes('--dispatch-nonce') ? request.argv[request.argv.indexOf('--dispatch-nonce') + 1] : undefined;
        lastJob = { id, sessionId: 'native-session', dispatchSessionId: 'native-session', ownerId: `owner-${id}`,
          threadId: lastJob?.threadId ?? 'thr-u', agentName: 'native-worker', status: 'completed', turnEnded: true,
          dispatchNonce: nonce, request: { cwd: request.cwd, model: 'gpt-6-astra', effort: 'xhigh', sandbox: 'danger-full-access' } };
        const chunk = { stream: 'stdout', text: JSON.stringify({ status: 'completed', worker: 'native-worker', jobId: id, summary: 'Done.' }) + '\n' };
        record.chunks.push(chunk); yield chunk;
        record.exit = { code: 0, signal: null }; resolveExit(record.exit); return record.exit;
      })();
      return Object.assign(stream, { result });
    };
    return h;
  };

  const guardOnly = fixture('unused', 'guard-only', { hostOnly: true, memoryStore: true });
  await guardOnly.invoke('agent.spawn', { subagentType: AGENT_TYPE, tool_use_id: 'guard-only',
    name: 'guard-only', permissionMode: 'plan', prompt: 'Never reach a model.' }, async () => ({ agentId: 'native-agent' }));
  assert.equal(typeof guardOnly.readStore()['native:binding-failed:v1:native-session:native-agent']?.at, 'number');
  guardOnly.reload();
  guardOnly.$.agent.list = async () => { throw new Error('Discovery unavailable'); };
  const guarded = await guardOnly.invoke('turn.step', { agentId: 'native-agent', turnId: 'guard-only', index: 0 }, async function* () { assert.fail('Guarded turn reached model'); });
  assert.deepEqual([JSON.parse(guarded.answer).blockers[0].code, guardOnly.capture.processes.length], ['native_binding_unavailable', 0]);

  const liveMapped = hostStub();
  const liveJob = { id: 'task-mapped', sessionId: 'native-session', dispatchSessionId: 'native-session', ownerId: 'owner-mapped',
    threadId: 'thr-mapped', agentName: 'native-worker', status: 'running', pendingQuestion: { id: 'q-1', kind: 'question', text: 'Pick?' },
    request: { cwd: `${liveMapped.root}/repo`, permissionPolicy: { mode: 'default' } } };
  liveMapped.setStore({ 'native:v2:native-session:native-agent': { v: 2, type: AGENT_TYPE, session: 'native-session', agentId: 'native-agent',
    name: 'native-worker', cwd: `${liveMapped.root}/repo`, permissionMode: 'default', claudePermissionMode: 'default',
    jobId: liveJob.id, ownerId: liveJob.ownerId, threadId: liveJob.threadId, status: 'needs_answer', questionId: 'q-1',
    answer: { status: 'needs_answer', jobId: liveJob.id, question: { id: 'q-1' } }, answeredTurn: 'turn-1' } });
  liveMapped.$.process.run = async argv => ({ exitCode: 0, stdout: argv[0] === 'node' ? `${process.execPath}\n` : JSON.stringify({ job: liveJob }), stderr: '' });
  const tightened = await liveMapped.turn('Do not answer under a wider policy.', 2, false, { permissionMode: 'auto' });
  assert.deepEqual([tightened.blockers[0].code,
    liveMapped.capture.processes.filter(p => p.kind === 'spawn' && p.request.argv[2] === 'cancel').length,
    liveMapped.capture.processes.filter(p => p.request.argv[2] === 'answer').length], ['native_permission_mode_changed', 1, 0]);

  let releaseOverlap, enteredOverlap;
  const gateOverlap = new Promise(r => { releaseOverlap = r; }), atOverlap = new Promise(r => { enteredOverlap = r; });
  const overlap = hostStub(async () => { enteredOverlap(); await gateOverlap; return null; });
  const firstTurn = overlap.turn('First overlapping assignment.', 1);
  await atOverlap;
  try { assert.equal((await overlap.turn('Second overlapping assignment.', 2)).status, 'blocked'); }
  finally { releaseOverlap(); }
  assert.equal((await firstTurn).status, 'completed');
  assert.equal(overlap.capture.processes.filter(p => p.kind === 'spawn' && p.request.argv[2] === 'task').length, 1);

  const handleCache = hostStub(), handleSet = handleCache.$.store.set;
  let handleFailed = false;
  handleCache.$.store.set = async (key, value) => {
    if (key.startsWith('native:v2:') && value.status === 'completed' && !value.answer) { handleFailed = true; throw new Error('Handle cache unavailable'); }
    return handleSet(key, value);
  };
  const hr = await handleCache.turn('Complete despite failed handle cache.', 1);
  assert.deepEqual([handleFailed, hr.status], [true, 'completed']);

  const history = hostStub();
  const historical = await history.turn('Create retained job.', 1);
  const oldData = history.readStore(), oldState = Object.values(oldData).find(s => s.agentId === 'native-agent');
  const histJob = { id: historical.jobId, sessionId: 'native-session', dispatchSessionId: 'native-session',
    ownerId: oldState.ownerId, threadId: 'thr-u', agentName: 'native-worker', status: 'completed', turnEnded: true,
    dispatchNonce: oldState.intent.nonce, request: { cwd: `${history.root}/repo` } };
  for (const k of ['answer', 'answeredTurn', 'jobId', 'threadId', 'ownerId', 'worker', 'status', 'questionId', 'finishedAt']) delete oldState[k];
  history.setStore(oldData); history.reload();
  let fullLookup = false;
  const histRun = history.$.process.run;
  history.$.process.run = async (argv, init) => {
    if (argv[2] === 'status' && argv.includes('--all')) {
      const nonce = argv.includes('--dispatch-nonce') ? argv[argv.indexOf('--dispatch-nonce') + 1] : null;
      if (nonce && nonce !== histJob.dispatchNonce) return histRun(argv, init);
      fullLookup = Boolean(nonce);
      return { exitCode: 0, stdout: JSON.stringify({ running: [], latestFinished: null,
        recent: nonce === histJob.dispatchNonce ? [histJob] : [] }), isStdoutTruncated: false };
    }
    if (argv[2] === 'status' && argv[3] === histJob.id) return { exitCode: 0, stdout: JSON.stringify({ job: histJob }), isStdoutTruncated: false };
    return histRun(argv, init);
  };
  const recov = await history.turn('Continue beyond visible history.', 2);
  assert.deepEqual([fullLookup, recov.status], [true, 'completed']);

  for (const mode of [1, null, 0, 'throw', 'ambiguous']) {
    let firstReject = true;
    const rec = hostStub(async () => firstReject ? (firstReject = false, {
      chunks: [{ stream: 'stdout', text: JSON.stringify({ status: 'error', jobId: null, summary: 'Invalid option' }) + '\n' }], exit: { code: 1, signal: null },
    }) : null);
    const recRun = rec.$.process.run;
    rec.$.process.run = async (argv, init) => {
      if (argv[2] !== 'status') return recRun(argv, init);
      if (mode === 0 && !argv.includes('native-session:native-agent:turn-1')) return recRun(argv, init);
      if (mode === 'throw') throw new Error('Reconciliation unavailable');
      if (mode === 'ambiguous') {
        const s = Object.values(rec.readStore()).find(x => x.agentId === 'native-agent');
        const j = { id: 'amb-1', sessionId: s.session, dispatchNonce: s.intent.nonce };
        return { exitCode: 0, stdout: JSON.stringify({ running: [j, { ...j, id: 'amb-2' }], latestFinished: null, recent: [] }), isStdoutTruncated: false };
      }
      return { exitCode: mode, stdout: JSON.stringify({ running: [], recent: [], latestFinished: null }), isStdoutTruncated: false };
    };
    assert.equal((await rec.turn('Rejected first attempt.', 1)).status, 'blocked');
    const retry = await rec.turn('Retry after lookup.', 2);
    assert.equal(retry.status, mode === 0 ? 'completed' : 'blocked', String(mode));
    assert.equal(rec.capture.processes.filter(p => p.kind === 'spawn' && p.request.argv[2] === 'task').length, mode === 0 ? 2 : 1);
  }

  for (const sandbox of ['workspace-write', 'danger-full-access']) {
    const planRefused = hostStub();
    const res = await planRefused.turn(`DUET: --sandbox ${sandbox}\nPlan cannot write.`, 1, false, { permissionMode: 'plan' });
    assert.deepEqual([res.blockers[0].code, res.summary, planRefused.capture.processes.length],
      ['native_plan_mode_read_only', 'Plan mode permits only the read-only Codex sandbox.', 0]);
  }
  for (const fault of ['node', 'intent']) {
    const pre = hostStub(), run = pre.$.process.run, set = pre.$.store.set;
    let injected = false;
    if (fault === 'node') pre.$.process.run = async (argv, init) => !injected && argv[1] === '-p' ? (injected = true, Promise.reject(new Error('No node'))) : run(argv, init);
    if (fault === 'intent') pre.$.store.set = async (k, v) => !injected && v.intent ? (injected = true, Promise.reject(new Error('Intent save failed'))) : set(k, v);
    const failed = await pre.turn('Fail pre-launch.', 1);
    assert.deepEqual([injected, failed.status], [true, 'blocked']);
    if (fault === 'node') assert.match(failed.summary, /Node\.js is required/);
    assert.equal((await pre.turn('Retry after pre-launch failure.', 2)).status, 'completed');
  }
  const outage = fixture('unused', 'native-worker', { hostOnly: true, memoryStore: true });
  await outage.invoke('agent.spawn', { subagentType: 'Explore', tool_use_id: 'explore-outage' }, async () => ({ model: 'haiku', agentId: 'explore-agent' }));
  outage.$.agent.list = async () => { throw new Error('Discovery unavailable'); };
  outage.$.store.get = async () => { throw new Error('Store unavailable'); };
  const blockedStep = await outage.invoke('turn.step', { agentId: 'native-agent', turnId: 'outage', index: 0 }, async function* () {
    assert.fail('Unavailable native guard reached model');
  });
  assert.deepEqual([JSON.parse(blockedStep.answer).status, outage.capture.processes.length], ['blocked', 0]);
  const passthroughStep = await outage.invoke('turn.step', { agentId: 'explore-agent', turnId: 'outage', index: 0 }, async function* () {
    yield { kind: 'text', index: 0, text: 'explore-ok' };
    yield { kind: 'stop', stopReason: 'end_turn', usage: null };
    return { answer: 'explore-ok', usage: null };
  });
  assert.equal(passthroughStep.answer, 'explore-ok');
});

// Deterministic host interleavings: no wall-clock timing or model/runtime turns.
async function nativeStability() {
  const key = 'native:v2:native-session:native-agent';
  const guard = id => `native:binding-failed:v1:native-session:${id}`;
  const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
  const start = (f, id, text = 'Retain the binding.', turnId = `turn-${id}`) => f.invoke('turn.start', { agentId: id, turnId, text }, async e => ({ turnId: e.turnId }));
  const step = (f, id, turnId) => f.invoke('turn.step', { agentId: id, turnId, index: 0 }, async function* () { assert.fail('Stability probe reached model'); }).then(v => JSON.parse(v.answer));
  const spawnAgent = (f, id, resume = false) => f.invoke('agent.spawn', { subagentType: AGENT_TYPE, tool_use_id: `spawn-${id}`, permissionMode: 'default', name: id, ...(resume ? { resume: { agentId: id } } : {}) }, async () => ({ agentId: id }));
  const host = () => {
    const f = fixture('unused', 'native-worker', { memoryStore: true, hostOnly: true }), owner = deferred();
    let job, launches = 0, consumed = 0, closed = 0;
    f.$.agent.list = async () => [{ id: 'native-agent', type: AGENT_TYPE }];
    f.$.ui = { invalidate() {}, log() {} };
    f.setStore({ [key]: { v: 2, type: AGENT_TYPE, session: 'native-session', agentId: 'native-agent',
      cwd: `${f.root}/repo`, incoming: { turnId: 'turn-1', text: 'First brief.' }, notices: { turnId: 'turn-1', count: 0, started: true } } });
    f.$.process.run = async argv => argv[0] === 'node' ? { exitCode: 0, stdout: process.execPath }
      : { exitCode: 0, stdout: JSON.stringify(argv[2] === 'result' ? { status: job.status, jobId: job.id } : argv[3] === '--all' ? { running: [], recent: [], latestFinished: job } : { job }) };
    f.$.process.spawn = request => {
      const stream = (async function* () {
        if (request.argv[2] === 'task') {
          launches++;
          job = { id: `task-${launches}`, sessionId: 'native-session', status: 'running', ownerId: 'owner',
            threadId: 'thread', dispatchNonce: request.argv[request.argv.indexOf('--dispatch-nonce') + 1] };
          let ended = false;
          try {
            if (launches === 1) await owner.promise;
            job.status = 'completed';
            yield { stream: 'stdout', text: JSON.stringify({ status: 'completed', jobId: job.id }) + '\n' };
            consumed++; ended = true;
          } finally { if (!ended) closed++; }
        } else yield { stream: 'stdout', text: JSON.stringify(request.argv[3] === '--all' ? { running: [], recent: [], latestFinished: job } : { job }) + '\n' };
      })();
      return Object.assign(stream, { result: Promise.resolve({ code: 0 }) });
    };
    return { f, owner, evidence: () => ({ launches, consumed, closed }) };
  };
  const races = [];
  for (const mode of ['append-reload', 'cancel-reload', 'cancel-admitted']) {
    const { f, owner, evidence } = host(), held = deferred(), entered = deferred();
    let pending;
    if (!mode.startsWith('cancel')) {
      f.$.session.append = async () => { entered.resolve(); await held.promise; return {}; };
      pending = step(f, 'native-agent', 'turn-1');
      await until(() => evidence().launches === 1);
      f.$.clock.now = async () => 1800000030000;
      await [...f.timers].find(timer => timer.ms === 30000).fn();
      await entered.promise;
    } else pending = step(f, 'native-agent', 'turn-1');
    owner.resolve();
    const first = await pending;
    let cancellation;
    if (mode === 'cancel-admitted') await start(f, 'native-agent', 'Follow-up survives.', 'turn-2');
    if (mode.startsWith('cancel')) {
      const run = f.$.process.run;
      f.$.process.run = async argv => { const res = await run(argv); if (argv.includes('--wait')) { entered.resolve(); await held.promise; } return res; };
      cancellation = f.invoke('turn.complete', { agentId: 'native-agent', turnId: 'turn-1', isAborted: true }, async () => ({}));
      await entered.promise;
    }
    if (mode.endsWith('-reload')) f.reload(true, (await import(`../hooks/native-agent.mjs?stability=${mode}`)).register);
    if (mode !== 'cancel-admitted') await start(f, 'native-agent', 'Follow-up survives.', 'turn-2');
    const admitted = f.readStore()[key]?.incoming?.text === 'Follow-up survives.';
    const launched = mode === 'cancel-admitted' ? await step(f, 'native-agent', 'turn-2') : null;
    held.resolve(); if (cancellation) await cancellation; await delay(0);
    const incoming = mode === 'cancel-admitted' ? admitted : f.readStore()[key]?.incoming?.text === 'Follow-up survives.';
    const second = launched || await step(f, 'native-agent', 'turn-2');
    races.push({ mode, first: first.status, second: second.status, incoming, launches: evidence().launches, currentJob: f.readStore()[key].jobId === second.jobId });
  }
  const parallel = fixture('unused', 'native-worker', { memoryStore: true, hostOnly: true });
  parallel.setStore(Object.fromEntries(Array.from({ length: 127 }, (_, i) => [`native:v2:active:${i}`, { v: 2, type: AGENT_TYPE, status: 'running' }])));
  await Promise.all(['a', 'b'].map(id => spawnAgent(parallel, id)));
  await Promise.all(['a', 'b'].map(id => start(parallel, id)));
  const count = Object.keys(parallel.readStore()).filter(k => k.startsWith('native:v2:')).length;
  const refusedId = ['a', 'b'].find(id => !parallel.readStore()[`native:v2:native-session:${id}`]);
  const refusal = refusedId ? (await step(parallel, refusedId, `turn-${refusedId}`)).blockers[0].code : null;
  {
    const { f, owner } = host(); owner.resolve();
    await step(f, 'native-agent', 'turn-1');
    f.setStore({ ...f.readStore(), ...Object.fromEntries(Array.from({ length: 127 }, (_, i) => [`native:v2:active:${i}`, { v: 2, type: AGENT_TYPE, status: 'running' }])) });
    await start(f, 'native-agent', 'Continue completed.', 'turn-2');
    await spawnAgent(f, 'contender'); await start(f, 'contender');
    assert.deepEqual([f.readStore()[key]?.incoming?.turnId, (await step(f, 'contender', 'turn-contender')).blockers?.[0]?.code, (await step(f, 'native-agent', 'turn-2')).status],
      ['turn-2', 'native_capacity', 'completed']);
  }
  const sized = fixture('unused', 'native-worker', { memoryStore: true, hostOnly: true }), set = sized.$.store.set;
  let failedWrites = 0;
  sized.$.store.set = async (k, v) => { if (Buffer.byteLength(JSON.stringify({ ...sized.readStore(), [k]: v })) > 4 * 1024 * 1024) { failedWrites++; throw new Error('Host cap'); } return set(k, v); };
  const ids = Array.from({ length: 65 }, (_, i) => `large-${i}`);
  await Promise.all(ids.map(id => spawnAgent(sized, id)));
  await Promise.all(ids.map(id => start(sized, id, 'x'.repeat(65536))));
  const size = Object.entries(sized.readStore()).filter(([k]) => k.startsWith('native:')).reduce((s, [, v]) => s + JSON.stringify(v).length * 4, 0);
  const admitted = ids.filter(id => sized.readStore()[`native:v2:native-session:${id}`]);
  const capacityRefusals = (await Promise.all(ids.filter(id => !admitted.includes(id)).map(id => step(sized, id, `turn-${id}`)))).filter(r => r.blockers?.[0]?.code === 'native_capacity').length;
  const orphans = fixture('unused', 'native-worker', { memoryStore: true, hostOnly: true }), now = await orphans.$.clock.now();
  orphans.setStore({ ...Object.fromEntries(Array.from({ length: 512 }, (_, i) => [guard(`old-${i}`), { at: now - 8 * 86400000 }])),
    [guard('fresh')]: { at: now }, [guard('bound')]: { at: 1 }, 'native:v2:native-session:bound': { v: 2, status: 'running' } });
  await spawnAgent(orphans, 'pending');
  const data = orphans.readStore(); data[guard('pending')].at = 1; orphans.setStore(data);
  await spawnAgent(orphans, 'new'); await start(orphans, 'new');
  const orphanEvidence = { old: Object.keys(orphans.readStore()).filter(k => k.startsWith(guard('old-'))).length,
    fresh: !!orphans.readStore()[guard('fresh')], bound: !!orphans.readStore()[guard('bound')], pending: !!orphans.readStore()[guard('pending')] };
  const live = host(), liveStep = step(live.f, 'native-agent', 'turn-1');
  await until(() => live.evidence().launches === 1);
  live.f.setStore({ [guard('native-agent')]: { at: 1 } });
  await spawnAgent(live.f, 'new'); await start(live.f, 'new');
  orphanEvidence.live = !!live.f.readStore()[guard('native-agent')];
  live.owner.resolve(); await liveStep;
  const guardSize = fixture('unused', 'native-worker', { memoryStore: true, hostOnly: true });
  guardSize.setStore({ [guard('fresh')]: { at: now, padding: 'x'.repeat(524288) } });
  await spawnAgent(guardSize, 'new'); await start(guardSize, 'new');
  const guardBudget = !guardSize.readStore()['native:v2:native-session:new'] && (await step(guardSize, 'new', 'turn-new')).blockers[0].code === 'native_capacity';
  {
    const { f, owner } = host(); owner.resolve();
    const first = await step(f, 'native-agent', 'turn-1');
    const marker = { turnId: 'turn-1', at: now }, closed = 'native:closed:v1:native-session:native-agent';
    f.setStore({ [key]: { ...f.readStore()[key], cancellation: { jobId: first.jobId, status: 'interrupted', confirmation: 'confirmed' } }, [closed]: marker });
    await start(f, 'native-agent', 'Continue stopped.', 'turn-2');
    assert.equal((await step(f, 'native-agent', 'turn-2')).status, 'completed');
    assert.equal(f.readStore()[key].cancellation, undefined);
    f.setStore({ ...f.readStore(), ...Object.fromEntries(Array.from({ length: 127 }, (_, i) => [`native:v2:protected:${i}`, { v: 2, status: 'running' }])) });
    await spawnAgent(f, 'replacement'); await start(f, 'replacement');
    assert.equal(f.readStore()[key], undefined);
  }
  {
    const { f, owner, evidence } = host(), spawn = f.$.process.spawn, run = f.$.process.run;
    const s = f.readStore()[key]; delete s.notices; f.setStore({ [key]: s });
    let clockNow = await f.$.clock.now(), draining = false, enrichmentCalls = 0, requiredCalls = 0;
    f.$.clock.now = async () => clockNow;
    f.$.process.run = async (argv, init) => {
      if (argv[2] === 'status') { if (draining) { enrichmentCalls++; clockNow += init.timeoutMs; throw new Error('Enrichment failed'); } requiredCalls++; }
      return run(argv, init);
    };
    f.$.process.spawn = req => {
      const child = spawn(req);
      if (req.argv[2] !== 'task') return child;
      return Object.assign((async function* () {
        const output = []; for await (const c of child) output.push(c);
        draining = true; for (let i = 0; i < 4; i++) yield { stream: 'stdout', text: `[0] Buffered ${i}\n` };
        for (const c of output) yield c; draining = false;
      })(), { result: child.result });
    };
    owner.resolve();
    assert.equal((await step(f, 'native-agent', 'turn-1')).status, 'completed');
    assert.deepEqual({ enrichmentCalls, requiredCalls, timers: f.timers.size, ...evidence() }, { enrichmentCalls: 1, requiredCalls: 2, timers: 0, launches: 1, consumed: 1, closed: 0 });
  }
  for (const full of [false, true]) {
    const { f, owner } = host(); owner.resolve();
    await step(f, 'native-agent', 'turn-1');
    f.setStore({ [key]: { ...f.readStore()[key], cancellation: { status: 'unconfirmed' } } });
    const entered = deferred(), release = deferred(), keys = f.$.store.keys, get = f.$.store.get, run = f.$.process.run;
    let pruning = false, held = false;
    f.$.store.keys = async () => { pruning = true; return keys(); };
    f.$.store.get = async name => { const v = await get(name); if (pruning && !held && name === key) { held = true; entered.resolve(); await release.promise; } return v; };
    f.$.process.run = async (argv, init) => {
      const result = await run(argv, init);
      if (argv[2] !== 'status') return result;
      const value = JSON.parse(result.stdout);
      if (value.job) Object.assign(value.job, { status: 'interrupted', interruptionConfirmed: true, interruptionReason: full ? 'x'.repeat(524288) : 'owner_stopped' });
      return { ...result, stdout: JSON.stringify(value) };
    };
    await spawnAgent(f, 'native-agent', true);
    const admission = start(f, 'native-agent', 'Keep cancellation.', 'turn-2');
    await entered.promise;
    await f.invoke('turn.complete', { agentId: 'native-agent', turnId: 'turn-1', isAborted: true }, async () => ({}));
    release.resolve(); await admission;
    assert.equal(f.readStore()[guard('native-agent')], undefined);
    if (full) assert.equal((await step(f, 'native-agent', 'turn-2')).blockers[0].code, 'native_capacity');
    else assert.equal(f.readStore()[key].incoming.turnId, 'turn-2');
  }
  {
    const { f, owner } = host(), spawn = f.$.process.spawn;
    f.$.process.spawn = req => req.argv[2] !== 'task' ? spawn(req) : Object.assign((async function* () {
      for await (const c of spawn(req)) yield { ...c, text: JSON.stringify({ ...JSON.parse(c.text), status: 'not-a-status' }) + '\n' };
    })(), { result: Promise.resolve({ code: 0 }) });
    owner.resolve();
    const report = await step(f, 'native-agent', 'turn-1');
    assert.deepEqual([report.status, report.blockers[0].code, f.readStore()[key].answeredTurn, f.timers.size], ['blocked', 'native_adapter_error', undefined, 0]);
  }
  for (const [status, lateAnswer] of [['unknown', false], ['unreachable', true]]) {
    const { f, owner } = host(); owner.resolve();
    let turnId = 'turn-1', answeredTurn;
    if (lateAnswer) {
      await step(f, 'native-agent', turnId);
      const s = f.readStore()[key]; answeredTurn = s.answeredTurn;
      f.setStore({ [key]: { ...s, status: 'needs_answer', questionId: 'question-old', answer: { status: 'needs_answer', jobId: s.jobId, question: { id: 'question-old' } } } });
      const run = f.$.process.run;
      f.$.process.run = async (argv, init) => { const res = await run(argv, init); if (argv[2] !== 'status') return res; const v = JSON.parse(res.stdout); if (v.job) v.job.status = 'interrupted'; return { ...res, stdout: JSON.stringify(v) }; };
      turnId = 'turn-2'; await start(f, 'native-agent', 'Late answer.', turnId);
    }
    const recovery = { status, jobId: 'task-1', summary: 'Fixture recovery', blockers: [{ code: 'thread_busy', message: 'Unresolved' }], next: 'fugato result task-1 --report', details: 'fugato result task-1 --details' };
    const spawn = f.$.process.spawn;
    f.$.process.spawn = req => req.argv[2] === 'result'
      ? Object.assign((async function* () { yield { stream: 'stdout', text: JSON.stringify(recovery) + '\n' }; })(), { result: Promise.resolve({ code: 2 }) })
      : req.argv[2] === 'task'
        ? Object.assign((async function* () { for await (const c of spawn(req)) yield { ...c, text: JSON.stringify(recovery) + '\n' }; })(), { result: Promise.resolve({ code: 0 }) })
        : spawn(req);
    assert.deepEqual(await step(f, 'native-agent', turnId), { ...recovery, status: 'blocked' });
    assert.deepEqual([f.readStore()[key].answeredTurn, f.readStore()[key].finishedAt, f.readStore()[key].status], [answeredTurn, undefined, status]);
  }
  for (const [status, source] of [['unknown', 'envelope'], ['unreachable', 'report']]) {
    const { f, owner } = host(), run = f.$.process.run, spawn = f.$.process.spawn;
    const closed = 'native:closed:v1:native-session:native-agent';
    const recovery = { status, jobId: 'task-1', blockers: [{ code: 'thread_busy' }], next: 'fugato result task-1 --report' };
    let confirmed = false;
    f.$.process.run = async (argv, init) => {
      if (argv[2] === 'result') return { exitCode: 2, stdout: JSON.stringify(recovery) };
      if (argv[2] === 'cancel') return { exitCode: 2, stdout: JSON.stringify({ jobId: 'task-1', status: 'interrupt_unconfirmed', confirmation: 'unconfirmed', turnInterrupted: false }) };
      const res = await run(argv, init);
      if (argv[2] !== 'status') return res;
      const v = JSON.parse(res.stdout);
      if (v.job) { if (confirmed) Object.assign(v.job, { status: 'interrupted', interruptionConfirmed: true }); else if (source === 'envelope') v.recovery = { status }; }
      return { ...res, stdout: JSON.stringify(v) };
    };
    f.$.process.spawn = req => req.argv[2] !== 'task' ? spawn(req) : Object.assign((async function* () {
      for await (const c of spawn(req)) yield { ...c, text: JSON.stringify({ status: 'owner_stopped', jobId: 'task-1' }) + '\n' };
    })(), { result: Promise.resolve({ code: 0 }) });
    owner.resolve();
    assert.deepEqual(await step(f, 'native-agent', 'turn-1'), { ...recovery, status: 'blocked' });
    await f.invoke('turn.complete', { agentId: 'native-agent', turnId: 'turn-1', isAborted: true }, async () => ({}));
    const saved = f.readStore()[key];
    assert.deepEqual([saved.status, saved.finishedAt, saved.cancellation.confirmation, f.readStore()[closed]], [status, undefined, 'unconfirmed', undefined]);
    f.setStore({ ...f.readStore(), ...Object.fromEntries(Array.from({ length: 127 }, (_, i) => [`native:v2:protected:${i}`, { v: 2, status: 'running' }])) });
    await spawnAgent(f, 'contender'); await start(f, 'contender');
    assert.equal(f.readStore()['native:v2:native-session:contender'], undefined);
    confirmed = true;
    await f.invoke('turn.complete', { agentId: 'native-agent', turnId: 'turn-1', isAborted: true }, async () => ({}));
    assert.equal(f.readStore()[key].cancellation.confirmation, 'confirmed');
    await spawnAgent(f, 'replacement'); await start(f, 'replacement');
    assert.equal(f.readStore()[key], undefined);
    assert.ok(f.readStore()['native:v2:native-session:replacement']);
  }
  return { races, admission: { count, refusal }, size: { withinBudget: size <= 2 * 1024 * 1024, records: admitted.length, capacityRefusals, failedWrites },
    orphans: orphanEvidence, guardBudget };
}

test('expired parked bindings from an ended session yield capacity while live questions stay bound', async () => {
  const f = fixture('unused', 'native-worker', { hostOnly: true, memoryStore: true });
  let seq = 0, lastJob = null, allScans = 0;
  f.$.process.run = async argv => {
    if (argv[0] === 'node') return { exitCode: 0, stdout: `${process.execPath}\n`, stderr: '' };
    if (argv[2] === 'result') return { exitCode: 0, stdout: JSON.stringify({ jobId: lastJob.id, status: lastJob.status }), stderr: '' };
    if (argv.includes('--all')) { if (!argv.includes('--dispatch-nonce')) allScans++; return { exitCode: 0, stdout: JSON.stringify({ running: [], recent: [], latestFinished: lastJob }), stderr: '' }; }
    return { exitCode: 0, stdout: JSON.stringify({ job: lastJob }), stderr: '' };
  };
  f.$.process.spawn = req => {
    const id = `task-p-${++seq}`, nonce = req.argv[req.argv.indexOf('--dispatch-nonce') + 1];
    const sess = req.argv[req.argv.indexOf('--session') + 1];
    lastJob = { id, sessionId: sess, dispatchSessionId: sess, ownerId: `o-${id}`,
      threadId: 'thr-p', agentName: 'native-worker', status: 'completed', turnEnded: true, dispatchNonce: nonce,
      completedAt: new Date(1800000000000).toISOString(), request: { cwd: req.cwd } };
    f.capture.processes.push({ kind: 'spawn', request: clone(req), chunks: [], exit: { code: 0, signal: null } });
    return Object.assign((async function* () { yield { stream: 'stdout', text: JSON.stringify({ status: 'completed', worker: 'native-worker', jobId: id, summary: 'Done.' }) + '\n' }; })(),
      { result: Promise.resolve({ code: 0, signal: null }) });
  };
  f.setStore(Object.fromEntries(Array.from({ length: 16 }, (_, i) => [`native:v2:native-session:running-${i}`, {
    v: 2, type: AGENT_TYPE, session: 'native-session', agentId: `running-${i}`, cwd: `${f.root}/repo`, jobId: `running-${i}`, status: 'running',
  }])));
  const completed = await f.turn('Create ended job.', 1);
  assert.deepEqual([completed.status, allScans], ['completed', 0]);
  const now = await f.$.clock.now(), prefix = 'native:v2:native-session:';
  const parked = (id, expiresAt) => ({ v: 2, type: AGENT_TYPE, session: 'native-session', agentId: id,
    cwd: `${f.root}/repo`, jobId: id, status: 'needs_answer', questionId: `question-${id}`,
    answer: { status: 'needs_answer', question: { id: `question-${id}`, expiresAt } } });
  const protectedStates = { [`${prefix}answerable`]: parked('answerable', now + 900000), [`${prefix}active`]: parked('active', now - 1800000) };
  f.setStore({ ...protectedStates, ...Object.fromEntries(Array.from({ length: 128 }, (_, i) => [
    `${prefix}expired-${i}`, { ...parked(`expired-${i}`, now - 1800000), jobId: i === 0 ? completed.jobId : `expired-${i}` },
  ])) });
  f.$.session.id = async () => 'new-session';
  const baseRun = f.$.process.run;
  f.$.process.run = async argv => {
    if (argv[2] === 'status' && argv.includes('native-session') && argv.includes('--all')) {
      return { exitCode: 0, stdout: JSON.stringify({ running: ['answerable', 'active'].map(id => ({ id, sessionId: 'native-session', status: 'running',
        pendingQuestion: { id: `question-${id}`, expiresAt: protectedStates[`${prefix}${id}`].answer.question.expiresAt } })), recent: [], latestFinished: null }) };
    }
    if (argv[2] === 'status' && argv[3] === completed.jobId) return { exitCode: 0, stdout: JSON.stringify({ job: { ...lastJob, sessionId: 'native-session' } }) };
    if (argv[2] === 'status' && argv[3]?.startsWith('expired-')) {
      return { exitCode: 1, stdout: '', stderr: `No job found for "${argv[3]}". Run /fugato:status to list known jobs.` };
    }
    return baseRun(argv);
  };
  assert.equal((await f.turn('Dispatch despite expired questions.', 1)).status, 'completed');
  assert.equal(Object.keys(f.readStore()).filter(k => k.startsWith('native:v2:')).length, 128);
  assert.equal(f.readStore()[`${prefix}expired-0`], undefined);
  for (const [k, s] of Object.entries(protectedStates)) assert.deepEqual(f.readStore()[k], s);
});

test('pruning bounds companion lookups, shares one inventory, and rejects malformed empty lookups', async () => {
  const seedUnknown = (f, make) => f.setStore(Object.fromEntries(Array.from({ length: 128 }, (_, i) => make(i))));
  const evidence = [];
  for (const mode of ['missing', 'timeout', 'sessions', 'workspaces']) {
    const f = fixture('unused', 'native-worker', { hostOnly: true, memoryStore: true });
    let now = await f.$.clock.now(), inventories = 0, lookups = 0;
    f.$.clock.now = async () => now;
    seedUnknown(f, i => [`native:v2:session-${i}:${i}`, { v: 2, type: AGENT_TYPE, session: `session-${i}`, agentId: String(i),
      cwd: `${f.root}/repo${mode === 'workspaces' ? `/${i}` : ''}`, jobId: `task-missing-${i}`, status: 'unknown' }]);
    const running = ['sessions', 'workspaces'].includes(mode) ? Object.values(f.readStore()).map(s => ({ id: s.jobId, sessionId: s.session, status: 'running' })) : [];
    f.$.process.run = async (argv, init) => {
      if (argv[0] === 'node') return { exitCode: 0, stdout: process.execPath };
      if (argv.includes('--all')) { inventories++; return { exitCode: 0, stdout: JSON.stringify({ running, recent: [], latestFinished: null }) }; }
      lookups++;
      if (mode === 'timeout') { now += init.timeoutMs; throw new Error('Fixture lookup timeout'); }
      return { exitCode: 1, stdout: '', stderr: `No job found for "${argv[3]}". Run /fugato:status to list known jobs.` };
    };
    const report = await f.turn('Keep unresolved bindings when pruning runs out of budget.', 1);
    evidence.push({ inventories, lookups, code: report.blockers[0].code });
  }
  assert.deepEqual(evidence, [{ inventories: 1, lookups: 7, code: 'native_capacity' },
    { inventories: 1, lookups: 1, code: 'native_capacity' },
    { inventories: 1, lookups: 0, code: 'native_capacity' },
    { inventories: 8, lookups: 0, code: 'native_capacity' }]);

  const rot = fixture('unused', 'native-worker', { hostOnly: true, memoryStore: true });
  seedUnknown(rot, i => [`native:v2:rotate:${i}`, { v: 2, type: AGENT_TYPE, session: 'rotate', agentId: String(i),
    cwd: `${rot.root}/repo/${i}`, jobId: `task-${i}`, status: 'unknown' }]);
  const states = rot.readStore();
  let calls = 0, reclaimable;
  const attempts = [];
  rot.$.process.run = async argv => {
    if (argv[0] === 'node') return { exitCode: 0, stdout: process.execPath };
    calls++;
    const index = Number(argv[argv.indexOf('--cwd') + 1].split('/').at(-1));
    reclaimable ??= (index + 8) % 128;
    const state = states[`native:v2:rotate:${index}`];
    const job = { id: state.jobId, sessionId: state.session, status: index === reclaimable ? 'completed' : 'running' };
    return { exitCode: 0, stdout: JSON.stringify(argv.includes('--all')
      ? { running: job.status === 'running' ? [job] : [], recent: [], latestFinished: null }
      : argv[2] === 'status' ? { job } : { jobId: job.id, status: job.status }) };
  };
  for (let i = 0; i < 2; i++) {
    const id = `rotating-${i}`; calls = 0;
    await rot.invoke('agent.spawn', { subagentType: AGENT_TYPE, tool_use_id: `spawn-${id}`, name: id, permissionMode: 'default', prompt: 'Probe.' }, async () => ({ agentId: id }));
    await rot.invoke('turn.start', { agentId: id, turnId: `turn-${id}`, text: 'Probe.' }, async e => e);
    attempts.push({ admitted: !!rot.readStore()[`native:v2:native-session:${id}`], calls });
  }
  assert.deepEqual(attempts, [{ admitted: false, calls: 8 }, { admitted: true, calls: 3 }]);

  const dup = fixture('unused', 'native-worker', { hostOnly: true, memoryStore: true });
  seedUnknown(dup, i => [`native:v2:duplicate:${i}`, { v: 2, type: AGENT_TYPE, session: 'duplicate', agentId: String(i),
    cwd: `${dup.root}/repo`, jobId: `task-${i === 127 ? 0 : i}`, status: 'unknown' }]);
  const dupAttempts = [];
  dup.$.process.run = async argv => {
    if (argv[0] === 'node') return { exitCode: 0, stdout: process.execPath };
    calls++;
    if (argv.includes('--all')) return { exitCode: 0, stdout: JSON.stringify({ running: [], recent: [], latestFinished: null }) };
    const idx = Number(argv[3].slice(5)), job = { id: argv[3], sessionId: 'duplicate', status: idx === 4 ? 'completed' : 'unknown' };
    return { exitCode: 0, stdout: JSON.stringify(argv[2] === 'status' ? { job }
      : { jobId: job.id, status: idx === 4 ? 'completed' : 'blocked', ...(idx === 4 ? {} : { recovery: { status: 'unknown' } }) }) };
  };
  for (let i = 0; i < 2; i++) {
    const id = `duplicate-${i}`; calls = 0;
    await dup.invoke('agent.spawn', { subagentType: AGENT_TYPE, tool_use_id: `spawn-${id}`, name: id, permissionMode: 'default', prompt: 'Probe.' }, async () => ({ agentId: id }));
    await dup.invoke('turn.start', { agentId: id, turnId: `turn-${id}`, text: 'Probe.' }, async e => e);
    dupAttempts.push({ admitted: !!dup.readStore()[`native:v2:native-session:${id}`], calls });
  }
  assert.deepEqual(dupAttempts, [{ admitted: false, calls: 8 }, { admitted: true, calls: 3 }]);
  assert.equal(dup.readStore()['native:v2:duplicate:4'], undefined);

  const mal = fixture('unused', 'native-worker', { hostOnly: true, memoryStore: true }), oldKey = 'native:v2:native-session:old';
  let malNow = await mal.$.clock.now(); mal.$.clock.now = async () => malNow;
  mal.setStore({ ...Object.fromEntries(Array.from({ length: 127 }, (_, i) => [`native:v2:protected:${i}`, { v: 2, status: 'running' }])),
    [oldKey]: { v: 2, type: AGENT_TYPE, session: 'native-session', agentId: 'old', cwd: `${mal.root}/repo`,
      jobId: 'task-live', status: 'unknown', turnId: 'old-turn', intent: { kind: 'task', turnId: 'old-turn', nonce: 'nonce' } } });
  mal.$.process.run = async argv => ({ exitCode: 0, stdout: argv[0] === 'node' ? process.execPath
    : argv.includes('--all') ? JSON.stringify({ running: [], recent: [], latestFinished: null }) : '{}' });
  await mal.turn('First missing-job observation.', 1, false, { agentId: 'first' });
  malNow += 600001;
  await mal.turn('Second missing-job observation.', 1, false, { agentId: 'second' });
  assert.deepEqual({ retained: !!mal.readStore()[oldKey], admitted: !!mal.readStore()['native:v2:native-session:second'] }, { retained: true, admitted: false });
});

test('a completed follow-up remains reclaimable when its final answer cache write fails', async () => {
  const f = fixture('unused', 'native-worker', { hostOnly: true, memoryStore: true });
  let seq = 0, lastJob = null;
  f.$.process.run = async argv => argv[0] === 'node' ? { exitCode: 0, stdout: `${process.execPath}\n` }
    : argv[2] === 'result' ? { exitCode: 0, stdout: JSON.stringify({ jobId: lastJob.id, status: lastJob.status }) }
      : { exitCode: 0, stdout: JSON.stringify(argv.includes('--all') ? { running: [], recent: [], latestFinished: lastJob } : { job: lastJob }) };
  f.$.process.spawn = req => {
    const id = `task-r-${++seq}`, nonce = req.argv[req.argv.indexOf('--dispatch-nonce') + 1];
    lastJob = { id, sessionId: 'native-session', dispatchSessionId: 'native-session', ownerId: `o-${id}`,
      threadId: 'thr-r', agentName: 'native-worker', status: 'completed', turnEnded: true, dispatchNonce: nonce,
      completedAt: new Date(1800000000000).toISOString(), request: { cwd: req.cwd } };
    return Object.assign((async function* () { yield { stream: 'stdout', text: JSON.stringify({ status: 'completed', worker: 'native-worker', jobId: id, summary: 'Done.' }) + '\n' }; })(),
      { result: Promise.resolve({ code: 0, signal: null }) });
  };
  await f.turn('First assignment.', 1);
  const key = 'native:v2:native-session:native-agent', set = f.$.store.set;
  let failedWrites = 0;
  f.$.store.set = async (name, value) => {
    if (name === key && value.answer && value.answeredTurn === 'turn-2') { failedWrites++; throw new Error('Final answer cache unavailable'); }
    return set(name, value);
  };
  const completed = await f.turn('Second assignment.', 2);
  f.$.store.set = set;
  const persisted = f.readStore()[key];
  f.setStore({ ...f.readStore(), ...Object.fromEntries(Array.from({ length: 127 }, (_, i) => [`native:v2:protected:${i}`, { v: 2, status: 'running' }])) });
  f.reload();
  await f.invoke('agent.spawn', { subagentType: AGENT_TYPE, tool_use_id: 'spawn-replacement', name: 'replacement', permissionMode: 'default', prompt: 'New.' }, async () => ({ agentId: 'replacement' }));
  await f.invoke('turn.start', { agentId: 'replacement', turnId: 'replacement-turn', text: 'New.' }, async e => e);
  assert.deepEqual({ completed: completed.status, failed: failedWrites > 0, answeredTurn: persisted.answeredTurn,
    retained: !!f.readStore()[key], admitted: !!f.readStore()['native:v2:native-session:replacement'] },
  { completed: 'completed', failed: true, answeredTurn: 'turn-1', retained: false, admitted: true });
});

test('store retention removes old finished handles, preserves parked questions, and refuses excess records', async () => {
  const stability = await nativeStability();
  assert.deepEqual(stability, {
    races: ['append-reload', 'cancel-reload', 'cancel-admitted'].map(mode => ({ mode, first: 'completed', second: 'completed', incoming: true, launches: 2, currentJob: true })),
    admission: { count: 128, refusal: 'native_capacity' },
    size: { withinBudget: true, records: 7, capacityRefusals: 58, failedWrites: 0 },
    orphans: { old: 0, fresh: true, bound: true, pending: true, live: true }, guardBudget: true,
  });

  const makeHost = () => {
    const f = fixture('unused', 'native-worker', { hostOnly: true, memoryStore: true });
    let seq = 0, lastJob = null;
    f.$.process.run = async argv => argv[0] === 'node' ? { exitCode: 0, stdout: `${process.execPath}\n` }
      : { exitCode: 0, stdout: JSON.stringify(argv.includes('--all') ? { running: [], recent: [], latestFinished: lastJob } : { job: lastJob }) };
    f.$.process.spawn = req => {
      const id = `task-s-${++seq}`, nonce = req.argv[req.argv.indexOf('--dispatch-nonce') + 1];
      lastJob = { id, sessionId: 'native-session', dispatchSessionId: 'native-session', ownerId: `o-${id}`,
        threadId: 'thr-s', agentName: 'native-worker', status: 'completed', turnEnded: true, dispatchNonce: nonce, request: { cwd: req.cwd } };
      f.capture.processes.push({ kind: 'spawn', request: clone(req), chunks: [], exit: { code: 0, signal: null } });
      return Object.assign((async function* () { yield { stream: 'stdout', text: JSON.stringify({ status: 'completed', worker: 'native-worker', jobId: id, summary: 'Done.' }) + '\n' }; })(),
        { result: Promise.resolve({ code: 0, signal: null }) });
    };
    return f;
  };
  const records = f => Object.keys(f.readStore()).filter(k => k.startsWith('native:v2:'));
  const activeRecords = n => Object.fromEntries(Array.from({ length: n }, (_, i) => [`native:v2:active:${i}`, { v: 2, type: AGENT_TYPE, status: 'running' }]));
  const spawnAgent = (f, id, resume = false) => f.invoke('agent.spawn', { subagentType: AGENT_TYPE, tool_use_id: `spawn-${id}`,
    name: id, permissionMode: 'default', prompt: 'Retain.', ...(resume ? { resume: { agentId: id } } : {}) }, async () => ({ agentId: id }));
  const admit = async (f, id) => { await spawnAgent(f, id); await f.invoke('turn.start', { agentId: id, turnId: `turn-${id}`, text: 'Retain.' }, async e => ({ turnId: e.turnId })); };
  const seed = (f, count, padding = '') => {
    const data = {};
    for (let i = count - 1; i >= 0; i--) {
      data[`native:v2:history:${i}`] = { v: 2, type: AGENT_TYPE, session: 'history', agentId: String(i),
        status: 'completed', finishedAt: 1800000000000 - (count - i) * 1000, padding };
      data[`native:closed:v1:history:${i}`] = { at: 1800000000000 };
      data[`native:binding-failed:v1:history:${i}`] = { bindingPending: true };
    }
    f.setStore(data); f.reload();
    return data;
  };

  const f = makeHost();
  f.setStore({
    'native:v2:old:finished': { v: 2, type: AGENT_TYPE, session: 'old', agentId: 'finished', finishedAt: 1 },
    'native:closed:v1:old:finished': { at: 1 }, 'native:binding-failed:v1:old:finished': { bindingPending: true },
    'native:v2:old:parked': { v: 2, type: AGENT_TYPE, status: 'needs_answer', questionId: 'parked', finishedAt: 1 },
    'native:v2:old:incoming': { v: 2, type: AGENT_TYPE, finishedAt: 1, incoming: { turnId: 'pending', text: 'Continue.' } },
    'other-plugin-key': { untouched: true },
  });
  f.reload();
  assert.equal((await f.turn('DUET: --unsupported\nRejected before launch.', 1)).status, 'blocked');
  assert.deepEqual([f.readStore()['native:v2:old:finished'], f.readStore()['native:closed:v1:old:finished'], f.readStore()['native:binding-failed:v1:old:finished']], [undefined, undefined, undefined]);
  assert.equal(f.readStore()['native:v2:old:parked'].questionId, 'parked');
  assert.equal(f.readStore()['native:v2:old:incoming'].incoming.turnId, 'pending');
  assert.equal(f.readStore()['other-plugin-key'].untouched, true);
  f.setStore(activeRecords(128)); f.reload();
  assert.equal((await f.turn('Do not exceed the adapter store budget.', 1)).blockers[0].code, 'native_capacity');
  assert.equal(f.capture.processes.length, 0);

  const history = makeHost(), nativeKey = 'native:v2:native-session:native-agent';
  seed(history, 128);
  assert.equal((await history.turn('Admit despite history.', 1)).status, 'completed');
  assert.equal(history.readStore()['native:v2:history:0'], undefined);
  assert.ok(history.readStore()['native:v2:history:1']);
  const retained = history.readStore();
  retained[nativeKey].finishedAt = 1800000000000 - 200000;
  history.setStore(retained);
  await admit(history, 'evictor');
  assert.equal(history.readStore()[nativeKey], undefined);
  history.reload();
  assert.equal((await history.turn('Continue evicted worker.', 2)).blockers[0].code, 'native_binding_gone');

  const sized = makeHost(), largeHistory = seed(sized, 3, 'x'.repeat(250000));
  const protectedStates = {
    'native:v2:protected:active': { v: 2, type: AGENT_TYPE, status: 'running' },
    'native:v2:protected:parked': { v: 2, type: AGENT_TYPE, status: 'needs_answer', questionId: 'parked', finishedAt: 1 },
    'native:v2:protected:displayed': { v: 2, type: AGENT_TYPE, answer: { status: 'needs_answer' }, finishedAt: 1 },
    'native:v2:protected:incoming': { v: 2, type: AGENT_TYPE, incoming: { turnId: 'pending', text: 'Continue.' }, finishedAt: 1 },
  };
  sized.setStore({ ...largeHistory, ...protectedStates });
  assert.equal((await sized.turn('Reclaim under size pressure.', 1)).status, 'completed');
  assert.equal(sized.readStore()['native:v2:history:0'], undefined);
  for (const [k, s] of Object.entries(protectedStates)) assert.deepEqual(sized.readStore()[k], s);

  const full = makeHost();
  full.setStore({ ...activeRecords(124), ...protectedStates });
  assert.equal((await full.turn('Keep active slots.', 1)).blockers[0].code, 'native_capacity');

  const unstarted = makeHost();
  unstarted.setStore({ ...activeRecords(127), 'native:v2:old:unstarted': { type: AGENT_TYPE, session: 'old', agentId: 'unstarted', permissionMode: 'default' } });
  let uNow = await unstarted.$.clock.now(); unstarted.$.clock.now = async () => uNow;
  for (const [elapsed, reload, expected] of [[0, false, 'blocked'], [599999, false, 'blocked'], [0, true, 'blocked'], [599999, false, 'blocked'], [1, false, 'completed']]) {
    uNow += elapsed; if (reload) unstarted.reload();
    assert.equal((await unstarted.turn('Reclaim unstarted.', 1)).status, expected);
  }
  assert.equal(unstarted.readStore()['native:v2:old:unstarted'], undefined);

  const cancelled = makeHost(), cancelledKey = 'native:v2:native-session:stopped';
  const runningJob = { id: 'unresolved-job', sessionId: 'native-session', status: 'running', dispatchNonce: 'n', threadId: 't', ownerId: 'o', agentName: 'stopped' };
  cancelled.setStore({ ...activeRecords(127), [cancelledKey]: { v: 2, type: AGENT_TYPE, session: 'native-session', agentId: 'stopped',
    cwd: `${cancelled.root}/repo`, status: 'running', jobId: runningJob.id, intent: { kind: 'task', turnId: 'unresolved-turn', nonce: 'n' } } });
  cancelled.$.agent.list = async () => [{ id: 'stopped', type: AGENT_TYPE }];
  cancelled.$.process.run = async argv => ({ exitCode: 0, stdout: argv[0] === 'node' ? process.execPath
    : JSON.stringify(argv[2] === 'cancel' ? { jobId: runningJob.id, status: 'unconfirmed', confirmation: 'unconfirmed' } : { job: runningJob }) });
  await cancelled.invoke('turn.complete', { agentId: 'stopped', turnId: 'unresolved-turn', isAborted: true }, async () => ({}));
  const unresolved = cancelled.readStore()[cancelledKey];
  assert.equal(unresolved.cancellation.confirmation, 'unconfirmed');
  cancelled.reload(); await admit(cancelled, 'contender');
  assert.deepEqual([!!cancelled.readStore()[cancelledKey], !!cancelled.readStore()['native:v2:native-session:contender']], [true, false]);
  const endedEvidence = [];
  for (const ev of ['closed', 'confirmed', 'completed', 'expired']) {
    const s = makeHost(), st = clone(unresolved);
    st.finishedAt = 1800000000000 - (ev === 'expired' ? 7 * 24 * 60 * 60 * 1000 + 1 : 1000);
    if (ev === 'confirmed') st.cancellation.confirmation = 'confirmed';
    if (ev === 'completed') st.status = 'completed';
    s.setStore({ ...activeRecords(127), [cancelledKey]: st, ...(ev === 'closed' ? { 'native:closed:v1:native-session:stopped': { turnId: st.intent.turnId, at: 1800000000000 } } : {}) });
    await admit(s, 'contender');
    endedEvidence.push(!s.readStore()[cancelledKey]);
  }
  assert.deepEqual(endedEvidence, [true, true, false, true]);

  const pending = makeHost(); seed(pending, 128);
  pending.$.session.id = async () => 'history';
  await spawnAgent(pending, '0', true);
  pending.reload(); pending.$.clock.now = async () => 1800000000000 + 599999; pending.$.session.id = async () => 'native-session';
  await admit(pending, 'contender');
  assert.deepEqual([!!pending.readStore()['native:v2:history:0'], !!pending.readStore()['native:v2:history:1']], [true, false]);

  const healthy = makeHost(), guardKey = 'native:binding-failed:v1:native-session:native-agent';
  healthy.setStore({ [nativeKey]: { v: 2, type: AGENT_TYPE, session: 'native-session', agentId: 'native-agent',
    cwd: `${healthy.root}/repo`, permissionMode: 'default', status: 'completed', finishedAt: 1800000000000,
    intent: { turnId: 'turn-1' }, answeredTurn: 'turn-1', answer: { status: 'completed' } },
  'native:v2:active:large': { v: 2, type: AGENT_TYPE, status: 'running', padding: 'x'.repeat(524288) } });
  assert.equal((await healthy.turn('Refuse excess storage.', 2)).blockers[0].code, 'native_capacity');
  assert.deepEqual([!healthy.readStore()[guardKey], !!healthy.readStore()[nativeKey]], [true, true]);
  assert.equal(records(healthy).length, 2);
});

test('readiness attaches once to a user prompt per session and respects partial registration failure', async () => {
  const f = fixture('unused', 'native-worker', { hostOnly: true, memoryStore: true });
  f.$.env.get = async () => undefined;
  const compose = tools => f.invoke('prompt.compose', { model: 'm', promptModel: 'm', surfaces: [], tools, outputStyle: null, traits: [] },
    async () => ({ sections: [{ id: 'intro', text: 'Intro', scope: 'shared' }] }));
  const guided = await compose(['Agent', 'Bash']);
  assert.deepEqual(guided.sections.map(s => [s.id, s.scope]), [['intro', 'shared'], ['fugato:native-dispatch', 'session']]);
  assert.ok(guided.sections[1].text.includes('fugato:codex-native'));
  assert.deepEqual((await compose(['Bash'])).sections.map(s => s.id), ['intro']);
  const submit = origin => f.invoke('prompt.submit', { text: 'Hello', wait: false, origin: { kind: origin }, context: ['Existing context'] },
    async e => ({ text: e.text, context: e.context, origin: e.origin }));
  assert.deepEqual((await submit('plugin')).context, ['Existing context']);
  const command = await f.invoke('prompt.submit', { text: '/reload-plugins', command: { name: 'reload-plugins' }, wait: false, origin: { kind: 'composer' } },
    async e => ({ text: e.text, context: e.context, origin: e.origin }));
  assert.equal(command.context, undefined);
  assert.equal((await submit('composer')).context.length, 2);
  assert.deepEqual((await submit('composer')).context, ['Existing context']);
  f.reload();
  assert.deepEqual((await submit('composer')).context, ['Existing context']);
  f.$.session.id = async () => 'second-session';
  assert.equal((await submit('composer')).context.length, 2);
  f.$.session.id = async () => 'concurrent-session';
  const together = await Promise.all([submit('composer'), submit('composer')]);
  assert.equal(together.filter(r => r.context.length === 2).length, 1);
  const failedHooks = new Map();
  register((event, matcher, fn) => {
    if (typeof matcher === 'function') fn = matcher;
    if (event === 'turn.step') throw new Error('Injected registration failure');
    failedHooks.set(event, fn);
    return { catch() {} };
  });
  assert.ok(failedHooks.has('prompt.context'));
  const unavailable = await failedHooks.get('prompt.submit')(f.$, { text: 'Hello', origin: { kind: 'composer' } }, async e => e);
  assert.equal(unavailable.context, undefined);
});

test('saved Bash routing suppresses native guidance and resetting restores it', async () => {
  const f = fixture('review-ok', 'native-worker', { memoryStore: true, hostOnly: true });
  let now = await f.$.clock.now();
  f.$.clock.now = async () => now;
  const setup = route => {
    const result = spawnSync(process.execPath, [plugin + '/scripts/codex-companion.mjs', 'setup', '--dispatch', route, '--json'],
      { env: f.env, cwd: `${f.root}/repo`, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  };
  const compose = () => f.invoke('prompt.compose', { tools: ['Agent', 'Bash'] }, async () => ({ sections: [] }));
  const submit = () => f.invoke('prompt.submit', { text: 'Task', origin: { kind: 'composer' } }, async e => e);
  const reads = () => f.capture.processes.filter(process => process.request.argv[2] === 'dispatch-status').length;
  setup('bash');
  const [guidance, prompt] = await Promise.all([compose(), submit()]);
  assert.deepEqual(guidance.sections, []);
  assert.equal(prompt.context, undefined);
  assert.equal(reads(), 1);
  assert.deepEqual((await compose()).sections, []);
  assert.equal(reads(), 1);
  setup('default');
  assert.deepEqual((await compose()).sections.map(section => section.id), ['fugato:native-dispatch']);
  assert.equal((await submit()).context.length, 1);
  assert.equal(reads(), 2);
  fs.writeFileSync(`${f.root}/isolated/duet/native-unavailable.json`,
    JSON.stringify({ at: new Date().toISOString(), reason: 'missing_turn_start' }));
  const unavailable = await compose();
  setup('native');
  assert.deepEqual([unavailable.sections.length, (await compose()).sections.map(section => section.id)],
    [0, ['fugato:native-dispatch']]);
  setup('bash');
  now += 60001;
  f.$.process.run = async () => { throw new Error('Guidance read unavailable'); };
  assert.deepEqual((await compose()).sections.map(section => section.id), ['fugato:native-dispatch']);
});

test('first native turn stays model-free when host turn start is unavailable and leaves delayed observation intact', async () => {
  const partial = fixture('unused', 'native-worker', { memoryStore: true, hostOnly: true });
  partial.$.clock.now = async () => Date.now();
  const key = 'native:v2:native-session:native-agent';
  await partial.invoke('agent.spawn', { subagentType: AGENT_TYPE, tool_use_id: 'partial-spawn',
    name: 'native-worker', permissionMode: 'default', prompt: 'Never dispatch without a turn start.' },
  async () => ({ agentId: 'native-agent' }));
  assert.equal(partial.readStore()[key], undefined);
  const step = () => partial.invoke('turn.step', { agentId: 'native-agent', turnId: 'partial-turn', index: 0 }, async function* () {
    assert.fail('A missing native turn start must not reach the model');
  }).then(result => JSON.parse(result.answer));
  assert.deepEqual((await partial.invoke('prompt.compose', { tools: ['Agent'] }, async () => ({ sections: [] }))).sections.map(s => s.id), ['fugato:native-dispatch']);
  const unavailable = await step();
  assert.equal(unavailable.blockers[0].code, 'native_adapter_unavailable');
  assert.match(unavailable.next, /fugato status.*background Bash.*fugato task.*fugato:native-fallback/);
  const markerFile = `${partial.root}/isolated/duet/native-unavailable.json`, marker = JSON.parse(fs.readFileSync(markerFile, 'utf8'));
  assert.equal(marker.reason, 'missing_turn_start');
  const start = spawnSync(process.execPath, [plugin + '/scripts/session-lifecycle-hook.mjs', 'SessionStart'], {
    env: { ...partial.env, CODEX_COMPANION_BIN: 'fixture-disabled' }, cwd: `${partial.root}/repo`, encoding: 'utf8',
    input: JSON.stringify({ session_id: 'native-session', cwd: `${partial.root}/repo`, source: 'startup' })
  });
  assert.equal(start.status, 0, start.stderr);
  assert.match(JSON.parse(start.stdout).hookSpecificOutput.additionalContext, /prefer.*background Bash.*fugato task/);
  assert.deepEqual((await partial.invoke('prompt.compose', { tools: ['Agent'] }, async () => ({ sections: [] }))).sections, []);
  const state = { v: 2, type: AGENT_TYPE, session: 'native-session', agentId: 'native-agent', turnId: 'active-turn', incoming: { turnId: 'active-turn', text: 'Still active.' } };
  await partial.$.store.set(key, state);
  assert.equal((await step()).blockers[0].code, 'native_adapter_error');
  await partial.$.store.set(key, { ...state, v: undefined, incoming: undefined });
  assert.equal((await step()).blockers[0].code, 'native_adapter_error');
  assert.ok(partial.capture.processes.every(p => p.kind === 'run' && p.request.argv[1].endsWith('/setup-config.mjs')));

  const delayed = fixture('unused', 'native-worker', { memoryStore: true, hostOnly: true });
  let now = Date.now(), enter, release;
  delayed.$.clock.now = async () => now;
  const entered = new Promise(r => { enter = r; }), gate = new Promise(r => { release = r; }), run = delayed.$.process.run;
  delayed.$.process.run = async (argv, init) => { if (argv[2] === 'native-unavailable') { enter(); await gate; } return run(argv, init); };
  const spawnA = id => delayed.invoke('agent.spawn', { subagentType: AGENT_TYPE, tool_use_id: `spawn-${id}`, name: id, permissionMode: 'default', prompt: 'Probe.' }, async () => ({ agentId: id }));
  const startA = id => delayed.invoke('turn.start', { agentId: id, turnId: `turn-${id}`, text: 'Probe.' }, async e => e);
  await spawnA('missing');
  const pending = delayed.invoke('turn.step', { agentId: 'missing', turnId: 'turn-missing', index: 0 }, async function* () { assert.fail('Reached model'); });
  await entered;
  const observedAt = now; now++;
  await spawnA('good'); await startA('good');
  release(); await pending;
  const guidance = await delayed.invoke('prompt.compose', { tools: ['Agent'] }, async () => ({ sections: [] }));
  assert.deepEqual({ guidance: guidance.sections.map(s => s.id),
    marker: JSON.parse(fs.readFileSync(`${delayed.root}/isolated/duet/native-unavailable.json`, 'utf8')),
    helpers: delayed.capture.processes.filter(p => p.request.argv[1]?.endsWith('/setup-config.mjs')).map(p => p.request.argv[2]) },
  { guidance: [], marker: { at: new Date(observedAt).toISOString(), reason: 'missing_turn_start' }, helpers: ['native-unavailable', 'dispatch-status'] });
});

function normalizeCaptureText(text) {
  return text
    .replace(/\btask-[a-z0-9]+-[a-z0-9]+-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g, 'task-<id>-<uuid>')
    .replace(/\btask-[a-z0-9]+-[a-z0-9]+\b/g, 'task-<id>')
    .replace(/\bquestion-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g, 'question-<uuid>')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g, '<uuid>')
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g, '<iso>')
    .replace(/\/duet\/state\/([^/'"\s]+)-[0-9a-f]{16}\//g, '/duet/state/$1-<hash>/')
    .replace(/unix:[^\s"']+?\/broker\.sock/g, 'unix:<broker.sock>')
    .replace(/waiting for parent · \d+m\d+s/g, 'waiting for parent · <elapsed>')
    // Countdown seconds in report text that is not valid JSON on its own.
    .replace(/(\\?"(?:expiresInSec|leaseRemainingSec)\\?":)\d+/g, '$1<sec>')
    // Activity results show elapsed time only past one second, which varies by host.
    .replace(/ · (Done|Error(?:: exit -?\d+)?) \((?:\d+(?:\.\d)?s|\d+m \d+s)\)/g, ' · $1')
    .replace(/Startup timing: (\S+) \{[^}]+\}/g, 'Startup timing: $1 {<timing>}');
}

function normalizeCaptureString(value) {
  const trimmed = value.trim();
  if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object') return JSON.stringify(normalizeCaptureValue(parsed));
    } catch { /* fall through to line/text normalization */ }
  }
  if (value.includes('\n')) {
    return value.split('\n').map(line => {
      const t = line.trim();
      if (t.startsWith('{') && t.endsWith('}')) {
        try {
          const parsed = JSON.parse(t);
          if (parsed && typeof parsed === 'object') return JSON.stringify(normalizeCaptureValue(parsed));
        } catch { /* plain text line */ }
      }
      return normalizeCaptureText(line);
    }).join('\n');
  }
  return normalizeCaptureText(value);
}

const VOLATILE_PID_KEYS = new Set(['pid', 'launcherPid', 'ownerWaitPid']);
const VOLATILE_MS_KEYS = new Set(['leaseRenewedAt', 'leaseExpiresAt', 'ownerAttachedAt', 'ownerDetachedAt', 'expiresAt']);
const VOLATILE_SEC_KEYS = new Set(['expiresInSec', 'leaseRemainingSec']);
const VOLATILE_HASH_KEYS = new Set(['snapshotHash', 'renderedHash']);
const CAPTURE_JOB_KEYS = [
  'id', 'workspaceRoot', 'sessionId', 'dispatchSessionId', 'ownerId', 'retiredOwnerIds', 'threadId',
  'agentName', 'status', 'dispatchNonce', 'sandbox', 'turnEnded', 'recovered',
  'errorMessage', 'interruptionConfirmed', 'interruptionReason', 'completedAt',
  'updatedAt', 'selectedModel', 'selectedEffort', 'pendingQuestion', 'recovery', 'result',
];
const CAPTURE_REQUEST_KEYS = ['cwd', 'model', 'effort', 'backend', 'turnSandbox', 'sandbox', 'serviceTier', 'permissionPolicy'];
const CAPTURE_QUESTION_KEYS = ['id', 'kind', 'text', 'options', 'answer'];
const STATUS_JOB_CONTRACT_KEYS = ['id', 'workspaceRoot', 'sessionId', 'dispatchSessionId', 'ownerId', 'dispatchNonce', 'sandbox', 'agentName', 'request'];

function trimStatusJob(job) {
  if (!job || typeof job !== 'object') return job;
  const out = {};
  for (const field of CAPTURE_JOB_KEYS) {
    if (field in job) out[field] = field === 'pendingQuestion' && job[field] && typeof job[field] === 'object'
      ? Object.fromEntries(CAPTURE_QUESTION_KEYS.filter(k => k in job[field]).map(k => [k, job[field][k]]))
      : job[field];
  }
  if (job.request && typeof job.request === 'object') {
    out.request = Object.fromEntries(CAPTURE_REQUEST_KEYS.filter(k => k in job.request).map(k => [k, job.request[k]]));
  }
  return out;
}

function trimStatusStdout(stdout) {
  if (typeof stdout !== 'string') return stdout;
  let parsed;
  try { parsed = JSON.parse(stdout); } catch { return stdout; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return stdout;
  const out = {};
  if ('job' in parsed) out.job = trimStatusJob(parsed.job);
  if ('recovery' in parsed) out.recovery = parsed.recovery;
  if ('running' in parsed) out.running = (parsed.running || []).map(trimStatusJob);
  if ('latestFinished' in parsed) out.latestFinished = trimStatusJob(parsed.latestFinished);
  if ('recent' in parsed) out.recent = (parsed.recent || []).map(trimStatusJob);
  return JSON.stringify(out) + '\n';
}

function trimCaptureProcess(proc) {
  if (proc?.kind === 'run' && proc?.request?.argv?.[2] === 'status' && typeof proc?.value?.stdout === 'string') {
    return { ...proc, value: { ...proc.value, stdout: trimStatusStdout(proc.value.stdout) } };
  }
  return proc;
}

function formatCaptures(list) {
  const arr = items => items.length ? `[\n${items.map(v => `      ${JSON.stringify(v)}`).join(',\n')}\n    ]` : '[]';
  const body = list.map(({ behavior, events, processes, notices, store }) => [
    '  {',
    `    "behavior": ${JSON.stringify(behavior)},`,
    `    "events": ${arr(events)},`,
    `    "processes": ${arr(processes)},`,
    `    "notices": ${arr(notices)},`,
    `    "store": ${JSON.stringify(store)}`,
    '  }',
  ].join('\n')).join(',\n');
  return `// Generated by native-integration.mjs from the real companion + fake Codex. Do not hand-edit.\nexport const captures = [\n${body}\n];\n`;
}

function coalesceChunks(chunks) {
  const out = [];
  for (const chunk of chunks) {
    if (out.length && out.at(-1).stream === chunk.stream) out.at(-1).text += chunk.text;
    else out.push({ ...chunk });
  }
  return out;
}

function coalesceTimeline(timeline) {
  const out = [];
  for (const step of timeline) {
    if (step.chunk && out.length && out.at(-1).chunk && out.at(-1).chunk.stream === step.chunk.stream) {
      out.at(-1).chunk = { ...out.at(-1).chunk, text: out.at(-1).chunk.text + step.chunk.text };
    } else {
      out.push(step.chunk ? { chunk: { ...step.chunk } } : { ...step });
    }
  }
  return out;
}

function normalizeStatusJob(job) {
  if (!job || typeof job !== 'object') return job;
  const out = {};
  for (const field of STATUS_JOB_CONTRACT_KEYS) {
    if (field in job) out[field] = normalizeCaptureValue(job[field], field);
  }
  return out;
}

function normalizeStatusStdout(stdout) {
  if (typeof stdout !== 'string') return stdout;
  let parsed;
  try { parsed = JSON.parse(stdout); } catch { return normalizeCaptureString(stdout); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return normalizeCaptureValue(parsed);
  const out = {};
  for (const [k, v] of Object.entries(parsed)) {
    if (k === 'job') out[k] = normalizeStatusJob(v);
    else if (k === 'running' || k === 'latestFinished' || k === 'recent') continue;
    else out[k] = normalizeCaptureValue(v, k);
  }
  if ('running' in parsed || 'latestFinished' in parsed || 'recent' in parsed) {
    // Live status polls race with concurrently finishing tasks across running/latestFinished.
    const seen = new Set();
    const jobs = [];
    for (const item of [...(parsed.running || []), ...(parsed.latestFinished ? [parsed.latestFinished] : []), ...(parsed.recent || [])]) {
      if (!item || typeof item !== 'object') continue;
      const key = item.id || JSON.stringify(item);
      if (seen.has(key)) continue;
      seen.add(key);
      jobs.push(normalizeStatusJob(item));
    }
    out.jobs = jobs;
  }
  return JSON.stringify(out);
}

function normalizeCaptureProcess(proc) {
  const normalized = normalizeCaptureValue(proc);
  if (proc?.kind === 'run' && proc?.request?.argv?.[2] === 'status' && proc?.value && typeof proc.value.stdout === 'string') {
    normalized.value = { ...normalized.value, stdout: normalizeStatusStdout(proc.value.stdout) };
  }
  return normalized;
}

function normalizeCaptureValue(value, key = null) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    if ((key === 'elapsed' || key === 'duration') && /^\d+[smh]/.test(value)) return '<dur>';
    if (VOLATILE_HASH_KEYS.has(key) && /^[0-9a-f]{64}$/.test(value)) return '<hash>';
    return normalizeCaptureString(value);
  }
  if (typeof value === 'number') {
    if (VOLATILE_PID_KEYS.has(key)) return '<pid>';
    if (VOLATILE_MS_KEYS.has(key)) return '<ms>';
    if (VOLATILE_SEC_KEYS.has(key)) return '<sec>';
    return value;
  }
  if (Array.isArray(value)) {
    if (key === 'chunks') return coalesceChunks(value).map(item => normalizeCaptureValue(item));
    if (key === 'timeline') return coalesceTimeline(value).map(item => normalizeCaptureValue(item));
    if (key === 'progressPreview') return '<progressPreview>';
    return value.map(item => normalizeCaptureValue(item));
  }
  if (typeof value === 'object') {
    if (key === 'startupTimings') return Object.keys(value).length ? '<startupTimings>' : {};
    if (key === 'activityCursors') {
      const normalized = {};
      for (const [cursorKey, cursorVal] of Object.entries(value)) {
        normalized[/^[0-9a-f]{64}$/.test(cursorKey) ? '<ownerHash>' : cursorKey] = cursorVal;
      }
      return normalized;
    }
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (k === 'phase' && value.status === 'running' && (v === 'starting' || v === 'running')) {
        out[k] = '<activePhase>';
      } else {
        out[k] = normalizeCaptureValue(v, k);
      }
    }
    return out;
  }
  return value;
}

function normalizeCapture(capture) {
  return {
    ...normalizeCaptureValue({ ...capture, processes: undefined }),
    processes: (capture.processes || []).map(normalizeCaptureProcess),
  };
}

async function replayCaptures() {
  const filtered = process.execArgv.some(arg => /^(?:--test-(?:name-pattern|skip-pattern)(?:=|$)|--test-only$)/.test(arg));
  if (filtered) {
    assert.notEqual(process.env.UPDATE_NATIVE_CAPTURES, '1', 'Updating native captures requires an unfiltered run');
    console.log('Filtered native run: capture replay and drift comparison require the full suite.');
    return;
  }

  const scenarios = captures.map(({ behavior, events }) => {
    const prompt = events.find(event => event.input?.prompt)?.input.prompt;
    return [behavior, prompt?.match(/^DUET: --[\w-]+/)?.[0] ?? prompt ?? events[0]?.event];
  });
  assert.deepEqual(scenarios, [
    ['slow-recovery-task', 'Perform the first fake assignment.'],
    ['parent-question-sequence', 'Ask the fake parent a question.'],
    ['interruptible-slow-task', 'Run until stopped.'],
    ['review-ok', 'Dispatch exactly once.'],
  ], 'Full native run must capture each replay scenario once in replay order');

  const source = formatCaptures(captures);
  const root = fs.mkdtempSync(path.join(suiteRoot, 'native-replay-'));
  try {
    const copy = `${root}/plugins/codex`;
    fs.mkdirSync(`${copy}/.claude-plugin`, { recursive: true });
    fs.mkdirSync(`${copy}/tests`);
    fs.copyFileSync(`${plugin}/.claude-plugin/plugin.json`, `${copy}/.claude-plugin/plugin.json`);
    fs.cpSync(`${plugin}/types`, `${copy}/types`, { recursive: true });
    fs.cpSync(`${plugin}/hooks`, `${copy}/hooks`, { recursive: true });
    fs.cpSync(`${plugin}/scripts/lib`, `${copy}/scripts/lib`, { recursive: true });
    fs.copyFileSync(`${plugin}/tests/native-agent.test.ts`, `${copy}/tests/native-agent.test.ts`);
    fs.writeFileSync(`${copy}/tests/native-captures.mjs`, source);
    // Replay the fresh captures through Claude's hook engine before updating
    // or comparing against the committed capture artifact.
    const replay = spawnSync('claude', ['plugin', 'test', copy], { encoding: 'utf8', timeout: 60000 });
    assert.equal(replay.status, 0, replay.error?.message || `${replay.stdout}\n${replay.stderr}`);
    const committedUrl = new URL('./native-captures.mjs', import.meta.url);
    if (process.env.UPDATE_NATIVE_CAPTURES === '1') {
      fs.writeFileSync(committedUrl, source);
    } else {
      const { captures: committed } = await import(`${committedUrl.href}?check=${Date.now()}`);
      const driftMessage = 'Committed plugins/codex/tests/native-captures.mjs drifted from fresh captures. Rerun with UPDATE_NATIVE_CAPTURES=1 npm run test:native to update it.';
      assert.equal(captures.length, committed.length, driftMessage);
      for (let index = 0; index < captures.length; index++) {
        assert.deepEqual(
          normalizeCapture(captures[index]),
          normalizeCapture(committed[index]),
          `Capture ${index + 1} (${captures[index].behavior}): ${driftMessage}`
        );
      }
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

async function cleanupFixtures() {
  // Only processes registered by our isolated runtimes; never user jobs.
  for (const root of roots) {
    const directory = `${root}/processes`;
    const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { if (e.code === 'ESRCH') return false; throw e; } };
    const survivors = () => (fs.existsSync(directory) ? fs.readdirSync(directory) : [])
      .map(name => JSON.parse(fs.readFileSync(`${directory}/${name}`, 'utf8'))).filter(record => !record.exited && alive(record.pid));
    for (const signal of ['SIGTERM', 'SIGKILL']) {
      const deadline = Date.now() + 1000;
      do {
        const pending = survivors();
        if (!pending.length) break;
        for (const record of pending) {
          try { process.kill(record.pid, signal); } catch (e) { if (e.code !== 'ESRCH') throw e; }
        }
        await delay(25);
      } while (Date.now() < deadline);
    }
    assert.deepEqual(survivors().map(record => record.pid), [], 'No fixture-owned process may survive teardown');
  }
}

after(async () => {
  try { await replayCaptures(); }
  finally {
    try { await cleanupFixtures(); }
    finally { fs.rmSync(cacheRoot, { recursive: true, force: true }); }
  }
});
