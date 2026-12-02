import test from 'node:test';
import assert from 'node:assert/strict';
import { register, reportMarkdown } from '../plugins/codex/hooks/native-agent.mjs';
import { COMMAND_OPTIONS } from '../plugins/codex/scripts/lib/command-options.mjs';
import { mapPermissionPolicy } from '../plugins/codex/scripts/lib/permission-policy.mjs';
import { isC2Report } from '../plugins/codex/scripts/lib/report-delivery.mjs';

const native = 'fugato:codex-native', gemini = 'fugato:gemini-native', key = 'native:v2:S:a';
const flag = (argv, name) => argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined;
const ok = value => ({ exitCode: 0, stdout: JSON.stringify(value), stderr: '' });
const noop = async e => e;
// Node 18 has no Promise.withResolvers.
const defer = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
function supported(t, command, name) {
  const options = COMMAND_OPTIONS[command];
  if ([...options.valueOptions, ...(options.internalValueOptions || [])].includes(name)) return;
  options.valueOptions.push(name);
  t.after(() => options.valueOptions.splice(options.valueOptions.indexOf(name), 1));
}

// Each registration has fresh in-process hooks over the same serialized host
// store. The runner tracks task intent, owner, question and thread separately.
function host() {
  const records = new Map(), jobs = new Map(), calls = [], timers = new Map();
  const row = { id: 'a', type: native, name: 'Ada', status: 'running' };
  let hooks, serial = 0, time = 10000;
  const timer = (ms, fn) => {
    timers.set(ms, fn);
    return { cancel() { if (timers.get(ms) === fn) timers.delete(ms); } };
  };
  const h = {
    row, jobs, calls, timers,
    state: () => structuredClone(records.get(key)),
    advance: ms => { time += ms; },
    requests: verb => calls.filter(c => c.argv[2] === verb),
    report(job) {
      return { status: job.pendingQuestion ? 'needs_answer' : job.status, jobId: job.id,
        worker: 'Ada', summary: 'Report', next: null, details: `fugato result '${job.id}' --details`,
        ...(job.pendingQuestion ? { question: job.pendingQuestion } : {}) };
    },
    launch(request) {
      const { argv } = request;
      const id = 'task-' + (jobs.size + 1);
      const job = { id, sessionId: 'S', dispatchSessionId: 'S', dispatchNonce: flag(argv, '--dispatch-nonce'),
        ownerId: flag(argv, '--owner') || 'owner-' + id, threadId: flag(argv, '--thread') || 'thread-' + id,
        agentName: 'Ada', status: 'completed', request: { sandbox: flag(argv, '--turn-sandbox') || flag(argv, '--sandbox'),
          ...(row.type === gemini ? { backend: 'antigravity' } : {}) } };
      jobs.set(id, job);
      return h.report(job);
    },
    run(argv) {
      if (argv[1] === '-p') return { exitCode: 0, stdout: '/host/node' };
      if (argv[2] === 'status') {
        if (!argv.includes('--all')) return ok({ job: jobs.get(argv[3]) });
        return ok({ running: [...jobs.values()], latestFinished: null, recent: [] });
      }
      if (argv[2] === 'result') return ok(h.report(jobs.get(argv[3])));
      if (argv[2] === 'cancel') return ok({ jobId: argv[3], status: 'cancelled', confirmation: 'unconfirmed' });
      if (argv[2] === 'forum') return ok({});
      throw new Error('Unexpected run ' + argv[2]);
    },
    spawn(request) {
      const { argv } = request;
      if (argv[2] === 'task') return h.launch(request);
      if (['answer', 'wait', 'result'].includes(argv[2])) return h.report(jobs.get(argv[3]));
      throw new Error('Unexpected spawn ' + argv[2]);
    },
    reload() {
      hooks = new Map();
      register((event, matcher, fn) => {
        if (typeof matcher === 'function') fn = matcher;
        hooks.set(event, fn);
        return { catch() {} };
      });
    },
    async invoke(event, input, next = noop) { return hooks.get(event)(h.$, input, next); },
    async spawnAgent(type = native, mode = 'default', resume = false) {
      if (type) row.type = type;
      return h.invoke('agent.spawn', { tool_use_id: 'use-' + ++serial,
        ...(type ? { subagentType: type } : {}), ...(resume ? { resume: { agentId: 'a' } } : {}),
        permissionMode: mode, name: row.name }, async () => ({ agentId: 'a' }));
    },
    async start(turnId, text) { await h.invoke('turn.start', { agentId: 'a', turnId, text }); },
    async step(turnId) {
      const stream = await h.invoke('turn.step', { agentId: 'a', turnId, index: 0 }, async function* () {
        assert.fail('Unexpected model call');
      });
      let chunk;
      do { chunk = await stream.next(); } while (!chunk.done);
      return JSON.parse(chunk.value.answer);
    },
    async turn(turnId, text = 'Continue') { await h.start(turnId, text); return h.step(turnId); },
    async stop(turnId) { return h.invoke('turn.complete', { agentId: 'a', turnId, isAborted: true }); },
    async feedback(report) {
      return h.invoke('classic.SubagentStop', { agent_id: 'a', session_id: 'S', stop_hook_active: false,
        last_assistant_message: JSON.stringify(report) }, () => ({ block: 'Verify again' }));
    },
    async send(text, inbox) {
      return h.invoke('session.send', { to: 'Ada', text }, e => { inbox.push(e.text); return { isDelivered: true }; });
    }
  };
  h.$ = {
    plugin: { root: '/plugin' }, clock: { now: async () => time, every: timer, after: timer },
    session: { id: async () => 'S', root: async () => '/repo', cwd: async () => '/repo', append: async () => ({}) },
    env: { get: async () => undefined }, settings: { read: async () => ({}) }, agent: { list: async () => [row] },
    fs: { stat: async path => ({ kind: 'dir', realPath: path }) }, ui: { invalidate() {}, log() {} },
    store: { get: async k => structuredClone(records.get(k)), keys: async () => [...records.keys()],
      set: async (k, v) => records.set(k, structuredClone(v)), delete: async k => records.delete(k) },
    process: {
      async run(argv, init) { calls.push({ kind: 'run', argv, init, time }); return h.run(argv, init); },
      spawn(request) {
        calls.push({ kind: 'spawn', ...request, time });
        const response = h.spawn(request);
        const stream = (async function* () {
          yield { stream: 'stdout', text: JSON.stringify(await response) + '\n' };
        })();
        return Object.assign(stream, { result: Promise.resolve({ code: 0 }) });
      }
    }
  };
  h.reload();
  return h;
}

