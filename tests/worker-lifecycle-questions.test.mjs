import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import assert from 'node:assert/strict';
import { lifecycleHarness } from './fake-codex-fixture.mjs';
import { waitForCondition } from './helpers.mjs';
import { answerableQuestion } from '../plugins/codex/scripts/lib/job-runtime.mjs';
import { resolveWorkerTarget } from '../plugins/codex/scripts/lib/worker-resolve.mjs';
const {
  fs, path, makeTempDir, resolveStateDir, run, writeJobFile, upsertJob, updateJob, readJobFile, resolveJobFile, answerQuestion, askParentQuestion, progressSnapshot, PARENT_BRIDGE_ENV, splitRawArgumentString, bridgeScript, spawnOwned, script, alive, fixture, json, direct, directError, waitUntil, job
} = await lifecycleHarness();

const storedJob = (f, id) => readJobFile(path.join(resolveStateDir(f.repo, f.env), "jobs", `${id}.json`));
function withHome(f, fn) {
  const previous = process.env.CODEX_COMPANION_HOME;
  process.env.CODEX_COMPANION_HOME = f.env.CODEX_COMPANION_HOME;
  try { return fn(); } finally { process.env.CODEX_COMPANION_HOME = previous; }
}

test("detached wait returns bounded safe progress, startup phases and confirmed cancellation", async () => {
  const f = fixture(); const launch = json(f.call("task", "--detached", "--report", "--json", "fixture work"));
  await waitUntil(() => storedJob(f, launch.jobId).startupTimings?.mcpReady);
  const snapshot = json(f.call("wait", launch.jobId, "--timeout-sec", "1", "--json", "--report"));
  assert.equal(snapshot.status, "running"); assert.ok(snapshot.headline);
  assert.equal(snapshot.completedItems.find(i => i.type === "commandExecution").exitCode, 0);
  for (const phase of ["brokerConnectSpawn", "appServerInitialize", "threadStart", "turnStart", "firstModelEvent", "firstToolCall", "mcpReady"]) assert.ok(snapshot.startupTimings[phase], phase);
  assert.doesNotMatch(JSON.stringify(snapshot), /PRIVATE_FIXTURE/);
  const cancellation = json(f.call("cancel", launch.jobId, "--json")); assert.equal(cancellation.confirmation, "confirmed");
  const result = json(f.call("wait", launch.jobId, "--json", "--report"), 1);
  assert.equal(result.status, "cancelled"); assert.equal(result.interruptionConfirmed, true);
  assert.equal(f.state().lastInterrupt.turnId, snapshot.turnId);
  assert.deepEqual(result.activity, []);
  assert.ok(result.cursor > 0);
  assert.doesNotMatch(fs.readFileSync(job(f, launch.jobId).logFile, "utf8"), /PRIVATE_FIXTURE/);
});

test("question history caps entries and answer length and retains timeout resolution", async t => {
  const cwd = makeTempDir(), id = "question-timeout", read = () => readJobFile(resolveJobFile(cwd, id));
  let now = 100000;
  t.mock.method(Date, "now", () => now);
  writeJobFile(cwd, id, { id, status: "running", ownerId: "owner", questionTimeoutSec: 1,
    questionHistory: Array.from({ length: 20 }, (_, i) => ({ id: `old-${i}`, resolution: "answered" })) });
  const answered = askParentQuestion(cwd, id, { question: "Choose scope?", options: ["Small", "Broad"], kind: "approval" });
  const asking = read().pendingQuestion;
  answerQuestion(cwd, id, asking.id, "字".repeat(2500), "owner");
  assert.equal((await answered).resolution, "answered");
  const bounded = read().questionHistory;
  assert.equal(bounded.length, 20); assert.equal(bounded[0].id, "old-1");
  assert.deepEqual(bounded.at(-1), { id: asking.id, callId: null, kind: "approval", text: "Choose scope?", options: ["Small", "Broad"],
    askedAt: new Date(now).toISOString(), answeredAt: new Date(now).toISOString(), answer: "字".repeat(2000), resolution: "answered" });
  const reply = askParentQuestion(cwd, id, { question: "Which path?", callId: "timeout-call" });
  const pending = read().pendingQuestion;
  now = pending.expiresAt;
  assert.equal((await reply).resolution, "timeout");
  assert.equal(read().pendingQuestion, null); assert.equal(read().lastQuestion.resolution, "timeout");
  assert.equal(read().questionHistory.length, 20); assert.equal(read().questionHistory.at(-1).callId, "timeout-call");
  const controller = new AbortController();
  const held = askParentQuestion(cwd, id, { question: "Keep waiting?", callId: "held-call" }, { signal: controller.signal });
  const waiting = read();
  assert.equal((await askParentQuestion(cwd, id, { question: "Another?", options: ["Later"], callId: "busy-call" })).resolution, "busy");
  assert.deepEqual(read().pendingQuestion, waiting.pendingQuestion);
  assert.equal(read().questionHistory.at(-1).resolution, "busy");
  controller.abort(); assert.equal((await held).resolution, "interrupted");
  assert.equal(read().questionHistory.at(-1).callId, "held-call");
  updateJob(cwd, id, () => ({ status: "interrupted" }));
  assert.equal((await askParentQuestion(cwd, id, { question: "Already stopped?", callId: "stopped-call" })).resolution, "interrupted");
  assert.equal(read().questionHistory.at(-1).callId, "stopped-call"); assert.equal(read().pendingQuestion, null);
  // An abandoned bridge's expired question is hidden, then reclaimed without clobbering the replacement.
  updateJob(cwd, id, () => ({ status: "running" }));
  const abandoned = askParentQuestion(cwd, id, { question: "Bridge question?", callId: "abandoned-call" });
  const expired = read().pendingQuestion;
  now = expired.expiresAt;
  assert.equal(progressSnapshot(read()).status, "running");
  assert.equal(progressSnapshot(read()).question, undefined);
  assert.throws(() => answerQuestion(cwd, id, expired.id, "Too late", "owner"));
  const replacement = askParentQuestion(cwd, id, { question: "Approve replacement?", kind: "approval" });
  const admitted = read().pendingQuestion;
  assert.notEqual(admitted.id, expired.id);
  assert.equal((await abandoned).resolution, "timeout");
  assert.deepEqual(read().pendingQuestion, admitted);
  assert.deepEqual(read().questionHistory.filter(entry => entry.id === expired.id).map(entry => entry.resolution), ["expired"]);
  answerQuestion(cwd, id, admitted.id, "deny", "owner");
  assert.equal((await replacement).resolution, "answered");
  assert.equal(read().pendingQuestion, null); assert.equal(read().phase, "running");
});

