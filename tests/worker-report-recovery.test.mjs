import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { syncBuiltinESMExports } from "node:module";
import { run, initGitRepo, waitForCondition } from "./helpers.mjs";
import { workerReportHarness } from "./fake-codex-fixture.mjs";
import { splitRawArgumentString } from "../plugins/codex/scripts/lib/args.mjs";
import { recordedThreadJobs } from "../plugins/codex/scripts/lib/job-runtime.mjs";
import { resolveStateFile, resolveStateRoot, upsertJob, writeJobFile } from "../plugins/codex/scripts/lib/state.mjs";

const {
  fixture, storedFixtureJob, recoveryBaseline, loseTurn, directJson, callAsync
} = await workerReportHarness();

test("owned and later waits keep a lost turn running until its exact outcome is available", () => {
  const f = fixture("lost-turn:inProgress"), original = loseTurn(f);
  assert.equal(original.status, "failed");

  const running = directJson(f.call("wait", original.id, "--direct", "--quiet", "--timeout-sec", "1"));
  assert.equal(running.status, "running");
  assert.ok(running.summary);
  assert.equal(running.next, running.blockers[0].recoveryCommand);
  assert.ok(running.blockers[0].cancelCommand);
  assert.equal(storedFixtureJob(f, original.id).status, "failed", "the observation must not rewrite the wrapper outcome");

  const waited = f.call("wait", original.id, "--direct", "--details", "--quiet", "--timeout-sec", "1");
  assert.equal(waited.status, 0, waited.stderr + waited.stdout);
  const pending = directJson(waited);
  assert.equal(pending.status, "running");
  assert.equal(pending.recovery.status, "running");
  assert.ok(pending.recovery.recoveryCommand && pending.recovery.cancelCommand);
  assert.equal(pending.continuationCommand, undefined);

  const state = f.state();
  Object.assign(state.threads[0].turns[0], { status: "completed", completedAt: Math.floor(Date.now() / 1000),
    items: [{ id: "recovered-answer", type: "agentMessage", phase: "final_answer", text: JSON.stringify({
      status: "completed", summary: "Completed the recorded work.", key_findings: [], assumptions: [], verification: [], blockers: [], question: null
    }) }] });
  fs.writeFileSync(path.join(f.dir, "fake-codex-state.json"), JSON.stringify(state));
  const finished = f.call("wait", original.id, "--direct", "--quiet");
  assert.equal(finished.status, 0, finished.stderr + finished.stdout);
  assert.equal(directJson(finished).status, "completed");
  assert.equal(directJson(f.call("result", original.id, "--details")).status, "completed");
  assert.equal(f.state().nextTurnId, 2, "observation never submits another turn");
});

