import "./test-environment.mjs";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { syncBuiltinESMExports } from "node:module";
import test from "node:test";
import { acpProcessGone, stopOrphanedAcpGroup } from "../plugins/codex/scripts/lib/acp-process.mjs";
import { acquireConcurrency, tryAcquireConcurrency } from "../plugins/codex/scripts/lib/concurrency.mjs";
import { advanceBudget, newJobBudget } from "../plugins/codex/scripts/lib/job-budget.mjs";
import * as jobs from "../plugins/codex/scripts/lib/job-runtime.mjs";
import { binaryAvailable, runCommand, runCommandChecked, spawnDetached, stopOwnedProcessGroup } from "../plugins/codex/scripts/lib/process.mjs";
import { contextSetup } from "../plugins/codex/scripts/lib/setup-config.mjs";
import { readJobFile, writeJobFile } from "../plugins/codex/scripts/lib/state.mjs";
import { compareWorkspaceSnapshots, snapshotWorkspace } from "../plugins/codex/scripts/lib/workspace-changes.mjs";
import { initGitRepo, makeTempDir } from "./helpers.mjs";

function clock(t) {
  const time = { now: 100000, tick: null };
  t.mock.method(Date, "now", () => time.now);
  t.mock.method(globalThis, "setInterval", callback => { time.tick = callback; return null; });
  return time;
}

function tracked(fields) {
  const cwd = makeTempDir(), id = "runtime";
  const file = writeJobFile(cwd, id, { id, workspaceRoot: cwd, jobClass: "task", status: "running", ...fields });
  return { cwd, id, file, read: () => readJobFile(file) };
}

function slotsFixture() {
  const root = makeTempDir();
  const env = { ...process.env, CODEX_COMPANION_HOME: path.join(root, "isolated") };
  return { root, env, ledger: path.join(env.CODEX_COMPANION_HOME, "duet", "concurrency", "slots.json") };
}

