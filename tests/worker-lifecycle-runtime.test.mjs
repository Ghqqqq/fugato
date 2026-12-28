import test from 'node:test';
import assert from 'node:assert/strict';
import { lifecycleHarness } from './fake-codex-fixture.mjs';
import { createJobProgressUpdater, createProgressReporter, runTrackedJob } from '../plugins/codex/scripts/lib/tracked-jobs.mjs';
import { CodexAppServerClient } from '../plugins/codex/scripts/lib/app-server.mjs';
import { runAppServerTurn } from '../plugins/codex/scripts/lib/codex.mjs';
import { releaseSpawnReservation, reserveAgentName, validAgentName } from '../plugins/codex/scripts/lib/agent-names.mjs';
import { listSessionJobs } from '../plugins/codex/scripts/lib/state.mjs';
import { writeSessionMarker } from '../plugins/codex/scripts/lib/session-markers.mjs';
const {
  fs, path, makeTempDir, initGitRepo, installFakeCodex, resolveStateDir, run, writeJobFile, upsertJob, updateJob, readJobFile, resolveJobFile, JobRuntime, AGENT_NAMES, pickAgentName, spawnOwned, script, fixture, json, direct, waitUntil, patchJob, job
} = await lifecycleHarness();

const storedJob = (f, id) => readJobFile(path.join(resolveStateDir(f.repo, f.env), "jobs", `${id}.json`));

test("unknown-thread follow-ups settle failed without creating a thread or repeated recovery reads", () => {
  const f = fixture("task-ok"), threadId = "thr_missing";
  const report = direct(f.call("task", "--thread", threadId, "--sandbox", "read-only", "--direct", "--quiet", "follow up"), 1);
  assert.equal(report.status, "failed");
  const saved = storedJob(f, report.jobId);
  assert.equal(saved.turnId ?? null, null);
  assert.equal(saved.result.turnStatus, "notStarted");
  assert.equal(saved.result.turnEnded, true);
  assert.equal(saved.errorMessage, `unknown thread ${threadId}`);
  const requests = f.requests();
  assert.ok(requests.filter(r => r.method === "thread/read").length <= 2, "failed resume must not keep probing");
  assert.equal(requests.filter(r => r.method === "thread/resume").length, 1);
  assert.equal(requests.filter(r => r.method === "thread/start").length, 0);
  assert.equal(requests.filter(r => r.method === "turn/start").length, 0);
});