for (const role of ['reviewer', 'investigator', 'implementer']) {
  for (const typed of [true, false]) {
    test(`NATIVE-1/3 reload restores ${role} on ${typed ? 'typed' : 'untyped'} resume`, async () => {
      const h = host(), type = 'fugato:codex-' + role;
      await h.spawnAgent(type);
      h.reload();
      assert.equal((await h.turn('lost')).blockers[0].code, 'native_binding_unavailable');
      // Old bindings could have persisted the type alone.
      const old = h.state(); delete old.preset; await h.$.store.set(key, old);
      for (const mode of ['default', 'plan', 'default']) {
        h.reload();
        await h.spawnAgent(typed ? type : null, mode, true);
        assert.equal((await h.turn('t' + h.requests('task').length)).status, 'completed');
        const { argv, input } = h.requests('task').at(-1);
        assert.equal(flag(argv, '--agent-type'), type);
        assert.equal(flag(argv, '--claude-permission-mode'), mode);
        assert.ok(flag(argv, '--sandbox'));
        assert.equal(flag(argv, '--turn-sandbox') || flag(argv, '--sandbox'),
          role === 'implementer' && mode !== 'plan' ? 'workspace-write' : 'read-only');
        assert.match(input, new RegExp('^Codex ' + role + ' role:'));
      }
    });
  }
}

test('NATIVE-3 untyped plan resume of a completed writable implementer', async () => {
  const h = host();
  await h.spawnAgent('fugato:codex-implementer');
  await h.turn('first');
  h.reload();
  await h.spawnAgent(null, 'plan', true);
  await h.turn('second');
  const { argv } = h.requests('task').at(-1);
  assert.equal(flag(argv, '--claude-permission-mode'), 'plan');
  assert.equal(flag(argv, '--turn-sandbox') || flag(argv, '--sandbox'), 'read-only');
  assert.equal(flag(argv, '--thread'), 'thread-task-1');
});

