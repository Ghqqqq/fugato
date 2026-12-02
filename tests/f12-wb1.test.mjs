import "./test-environment.mjs";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { lifecycleHarness } from "./fake-codex-fixture.mjs";
import { tryAcquireConcurrency } from "../plugins/codex/scripts/lib/concurrency.mjs";
import { newJobBudget } from "../plugins/codex/scripts/lib/job-budget.mjs";
import { JobRuntime, recordTurnBudgetEnd } from "../plugins/codex/scripts/lib/job-runtime.mjs";
import { contextSetup } from "../plugins/codex/scripts/lib/setup-config.mjs";
import { readJobFile, resolveJobFile, resolveStateDir, upsertJob, writeJobFile } from "../plugins/codex/scripts/lib/state.mjs";
import { taskArtifactPaths } from "../plugins/codex/scripts/lib/worker-report.mjs";

const { makeTempDir, run, spawnOwned, script, fixture, json, direct } = await lifecycleHarness();

const storedJob = (f, id) => readJobFile(path.join(resolveStateDir(f.repo, f.env), "jobs", `${id}.json`));

function seedReview(f, id, fields) {
  const previous = process.env.CODEX_COMPANION_HOME;
  process.env.CODEX_COMPANION_HOME = f.env.CODEX_COMPANION_HOME;
  try {
    const stateDir = resolveStateDir(f.repo, f.env);
    const jobsDir = path.join(stateDir, "jobs");
    fs.mkdirSync(jobsDir, { recursive: true });
    const logFile = path.join(jobsDir, `${id}.log`);
    fs.writeFileSync(logFile, `[${new Date().toISOString()}] Starting Codex Adversarial Review.\n`, "utf8");
    const artifacts = taskArtifactPaths(f.repo, id);
    const now = new Date().toISOString();
    const record = {
      id,
      kind: "adversarial-review",
      kindLabel: "adversarial-review",
      title: "Codex Adversarial Review",
      workspaceRoot: f.repo,
      jobClass: "review",
      summary: "Adversarial Review working-tree",
      write: false,
      sessionId: f.env.CODEX_COMPANION_SESSION_ID,
      status: "running",
      phase: "reviewing",
      createdAt: now,
      startedAt: now,
      updatedAt: now,
      logFile,
      ...artifacts,
      ...fields
    };
    const jobFile = writeJobFile(f.repo, id, record);
    upsertJob(f.repo, record);
    return { record, jobFile };
  } finally {
    process.env.CODEX_COMPANION_HOME = previous;
  }
}

test("RUNTIME-7 checkBudget and watchdog tick ignore a runtime whose budget has turnEndedAt", t => {
  let now = 200000, tick = null;
  t.mock.method(Date, "now", () => now);
  t.mock.method(globalThis, "setInterval", cb => { tick = cb; return null; });
  const cwd = makeTempDir("wb1-budget-");
  const id = "frozen-budget";
  const file = resolveJobFile(cwd, id);
  writeJobFile(cwd, id, {
    id,
    workspaceRoot: cwd,
    jobClass: "task",
    status: "running",
    threadId: "thr_frozen",
    turnId: "turn_frozen",
    budget: { ...newJobBudget(0.01), runningSince: now }
  });
  const runtime = new JobRuntime(cwd, id);
  try {
    now += 650; // Crossed 600 ms right as the turn ended, before any watchdog tick.
    recordTurnBudgetEnd(runtime.abort.signal, "thr_frozen", "turn_frozen");
    assert.equal(readJobFile(file).budget.turnEndedAt, now);
    now += 1000;
    tick();
    assert.equal(runtime.checkBudget(), false);
    assert.equal(runtime.reason, null, "frozen turn budget must not trip budget_exceeded during cleanup");
  } finally {
    runtime.close();
  }
});