test("thread acceptance times out and reaps the private runtime without submitting a turn", async () => {
  const patchRuntime = (f, marker, replacement) => {
    const binary = path.join(f.dir, "codex"), source = fs.readFileSync(binary, "utf8");
    assert.ok(source.includes(marker));
    fs.writeFileSync(binary, source.replace(marker, replacement));
  };
  const configure = f => Object.assign(f.env, {
    CODEX_COMPANION_ACCEPTANCE_TIMEOUT_MS: "500",
    // A missing explicit endpoint selects a private runtime, whose exit the
    // contract can verify without waiting for a shared broker's idle policy.
    CODEX_COMPANION_APP_SERVER_ENDPOINT: `unix:${path.join(f.dir, "missing.sock")}`
  });
  const failTask = async (f, ...args) => {
    const task = callAsync(f, "task", "--report", "--json", ...args, "fixture");
    // Safety ceiling, not an elapsed-time assertion.
    const guard = setTimeout(() => task.child.kill("SIGTERM"), 60000);
    let response;
    try { response = await task.done; }
    finally { clearTimeout(guard); }
    assert.equal(response.status, 1, response.stderr + response.stdout);
    const id = /Job handle: ([^;]+)/.exec(response.stderr)?.[1];
    assert.ok(id, response.stderr);
    const saved = storedFixtureJob(f, id);
    assert.equal(saved.status, "failed");
    for (const { pid } of f.state().launches) {
      assert.throws(() => process.kill(pid, 0), { code: "ESRCH" }, "private runtime was reaped");
    }
    return saved;
  };

  const start = fixture("review-ok", { mutable: true });
  configure(start);
  patchRuntime(start, 'case "thread/start": {', 'case "thread/start": { return;');
  const startupFailure = await failTask(start, "--fresh");
  assert.match(startupFailure.errorMessage, /thread\/start.*timed out/i);
  assert.equal(start.state().nextTurnId, 1);

  const resume = fixture("review-ok", { mutable: true });
  configure(resume);
  const seed = resume.call("task", "--report", "--json", "fixture");
  assert.equal(seed.status, 0, seed.stderr);
  const threadId = JSON.parse(seed.stdout).threadId;
  patchRuntime(resume, 'case "thread/resume": {', `case "thread/resume": {
    if (message.params.config) {
      send({ id: message.id, error: { code: -32602, message: "unknown field config" } }); break;
    }
    return;
  `);
  const resumeFailure = await failTask(resume, "--thread", threadId);
  assert.match(resumeFailure.errorMessage, /thread\/resume.*timed out/i);
  assert.equal(resume.state().nextTurnId, 2, "resume timeout submitted no new turn");
});

