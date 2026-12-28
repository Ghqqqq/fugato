import test from 'node:test';
import assert from 'node:assert/strict';
import { lifecycleHarness } from './fake-codex-fixture.mjs';
import { ACTIVITY_RETAINED_MAX, ACTIVITY_PENDING_MAX } from '../plugins/codex/scripts/lib/activity.mjs';
import { createJobProgressUpdater } from '../plugins/codex/scripts/lib/tracked-jobs.mjs';
import { buildWorkerReport } from '../plugins/codex/scripts/lib/worker-report.mjs';
import { buildSingleJobSnapshot } from '../plugins/codex/scripts/lib/job-control.mjs';
import { fullReport, directReport, markOwnerAttachment, requestCancel } from '../plugins/codex/scripts/lib/job-runtime.mjs';
import { mapPermissionPolicy } from '../plugins/codex/scripts/lib/permission-policy.mjs';
import { resolveSessionMarkersRoot } from '../plugins/codex/scripts/lib/session-markers.mjs';
const {
  fs, path, makeTempDir, resolveStateDir, run, writeJobFile, upsertJob, updateJob, readJobFile, resolveJobFile, JobRuntime, pauseAdjustment, renewLease, leaseSnapshot, adoptJob, ownerLost, activityReader, spawnOwned, script, alive, fixture, json, directLines, direct, waitUntil, patchJob, job
} = await lifecycleHarness();

const storedJob = (f, id) => readJobFile(path.join(resolveStateDir(f.repo, f.env), "jobs", `${id}.json`));

// Patch a mutable fake Codex binary to emit 35x100 fileChange events once gated, then complete on release.
function installBurstCodex(dir) {
  const binary = path.join(dir, "codex"), gate = path.join(dir, "burst-start");
  const branch = 'if (BEHAVIOR === "w5-parent" || BEHAVIOR === "w5-working") {';
  const heldTimer = "const timer = null; // Held open until an explicit fixture release or turn/interrupt.";
  let source = fs.readFileSync(binary, "utf8");
  assert.ok(source.includes(branch));
  source = source.replace(branch, `${branch}
          let burst = 0;
          const burstTimer = setInterval(() => {
            if (!fs.existsSync(${JSON.stringify(gate)})) return;
            if (loadState().lastInterrupt || burst === 35) { clearInterval(burstTimer); return; }
            burst += 1;
            const changes = Array.from({ length: 100 }, (_, i) => ({
              path: "synthetic/" + burst + "/" + i + "/" + "x".repeat(170), kind: { type: "update" }
            }));
            send({ method: "item/completed", params: { threadId: thread.id, turnId, item: { id: "burst-" + burst, type: "fileChange", changes } } });
          }, 40);`);
  const completionTimer = `const timer = setInterval(() => {
    if (!fs.existsSync(${JSON.stringify(gate + "-finish")})) return;
    clearInterval(timer);
    emitTurnCompleted(thread.id, turnId, { completed: { type: "agentMessage", id: "fixture-done", text: "Completed fixture work.", phase: "final_answer" } });
  }, 25);`;
  const branchStart = source.indexOf(branch);
  assert.ok(source.indexOf(heldTimer, branchStart) >= 0);
  source = source.slice(0, branchStart) + source.slice(branchStart).replace(heldTimer, completionTimer);
  fs.writeFileSync(binary, source);
  return gate;
}

for (const mode of ["--direct", "--follow"]) {
  test(`a ${mode} launch is owned before the detached PID handshake returns`, async () => {
    const f = fixture(), gate = path.join(f.dir, "handshake"), preload = path.join(f.dir, "hold-handshake.mjs");
    fs.writeFileSync(preload, `import cp from "node:child_process"; import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      const spawnSync = cp.spawnSync;
      cp.spawnSync = function(command, args, ...rest) {
        const result = spawnSync.call(this, command, args, ...rest);
        if (command === process.execPath && args[0] === "--input-type=module" && args.at(-1).includes("task-worker")) {
          const worker = JSON.parse(args.at(-1)).args;
          fs.writeFileSync(${JSON.stringify(gate)}, worker[worker.indexOf("--job-id") + 1]);
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
        }
        return result;
      };
      syncBuiltinESMExports();`);
    const launcher = spawnOwned(process.execPath, ["--import", preload, script, "task", mode, "--fresh", "fixture"],
      { cwd: f.repo, env: f.env, stdio: "ignore" });
    const exited = new Promise(resolve => launcher.once("exit", resolve));
    try {
      const id = await waitUntil(() => fs.existsSync(gate) && fs.readFileSync(gate, "utf8"));
      const before = storedJob(f, id);
      launcher.kill("SIGKILL");
      await exited;
      assert.equal(before.ownerAttached, true);
      assert.equal(before.ownerWaitPid, launcher.pid);
      assert.ok(before.ownerWaitToken);
      // Expire the silent owner's grace without waiting for the long direct lease.
      patchJob(f, id, { leaseRenewedAt: Date.now() - 60000 });
      const stopped = await waitUntil(() => { const current = storedJob(f, id); return current.status === "interrupted" && current; });
      assert.equal(stopped.result.interruptionReason, "owner_lost");
      assert.equal(stopped.result.interruptionConfirmed, true);
    } finally {
      if (launcher.exitCode === null && !launcher.signalCode) launcher.kill("SIGKILL");
      await exited;
    }
  });
}