test("an answer accepted before the deadline survives a worker poll after the deadline unless stopped", async t => {
  const cwd = makeTempDir();
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  for (const stop of [null, "cancel", "abort"]) {
    const id = `deadline-${stop ?? "answered"}`, controller = new AbortController();
    writeJobFile(cwd, id, { id, status: "running", ownerId: "owner", questionTimeoutSec: 1 });
    const reply = askParentQuestion(cwd, id, { question: "Which way?" }, { signal: controller.signal });
    const pending = readJobFile(resolveJobFile(cwd, id)).pendingQuestion;
    now = pending.expiresAt - 1;
    assert.equal(answerQuestion(cwd, id, pending.id, "Use the accepted answer\nwith details", "owner").pendingQuestion.answer, "Use the accepted answer\nwith details");
    if (stop === "cancel") updateJob(cwd, id, () => ({ cancelRequested: { reason: "cancelled_by_user" } }));
    if (stop === "abort") controller.abort();
    now = pending.expiresAt + 1;
    const result = await reply;
    assert.equal(result.resolution, stop ? "interrupted" : "answered");
    if (!stop) assert.equal(result.text, "Use the accepted answer\nwith details");
    const saved = readJobFile(resolveJobFile(cwd, id));
    assert.equal(saved.pendingQuestion, null); assert.equal(saved.lastQuestion.resolution, result.resolution);
  }
});