test("stored transport failures recover the exact terminal outcome, refusals and provenance without replay", () => {
  const shared = fixture("lost-turn:completed"), baseline = recoveryBaseline(shared);
  for (const outcome of ["completed", "needs_input", "failed", "mcp-refusal", "provider-refused"]) {
    baseline.restore();
    const original = baseline.original, state = shared.state(), turn = state.threads[0].turns[0];
    const isFailedTurn = outcome === "failed" || outcome === "provider-refused";
    turn.status = isFailedTurn ? "failed" : "completed";
    turn.error = outcome === "failed" ? { message: "Fixture worker failed" }
      : outcome === "provider-refused" ? { message: "Request rejected", codexErrorInfo: "cyberPolicy" } : null;
    const message = turn.items.find(item => item.type === "agentMessage");
    const question = outcome === "needs_input" ? "Which fixture dependency should be used?" : null;
    if (outcome === "needs_input") {
      message.text = JSON.stringify({ ...JSON.parse(message.text), status: "needs_input", summary: "Fixture dependency unavailable.", blockers: [], question });
    } else if (outcome === "mcp-refusal") {
      turn.items = [
        { type: "mcpToolCall", id: "refusal", server: "node_repl", tool: "js", status: "failed",
          error: { message: "Computer Use was not approved to use Google Chrome." } },
        message
      ];
    }
    fs.writeFileSync(path.join(shared.dir, "fake-codex-state.json"), JSON.stringify(state));

    // Legacy releases persisted the diagnostic without a typed transport marker.
    if (outcome === "completed") storedFixtureJob(shared, original.id, { errorMessage: "Codex broker connection closed during startup.",
      result: { status: 1, error: "Codex broker connection closed during startup.", threadId: original.threadId, turnId: original.turnId } });
    const expected = outcome === "mcp-refusal" || outcome === "provider-refused" ? "blocked" : outcome;
    if (outcome === "completed") {
      const status = directJson(shared.call("status", original.id, "--json"));
      assert.equal(status.job.status, "completed");
      assert.equal(status.job.turnResolution, "completed");
    }

    const waited = shared.call("wait", original.id, "--owner", original.ownerId, "--direct");
    const exitCode = expected === "completed" ? 0 : expected === "failed" ? 1 : 2;
    assert.equal(waited.status, exitCode, waited.stderr + waited.stdout);
    const compact = directJson(waited), detailsResponse = shared.call("result", original.id, "--details");
    assert.equal(detailsResponse.status, exitCode, detailsResponse.stderr + detailsResponse.stdout);
    const report = directJson(detailsResponse), saved = storedFixtureJob(shared, original.id);
    assert.equal(compact.status, expected);
    assert.equal(report.status, expected);
    assert.equal(saved.status, expected);
    assert.equal(saved.result.workerStatus, expected);
    assert.equal(report.recovered, true); assert.equal(saved.recovered, true);
    assert.equal(report.recoveredAt, saved.recoveredAt);
    assert.equal(report.completedAt, new Date(turn.completedAt * 1000).toISOString());
    assert.equal(saved.completedAt, report.completedAt);
    assert.notEqual(report.completedAt, report.recoveredAt);
    const originalError = outcome === "completed" ? "Codex broker connection closed during startup." : original.errorMessage;
    assert.equal(report.recovery.originalError, originalError);
    assert.equal(report.recovery.wrapperEndedAt, original.completedAt);
    assert.equal(report.recovery.turnStatus, turn.status);
    assert.equal(report.recovery.source, "thread/read");
    assert.deepEqual([report.threadId, report.turnId, report.recovery.turnId], [original.threadId, original.turnId, original.turnId]);
    assert.equal(JSON.parse(fs.readFileSync(saved.resultFile)).recovery.originalError, originalError);
    if (outcome === "mcp-refusal") {
      assert.equal(saved.result.structured.status, "completed");
      assert.deepEqual(report.blockers, [{ code: "computer_use_app_not_approved", app: "Google Chrome",
        message: "Computer Use was not approved to use Google Chrome" }]);
      assert.deepEqual(saved.result.blockers, report.blockers);
    } else if (outcome === "provider-refused") {
      assert.equal(compact.blockers[0].code, "provider_refused");
      assert.equal(report.blockers[0].code, "provider_refused");
      assert.equal(report.exitCode, 2);
      assert.equal(saved.result.structured.status, "completed");
      assert.equal(saved.result.codexErrorInfo, "cyberPolicy");
      assert.equal(saved.result.status, 1, "the failed runtime status remains separate from the blocked report");
    } else if (question) {
      assert.deepEqual(report.blockers, [{ code: "needs_input", message: question }]);
      assert.equal(report.question, question);
    } else if (outcome === "failed") {
      assert.equal(saved.errorMessage, "Fixture worker failed");
    }
    const reread = directJson(shared.call("result", original.id, "--details"));
    assert.deepEqual(reread.recovery, report.recovery);
    assert.equal(reread.recoveredAt, report.recoveredAt);
    assert.deepEqual(shared.state().turnReads, [{ threadId: original.threadId, includeTurns: true }]);
    assert.equal(shared.state().nextTurnId, 2, "recovery never replays the turn");
  }

  // Stop intent may reach the job before recovery but after its runtime dies.
  const interrupted = fixture("lost-turn:interrupted"), interruptedBaseline = recoveryBaseline(interrupted);
  for (const stop of ["cancel", "owner-stop"]) {
    interruptedBaseline.restore();
    const original = interruptedBaseline.original;
    if (stop === "cancel") assert.equal(interrupted.call("cancel", original.id, "--json").status, 0);
    else storedFixtureJob(interrupted, original.id, { ownerDetachReason: "signal" });
    const response = interrupted.call("result", original.id), report = directJson(response);
    assert.equal(response.status, 1);
    assert.equal(report.status, stop === "cancel" ? "cancelled" : "interrupted");
    assert.equal(report.blockers?.some(blocker => blocker.code === "codex_runtime_restarted") ?? false, false);
    assert.equal(interrupted.state().nextTurnId, 2);
  }

  interruptedBaseline.restore();
  const original = interruptedBaseline.original;
  const status = directJson(interrupted.call("status", original.id, "--json"));
  assert.equal(status.job.status, "blocked");
  assert.equal(status.job.turnResolution, "interrupted");
  const waited = interrupted.call("wait", original.id, "--owner", original.ownerId, "--direct");
  assert.equal(waited.status, 2, waited.stderr + waited.stdout);
  const compact = directJson(waited), report = directJson(interrupted.call("result", original.id, "--details"));
  assert.equal(report.blockers[0].code, "codex_runtime_restarted");
  assert.equal(report.exitCode, 2);
  assert.equal(report.interruptionReason, "codex_runtime_restarted");
  assert.equal(report.interruptionConfirmed, true);
  assert.deepEqual(splitRawArgumentString(compact.next), ["fugato", "task", "--to", compact.worker]);
  const continued = directJson(interrupted.call(...splitRawArgumentString(compact.next).slice(1), "--direct", "Continue fixture work."));
  assert.equal(continued.status, "completed");
  assert.equal(storedFixtureJob(interrupted, continued.jobId).threadId, original.threadId);
  assert.equal(interrupted.state().nextTurnId, 3, "only the explicit continuation submits another turn");
});

