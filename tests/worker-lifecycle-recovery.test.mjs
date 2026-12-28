import test from 'node:test';
import assert from 'node:assert/strict';
import { lifecycleHarness } from './fake-codex-fixture.mjs';
import { preloadedMain } from './helpers.mjs';
import { unresolvedTask, resolveJobFile } from '../plugins/codex/scripts/lib/state.mjs';
import { buildSingleJobSnapshot, buildStatusSnapshot, isDeadReviewWrapper, reconcileDeadReviewWrapper } from '../plugins/codex/scripts/lib/job-control.mjs';
import { reconcileLostTurn } from '../plugins/codex/scripts/codex-companion.mjs';
const {
  fs, path, makeTempDir, resolveStateDir, run, resolveIsolatedCodexHome, writeJobFile, upsertJob, readJobFile, JobRuntime, renewLease, markOwnerAttachment, adoptJob, ownershipNotice, answerQuestion, spawnOwned, script, alive, fixture, json, directLines, direct, waitUntil
} = await lifecycleHarness();

const storedJob = (f, id) => readJobFile(path.join(resolveStateDir(f.repo, f.env), "jobs", `${id}.json`));

test("cancel --all confirms each active session job and leaves another session's worker running", async () => {
  const f = fixture();
  const first = json(f.call("task", "--fresh", "--detached", "--json", "First worker"));
  const second = json(f.call("task", "--fresh", "--detached", "--json", "Second worker"));
  const other = json(f.call("task", "--fresh", "--detached", "--json", "--session", "other-session", "Other worker"));
  await waitUntil(() => [first, second, other].every(launch => storedJob(f, launch.jobId).turnId));
  const cancelled = json(f.call("cancel", "--all", "--json"));
  assert.deepEqual(new Set(cancelled.jobs.map(outcome => outcome.jobId)), new Set([first.jobId, second.jobId]));
  for (const outcome of cancelled.jobs) {
    assert.equal(outcome.confirmation, "confirmed");
    assert.equal(outcome.status, "cancelled");
    assert.equal(storedJob(f, outcome.jobId).result.interruptionConfirmed, true);
  }
  assert.equal(storedJob(f, other.jobId).status, "running");
  assert.equal(storedJob(f, other.jobId).cancelRequested, undefined);
  assert.deepEqual(json(f.call("cancel", "--all", "--json")).jobs, []);
  assert.equal(json(f.call("cancel", other.jobId, "--json")).confirmation, "confirmed");
});

test("test-home guard rejects real homes and symlink aliases before creating them", () => {
  const dir = makeTempDir();
  for (const value of ["/fixture-real-home/.claude/codex-isolated", "/fixture-real-home/.codex"]) {
    assert.throws(() => resolveIsolatedCodexHome({ ...process.env, CODEX_COMPANION_HOME: value }), /Test-home guard/);
  }
  const alias = path.join(dir, "outside"); fs.symlinkSync(path.dirname(process.env.CODEX_COMPANION_TEST_ROOT), alias);
  assert.throws(() => resolveIsolatedCodexHome({ ...process.env, CODEX_COMPANION_HOME: alias }), /Test-home guard/);
});

test("expired leases cannot be revived before the worker observes expiry", () => {
  const cwd = makeTempDir(), now = Date.now();
  const record = { id: "expired-owner-test", ownerId: "owner", status: "running", jobClass: "task", workspaceRoot: cwd, threadId: "expired-thread",
    leaseSec: 180, leaseRenewedAt: now - 180001, leaseExpiresAt: now - 1,
    pendingQuestion: { id: "q", text: "Choose?", options: [], expiresAt: now + 60000 } };
  writeJobFile(cwd, record.id, record); upsertJob(cwd, record);
  assert.equal(renewLease(cwd, record.id, "owner").leaseExpiresAt, record.leaseExpiresAt);
  assert.equal(renewLease(cwd, record.id).leaseExpiresAt, record.leaseExpiresAt);
  const beforeAttachment = renewLease(cwd, record.id, "owner");
  assert.deepEqual(markOwnerAttachment(cwd, record.id, "owner"), beforeAttachment, "attachment must leave an expired lease and its owner state untouched");
  assert.throws(() => answerQuestion(cwd, record.id, "q", "Do not deliver", "owner"));
  const adopted = adoptJob(cwd, record.id, "new-session");
  assert.equal(adopted.status, "lease_expired"); assert.equal(adopted.ownerId, record.ownerId);
  assert.ok(adopted.continuationCommand.includes("task --continue 'expired-owner-test'"));
  const runtime = new JobRuntime(cwd, record.id, { foreground: true });
  try { assert.equal(runtime.reason, "lease_expired"); } finally { runtime.close(); }
});