test("per-job owners ignore ambient identity; adoption transfers the same turn and rejects the old owner", async () => {
  const f = fixture("w5-parent"); f.env.CODEX_COMPANION_OWNER_ID = "ambient-owner";
  const first = json(f.call("task", "--detached", "--json", "--lease-sec", "180", "first"));
  const second = json(f.call("task", "--detached", "--json", "second"));
  assert.notEqual(first.ownerId, second.ownerId); assert.notEqual(first.ownerId, "fixture-session"); assert.notEqual(first.ownerId, "ambient-owner");
  assert.equal(first.sessionId, "fixture-session");
  assert.equal(job(f, first.jobId).dispatchSessionId, "fixture-session");
  await waitUntil(() => storedJob(f, first.jobId).pendingQuestion);
  const initial = job(f, first.jobId).leaseExpiresAt;
  f.call("status", "--json"); f.call("result", first.jobId, "--json", "--report");
  json(f.call("wait", first.jobId, "--json"));
  json(f.call("status", first.jobId, "--owner", second.ownerId, "--json"));
  assert.equal(job(f, first.jobId).leaseExpiresAt, initial);
  const pending = json(f.call("wait", first.jobId, "--owner", first.ownerId, "--json"));
  const wrongOwner = run(process.execPath, [script, "answer", first.jobId, "--owner", "unrelated-owner", "--question", pending.question.id, "--direct", "--quiet"],
    { cwd: f.repo, env: f.env, input: "Do not deliver" });
  assert.equal(wrongOwner.status, 1);
  assert.equal(job(f, first.jobId).pendingQuestion.answer, undefined);
  const oldWait = spawnOwned(process.execPath, [script, "wait", first.jobId, "--owner", first.ownerId, "--after-question", pending.question.id, "--timeout-sec", "60", "--json"], { cwd: f.repo, env: f.env, stdio: ["ignore", "pipe", "pipe"] });
  let oldOutput = ""; oldWait.stdout.on("data", chunk => { oldOutput += chunk; });
  const oldDone = new Promise((resolve, reject) => { oldWait.on("close", resolve); oldWait.on("error", reject); });
  await waitUntil(() => storedJob(f, first.jobId).ownerAttached);
  f.env.CODEX_COMPANION_SESSION_ID = "replacement-session";
  const adopted = json(f.call("adopt", first.jobId, "--json"));
  assert.equal(adopted.status, "adopted"); assert.equal(adopted.adopted, true);
  assert.notEqual(adopted.ownerId, first.ownerId); assert.equal(adopted.sessionId, "replacement-session");
  assert.equal(job(f, first.jobId).dispatchSessionId, "fixture-session", "Adoption must not rewrite dispatch provenance");
  assert.equal(adopted.threadId, pending.threadId); assert.equal(adopted.turnId, pending.turnId);
  assert.ok(adopted.waitCommand.includes(`wait '${first.jobId}' --owner '${adopted.ownerId}'`));
  assert.equal(await oldDone, 2); assert.equal(JSON.parse(oldOutput).status, "ownership_moved");
  const initialAdopted = job(f, first.jobId).leaseExpiresAt;
  for (const cmd of ["status", "wait"]) {
    const moved = json(f.call(cmd, first.jobId, "--owner", first.ownerId, "--json"), 2);
    assert.equal(moved.status, "ownership_moved"); assert.equal(moved.ownerId, adopted.ownerId);
  }
  const rejectedAnswer = run(process.execPath, [script, "answer", first.jobId, "--owner", first.ownerId, "--question", pending.question.id, "--json"], { cwd: f.repo, env: f.env, input: "Do not deliver" });
  assert.equal(json(rejectedAnswer, 2).status, "ownership_moved");
  assert.equal(job(f, first.jobId).pendingQuestion.answer, undefined);
  assert.equal(job(f, first.jobId).leaseExpiresAt, initialAdopted);
  const backdated = withHome(f, () => updateJob(f.repo, first.jobId, current => ({ leaseExpiresAt: current.leaseExpiresAt - 5000 }))).leaseExpiresAt;
  const attached = json(f.call("wait", first.jobId, "--owner", adopted.ownerId, "--json"));
  assert.equal(attached.status, "needs_answer"); assert.equal(attached.orphaned, false);
  assert.deepEqual(attached.activity, [], "Adoption inherits the last delivered owner cursor");
  assert.equal(attached.cursor, pending.cursor);
  assert.ok(job(f, first.jobId).leaseExpiresAt > backdated);
  const answer = run(process.execPath, [script, "answer", first.jobId, "--owner", adopted.ownerId, "--question", attached.question.id, "--json"], { cwd: f.repo, env: f.env, input: "Small" });
  assert.equal(json(answer).status, "answer_submitted");
  const done = json(f.call("wait", first.jobId, "--owner", adopted.ownerId, "--json"));
  assert.equal(done.status, "completed"); assert.equal(done.turnId, attached.turnId);
  assert.equal(f.state().nextTurnId, 3, "Adoption does not submit a new turn");
  json(f.call("cancel", second.jobId, "--json"));
});