test("RUNTIME-7 confirmed turn freezes budget before slow cleanup while genuinely long turns still trip budget", async () => {
  // 1. Production integration: fake turn completes quickly, then client.close()
  // sleeps longer than the wall budget (0.015 min = 900 ms). Must end completed.
  const f = fixture("task-ok");
  // Patch through an entry module that then imports the companion: a preload
  // loaded with --import gets its own app-server.mjs instance on Node 18.18.
  const entry = path.join(f.dir, "slow-close-entry.mjs");
  const closeMarker = path.join(f.dir, "slow-close-ran");
  const appServerModule = new URL("../plugins/codex/scripts/lib/app-server.mjs", import.meta.url).href;
  fs.writeFileSync(entry, `
    import fs from "node:fs";
    import { CodexAppServerClient } from ${JSON.stringify(appServerModule)};
    const originalConnect = CodexAppServerClient.connect;
    CodexAppServerClient.connect = async function(...args) {
      const client = await originalConnect.apply(this, args);
      const originalClose = client.close.bind(client);
      client.close = async function(...closeArgs) {
        await new Promise(resolve => setTimeout(resolve, 1400));
        fs.writeFileSync(${JSON.stringify(closeMarker)}, "closed");
        return originalClose(...closeArgs);
      };
      return client;
    };
    process.argv[1] = ${JSON.stringify(script)};
    await import(${JSON.stringify(pathToFileURL(script).href)});
  `);
  const fastResult = run(
    process.execPath,
    [entry, "task", "--report", "--json", "--max-minutes", "0.015", "complete quickly"],
    { cwd: f.repo, env: f.env }
  );
  assert.equal(fs.existsSync(closeMarker), true, "slow cleanup hook must have executed");
  const completed = json(fastResult, 0);
  assert.equal(completed.status, "completed");
  assert.deepEqual(completed.blockers, []);
  const completedRecord = storedJob(f, completed.jobId);
  assert.equal(completedRecord.status, "completed");
  assert.equal(completedRecord.result.turnEnded, true);
  assert.equal(completedRecord.result.interruptionReason, null);
  assert.equal(typeof completedRecord.budget.turnEndedAt, "number");
  assert.equal(completedRecord.budget.exceeded, undefined);
  assert.equal(completedRecord.budget.runningSince, null);
  assert.ok(completedRecord.budget.consumedMs < 900, `expected consumedMs < 900, got ${completedRecord.budget.consumedMs}`);

  // 3. Genuinely long turn still trips budget_exceeded:max_minutes.
  const longFixture = fixture("writer-lock");
  const longResult = longFixture.call("task", "--direct", "--max-minutes", "0.015", "hold shared runtime");
  const interrupted = direct(longResult, 1);
  assert.equal(interrupted.status, "interrupted");
  assert.ok(interrupted.blockers.some(b => b.code === "budget_exceeded" && /max_minutes/.test(b.message)));
  const interruptedRecord = storedJob(longFixture, interrupted.jobId);
  assert.equal(interruptedRecord.status, "interrupted");
  assert.equal(interruptedRecord.result.interruptionReason, "budget_exceeded:max_minutes");
  assert.equal(interruptedRecord.budget.exceeded, "max_minutes");
});