test("adoption preserves legacy session scope, rotates every time and rejects cancellation", () => {
  const cwd = makeTempDir();
  const record = { id: "legacy-adopt", ownerId: "legacy-session", status: "running", jobClass: "task", workspaceRoot: cwd, leaseSec: 180, leaseExpiresAt: Date.now() + 180000 };
  writeJobFile(cwd, record.id, record); upsertJob(cwd, record);
  const first = adoptJob(cwd, record.id);
  assert.equal(first.status, "adopted"); assert.equal(first.sessionId, "legacy-session");
  const second = adoptJob(cwd, record.id);
  assert.equal(second.status, "adopted"); assert.notEqual(second.ownerId, first.ownerId);
  const stored = renewLease(cwd, record.id, "legacy-session");
  assert.equal(ownershipNotice(stored, first.ownerId).status, "ownership_moved");
  assert.equal(ownershipNotice(stored, "legacy-session").status, "ownership_moved");
  writeJobFile(cwd, record.id, { ...stored, cancelRequested: { reason: "cancelled_by_user" },
    pendingQuestion: { id: "q", text: "Choose?", options: [], expiresAt: Date.now() + 60000 } });
  const stopping = adoptJob(cwd, record.id);
  assert.equal(stopping.status, "interrupting"); assert.equal(stopping.ownerId, second.ownerId);
  assert.equal(stopping.continuationCommand, null);
  assert.throws(() => answerQuestion(cwd, record.id, "q", "Do not deliver", second.ownerId));
  writeJobFile(cwd, record.id, { ...stored, sessionId: null });
  assert.equal(adoptJob(cwd, record.id).sessionId, null, "Known absence of a session is not a legacy session-ID owner");
});

test("detached fallback spawn failure throws synchronously without an unhandled error", () => {
  const dir = makeTempDir("failed-detached-spawn-");
  const result = run(process.execPath, ["--input-type=module", "-e", `
    import { spawnDetached } from ${JSON.stringify(new URL('../plugins/codex/scripts/lib/process.mjs', import.meta.url).href)};
    let threw = false;
    try {
      spawnDetached(process.execPath, ['-e', ''], { cwd: ${JSON.stringify(path.join(dir, "missing"))}, stdio: 'ignore' });
    } catch (error) { threw = error instanceof Error; }
    await new Promise(resolve => setTimeout(resolve, 50));
    console.log(JSON.stringify({ threw, survived: true }));
  `], { cwd: dir });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { threw: true, survived: true });
});