test('NATIVE-4 plan uses a temporary restriction alongside the implementer ceiling', async t => {
  supported(t, 'task', 'turn-sandbox');
  const h = host(), type = 'fugato:codex-implementer';
  let inherited;
  for (const mode of ['plan', 'default']) {
    await h.spawnAgent(type, mode, !!inherited);
    assert.equal((await h.turn(mode)).status, 'completed');
    const { argv } = h.requests('task').at(-1);
    assert.equal(flag(argv, '--sandbox'), 'workspace-write');
    assert.equal(flag(argv, '--turn-sandbox'), mode === 'plan' ? 'read-only' : undefined);
    const policy = mapPermissionPolicy({ mode, explicitSandbox: inherited || flag(argv, '--sandbox') });
    inherited = policy.explicitSandbox;
    assert.equal(policy.sandbox, mode === 'plan' ? 'read-only' : 'workspace-write');
  }
  const caller = host();
  await caller.spawnAgent(native, 'plan');
  await caller.turn('caller', 'DUET: --sandbox read-only\nKeep this ceiling');
  assert.equal(flag(caller.requests('task')[0].argv, '--sandbox'), 'read-only');
});

const question = id => ({ id, text: 'Choose a color', options: ['Blue'], kind: 'question', expiresInSec: 60 });
function parked(h) {
  h.report = job => ({ status: 'needs_answer', jobId: job.id, worker: 'Ada', summary: 'Choose',
    next: null, details: null, question: job.pendingQuestion ||= question('q1') });
  const launch = h.launch;
  h.launch = request => { const report = launch(request); h.jobs.get(report.jobId).status = 'running'; return report; };
}
test('NATIVE-2 fresh recycled id starts a new reviewer job even after a reload', async () => {
  for (const pending of [true, false]) {
    const h = host();
    if (pending) parked(h);
    await h.spawnAgent('fugato:codex-implementer');
    await h.turn('old');
    h.reload();
    await h.spawnAgent('fugato:codex-reviewer');
    const result = await h.turn('new', 'Review');
    assert.equal(result.jobId, 'task-2');
    const request = h.requests('task').at(-1);
    assert.ok(request.argv.includes('--fresh'));
    assert.equal(flag(request.argv, '--sandbox'), 'read-only');
    assert.match(request.input, /^Codex reviewer role:/);
    assert.equal(h.requests('answer').length, 0);
  }
});