test("an unresolved transport failure stays blocked until explicit exact-turn cancel is confirmed", () => {
  const f = fixture("lost-turn:inProgress"), original = loseTurn(f);
  const changeServer = patch => fs.writeFileSync(path.join(f.dir, "fake-codex-state.json"), JSON.stringify({ ...f.state(), ...patch }));
  const status = () => directJson(f.call("status", original.id, "--json"));
  assert.equal(status().job.turnResolution, "in_progress");
  const blocked = directJson(f.call("task", "--continue", original.id, "--direct", "follow up"));
  assert.equal(blocked.status, "blocked");
  assert.ok(blocked.blockers[0].cancelCommand);
  const blocker = directJson(f.call("result", blocked.jobId, "--details")).blockers[0];
  const observe = run("/bin/sh", ["-c", blocker.recoveryCommand], { cwd: f.repo, env: f.env });
  assert.equal(directJson(observe).job.turnResolution, "in_progress");
  assert.equal(f.state().nextTurnId, 2);
  assert.equal(f.state().lastInterrupt, null);

  changeServer({ unreachable: true });
  const cancel = () => run("/bin/sh", ["-c", blocker.cancelCommand], { cwd: f.repo, env: f.env });
  const offline = f.call("cancel", original.agentName, "--json");
  assert.equal(offline.status, 2, offline.stderr + offline.stdout);
  assert.equal(directJson(offline).confirmation, "unconfirmed");
  assert.match(directJson(offline).detail, /unreachable/);
  assert.deepEqual(storedFixtureJob(f, original.id).result, original.result);
  assert.equal(storedFixtureJob(f, original.id).turnResolution, "unknown");
  assert.equal(f.state().lastInterrupt, null);
  changeServer({ unreachable: false, unreadable: true });
  assert.equal(status().job.turnResolution, "unknown");
  changeServer({ unreadable: false, ignoreInterrupt: true });
  assert.equal(cancel().status, 2, "an interrupt acknowledgement alone must not release the thread");
  assert.equal(storedFixtureJob(f, original.id).turnResolution, "in_progress");
  changeServer({ ignoreInterrupt: false });
  const stopped = cancel();
  assert.equal(stopped.status, 0, stopped.stderr + stopped.stdout);
  assert.equal(directJson(stopped).confirmation, "confirmed");
  const saved = storedFixtureJob(f, original.id);
  assert.equal(saved.status, "cancelled");
  assert.equal(saved.turnResolution, "interrupted");
  assert.equal(saved.recovery.originalError, original.errorMessage);
  assert.equal(saved.recovery.interruptRequested, true);
  assert.deepEqual(f.state().lastInterrupt, { threadId: original.threadId, turnId: original.turnId });
  assert.equal(f.state().lastThreadResume.threadId, original.threadId);
  const followup = f.call("task", "--to", original.agentName, "--direct", "follow up");
  assert.equal(followup.status, 0, followup.stderr + followup.stdout);
  assert.equal(directJson(followup).status, "completed");
  assert.equal(f.state().nextTurnId, 3);

  // A worker-reported failure, even with the old diagnostic as its text, is
  // terminal and must never be overwritten by a server read.
  const workerFailure = { status: 1, error: "Codex broker connection closed during startup.", turnEnded: true, workerStatus: "failed" };
  storedFixtureJob(f, original.id, { status: "failed", recovered: false, result: workerFailure });
  const reads = f.state().turnReads.length;
  status();
  assert.equal(f.state().turnReads.length, reads);
  assert.deepEqual(storedFixtureJob(f, original.id).result, workerFailure);
});