test("owner lease expiry interrupts a running worker", async () => {
  const f = fixture(), launch = json(f.call("task", "--detached", "--json", "--lease-sec", "180", "--owner", "fixture-owner", "fixture"));
  await waitUntil(() => storedJob(f, launch.jobId).turnId);
  const initial = storedJob(f, launch.jobId).leaseRenewedAt ?? 0;
  const waiter = spawnOwned(process.execPath, [script, "status", launch.jobId, "--owner", "fixture-owner", "--wait", "--timeout-ms", "30000", "--poll-interval-ms", "100", "--json"], { cwd: f.repo, env: f.env, stdio: ["ignore", "pipe", "pipe"] });
  let waitOut = "", waitErr = "";
  waiter.stdout.on("data", chunk => { waitOut += chunk; }); waiter.stderr.on("data", chunk => { waitErr += chunk; });
  const waitDone = new Promise(resolve => waiter.once("close", status => resolve({ status, stdout: waitOut, stderr: waitErr })));
  try {
    const first = await waitUntil(() => { const renewed = storedJob(f, launch.jobId).leaseRenewedAt; return renewed > initial && renewed; });
    await waitUntil(() => storedJob(f, launch.jobId).leaseRenewedAt > first);
    assert.equal(storedJob(f, launch.jobId).status, "running");
    patchJob(f, launch.jobId, { leaseExpiresAt: Date.now() - 1 });
    assert.equal(json(await waitDone).job.status, "interrupted");
  } finally {
    if (waiter.exitCode === null && !waiter.signalCode) waiter.kill("SIGTERM");
    await waitDone;
  }
  await waitUntil(() => storedJob(f, launch.jobId).status === "interrupted");
  const result = json(f.call("wait", launch.jobId, "--json", "--report"), 1);
  assert.equal(result.status, "interrupted"); assert.equal(result.interruptionReason, "lease_expired"); assert.equal(result.interruptionConfirmed, true);
  assert.ok(result.continuationCommand.includes(`task --continue '${launch.jobId}' --cwd '${f.repo}' --follow --report --json`));
  const late = json(f.call("wait", launch.jobId, "--owner", launch.ownerId, "--json"), 1);
  assert.equal(late.interruptionReason, "lease_expired");
  assert.equal(f.state().nextTurnId, 2, "Late owner polling must not start a new turn");
  assert.equal(json(f.call("result", launch.jobId, "--json")).storedJob.report.continuationCommand, result.continuationCommand);
});

test("task-worker SIGTERM resolves a pending question and confirms its turn interruption", async () => {
  const f = fixture("w5-parent"), launch = json(f.call("task", "--detached", "--json", "fixture"));
  const pending = json(f.call("wait", launch.jobId, "--json"));
  const owned = job(f, launch.jobId);
  process.kill(owned.pid, "SIGTERM");
  const done = json(f.call("wait", launch.jobId, "--after-question", pending.question.id, "--json", "--report"), 1);
  assert.equal(done.interruptionReason, "signal_sigterm"); assert.equal(done.interruptionConfirmed, true);
  assert.equal(done.turnId, pending.turnId);
  await waitUntil(() => !alive(owned.pid));
});