test("task --continue resumes the job's thread with its recorded authorization and a parent bridge", async () => {
  const f = fixture("task-ok");
  const first = json(f.call("task", "--detached", "--json", "--sandbox", "workspace-write", "first assignment"));
  const done = json(f.call("wait", first.jobId, "--json", "--report"));
  assert.equal(done.status, "completed"); assert.equal(done.sandbox, "workspace-write");
  const rejected = f.call("task", "--continue", first.jobId, "--sandbox", "read-only", "--json");
  assert.notEqual(rejected.status, 0); assert.match(rejected.stderr, /--continue/);

  const second = json(f.call("task", "--continue", first.jobId, "--follow", "--report", "--json", "continue with the next step"));
  assert.equal(second.status, "completed"); assert.notEqual(second.jobId, first.jobId); assert.equal(second.threadId, done.threadId);
  assert.equal(second.sandbox, "workspace-write");
  const resume = f.state().lastThreadResume, bridge = resume.config.mcp_servers.duet_parent;
  assert.equal(resume.threadId, done.threadId); assert.equal(resume.sandbox, "workspace-write");
  assert.equal(bridge.command, process.execPath); assert.match(bridge.args[0], /parent-bridge-mcp\.mjs$/);
  assert.equal(bridge.env[PARENT_BRIDGE_ENV.threadId], done.threadId); assert.equal(bridge.env[PARENT_BRIDGE_ENV.cwd], f.repo);
  assert.equal(fs.realpathSync(bridge.env.CODEX_COMPANION_HOME), fs.realpathSync(f.env.CODEX_COMPANION_HOME));
  assert.equal(bridge.tool_timeout_sec, 900 + 120);
  assert.equal(Object.keys(bridge.env).filter(k => !["CODEX_COMPANION_HOME", "TMPDIR", PARENT_BRIDGE_ENV.threadId, PARENT_BRIDGE_ENV.cwd].includes(k)).length, 0, "no other environment leaks into the bridge");
  assert.deepEqual(bridge.omit_tools_from, ["code_mode", "deferred"]);
  assert.equal(bridge.tools.ask_parent.approval_mode, "approve");
  assert.match(f.state().lastTurnStart.prompt, /continue with the next step/);
  assert.equal(job(f, second.jobId).request.continuedFrom, first.jobId);
  const start = f.state().lastThreadStart;
  assert.deepEqual(start.config.mcp_servers.duet_parent, { ...bridge, env: {
    [PARENT_BRIDGE_ENV.cwd]: f.repo, [PARENT_BRIDGE_ENV.jobId]: first.jobId,
    CODEX_COMPANION_HOME: bridge.env.CODEX_COMPANION_HOME, ...(f.env.TMPDIR ? { TMPDIR: f.env.TMPDIR } : {})
  } });
  assert.equal(Object.hasOwn(start, "dynamicTools"), false);

  // Older runtimes reject config then dynamicTools; unrelated serde errors fail immediately without retry.
  const fallback = fixture("task-ok", { mutable: true }), binary = path.join(fallback.dir, "codex");
  fs.writeFileSync(path.join(fallback.repo, "CLAUDE.md"), "PROJECT_RULE\n");
  fs.writeFileSync(binary, fs.readFileSync(binary, "utf8").replace('case "thread/start": {', `case "thread/start": {
    state.startRegistrations = [...(state.startRegistrations || []), [Boolean(message.params.config), Boolean(message.params.dynamicTools)]];
    saveState(state);
    if (message.params.config || message.params.dynamicTools) {
      send({ id: message.id, error: { code: -32602, message: message.params.config ? "unknown field config" : "dynamicTools unsupported" } });
      break;
    }`));
  const compatible = fallback.call("task", "--follow", "--report", "--json", "--effort", "high", "compatibility fallback");
  assert.deepEqual({ exit: compatible.status, registrations: fallback.state().startRegistrations },
    { exit: 0, registrations: [[true, false], [false, true], [false, false]] });
  const review = fallback.call("review", "--scope", "working-tree", "--json");
  assert.deepEqual({ exit: review.status, registrations: fallback.state().startRegistrations.slice(3) },
    { exit: 0, registrations: [[true, false], [false, false]] });

  const originalError = "unknown field `serviceName`, expected one of `cwd`, `model`, `config`, `dynamicTools`";
  const unrelated = fixture("task-ok", { mutable: true }), unrelatedBinary = path.join(unrelated.dir, "codex");
  fs.writeFileSync(unrelatedBinary, fs.readFileSync(unrelatedBinary, "utf8").replace('case "thread/start": {', `case "thread/start": {
    state.startAttempts = (state.startAttempts || 0) + 1; saveState(state);
    if (state.startAttempts === 1) { send({ id: message.id, error: { code: -32602, message: ${JSON.stringify(originalError)} } }); break; }`));
  const failed = json(unrelated.call("task", "--follow", "--report", "--json", "unrelated model error"), 1);
  const failedJob = job(unrelated, failed.jobId);
  assert.deepEqual({ attempts: unrelated.state().startAttempts, status: failedJob.status, error: failedJob.errorMessage },
    { attempts: 1, status: "failed", error: originalError });
});

