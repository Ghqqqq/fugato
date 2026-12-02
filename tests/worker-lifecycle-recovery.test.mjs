import test from 'node:test';
import assert from 'node:assert/strict';
import { lifecycleHarness } from './fake-codex-fixture.mjs';
import { unresolvedTask } from '../plugins/codex/scripts/lib/state.mjs';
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