test("cancelling a foreground review records interruption metadata and rendered output", async () => {
  const f = fixture("w5-review");
  const child = spawnOwned(process.execPath, [script, "review", "--scope", "working-tree"], { cwd: f.repo, env: f.env, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "", stderr = "";
  child.stdout.on("data", chunk => { stdout += chunk; }); child.stderr.on("data", chunk => { stderr += chunk; });
  const done = new Promise(resolve => child.once("close", status => resolve({ status, stdout, stderr })));
  try {
    const id = await waitUntil(() => /Job handle: ([^;]+);/.exec(stderr)?.[1]);
    const initial = await waitUntil(() => { const current = storedJob(f, id); return current?.turnId && current; });
    assert.equal(json(f.call("cancel", id, "--json")).confirmation, "confirmed");
    const exit = await done;
    assert.equal(exit.status, 1, exit.stderr);
    assert.equal(exit.stdout, "Review interrupted.\n");
    const stopped = storedJob(f, id);
    assert.equal(stopped.status, "cancelled");
    assert.equal(stopped.result.interruptionReason, "cancelled_by_user");
    assert.equal(stopped.result.interruptionConfirmed, true);
    assert.equal(f.state().lastInterrupt.turnId, initial.turnId);
  } finally {
    if (child.exitCode === null && !child.signalCode) child.kill("SIGTERM");
    await done;
  }
});

test("parent exit interrupts foreground work during startup and with closed stderr", async () => {
  for (const scenario of ["startup", "closed-stderr"]) {
    const f = fixture("w5-working", scenario === "startup" ? { mutable: true } : undefined);
    const probing = path.join(f.dir, "probing"), release = path.join(f.dir, "release-probe");
    if (scenario === "startup") {
      const binary = path.join(f.dir, "codex"), anchor = 'const fs = require("node:fs");';
      const source = fs.readFileSync(binary, "utf8");
      assert.ok(source.includes(anchor));
      fs.writeFileSync(binary, source.replace(anchor, `${anchor}
        if (process.argv.includes('--version') && !fs.existsSync(${JSON.stringify(release)})) {
          fs.writeFileSync(${JSON.stringify(probing)}, 'ready');
          while (!fs.existsSync(${JSON.stringify(release)})) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
        }`));
    }
    json(run(process.execPath, [script, "journal", "start", "--json"], {
      cwd: f.repo, env: f.env, input: JSON.stringify({ goal: "Persist foreground interruption", criteria: [] })
    }));
    const processModule = new URL("../plugins/codex/scripts/lib/process.mjs", import.meta.url).href;
    const parent = spawnOwned(process.execPath, ["--input-type=module", "-e", `
      import { spawnOwned } from ${JSON.stringify(processModule)};
      const child = spawnOwned(process.execPath, ${JSON.stringify([script, "task", "--fresh", "--json", "fixture"])}, { stdio: ['ignore', 'ignore', 2] });
      child.on('exit', code => { process.exitCode = code; });
    `], { cwd: f.repo, env: f.env, stdio: ["ignore", "ignore", "pipe"] });
    const parentExit = new Promise(resolve => parent.once("exit", resolve));
    let stderr = ""; parent.stderr.on("data", chunk => { stderr += chunk; });
    const id = await waitUntil(() => /Job handle: ([^;]+);/.exec(stderr)?.[1]);
    const read = () => storedJob(f, id);
    if (scenario === "startup") await waitUntil(() => fs.existsSync(probing));
    const initial = scenario === "startup" ? read() : await waitUntil(() => { const current = read(); return current.turnId && current; });
    assert.equal(initial.status, "running");
    if (scenario === "closed-stderr") {
      const closed = new Promise(resolve => parent.stderr.once("close", resolve));
      parent.stderr.destroy();
      await closed;
    }
    parent.kill("SIGKILL");
    await parentExit;
    if (scenario === "startup") fs.writeFileSync(release, "go");
    await waitUntil(() => !alive(initial.pid) && !alive(parent.pid));
    const stopped = read();
    assert.equal(stopped.status, "interrupted");
    assert.equal(stopped.result.interruptionReason, "parent_exit");
    assert.equal(stopped.result.interruptionConfirmed, true);
    if (scenario === "startup") {
      assert.ok(!stopped.turnId);
      assert.equal(stopped.result.turnStatus, "notStarted");
      const requests = fs.existsSync(path.join(f.dir, "fake-codex-state.json.requests.jsonl")) ? f.requests() : [];
      assert.ok(!requests.some(request => ["thread/start", "thread/resume", "turn/start"].includes(request.method)));
    } else assert.equal(f.state().lastInterrupt.turnId, initial.turnId);
    const runDir = path.join(stopped.runStateDir, "runs", stopped.runId);
    const finishes = fs.readFileSync(path.join(runDir, "journal.jsonl"), "utf8").trim().split("\n").map(JSON.parse).filter(event => event.type === "job_finished");
    assert.equal(finishes.length, 1);
    assert.equal(finishes[0].status, "interrupted");
    assert.equal(JSON.parse(fs.readFileSync(path.join(runDir, finishes[0].report), "utf8")).interruptionReason, "parent_exit");
    const details = json(f.call("result", id, "--details"), 1);
    assert.equal(details.status, "interrupted");
    assert.equal(read().leaseExpiresAt, stopped.leaseExpiresAt);
  }
});

test("pause adjustment excludes suspended time, caps timestamps and preserves owner-loss grace", t => {
  let now = 100000, tick;
  t.mock.method(Date, "now", () => now);
  t.mock.method(globalThis, "setInterval", callback => { tick = callback; return null; });
  const cwd = makeTempDir(), gap = 7000;
  for (const first of ["worker", "owner"]) {
    const id = `pause-${first}`;
    const record = { id, status: "running", ownerId: "owner", ownerAttached: true,
      leaseSec: 6, leaseRenewedAt: now, leaseExpiresAt: now + 6000 };
    writeJobFile(cwd, id, record);
    const runtime = new JobRuntime(cwd, id);
    try {
      now += gap;
      if (first === "owner") assert.equal(renewLease(cwd, id, "owner").leaseExpiresAt, record.leaseExpiresAt);
      tick();
      const shifted = readJobFile(resolveJobFile(cwd, id));
      assert.equal(runtime.reason, null);
      assert.equal(shifted.lastPauseMs, gap);
      assert.equal(shifted.leaseRenewedAt, now);
      assert.equal(shifted.leaseExpiresAt, now + 6000);
      assert.equal(renewLease(cwd, id, "owner").leaseExpiresAt, now + 6000);
      assert.equal(ownerLost(shifted, now + 4999), false);
      assert.equal(ownerLost(shifted, now + 5000), true);
      const renewedFirst = { ...record, leaseRenewedAt: now, leaseExpiresAt: now + 6000 };
      assert.equal(pauseAdjustment(renewedFirst, gap, now).leaseRenewedAt, now);
      assert.equal(pauseAdjustment({ ...record, budget: { maxMinutes: 1, consumedMs: 250, runningSince: now - gap - 250 } }, gap, now).budget.runningSince, now - 250);
      assert.equal(pauseAdjustment({ ...record, cancelRequested: {} }, gap, now), null);
      assert.equal(pauseAdjustment({ ...record, status: "completed" }, gap, now), null);
    } finally { runtime.close(); }
  }
  const lease = { status: "running", leaseSec: 180, leaseRenewedAt: 1000, leaseExpiresAt: 181000 };
  assert.equal(leaseSnapshot(lease, 65999).orphaned, false);
  assert.equal(leaseSnapshot(lease, 66000).orphaned, true);
  const directLease = { ...lease, direct: true, leaseSec: 1800, leaseExpiresAt: 1801000 };
  assert.equal(leaseSnapshot(directLease, 900999).orphaned, false);
  assert.equal(leaseSnapshot(directLease, 901000).orphaned, true);
});

test("an owner renewal refused just after wake succeeds after the worker's pause adjustment", t => {
  const cwd = makeTempDir(), gap = 30 * 60 * 1000, now = Date.now();
  t.mock.method(Date, "now", () => now);
  const record = { id: "paused-owner-test", ownerId: "owner", status: "running", ownerAttached: true, leaseSec: 180, leaseRenewedAt: now - gap - 500, leaseExpiresAt: now - gap - 500 + 180000 };
  writeJobFile(cwd, record.id, record);
  assert.deepEqual(renewLease(cwd, record.id, "owner"), record, "expiry still refuses renewal before the wake tick");
  const shifted = updateJob(cwd, record.id, current => pauseAdjustment(current, gap, now));
  assert.equal(shifted.leaseRenewedAt, now - 500);
  const renewed = renewLease(cwd, record.id, "owner");
  assert.equal(renewed.leaseRenewedAt, now); assert.equal(renewed.leaseExpiresAt, now + 180000);
});

test("watchdog rechecks stale ownership and lease observations before cancelling or aborting", t => {
  let now = 100000, tick;
  t.mock.method(Date, "now", () => now);
  t.mock.method(globalThis, "setInterval", callback => { tick = callback; return null; });
  for (const action of ["adopt", "lease-renewed"]) {
    const cwd = makeTempDir(), id = `watchdog-${action}`;
    const record = { id, jobClass: "task", status: "running", workspaceRoot: cwd, sessionId: "old-session", ownerId: "owner",
      ownerAttached: true, ownerAttachedAt: now - 20000, ownerDetachedAt: null, ownerDetachReason: null,
      leaseSec: 180, leaseRenewedAt: now - 10000, leaseExpiresAt: action === "lease-renewed" ? now - 1 : now + 180000 };
    writeJobFile(cwd, id, record); upsertJob(cwd, record);
    const file = resolveJobFile(cwd, id), read = fs.readFileSync;
    let interleaved = false, progressCalls = 0;
    const reader = t.mock.method(fs, "readFileSync", function(target, ...args) {
      const contents = read.call(this, target, ...args);
      if (!interleaved && target === file) {
        interleaved = true;
        if (action === "adopt") assert.equal(adoptJob(cwd, id, "new-session").adopted, true);
        else updateJob(cwd, id, () => ({ leaseRenewedAt: now, leaseExpiresAt: now + 180000 }));
      }
      return contents;
    });
    let runtime;
    try {
      runtime = new JobRuntime(cwd, id, { onProgress: () => { progressCalls++; } });
      assert.equal(interleaved, true);
      assert.equal(readJobFile(file).cancelRequested, undefined);
      assert.equal(runtime.reason, null); assert.equal(runtime.abort.signal.aborted, false); assert.equal(progressCalls, 0);
      updateJob(cwd, id, () => ({ leaseExpiresAt: now - 1 }));
      tick();
      assert.equal(readJobFile(file).cancelRequested.reason, "lease_expired");
      assert.equal(runtime.reason, "lease_expired"); assert.equal(runtime.abort.signal.aborted, true); assert.equal(progressCalls, 1);
    } finally { reader.mock.restore(); runtime?.close(); }
  }

  // Accepted user cancel wins the race to the lease-expiry lock.
  const cwd = makeTempDir(), id = "watchdog-cancel-race";
  const file = writeJobFile(cwd, id, { id, workspaceRoot: cwd, jobClass: "task", status: "running", leaseExpiresAt: now + 250 });
  const runtime = new JobRuntime(cwd, id);
  const read = fs.readFileSync;
  let raced = false;
  const reader = t.mock.method(fs, "readFileSync", function(target, ...args) {
    const bytes = read.call(this, target, ...args);
    if (target === file && !raced) { raced = true; requestCancel(cwd, id); }
    return bytes;
  });
  try {
    now += 250;
    tick();
    assert.ok(raced);
    assert.equal(readJobFile(file).cancelRequested.reason, "cancelled_by_user");
    assert.equal(runtime.abort.signal.reason, "cancelled_by_user");
  } finally { reader.mock.restore(); runtime.close(); }
});

test("an owner wait that dies abruptly interrupts the worker after the grace period", async () => {
  const f = fixture(); f.env.CODEX_COMPANION_OWNER_GRACE_SEC = "2";
  const launch = json(f.call("task", "--detached", "--json", "fixture"));
  const owner = spawnOwned(process.execPath, [script, "wait", launch.jobId, "--owner", launch.ownerId, "--timeout-sec", "60", "--json"], { cwd: f.repo, env: f.env, stdio: ["ignore", "pipe", "pipe"] });
  await waitUntil(() => storedJob(f, launch.jobId).ownerAttached && job(f, launch.jobId).turnId);
  const exited = new Promise(resolve => owner.once("exit", resolve));
  owner.kill("SIGKILL");
  await exited;
  const result = json(f.call("wait", launch.jobId, "--timeout-sec", "60", "--json", "--report"), 1);
  assert.equal(result.status, "interrupted"); assert.equal(result.interruptionReason, "owner_lost"); assert.equal(result.interruptionConfirmed, true);
  const finished = storedJob(f, launch.jobId);
  assert.deepEqual([finished.ownerAttached, finished.ownerWaitPid, finished.ownerWaitToken], [false, null, null]);
  assert.ok(result.continuationCommand.includes(`task --continue '${launch.jobId}'`));
  assert.equal(f.state().lastInterrupt.turnId, result.turnId);
});

test("a signalled owner wait stops the worker immediately; only a silent owner gets the grace period; interrupts clean background terminals", async () => {
  const checkCleanup = (f, id, cleaned) => {
    const stored = storedJob(f, id), outcome = stored.backgroundTerminals;
    assert.equal(outcome.cleaned, cleaned);
    if (cleaned) assert.equal(outcome.detail, null);
    else { assert.equal(typeof outcome.detail, "string"); assert.ok(outcome.detail.length > 0); }
    const requests = f.requests().filter(request => request.params.threadId === stored.threadId);
    const interrupts = requests.filter(request => request.method === "turn/interrupt");
    const cleans = requests.filter(request => request.method === "thread/backgroundTerminals/clean");
    assert.ok(interrupts.length > 0); assert.equal(cleans.length, 1);
    assert.deepEqual(cleans[0].params, { threadId: stored.threadId });
    assert.deepEqual(interrupts.at(-1).params, { threadId: stored.threadId, turnId: stored.turnId });
    assert.ok(requests.indexOf(interrupts.at(-1)) < requests.indexOf(cleans[0]));
    assert.equal(cleans[0].serverId, requests.find(request => request.method === "turn/start").serverId);
    assert.deepEqual(json(f.call("result", id, "--details"), 1).backgroundTerminals, outcome);
    assert.equal(Object.hasOwn(json(f.call("result", id, "--report", "--json"), 1), "backgroundTerminals"), false);
    return stored;
  };
  const f = fixture(), launch = json(f.call("task", "--detached", "--json", "fixture"));
  const owner = spawnOwned(process.execPath, [script, "wait", launch.jobId, "--owner", launch.ownerId, "--timeout-sec", "60", "--direct"], { cwd: f.repo, env: f.env, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "", stderr = "";
  owner.stdout.on("data", chunk => { stdout += chunk; }); owner.stderr.on("data", chunk => { stderr += chunk; });
  const ownerClosed = new Promise(resolve => owner.on("close", resolve));
  await waitUntil(() => stdout.includes("\n") && job(f, launch.jobId).ownerAttached && job(f, launch.jobId).turnId);
  owner.kill("SIGTERM");
  assert.equal(await ownerClosed, 130);
  const lines = directLines(stdout);
  assert.ok(lines.length > 1, "progress precedes the owner_stopped report"); assert.equal(stderr, "");
  const stopped = JSON.parse(lines.at(-1));
  assert.equal(stopped.status, "owner_stopped"); assert.equal(stopped.jobId, launch.jobId); assert.equal(stopped.worker, launch.agentName);
  const result = json(f.call("wait", launch.jobId, "--timeout-sec", "60", "--json", "--report"), 1);
  assert.equal(result.status, "interrupted"); assert.equal(result.interruptionReason, "owner_stopped"); assert.equal(result.interruptionConfirmed, true);
  assert.ok(result.continuationCommand.includes(`task --continue '${launch.jobId}'`));
  const detached = job(f, launch.jobId);
  assert.equal(detached.ownerAttached, false); assert.equal(detached.ownerDetachReason, "signal");
  checkCleanup(f, launch.jobId, true);
  const active = { ...detached, status: "running" };
  assert.equal(ownerLost(active, active.ownerDetachedAt + 1), true);
  assert.equal(ownerLost({ ...active, ownerDetachReason: "returned" }, active.ownerDetachedAt + 60000), false);
  assert.equal(ownerLost({ ...active, ownerDetachReason: null, ownerDetachedAt: null }, active.ownerDetachedAt + 60000), false);
  const silent = { ...active, ownerAttached: true, leaseRenewedAt: 1000 };
  assert.equal(ownerLost(silent, 1000 + 4999), false); assert.equal(ownerLost(silent, 1000 + 5000), true);

  // Unsupported background-terminal cleanup records detail without blocking cancellation confirmation.
  const running = fixture(); running.env.CODEX_FIXTURE_TERMINALS_CLEAN = "unsupported";
  const started = json(running.call("task", "--detached", "--json", "fixture"));
  await waitUntil(() => storedJob(running, started.jobId).turnId);
  const cancelled = json(running.call("cancel", started.jobId, "--json"));
  assert.equal(cancelled.status, "cancelled"); assert.equal(cancelled.confirmation, "confirmed");
  const saved = checkCleanup(running, started.jobId, false);
  assert.equal(saved.status, "cancelled"); assert.deepEqual(cancelled.backgroundTerminals, saved.backgroundTerminals);

  // Recovery restores a killed worker's Computer Use session grant while a live worker keeps its task approval.
  const grant = fixture("computer-use-requests", { mutable: true }), binary = path.join(grant.dir, "codex");
  fs.writeFileSync(binary, fs.readFileSync(binary, "utf8").replace("if (pending.questionItem) {", "if (BEHAVIOR === 'computer-use-requests') return;\n      if (pending.questionItem) {"));
  const granted = json(grant.call("task", "--detached", "--json", "fixture"));
  const question = await waitUntil(() => storedJob(grant, granted.jobId).pendingQuestion);
  const grantJob = storedJob(grant, granted.jobId);
  const grantFile = path.join(grant.env.CODEX_COMPANION_HOME, "computer-use", "sessions", `${grantJob.threadId}.toml`);
  const baseline = '[apps]\nallowed = ["com.apple.TextEdit"]\n';
  fs.mkdirSync(path.dirname(grantFile), { recursive: true }); fs.writeFileSync(grantFile, baseline);
  json(grant.answer(granted.jobId, question.id, "Allow for this task"));
  await waitUntil(() => fs.readFileSync(grantFile, "utf8").includes("com.google.Chrome"));
  json(grant.call("status", granted.jobId, "--json"));
  assert.ok(fs.readFileSync(grantFile, "utf8").includes("com.google.Chrome"));
  process.kill(grantJob.pid, "SIGKILL"); await waitUntil(() => !alive(grantJob.pid));
  json(grant.call("status", granted.jobId, "--json"));
  assert.equal(fs.readFileSync(grantFile, "utf8"), baseline);
  assert.equal(storedJob(grant, granted.jobId).status, "failed");
  grant.call("cancel", granted.jobId, "--json");
});

test("closed stdout during direct progress stops the owner without a crash", async () => {
  const f = fixture(), launch = json(f.call("task", "--detached", "--json", "fixture"));
  const owner = spawnOwned(process.execPath, [script, "wait", launch.jobId, "--owner", launch.ownerId, "--timeout-sec", "60", "--direct"], { cwd: f.repo, env: f.env, stdio: ["ignore", "pipe", "pipe"] });
  let stderr = ""; owner.stderr.on("data", chunk => { stderr += chunk; });
  const closed = new Promise(resolve => owner.on("close", resolve));
  owner.stdout.destroy();
  assert.equal(await closed, 130, stderr); assert.equal(stderr, "");
  assert.equal(job(f, launch.jobId).ownerDetachReason, "stdout_closed");
  const result = json(f.call("wait", launch.jobId, "--timeout-sec", "60", "--json"), 1);
  assert.equal(result.status, "interrupted"); assert.equal(result.interruptionReason, "owner_stopped"); assert.equal(result.interruptionConfirmed, true);
});

test("a direct owner renews under stdout backpressure and retains activity accounting", async () => {
  const f = fixture("w5-working", { mutable: true });
  const gate = installBurstCodex(f.dir);
  f.env.CODEX_COMPANION_OWNER_GRACE_SEC = "1";
  const launch = json(f.call("task", "--fresh", "--detached", "--json", "Synthetic backpressure fixture"));
  const read = () => storedJob(f, launch.jobId);
  const owner = spawnOwned(process.execPath, [script, "wait", launch.jobId, "--owner", launch.ownerId, "--direct", "--timeout-sec", "60"], { cwd: f.repo, env: f.env, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "", stderr = "", code;
  const closed = new Promise((resolve, reject) => { owner.once("error", reject); owner.once("close", status => { code = status; resolve(); }); });
  owner.stderr.on("data", chunk => { stderr += chunk; });
  owner.stdout.on("data", chunk => { stdout += chunk; });
  owner.stdout.pause();
  try {
    const attached = await waitUntil(() => { const current = read(); return current.ownerAttached && current.turnId && current; });
    fs.writeFileSync(gate, "start");
    await waitUntil(() => read().activityTotals?.events >= 3500 && read().leaseRenewedAt > attached.leaseRenewedAt);
    assert.equal(read().status, "running");
    owner.stdout.resume();
    fs.writeFileSync(gate + "-finish", "finish");
    let timer;
    try {
      await Promise.race([closed, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Owner did not finish after draining stdout")), 60000); })]);
    } finally { clearTimeout(timer); }
  } finally {
    owner.stdout.resume();
    fs.writeFileSync(gate + "-finish", "finish");
    if (owner.exitCode === null) owner.kill("SIGTERM");
    await closed;
  }
  const saved = read(), lines = stdout.trimEnd().split("\n");
  const payload = direct({ status: code, stdout, stderr });
  const omissionLines = lines.filter(line => /^… \d+ progress lines omitted$/.test(line));
  const omittedLines = omissionLines.reduce((sum, line) => sum + Number(line.split(" ")[1]), 0);
  assert.equal(stderr, ""); assert.equal(payload.status, "completed");
  assert.equal(saved.result.interruptionReason, null); assert.equal(saved.ownerDetachReason, "returned");
  assert.ok(omissionLines.length >= 1, "the undrained pipe overflows the progress queue");
  assert.ok(omittedLines > 200, "the bounded queue sheds excess progress");
  assert.equal(lines.length - 1 - omissionLines.length + omittedLines, saved.activityTotals.events, "display omissions do not lose event accounting");
  assert.equal(saved.activity.length, ACTIVITY_RETAINED_MAX);

  const cwd = makeTempDir(), id = "retained-activity";
  const workerResult = { status: 0, rawOutput: "Completed.", commandExecutions: [{ command: "node --test", status: "completed", exitCode: 0 }] };
  const report = buildWorkerReport(workerResult, { jobId: id });
  const record = { id, workspaceRoot: cwd, jobClass: "task", status: "completed", result: workerResult, report,
    activity: [{ type: "commandExecution", command: "node --test", lifecycle: "started", seq: 1 }], activitySeq: 1 };
  writeJobFile(cwd, id, record); upsertJob(cwd, record);
  createJobProgressUpdater(cwd, id)({ activity: Array.from({ length: 600 }, () => ({ type: "plan", steps: [] })) });
  createJobProgressUpdater(cwd, id)({ activity: [{ type: "commandExecution", command: "node --test", lifecycle: "completed" }] });
  const retained = readJobFile(resolveJobFile(cwd, id));
  assert.equal(retained.activity.length, ACTIVITY_RETAINED_MAX);
  assert.deepEqual(retained.activityTotals, { events: 602, toolUses: 1 });
  assert.deepEqual(retained.activityPendingTools, {});
  assert.equal(fullReport(report, retained).activityCount, 602);
  assert.deepEqual(directReport(report, retained).checks, directReport(report, record).checks);
  const fresh = json(run(process.execPath, [script, "wait", id, "--owner", "late", "--json"], { cwd }));
  assert.equal(fresh.activityEvicted, 602 - ACTIVITY_RETAINED_MAX);
  assert.equal(fresh.activityCount, 602); assert.equal(fresh.cursor, 602);
  assert.equal(json(run(process.execPath, [script, "wait", id, "--owner", "late", "--json"], { cwd })).activityCount, 0);
  createJobProgressUpdater(cwd, id)({ activity: Array.from({ length: 150 }, (_, i) => ({ type: "commandExecution", command: `pending-${i}`, lifecycle: "started" })) });
  const pending = readJobFile(resolveJobFile(cwd, id));
  assert.ok(Object.keys(pending.activityPendingTools).length <= ACTIVITY_PENDING_MAX);
  const stateFile = path.join(resolveStateDir(cwd), "state.json"), index = JSON.parse(fs.readFileSync(stateFile));
  assert.equal(Object.hasOwn(index.jobs.find(j => j.id === id), "activityPendingTools"), false);
  index.jobs.find(j => j.id === id).activityPendingTools = pending.activityPendingTools;
  fs.writeFileSync(stateFile, JSON.stringify(index));
  for (const view of [buildSingleJobSnapshot(cwd, id), fullReport(report, pending), directReport(report, pending)]) {
    assert.equal(JSON.stringify(view).includes('"activityPendingTools"'), false);
  }
  createJobProgressUpdater(cwd, id)({ activity: [{ type: "commandExecution", command: "pending-149", lifecycle: "completed" }] });
  assert.equal(readJobFile(resolveJobFile(cwd, id)).activityTotals.toolUses, pending.activityTotals.toolUses);
});

function ownershipPreload(f, source, args, input) {
  const file = path.join(f.dir, `preload-${Date.now()}-${Math.random().toString(16).slice(2)}.mjs`);
  fs.writeFileSync(file, source);
  return run(process.execPath, ["--import", file, script, ...args], { cwd: f.repo, env: f.env, input });
}

function adoptAtLockSource(caller, id) {
  const runtime = new URL("../plugins/codex/scripts/lib/job-runtime.mjs", import.meta.url).href;
  return `import fs from "node:fs"; import { adoptJob } from ${JSON.stringify(runtime)};
    const rename = fs.renameSync;
    fs.renameSync = function(from, to, ...rest) {
      if (String(to).endsWith(".state-lock") && new Error().stack.includes(${JSON.stringify("at " + caller + " (")})) {
        fs.renameSync = rename;
        if (!adoptJob(process.cwd(), ${JSON.stringify(id)}, "replacement").adopted) throw new Error("Fixture adoption failed");
      }
      return rename.call(this, from, to, ...rest);
    };`;
}

function seedLeased(f, patch = {}) {
  const record = { id: "leased-job", workspaceRoot: f.repo, sessionId: f.env.CODEX_COMPANION_SESSION_ID, ownerId: "owner",
    jobClass: "task", kind: "task", createdAt: new Date().toISOString(), status: "running", pid: process.pid, direct: true,
    leaseExpiresAt: Date.now() + 120000, logFile: path.join(f.dir, "worker.log"),
    request: { cwd: f.repo, permissionPolicy: mapPermissionPolicy({ mode: "default" }) },
    pendingQuestion: { id: "question", text: "Which?", options: [], expiresAt: Date.now() + 120000 }, ...patch };
  upsertJob(f.repo, record); writeJobFile(f.repo, record.id, record);
  return record.id;
}

test("a definitive launch failure releases its provisional owner", () => {
  const f = fixture();
  const reply = ownershipPreload(f, `import cp from "node:child_process";
    import { syncBuiltinESMExports } from "node:module";
    const spawnSync = cp.spawnSync;
    cp.spawnSync = function(command, args, ...rest) {
      if (command === process.execPath && args[0] === "--input-type=module" && args.at(-1).includes("task-worker"))
        return { status: null, stdout: "", error: new Error("lost handshake") };
      return spawnSync.call(this, command, args, ...rest);
    };
    cp.spawn = () => { throw Object.assign(new Error("fallback failed"), { firstSpawnFailed: true }); };
    syncBuiltinESMExports();`, ["task", "--direct", "--quiet", "--fresh", "fixture"]);
  assert.equal(reply.status, 1);
  const [job] = JSON.parse(fs.readFileSync(path.join(resolveStateDir(f.repo, f.env), "state.json"))).jobs;
  const current = storedJob(f, job.id);
  assert.equal(current.status, "failed");
  assert.equal(current.ownerAttached, false);
});

test("a direct dispatch probes Codex once per process and reuses only the same runtime", () => {
  const f = fixture("task-ok", { mutable: true });
  const binary = path.join(f.dir, "codex"), log = path.join(f.dir, "probes");
  const source = fs.readFileSync(binary, "utf8");
  fs.writeFileSync(binary, source.replace('if (args[0] === "--version") {', `
    if (args.includes("--version") || args.includes("--help"))
      fs.appendFileSync(${JSON.stringify(log)}, process.ppid + " " + args.join(" ") + "\\n");
    if (args[0] === "--version") {`));
  const report = direct(f.call("task", "--direct", "--quiet", "--fresh", "fixture"));
  assert.equal(report.status, "completed");
  const probes = fs.readFileSync(log, "utf8").trim().split("\n");
  assert.deepEqual(probes.map(row => row.slice(row.indexOf(" ") + 1)), ["--version", "app-server --help", "--version", "app-server --help"]);
  assert.equal(new Set(probes.map(row => row.split(" ")[0])).size, 2);

  const changed = ownershipPreload(f, `import fs from "node:fs";
    const append = fs.appendFileSync;
    fs.appendFileSync = function(file, data, ...args) {
      if (String(data).includes("Captured workspace baseline")) process.env.CODEX_COMPANION_BIN = ${JSON.stringify(path.join(f.dir, "missing"))};
      return append.call(this, file, data, ...args);
    };`, ["task", "--fresh", "--json", "changed runtime"]);
  assert.equal(changed.status, 1);
  assert.match(changed.stderr, /Codex CLI is not installed/);
});

test("an owner wait uses the attachment renewal until its first timer", () => {
  const f = fixture();
  f.env.CODEX_COMPANION_HOME = process.env.CODEX_COMPANION_HOME;
  const id = seedLeased(f), log = path.join(f.dir, "renewals");
  const reply = ownershipPreload(f, `import fs from "node:fs";
    const rename = fs.renameSync;
    fs.renameSync = function(from, to) {
      if (String(to).endsWith("/${id}.json") && new Error().stack.includes("at updateOwnerWait (") &&
          JSON.parse(fs.readFileSync(from)).ownerAttached) fs.appendFileSync(${JSON.stringify(log)}, "renewed");
      return rename.call(this, from, to);
    };`, ["wait", id, "--owner", "owner", "--json"]);
  assert.equal(json(reply).status, "needs_answer");
  assert.equal(fs.existsSync(log), false);
  assert.equal(storedJob(f, id).ownerDetachReason, "returned");
});

test("enqueue preserves an adoption and publishes the replacement's receipt and marker", () => {
  const f = fixture("review-ok");
  f.env.CODEX_COMPANION_HOME = process.env.CODEX_COMPANION_HOME;
  const runtimeUrl = new URL("../plugins/codex/scripts/lib/job-runtime.mjs", import.meta.url).href;
  const stateUrl = new URL("../plugins/codex/scripts/lib/state.mjs", import.meta.url).href;
  const launch = json(ownershipPreload(f, `import cp from "node:child_process"; import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    import { adoptJob } from ${JSON.stringify(runtimeUrl)};
    import { listJobs, updateJob } from ${JSON.stringify(stateUrl)};
    let adopted = false;
    const append = fs.appendFileSync;
    fs.appendFileSync = function(file, data, ...args) {
      if (!adopted && String(file).endsWith(".log")) {
        adopted = true;
        const job = listJobs(process.cwd())[0];
        adoptJob(process.cwd(), job.id, "replacement");
        updateJob(process.cwd(), job.id, () => ({ ownerAttached: true }));
      }
      return append.call(this, file, data, ...args);
    };
    const spawnSync = cp.spawnSync;
    cp.spawnSync = function(command, args, ...rest) {
      if (command === process.execPath && args[0] === "--input-type=module" && JSON.parse(args.at(-1)).args.includes("task-worker")) {
        return { status: 0, stdout: String(process.pid) };
      }
      return spawnSync.call(this, command, args, ...rest);
    };
    syncBuiltinESMExports();`, ["task", "--background", "--json", "Dispatch"]));
  const current = storedJob(f, launch.jobId);
  assert.deepEqual([launch.sessionId, current.sessionId, launch.ownerId, current.ownerAttached, current.request.prompt],
    ["replacement", "replacement", current.ownerId, true, "Dispatch"]);
  assert.equal(readJobFile(path.join(resolveSessionMarkersRoot(f.env), "replacement", `${launch.jobId}.json`)).jobId, launch.jobId);
});

test("a nonce replay and status lookup use the original session after rotation", () => {
  const f = fixture("review-ok");
  f.env.CODEX_COMPANION_HOME = process.env.CODEX_COMPANION_HOME;
  const session = f.env.CODEX_COMPANION_SESSION_ID;
  for (const destination of [session, "adopted-session"]) {
    const nonce = "nonce-" + destination, id = "task-" + nonce;
    const record = { id, jobClass: "task", workspaceRoot: f.repo, threadId: id, createdAt: new Date().toISOString(),
      status: "completed", dispatchNonce: nonce, dispatchSessionId: session, sessionId: destination, ownerId: "replacement",
      retiredOwnerIds: ["original"], result: { turnEnded: true }, ownerAttached: true };
    upsertJob(f.repo, record); writeJobFile(f.repo, id, record);
    assert.equal(json(f.call("status", "--all", "--json", "--dispatch-nonce", nonce)).latestFinished?.id, id);
    const replay = direct(f.call("task", "--direct", "--quiet", "--dispatch-nonce", nonce, "Replay"), 2);
    assert.deepEqual([replay.status, replay.jobId], ["ownership_moved", id]);
    assert.equal(JSON.parse(fs.readFileSync(path.join(resolveStateDir(f.repo, f.env), "state.json"), "utf8")).jobs.filter(j => j.dispatchNonce === nonce).length, 1);
  }
});

test("direct answer fences permission-triggered stop and attachment lock against adoption", () => {
  const f = fixture("review-ok");
  f.env.CODEX_COMPANION_HOME = process.env.CODEX_COMPANION_HOME;
  json(f.call("setup", "--permission-mapping", "claude", "--json"));
  const idA = seedLeased(f, { id: "perm-fence" });
  const permReply = direct(ownershipPreload(f, adoptAtLockSource("requestCancel", idA),
    ["answer", idA, "--owner", "owner", "--claude-permission-mode", "plan", "--direct", "--question", "question"], "fixture answer"), 2);
  assert.equal(permReply.status, "ownership_moved");
  assert.deepEqual([storedJob(f, idA).sessionId, storedJob(f, idA).cancelRequested, storedJob(f, idA).pendingQuestion.answer], ["replacement", undefined, undefined]);

  const idB = seedLeased(f, { id: "attach-fence" });
  const attachReply = direct(ownershipPreload(f, adoptAtLockSource("attachOwnerWait", idB),
    ["answer", idB, "--question", "question", "--owner", "owner", "--direct"], "fixture answer"), 2);
  assert.equal(attachReply.status, "ownership_moved");
  assert.equal(storedJob(f, idB).pendingQuestion.answer, undefined);
});

test("owner-fenced and by-name cancel refuse a rotated owner or wrong session", () => {
  const f = fixture("review-ok");
  f.env.CODEX_COMPANION_HOME = process.env.CODEX_COMPANION_HOME;
  const session = f.env.CODEX_COMPANION_SESSION_ID;
  const idA = seedLeased(f, { id: "cancel-fenced" });
  const moved = json(ownershipPreload(f, adoptAtLockSource("requestCancel", idA),
    ["cancel", idA, "--owner", "owner", "--session", session, "--json"]), 2);
  assert.equal(moved.status, "ownership_moved");
  const current = storedJob(f, idA);
  assert.equal(current.sessionId, "replacement");
  for (const [owner, sess] of [["owner", current.sessionId], [current.ownerId, session]]) {
    assert.equal(json(f.call("cancel", idA, "--owner", owner, "--session", sess, "--json"), 2).status, "ownership_moved");
  }
  assert.equal(storedJob(f, idA).cancelRequested, undefined);

  const idB = seedLeased(f, { id: "cancel-by-name", agentName: "Curie" });
  const byName = json(ownershipPreload(f, adoptAtLockSource("requestCancel", idB), ["cancel", "Curie", "--json"]), 2);
  assert.equal(byName.status, "ownership_moved");
  assert.deepEqual([storedJob(f, idB).sessionId, storedJob(f, idB).cancelRequested], ["replacement", undefined]);
});

test("JSON wait leaves unread activity available when the final write fails", () => {
  const f = fixture("review-ok");
  f.env.CODEX_COMPANION_HOME = process.env.CODEX_COMPANION_HOME;
  const id = "epipe-wait";
  const record = { id, workspaceRoot: f.repo, sessionId: f.env.CODEX_COMPANION_SESSION_ID, ownerId: "owner",
    jobClass: "task", kind: "task", request: { cwd: f.repo }, createdAt: new Date().toISOString(), status: "completed",
    activity: [{ seq: 1, type: "agentMessage", text: "progress" }],
    result: { status: 0, turnEnded: true, rawOutput: "done" }, reportTracking: 1 };
  upsertJob(f.repo, record); writeJobFile(f.repo, id, record);
  const args = ["wait", id, "--json"];
  const failed = ownershipPreload(f, `process.stdout.write = (_line, callback) => {
    process.nextTick(callback, Object.assign(new Error("closed"), { code: "EPIPE" })); return false;
  };`, args);
  assert.equal(failed.status, 130, failed.stderr);
  assert.equal(failed.stdout, "");
  assert.equal(storedJob(f, id).activityCursors?.[activityReader()], undefined);
  assert.equal(storedJob(f, id).reportEmittedAt, undefined);
  const retry = json(f.call(...args));
  assert.deepEqual([retry.activityCount, retry.cursor], [1, 1]);
  assert.equal(json(f.call(...args)).activityCount, 0);
});

test("parent loss rechecks original ownership and adopted foreground jobs follow the replacement", t => {
  let now = 100000, tick = null;
  t.mock.method(Date, "now", () => now);
  t.mock.method(globalThis, "setInterval", callback => { tick = callback; return null; });
  const cwd = makeTempDir(), id = "runtime-fg-adopt";
  const file = writeJobFile(cwd, id, { id, workspaceRoot: cwd, jobClass: "task", status: "running", ownerId: "original", leaseSec: 180, leaseExpiresAt: now + 180000 });
  const ppid = Object.getOwnPropertyDescriptor(process, "ppid");
  const runtime = new JobRuntime(cwd, id, { foreground: true });
  try {
    Object.defineProperty(process, "ppid", { value: ppid.value + 1 });
    const read = fs.readFileSync;
    let adopted = false;
    t.mock.method(fs, "readFileSync", function(target, ...args) {
      const bytes = read.call(this, target, ...args);
      if (target === file && !adopted) {
        adopted = true;
        assert.equal(adoptJob(cwd, id, "next-session").adopted, true);
      }
      return bytes;
    });
    tick();
    now += 250;
    tick();
    assert.equal(adopted, true);
    assert.equal(runtime.reason, null);
    const replacement = readJobFile(file).ownerId;
    markOwnerAttachment(cwd, id, replacement);
    markOwnerAttachment(cwd, id, replacement, "signal");
    tick();
    assert.equal(runtime.reason, "owner_stopped");
  } finally { Object.defineProperty(process, "ppid", ppid); runtime.close(); }
});