test("a direct wait whose parent exits stops its worker; unconfirmed interruptions and unlinked records block thread reuse until resolved", async () => {
  const changeServer = (f, patch) => fs.writeFileSync(path.join(f.dir, "fake-codex-state.json"), JSON.stringify({ ...f.state(), ...patch }));
  const privateFile = (f, id) => path.join(resolveStateDir(f.repo, f.env), "jobs", `${id}.json`);
  const f = fixture("lost-turn:owner-stop");
  f.env.CODEX_COMPANION_BROKER_IDLE_SEC = "1";
  const launch = json(f.call("task", "--detached", "--json", "fixture"));
  const processModule = new URL("../plugins/codex/scripts/lib/process.mjs", import.meta.url).href;
  const wrapper = spawnOwned(process.execPath, ["--input-type=module", "-e", `
    import { spawnOwned } from ${JSON.stringify(processModule)};
    const wait = spawnOwned(process.execPath, ${JSON.stringify([script, "wait", launch.jobId, "--owner", launch.ownerId, "--timeout-sec", "60", "--direct"])}, { stdio: ['ignore', 1, 2] });
    wait.on('exit', code => { process.exitCode = code; });
  `], { cwd: f.repo, env: f.env, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "", stderr = "";
  wrapper.stdout.on("data", chunk => { stdout += chunk; }); wrapper.stderr.on("data", chunk => { stderr += chunk; });
  const closed = new Promise(resolve => wrapper.on("close", resolve));
  await waitUntil(() => storedJob(f, launch.jobId).ownerAttached && storedJob(f, launch.jobId).turnId);
  const workerPid = storedJob(f, launch.jobId).pid;
  changeServer(f, { ignoreInterrupt: true });
  wrapper.kill("SIGTERM");
  await closed;
  const stopped = JSON.parse(directLines(stdout).at(-1));
  assert.equal(stderr, "");
  assert.equal(stopped.status, "owner_stopped"); assert.equal(stopped.jobId, launch.jobId);
  assert.equal(stopped.next, `fugato task --to ${launch.agentName}`);
  assert.equal(storedJob(f, launch.jobId).ownerDetachReason, "parent_exit");
  const result = json(f.call("wait", launch.jobId, "--timeout-sec", "60", "--json"), 1);
  assert.equal(result.interruptionReason, "owner_stopped"); assert.equal(result.interruptionConfirmed, false);
  await waitUntil(() => !alive(workerPid));
  const original = storedJob(f, launch.jobId);
  assert.equal(original.status, "interrupted"); assert.equal(original.result.turnEnded, false);
  let offset = f.requests().length;
  const retiring = direct(f.call("task", "--thread", original.threadId, "--direct", "follow up"), 2);
  assert.equal(retiring.status, "blocked"); assert.equal(retiring.blockers[0].code, "thread_busy"); assert.ok(retiring.blockers[0].cancelCommand);
  assert.ok(f.requests().slice(offset).every(request => request.method === "thread/read"));
  await waitUntil(() => !alive(f.requests()[0].serverId));
  offset = f.requests().length;
  const blocked = direct(f.call("task", "--to", launch.agentName, "--direct", "follow up"), 2);
  assert.equal(blocked.status, "blocked"); assert.equal(blocked.blockers[0].code, "thread_busy");
  const cancelCommand = blocked.blockers[0].cancelCommand; assert.ok(cancelCommand);
  assert.deepEqual(f.requests().slice(offset).map(request => request.method), ["thread/read"]);
  changeServer(f, { ignoreInterrupt: false });
  offset = f.requests().length;
  const cancelled = json(run("/bin/sh", ["-c", cancelCommand], { cwd: f.repo, env: f.env }));
  assert.equal(cancelled.confirmation, "confirmed"); assert.equal(cancelled.backgroundTerminals.cleaned, true);
  const saved = storedJob(f, original.id);
  assert.equal(saved.status, "interrupted"); assert.equal(saved.recovered, true);
  assert.equal(saved.result.turnEnded, true); assert.equal(saved.result.interruptionConfirmed, true);
  assert.deepEqual([saved.recovery.source, saved.recovery.threadId, saved.recovery.turnId, saved.recovery.turnStatus],
    ["thread/read", original.threadId, original.turnId, "interrupted"]);
  const cancelReqs = f.requests().slice(offset);
  const interruptIdx = cancelReqs.findLastIndex(request => request.method === "turn/interrupt");
  assert.deepEqual(cancelReqs[interruptIdx].params, { threadId: original.threadId, turnId: original.turnId });
  assert.deepEqual(cancelReqs.slice(interruptIdx + 1).map(request => request.method), ["thread/read", "thread/backgroundTerminals/clean"]);
  assert.equal(direct(f.call("task", "--to", launch.agentName, "--direct", "follow up")).status, "completed");

  // Losing a started job's private record keeps its live server turn blocked until cancelled.
  const indexOnly = fixture("lost-turn:owner-stop");
  indexOnly.env.CODEX_COMPANION_BROKER_IDLE_SEC = "1";
  const indexLaunch = json(indexOnly.call("task", "--detached", "--json", "fixture"));
  await waitUntil(() => storedJob(indexOnly, indexLaunch.jobId).turnId);
  const indexJob = storedJob(indexOnly, indexLaunch.jobId);
  changeServer(indexOnly, { ignoreInterrupt: true });
  process.kill(indexJob.pid, "SIGKILL");
  await waitUntil(() => !alive(indexJob.pid));
  await waitUntil(() => !alive(indexOnly.requests()[0].serverId));
  fs.unlinkSync(privateFile(indexOnly, indexJob.id));
  const missingStatus = json(indexOnly.call("status", indexJob.id, "--json"));
  assert.equal(missingStatus.job.status, "failed"); assert.ok(missingStatus.recovery.recoveryCommand);
  assert.equal(unresolvedTask(storedJob(indexOnly, indexJob.id)), true);
  const pending = json(indexOnly.call("result", indexJob.id), 2);
  assert.equal(pending.status, "unknown"); assert.ok(pending.blockers[0].recoveryCommand);
  assert.equal(direct(indexOnly.call("task", "--thread", indexJob.threadId, "--direct", "fixture"), 2).blockers[0].code, "thread_busy");
  changeServer(indexOnly, { ignoreInterrupt: false });
  assert.equal(json(run("/bin/sh", ["-c", pending.blockers[0].cancelCommand], { cwd: indexOnly.repo, env: indexOnly.env })).confirmation, "confirmed");
  assert.equal(direct(indexOnly.call("task", "--thread", indexJob.threadId, "--direct", "fixture")).status, "completed");
});

const interceptTaskWorkerSpawn = body => `const spawnSync = cp.spawnSync;
  cp.spawnSync = function(command, args, ...rest) {
    if (command === process.execPath && args[0] === '--input-type=module' &&
        JSON.parse(args.at(-1)).args.includes('task-worker')) { ${body} }
    return spawnSync.call(this, command, args, ...rest);
  };`;

function runWithPreload(f, source, args) {
  const preload = path.join(f.dir, "inject.mjs");
  fs.writeFileSync(preload, `import cp from "node:child_process"; import fs from "node:fs"; import { syncBuiltinESMExports } from "node:module";
    ${source}
    syncBuiltinESMExports();`);
  return run(process.execPath, [preloadedMain(f.dir, preload, script), ...args], { cwd: f.repo, env: f.env });
}

// Run every poll due in the same tick together, advancing only the poll clock.
const pollClock = `
  let elapsed = 0, pending = [], tick = () => {};
  const start = Date.now(), timeout = globalThis.setTimeout;
  Date.now = () => start + elapsed;
  globalThis.setTimeout = (fn, ms, ...args) => {
    if (ms !== 100) return timeout(fn, ms, ...args);
    if (!pending.length) setImmediate(() => {
      elapsed += 100;
      tick();
      for (const resolve of pending.splice(0)) resolve();
    });
    pending.push(fn);
  };
`;

test("cancel --all records all 16 intents before the first confirmation and shares the deadline", () => {
  const f = fixture();
  f.env.CODEX_COMPANION_HOME = process.env.CODEX_COMPANION_HOME;
  const files = Array.from({ length: 16 }, (_, i) => {
    const job = { id: "batch-" + i, jobClass: "task", workspaceRoot: f.repo, sessionId: f.env.CODEX_COMPANION_SESSION_ID,
      status: i % 2 ? "queued" : "running", pid: process.pid, backend: i % 3 ? "codex" : "antigravity" };
    upsertJob(f.repo, job);
    return writeJobFile(f.repo, job.id, job);
  });
  const trace = path.join(f.dir, "trace");
  const response = json(runWithPreload(f, pollClock + `
    const files = ${JSON.stringify(files)};
    let first;
    tick = () => { first ??= files.filter(file => JSON.parse(fs.readFileSync(file)).cancelRequested).length; };
    process.on("exit", () => fs.writeFileSync(${JSON.stringify(trace)}, JSON.stringify({ first, elapsed })));
  `, ["cancel", "--all", "--json"]), 2);
  assert.equal(response.jobs.length, 16);
  assert.ok(response.jobs.every(job => job.confirmation === "unconfirmed"));
  assert.deepEqual(JSON.parse(fs.readFileSync(trace)), { first: 16, elapsed: 6000 });
});

test("wait detects a review wrapper dying after the first poll", () => {
  const f = fixture();
  f.env.CODEX_COMPANION_HOME = process.env.CODEX_COMPANION_HOME;
  const job = { id: "review-during-wait", jobClass: "review", workspaceRoot: f.repo, sessionId: f.env.CODEX_COMPANION_SESSION_ID,
    status: "running", pid: 2147483647, threadId: "thread", turnId: "turn" };
  upsertJob(f.repo, job); writeJobFile(f.repo, job.id, job);
  const result = json(runWithPreload(f, pollClock + `
    const kill = process.kill;
    process.kill = (pid, signal) => pid === 2147483647 && signal === 0 && !elapsed ? true : kill(pid, signal);
    process.on("exit", () => fs.writeFileSync(${JSON.stringify(path.join(f.dir, "elapsed"))}, String(elapsed)));
  `, ["wait", job.id, "--timeout-sec", "10", "--json"]), 1);
  assert.equal(result.status, "failed");
  assert.equal(result.blockers[0].code, "review_wrapper_exited");
  assert.equal(result.recovery.turnStatus, "unknown");
  assert.equal(fs.readFileSync(path.join(f.dir, "elapsed"), "utf8"), "100");
});

test("wait backs off unchanged unknown and running reads, resetting on a new handle or stop", () => {
  const f = fixture();
  f.env.CODEX_COMPANION_HOME = process.env.CODEX_COMPANION_HOME;
  const job = { id: "wait-backoff", jobClass: "task", workspaceRoot: f.repo, sessionId: f.env.CODEX_COMPANION_SESSION_ID,
    status: "failed", threadId: "thread", turnId: "original", result: { failureSource: "transport", turnEnded: false } };
  upsertJob(f.repo, job);
  const file = writeJobFile(f.repo, job.id, job), trace = path.join(f.dir, "reads");
  const report = json(runWithPreload(f, pollClock + `
    import { CodexAppServerClient } from ${JSON.stringify(new URL("../plugins/codex/scripts/lib/app-server.mjs", import.meta.url).href)};
    const reads = [], file = ${JSON.stringify(file)};
    CodexAppServerClient.connect = async () => ({
      request: async () => {
        reads.push(elapsed);
        return { thread: { turns: [{ id: "new", status: "inProgress" }] } };
      }, close() {}
    });
    tick = () => {
      if (elapsed !== 3500 && elapsed !== 7000) return;
      const job = JSON.parse(fs.readFileSync(file));
      if (elapsed === 3500) job.turnId = "new";
      else job.cancelRequested = { reason: "cancelled_by_user" };
      fs.writeFileSync(file, JSON.stringify(job));
    };
    process.on("exit", () => fs.writeFileSync(${JSON.stringify(trace)}, JSON.stringify(reads)));
  `, ["wait", job.id, "--timeout-sec", "9", "--json"]));
  assert.equal(report.status, "running");
  assert.equal(report.recovery.status, "running");
  assert.deepEqual(JSON.parse(fs.readFileSync(trace)), [0, 1000, 3000, 3500, 4500, 6500, 7000, 8000]);
});

test("private PID receipts recover dead workers, fence late claims, and confirm cancelled abandoned reservations", () => {
  const f = fixture("review-ok");
  f.env.CODEX_COMPANION_HOME = process.env.CODEX_COMPANION_HOME;
  const launch = json(runWithPreload(f, interceptTaskWorkerSpawn("return {status: 0, stdout: '2147483647'};"),
    ["task", "--background", "--json", "Dispatch"]));
  assert.equal(storedJob(f, launch.jobId).pid, 2147483647);
  const seed = (id, patch) => {
    const job = { id, jobClass: "task", workspaceRoot: f.repo, sessionId: f.env.CODEX_COMPANION_SESSION_ID,
      launcherPid: 2147483647, pid: null, createdAt: "2000-01-01T00:00:00.000Z", status: "queued",
      turnSubmission: null, startedAt: null, ...patch };
    upsertJob(f.repo, job); writeJobFile(f.repo, job.id, job);
    return job;
  };
  const dead = seed("task-dead-reservation", {});
  assert.equal(json(f.call("status", dead.id, "--json")).job.status, "failed");
  assert.equal(storedJob(f, dead.id).result.turnStatus, "notStarted");
  assert.equal(f.call("task-worker", "--job-id", dead.id).status, 0);
  assert.equal(storedJob(f, dead.id).executionClaim, undefined);
  assert.equal(json(f.call("status", launch.jobId, "--json")).job.status, "failed");
  // An abandoned reservation with accepted cancellation records a confirmed stop before turn start.
  const cancelled = seed("task-abandoned-cancel", { cancelRequested: { reason: "cancelled_by_user" } });
  json(f.call("status", cancelled.id, "--json"));
  const saved = storedJob(f, cancelled.id);
  assert.deepEqual([saved.status, saved.result.turnStatus, saved.result.interruptionReason, saved.result.interruptionConfirmed],
    ["cancelled", "notStarted", "cancelled_by_user", true]);
  const interrupted = seed("task-abandoned-interrupt", { cancelRequested: { reason: "owner_lost" } });
  for (const [id, status] of [[cancelled.id, "cancelled"], [interrupted.id, "interrupted"]]) {
    const wait = json(f.call("wait", id, "--json"), 1);
    const details = json(f.call("result", id, "--details"), 1);
    const native = json(f.call("result", id, "--report"), 1);
    assert.deepEqual([wait.status, details.status, native.status], [status, status, status]);
    for (const report of [wait, details]) {
      assert.equal(report.interruptionConfirmed, true);
      assert.equal(report.recovery.source, "launcher-liveness");
      assert.equal(report.turnResolution, "notStarted");
    }
  }
});

test("definitive spawn failure settles immediately while an ambiguous handshake allows a claim", () => {
  for (const definitive of [true, false]) {
    const f = fixture("review-ok");
    f.env.CODEX_COMPANION_HOME = process.env.CODEX_COMPANION_HOME;
    const failure = runWithPreload(f, interceptTaskWorkerSpawn("return {status: null, stdout: '', error: new Error('lost handshake')};") +
      `cp.spawn = () => { throw Object.assign(new Error('fallback failed'), {firstSpawnFailed: ${definitive}}); };`,
    ["task", "--background", "--json", "Dispatch"]);
    assert.equal(failure.status, 1);
    const [job] = JSON.parse(fs.readFileSync(path.join(resolveStateDir(f.repo, f.env), "state.json"), "utf8")).jobs;
    assert.equal(job.status, definitive ? "failed" : "queued");
    if (definitive) assert.equal(storedJob(f, job.id).result.turnStatus, "notStarted");
    else {
      assert.ok(storedJob(f, job.id).launchUncertainAt);
      assert.equal(json(f.call("status", job.id, "--json")).job.status, "queued");
      const claimed = f.call("task-worker", "--job-id", job.id);
      assert.equal(claimed.status, 0, claimed.stderr);
      assert.equal(storedJob(f, job.id).status, "completed");
    }
  }
});

test("implicit cancel interrupts the exact turn when its wrapper dies before or after stop acceptance", async t => {
  for (const during of [false, true]) {
    const f = fixture("lost-turn:inProgress");
    f.env.CODEX_COMPANION_HOME = process.env.CODEX_COMPANION_HOME;
    const now = Math.floor(Date.now() / 1000);
    fs.writeFileSync(path.join(f.dir, "fake-codex-state.json"), JSON.stringify({ appServerStarts: 0, threads: [
      { id: "thread", cwd: f.repo, createdAt: now, updatedAt: now, turns: [{ id: "turn", status: "inProgress", items: [], startedAt: now, completedAt: null }] }
    ] }));
    const id = `dead-implicit-${during}`, file = resolveJobFile(f.repo, id);
    let pid = 2147483647, exited;
    if (during) {
      const ready = path.join(f.dir, "wrapper-ready");
      const wrapper = spawnOwned(process.execPath, ["-e",
        'const fs=require("node:fs");fs.writeFileSync(process.argv[2],"1");setInterval(()=>{try{if(JSON.parse(fs.readFileSync(process.argv[1])).cancelRequested)process.exit();}catch{}},20);',
        file, ready], { cwd: f.repo, env: f.env, stdio: "ignore" });
      exited = new Promise(resolve => wrapper.once("exit", resolve));
      t.after(() => { if (wrapper.exitCode === null && !wrapper.signalCode) wrapper.kill(); });
      await waitUntil(() => fs.existsSync(ready));
      pid = wrapper.pid;
    }
    const job = { id, workspaceRoot: f.repo, sessionId: f.env.CODEX_COMPANION_SESSION_ID, ownerId: "owner",
      jobClass: "task", kind: "task", request: { cwd: f.repo }, createdAt: new Date().toISOString(), status: "running",
      threadId: "thread", turnId: "turn", pid, logFile: path.join(f.dir, "worker.log") };
    upsertJob(f.repo, job); writeJobFile(f.repo, job.id, job);
    const cancel = spawnOwned(process.execPath, [script, "cancel", "--json"], { cwd: f.repo, env: f.env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    cancel.stdout.on("data", chunk => { stdout += chunk; }); cancel.stderr.on("data", chunk => { stderr += chunk; });
    const report = json(await new Promise(resolve => cancel.once("close", status => resolve({ status, stdout, stderr }))));
    assert.equal(report.status, "cancelled");
    assert.equal(report.confirmation, "confirmed");
    assert.equal(report.turnInterrupted, true);
    assert.ok(f.requests().some(r => r.method === "turn/interrupt" && r.params.threadId === "thread" && r.params.turnId === "turn"));
    if (exited) await exited;
  }
});

test("a cancelled unsubmitted job, report, artifact and cancel reply agree", () => {
  const f = fixture("review-ok");
  f.env.CODEX_COMPANION_HOME = process.env.CODEX_COMPANION_HOME;
  const job = { id: "unsubmitted-cancel", workspaceRoot: f.repo, sessionId: f.env.CODEX_COMPANION_SESSION_ID, ownerId: "owner",
    jobClass: "task", kind: "task", request: { cwd: f.repo }, createdAt: new Date().toISOString(), status: "failed",
    turnSubmission: null, threadId: null, logFile: path.join(f.dir, "worker.log") };
  upsertJob(f.repo, job); writeJobFile(f.repo, job.id, job);
  const reply = json(f.call("cancel", job.id, "--json"));
  const saved = storedJob(f, job.id);
  assert.deepEqual([reply.status, saved.status, saved.report.status, saved.result.workerStatus], Array(4).fill("cancelled"));
  assert.equal(saved.turnResolution, "notStarted");
  assert.equal(saved.result.turnEnded, true);
  assert.equal(readJobFile(saved.resultFile).interruptionReason, "cancelled_by_user");
  for (const output of [reply, json(f.call("cancel", job.id, "--json"))]) {
    assert.deepEqual([output.confirmation, output.turnInterruptAttempted, output.turnInterrupted], ["confirmed", false, false]);
  }
});

test("wait leaves a live index-only launch intact and recovers an abandoned one", () => {
  const f = fixture("review-ok");
  f.env.CODEX_COMPANION_HOME = process.env.CODEX_COMPANION_HOME;
  const id = "launch-index-only";
  upsertJob(f.repo, { id, workspaceRoot: f.repo, sessionId: f.env.CODEX_COMPANION_SESSION_ID, ownerId: "owner",
    jobClass: "task", direct: true, launcherPid: process.pid, status: "queued", createdAt: new Date().toISOString() });
  const args = ["wait", id, "--owner", "owner", "--timeout-sec", "1", "--direct"];
  assert.equal(direct(f.call(...args)).status, "queued");
  assert.equal(fs.existsSync(resolveJobFile(f.repo, id)), false);
  upsertJob(f.repo, { id, launcherPid: 2147483647 });
  assert.equal(direct(f.call(...args), 1).status, "failed");
  assert.equal(storedJob(f, id).turnResolution, "notStarted");
});

test("cancel --all confirms recovered review stops only with proof submission never started", () => {
  for (const [id, submission, turnId, confirmed] of [
    ["review-before", null, null, true],
    ["review-uncertain", { threadId: "t" }, null, false],
    ["review-legacy", undefined, null, false],
    ["review-started", null, "turn", false]
  ]) {
    const cwd = makeTempDir("review-stop-"), sessionId = "review-session";
    // The stop is already durable when the wrapper disappears. cancel --all's
    // status check reconciles it before reading the outcome of the stop.
    const record = { id, jobClass: "review", workspaceRoot: cwd, sessionId, status: "queued",
      pid: 2147483647, turnSubmission: submission, turnId, cancelRequested: { reason: "cancelled_by_user" } };
    writeJobFile(cwd, id, record);
    upsertJob(cwd, record);
    const result = run(process.execPath, [script, "cancel", "--all", "--json"], { cwd, env: { CODEX_COMPANION_SESSION_ID: sessionId } });
    const saved = readJobFile(resolveJobFile(cwd, id));
    for (const outcome of [saved.result, saved.report]) {
      assert.equal(outcome.turnResolution, confirmed ? "notStarted" : "unknown", id);
      assert.equal(outcome.turnEnded, confirmed, id);
      assert.equal(outcome.interruptionConfirmed, confirmed, id);
    }
    const [outcome] = json(result, confirmed ? 0 : 2).jobs;
    assert.equal(outcome.status, confirmed ? "cancelled" : "interrupt_unconfirmed");
    assert.equal(outcome.confirmation, confirmed ? "confirmed" : "unconfirmed");
  }
});

test("dead review wrapper reconciles to terminal unknown outcome while preserving live reviews", () => {
  const cwd = makeTempDir("dead-review-");
  const deadPid = 2147483647, jobsDir = path.join(resolveStateDir(cwd), "jobs");
  fs.mkdirSync(jobsDir, { recursive: true });
  const seed = (id, patch) => {
    const record = { id, jobClass: "review", workspaceRoot: cwd, status: "running", phase: "reviewing",
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      rawOutputFile: path.join(jobsDir, `${id}.output.txt`), resultFile: path.join(jobsDir, `${id}.result.json`),
      turnSubmission: { at: new Date().toISOString(), transport: "broker", threadId: `thr_${id}` },
      threadId: `thr_${id}`, turnId: `turn_${id}`, ...patch };
    upsertJob(cwd, record); writeJobFile(cwd, id, record);
    return record;
  };
  const deadSingle = seed("review-dead-single", { pid: deadPid });
  const deadList = seed("review-dead-list", { pid: deadPid });
  const liveWrapper = seed("review-live-wrapper", { pid: process.pid });
  const liveLauncher = seed("review-live-launcher", { pid: deadPid, launcherPid: process.pid });
  const liveOwner = seed("review-live-owner", { pid: deadPid, ownerAttached: true, ownerWaitPid: process.pid });
  const noPid = seed("review-no-pid", {});

  assert.equal(isDeadReviewWrapper(deadSingle), true);
  for (const live of [liveWrapper, liveLauncher, liveOwner, noPid]) assert.equal(isDeadReviewWrapper(live), false, live.id);

  const single = buildSingleJobSnapshot(cwd, deadSingle.id);
  assert.equal(single.job.status, "failed");
  assert.equal(single.job.pid, null);
  assert.equal(single.job.turnEnded, false);
  assert.equal(single.job.turnResolution, "unknown");
  assert.equal(single.job.recovered, true);
  assert.equal(single.job.blockers[0].code, "review_wrapper_exited");
  assert.equal(single.job.blockers[0].threadId, deadSingle.threadId);
  assert.equal(single.job.blockers[0].turnId, deadSingle.turnId);
  assert.equal(fs.existsSync(deadSingle.resultFile), true);
  assert.equal(fs.existsSync(deadSingle.rawOutputFile), true);
  assert.equal(reconcileDeadReviewWrapper(cwd, deadSingle), null, "already-reconciled dead review is idempotent");

  const all = buildStatusSnapshot(cwd);
  const runningIds = new Set(all.running.map(j => j.id));
  assert.equal(runningIds.has(deadSingle.id), false);
  assert.equal(runningIds.has(deadList.id), false);
  for (const live of [liveWrapper, liveLauncher, liveOwner, noPid]) assert.equal(runningIds.has(live.id), true, live.id);
  const listedDead = [all.latestFinished, ...all.recent].filter(Boolean).find(j => j.id === deadList.id);
  assert.equal(listedDead?.status, "failed");
  assert.equal(listedDead.turnResolution, "unknown");
  assert.equal(listedDead.blockers[0].code, "review_wrapper_exited");
  assert.equal(buildSingleJobSnapshot(cwd, liveWrapper.id).job.status, "running");

  const compactResult = json(run(process.execPath, [script, "result", deadSingle.id], { cwd }), 1);
  assert.equal(compactResult.status, "failed");
  assert.equal(compactResult.blockers[0].code, "review_wrapper_exited");
  assert.match(compactResult.blockers[0].message, /thr_review-dead-single/);
  assert.equal(compactResult.next, null);
  const detailsResult = json(run(process.execPath, [script, "result", deadSingle.id, "--details"], { cwd }), 1);
  assert.equal(detailsResult.errorCode, "review_wrapper_exited");
  assert.equal(detailsResult.turnEnded, false);
  assert.equal(detailsResult.turnResolution, "unknown");
  assert.equal(detailsResult.recovery.turnStatus, "unknown");
  assert.equal(detailsResult.blockers[0].code, "review_wrapper_exited");
  const partial = readJobFile(resolveJobFile(cwd, deadList.id));
  writeJobFile(cwd, deadList.id, { ...partial, report: undefined, result: { ...partial.result, blockers: [] } });
  const fallbackDetails = json(run(process.execPath, [script, "result", deadList.id, "--details"], { cwd }), 1);
  assert.equal(fallbackDetails.blockers[0].code, "review_wrapper_exited");
  assert.equal(fallbackDetails.turnResolution, "unknown");
  assert.equal(fallbackDetails.turnEnded, false);
  assert.equal(fallbackDetails.recovery.turnStatus, "unknown");
});

test("reconcileLostTurn attaches an unclaimed in-progress turn handle only when attribution is unique", async t => {
  const prevHome = process.env.CODEX_COMPANION_HOME;
  const dir = makeTempDir("reconcile-unclaimed-"), cwd = path.join(dir, "repo");
  fs.mkdirSync(cwd);
  process.env.CODEX_COMPANION_HOME = path.join(dir, "isolated");
  t.after(() => { process.env.CODEX_COMPANION_HOME = prevHome; });
  const nowSec = Math.floor(Date.now() / 1000), createdAt = new Date(nowSec * 1000).toISOString();
  const seed = (id, threadId) => {
    const record = { id, workspaceRoot: cwd, jobClass: "task", status: "failed", threadId, turnId: null,
      createdAt, startedAt: createdAt, result: { status: 1, failureSource: "transport", turnEnded: false } };
    upsertJob(cwd, record); writeJobFile(cwd, id, record);
    return record;
  };
  const unique = seed("lost-handle-unique", "thr-unclaimed");
  const attached = await reconcileLostTurn(cwd, unique, {
    turnResult: { threadId: "thr-unclaimed", turnId: "turn_1", turnStatus: "inProgress", turnStartedAt: nowSec }
  });
  assert.equal(attached.outcome, "in_progress");
  assert.equal(attached.recovery.source, "thread/read");
  assert.equal(attached.recovery.turnId, "turn_1");
  assert.equal(attached.recovery.turnStatus, "inProgress");
  assert.equal(readJobFile(resolveJobFile(cwd, unique.id)).turnId, "turn_1");
  const first = seed("lost-handle-a", "thr-ambiguous");
  seed("lost-handle-b", "thr-ambiguous");
  const ambiguous = await reconcileLostTurn(cwd, first, {
    turnResult: { threadId: "thr-ambiguous", turnId: "turn_2", turnStatus: "inProgress", turnStartedAt: nowSec }
  });
  assert.equal(ambiguous.outcome, "unknown");
  assert.equal(readJobFile(resolveJobFile(cwd, first.id)).turnId, null);
});
