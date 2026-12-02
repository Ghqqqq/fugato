import fs from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { workerReportHarness } from "./fake-codex-fixture.mjs";
import { splitRawArgumentString } from "../plugins/codex/scripts/lib/args.mjs";
import { adoptJob } from "../plugins/codex/scripts/lib/job-runtime.mjs";
import { resolveWorkerTarget } from "../plugins/codex/scripts/lib/worker-resolve.mjs";

const {
  lifecycle, fixture, storedFixtureJob, directJson
} = await workerReportHarness();

test("observing an older job does not change the latest resumable dispatch", () => {
  const f = fixture("review-ok");
  const first = directJson(f.call("task", "--name", "First", "--direct", "--quiet", "First task."));
  const second = directJson(f.call("task", "--name", "Second", "--direct", "--quiet", "Second task."));
  const secondThread = storedFixtureJob(f, second.jobId).threadId;
  const observed = f.call("wait", first.jobId, "--direct", "--quiet");
  assert.equal(observed.status, 0, observed.stderr);
  const candidate = directJson(f.call("task-resume-candidate", "--json"));
  assert.equal(candidate.candidate.id, second.jobId);
  const resumed = f.call("task", "--resume-last", "--direct", "--quiet", "Continue the latest task.");
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.equal(storedFixtureJob(f, directJson(resumed).jobId).threadId, secondThread);
});

test("a session keeps its worker identity after another session continues the same thread", () => {
  const f = fixture("review-ok");
  f.env.CODEX_COMPANION_SESSION_ID = "session-A";
  const original = directJson(f.call("task", "--name", "Ada", "--direct", "--quiet", "Session A task."));
  const threadId = storedFixtureJob(f, original.jobId).threadId;
  f.env.CODEX_COMPANION_SESSION_ID = "session-B";
  assert.equal(f.call("task", "--name", "Ada", "--direct", "--quiet", "Session B task.").status, 0);
  const foreign = directJson(f.call("task", "--thread", threadId, "--direct", "--quiet", "Session B continuation."));
  assert.notEqual(foreign.worker, "Ada");
  f.env.CODEX_COMPANION_SESSION_ID = "session-A";
  const continued = f.call("task", "--to", "Ada", "--direct", "--quiet", "Session A continuation.");
  assert.equal(continued.status, 0, continued.stderr);
  const own = directJson(continued);
  assert.equal(own.worker, "Ada");
  assert.equal(storedFixtureJob(f, own.jobId).threadId, threadId);
  assert.equal(directJson(f.call("result", "Ada", "--details")).jobId, own.jobId);
});

test("explicit result and status thread selectors cannot be shadowed by worker names", () => {
  const f = fixture("review-ok");
  const first = directJson(f.call("task", "--name", "First", "--direct", "--quiet", "First task."));
  const threadId = storedFixtureJob(f, first.jobId).threadId;
  const second = directJson(f.call("task", "--name", threadId, "--direct", "--quiet", "Second task."));
  assert.equal(directJson(f.call("result", "--thread", threadId, "--details")).jobId, first.jobId);
  assert.equal(directJson(f.call("status", "--thread", threadId, "--json")).job.id, first.jobId);
  assert.equal(directJson(f.call("result", threadId, "--details")).jobId, second.jobId);
  assert.equal(f.call("result", "--thread", "First", "--details").status, 1);
  assert.equal(f.call("status", "--thread", first.jobId, "--json").status, 1);
});

