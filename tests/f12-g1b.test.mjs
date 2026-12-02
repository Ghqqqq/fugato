import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { lifecycleHarness } from "./fake-codex-fixture.mjs";
import { listJobs } from "../plugins/codex/scripts/lib/state.mjs";
import { mapPermissionPolicy } from "../plugins/codex/scripts/lib/permission-policy.mjs";

const { makeTempDir, initGitRepo, installFakeCodex, buildEnv, script, run, json, direct, writeJobFile,
  upsertJob, updateJob, resolveJobFile, readJobFile, activityReader } = await lifecycleHarness();

function setup(behavior = "review-ok") {
  const dir = makeTempDir(), repo = path.join(dir, "repo");
  fs.mkdirSync(repo);
  initGitRepo(repo);
  installFakeCodex(dir, behavior);
  const env = { ...buildEnv(dir), CODEX_COMPANION_SESSION_ID: "session" };
  const seed = (patch, { indexOnly = false } = {}) => {
    const record = { id: "test-job", workspaceRoot: repo, sessionId: "session", ownerId: "owner",
      jobClass: "task", kind: "task", request: { cwd: repo }, createdAt: new Date().toISOString(),
      status: "running", logFile: path.join(dir, "worker.log"), ...patch };
    upsertJob(repo, { id: record.id, ...(indexOnly ? record : {}) });
    if (!indexOnly) updateJob(repo, record.id, () => record);
    return record.id;
  };
  const call = (...args) => run(process.execPath, [script, ...args], { cwd: repo, env });
  const preload = (source, args, input) => {
    const file = path.join(dir, "preload.mjs");
    fs.writeFileSync(file, source);
    return run(process.execPath, ["--import", file, script, ...args], { cwd: repo, env, input });
  };
  const job = id => readJobFile(resolveJobFile(repo, id));
  const server = (turnStatus = "inProgress") => {
    const now = Math.floor(Date.now() / 1000);
    fs.writeFileSync(path.join(dir, "fake-codex-state.json"), JSON.stringify({ appServerStarts: 0, threads: [
      { id: "thread", cwd: repo, createdAt: now, updatedAt: now, turns: [
        { id: "turn", status: turnStatus, items: [], startedAt: now, completedAt: turnStatus === "inProgress" ? null : now }
      ] }
    ] }));
  };
  const requests = () => fs.readFileSync(path.join(dir, "fake-codex-state.json.requests.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
  return { dir, repo, env, seed, call, preload, job, server, requests };
}

test("OBS-1 result delivers the stored inferred answer while exact-turn recovery is unreachable", () => {
  const f = setup("lost-turn:unreadable");
  f.server();
  const answer = "Captured answer.";
  const id = f.seed({ status: "completed", threadId: "thread", turnId: "turn",
    result: { status: 0, rawOutput: answer, inferredCompletion: true, turnEnded: false } });
  const report = json(f.call("result", id, "--details", "--json"));
  assert.equal(report.status, "completed");
  assert.equal(report.summary, answer);
  assert.equal(report.recovery.status, "unreachable");
  assert.equal(report.blockers?.some(b => b.code === "thread_busy"), false);
  assert.equal(f.job(id).result.turnEnded, false);
  assert.ok(f.requests().some(r => r.method === "thread/read" && r.params.threadId === "thread" && r.params.includeTurns));
  const compact = json(f.call("result", id, "--report"));
  assert.equal(compact.status, "completed");
  assert.match(compact.notice, /unavailable/i);
  const raw = json(f.call("result", id, "--json"));
  assert.equal(raw.storedJob.result.rawOutput, answer);
  assert.equal(raw.recovery.status, "unreachable");
});

for (const during of [true, false]) {
  test(`CLI2-4 implicit cancel interrupts the exact turn when its wrapper dies ${during ? "after" : "before"} stop acceptance`, async t => {
    const f = setup("lost-turn:inProgress");
    f.server();
    const id = "test-job", file = resolveJobFile(f.repo, id);
    const wrapper = spawn(process.execPath, ["-e", during ? `
      const fs = require("node:fs");
      setInterval(() => {
        if (fs.existsSync(process.argv[1]) && JSON.parse(fs.readFileSync(process.argv[1])).cancelRequested) process.exit();
      }, 20);` : "", file], { cwd: f.repo, env: f.env, stdio: "ignore" });
    const exited = new Promise(resolve => wrapper.on("exit", resolve));
    t.after(() => { if (wrapper.exitCode === null && !wrapper.signalCode) wrapper.kill(); });
    if (!during) await exited;
    f.seed({ id, threadId: "thread", turnId: "turn", pid: wrapper.pid });
    const { stdout } = await promisify(execFile)(process.execPath, [script, "cancel", "--json"], { cwd: f.repo, env: f.env, timeout: 30000 });
    const report = JSON.parse(stdout);
    assert.equal(report.status, "cancelled");
    assert.equal(report.confirmation, "confirmed");
    assert.equal(report.turnInterrupted, true);
    assert.ok(f.requests().some(r => r.method === "turn/interrupt" && r.params.threadId === "thread" && r.params.turnId === "turn"));
    await exited;
  });
}

test("CLI2-5 a cancelled unsubmitted job, report, artifact and cancel reply agree", () => {
  const f = setup(), id = f.seed({ status: "failed", turnSubmission: null, threadId: null });
  const reply = json(f.call("cancel", id, "--json"));
  const job = f.job(id);
  assert.deepEqual([reply.status, job.status, job.report.status, job.result.workerStatus], Array(4).fill("cancelled"));
  assert.equal(job.turnResolution, "notStarted");
  assert.equal(job.result.turnEnded, true);
  assert.equal(readJobFile(job.resultFile).interruptionReason, "cancelled_by_user");
  for (const output of [reply, json(f.call("cancel", id, "--json"))]) {
    assert.equal(output.confirmation, "confirmed");
    assert.equal(output.turnInterruptAttempted, false);
    assert.equal(output.turnInterrupted, false);
  }
});

test("CLI2-5 recovery preserves an accepted stop when the server completed", () => {
  const f = setup("lost-turn:completed");
  f.server("completed");
  const id = f.seed({ status: "failed", threadId: "thread", turnId: "turn", cancelRequested: { reason: "cancelled_by_user" } });
  const report = json(f.call("result", id, "--details"), 1);
  assert.equal(report.status, "cancelled");
  assert.equal(f.job(id).turnResolution, "completed");
  const reply = json(f.call("cancel", id, "--json"));
  assert.equal(reply.status, "cancelled");
  assert.equal(reply.turnInterruptAttempted, false);
  assert.equal(reply.turnInterrupted, false);
  assert.equal(f.requests().some(r => r.method === "turn/interrupt"), false);
});

for (const mismatch of [false, true]) {
  test(`CLI2-6 dead ACP preserves its accepted stop with a ${mismatch ? "mismatched" : "missing"} artifact`, () => {
    const f = setup(), id = f.seed({ backend: "antigravity", pid: 2147483647, acpProcessExited: true,
      threadId: "acp-session", turnId: "prompt" });
    if (mismatch) {
      const file = resolveJobFile(f.repo, id).replace(/\.json$/, ".result.json");
      fs.writeFileSync(file, JSON.stringify({ backend: "antigravity", jobId: "other", threadId: "acp-session", turnId: "prompt",
        turnEnded: true, rawOutput: "irrelevant", status: 0 }));
    }
    const reply = json(f.call("cancel", id, "--json"), 2);
    assert.equal(reply.confirmation, "unconfirmed");
    const job = f.job(id);
    assert.deepEqual([job.status, job.report.status, job.result.workerStatus], Array(3).fill("cancelled"));
    assert.equal(job.result.interruptionReason, "cancelled_by_user");
    assert.equal(job.result.interruptionConfirmed, false);
    assert.equal(job.turnResolution, "unknown");
  });
}

function adoptAtLock(caller, id) {
  // Rotate ownership after selection, just before the target operation takes its lock.
  const runtime = new URL("../plugins/codex/scripts/lib/job-runtime.mjs", import.meta.url).href;
  return `
    import fs from "node:fs";
    import { adoptJob } from ${JSON.stringify(runtime)};
    const rename = fs.renameSync;
    fs.renameSync = function(from, to, ...rest) {
      if (String(to).endsWith(".state-lock") && new Error().stack.includes(${JSON.stringify("at " + caller + " (")})) {
        fs.renameSync = rename;
        if (!adoptJob(process.cwd(), ${JSON.stringify(id)}, "replacement").adopted) throw new Error("Fixture adoption failed");
      }
      return rename.call(this, from, to, ...rest);
    };`;
}

function leased(f) {
  return f.seed({ leaseExpiresAt: Date.now() + 120000, pid: process.pid, direct: true,
    request: { cwd: f.repo, permissionPolicy: mapPermissionPolicy({ mode: "default" }) },
    pendingQuestion: { id: "question", text: "Which?", options: [], expiresAt: Date.now() + 120000 } });
}

for (const verb of ["wait", "answer"]) {
  test(`CLI2-7 ${verb} fences a permission-triggered stop against adoption`, () => {
    const f = setup(), id = leased(f);
    json(f.call("setup", "--permission-mapping", "claude", "--json"));
    const args = [verb, id, "--owner", "owner", "--claude-permission-mode", "plan", "--direct",
      ...(verb === "answer" ? ["--question", "question"] : [])];
    const reply = direct(f.preload(adoptAtLock("requestCancel", id), args, "fixture answer"), 2);
    assert.equal(reply.status, "ownership_moved");
    assert.equal(f.job(id).sessionId, "replacement");
    assert.equal(f.job(id).cancelRequested, undefined);
    assert.equal(f.job(id).pendingQuestion.answer, undefined);
  });
}

test("CLI2-7 direct answer returns ownership_moved if adoption wins the attachment lock", () => {
  const f = setup(), id = leased(f);
  const args = ["answer", id, "--question", "question", "--owner", "owner", "--direct"];
  const reply = direct(f.preload(adoptAtLock("attachOwnerWait", id), args, "fixture answer"), 2);
  assert.equal(reply.status, "ownership_moved");
  assert.equal(f.job(id).pendingQuestion.answer, undefined);
});

test("NATIVE-5 delayed owner-fenced cancel refuses either a rotated owner or the wrong session", () => {
  const f = setup(), id = leased(f);
  const guarded = ["cancel", id, "--owner", "owner", "--session", "session", "--json"];
  const moved = json(f.preload(adoptAtLock("requestCancel", id), guarded), 2);
  assert.equal(moved.status, "ownership_moved");
  const current = f.job(id);
  assert.equal(current.sessionId, "replacement");
  for (const [owner, session] of [["owner", current.sessionId], [current.ownerId, "session"]]) {
    assert.equal(json(f.call("cancel", id, "--owner", owner, "--session", session, "--json"), 2).status, "ownership_moved");
  }
  assert.equal(f.job(id).cancelRequested, undefined);
});

test("NATIVE-5 a by-name cancel is fenced to the owner selected by the resolver", () => {
  const f = setup(), id = leased(f);
  updateJob(f.repo, id, () => ({ agentName: "Curie" }));
  const reply = json(f.preload(adoptAtLock("requestCancel", id), ["cancel", "Curie", "--json"]), 2);
  assert.equal(reply.status, "ownership_moved");
  assert.equal(f.job(id).sessionId, "replacement");
  assert.equal(f.job(id).cancelRequested, undefined);
});

for (const status of ["needs_input", "blocked"]) {
  test(`STATE-2 exact-turn reconciliation retains an inferred ${status} report and exit code`, () => {
    const f = setup("lost-turn:interrupted");
    f.server("interrupted");
    const summary = status === "blocked" ? "" : "Captured report.", question = status === "needs_input" ? "Which scope?" : null;
    const blockers = status === "blocked" ? [{ code: "missing_input", message: "A required input is missing." }] : [];
    const structured = { status, summary, question, blockers, keyFindings: [], assumptions: [], verification: [] };
    const id = f.seed({ status, threadId: "thread", turnId: "turn", report: { jobId: "test-job", ...structured },
      result: { status: 0, workerStatus: status, rawOutput: summary, structured, inferredCompletion: true, turnEnded: false } });
    const report = json(f.call("result", id, "--details"), 2);
    assert.equal(report.status, status);
    assert.equal(report.exitCode, 2);
    assert.equal(report.summary, summary);
    assert.equal(report.question ?? null, question);
    assert.deepEqual(report.blockers, blockers);
    const job = f.job(id);
    assert.equal(job.turnResolution, "interrupted");
    assert.equal(job.result.turnEnded, true);
    assert.equal(job.result.status, 2);
    assert.deepEqual(job.result.structured, structured);
    assert.deepEqual(readJobFile(job.resultFile ?? resolveJobFile(f.repo, id).replace(/\.json$/, ".result.json")).structured, structured);
  });
}

test("CLI2-8 JSON wait leaves unread activity available when the final write fails", () => {
  const f = setup(), id = f.seed({ status: "completed", activity: [{ seq: 1, type: "agentMessage", text: "progress" }],
    result: { status: 0, turnEnded: true, rawOutput: "done" }, reportTracking: 1 });
  const args = ["wait", id, "--json"];
  const failed = f.preload(`process.stdout.write = (_line, callback) => {
    process.nextTick(callback, Object.assign(new Error("closed"), { code: "EPIPE" })); return false;
  };`, args);
  assert.equal(failed.status, 130, failed.stderr);
  assert.equal(failed.stdout, "");
  assert.equal(f.job(id).activityCursors?.[activityReader()], undefined);
  assert.equal(f.job(id).reportEmittedAt, undefined);
  const retry = json(f.call(...args));
  assert.deepEqual([retry.activityCount, retry.cursor], [1, 1]);
  assert.equal(json(f.call(...args)).activityCount, 0);
});

test("CLI2-11 wait leaves a live index-only launch intact and recovers an abandoned one", () => {
  const f = setup();
  for (const directMode of [true, false]) {
    const id = f.seed({ id: "launch-" + directMode, direct: directMode, launcherPid: process.pid, status: "queued" }, { indexOnly: true });
    const args = ["wait", id, "--owner", "owner", "--timeout-sec", "1", directMode ? "--direct" : "--json"];
    const output = f.call(...args);
    assert.equal((directMode ? direct : json)(output).status, "queued");
    assert.equal(fs.existsSync(resolveJobFile(f.repo, id)), false);
    upsertJob(f.repo, { id, launcherPid: 2147483647 });
    assert.equal((directMode ? direct : json)(f.call(...args), 1).status, "failed");
    assert.equal(f.job(id).turnResolution, "notStarted");
  }
});

for (const view of ["list", "result", "latest"]) {
  test(`CLI2-12 / PERF-9 ${view} repairs terminal private publication ahead of the index`, () => {
    const f = setup();
    f.seed({ id: "older", status: "completed", updatedAt: "2000-01-01T00:00:00.000Z", result: { status: 0, rawOutput: "old" } });
    const id = f.seed({}), active = f.job(id);
    writeJobFile(f.repo, id, { ...active, status: "completed", phase: "done", result: { status: 0, rawOutput: "new", turnEnded: true } });
    assert.equal(listJobs(f.repo).find(j => j.id === id).status, "running");
    if (view === "list") {
      const report = json(f.call("status", "--json"));
      assert.equal(report.running.length, 0);
      assert.equal(report.latestFinished.id, id);
      assert.equal(report.latestFinished.result, undefined);
    } else {
      const report = json(f.call("result", ...(view === "result" ? [id] : []), "--json"));
      assert.equal(report.job.id, id);
      assert.equal(report.storedJob.result.rawOutput, "new");
    }
    assert.equal(listJobs(f.repo).find(j => j.id === id).status, "completed");
  });
}

test("NATIVE-8 status projects authoritative private turnEnded for exact and listed jobs", () => {
  const f = setup();
  const id = f.seed({ status: "failed", backend: "antigravity",
    result: { status: 1, turnEnded: true, error: "fixture", rawOutput: "private output" } });
  const active = f.seed({ id: "pending", pid: process.pid, result: { turnEnded: false } });
  for (const job of [json(f.call("status", id, "--json")).job, json(f.call("status", "--all", "--json")).latestFinished]) {
    assert.equal(job.id, id);
    assert.equal(job.turnEnded, true);
    assert.equal(job.result, undefined);
  }
  assert.equal(json(f.call("status", active, "--json")).job.turnEnded, false);
  const legacy = f.seed({ id: "legacy", status: "completed", result: { status: 0, rawOutput: "original result" } });
  assert.equal(json(f.call("status", legacy, "--json")).job.turnEnded, true);
  const refused = f.seed({ id: "refused", status: "blocked", turnSubmission: null, result: { turnEnded: false } });
  assert.equal(json(f.call("status", refused, "--json")).job.turnEnded, true);
});

test("CLI1-13 status wait rejects invalid budgets and treats zero as an immediate snapshot", () => {
  const f = setup(), id = f.seed({ status: "completed", result: { status: 0, turnEnded: true } });
  for (const invalid of ["invalid", "Infinity", "-1", "1.5", "9007199254740992"]) {
    const reply = f.call("status", id, "--wait", "--timeout-ms=" + invalid, "--json");
    assert.equal(reply.status, 1);
    assert.match(reply.stderr, /timeout-ms/);
  }
  updateJob(f.repo, id, () => ({ status: "running", result: null, pid: process.pid }));
  const check = json(f.call("status", id, "--wait", "--timeout-ms", "0", "--json"));
  assert.equal(check.timeoutMs, 0);
  assert.equal(check.waitTimedOut, true);
  assert.equal(check.job.status, "running");
});