test("the parent bridge answers ask_parent through the job file and reports cancellation", async t => {
  const { updateState } = await import("../plugins/codex/scripts/lib/state.mjs");
  const previousHome = process.env.CODEX_COMPANION_HOME;
  process.env.CODEX_COMPANION_HOME = path.join(makeTempDir(), "isolated");
  t.after(() => { process.env.CODEX_COMPANION_HOME = previousHome; });
  const leftover = path.join(process.env.CODEX_COMPANION_HOME, "duet", "state", "leftover", "jobs");
  fs.mkdirSync(leftover, { recursive: true }); fs.writeFileSync(path.join(leftover, "stray.json"), "{}");
  const cwd = makeTempDir(), id = "bridge-job", threadId = "thread-bridge-jobId", turnId = "turn-bridge";
  writeJobFile(cwd, id, { id, status: "running", jobClass: "task", workspaceRoot: cwd, ownerId: "owner", questionTimeoutSec: 5, threadId: null, turnId });
  upsertJob(cwd, { id, status: "running", jobClass: "task", workspaceRoot: cwd, threadId: null, turnId, createdAt: "2026-01-01T00:00:00.000Z" });
  const otherCwd = makeTempDir(), queued = "bridge-queued";
  const reservation = { id: queued, status: "queued", jobClass: "task", workspaceRoot: otherCwd, threadId, sessionId: "other-session", createdAt: "2026-02-01T00:00:00.000Z" };
  writeJobFile(otherCwd, queued, reservation); upsertJob(otherCwd, reservation);
  const bridge = spawnOwned(process.execPath, [bridgeScript], { cwd, env: { ...process.env, [PARENT_BRIDGE_ENV.cwd]: cwd, [PARENT_BRIDGE_ENV.jobId]: id }, stdio: ["pipe", "pipe", "pipe"] });
  t.after(() => { if (alive(bridge.pid)) bridge.kill(); });
  const replies = []; let buffer = "";
  bridge.stdout.on("data", chunk => { buffer += chunk; let i; while ((i = buffer.indexOf("\n")) >= 0) { replies.push(JSON.parse(buffer.slice(0, i))); buffer = buffer.slice(i + 1); } });
  const send = message => bridge.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  const reply = reqId => waitUntil(() => replies.find(r => r.id === reqId));
  bridge.stdin.write('null\n[]\ntrue\n42\n"text"\n');
  send({ id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "0" } } });
  assert.equal((await reply(1)).result.serverInfo.name, "duet-parent-bridge");
  send({ method: "notifications/initialized" });
  send({ id: 2, method: "tools/list" });
  assert.deepEqual((await reply(2)).result.tools.map(tool => tool.name), ["ask_parent"]);
  send({ id: 10, method: "tools/call", params: { name: "ask_parent", arguments: { question: "Thread recorded yet?" }, _meta: { threadId } } });
  assert.equal((await reply(10)).result.isError, true, "metadata cannot supply a missing bound thread");
  updateJob(cwd, id, () => ({ threadId }));
  send({ id: 11, method: "tools/call", params: { name: "ask_parent", arguments: { question: "Wrong thread?" }, _meta: { threadId: "other-thread" } } });
  assert.equal((await reply(11)).result.isError, true);
  send({ id: 3, method: "tools/call", params: { name: "ask_parent", arguments: { question: "Which way?", options: ["A", "B"] },
    _meta: { threadId, callId: "call_bridge_3", "x-codex-turn-metadata": { turn_id: turnId } } } });
  const pending = await waitUntil(() => readJobFile(resolveJobFile(cwd, id)).pendingQuestion);
  assert.equal(pending.text, "Which way?"); assert.deepEqual(pending.options, ["A", "B"]);
  assert.equal(readJobFile(resolveJobFile(otherCwd, queued)).pendingQuestion, undefined);
  answerQuestion(cwd, id, pending.id, "Go with A", "owner");
  const answered = await reply(3);
  assert.equal(answered.result.isError, false); assert.equal(answered.result.content[0].text, "Go with A");
  assert.equal(readJobFile(resolveJobFile(cwd, id)).questionHistory.at(-1).callId, "call_bridge_3");
  const question = "Which\u2029way?";
  const wire = Buffer.from(`${JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "ask_parent", arguments: { question }, _meta: { callId: "invalid/call" } } })}\r\n`);
  const cut = wire.indexOf(Buffer.from("\u2029")) + 1;
  bridge.stdin.write(wire.subarray(0, cut)); bridge.stdin.write(wire.subarray(cut));
  const unicodePending = await waitUntil(() => { const current = readJobFile(resolveJobFile(cwd, id)).pendingQuestion; return current?.text === question && current; });
  answerQuestion(cwd, id, unicodePending.id, "Go with B", "owner");
  assert.equal((await reply(9)).result.content[0].text, "Go with B");
  assert.equal(readJobFile(resolveJobFile(cwd, id)).questionHistory.at(-1).callId, null);
  send({ id: 4, method: "tools/call", params: { name: "ask_parent", arguments: { question: "x".repeat(1001) } } });
  assert.equal((await reply(4)).result.isError, true);
  updateJob(cwd, id, () => ({ cancelRequested: { reason: "cancelled_by_user", at: new Date().toISOString() } }));
  send({ id: 5, method: "tools/call", params: { name: "ask_parent", arguments: { question: "Still there?" } } });
  assert.equal((await reply(5)).result.isError, false);
  updateJob(cwd, id, () => ({ status: "completed", cancelRequested: null }));
  upsertJob(cwd, { id, status: "completed" });
  send({ id: 6, method: "tools/call", params: { name: "ask_parent", arguments: { question: "Anyone?" } } });
  assert.equal((await reply(6)).result.isError, true);
  const next = "bridge-job-2";
  writeJobFile(cwd, next, { id: next, status: "running", jobClass: "task", workspaceRoot: cwd, ownerId: "owner-2", questionTimeoutSec: 5, threadId, turnId: "turn-next" });
  upsertJob(cwd, { id: next, status: "running", jobClass: "task", workspaceRoot: cwd, threadId, turnId: "turn-next", createdAt: "2026-01-02T00:00:00.000Z" });
  send({ id: 7, method: "tools/call", params: { name: "ask_parent", arguments: { question: "Next job?" } } });
  const nextPending = await waitUntil(() => readJobFile(resolveJobFile(cwd, next)).pendingQuestion);
  answerQuestion(cwd, next, nextPending.id, "Yes", "owner-2");
  assert.equal((await reply(7)).result.content[0].text, "Yes");
  updateState(cwd, state => { state.jobs = state.jobs.filter(j => j.id !== id); });
  assert.equal(fs.existsSync(resolveJobFile(cwd, id)), false);
  const cross = "bridge-cross-workspace";
  const crossJob = { id: cross, status: "running", jobClass: "task", workspaceRoot: otherCwd, ownerId: "owner-cross", questionTimeoutSec: 5, threadId, turnId: null };
  writeJobFile(otherCwd, cross, crossJob); upsertJob(otherCwd, crossJob);
  send({ id: 12, method: "tools/call", params: { name: "ask_parent", arguments: { question: "Other workspace?" },
    _meta: { threadId, "x-codex-turn-metadata": { turn_id: "turn-cross" } } } });
  send({ id: 13, method: "ping" }); await reply(13);
  updateJob(otherCwd, cross, () => ({ turnId: "turn-cross" }));
  const crossPending = await waitUntil(() => readJobFile(resolveJobFile(otherCwd, cross)).pendingQuestion);
  answerQuestion(otherCwd, cross, crossPending.id, "Cross-workspace answer", "owner-cross");
  assert.equal((await reply(12)).result.content[0].text, "Cross-workspace answer");
  for (const [reqId, meta] of [[14, undefined], [15, { "x-codex-turn-metadata": { turn_id: "invalid/turn" } }]]) {
    send({ id: reqId, method: "tools/call", params: { name: "ask_parent", arguments: { question: "Ambiguous?" }, _meta: meta } });
    assert.equal((await reply(reqId)).result.isError, true);
  }
  bridge.stdin.end();
  await waitUntil(() => !alive(bridge.pid));

  // Accepted answers from a crashed bridge transfer only to an exact callId retry; expired orphans archive.
  const orphanCwd = makeTempDir(), orphanId = "bridge-orphan", orphanTurn = "turn-orphan";
  const deadCaller = { pid: 2147483647, nonce: "dead-nonce" }, liveCaller = { pid: process.pid, nonce: "live-nonce" };
  const orphanPending = { id: "q-orphan", callId: "original-call", kind: "question", text: "Choose?", options: [],
    askedAt: new Date().toISOString(), caller: deadCaller, turnId: orphanTurn, expiresAt: Date.now() + 60000, answer: "Original answer" };
  writeJobFile(orphanCwd, orphanId, { id: orphanId, status: "running", jobClass: "task", workspaceRoot: orphanCwd, ownerId: "owner",
    questionTimeoutSec: 60, threadId: "thread-orphan", turnId: orphanTurn, pendingQuestion: orphanPending });
  const readOrphan = () => readJobFile(resolveJobFile(orphanCwd, orphanId));
  const wrongCall = await askParentQuestion(orphanCwd, orphanId, { question: "Choose?", callId: "different-call" }, { caller: liveCaller, turnId: orphanTurn });
  assert.equal(wrongCall.resolution, "busy"); assert.notEqual(wrongCall.text, "Original answer");
  assert.equal(readOrphan().pendingQuestion.id, "q-orphan");
  const retried = await askParentQuestion(orphanCwd, orphanId, { question: "Choose?", callId: "original-call" }, { caller: liveCaller, turnId: orphanTurn });
  assert.equal(retried.resolution, "answered"); assert.equal(retried.text, "Original answer");
  assert.equal(readOrphan().pendingQuestion, null);
  assert.equal(readOrphan().questionHistory.filter(e => e.id === "q-orphan" && e.resolution === "answered").length, 1);
  updateJob(orphanCwd, orphanId, () => ({ pendingQuestion: { ...orphanPending, id: "expired-orphan", expiresAt: Date.now() - 1, answer: "EXPIRED_ANSWER" } }));
  const nextCall = askParentQuestion(orphanCwd, orphanId, { question: "Choose?", callId: "next-call" }, { caller: liveCaller, turnId: orphanTurn });
  const admitted = readOrphan().pendingQuestion;
  assert.equal(admitted.caller.pid, liveCaller.pid); assert.equal(admitted.caller.nonce, liveCaller.nonce); assert.equal(admitted.answer, undefined);
  assert.equal(readOrphan().questionHistory.find(e => e.id === "expired-orphan").resolution, "orphaned");
  answerQuestion(orphanCwd, orphanId, admitted.id, "New answer", "owner");
  assert.equal((await nextCall).text, "New answer");
});