// Shared fixture; these contracts were moved from worker-lifecycle to balance file runtime.
{
const {
  fs, path, makeTempDir, initGitRepo, run, writeJobFile, upsertJob, readJobFile, resolveJobFile, splitRawArgumentString, script, fixture, json, direct
} = lifecycle;

test("report commands resolve ambiguous, cross-workspace and adopted workers through the fugato CLI", () => {
  // cli-3: a failure before thread creation has no task continuation.
  const startup = fixture("lost-turn:startup");
  const failed = startup.call("task", "--direct", "--quiet", "fixture");
  assert.equal(failed.status, 1);
  const startupReport = directJson(failed);
  assert.equal(startupReport.next, null);
  const startupDetails = directJson(startup.call("result", startupReport.jobId, "--details"));
  assert.equal(startupDetails.threadId, null);
  assert.equal(startupDetails.continuationCommand, null);

  const cwd = makeTempDir();
  const records = ["first", "second"].map((id, i) => ({ id, workspaceRoot: cwd, jobClass: "task", agentName: "SharedWorker", threadId: `thread-${id}`,
    sessionId: "command-session", status: "needs_input", createdAt: `2026-10-23T00:00:0${i}Z`,
    report: { status: "needs_input", jobId: id, question: "Which branch?" } }));
  const save = (dir, record) => { writeJobFile(dir, record.id, record); upsertJob(dir, record); };
  const read = id => json(run(process.execPath, [script, "result", id], { cwd, env: { CODEX_COMPANION_SESSION_ID: "command-session" } }), 2);
  records.forEach(record => save(cwd, record));
  const ambiguousLocal = run(process.execPath, [script, "status", "SharedWorker", "--json"], { cwd, env: { CODEX_COMPANION_SESSION_ID: "command-session" } });
  assert.equal(ambiguousLocal.status, 1);
  assert.match(ambiguousLocal.stderr, /ambiguous name across threads/);
  for (const { id } of records) assert.ok(ambiguousLocal.stderr.includes(`jobId=${id} |`));
  for (const { id } of records) {
    const report = read(id);
    assert.equal(report.worker, "SharedWorker");
    assert.equal(report.next, report.blockers[0].recoveryCommand);
    assert.equal(report.details, `fugato result '${id}' --details`);
    const recovered = json(run(process.execPath, [script, ...splitRawArgumentString(report.details).slice(1)], { cwd }), 2);
    assert.equal(recovered.jobId, id);
  }
  save(cwd, { ...records[1], threadId: records[0].threadId });
  assert.equal(read("first").details, "fugato result 'first' --details");
  assert.equal(read("first").next, read("first").blockers[0].recoveryCommand);
  assert.equal(read("second").details, "fugato result 'second' --details");
  assert.equal(read("second").next, read("second").blockers[0].recoveryCommand);

  const f = fixture("review-ok"), other = path.join(f.dir, "other-workspace");
  fs.mkdirSync(other); initGitRepo(other);
  f.env.PATH = `${path.dirname(fileURLToPath(new URL("../plugins/codex/bin/duet", import.meta.url)))}${path.delimiter}${f.env.PATH}`;
  const execute = (command, dir = f.repo) => run("sh", ["-c", command], { cwd: dir, env: f.env, input: "Complete the fixture follow-up." });
  for (const verb of ["wait", "answer", "cancel"]) {
    const missing = execute(`fugato ${verb} MissingWorker`);
    assert.equal(missing.status, 1);
    assert.doesNotMatch(missing.stderr, /--thread\b/);
    const recovery = missing.stderr.match(/fugato status --all\b/)?.[0];
    assert.ok(recovery);
    assert.equal(execute(recovery).status, 0);
  }
  assert.match(execute("fugato task --to MissingWorker").stderr, /--thread\b/);
  const workers = [f.repo, other].map(workspace => {
    const launched = direct(execute("fugato task --fresh", workspace));
    const wsFixture = { ...f, repo: workspace };
    const original = storedFixtureJob(wsFixture, launched.jobId);
    storedFixtureJob(wsFixture, launched.jobId, { agentName: "AcrossWorker", status: "needs_input", report: { ...original.report, status: "needs_input" } });
    return { fixture: wsFixture, original };
  });
  for (const { original } of workers) {
    const projected = json(execute(`fugato result ${original.id}`), 2);
    assert.equal(projected.worker, "AcrossWorker");
    const cwdFlag = original.workspaceRoot === f.repo ? "" : ` --cwd '${original.workspaceRoot}'`;
    assert.equal(projected.details, `fugato result '${original.id}'${cwdFlag} --details`);
    assert.equal(projected.next, `fugato task --to AcrossWorker${cwdFlag}`);
    assert.equal(json(execute(projected.details), 2).jobId, original.id);
    const continued = direct(execute(projected.next));
    assert.equal(continued.status, "completed");
    const details = json(execute(continued.details));
    assert.equal(details.threadId, original.threadId);
    assert.equal(json(execute(projected.details), 2).jobId, original.id, "saved details still selects the earlier job after a follow-up");
    assert.equal(continued.next, null);
  }
  const adopted = workers[0];
  storedFixtureJob(adopted.fixture, adopted.original.id, { agentName: "AdoptedWorker", status: "running", leaseExpiresAt: Date.now() + 180000 });
  const moved = json(run(process.execPath, [script, "adopt", adopted.original.id, "--json"], {
    cwd: f.repo, env: { ...f.env, CODEX_COMPANION_SESSION_ID: "replacement-session" }
  }));
  assert.equal(moved.adopted, true);
  storedFixtureJob(adopted.fixture, adopted.original.id, { status: "needs_input", report: { ...adopted.original.report, status: "needs_input" } });
  const dispatchProjection = json(execute(`fugato result ${adopted.original.id}`), 2);
  f.env.CODEX_COMPANION_SESSION_ID = "replacement-session";
  const projected = json(execute(`fugato result ${adopted.original.id}`), 2);
  assert.deepEqual(dispatchProjection, { ...projected, next: `fugato task --to ${adopted.original.id}`,
    details: `fugato result '${adopted.original.id}' --details` }, "foreign-session commands use exact job handles");
  assert.equal(projected.details, `fugato result '${adopted.original.id}' --details`);
  assert.equal(projected.next, "fugato task --to AdoptedWorker");
  assert.equal(json(execute(projected.details), 2).jobId, adopted.original.id);
  const continued = direct(execute(projected.next));
  assert.equal(continued.status, "completed");
  assert.equal(json(execute(continued.details)).threadId, adopted.original.threadId);
  assert.equal(continued.next, null);

  const sequence = fixture("parent-question-sequence");
  const observer = path.join(sequence.dir, "observer's workspace");
  fs.mkdirSync(observer);
  sequence.env.PATH = `${path.dirname(fileURLToPath(new URL("../plugins/codex/bin/duet", import.meta.url)))}${path.delimiter}${sequence.env.PATH}`;
  const runSequence = (command, dir = sequence.repo) => run("sh", ["-c", command], { cwd: dir, env: sequence.env, input: "Small" });
  const rejectedAnswer = response => {
    assert.equal(response.status, 1);
    const report = JSON.parse(response.stdout);
    assert.equal(report.status, "error");
    assert.equal(report.jobId, firstQuestion.jobId);
    assert.equal(report.worker, firstQuestion.worker);
    for (const field of ["checks", "usage", "changedFiles"]) assert.equal(report[field], undefined);
    assert.ok(report.next && report.details);
    for (const [field, args] of [["next", ["fugato", "result", report.jobId]], ["details", ["fugato", "result", report.jobId, "--details"]]]) {
      const tokens = splitRawArgumentString(report[field]);
      const cwdIndex = tokens.indexOf("--cwd");
      if (cwdIndex >= 0) assert.equal(tokens.splice(cwdIndex, 2)[1], sequence.repo);
      assert.deepEqual(tokens, args);
      assert.equal(json(runSequence(report[field], observer)).jobId, report.jobId);
    }
  };
  const firstQuestion = direct(runSequence("fugato task --fresh"));
  const secondQuestion = direct(runSequence(firstQuestion.next));
  assert.equal(secondQuestion.status, "needs_answer");
  assert.notEqual(secondQuestion.question.id, firstQuestion.question.id);
  const replies = sequence.state().serverRequestReplies.length;
  for (const target of [firstQuestion.worker, firstQuestion.jobId]) {
    const stale = runSequence(`fugato answer ${target} --question '${firstQuestion.question.id}'`);
    rejectedAnswer(stale);
    assert.equal(sequence.state().serverRequestReplies.length, replies);
    assert.equal(storedFixtureJob(sequence, firstQuestion.jobId).pendingQuestion.id, secondQuestion.question.id);
  }
  assert.equal(direct(runSequence(secondQuestion.next)).status, "completed");
  for (const question of ["", ` --question '${secondQuestion.question.id}'`]) {
    rejectedAnswer(runSequence(`fugato answer ${firstQuestion.jobId}${question}`, observer));
  }
  assert.equal(sequence.state().serverRequestReplies.length, replies + 1);

  // Legacy same-session duplicate names and colliding foreign agentName adoption.
  const localDir = makeTempDir(), remoteDir = makeTempDir(), iso = new Date().toISOString();
  const previousSession = process.env.CODEX_COMPANION_SESSION_ID;
  process.env.CODEX_COMPANION_SESSION_ID = "legacy-dup-session";
  try {
    const q = { id: "q-remote", text: "Choose?", options: ["Small"], expiresAt: Date.now() + 60000 };
    const localJob = { id: "dup-local", workspaceRoot: localDir, jobClass: "task", sessionId: "legacy-dup-session",
      agentName: "Heisenberg", threadId: "thr-local", status: "completed", createdAt: iso };
    const remoteJob = { id: "dup-remote", workspaceRoot: remoteDir, jobClass: "task", sessionId: "legacy-dup-session",
      agentName: "Heisenberg", threadId: "thr-remote", status: "running", pendingQuestion: q, createdAt: iso };
    save(localDir, localJob); save(remoteDir, remoteJob);
    assert.equal(resolveWorkerTarget(localDir, "Heisenberg", {}).job.id, "dup-local", "a legacy name tie selects the caller's workspace");
    assert.equal(resolveWorkerTarget(localDir, "heisenberg", { nameState: "wait" }).job.id, "dup-remote");
    for (const [status, options] of [["queued", { nameState: "pending", pending: true }], ["running", { nameState: "wait" }], ["needs_answer", { nameState: "cancel" }]]) {
      save(localDir, { ...localJob, status, pendingQuestion: { ...q, id: "q-local" } });
      assert.equal(resolveWorkerTarget(localDir, "Heisenberg", options).job.id, "dup-local");
    }
    save(localDir, { ...localJob, status: "running", pendingQuestion: { ...q, id: "q-local", answer: "Already submitted" } });
    assert.equal(resolveWorkerTarget(localDir, "Heisenberg", { nameState: "wait" }).job.id, "dup-local");
    assert.equal(resolveWorkerTarget(localDir, "heisenberg", { nameState: "pending", pending: true }).job.id, "dup-remote");
    save(localDir, { ...localJob, status: "completed", pendingQuestion: null });
    assert.equal(resolveWorkerTarget(localDir, "dup-local", {}).job.id, "dup-local");

    // Adopting a foreign worker whose agentName collides renames it without changing its thread.
    const foreignJob = { id: "foreign-ada", workspaceRoot: localDir, jobClass: "task", sessionId: "foreign-session",
      agentName: "Heisenberg", ownerId: "foreign-owner", threadId: "thr-foreign", status: "running",
      leaseSec: 180, leaseExpiresAt: Date.now() + 180000, createdAt: iso };
    save(localDir, foreignJob);
    const adoptedCollision = adoptJob(localDir, foreignJob.id, "legacy-dup-session");
    assert.equal(adoptedCollision.adopted, true);
    assert.notEqual(adoptedCollision.agentName.toLowerCase(), "heisenberg");
    assert.equal(readJobFile(resolveJobFile(localDir, foreignJob.id)).threadId, "thr-foreign");
  } finally {
    if (previousSession === undefined) delete process.env.CODEX_COMPANION_SESSION_ID;
    else process.env.CODEX_COMPANION_SESSION_ID = previousSession;
  }
});
}