test('NATIVE-2 refused fresh admission on a reused agent id never leaves the predecessor binding usable on retry', async () => {
  const guardKey = 'native:binding-failed:v1:S:a';
  for (const code of ['native_capacity', 'native_message_too_large', 'native_binding_gone']) {
    for (const pending of [false, true]) {
      const h = host();
      if (pending) parked(h);
      await h.spawnAgent('fugato:codex-implementer');
      await h.turn('old');
      const predecessor = h.state();
      assert.equal(predecessor.jobId, 'task-1');
      const fillerKeys = [];
      if (code === 'native_capacity') {
        // Fill the store budget with active unrelated bindings so fresh admission
        // fails closed with native_capacity.
        for (let i = 0; i < 4; i++) {
          const fk = `native:v2:S:active-${i}`;
          fillerKeys.push(fk);
          await h.$.store.set(fk, { v: 2, type: native, session: 'S', agentId: `active-${i}`, status: 'running',
            pad: 'p'.repeat(140000) });
        }
      }
      h.reload();
      await h.spawnAgent('fugato:codex-reviewer');
      let brief = 'Review the replacement task.';
      if (code === 'native_message_too_large') brief = 'x'.repeat(65537);
      if (code === 'native_binding_gone') {
        h.reload();
        const originalKeys = h.$.store.keys;
        h.$.store.keys = async () => {
          // Simulate the durable spawn guard disappearing during admission prune
          // after turn.start already observed it as a fresh generation.
          await h.$.store.delete(guardKey);
          h.$.store.keys = originalKeys;
          return originalKeys();
        };
      }
      await h.start('refused', brief);
      const refusal = await h.step('refused');
      assert.equal(refusal.status, 'blocked', `${code} (pending=${pending})`);
      assert.equal(refusal.blockers[0].code, code, `${code} (pending=${pending})`);
      assert.equal(h.state(), undefined, `${code} must clear predecessor binding`);
      assert.equal(await h.$.store.get(guardKey), undefined);
      assert.equal(h.requests('task').length, 1);
      assert.equal(h.requests('answer').length, 0);

      for (const fk of fillerKeys) await h.$.store.delete(fk);

      // Same-module retry, post-reload retry, and resumed retry without a new
      // fresh spawn must all fail closed instead of using the predecessor.
      const sameModuleRetry = await h.turn('retry-same', 'Blue');
      assert.equal(sameModuleRetry.status, 'blocked');
      assert.equal(sameModuleRetry.blockers[0].code, 'native_binding_gone');
      h.reload();
      const postReloadRetry = await h.turn('retry-reload', 'Blue');
      assert.equal(postReloadRetry.status, 'blocked');
      assert.equal(postReloadRetry.blockers[0].code, 'native_binding_gone');
      h.reload();
      await h.spawnAgent('fugato:codex-reviewer', 'default', true);
      const resumedRetry = await h.turn('retry-resume', 'Blue');
      assert.equal(resumedRetry.status, 'blocked');
      assert.equal(resumedRetry.blockers[0].code, 'native_binding_gone');
      assert.equal(h.requests('task').length, 1);
      assert.equal(h.requests('answer').length, 0);

      // Only an explicit new fresh spawn starts a brand-new read-only reviewer job.
      h.reload();
      await h.spawnAgent('fugato:codex-reviewer');
      const replacement = await h.turn('replacement', 'Review the replacement task.');
      assert.equal(replacement.jobId, 'task-2');
      assert.notEqual(h.state().threadId, predecessor.threadId);
      const req = h.requests('task').at(-1);
      assert.ok(req.argv.includes('--fresh'));
      assert.equal(flag(req.argv, '--sandbox'), 'read-only');
      assert.match(req.input, /^Codex reviewer role:/);
      assert.equal(h.requests('answer').length, 0);
    }
  }
});

test('BRIDGE-1 two pending answers keep the first displayed question across the host queue and reload', async () => {
  const h = host(), inbox = [];
  parked(h);
  await h.spawnAgent(); await h.turn('ask');
  h.row.status = 'idle';
  await Promise.all([h.send('Blue', inbox), h.send('Blue', inbox)]);
  const spawn = h.spawn;
  h.spawn = request => {
    if (request.argv[2] === 'answer') h.jobs.get('task-1').pendingQuestion = question('q2');
    return spawn(request);
  };
  const receive = (turn, text) => h.turn(turn, 'The coordinator sent a message while you were working:\n' + text +
    '\n\nAddress this before completing your current task.');
  assert.equal((await receive('answer', inbox.shift())).question.id, 'q2');
  h.reload();
  assert.equal((await receive('stale', inbox.shift())).question.id, 'q2');
  assert.deepEqual(h.requests('answer').map(r => [flag(r.argv, '--question'), r.input]), [['q1', 'Blue']]);
});

test('BRIDGE-1 a deferred steer cannot answer the question displayed before its delivery', async () => {
  const h = host(), inbox = [];
  await h.spawnAgent(); await h.turn('start');
  const run = h.run;
  h.run = argv => argv[2] === 'steer' ? ok({ jobId: 'task-1', status: 'deferred', fallback: true,
    deliveryId: flag(argv, '--delivery-id') }) : run(argv);
  await h.send('Blue', inbox);
  const job = h.jobs.get('task-1');
  job.status = 'running'; job.pendingQuestion = question('q1');
  await h.$.store.set(key, { ...h.state(), status: 'needs_answer', questionId: 'q1', answer: h.report(job) });
  h.reload();
  assert.equal((await h.turn('delivery', inbox.shift())).question.id, 'q1');
  assert.equal(h.requests('answer').length, 0);
});