function startQuestionCommand(f, command, input = "") {
  const child = spawnOwned(process.execPath, splitRawArgumentString(command).slice(1), { cwd: f.repo, env: f.env, stdio: ["pipe", "pipe", "pipe"] });
  let stdout = "", stderr = "";
  child.stdout.on("data", chunk => { stdout += chunk; }); child.stderr.on("data", chunk => { stderr += chunk; });
  const result = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", status => resolve({ status, stdout, stderr }));
  });
  child.stdin.end(input);
  return { child, result };
}

function changeQuestionReply(f, code) {
  const binary = path.join(f.dir, "codex"), source = fs.readFileSync(binary, "utf8");
  const marker = '      if (!serverRequests.size && state.lastInterrupt?.turnId !== pending.turnId) emitTurnCompleted';
  assert.ok(source.includes(marker));
  fs.writeFileSync(binary, source.replace(marker, `${code}\n${marker}`));
}

test("fugato answers a named pending worker once and retains owner and sole-wait protections", async () => {
  const f = fixture("w5-parent", { mutable: true }), gate = path.join(f.dir, "answer-finish");
  const duet = fileURLToPath(new URL("../plugins/codex/bin/duet", import.meta.url));
  changeQuestionReply(f, `      while (!fs.existsSync(${JSON.stringify(gate)})) await new Promise(resolve => setTimeout(resolve, 25));`);
  const compact = direct(f.call("task", "--direct", "--owner", "parent's owner", "fixture"));
  const pending = json(f.call("result", compact.jobId, "--details"));
  assert.equal(pending.status, "needs_answer");
  const read = () => storedJob(f, pending.jobId);
  const answer = "Small PRIVATE_FIXTURE_ANSWER\nKeep $(literal) and `literal` text.";
  const owner = startQuestionCommand(f, `node "${duet}" answer ${pending.agentName.toLowerCase()}`, answer);
  try {
    await waitUntil(() => f.state().serverRequestReplies?.length === 1);
    const attached = read();
    assert.equal(attached.ownerAttached, true);
    assert.equal(attached.ownerWaitPid, owner.child.pid);
    directError(run(duet, ["wait", pending.agentName], { cwd: f.repo, env: f.env }));
    directError(run(duet, ["answer", pending.agentName], { cwd: f.repo, env: f.env, input: "retry" }));
    assert.equal(read().ownerWaitToken, attached.ownerWaitToken);
    assert.equal(f.state().serverRequestReplies.length, 1);
    fs.writeFileSync(gate, "finish");
    const output = await owner.result, done = direct(output), saved = read();
    assert.equal(done.status, "completed"); assert.equal(saved.turnId, "turn_1");
    assert.equal(saved.ownerAttached, false); assert.equal(saved.ownerDetachReason, "returned");
    assert.equal(saved.result.interruptionReason, null);
    assert.equal(f.state().serverRequestReplies.length, 1);
    assert.equal(f.state().serverRequestReplies[0].result.contentItems[0].text, answer);
    assert.equal(saved.questionHistory.at(-1).answer, answer);
    assert.doesNotMatch(fs.readFileSync(saved.logFile, "utf8"), /PRIVATE_FIXTURE_ANSWER/);
    assert.doesNotMatch(output.stdout, /PRIVATE_FIXTURE_ANSWER/);
  } finally {
    fs.writeFileSync(gate, "finish");
    owner.child.kill("SIGTERM");
    await owner.result;
  }
});