test("running predecessor blocks a direct follow-up with an observational status command", async () => {
  const f = fixture("w5-working");
  const launch = JSON.parse(f.call("task", "--detached", "--json", "fixture work").stdout);
  const waiter = callAsync(f, "wait", launch.jobId, "--owner", launch.ownerId, "--direct");
  try {
    await waitForCondition(() => { const job = storedFixtureJob(f, launch.jobId); return job.turnId && job.ownerAttached; });
    const job = storedFixtureJob(f, launch.jobId);
    const response = f.call("task", "--thread", job.threadId, "--direct", "follow up");
    assert.equal(response.status, 2, response.stderr + response.stdout);
    const compact = directJson(response);
    const report = directJson(f.call("result", compact.jobId, "--details"));
    assert.equal(report.status, "blocked");
    assert.equal(report.turnId, null);
    assert.equal(report.blockers[0].code, "thread_busy");
    assert.equal(report.blockers[0].predecessorJobId, job.id);
    assert.equal(report.blockers[0].predecessorStatus, "running");
    assert.match(report.blockers[0].recoveryCommand, / status .* --cwd .* --json$/);
    assert.doesNotMatch(report.blockers[0].recoveryCommand, /\bwait\b|--owner/);
    assert.ok(!report.blockers[0].recoveryCommand.includes(job.ownerId));
    assert.equal(f.state().nextTurnId, 2, "blocked job must never start a turn");
    const recovery = run("/bin/sh", ["-c", report.blockers[0].recoveryCommand], { cwd: f.repo, env: f.env });
    assert.equal(recovery.status, 0, recovery.stderr + recovery.stdout);
    assert.equal(directJson(recovery).job.status, "running");
    const observed = storedFixtureJob(f, job.id);
    assert.equal(observed.ownerId, job.ownerId);
    assert.equal(observed.ownerAttached, true);
    assert.equal(observed.ownerWaitToken, job.ownerWaitToken);
    assert.equal(observed.status, "running");
    assert.ok(!observed.interruptionReason);
    assert.ok(!f.state().lastInterrupt);
    assert.equal(storedFixtureJob(f, report.jobId).status, "blocked");
  } finally {
    f.call("cancel", launch.jobId, "--json");
    waiter.child.kill("SIGTERM");
    await waiter.done;
  }
});