test("RUNTIME-2 dead review wrapper reports terminal unknown outcome, preserves live reviews, and allows capped admission", async t => {
  const f = fixture("task-ok");
  contextSetup({ env: f.env, maxConcurrent: 1 });

  const dead = childProcess.spawnSync(process.execPath, ["-e", ""]);
  assert.equal(dead.status, 0);
  const deadPid = dead.pid;

  const sleeper = spawnOwned(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    cwd: f.repo,
    stdio: "ignore"
  });
  t.after(() => {
    try { process.kill(sleeper.pid, "SIGTERM"); } catch { /* already exited */ }
  });

  const { jobFile: deadJobFile } = seedReview(f, "review-dead-single", {
    pid: deadPid,
    threadId: "thr_dead_review",
    turnId: "turn_dead_review",
    turnSubmission: { at: new Date().toISOString(), transport: "broker", threadId: "thr_dead_review" }
  });
  // Also seed a second dead review to verify listing-only `status` reconciles too.
  seedReview(f, "review-dead-list", {
    pid: deadPid,
    threadId: "thr_dead_list",
    turnId: "turn_dead_list",
    turnSubmission: { at: new Date().toISOString(), transport: "broker", threadId: "thr_dead_list" }
  });
  // Live review wrapper must stay running.
  seedReview(f, "review-live-wrapper", {
    pid: sleeper.pid,
    threadId: "thr_live_review",
    turnId: "turn_live_review",
    turnSubmission: { at: new Date().toISOString(), transport: "broker", threadId: "thr_live_review" }
  });
  // Dead wrapper PID with live launcher PID or live owner must NOT be misreported.
  seedReview(f, "review-live-launcher", {
    pid: deadPid,
    launcherPid: sleeper.pid,
    threadId: "thr_live_launcher",
    turnId: "turn_live_launcher"
  });
  seedReview(f, "review-live-owner", {
    pid: deadPid,
    ownerAttached: true,
    ownerWaitPid: sleeper.pid,
    threadId: "thr_live_owner",
    turnId: "turn_live_owner"
  });
  // Legacy active review without any recorded PID has no durable death evidence.
  seedReview(f, "review-no-pid", {
    threadId: "thr_no_pid",
    turnId: "turn_no_pid"
  });

  // Simulate a stranded submitted slot from the dead adversarial-review wrapper.
  const ledgerDir = path.join(f.env.CODEX_COMPANION_HOME, "duet", "concurrency");
  fs.mkdirSync(ledgerDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    path.join(ledgerDir, "slots.json"),
    JSON.stringify([{ token: "stranded-review-slot", pid: deadPid, jobFile: deadJobFile, submitted: true }])
  );

  // Single-job status refresh for the dead review reports terminal unknown-outcome state.
  const deadStatus = json(f.call("status", "review-dead-single", "--json"));
  assert.equal(deadStatus.job.status, "failed");
  assert.equal(deadStatus.job.pid, null);
  assert.equal(deadStatus.job.turnEnded, false);
  assert.equal(deadStatus.job.turnResolution, "unknown");
  assert.equal(deadStatus.job.recovered, true);
  assert.equal(deadStatus.job.blockers[0].code, "review_wrapper_exited");
  assert.equal(deadStatus.job.blockers[0].threadId, "thr_dead_review");
  assert.equal(deadStatus.job.blockers[0].turnId, "turn_dead_review");
  assert.equal(deadStatus.recovery.status, "recovered");
  assert.equal(deadStatus.recovery.turnStatus, "unknown");
  assert.equal(deadStatus.recovery.threadId, "thr_dead_review");
  assert.equal(deadStatus.recovery.turnId, "turn_dead_review");

  // Result (compact, --details, and --json) reports the terminal unknown-outcome state with blocker & handles.
  const compactResult = json(f.call("result", "review-dead-single"), 1);
  assert.equal(compactResult.status, "failed");
  assert.equal(compactResult.blockers[0].code, "review_wrapper_exited");
  assert.match(compactResult.blockers[0].message, /thr_dead_review/);
  assert.match(compactResult.blockers[0].message, /turn_dead_review/);
  assert.equal(compactResult.next, null);

  const detailsResult = json(f.call("result", "review-dead-single", "--details"), 1);
  assert.equal(detailsResult.status, "failed");
  assert.equal(detailsResult.errorCode, "review_wrapper_exited");
  assert.equal(detailsResult.turnEnded, false);
  assert.equal(detailsResult.turnResolution, "unknown");
  assert.equal(detailsResult.threadId, "thr_dead_review");
  assert.equal(detailsResult.turnId, "turn_dead_review");
  assert.equal(detailsResult.recovery.turnStatus, "unknown");
  assert.equal(detailsResult.blockers[0].code, "review_wrapper_exited");

  const jsonResult = json(f.call("result", "review-dead-single", "--json"), 0);
  assert.equal(jsonResult.job.status, "failed");
  assert.equal(jsonResult.storedJob.turnResolution, "unknown");
  assert.equal(jsonResult.storedJob.result.turnEnded, false);
  assert.equal(fs.existsSync(detailsResult.resultFile), true);
  assert.equal(fs.existsSync(detailsResult.rawOutputFile), true);

  const waitedResult = json(f.call("wait", "review-dead-single", "--direct", "--quiet", "--details"), 1);
  assert.equal(waitedResult.status, "failed");
  assert.equal(waitedResult.errorCode, "review_wrapper_exited");
  assert.equal(waitedResult.blockers[0].code, "review_wrapper_exited");

  // Listing status reconciles review-dead-list and keeps live reviews running.
  const allStatus = json(f.call("status", "--json"));
  const runningIds = new Set(allStatus.running.map(job => job.id));
  assert.equal(runningIds.has("review-dead-single"), false);
  assert.equal(runningIds.has("review-dead-list"), false);
  assert.equal(runningIds.has("review-live-wrapper"), true);
  assert.equal(runningIds.has("review-live-launcher"), true);
  assert.equal(runningIds.has("review-live-owner"), true);
  assert.equal(runningIds.has("review-no-pid"), true);
  const finished = [allStatus.latestFinished, ...allStatus.recent].filter(Boolean);
  const listedDead = finished.find(job => job.id === "review-dead-list");
  assert.ok(listedDead, "dead review must move out of running into finished list");
  assert.equal(listedDead.status, "failed");
  assert.equal(listedDead.turnEnded, false);
  assert.equal(listedDead.turnResolution, "unknown");
  assert.equal(listedDead.blockers[0].code, "review_wrapper_exited");

  // Single-job status for live review stays running.
  const liveStatus = json(f.call("status", "review-live-wrapper", "--json"));
  assert.equal(liveStatus.job.status, "running");
  assert.equal(liveStatus.job.pid, sleeper.pid);
  assert.equal(liveStatus.recovery, undefined);

  // Next capped admission at cap=1 succeeds (dead submitted review slot is reclaimed).
  const slot = tryAcquireConcurrency({ limit: 1, env: f.env });
  assert.ok(slot, "dead review slot must be reclaimed at cap=1");
  slot.release();
  const nextTask = direct(f.call("task", "--direct", "admitted after dead review"), 0);
  assert.equal(nextTask.status, "completed");
});