test('NATIVE-5 a stop with known ownership movement performs no cancellation', async () => {
  const h = host();
  await h.spawnAgent(); await h.turn('t');
  Object.assign(h.jobs.get('task-1'), { sessionId: 'adopter', ownerId: 'new' });
  await h.stop('t');
  assert.equal(h.requests('cancel').length, 0);
});

test('NATIVE-5 cancellation carries the expected owner and session and honors atomic refusal', async t => {
  supported(t, 'cancel', 'owner');
  const h = host();
  await h.spawnAgent(); await h.turn('t');
  h.jobs.get('task-1').status = 'running';
  const run = h.run;
  h.run = argv => argv[2] === 'cancel' ? { ...ok({ status: 'ownership_moved' }), exitCode: 2 } : run(argv);
  await h.stop('t');
  const cancel = h.requests('cancel')[0];
  assert.equal(flag(cancel.argv, '--owner'), 'owner-task-1');
  assert.equal(flag(cancel.argv, '--session'), 'S');
  assert.deepEqual(h.calls.slice(h.calls.indexOf(cancel) + 1), []);
  assert.equal(h.state().cancellation, undefined);
});

test('NATIVE-6 predecessor progress cannot replace new Gemini follow-up handles', async () => {
  const h = host();
  await h.spawnAgent(gemini); await h.turn('t1');
  const run = h.run, entered = defer(), release = defer(), progressGate = defer(), newJob = defer();
  let oldReads = 0;
  h.run = async argv => {
    if (argv[2] === 'status' && argv[3] === 'task-1') {
      if (++oldReads === 1) { entered.resolve(); await release.promise; }
      else await progressGate.promise;
    }
    if (argv[2] === 'status' && argv[3] === 'task-2') newJob.resolve();
    return run(argv);
  };
  const follow = h.turn('t2');
  await entered.promise;
  const early = h.timers.get(1500)();
  await new Promise(resolve => setImmediate(resolve));
  release.resolve();
  await newJob.promise;
  await new Promise(resolve => setImmediate(resolve));
  progressGate.resolve(); await early;
  const result = await follow;
  assert.equal(result.status, 'completed');
  assert.equal(result.jobId, 'task-2');
  assert.equal(h.state().jobId, 'task-2');
  assert.equal(h.state().intent.nonce, 'S:a:t2');
});

test('NATIVE-7 interrupted turns suppress new and already-pending stop feedback', async () => {
  for (const late of [false, true]) {
    const h = host();
    await h.spawnAgent();
    const report = await h.turn('t');
    const interrupt = () => Object.assign(h.jobs.get(report.jobId), { status: 'cancelled', interruptionConfirmed: true });
    if (!late) interrupt();
    const observed = await h.feedback(report);
    if (!late) assert.equal(observed.block, undefined);
    else { assert.ok(observed.block); interrupt(); }
    await h.step('t');
    assert.equal(h.requests('task').length, 1);
    assert.equal((await h.turn('parent', 'Explicit follow-up')).jobId, 'task-2');
  }
});

test('NATIVE-8 projected turnEnded resolves failed Gemini and Codex feedback paths', async () => {
  for (const type of [gemini, native]) {
    const h = host();
    await h.spawnAgent(type);
    const report = await h.turn('t');
    const job = h.jobs.get(report.jobId);
    Object.assign(job, { status: 'failed', turnEnded: true });
    if (type === gemini) assert.equal((await h.turn('follow')).jobId, 'task-2');
    else {
      assert.ok((await h.feedback(report)).block);
      assert.equal((await h.step('t')).jobId, 'task-2');
    }
  }
});

test('NATIVE-9 owner stop budgets interruption before slow roundtable bookkeeping', async () => {
  const h = host();
  await h.spawnAgent(); await h.turn('t');
  const job = h.jobs.get('task-1'); job.status = 'running';
  await h.$.store.set(key, { ...h.state(), roundtable: { roomId: 'rt-abc-def', persona: 'critic' } });
  h.reload();
  const run = h.run;
  h.run = (argv, init) => {
    if (argv[1] === '-p') h.advance(Math.min(5100, init.timeoutMs));
    if (argv[2] === 'forum') h.advance(Math.min(900, init.timeoutMs));
    return run(argv, init);
  };
  await h.stop('t');
  const cancel = h.requests('cancel')[0], forum = h.requests('forum')[0];
  assert.ok(cancel);
  assert.ok(cancel.time < 14500);
  assert.ok(forum && h.calls.indexOf(cancel) < h.calls.indexOf(forum));
});