test("recovery fetches the exact lost turn, even after a later turn on the same thread", t => {
  const f = fixture("review-ok");
  const first = JSON.parse(f.call("task", "--report", "--json", "first task").stdout);
  const second = JSON.parse(f.call("task", "--report", "--json", "--thread", first.threadId, "follow up").stdout);
  storedFixtureJob(f, first.jobId, { result: undefined, rendered: undefined, report: undefined, status: "running", pid: null });
  const recovered = f.call("result", first.jobId, "--details");
  assert.equal(recovered.status, 0, recovered.stderr);
  assert.equal(JSON.parse(recovered.stdout).turnId, first.turnId);
  assert.equal(JSON.parse(recovered.stdout).fileTrackingStatus, "partial");
  assert.equal(JSON.parse(recovered.stdout).sandbox, "danger-full-access", "the recovered report keeps the sandbox the job actually ran with");
  assert.equal(JSON.parse(f.call("result", "--thread", first.threadId, "--details").stdout).turnId, second.turnId);
  assert.equal(f.state().nextTurnId, 3, "recovery must not submit a third turn");

  // A missing reply cannot claim a foreign turn, including one whose wrapper
  // died. Incomplete records and two same-second starts remain unconfirmed.
  const attribution = fixture("lost-turn:inProgress");
  attribution.env.CODEX_COMPANION_HOME = path.join(attribution.dir, "isolated");
  const victim = loseTurn(attribution);
  const other = path.join(attribution.dir, "other"); fs.mkdirSync(other); initGitRepo(other);
  const withHome = fn => {
    const previous = process.env.CODEX_COMPANION_HOME;
    process.env.CODEX_COMPANION_HOME = attribution.env.CODEX_COMPANION_HOME;
    try { return fn(); } finally { process.env.CODEX_COMPANION_HOME = previous; }
  };
  const files = withHome(() => {
    const foreign = { ...victim, id: "foreign-owner", workspaceRoot: other, pid: null };
    const file = writeJobFile(other, foreign.id, foreign); upsertJob(other, foreign);
    // Metadata-only workspaces and damaged private records indexed on other
    // threads must not make every handle-less recovery ambiguous.
    const root = resolveStateRoot(), empty = path.join(root, "empty"), unrelated = path.join(root, "unrelated");
    fs.mkdirSync(path.join(empty, "jobs"), { recursive: true });
    fs.writeFileSync(path.join(empty, "jobs", "old.result.json"), "{}");
    fs.mkdirSync(path.join(root, "broker-only"));
    fs.mkdirSync(path.join(unrelated, "jobs"), { recursive: true });
    const elsewhere = { id: "elsewhere", workspaceRoot: other, threadId: "another-thread" };
    fs.writeFileSync(path.join(unrelated, "state.json"), JSON.stringify({ jobs: [elsewhere, { ...elsewhere, id: "missing" }] }));
    fs.writeFileSync(path.join(unrelated, "jobs", "elsewhere.json"), "{");
    fs.writeFileSync(path.join(unrelated, "jobs", "orphan.json"), JSON.stringify({ ...elsewhere, id: "orphan" }));
    return { file, index: resolveStateFile(other) };
  });
  const originalIndex = fs.readFileSync(files.index), originalJob = fs.readFileSync(files.file);
  assert.equal(withHome(() => recordedThreadJobs(victim.threadId).complete), true);

  let unreadableTarget = null;
  const origReadFileSync = fs.readFileSync;
  t.mock.method(fs, "readFileSync", (file, ...args) => {
    if (unreadableTarget && file === unreadableTarget) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
    return origReadFileSync.call(fs, file, ...args);
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });

  for (const damage of ["missing-index", "malformed-index", "unreadable-index", "missing-job", "malformed-job", "unreadable-job", "orphan-job", "mismatched-turn"]) {
    const target = damage.endsWith("index") ? files.index : files.file;
    try {
      if (damage.startsWith("missing")) fs.unlinkSync(target);
      else if (damage.startsWith("malformed")) fs.writeFileSync(target, "{");
      else if (damage.startsWith("unreadable")) unreadableTarget = target;
      else if (damage === "orphan-job") fs.writeFileSync(files.index, JSON.stringify({ ...JSON.parse(originalIndex), jobs: [] }));
      else if (damage === "mismatched-turn") fs.writeFileSync(files.file, JSON.stringify({ ...JSON.parse(originalJob), turnId: "other-turn" }));
      assert.equal(withHome(() => recordedThreadJobs(victim.threadId).complete), false, damage);
    } finally {
      unreadableTarget = null;
      fs.writeFileSync(files.index, originalIndex); fs.writeFileSync(files.file, originalJob);
    }
  }

  // End-to-end confirmation vs unconfirmed handling on readable, damaged and ambiguous states.
  const requestsFile = path.join(attribution.dir, "fake-codex-state.json.requests.jsonl");
  for (const [status, damage] of [["completed", "readable"], ["inProgress", "malformed-job"], ["completed", "two-missing"]]) {
    storedFixtureJob(attribution, victim.id, { ...victim, turnSubmission: undefined, turnId: null, recovered: false, recovery: null,
      result: { ...victim.result, turnId: null } });
    assert.equal(Object.hasOwn(storedFixtureJob(attribution, victim.id), "turnSubmission"), false);
    const state = attribution.state(); state.threads[0].turns[0].status = status;
    fs.writeFileSync(path.join(attribution.dir, "fake-codex-state.json"), JSON.stringify(state));
    if (damage === "malformed-job") fs.writeFileSync(files.file, "{");
    else if (damage === "two-missing") {
      const owner = JSON.parse(originalJob), index = JSON.parse(originalIndex);
      owner.turnId = null; index.jobs[0].turnId = null;
      fs.writeFileSync(files.file, JSON.stringify(owner)); fs.writeFileSync(files.index, JSON.stringify(index));
    }
    const offset = fs.readFileSync(requestsFile, "utf8").trim().split("\n").length;
    try {
      assert.equal(attribution.call("status", victim.id, "--json").status, 0);
      const saved = storedFixtureJob(attribution, victim.id);
      assert.equal(saved.turnId, null, `${status}/${damage}`);
      assert.equal(saved.recovered === true, damage === "readable", `${status}/${damage}`);
      const cancelled = attribution.call("cancel", victim.id, "--json"), report = JSON.parse(cancelled.stdout);
      assert.equal(cancelled.status, damage === "readable" ? 0 : 2, cancelled.stderr);
      assert.equal(report.confirmation, damage === "readable" ? "confirmed" : "unconfirmed");
      assert.equal(report.turnInterruptAttempted, false);
      const requests = fs.readFileSync(requestsFile, "utf8").trim().split("\n").slice(offset).map(JSON.parse);
      assert.equal(requests.some(request => ["turn/start", "turn/interrupt", "thread/backgroundTerminals/clean"].includes(request.method)), false);
    } finally {
      fs.writeFileSync(files.index, originalIndex); fs.writeFileSync(files.file, originalJob);
    }
  }
});