test("a SIGKILLed owner wait is replaced by answer --direct without interrupting the turn", async () => {
  const f = fixture("w5-parent");
  f.env.CODEX_COMPANION_OWNER_GRACE_SEC = "30";
  const compact = direct(f.call("task", "--direct", "fixture"));
  const pending = json(f.call("result", compact.jobId, "--details"));
  const read = () => storedJob(f, pending.jobId);
  const waits = [];
  try {
    const first = startQuestionCommand(f, pending.waitCommand); waits.push(first);
    const original = await waitUntil(() => { const current = read(); return current.ownerAttached && current.ownerWaitPid === first.child.pid && current; });
    assert.ok(original.ownerWaitToken);
    first.child.kill("SIGKILL"); await first.result;
    assert.equal(first.child.signalCode, "SIGKILL");
    const answering = startQuestionCommand(f, pending.answerAndWaitCommand, "Small"); waits.push(answering);
    const done = direct(await answering.result), saved = read();
    assert.equal(done.status, "completed"); assert.equal(saved.turnId, "turn_1");
    assert.equal(saved.ownerWaitPid, answering.child.pid);
    assert.notEqual(saved.ownerWaitToken, original.ownerWaitToken);
    assert.equal(saved.ownerId, pending.ownerId);
    assert.equal(saved.ownerAttached, false); assert.equal(saved.ownerDetachReason, "returned");
    assert.equal(saved.result.interruptionReason, null);
    assert.equal(f.state().lastInterrupt, null);
    assert.equal(f.state().nextTurnId, 2);
    assert.equal(f.state().serverRequestReplies.length, 1);
    assert.equal(f.state().serverRequestReplies[0].result.contentItems[0].text, "Small");
  } finally {
    for (const wait of waits) wait.child.kill("SIGTERM");
    await Promise.all(waits.map(wait => wait.result));
  }
});