test("concurrent cross-workspace thread admissions serialize while terminal live wrappers do not block", async () => {
  const race = fixture("review-ok", { mutable: true });
  const other = path.join(race.dir, "other"), ready = path.join(race.dir, "reads"), gate = path.join(race.dir, "release-read");
  const armed = path.join(race.dir, "hold-reads");
  fs.mkdirSync(other); initGitRepo(other); fs.mkdirSync(ready);
  const binary = path.join(race.dir, "codex"), source = fs.readFileSync(binary, "utf8");
  const reply = 'send({ id: message.id, result: { thread: { ...buildThread(thread), turns: thread.turns || [] } } });';
  assert.ok(source.includes(reply));
  fs.writeFileSync(binary, source.replace(reply, `
    if (!fs.existsSync(${JSON.stringify(armed)})) { ${reply} return; }
    fs.writeFileSync(${JSON.stringify(ready)} + '/' + process.pid, 'ready');
    const snapshot = { thread: { ...buildThread(thread), turns: thread.turns || [] } };
    const timer = setInterval(() => {
      if (fs.existsSync(${JSON.stringify(gate)})) { clearInterval(timer); send({ id: message.id, result: snapshot }); }
    }, 20);
  `));
  const first = direct(race.call("task", "--fresh", "--direct", "fixture"));
  const threadId = job(race, first.jobId).threadId;
  fs.writeFileSync(armed, "armed");
  const start = cwd => {
    const child = spawnOwned(process.execPath, [script, "task", "--thread", threadId, "--sandbox", "read-only", "--direct", "--quiet", "fixture"],
      { cwd, env: race.env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.on("data", data => { stdout += data; }); child.stderr.on("data", data => { stderr += data; });
    return { child, done: new Promise(resolve => child.once("close", status => resolve({ status, stdout, stderr }))) };
  };
  const offset = race.requests().length, a = start(race.repo);
  let b, winnerId;
  try {
    await waitUntil(() => fs.readdirSync(ready).length === 1);
    b = start(other);
    let secondDone = false;
    b.done.then(() => { secondDone = true; });
    await waitUntil(() => secondDone || fs.readdirSync(ready).length === 2);
    fs.writeFileSync(gate, "release");
    const results = await Promise.all([a.done, b.done]);
    const reports = results.map(result => direct(result, result.status));
    assert.deepEqual(reports.map(report => report.status).sort(), ["blocked", "completed"]);
    assert.equal(reports.find(report => report.status === "blocked").blockers[0].code, "thread_busy");
    assert.equal(race.requests().slice(offset).filter(request => request.method === "turn/start").length, 1);
    winnerId = reports.find(report => report.status === "completed").jobId;
  } finally {
    fs.writeFileSync(gate, "release");
    if (a.child.exitCode === null) a.child.kill("SIGTERM");
    if (b?.child.exitCode === null) b.child.kill("SIGTERM");
    await Promise.all([a.done, b?.done]);
  }
  // A terminal predecessor can still have a live wrapper during teardown.
  fs.rmSync(armed, { force: true });
  patchJob(race, first.jobId, { pid: process.pid });
  assert.equal(direct(race.call("task", "--to", first.jobId, "--direct", "--quiet", "fixture")).status, "completed");
  assert.equal(direct(run(process.execPath, [script, "task", "--thread", threadId, "--cwd", other, "--sandbox", "read-only", "--direct", "--quiet", "fixture"],
    { cwd: other, env: race.env })).status, "completed");
  assert.ok(winnerId);
});

test("name backfill attempts one exclusive reservation per case-insensitive historical name", t => {
  const cwd = makeTempDir(), sessionId = "name-reuse", threadId = "thread-reuse";
  for (let i = 0; i < 50; i++) {
    const job = { id: "task-reuse-" + i, status: "completed", workspaceRoot: cwd, sessionId, threadId,
      agentName: i % 2 ? "Ada" : "ADA", createdAt: new Date().toISOString() };
    upsertJob(cwd, job);
    writeJobFile(cwd, job.id, job);
    writeSessionMarker(job);
  }
  const write = fs.writeFileSync;
  let attempts = 0;
  t.mock.method(fs, "writeFileSync", (file, data, opts) => {
    if (opts?.flag === "wx" && typeof file === "string" && /^[a-f0-9]{64}$/.test(path.basename(file))) attempts++;
    return write(file, data, opts);
  });
  assert.equal(reserveAgentName(["Ada"], { cwd, sessionId, threadId, preferredName: "Ada" }), "Ada");
  assert.equal(attempts, 1);
});

test("worker names survive exhaustion, reservations, 50-job pruning and CLI handoff", t => {
  const first = pickAgentName([], () => 0);
  assert.notEqual(pickAgentName([first], () => 0), first);
  const exhausted = pickAgentName(AGENT_NAMES, () => 0);
  assert.ok(!AGENT_NAMES.includes(exhausted));
  assert.notEqual(pickAgentName([...AGENT_NAMES, exhausted], () => 0), exhausted);
  assert.equal(validAgentName("demo-1"), true);
  assert.equal(validAgentName("invalid caller label"), false);
  assert.equal(validAgentName("ReViEw-helper"), false);

  const previousHome = process.env.CODEX_COMPANION_HOME;
  const unitDir = makeTempDir("names-unit-"), repoA = path.join(unitDir, "a"), repoB = path.join(unitDir, "b");
  fs.mkdirSync(repoA); fs.mkdirSync(repoB);
  process.env.CODEX_COMPANION_HOME = path.join(unitDir, "isolated");
  t.after(() => { process.env.CODEX_COMPANION_HOME = previousHome; });
  const now = Date.now(), sessionId = "unit-session", pickFirst = () => 0;
  const seeded = [
    { id: "active-old", status: "running", agentName: "Ada", age: 48, workspaceRoot: repoA },
    { id: "recent", status: "completed", agentName: "Turing", age: 1, workspaceRoot: repoA },
    { id: "expired", status: "completed", agentName: "Hopper", age: 25, workspaceRoot: repoA },
    { id: "thread-new", status: "completed", agentName: "Noether", threadId: "known-thread", age: 26, workspaceRoot: repoA },
    { id: "remote-old", status: "completed", agentName: "Euler", age: 72, workspaceRoot: repoB },
    { id: "foreign", status: "completed", agentName: "Kepler", age: 72, workspaceRoot: repoB, sessionId: "other-session" }
  ].map(({ age, ...record }) => ({ jobClass: "task", sessionId, ...record, createdAt: new Date(now - age * 3600000).toISOString() }));
  for (const record of seeded) {
    writeJobFile(record.workspaceRoot, record.id, record);
    upsertJob(record.workspaceRoot, record);
    writeSessionMarker(record);
  }
  const taken = new Set(seeded.filter(r => r.sessionId === sessionId).map(r => r.agentName));
  const freshName = reserveAgentName([], { cwd: repoA, sessionId }, pickFirst);
  assert.ok(!taken.has(freshName), "session names stay reserved after 24h and across workspaces");
  assert.equal(reserveAgentName([], { cwd: repoA, sessionId, preferredName: "Kepler" }, pickFirst), "Kepler", "other sessions do not reserve names globally");
  assert.equal(reserveAgentName([], { cwd: repoA, sessionId, preferredName: "Noether", threadId: "known-thread" }, pickFirst), "Noether");
  // Reservations survive the normal 50-ended-job index cap.
  updateJob(repoA, "active-old", () => ({ status: "completed" }));
  for (const cwd of [repoA, repoB]) {
    for (let i = 0; i < 55; i++) upsertJob(cwd, { id: `filler-${i}`, status: "completed", sessionId, workspaceRoot: cwd, createdAt: new Date(now + 1000 + i).toISOString() });
  }
  const retainedNames = new Set(listSessionJobs(repoA, sessionId).map(j => j.agentName).filter(Boolean));
  for (const name of taken) assert.ok(retainedNames.has(name), name);
  const afterPrune = reserveAgentName([], { cwd: repoB, sessionId }, pickFirst);
  assert.ok(!taken.has(afterPrune) && afterPrune !== freshName && afterPrune !== "Kepler");
  // Pre-spawn reservations, case-insensitive collisions, invalid-label fallback, and atomic claim/retry/rollback.
  const spawnReserved = reserveAgentName([], { cwd: repoA, sessionId, preferredName: "demo-1", reserveForSpawn: true }, pickFirst);
  assert.equal(spawnReserved, "demo-1");
  assert.notEqual(reserveAgentName([], { cwd: repoB, sessionId, preferredName: "DEMO-1", reserveForSpawn: true }, pickFirst).toLowerCase(), "demo-1");
  assert.ok(AGENT_NAMES.includes(reserveAgentName([], { cwd: repoA, sessionId, preferredName: "invalid label", reserveForSpawn: true }, pickFirst)));
  assert.ok(AGENT_NAMES.includes(reserveAgentName([], { cwd: repoA, sessionId, preferredName: "ReViEw-helper", reserveForSpawn: true }, pickFirst)));
  // Simulate a crashed claim write before linkSync; retry must still claim the reserved name.
  const write = fs.writeFileSync;
  const mockWrite = t.mock.method(fs, "writeFileSync", function(file, value, options) {
    if (value === "native-retry") { fs.openSync(file, options.flag, options.mode); throw new Error("crashed-claim"); }
    return write.call(this, file, value, options);
  });
  assert.throws(() => reserveAgentName([], { cwd: repoA, sessionId, preferredName: "demo-1", claimOwner: "native-retry" }, pickFirst), /crashed-claim/);
  mockWrite.mock.restore();
  let rollback, reservedCalls = 0;
  const onReserved = (_name, undo) => { reservedCalls++; rollback = undo; };
  const claimOpts = { cwd: repoA, sessionId, preferredName: "demo-1", claimOwner: "native-retry" };
  assert.equal(reserveAgentName([], { ...claimOpts, onReserved }, pickFirst), "demo-1");
  assert.equal(reserveAgentName([], { ...claimOpts, onReserved }, pickFirst), "demo-1");
  assert.equal(reservedCalls, 1);
  assert.notEqual(reserveAgentName([], { ...claimOpts, cwd: repoB, claimOwner: "other-dispatch" }, pickFirst), "demo-1");
  rollback();
  assert.equal(reserveAgentName([], claimOpts, pickFirst), "demo-1");

  // CLI smoke check: reserve-name -> --release-token -> task --agent-name --dispatch-nonce -> --to.
  const native = fixture("review-ok");
  assert.equal(run(process.execPath, [script, "reserve-name", "--session-cwd", native.repo],
    { cwd: native.repo, env: { ...native.env, CODEX_COMPANION_SESSION_ID: "" } }).status, 1);
  const cliReserved = json(native.call("reserve-name", "--session-cwd", native.repo, "--preferred", "demo-1"));
  assert.equal(cliReserved.name, "demo-1"); assert.ok(cliReserved.token);
  assert.equal(json(run(process.execPath, [script, "reserve-name", "--session-cwd", native.repo, "--release-token", cliReserved.token],
    { cwd: native.repo, env: { ...native.env, CODEX_COMPANION_SESSION_ID: "foreign-session" } })).released, false);
  assert.equal(json(native.call("reserve-name", "--session-cwd", native.repo, "--release-token", cliReserved.token)).released, true);
  const reReserved = json(native.call("reserve-name", "--session-cwd", native.repo, "--preferred", "demo-1"));
  assert.equal(reReserved.name, "demo-1"); assert.notEqual(reReserved.token, cliReserved.token);
  assert.equal(fs.existsSync(path.join(native.dir, "fake-codex-state.json.requests.jsonl")), false);
  const claimed = direct(native.call("task", "--agent-name", "demo-1", "--dispatch-nonce", "native-retry", "--fresh", "--direct", "fixture"));
  assert.equal(claimed.worker, "demo-1"); assert.equal(job(native, claimed.jobId).agentName, "demo-1");
  assert.equal(json(native.call("reserve-name", "--session-cwd", native.repo, "--release-token", reReserved.token)).released, false);
  assert.equal(direct(native.call("task", "--to", "demo-1", "--direct", "fixture")).worker, "demo-1");
});

test("internal native agent types select the declared role and reject other types before dispatch", () => {
  const f = fixture("review-ok");
  const invalid = f.call("task", "--agent-name", "typed-worker", "--agent-type", "Explore", "--direct", "fixture");
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /native agent type/i);
  assert.equal(fs.existsSync(path.join(f.dir, "fake-codex-state.json")), false);
  const first = direct(f.call("task", "--agent-name", "typed-worker", "--agent-type", "fugato:codex-reviewer", "--direct", "fixture"));
  assert.equal(job(f, first.jobId).request.agentType, "fugato:codex-reviewer");
  const second = direct(f.call("task", "--to", first.worker, "--agent-type", "fugato:codex-implementer", "--direct", "fixture"));
  assert.equal(job(f, second.jobId).request.agentType, "fugato:codex-reviewer", "continuations retain the original role context");
});

test("runtime-2: heartbeat and notification diagnostics cannot crash a tracked turn", async t => {
  const cwd = makeTempDir(), binDir = makeTempDir(), id = "progress-fault", logFile = path.join(cwd, "progress.log");
  installFakeCodex(binDir, "review-ok");
  const prevBin = process.env.CODEX_COMPANION_BIN;
  process.env.CODEX_COMPANION_BIN = path.join(binDir, "codex");
  t.after(() => {
    if (prevBin === undefined) delete process.env.CODEX_COMPANION_BIN;
    else process.env.CODEX_COMPANION_BIN = prevBin;
  });
  const jobRecord = { id, jobClass: "task", workspaceRoot: cwd, logFile };
  const failure = Object.assign(new Error("injected optional diagnostic failure"), { code: "EIO" });
  const append = fs.appendFileSync, write = fs.writeSync, rename = fs.renameSync;
  const jobFile = resolveJobFile(cwd, id);
  let heartbeatFailures = 0, callbackFailures = 0, warnings = 0, failedHandle = false, heartbeat = null;
  const heartbeatMessages = [];
  t.mock.method(globalThis, "setInterval", cb => { heartbeat = cb; return { unref() {} }; });
  t.mock.method(globalThis, "clearInterval", () => {});
  t.mock.method(CodexAppServerClient, "connect", async () => ({
    serverRequestPolicy: {}, transport: "direct", stderr: "", exitPromise: new Promise(() => {}),
    setNotificationHandler(fn) { this.notificationHandler = fn; },
    setServerRequestContext(threadId, turnId) { this.serverRequestPolicy = { threadId, turnId }; },
    async close() {},
    async request(method) {
      if (method === "thread/start") return { thread: { id: "thr-1" }, sandbox: { type: "readOnly" } };
      if (method === "turn/start") {
        setImmediate(() => {
          this.notificationHandler?.({ method: "turn/plan/updated", params: { threadId: "thr-1", turnId: "turn-1", plan: [] } });
          heartbeat();
          this.notificationHandler?.({ method: "turn/completed", params: { threadId: "thr-1", turn: { id: "turn-1", status: "completed", items: [], error: null } } });
        });
        return { turn: { id: "turn-1", status: "inProgress", items: [], error: null } };
      }
      throw new Error("Unexpected method " + method);
    }
  }));
  t.mock.method(fs, "appendFileSync", function(file, value, ...args) {
    if (file === logFile && String(value).includes("Progress: thread=")) { heartbeatFailures++; throw failure; }
    return append.call(this, file, value, ...args);
  });
  t.mock.method(fs, "writeSync", function(fd, ...args) {
    if (fd === 2) { warnings++; return 0; }
    return write.call(this, fd, ...args);
  });
  t.mock.method(fs, "renameSync", function(source, target) {
    const record = target === jobFile ? JSON.parse(fs.readFileSync(source, "utf8")) : null;
    if (!failedHandle && record?.threadId === "thr-1") { failedHandle = true; throw failure; }
    return rename.call(this, source, target);
  });
  const updater = createJobProgressUpdater(cwd, id);
  const report = createProgressReporter({ logFile, onEvent: event => {
    updater(event);
    if (event.activity?.length) { callbackFailures++; throw failure; }
  } });
  const execution = await runTrackedJob(jobRecord, async () => {
    const payload = await runAppServerTurn(cwd, { prompt: "fixture", onProgress: event => {
      report(event);
      if (typeof event === "string" && event.startsWith("Progress: thread=thr-1 turn=turn-1;")) {
        heartbeatMessages.push(event);
        throw failure;
      }
    } });
    assert.equal(readJobFile(jobFile).threadId, "thr-1", "failed handle persistence retries on next progress event");
    return { exitStatus: payload.status, jobStatus: "completed", threadId: payload.threadId, turnId: payload.turnId, payload, summary: "done", rendered: "done" };
  });
  assert.equal(execution.exitStatus, 0);
  assert.equal(heartbeatMessages.length, 1);
  assert.equal(failedHandle, true); assert.equal(heartbeatFailures, 1); assert.equal(callbackFailures, 1);
  assert.equal(warnings, 1, "diagnostic failure warning is emitted once");
  assert.equal(readJobFile(jobFile).status, "completed");
});

test("runtime-3: final log failures preserve committed outcomes and persistent review artifact failures record the first error", async t => {
  const cwd = makeTempDir(), id = "final-task", logFile = path.join(cwd, "final.log");
  const failure = Object.assign(new Error("injected write failure"), { code: "EIO" });
  const append = fs.appendFileSync;
  let failures = 0;
  t.mock.method(fs, "appendFileSync", function(file, ...args) {
    if (file === logFile) { failures++; throw failure; }
    return append.call(this, file, ...args);
  });
  const execution = { exitStatus: 0, jobStatus: "completed", payload: { status: 0, turnEnded: true, rawOutput: "done" }, report: { status: "completed" }, summary: "done", rendered: "done" };
  const result = await runTrackedJob({ id, jobClass: "task", workspaceRoot: cwd, logFile }, async () => execution);
  assert.equal(result, execution);
  assert.equal(failures, 1);
  assert.equal(readJobFile(resolveJobFile(cwd, id)).status, "completed");

  // Persistent review resultFile failure records the original error message and clears pid.
  const reviewDir = makeTempDir(), review = { workspaceRoot: reviewDir, id: "review-fail", jobClass: "review",
    rawOutputFile: path.join(reviewDir, "output"), resultFile: path.join(reviewDir, "result") };
  const write = fs.writeFileSync;
  let attempt = 0;
  t.mock.method(fs, "writeFileSync", function(file, ...args) {
    if (file === review.resultFile) throw new Error("artifact write " + ++attempt);
    return write.call(this, file, ...args);
  });
  await assert.rejects(runTrackedJob(review, () => ({ exitStatus: 0, payload: { status: 0, turnEnded: true }, rendered: "Review completed.", summary: "Done" })), /artifact write 1/);
  const failed = readJobFile(resolveJobFile(reviewDir, review.id));
  assert.deepEqual([failed.status, failed.pid, failed.errorMessage], ["failed", null, "artifact write 1"]);
});

test("cancellation accepted during review artifact publication wins the terminal commit", async t => {
  const dir = makeTempDir(), review = { workspaceRoot: dir, id: "review-cancel-race", jobClass: "review",
    rawOutputFile: path.join(dir, "output"), resultFile: path.join(dir, "result") };
  const write = fs.writeFileSync;
  t.mock.method(fs, "writeFileSync", function(file, ...args) {
    if (file === review.rawOutputFile) updateJob(review.workspaceRoot, review.id, () => ({ cancelRequested: { reason: "cancelled_by_user" } }));
    return write.call(this, file, ...args);
  });
  const result = await runTrackedJob(review, () => ({ exitStatus: 0, payload: { status: 0, turnEnded: true }, rendered: "Review completed.", summary: "Done" }));
  assert.deepEqual([result.exitStatus, result.jobStatus], [1, "cancelled"]);
  assert.equal(JSON.parse(fs.readFileSync(review.resultFile, "utf8")).interruptionReason, "cancelled_by_user");
  const saved = readJobFile(resolveJobFile(review.workspaceRoot, review.id));
  assert.deepEqual([saved.status, saved.result.interruptionConfirmed, saved.turnInterruptAttempted ?? false], ["cancelled", true, false]);
});

test("a spawn release token frees only its session's unclaimed reservation", () => {
  const cwd = makeTempDir("release-token-"), session = `session-${path.basename(cwd)}`;
  const token1 = "00000000-0000-4000-8000-000000000001", token2 = "00000000-0000-4000-8000-000000000002";
  assert.equal(reserveAgentName([], { cwd, sessionId: session, preferredName: "Ada", reserveForSpawn: true, releaseToken: token1 }), "Ada");
  assert.equal(releaseSpawnReservation("foreign-session", token1), false);
  assert.equal(releaseSpawnReservation(session, token1), true);
  assert.equal(reserveAgentName([], { cwd, sessionId: session, preferredName: "Ada", reserveForSpawn: true, releaseToken: token2 }), "Ada");
  assert.equal(releaseSpawnReservation(session, token1), false);
  assert.equal(reserveAgentName([], { cwd, sessionId: session, preferredName: "Ada", claimOwner: "nonce-1" }), "Ada");
  assert.equal(releaseSpawnReservation(session, token2), false);
  assert.notEqual(reserveAgentName([], { cwd, sessionId: session, preferredName: "Ada", reserveForSpawn: true, releaseToken: "00000000-0000-4000-8000-000000000003" }), "Ada");
});

test("runtime stop always aborts despite progress or cancellation persistence failures", async t => {
  let tick;
  t.mock.method(globalThis, "setInterval", callback => { tick = callback; return null; });
  for (const fault of ["progress-state", "both", "reentrant"]) {
    const cwd = makeTempDir(), id = `stop-${fault}`;
    writeJobFile(cwd, id, { id, status: "running", ownerAttached: true, leaseExpiresAt: Date.now() + 180000 });
    const file = resolveJobFile(cwd, id), logFile = file.replace(/\.json$/, ".log");
    let progressCalls = 0, persistenceCalls = 0, abortEvents = 0, failedWrites = 0;
    const updater = createJobProgressUpdater(cwd, id);
    const runtime = new JobRuntime(cwd, id, { onProgress: createProgressReporter({ logFile, onEvent: event => {
      progressCalls++;
      if (fault === "progress-state") updater(event);
      if (fault === "reentrant") runtime.stop("owner_state_unavailable");
    } }) });
    runtime.abort.signal.addEventListener("abort", () => { abortEvents++; });
    const append = fs.appendFileSync, rename = fs.renameSync;
    const logWriter = t.mock.method(fs, "appendFileSync", function(target, ...args) {
      if (target === logFile && fault === "both") throw Object.assign(new Error("injected progress failure"), { code: "ENOSPC" });
      return append.call(this, target, ...args);
    });
    const jobWriter = t.mock.method(fs, "renameSync", function(source, target) {
      if (target === file) {
        persistenceCalls++;
        if (fault === "both" || (fault === "progress-state" && persistenceCalls > 1)) {
          failedWrites++;
          throw Object.assign(new Error("injected persistence failure"), { code: "EIO" });
        }
      }
      return rename.call(this, source, target);
    });
    try {
      assert.doesNotThrow(() => runtime.stop("cancelled_by_user"));
      runtime.stop("owner_state_unavailable");
      tick();
      assert.equal(runtime.abort.signal.aborted, true);
      assert.equal(runtime.abort.signal.reason, "cancelled_by_user");
      assert.equal(runtime.reason, "cancelled_by_user");
      assert.equal(abortEvents, 1);
      assert.equal(progressCalls, 1);
      assert.equal(failedWrites, fault === "reentrant" ? 0 : 1);
    } finally { logWriter.mock.restore(); jobWriter.mock.restore(); runtime.close(); }
  }

  // Question resolution observes cancelRequested immediately; terminal commit honors cancelRequested under lock.
  const cwd = makeTempDir(), id = "cancel-question-commit";
  writeJobFile(cwd, id, { id, status: "running", jobClass: "task", workspaceRoot: cwd });
  const runtime = new JobRuntime(cwd, id);
  try {
    const asking = runtime.question({ params: { arguments: { question: "Choose?" }, callId: "cancel-call" } });
    updateJob(cwd, id, () => ({ cancelRequested: { reason: "cancelled_by_user" } }));
    await asking;
    assert.equal(runtime.reason, "cancelled_by_user");
    assert.equal(runtime.abort.signal.aborted, true);
  } finally { runtime.close(); }
  for (const [reason, outcome] of [[null, "completed"], ["cancelled_by_user", "failed"], ["owner_stopped", "completed"]]) {
    const commitId = `commit-${reason ?? "none"}-${outcome}`, resultFile = resolveJobFile(cwd, commitId).replace(/\.json$/, ".result.json");
    const execution = await runTrackedJob({ id: commitId, jobClass: "task", workspaceRoot: cwd, resultFile }, async () => {
      if (reason) updateJob(cwd, commitId, () => ({ cancelRequested: { reason } }));
      const status = outcome === "completed" ? 0 : 1;
      return { exitStatus: status, jobStatus: outcome, payload: { status, turnEnded: true }, report: { status: outcome }, rendered: "done" };
    });
    const expected = reason === "cancelled_by_user" ? "cancelled" : reason ? "interrupted" : outcome;
    const saved = readJobFile(resolveJobFile(cwd, commitId));
    assert.equal(saved.status, expected); assert.equal(execution.report.status, expected);
    if (reason) {
      assert.equal(execution.exitStatus, 1); assert.equal(saved.result.interruptionReason, reason);
      assert.deepEqual(JSON.parse(fs.readFileSync(resultFile)), saved.result);
    } else assert.equal(saved.cancelRequested, undefined);
  }
});