function platform(t, name) {
  const original = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: name });
  t.after(() => {
    Object.defineProperty(process, "platform", original);
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
}

test("RUNTIME-2 adversarial submissions and previously stranded review slots belong to the wrapper", () => {
  const { root, env, ledger } = slotsFixture();
  const jobFile = path.join(root, "review.json");
  fs.writeFileSync(jobFile, JSON.stringify({ jobClass: "review", turnId: "adversarial" }));
  const acquire = () => tryAcquireConcurrency({ limit: 1, jobFile, env });
  const review = acquire();
  review.submitted();
  const [slot] = JSON.parse(fs.readFileSync(ledger));
  assert.equal(slot.submitted, false);
  assert.equal(acquire(), null);
  const dead = childProcess.spawnSync(process.execPath, ["-e", ""]);
  assert.equal(dead.status, 0);
  fs.writeFileSync(ledger, JSON.stringify([{ ...slot, pid: dead.pid, submitted: true }]));
  const next = acquire();
  assert.ok(next);
  next.release();
});

test("RUNTIME-5 an abandoned question resumes wall time at its deadline exactly once", t => {
  const time = clock(t);
  const expiresAt = time.now + 1200;
  const budget = { ...newJobBudget(0.02), consumedMs: 100 };
  const pendingQuestion = { id: "q", options: [], expiresAt };
  const job = tracked({ turnId: "turn", pendingQuestion, budget });
  const runtime = new jobs.JobRuntime(job.cwd, job.id);
  try {
    time.now = expiresAt - 1;
    time.tick();
    assert.equal(job.read().budget.consumedMs, 100);
    time.now = expiresAt + 300;
    time.tick();
    assert.equal(jobs.progressSnapshot(job.read()).question, undefined);
    assert.equal(job.read().budget.consumedMs, 400);
    time.now += 800;
    time.tick();
    assert.equal(runtime.reason, "budget_exceeded:max_minutes");
    assert.equal(job.read().budget.consumedMs, 1200);
    assert.deepEqual(job.read().pendingQuestion, pendingQuestion);
    const answered = { ...pendingQuestion, answer: "accepted" };
    const sample = advanceBudget({ status: "running", turnId: "turn", budget, pendingQuestion: answered }, expiresAt + 250);
    assert.equal(sample.consumedMs, 350);
    assert.equal(answered.answer, "accepted");
    const sleeping = { status: "running", turnId: "turn", budget, pendingQuestion };
    const wake = expiresAt + 90000;
    Object.assign(sleeping, jobs.pauseAdjustment(sleeping, 91000, wake));
    assert.equal(advanceBudget(sleeping, wake + 100).consumedMs, 200, "time asleep is excluded if the question expired during sleep");
  } finally { runtime.close(); }
});

test("RUNTIME-13 a queued watchdog handles a wake before admission and an ordinary expiry still aborts", async t => {
  const time = clock(t), { env } = slotsFixture();
  contextSetup({ env, maxConcurrent: 1 });
  for (const wake of [true, false]) {
    const holder = tryAcquireConcurrency({ limit: 1, env });
    const job = tracked({ status: "queued", leaseSec: 1, leaseExpiresAt: time.now + 1000 });
    const runtime = new jobs.JobRuntime(job.cwd, job.id);
    let timer;
    try {
      const queued = acquireConcurrency({ jobFile: job.file, signal: runtime.abort.signal, env, onQueued() {
        holder.release();
        time.now += wake ? 210000 : 1001;
        timer = setTimeout(time.tick, 150); // The 100 ms queue poll observes the old deadline first.
      } });
      if (wake) {
        (await queued).release();
        assert.equal(job.read().leaseExpiresAt, time.now + 1000);
        assert.equal(runtime.reason, null);
      } else {
        await assert.rejects(queued, { turnStatus: "notStarted" });
        assert.equal(runtime.reason, "lease_expired");
      }
    } finally { clearTimeout(timer); holder.release(); runtime.close(); }
  }
});

test("RUNTIME-14 strict Windows tree cleanup reports a departed leader and a failed tree delivery", async t => {
  platform(t, "win32");
  let calls = 0, delivered = false;
  t.mock.method(childProcess, "spawnSync", () => {
    calls++;
    return { status: delivered ? 0 : 128, stdout: "", stderr: delivered ? "" : "Process not found" };
  });
  syncBuiltinESMExports();
  const child = { pid: 444, exitCode: 0, signalCode: null };
  const stop = () => stopOwnedProcessGroup(child, 1, { confirmTree: true });
  await assert.rejects(stop, { code: "ACP_TREE_UNCONFIRMED" });
  assert.equal(calls, 0);
  child.exitCode = null;
  await assert.rejects(stop, { code: "ACP_TREE_UNCONFIRMED" });
  delivered = true;
  await stop();
  assert.equal(calls, 2);
});

test("RUNTIME-14 an unconfirmed tree keeps its submitted slot after wrapper and leader exit", () => {
  const { root, env, ledger } = slotsFixture();
  const jobFile = path.join(root, "acp.json");
  const dead = childProcess.spawnSync(process.execPath, ["-e", ""]);
  assert.equal(dead.status, 0);
  const job = { backend: "antigravity", acpProcessPid: dead.pid, acpProcessGroup: true, turnId: "turn",
    acpTreeCleanupUnconfirmed: true, result: { turnEnded: true } };
  fs.writeFileSync(jobFile, JSON.stringify(job));
  const acquire = () => tryAcquireConcurrency({ limit: 1, jobFile, env });
  acquire().submitted();
  const [slot] = JSON.parse(fs.readFileSync(ledger));
  fs.writeFileSync(ledger, JSON.stringify([{ ...slot, pid: dead.pid }]));
  assert.equal(acpProcessGone(job), false);
  assert.equal(acquire(), null);
  fs.writeFileSync(jobFile, JSON.stringify({ ...job, acpProcessExited: true }));
  acquire().release();
});

test("RUNTIME-16 staging an initialized submodule commit reports its gitlink without a file event", () => {
  const cwd = makeTempDir(), sub = path.join(cwd, "component");
  fs.mkdirSync(sub);
  initGitRepo(cwd);
  initGitRepo(sub);
  const git = (repo, ...args) => childProcess.execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  git(sub, "commit", "--allow-empty", "-m", "one");
  git(cwd, "update-index", "--add", "--cacheinfo", "160000", git(sub, "rev-parse", "HEAD"), "component");
  git(cwd, "commit", "-m", "pin component");
  const before = snapshotWorkspace(cwd);
  assert.deepEqual(before.unavailablePaths, ["component"]);
  git(sub, "commit", "--allow-empty", "-m", "two");
  const unstaged = snapshotWorkspace(cwd);
  assert.deepEqual(compareWorkspaceSnapshots(before, unstaged).touchedFiles, []);
  git(cwd, "update-index", "--cacheinfo", "160000", git(sub, "rev-parse", "HEAD"), "component");
  const delta = compareWorkspaceSnapshots(before, snapshotWorkspace(cwd));
  assert.equal(delta.fileTracking.status, "partial");
  assert.deepEqual(delta.touchedFiles, ["component"]);
});

test("RUNTIME-7 confirmed root end freezes the budget before cleanup and preserves later cancellation", t => {
  const time = clock(t), job = tracked({ threadId: "root", turnId: "turn", budget: newJobBudget(1) });
  const runtime = new jobs.JobRuntime(job.cwd, job.id);
  const end = (threadId, turnId) => jobs.recordTurnBudgetEnd(runtime.abort.signal, threadId, turnId);
  try {
    time.now += 59500;
    end("subagent", "turn");
    end("root", "older");
    assert.equal(job.read().budget.turnEndedAt, undefined);
    runtime.checkBudget();
    time.now += 450;
    end("root", "turn");
    time.now += 150;
    end("root", "turn");
    time.tick();
    assert.equal(runtime.reason, null);
    assert.equal(job.read().budget.consumedMs, 59950);
    assert.equal(job.read().budget.runningSince, null);
    jobs.requestCancel(job.cwd, job.id);
    time.tick();
    assert.equal(runtime.reason, "cancelled_by_user");
  } finally { runtime.close(); }
  assert.equal(job.read().budget.consumedMs, 59950);
});

test("RUNTIME-8 parent loss rechecks original ownership and adopted foreground jobs follow the replacement", t => {
  const time = clock(t);
  const job = tracked({ ownerId: "original", leaseSec: 180, leaseExpiresAt: time.now + 180000 });
  const ppid = Object.getOwnPropertyDescriptor(process, "ppid");
  const runtime = new jobs.JobRuntime(job.cwd, job.id, { foreground: true });
  try {
    Object.defineProperty(process, "ppid", { value: ppid.value + 1 });
    const read = fs.readFileSync;
    let adopted = false;
    t.mock.method(fs, "readFileSync", function(target, ...args) {
      const bytes = read.call(this, target, ...args);
      if (target === job.file && !adopted) {
        adopted = true;
        assert.equal(jobs.adoptJob(job.cwd, job.id, "next-session").adopted, true);
      }
      return bytes;
    });
    time.tick();
    time.now += 250;
    time.tick();
    assert.equal(adopted, true);
    assert.equal(runtime.reason, null);
    const replacement = job.read().ownerId;
    jobs.markOwnerAttachment(job.cwd, job.id, replacement);
    jobs.markOwnerAttachment(job.cwd, job.id, replacement, "signal");
    time.tick();
    assert.equal(runtime.reason, "owner_stopped");
  } finally { Object.defineProperty(process, "ppid", ppid); runtime.close(); }
});

test("RUNTIME-9 an accepted cancel wins the race to the lease-expiry lock", t => {
  const time = clock(t);
  const job = tracked({ leaseExpiresAt: time.now + 250 });
  const runtime = new jobs.JobRuntime(job.cwd, job.id);
  try {
    const read = fs.readFileSync;
    let raced = false;
    t.mock.method(fs, "readFileSync", function(target, ...args) {
      const bytes = read.call(this, target, ...args);
      if (target === job.file && !raced) {
        raced = true;
        jobs.requestCancel(job.cwd, job.id);
      }
      return bytes;
    });
    time.now += 250;
    time.tick();
    assert.ok(raced);
    assert.equal(job.read().cancelRequested.reason, "cancelled_by_user");
    assert.equal(runtime.abort.signal.reason, "cancelled_by_user");
  } finally { runtime.close(); }
});

test("RUNTIME-11 / PERF-20 / MISC-15 signal-terminated commands fail checked and readiness probes", t => {
  const args = ["-e", 'process.kill(process.pid, "SIGTERM")'];
  if (process.platform === "win32") {
    t.mock.method(childProcess, "spawnSync", () => ({ status: null, signal: "SIGTERM" }));
    syncBuiltinESMExports();
    t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  }
  const result = runCommand(process.execPath, args);
  assert.equal(result.signal, "SIGTERM");
  assert.notEqual(result.status, 0);
  assert.throws(() => runCommandChecked(process.execPath, args), /signal=SIGTERM/);
  const probe = binaryAvailable(process.execPath, args);
  assert.equal(probe.available, false);
  assert.match(probe.detail, /signal=SIGTERM/);
});

test("ACP-5 a Linux exec launcher retains its verified identity and a coarse argv mismatch stays unresolved", async t => {
  platform(t, "linux");
  const pid = 42000;
  const job = { acpExecutable: "/fixture/launcher", acpProcessGroup: true, acpProcessPid: pid, acpProcessStart: "linux:boot:200" };
  let present = true;
  const signals = [];
  t.mock.method(process, "kill", (target, signal) => {
    if (signal === 0) {
      if (!present) throw Object.assign(new Error("gone"), { code: "ESRCH" });
    } else {
      assert.equal(target, -pid);
      signals.push(signal);
      if (signal === "SIGKILL") present = false;
    }
    return true;
  });
  t.mock.method(childProcess, "spawnSync", () => ({ status: 0, stdout: pid + " S Wed Jan  1 00:00:02 2025 /real/worker acp" }));
  t.mock.method(fs, "readFileSync", file => {
    if (file === "/proc/sys/kernel/random/boot_id") return "boot";
    assert.equal(file, "/proc/42000/stat");
    return pid + " (worker) S 1 42000 42000 0 -1 4194304 0 0 0 0 0 0 0 0 20 0 1 0 200 0 0";
  });
  syncBuiltinESMExports();
  assert.equal(acpProcessGone(job), false);
  await stopOrphanedAcpGroup(job);
  assert.deepEqual(signals, ["SIGTERM", "SIGKILL"]);
  present = true;
  Object.defineProperty(process, "platform", { value: "darwin" });
  job.acpProcessStart = "ps:Wed Jan  1 00:00:02 2025";
  assert.equal(acpProcessGone(job), false);
  await stopOrphanedAcpGroup(job);
  assert.equal(signals.length, 2);
});

test("ACP-6 cleans a surviving old group after leader exit and handles reused leaders safely", async t => {
  platform(t, "linux");
  const pid = 444, signals = [], state = { groupAlive: true, leaderAlive: false, pgid: 999 };
  t.mock.method(process, "kill", (target, signal) => {
    if (signal === 0) {
      if (target === pid) {
        if (!state.leaderAlive) throw Object.assign(new Error("gone"), { code: "ESRCH" });
        return true;
      }
      if (target === -pid && state.groupAlive) return true;
      throw Object.assign(new Error("gone"), { code: "ESRCH" });
    }
    assert.equal(target, -pid);
    signals.push(signal);
    if (signal === "SIGKILL") state.groupAlive = false;
    return true;
  });
  syncBuiltinESMExports();
  const oldGroup = { acpProcessPid: pid, acpProcessGroup: true, acpProcessExited: true };
  assert.equal(acpProcessGone(oldGroup), false);
  await stopOrphanedAcpGroup(oldGroup);
  assert.deepEqual(signals, ["SIGTERM", "SIGKILL"]);
  assert.equal(acpProcessGone(oldGroup), true);

  state.groupAlive = true; state.leaderAlive = true; state.pgid = 999; signals.length = 0;
  t.mock.method(childProcess, "spawnSync", () => ({ status: 0,
    stdout: `${state.pgid} S Wed Jan  1 00:00:02 2025 /unrelated acp` }));
  t.mock.method(fs, "readFileSync", file => {
    if (file === "/proc/sys/kernel/random/boot_id") return "current-boot\n";
    if (file === `/proc/${pid}/stat`) return `${pid} (unrelated) S 1 ${pid} ${pid} 0 -1 4194304 0 0 0 0 0 0 0 0 20 0 1 0 200 0 0\n`;
    throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
  });
  syncBuiltinESMExports();
  // The reused PID leads another group, so the historical group remains safe
  // to signal while its old child is still present.
  const reused = { acpProcessPid: pid, acpProcessGroup: true, acpProcessStart: "linux:old-boot:100" };
  assert.equal(acpProcessGone(reused), false);
  await stopOrphanedAcpGroup(reused);
  assert.deepEqual(signals, ["SIGTERM", "SIGKILL"]);

  state.groupAlive = true; signals.length = 0;
  // Same numeric PGID is now led by the reused process. The old group cannot
  // still exist, so report gone and never signal the replacement.
  state.pgid = pid;
  assert.equal(acpProcessGone(reused), true);
  await stopOrphanedAcpGroup(reused);
  assert.deepEqual(signals, []);
});

test("RUNTIME-17 / PERF-16 a saturated queue leaves unchanged slots on disk", t => {
  const { env, ledger } = slotsFixture();
  const acquire = () => tryAcquireConcurrency({ limit: 1, env });
  const holder = acquire();
  const read = fs.readFileSync, rename = fs.renameSync;
  let reads = 0, writes = 0;
  t.mock.method(fs, "readFileSync", function(file, ...args) {
    if (file === ledger) reads++;
    return read.call(this, file, ...args);
  });
  t.mock.method(fs, "renameSync", function(from, to) {
    if (to === ledger) writes++;
    return rename.call(this, from, to);
  });
  for (let i = 0; i < 5; i++) assert.equal(acquire(), null);
  assert.equal(writes, 0);
  assert.equal(reads, 5);
  holder.submitted();
  holder.submitted();
  holder.release();
  holder.release();
  assert.equal(writes, 2);
  assert.deepEqual(JSON.parse(fs.readFileSync(ledger)), []);
});

test("detached fallback marks both attempts unstarted only on a proven launcher spawn failure", t => {
  const missing = path.join(makeTempDir(), "absent");
  assert.throws(() => spawnDetached(missing), { message: "Detached fallback spawn failed", firstSpawnFailed: true });
  // A timeout or broken PID handshake can follow a successful target spawn.
  t.mock.method(childProcess, "spawnSync", () => ({ pid: 33000, status: null, error: { code: "ETIMEDOUT" } }));
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  assert.throws(() => spawnDetached(missing), error => {
    assert.equal(error.message, "Detached fallback spawn failed");
    assert.equal(Object.hasOwn(error, "firstSpawnFailed"), false);
    return true;
  });
  t.mock.method(childProcess, "spawnSync", () => ({ status: 1, stdout: "not-started\n" }));
  t.mock.method(childProcess, "spawn", () => {
    throw Object.assign(new Error("spawn E2BIG"), { syscall: "spawn", code: "E2BIG" });
  });
  syncBuiltinESMExports();
  assert.throws(() => spawnDetached(missing), { code: "E2BIG", firstSpawnFailed: true });
});