test("recovery preserves an accepted stop when the server completed", () => {
  const f = fixture("lost-turn:completed");
  const now = Math.floor(Date.now() / 1000);
  fs.writeFileSync(path.join(f.dir, "fake-codex-state.json"), JSON.stringify({ appServerStarts: 0, threads: [
    { id: "thread", cwd: f.repo, createdAt: now, updatedAt: now, turns: [{ id: "turn", status: "completed", items: [], startedAt: now, completedAt: now }] }
  ] }));
  const id = "accepted-stop-completed";
  const record = { id, workspaceRoot: f.repo, sessionId: f.env.CODEX_COMPANION_SESSION_ID, ownerId: "owner",
    jobClass: "task", kind: "task", request: { cwd: f.repo }, createdAt: new Date().toISOString(), status: "failed",
    threadId: "thread", turnId: "turn", cancelRequested: { reason: "cancelled_by_user" }, logFile: path.join(f.dir, "worker.log") };
  const prevHome = process.env.CODEX_COMPANION_HOME;
  process.env.CODEX_COMPANION_HOME = f.env.CODEX_COMPANION_HOME;
  try { upsertJob(f.repo, record); writeJobFile(f.repo, id, record); }
  finally { process.env.CODEX_COMPANION_HOME = prevHome; }
  const res = f.call("result", id, "--details");
  assert.equal(res.status, 1, res.stderr + res.stdout);
  assert.equal(JSON.parse(res.stdout).status, "cancelled");
  assert.equal(storedFixtureJob(f, id).turnResolution, "completed");
  const cancelRes = f.call("cancel", id, "--json");
  assert.equal(cancelRes.status, 0, cancelRes.stderr + cancelRes.stdout);
  const reply = JSON.parse(cancelRes.stdout);
  assert.deepEqual([reply.status, reply.turnInterruptAttempted, reply.turnInterrupted], ["cancelled", false, false]);
  const requests = fs.readFileSync(path.join(f.dir, "fake-codex-state.json.requests.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
  assert.equal(requests.some(r => r.method === "turn/interrupt"), false);
});