test('NATIVE-10/MISC-12 restore only the start context of a definitely unlaunched task', async () => {
  for (const ambiguous of [false, true]) {
    const h = host();
    await h.spawnAgent();
    await h.invoke('classic.SubagentStart', { agent_id: 'a', session_id: 'S', agent_type: native },
      () => ({ additionalContext: ['Required startup context'] }));
    const spawn = h.spawn;
    h.spawn = request => {
      if (ambiguous) return Promise.reject(new Error('Lost pipe'));
      throw new Error('spawn refused');
    };
    assert.equal((await h.turn('t')).status, 'blocked');
    h.spawn = spawn; h.reload();
    if (ambiguous) {
      assert.equal((await h.turn('retry')).status, 'blocked');
      assert.equal(h.requests('task').length, 1);
    } else {
      assert.equal((await h.turn('retry')).status, 'completed');
      assert.match(h.requests('task').at(-1).input, /Required startup context/);
      await h.turn('again');
      assert.doesNotMatch(h.requests('task').at(-1).input, /Required startup context/);
    }
  }
});

test('NATIVE-11 failed, claimed and omitted checks cannot establish a pass', () => {
  const report = { status: 'completed', worker: 'Ada', jobId: 'task-1', summary: 'Done', next: null, details: null,
    checks: { ran: ['npm test: exit 1, failed'], claimed: ['manual check'], omitted: 3, failed: 1 } };
  const card = JSON.stringify(reportMarkdown({ text: JSON.stringify(report) }, { viewport: { columns: 100 } }));
  assert.match(card, /1 captured/); assert.match(card, /1 failed/); assert.doesNotMatch(card, /passed/);
});

test('NATIVE-12 release only the reservation token of a denied pre-spawn Agent call', async () => {
  const h = host(), run = h.run;
  const names = new Map();
  h.run = argv => {
    if (argv[2] !== 'reserve-name') return run(argv);
    const token = flag(argv, '--release-token');
    if (token) { assert.ok(names.delete(token)); return ok({ released: true }); }
    const name = names.size ? 'Turing' : 'Ada'; names.set('token-' + name, name); return ok({ name, token: 'token-' + name });
  };
  const call = (id, next) => h.invoke('tool.call', { tool: 'Agent', tool_use_id: id, name: 'Ada', subagent_type: native }, next);
  assert.deepEqual(await call('deny', () => ({ deny: 'denied' })), { deny: 'denied' });
  h.reload();
  let selected;
  await call('retry', e => { selected = e.name; return { result: {} }; });
  assert.equal(selected, 'Ada');
  assert.deepEqual([...names.values()], ['Ada']);
  assert.equal(h.requests('reserve-name').filter(r => r.argv.includes('--release-token')).length, 1);
});

test('NATIVE-13 native next fits the final 2000-byte UTF-8 compact report', async () => {
  const h = host(), basic = h.report;
  h.report = job => {
    const report = { ...basic(job), changedFiles: ['src/' + '界'.repeat(225), 'lib/' + 'é'.repeat(230), 'test/file'] };
    const { summary, ...envelope } = report;
    report.changedFiles[2] += 'x'.repeat(1996 - Buffer.byteLength(JSON.stringify(envelope)));
    assert.ok(isC2Report(report));
    return report;
  };
  await h.spawnAgent();
  const report = await h.turn('t');
  assert.ok(isC2Report(report));
  assert.equal(report.next, 'SendMessage to Ada to continue');
  assert.equal(report.changedFiles.length + report.changedFilesOmitted, 3);
});