test("a by-name answer cannot acquire the owner that just adopted the indexed job", () => {
  const cwd = makeTempDir("adopted-answer-");
  const original = { id: "task-adopted", jobClass: "task", workspaceRoot: cwd, sessionId: "session-a",
    agentName: "Ada", ownerId: "old", status: "running", pendingQuestion: { id: "q" }, createdAt: new Date().toISOString() };
  upsertJob(cwd, original); writeJobFile(cwd, original.id, original);
  for (const patch of [{ sessionId: "B" }, { agentName: "Other" }, {}]) {
    writeJobFile(cwd, original.id, { ...original, ownerId: "replacement", ...patch });
    assert.throws(() => resolveWorkerTarget(cwd, "Ada", { command: "answer", pending: true, sessionId: original.sessionId }), /ownership changed/);
  }
});

test("MCP notifications/cancelled targets one queued or admitted request and suppresses late answers", async t => {
  const cwd = makeTempDir("bridge-cancel-"), id = "cancel-call";
  const file = writeJobFile(cwd, id, { id, workspaceRoot: cwd, status: "running", threadId: "t1", turnId: "t2",
    ownerId: "owner", sessionId: "chair", turnSubmission: { at: new Date().toISOString() }, request: { backend: "antigravity" } });
  const child = spawn(process.execPath, [bridgeScript], { cwd, stdio: ["pipe", "pipe", "inherit"],
    env: { ...process.env, CODEX_COMPANION_BRIDGE_BACKEND: "antigravity", [PARENT_BRIDGE_ENV.cwd]: cwd, [PARENT_BRIDGE_ENV.jobId]: id } });
  const closed = once(child, "close");
  t.after(async () => { child.kill(); await closed; });
  const replies = [];
  createInterface({ input: child.stdout }).on("line", line => replies.push(JSON.parse(line)));
  const send = message => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  const ask = (reqId, question) => send({ id: reqId, method: "tools/call", params: { name: "ask_parent", arguments: { question } } });
  const pending = () => readJobFile(file).pendingQuestion;
  ask(7, "First question?");
  const first = await waitForCondition(pending, "first question", 4000);
  ask(8, "Queued question?");
  await waitForCondition(() => readJobFile(file).questionQueue?.length === 2, "second ticket", 4000);
  send({ method: "notifications/cancelled", params: { requestId: 8 } });
  await waitForCondition(() => readJobFile(file).questionQueue?.length === 1, "queued cancellation", 3000);
  assert.equal(pending().id, first.id);
  send({ method: "notifications/cancelled", params: { requestId: 7 } });
  await waitForCondition(() => !pending() && !readJobFile(file).questionQueue?.length, "slot cancellation", 3000);
  assert.equal(readJobFile(file).lastQuestion.resolution, "cancelled");
  assert.throws(() => answerQuestion(cwd, id, first.id, "Too late", "owner"), /no longer pending/);
  ask(9, "Still listening?");
  const next = await waitForCondition(pending, "next question", 4000);
  answerQuestion(cwd, id, next.id, "Yes", "owner");
  await waitForCondition(() => replies.some(reply => reply.id === 9), "surviving response", 4000);
  assert.deepEqual(replies.map(reply => [reply.id, reply.result.content[0].text]), [[9, "Yes"]]);
});

test("queue admission and the answer slot share the original deadline and progressSnapshot matches answerableQuestion", async t => {
  const start = Date.now();
  let clock = start;
  t.mock.method(Date, "now", () => clock);
  const base = { id: "task-1", status: "running", startedAt: new Date(start - 1000).toISOString(), request: {} };
  const sample = { id: "q1", text: "Which?", options: [], expiresAt: start + 60_000 };
  for (const record of [{ ...base, pendingQuestion: sample }, { ...base, pendingQuestion: { ...sample, expiresAt: start - 1 } },
    { ...base, pendingQuestion: { ...sample, answer: "A" } }]) {
    assert.equal(progressSnapshot(record).status === "needs_answer", Boolean(answerableQuestion(record, clock)));
  }

  const cwd = makeTempDir("question-budget-"), id = "question-budget";
  const file = writeJobFile(cwd, id, { id, workspaceRoot: cwd, status: "running", turnId: "t2", ownerId: "owner", questionTimeoutSec: 900,
    request: { backend: "antigravity" }, pendingQuestion: { id: "prior", text: "Busy?", options: [], expiresAt: start + 900_000 } });
  const controller = new AbortController();
  const waiting = askParentQuestion(cwd, id, { question: "Next question?" }, { signal: controller.signal });
  try {
    const deadline = readJobFile(file).questionQueue[0].expiresAt;
    clock += 850_000;
    updateJob(cwd, id, () => ({ pendingQuestion: null }));
    // Date.now is mocked, so bound the poll by iterations (about 15 s, spent only on failure).
    for (let i = 0; !readJobFile(file).pendingQuestion && i < 1500; i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(readJobFile(file).pendingQuestion?.expiresAt, deadline);
    clock = deadline;
    assert.throws(() => answerQuestion(cwd, id, readJobFile(file).pendingQuestion.id, "Late", "owner"), /no longer pending/);
    assert.equal((await waiting).resolution, "timeout");
  } finally { controller.abort(); await waiting; }
});