test('NATIVE-14 quoted Windows drive and UNC paths reach stat with original separators', async () => {
  for (const cwd of [String.raw`C:\work tree\pkg`, String.raw`\\server\share\work tree`]) {
    const h = host(), paths = [];
    h.$.fs.stat = async path => { paths.push(path); return { kind: 'dir', realPath: path }; };
    h.$.session.cwd = async () => 'C:\\base';
    await h.spawnAgent(); await h.turn('t', `DUET: --cwd "${cwd}"\nWork here`);
    assert.equal(paths.at(-1), cwd);
    assert.equal(h.requests('task')[0].cwd, cwd);
  }
});

test('nonce recovery recognizes an adopted dispatch as present during a rejected-launch lookup', async () => {
  const h = host(); await h.spawnAgent();
  const launch = h.launch;
  h.$.process.spawn = request => {
    const { jobId } = launch(request);
    Object.assign(h.jobs.get(jobId), { sessionId: 'adopter', ownerId: 'replacement' });
    return Object.assign((async function* () {
      yield { stream: 'stdout', text: JSON.stringify({ status: 'error', summary: 'Lost original wait' }) };
    })(), { result: Promise.resolve({ code: 1 }) });
  };
  const report = await h.turn('t');
  assert.match(report.summary, /ownership moved/i);
  assert.equal(await h.$.store.get('native:closed:v1:S:a'), undefined);
});

test('nonce recovery refuses an unbound intent after same-session owner rotation', async () => {
  const h = host(), launch = h.launch;
  h.launch = request => {
    const report = launch(request), job = h.jobs.get(report.jobId);
    Object.assign(job, { retiredOwnerIds: [job.ownerId], ownerId: 'replacement' });
    return report;
  };
  await h.spawnAgent();
  assert.equal((await h.turn('t')).status, 'blocked');
  assert.notEqual(h.state().ownerId, 'replacement');
  assert.equal(h.requests('wait').length, 0);
});

test('dispatch intents record their owner and handle acceptance checks against it', async () => {
  // 1. Task intent records ownerId on first accepted handle, and nonce recovery
  // checks against intent.ownerId even when top-level ownerId and retiredOwnerIds are absent.
  {
    const h = host();
    await h.spawnAgent();
    const first = await h.turn('first');
    const before = h.state();
    assert.equal(before.intent.kind, 'task');
    assert.equal(before.intent.ownerId, 'owner-task-1');
    assert.equal(before.intent.ownerId, before.ownerId);

    const job = h.jobs.get(first.jobId);
    Object.assign(job, { status: 'running', ownerId: 'replacement-owner' });
    const intentOnly = { ...before, status: 'running' };
    delete intentOnly.jobId;
    delete intentOnly.ownerId;
    delete intentOnly.answeredTurn;
    delete intentOnly.answer;
    delete intentOnly.finishedAt;
    await h.$.store.set(key, intentOnly);
    h.reload();
    const recovered = await h.step('first');
    assert.equal(recovered.status, 'blocked');
    assert.match(recovered.summary, /ownership|owner/i);
    assert.equal(h.state().intent.ownerId, 'owner-task-1');
    assert.notEqual(h.state().ownerId, 'replacement-owner');
    assert.equal(h.requests('wait').length, 0);
  }

  // 2. Answer intent records ownerId at creation and handle acceptance rejects
  // a rotated owner before accepting the handle.
  {
    const h = host();
    parked(h);
    await h.spawnAgent();
    const asked = await h.turn('ask');
    assert.equal(asked.status, 'needs_answer');
    assert.equal(h.state().intent.ownerId, 'owner-task-1');

    const spawn = h.spawn;
    h.spawn = request => {
      if (request.argv[2] === 'answer') {
        const job = h.jobs.get(asked.jobId);
        job.pendingQuestion = null;
        job.status = 'completed';
        job.ownerId = 'replacement-owner';
      }
      return spawn(request);
    };
    const answered = await h.turn('reply', 'Blue');
    assert.equal(answered.status, 'blocked');
    assert.match(answered.summary, /ownership|owner/i);
    assert.equal(h.state().intent.kind, 'answer');
    assert.equal(h.state().intent.ownerId, 'owner-task-1');
    assert.notEqual(h.state().ownerId, 'replacement-owner');
    assert.equal(h.requests('wait').length, 0);
  }
});
