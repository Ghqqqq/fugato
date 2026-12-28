import fs from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { makeTempDir, initGitRepo, run, requireLocalSockets, waitForCondition } from "./helpers.mjs";
import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { resolveStateDir, resolveStateRoot, readJobFile, resolveJobFile, updateJob, updateState, updateJobUnderJournalLock, journalFinishPending } from "../plugins/codex/scripts/lib/state.mjs";
import { recordFinishedJob } from "../plugins/codex/scripts/lib/job-runtime.mjs";
import { startRun, useRun, addEntry, linkJournalJob, finishJournalJob, validateRun, showRun, renderRun, closeRun, listRuns, summarizeUsage, renderUsageTotals, activeRunContext } from "../plugins/codex/scripts/lib/run-journal.mjs";
import { planRetention, applyRetention, runAutomaticRetention } from "../plugins/codex/scripts/lib/retention.mjs";

const cli = fileURLToPath(new URL("../plugins/codex/scripts/codex-companion.mjs", import.meta.url));
const hook = fileURLToPath(new URL("../plugins/codex/scripts/session-lifecycle-hook.mjs", import.meta.url));
const journalModule = new URL("../plugins/codex/scripts/lib/run-journal.mjs", import.meta.url).href;
const SESSION = "journal-session:1";
function fixture(options) {
  const root = makeTempDir(); installFakeCodex(root, undefined, options);
  const cwd = path.join(root, "workspace"); fs.mkdirSync(cwd);
  const env = { ...buildEnv(root), CODEX_COMPANION_HOME: path.join(root, "isolated"), CLAUDE_PLUGIN_DATA: path.join(root, "data"), CODEX_COMPANION_SESSION_ID: SESSION };
  const state = resolveStateDir(cwd, env), runs = path.join(state, "runs");
  const call = (args, input, extra = {}) => run(process.execPath, [cli, ...args, "--cwd", cwd], { cwd, env: { ...env, ...extra }, input: typeof input === "string" ? input : input === undefined ? undefined : JSON.stringify(input) });
  const journal = (args, input) => call(["journal", ...args, "--json"], input);
  const start = (goal = "Ship a durable journal", criteria = ["Recover after compaction"]) => startRun(cwd, SESSION, { goal, criteria }, env).runId;
  const file = runId => path.join(runs, runId, "journal.jsonl");
  const rows = runId => fs.readFileSync(file(runId), "utf8").trim().split("\n").map(line => JSON.parse(line));
  const stateRoot = resolveStateRoot(env), sessions = path.join(stateRoot, "run-sessions");
  return { root, cwd, env, state, stateRoot, sessions, runs, call, journal, start, file, rows, pointer: path.join(sessions, `${SESSION}.json`) };
}
// Direct calls print /tasks progress first; their payload is the last line starting with "{".
function json(result) {
  assert.equal(result.status, 0, result.stderr + result.stdout);
  try { return JSON.parse(result.stdout); } catch { return JSON.parse(result.stdout.trimEnd().split("\n").filter(line => line.startsWith("{")).at(-1)); }
}
function snapshot(dir) {
  if (!fs.existsSync(dir)) return null;
  return fs.readdirSync(dir).sort().map(name => {
    const file = path.join(dir, name), stat = fs.lstatSync(file);
    return [name, stat.mode & 0o777, stat.isDirectory() ? snapshot(file) : fs.readFileSync(file, "utf8")];
  });
}
function withEnv(env, fn) {
  const saved = {};
  for (const [key, value] of Object.entries(env)) {
    saved[key] = Object.prototype.hasOwnProperty.call(process.env, key) ? process.env[key] : undefined;
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try { return fn(); } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}
const verdict = (jobId, value = "ACCEPT") => ({ jobId, verdict: value, criteria: [{ criterion: "Recover after compaction", evidence: "Observed CLI recovery", result: "met" }], reason: "Checked the stored evidence" });
function linked(f, runId, jobId = "job-fixture") {
  const job = { id: jobId, workspaceRoot: f.cwd, sessionId: SESSION, jobClass: "task", agentName: "Ada", title: "Test task", model: "fixture-model", effort: "high", sandbox: "read-only", status: "completed", threadId: "thread-fixture" };
  const linkedRun = linkJournalJob(job, "Exact brief\n", f.env);
  assert.deepEqual(linkedRun, { runId, runStateDir: f.state });
  return { ...job, ...linkedRun };
}
function age(f, runId) {
  const old = new Date(Date.now() - 45 * 86400000).toISOString();
  fs.writeFileSync(f.file(runId), f.rows(runId).map(row => JSON.stringify({ ...row, recordedAt: old })).join("\n") + "\n");
}
function storeJob(f, job) {
  const stateDir = resolveStateDir(job.workspaceRoot, f.env), file = path.join(stateDir, "jobs", `${job.id}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(job));
  fs.writeFileSync(path.join(stateDir, "state.json"), JSON.stringify({ version: 1, config: {}, jobs: [job] }));
  return file;
}

test("roundtable activity preserves dispatch purpose and terminal states without requiring delivery verdicts", () => {
  const f = fixture(), runId = f.start();
  const members = [
    { roomId: "rt-first", persona: "critic", status: "completed" },
    { roomId: "rt-first", persona: "critic", status: "failed" },
    { roomId: "rt-second", persona: "improver", status: "cancelled" }
  ];
  const activity = members.map(({ roomId, persona, status }, index) => {
    const job = { id: `job-activity-${index}`, workspaceRoot: f.cwd, sessionId: SESSION, jobClass: "task",
      agentName: persona, status, request: { roundtable: { roomId, persona } } };
    return { ...job, ...linkJournalJob(job, "Roundtable exploration\n", f.env) };
  });
  assert.deepEqual(f.rows(runId).filter(row => row.type === "job_started").map(({ purpose, roomId, persona }) => ({ purpose, roomId, persona })),
    members.map(({ roomId, persona }) => ({ purpose: "roundtable", roomId, persona })));

  storeJob(f, { ...activity[0], status: "running" });
  assert.deepEqual(validateRun(f.cwd, SESSION, runId, f.env).issues.map(issue => issue.kind), ["unfinished_job", "unchecked_criterion"]);
  storeJob(f, activity[0]);
  assert.deepEqual(validateRun(f.cwd, SESSION, runId, f.env).issues.map(issue => issue.kind), ["unrecorded_finish", "unchecked_criterion"],
    "activity still requires a recorded finish, but never an automatic verdict");
  for (const job of activity) {
    delete job.request.roundtable;
    assert.equal(finishJournalJob(job, { status: job.status, summary: "Recorded exploration outcome" }, f.env), true);
  }
  assert.deepEqual(f.rows(runId).filter(row => row.type === "job_finished").map(row => row.status), members.map(member => member.status));
  const delivery = linked(f, runId, "job-delivery");
  assert.equal(finishJournalJob(delivery, { status: "completed" }, f.env), true);
  fs.rmSync(path.join(f.state, "jobs"), { recursive: true });
  const view = showRun(f.cwd, SESSION, runId, f.env);
  assert.deepEqual(view.jobs.slice(0, activity.length).map(({ purpose, roomId, persona, status }) => ({ purpose, roomId, persona, status })),
    members.map(member => ({ purpose: "roundtable", ...member })), "purpose is fixed at dispatch and survives job pruning");
  assert.equal(view.jobs.at(-1).purpose, undefined);
  assert.deepEqual(view.activityCounts, [{ roomId: "rt-first", persona: "critic", count: 2 }, { roomId: "rt-second", persona: "improver", count: 1 }]);
  assert.deepEqual(view.openItems, [{ jobId: delivery.id, reason: "no_verdict" }]);
  assert.deepEqual(validateRun(f.cwd, SESSION, runId, f.env).issues.map(issue => [issue.kind, issue.jobId]),
    [["no_verdict", delivery.id], ["unchecked_criterion", undefined]]);
  assert.throws(() => closeRun(f.cwd, SESSION, { judgment: "passed", summary: "Activity alone cannot satisfy criteria" }, runId, f.env),
    error => error.code === "RUN_HAS_OPEN_ISSUES");
  addEntry(f.cwd, SESSION, "verdict", { ...verdict(delivery.id), criteria: [], reason: `Delivery cites ${activity[0].id}` }, runId, f.env);
  assert.deepEqual(validateRun(f.cwd, SESSION, runId, f.env).issues.map(issue => issue.kind), ["unchecked_criterion"]);
  addEntry(f.cwd, SESSION, "verdict", { ...verdict(activity[0].id, "REWORK"), criteria: [] }, runId, f.env);
  assert.deepEqual(validateRun(f.cwd, SESSION, runId, f.env).issues.map(issue => issue.kind), ["open_rework", "unchecked_criterion"]);
  addEntry(f.cwd, SESSION, "verdict", { ...verdict(activity[0].id), reason: "Explicit delivery acceptance" }, runId, f.env);
  assert.deepEqual(validateRun(f.cwd, SESSION, runId, f.env), { runId, ok: true, issues: [] });
  assert.deepEqual(closeRun(f.cwd, SESSION, { judgment: "passed", summary: "Delivery evidence accepted" }, runId, f.env).openIssues, []);
});

test("status and journal show total known job usage and count jobs without usage after pruning", () => {
  const f = fixture(), runId = f.start("Account for worker usage", []);
  const usages = [
    { inputTokens: 100, cachedInputTokens: 20, outputTokens: 10, totalTokens: 110 },
    { inputTokens: 200, cachedInputTokens: 30, outputTokens: 20, totalTokens: 220 },
    null
  ];
  const jobs = usages.map((usage, index) => {
    const job = { ...linked(f, runId, `job-usage-${index}`), updatedAt: `2026-10-01T00:00:0${index}Z`,
      result: { ...(usage ? { usage } : {}) } };
    fs.mkdirSync(path.join(f.state, "jobs"), { recursive: true });
    fs.writeFileSync(path.join(f.state, "jobs", `${job.id}.json`), JSON.stringify(job));
    assert.equal(finishJournalJob(job, { status: "completed", ...(usage ? { usage } : {}) }, f.env), true);
    return job;
  });
  const foreign = { ...jobs[0], id: "job-other-session", sessionId: "other-session" };
  fs.writeFileSync(path.join(f.state, "jobs", `${foreign.id}.json`), JSON.stringify(foreign));
  fs.writeFileSync(path.join(f.state, "state.json"), JSON.stringify({ version: 1, config: {},
    jobs: [...jobs, foreign].map(({ result, ...job }) => job) }));
  const fullCounts = n => ({ inputTokens: n, cachedInputTokens: n, outputTokens: n, totalTokens: n });
  const expected = { inputTokens: 300, cachedInputTokens: 50, outputTokens: 30, totalTokens: 330,
    jobsWithUsage: 2, jobsWithoutUsage: 1, jobsByKey: fullCounts(2), partialKeys: [],
    byBackendModel: [{ backend: "codex", model: "fixture-model", inputTokens: 300, cachedInputTokens: 50, outputTokens: 30, totalTokens: 330, jobs: 2 }] };
  assert.deepEqual(json(f.call(["status", "--json"])).usageTotals, expected);
  assert.deepEqual(json(f.call(["status", "--all", "--json"])).usageTotals,
    { inputTokens: 400, cachedInputTokens: 70, outputTokens: 40, totalTokens: 440, jobsWithUsage: 3, jobsWithoutUsage: 1, jobsByKey: fullCounts(3), partialKeys: [],
      byBackendModel: [{ backend: "codex", model: "fixture-model", inputTokens: 400, cachedInputTokens: 70, outputTokens: 40, totalTokens: 440, jobs: 3 }] });
  // Journal totals must survive the job retention policy using saved reports.
  fs.rmSync(path.join(f.state, "jobs"), { recursive: true });
  fs.rmSync(path.join(f.state, "state.json"));
  const view = showRun(f.cwd, SESSION, runId, f.env);
  assert.deepEqual(view.usageTotals, expected);
  assert.deepEqual(view.issues.map(issue => issue.kind), jobs.map(() => "no_verdict"));
});

test("journal validation is read-only and passed close preserves state until verdict and criterion evidence exist", t => {
  const f = fixture(), runId = f.start(), job = linked(f, runId);
  assert.equal(finishJournalJob(job, { status: "completed", summary: "Synthetic retained report" }, f.env), true);
  const before = snapshot(f.stateRoot);
  const checked = f.journal(["validate"]);
  assert.equal(checked.status, 2, checked.stderr);
  const expected = JSON.parse(checked.stdout);
  assert.equal(expected.ok, false);
  assert.deepEqual(expected.issues.map(issue => issue.kind), ["no_verdict", "unchecked_criterion"]);
  assert.equal(expected.issues[0].jobId, job.id);
  assert.equal(expected.issues[1].criterion, "Recover after compaction");
  const refused = f.journal(["close"], { judgment: "passed", summary: "Premature" });
  assert.equal(refused.status, 2, refused.stderr);
  assert.deepEqual(JSON.parse(refused.stdout), expected);
  assert.deepEqual(snapshot(f.stateRoot), before, "validation and refused close preserve the journal and active pointer");
  addEntry(f.cwd, SESSION, "verdict", verdict(job.id), runId, f.env);
  assert.deepEqual(json(f.journal(["validate"])), { runId, ok: true, issues: [] });

  const rework = linked(f, runId, "job-rework"), replacement = linked(f, runId, "job-replacement");
  for (const next of [rework, replacement]) assert.equal(finishJournalJob(next, { status: "completed" }, f.env), true);
  addEntry(f.cwd, SESSION, "verdict", verdict(job.id, "REASSIGN"), undefined, f.env);
  addEntry(f.cwd, SESSION, "verdict", verdict(rework.id, "REWORK"), undefined, f.env);
  addEntry(f.cwd, SESSION, "verdict", verdict(replacement.id), undefined, f.env);
  const openRework = () => validateRun(f.cwd, SESSION, undefined, f.env).issues.map(issue => (assert.equal(issue.kind, "open_rework"), issue.jobId));
  assert.deepEqual(openRework(), [job.id, rework.id], "acceptance without lineage or resolves cannot clear unrelated rework");
  const unchanged = snapshot(f.stateRoot);
  for (const resolves of [null, ["../escape"], [job.id, "unknown-job"]]) {
    assert.throws(() => addEntry(f.cwd, SESSION, "verdict", { ...verdict(replacement.id), resolves }, undefined, f.env));
    assert.deepEqual(snapshot(f.stateRoot), unchanged);
  }
  const resolves = [job.id, rework.id];
  addEntry(f.cwd, SESSION, "verdict", { ...verdict(replacement.id, "REWORK"), resolves }, undefined, f.env);
  assert.deepEqual(openRework(), [...resolves, replacement.id], "only acceptance resolves rejections");
  addEntry(f.cwd, SESSION, "verdict", { ...verdict(replacement.id), resolves }, undefined, f.env);
  assert.equal(validateRun(f.cwd, SESSION, undefined, f.env).ok, true);
  addEntry(f.cwd, SESSION, "verdict", verdict(job.id, "REASSIGN"), undefined, f.env);
  assert.deepEqual(openRework(), [job.id]);
  addEntry(f.cwd, SESSION, "verdict", { ...verdict(replacement.id, "ACCEPT_WITH_GLUE"), resolves }, undefined, f.env);
  const view = showRun(f.cwd, SESSION, undefined, f.env);
  assert.deepEqual(view.jobs.map(item => item.latestVerdict.verdict), ["REASSIGN", "REWORK", "ACCEPT_WITH_GLUE"]);
  assert.deepEqual(view.jobs.at(-1).latestVerdict.resolves, resolves);
  assert.deepEqual(closeRun(f.cwd, SESSION, { judgment: "passed", summary: "Now checked" }, undefined, f.env).openIssues, []);
  assert.equal(fs.existsSync(f.pointer), false);

  // Failed writes roll back; torn tails stay read-only until the next locked mutation discards them.
  for (const mode of ["partial", "torn"]) {
    const recovered = f.start("Append integrity", []), recoveryJob = linked(f, recovered, `job-${mode}`);
    const file = f.file(recovered), clean = fs.readFileSync(file, "utf8");
    const decision = { summary: "Observed recovery", basis: "Synthetic failure injection" };
    if (mode === "partial") {
      const write = fs.writeFileSync;
      const failure = t.mock.method(fs, "writeFileSync", function(target, data, ...args) {
        if (typeof target === "number" && String(data).includes('"type":"decision"')) {
          write.call(this, target, String(data).slice(0, 23), ...args);
          throw Object.assign(new Error("Synthetic full disk"), { code: "ENOSPC" });
        }
        return write.call(this, target, data, ...args);
      });
      assert.throws(() => addEntry(f.cwd, SESSION, "decision", decision, recovered, f.env), { code: "ENOSPC" });
      failure.mock.restore();
      assert.equal(fs.readFileSync(file, "utf8"), clean);
    } else {
      fs.appendFileSync(file, '{"summary":"恢复');
    }
    const damaged = fs.readFileSync(file, "utf8"), diagnostic = t.mock.method(console, "warn", () => {});
    assert.deepEqual(showRun(f.cwd, SESSION, recovered, f.env).decisions, []);
    assert.equal(diagnostic.mock.callCount() > 0, mode === "torn");
    assert.equal(fs.readFileSync(file, "utf8"), damaged);
    addEntry(f.cwd, SESSION, "decision", decision, recovered, f.env);
    assert.equal(finishJournalJob(recoveryJob, { status: "completed" }, f.env), true);
    addEntry(f.cwd, SESSION, "verdict", { ...verdict(recoveryJob.id), criteria: [] }, recovered, f.env);
    closeRun(f.cwd, SESSION, { judgment: "passed", summary: "Recovered" }, recovered, f.env);
    diagnostic.mock.restore();
    assert.deepEqual(f.rows(recovered).map(row => row.type), ["run_started", "job_started", "decision", "job_finished", "verdict", "run_closed"]);
  }
  const corrupt = f.start("Interior corruption", []), clean = fs.readFileSync(f.file(corrupt), "utf8");
  fs.writeFileSync(f.file(corrupt), clean + "{bad}\n" + clean);
  const damaged = fs.readFileSync(f.file(corrupt), "utf8");
  assert.throws(() => showRun(f.cwd, SESSION, corrupt, f.env), SyntaxError);
  assert.throws(() => addEntry(f.cwd, SESSION, "decision", { summary: "Must fail", basis: "Interior corruption" }, corrupt, f.env), SyntaxError);
  assert.throws(() => closeRun(f.cwd, SESSION, { judgment: "abandoned", summary: "Must fail" }, corrupt, f.env), SyntaxError);
  assert.equal(fs.readFileSync(f.file(corrupt), "utf8"), damaged);
  fs.writeFileSync(f.file(corrupt), clean);
  closeRun(f.cwd, SESSION, { judgment: "passed", summary: "Fixture restored" }, undefined, f.env);

  const canonical = "K7: Recover  durable\njournal evidence across sessions. " + "Check the retained evidence. ".repeat(9);
  const criteria = [canonical, "K70: A separate criterion", "K9: First", "K9: Second", "S1: Session criterion", "ABCD2: Four letters", "ABCDE3: Too long", "s1: Lowercase", "S3 No colon"];
  const matching = f.start("Canonical criterion matching", criteria);
  const displayed = renderRun(showRun(f.cwd, SESSION, matching, f.env)).match(/K7:.*?…/)[0];
  addEntry(f.cwd, SESSION, "criteria", { criteria: [canonical] }, undefined, f.env);
  for (const criterion of [displayed, "K7", "K7:", "1", "#1", "1.", "K7: Recover durable...", canonical]) {
    addEntry(f.cwd, SESSION, "verdict", { ...verdict("alias-job"), criteria: [{ criterion, evidence: "Observed canonical evidence", result: "not_met" }] }, undefined, f.env);
    assert.equal(f.rows(matching).at(-1).criteria[0].criterion, canonical);
  }
  const checkedAlias = validateRun(f.cwd, SESSION, matching, f.env);
  assert.deepEqual(checkedAlias.issues.filter(issue => issue.kind === "unmet_criterion").map(issue => issue.criterion), [canonical]);
  for (const [selector, resolved] of [["#2", "K70: A separate criterion"], ["S1:", "S1: Session criterion"], ["ABCD2", "ABCD2: Four letters"]]) {
    addEntry(f.cwd, SESSION, "verdict", { ...verdict("alias-job"), criteria: [{ criterion: selector, evidence: "Matched", result: "met" }] }, undefined, f.env);
    assert.equal(f.rows(matching).at(-1).criteria[0].criterion, resolved);
  }
  const matched = snapshot(f.stateRoot);
  for (const [criterion, code] of [["K404", "UNKNOWN_CRITERION"], ["0", "UNKNOWN_CRITERION"], ["K9", "AMBIGUOUS_CRITERION"], ["S3", "UNKNOWN_CRITERION"]]) {
    assert.throws(() => addEntry(f.cwd, SESSION, "verdict", { ...verdict("alias-job"), criteria: [
      { criterion: "K7", evidence: "Valid item must not partially append", result: "met" },
      { criterion, evidence: "Invalid reference", result: "met" }
    ] }, undefined, f.env), error => error.code === code && JSON.stringify(error.knownCriteriaIds) === JSON.stringify(["K7", "K70", "K9", "S1", "ABCD2"]));
    assert.deepEqual(snapshot(f.stateRoot), matched);
  }
  // Ordinals index active (non-withdrawn) criteria in renderRun order.
  addEntry(f.cwd, SESSION, "withdraw", { criteria: [canonical], reason: "Temporarily withdrawn" }, undefined, f.env);
  addEntry(f.cwd, SESSION, "verdict", { ...verdict("alias-job"), criteria: [{ criterion: "#1", evidence: "Shifted", result: "met" }] }, undefined, f.env);
  assert.equal(f.rows(matching).at(-1).criteria[0].criterion, "K70: A separate criterion");
  assert.throws(() => addEntry(f.cwd, SESSION, "verdict", { ...verdict("alias-job"), criteria: [{ criterion: String(criteria.length), evidence: "Out of range", result: "met" }] }, undefined, f.env),
    error => error.code === "UNKNOWN_CRITERION" && /out of range/i.test(error.message));
  addEntry(f.cwd, SESSION, "criteria", { criteria: [canonical] }, undefined, f.env);
  addEntry(f.cwd, SESSION, "verdict", { ...verdict("alias-job"), criteria: [{ criterion: "1", evidence: "Restored", result: "met" }] }, undefined, f.env);
  assert.equal(f.rows(matching).at(-1).criteria[0].criterion, canonical);
  addEntry(f.cwd, SESSION, "verdict", { ...verdict("alias-job"), criteria: criteria.map(criterion => ({ criterion, evidence: "Verified", result: "met" })) }, undefined, f.env);
  assert.deepEqual(validateRun(f.cwd, SESSION, undefined, f.env), { runId: matching, ok: true, issues: [] });
  closeRun(f.cwd, SESSION, { judgment: "passed", summary: "Aliases retain canonical criteria" }, undefined, f.env);

  // Repeated criteria and withdrawals keep renderRun and #N verdict ordinals aligned.
  const ordinalRun = f.start("Repeated ordinals", ["A", "B", "C"]);
  addEntry(f.cwd, SESSION, "criteria", { criteria: ["B"] }, ordinalRun, f.env);
  addEntry(f.cwd, SESSION, "withdraw", { criteria: ["A"], reason: "Replaced" }, ordinalRun, f.env);
  assert.match(renderRun(showRun(f.cwd, SESSION, ordinalRun, f.env)), /  - A — withdrawn.*\n  1\. B — unchecked\n  2\. C — unchecked\nJobs:/);
  addEntry(f.cwd, SESSION, "verdict", { jobId: "manual", verdict: "ACCEPT", criteria: [{ criterion: "#1", evidence: "Checked", result: "met" }], reason: "Verified" }, ordinalRun, f.env);
  assert.equal(showRun(f.cwd, SESSION, ordinalRun, f.env).criterionResults.find(row => row.result === "met").criterion, "B");
  closeRun(f.cwd, SESSION, { judgment: "abandoned", summary: "Ordinal check done" }, ordinalRun, f.env);

  const changed = f.start("Changed requirements", ["Obsolete", "Negative"]);
  fs.appendFileSync(f.file(changed), JSON.stringify({ ...verdict("historical-job"), type: "verdict", recordedAt: new Date().toISOString(), criteria: [
    { criterion: "Negative", evidence: "Old requirement failed", result: "not_met" },
    { criterion: "Verdict-only", evidence: "No longer needed", result: "cannot_verify" }
  ] }) + "\n");
  const original = snapshot(f.stateRoot);
  for (const input of [{ criteria: ["Obsolete", "Unknown"], reason: "Changed" }, { criteria: ["obsolete"], reason: "Case" }, { criteria: ["Obsolete"], reason: " " }]) {
    assert.throws(() => addEntry(f.cwd, SESSION, "withdraw", input, undefined, f.env));
    assert.deepEqual(snapshot(f.stateRoot), original);
  }
  const withdrawal = { criteria: ["Obsolete", "Negative", "Verdict-only"], reason: "Requirements changed" };
  assert.equal(addEntry(f.cwd, SESSION, "withdraw", withdrawal, undefined, f.env).type, "criteria_withdrawn");
  assert.deepEqual(validateRun(f.cwd, SESSION, undefined, f.env), { runId: changed, ok: true, issues: [] });
  assert.deepEqual(showRun(f.cwd, SESSION, undefined, f.env).withdrawnCriteria, withdrawal.criteria.map(criterion => ({ criterion, reason: withdrawal.reason })));
  addEntry(f.cwd, SESSION, "criteria", { criteria: ["Obsolete", "Negative"] }, undefined, f.env);
  assert.deepEqual(validateRun(f.cwd, SESSION, undefined, f.env).issues.map(issue => [issue.kind, issue.criterion]), [["unmet_criterion", "Negative"], ["unchecked_criterion", "Obsolete"]]);
  assert.throws(() => closeRun(f.cwd, SESSION, { judgment: "passed", summary: "Still required" }, undefined, f.env), error => error.code === "RUN_HAS_OPEN_ISSUES");
  addEntry(f.cwd, SESSION, "withdraw", withdrawal, undefined, f.env);
  assert.equal(f.rows(changed).filter(row => row.type === "criteria_withdrawn").length, 2, "reactivation preserves withdrawal history");
  assert.deepEqual(closeRun(f.cwd, SESSION, { judgment: "passed", summary: "Withdrawn" }, undefined, f.env).openIssues, []);
});

test("journal CLI round trip, latest verdict open items and atomic private storage", () => {
  const f = fixture(), runId = json(f.journal(["start"], { goal: "Ship a durable journal", criteria: ["Recover after compaction"] })).runId, before = snapshot(f.runs);
  const duplicate = f.journal(["start"], { goal: "Other", criteria: [] });
  assert.equal(duplicate.status, 1); assert.ok(duplicate.stderr.includes(runId)); assert.deepEqual(snapshot(f.runs), before);
  const job = linked(f, runId);
  let view = json(f.journal(["show"]));
  assert.deepEqual(view.openItems, [{ jobId: job.id, reason: "no_verdict" }]);
  json(f.journal(["add", "criteria"], { criteria: ["Private files"] }));
  json(f.journal(["add", "verdict"], verdict(job.id, "REWORK")));
  assert.equal(json(f.journal(["show"])).openItems[0].reason, "REWORK");
  json(f.journal(["add", "verdict"], verdict(job.id, "REASSIGN")));
  assert.equal(json(f.journal(["show"])).openItems[0].reason, "REASSIGN");
  json(f.journal(["add", "verdict"], verdict(job.id, "ACCEPT_WITH_GLUE")));
  json(f.journal(["add", "decision"], { summary: "Use isolated storage", basis: "Keep user checkout clean", risk: "Retention is finite" }));
  view = json(f.journal(["show", "--run", runId]));
  assert.deepEqual(view.criteria, ["Recover after compaction", "Private files"]); assert.deepEqual(view.openItems, []);
  assert.equal(view.decisions[0].risk, "Retention is finite");
  const text = f.call(["journal", "show"]); assert.equal(text.status, 0); assert.doesNotMatch(text.stdout, /Exact brief/);
  for (const file of [f.pointer, f.file(runId), path.join(f.runs, runId, "jobs", `${job.id}.brief.md`)]) assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  for (const dir of [f.runs, f.sessions, path.join(f.runs, runId), path.join(f.runs, runId, "jobs")]) assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  finishJournalJob(job, { status: "completed", summary: "Verified journal recovery" }, f.env);
  json(f.journal(["add", "verdict"], { ...verdict(job.id, "ACCEPT_WITH_GLUE"), criteria: [{ criterion: "Private files", evidence: "Checked file and directory modes above", result: "met" }] }));
  json(f.journal(["close"], { judgment: "passed", summary: "Verified", openRisks: [] }));
  assert.equal(fs.existsSync(f.pointer), false);
  assert.equal(json(f.journal(["show"])).state, "closed", "newest run is the recovery fallback");
  const closed = snapshot(f.runs);
  for (const args of [["close", "--run", runId], ["close"]]) assert.equal(f.journal(args, { judgment: "passed", summary: "Again" }).status, 1);
  assert.deepEqual(snapshot(f.runs), closed);
  assert.equal(f.journal(["add", "decision", "--run", runId], { summary: "Late", basis: "Late" }).status, 1);
  const next = f.start("Second run");
  assert.deepEqual(json(f.journal(["list"])).map(run => [run.runId, run.state]), [[next, "open"], [runId, "closed"]]);
  assert.deepEqual(fs.readdirSync(f.cwd), [], "no files in the user's workspace");
});

test("invalid stdin, enums, types, ids and every journal help leave state untouched", () => {
  const f = fixture();
  assert.equal(f.journal(["start"], "{").status, 1);
  for (const input of [null, {}, { goal: " ", criteria: [] }, { goal: "ok", criteria: [3] }]) {
    assert.throws(() => startRun(f.cwd, SESSION, input, f.env));
  }
  assert.equal(fs.existsSync(f.stateRoot), false);
  f.start(); const before = snapshot(f.stateRoot);
  for (const fn of [
    () => addEntry(f.cwd, SESSION, "unknown", {}, undefined, f.env),
    () => addEntry(f.cwd, SESSION, "criteria", { criteria: [""] }, undefined, f.env),
    () => addEntry(f.cwd, SESSION, "verdict", { ...verdict("job"), verdict: "ALLOW" }, undefined, f.env),
    () => addEntry(f.cwd, SESSION, "verdict", { ...verdict("job"), criteria: [{ criterion: "c", evidence: "e", result: "maybe" }] }, undefined, f.env),
    () => addEntry(f.cwd, SESSION, "verdict", verdict("../job"), undefined, f.env),
    () => addEntry(f.cwd, SESSION, "criteria", { criteria: ["c"] }, "../escape", f.env),
    () => addEntry(f.cwd, SESSION, "decision", { summary: "s" }, undefined, f.env),
    () => closeRun(f.cwd, SESSION, { judgment: "done", summary: "s" }, undefined, f.env)
  ]) { assert.throws(fn); assert.deepEqual(snapshot(f.stateRoot), before); }
});

test("session run selection spans workspaces and recovers across sessions without guessing", async t => {
  if (!await requireLocalSockets(t)) return;
  const f = fixture(); initGitRepo(f.cwd);
  const other = path.join(f.root, "workspace-b"); fs.mkdirSync(other); initGitRepo(other);
  const otherState = resolveStateDir(other, f.env);
  assert.notEqual(otherState, f.state);
  const call = (args, input, sessionId = SESSION) => run(process.execPath, [cli, ...args, "--cwd", other], { cwd: other, env: { ...f.env, CODEX_COMPANION_SESSION_ID: sessionId }, input });

  const runId = f.start();
  assert.deepEqual(JSON.parse(fs.readFileSync(f.pointer)), { runId, stateDir: f.state });
  assert.throws(() => startRun(other, SESSION, { goal: "Duplicate from B", criteria: [] }, f.env), err => err.message.includes(runId));
  const report = json(call(["task", "--direct", "--sandbox", "read-only"], "Cross-workspace brief."));
  const events = f.rows(runId), starts = events.filter(row => row.type === "job_started"), finishes = events.filter(row => row.type === "job_finished");
  assert.equal(starts.length, 1); assert.equal(finishes.length, 1); assert.equal(starts[0].workspaceRoot, other);
  const stored = JSON.parse(fs.readFileSync(path.join(otherState, "jobs", `${report.jobId}.json`)));
  assert.equal(stored.runId, runId); assert.equal(stored.runStateDir, f.state);
  assert.equal(fs.existsSync(path.join(otherState, "runs")), false);
  assert.equal(showRun(other, SESSION, undefined, f.env).runId, runId);
  assert.deepEqual(listRuns(other, f.env), [], "list remains workspace-scoped");
  const beforeOther = snapshot(f.runs);
  assert.equal(linkJournalJob({ id: "other-session-job", workspaceRoot: other, sessionId: "other-session" }, "Different session", f.env), null);
  assert.deepEqual(snapshot(f.runs), beforeOther);
  addEntry(other, SESSION, "verdict", verdict(report.jobId), undefined, f.env);
  closeRun(other, SESSION, { judgment: "passed", summary: "Cross-workspace acceptance passed" }, undefined, f.env);
  assert.equal(fs.existsSync(f.pointer), false);

  const competing = await Promise.all([f.cwd, other].map(cwd => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, "journal", "start", "--cwd", cwd], { cwd, env: f.env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.on("data", chunk => { stdout += chunk; }); child.stderr.on("data", chunk => { stderr += chunk; });
    child.on("error", reject); child.on("close", status => resolve({ status, stdout, stderr }));
    child.stdin.end(JSON.stringify({ goal: "Concurrent session start", criteria: [] }));
  })));
  assert.equal(competing.filter(result => result.status === 0).length, 1);
  const winner = json(competing.find(result => result.status === 0));
  assert.ok(competing.find(result => result.status !== 0).stderr.includes(winner.runId));
  closeRun(other, SESSION, { judgment: "passed", summary: "Only one active run" }, undefined, f.env);

  const recoveredRun = f.start();
  fs.unlinkSync(f.pointer);
  const beforeFallback = snapshot(f.runs);
  assert.equal(linkJournalJob({ id: "foreign-session-job", workspaceRoot: f.cwd, sessionId: "resumed-session" }, "Different session", f.env), null);
  assert.deepEqual(snapshot(f.runs), beforeFallback, "another session cannot attach to the sole open workspace run");
  const oldJob = linked(f, recoveredRun, "old-session-job");
  assert.equal(fs.existsSync(f.pointer), false, "same-session fallback does not recreate its pointer");
  assert.equal(finishJournalJob(oldJob, { status: "completed" }, f.env), true);

  const resumedSession = "resumed-session", resumedPointer = path.join(f.sessions, `${resumedSession}.json`);
  const beforeUse = snapshot(f.runs);
  assert.deepEqual(json(call(["journal", "use", recoveredRun], undefined, resumedSession)), { runId: recoveredRun });
  assert.deepEqual(JSON.parse(fs.readFileSync(resumedPointer)), { runId: recoveredRun, stateDir: f.state });
  assert.equal(fs.statSync(resumedPointer).mode & 0o777, 0o600);
  assert.deepEqual(snapshot(f.runs), beforeUse, "adoption only changes the session pointer");

  const secondRun = startRun(f.cwd, SESSION, { goal: "Another open run", criteria: [] }, f.env, { switchRun: true }).runId;
  const unselectedSession = "unselected-session", unchanged = snapshot(f.runs);
  assert.throws(() => addEntry(f.cwd, unselectedSession, "criteria", { criteria: ["Ambiguous"] }, undefined, f.env), { code: "RUN_SELECTION_AMBIGUOUS" });
  assert.throws(() => closeRun(f.cwd, unselectedSession, { judgment: "abandoned", summary: "Ambiguous" }, undefined, f.env), { code: "RUN_SELECTION_AMBIGUOUS" });
  assert.match(linkJournalJob({ id: "ambiguous-job", workspaceRoot: f.cwd, sessionId: unselectedSession }, "Ambiguous", f.env).journalWarning, /Automatic journal linkage failed \(RUN_SELECTION_AMBIGUOUS\)/);
  assert.deepEqual(snapshot(f.runs), unchanged);
  assert.deepEqual(useRun(f.cwd, unselectedSession, recoveredRun, f.env), { runId: recoveredRun });
  addEntry(f.cwd, unselectedSession, "verdict", verdict(oldJob.id), undefined, f.env);
  closeRun(f.cwd, unselectedSession, { judgment: "passed", summary: "Recovered run complete" }, undefined, f.env);
  assert.equal(fs.existsSync(resumedPointer), false);
  assert.equal(JSON.parse(fs.readFileSync(f.pointer)).runId, secondRun);
  const afterClose = snapshot(f.stateRoot);
  for (const badId of [recoveredRun, "../escape"]) {
    assert.throws(() => useRun(f.cwd, resumedSession, badId, f.env));
    assert.deepEqual(snapshot(f.stateRoot), afterClose);
  }
});

test("direct tasks link exact worker brief and one terminal compact report; unlinked tasks do not journal", async t => {
  if (!await requireLocalSockets(t)) return;
  const f = fixture(); initGitRepo(f.cwd);
  assert.equal(run("git", ["commit", "--allow-empty", "-m", "fixture"], { cwd: f.cwd, env: f.env }).status, 0);
  const runId = f.start();
  const report = json(f.call(["task", "--fresh", "--direct", "--sandbox", "read-only"], "  Check journal linking.\n"));
  assert.equal(report.status, "completed");
  const events = f.rows(runId), started = events.filter(row => row.type === "job_started"), finished = events.filter(row => row.type === "job_finished");
  assert.equal(started.length, 1); assert.equal(finished.length, 1); assert.equal(started[0].jobId, report.jobId);
  const stored = JSON.parse(fs.readFileSync(path.join(f.state, "jobs", `${report.jobId}.json`)));
  assert.equal(stored.runId, runId); assert.equal(started[0].agentName, report.worker);
  const server = JSON.parse(fs.readFileSync(path.join(f.root, "fake-codex-state.json")));
  assert.equal(fs.readFileSync(path.join(f.runs, runId, started[0].brief), "utf8"), server.lastTurnStart.prompt);
  const saved = JSON.parse(fs.readFileSync(path.join(f.runs, runId, finished[0].report)));
  assert.equal(saved.status, report.status); assert.equal(saved.summary, report.summary); assert.equal(saved.threadId, stored.threadId);
  assert.equal(fs.statSync(path.join(f.runs, runId, finished[0].report)).mode & 0o777, 0o600);
  json(f.call(["wait", report.jobId, "--owner", stored.ownerId, "--direct"]));
  json(f.call(["result", report.jobId, "--report", "--json"]));
  assert.equal(f.rows(runId).filter(row => row.type === "job_finished").length, 1);

  const followUp = json(f.call(["task", "--thread", stored.threadId, "--json", "--sandbox", "read-only"], "  Plain foreground follow up.\n"));
  const followStart = f.rows(runId).find(row => row.type === "job_started" && row.jobId === followUp.jobId);
  assert.equal(followStart.followUpOf, report.jobId); assert.equal(followStart.threadId, stored.threadId);
  assert.equal(fs.readFileSync(path.join(f.runs, runId, followStart.brief), "utf8"), "Plain foreground follow up.");
  const pkg = path.join(f.cwd, "pkg"); fs.mkdirSync(pkg);
  const linkedFg = json(run(process.execPath, [cli, "task", "--json", "--cwd", pkg, "--run", runId,
    "--approve-browser-origin", "https://example.org", "Run"], { cwd: f.cwd, env: f.env }));
  const linkedFgJob = JSON.parse(fs.readFileSync(path.join(f.state, "jobs", `${linkedFg.jobId}.json`), "utf8"));
  assert.equal(linkedFgJob.request?.cwd, pkg);
  assert.equal(linkedFgJob.request.run, runId);
  assert.deepEqual(linkedFgJob.request.approvedBrowserOrigins, ["https://example.org"]);

  const beforeNone = snapshot(f.runs);
  const none = json(f.call(["task", "--fresh", "--run", "none", "--direct", "--sandbox", "read-only"], "No run for this job."));
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.state, "jobs", `${none.jobId}.json`))).request.run, "none");
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.state, "jobs", `${none.jobId}.json`))).runId, undefined);
  assert.deepEqual(snapshot(f.runs), beforeNone);

  // Switching runs while a job is running keeps the old run open until its job finishes.
  const seeded = linked(f, runId, "job-seeded-running");
  storeJob(f, { ...seeded, status: "running" });
  assert.throws(() => startRun(f.cwd, SESSION, { goal: "Refused duplicate", criteria: [] }, f.env));
  const switched = startRun(f.cwd, SESSION, { goal: "Next release", criteria: [] }, f.env, { switchRun: true });
  assert.equal(switched.previousRunId, runId);
  assert.equal(showRun(f.cwd, SESSION, undefined, f.env).runId, switched.runId);
  assert.equal(showRun(f.cwd, SESSION, runId, f.env).state, "open");
  assert.ok(validateRun(f.cwd, SESSION, runId, f.env).issues.some(issue => issue.kind === "unfinished_job" && issue.jobId === seeded.id));
  assert.throws(() => closeRun(f.cwd, SESSION, { judgment: "passed", summary: "Too soon" }, runId, f.env), { code: "RUN_HAS_OPEN_ISSUES" });
  storeJob(f, { ...seeded, status: "completed" });
  assert.equal(finishJournalJob({ ...seeded, status: "completed" }, { status: "completed", summary: "Finished on old run" }, f.env), true);
  assert.equal(f.rows(switched.runId).some(row => row.jobId === seeded.id), false);
  for (const id of [report.jobId, followUp.jobId, linkedFg.jobId, seeded.id]) addEntry(f.cwd, SESSION, "verdict", verdict(id), runId, f.env);
  closeRun(f.cwd, SESSION, { judgment: "passed", summary: "Old run done" }, runId, f.env);
  assert.equal(showRun(f.cwd, SESSION, undefined, f.env).runId, switched.runId, "closing old run preserves active pointer");

  const beforeClosed = snapshot(f.stateRoot), runtime = fs.readFileSync(path.join(f.root, "fake-codex-state.json"), "utf8");
  const rejected = f.call(["task", "--fresh", "--run", runId, "--direct", "--sandbox", "read-only"], "Closed run must not dispatch.");
  assert.equal(rejected.status, 1);
  const errReport = JSON.parse(rejected.stdout);
  assert.equal(errReport.status, "error");
  assert.ok(errReport.summary.includes(runId));
  for (const hint of ["fugato journal start", "--run <id>", "--run none"]) assert.ok(errReport.summary.includes(hint));
  assert.deepEqual(snapshot(f.stateRoot), beforeClosed);
  assert.equal(fs.readFileSync(path.join(f.root, "fake-codex-state.json"), "utf8"), runtime);

  closeRun(f.cwd, SESSION, { judgment: "passed", summary: "Done" }, switched.runId, f.env);
  const afterClose = snapshot(f.runs);
  const unlinked = json(f.call(["task", "--fresh", "--direct", "--sandbox", "read-only"], "Check without a run."));
  assert.equal(unlinked.status, "completed"); assert.deepEqual(snapshot(f.runs), afterClose);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.state, "jobs", `${unlinked.jobId}.json`))).runId, undefined);
});

test("concurrent terminal observers serialize exactly one finish, including after close", async () => {
  const f = fixture(), runId = f.start(), job = linked(f, runId);
  json(f.journal(["close"], { judgment: "blocked", summary: "Owner stopped", openRisks: ["Worker still finishing"] }));
  const source = `import {finishJournalJob} from ${JSON.stringify(journalModule)}; finishJournalJob(${JSON.stringify(job)}, {status:'completed',summary:'Final compact report'});`;
  await Promise.all(Array.from({ length: 6 }, () => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", source], { cwd: f.cwd, env: f.env, stdio: ["ignore", "ignore", "pipe"] });
    let error = ""; child.stderr.on("data", chunk => { error += chunk; }); child.on("error", reject);
    child.on("close", code => code === 0 ? resolve() : reject(new Error(error)));
  })));
  assert.equal(f.rows(runId).filter(row => row.type === "job_finished").length, 1);
  assert.equal(json(f.journal(["show"])).jobs[0].status, "completed");
});

test("a recovered terminal status keeps both reports and show uses the latest finish", () => {
  const observe = (f, job, patch) => withEnv(f.env, () => {
    const file = resolveJobFile(job.workspaceRoot, job.id);
    const current = patch === undefined ? readJobFile(file) : updateJob(job.workspaceRoot, job.id, () => patch);
    recordFinishedJob(current);
    return readJobFile(file);
  });
  const f = fixture(), runId = f.start();
  const job = { ...linked(f, runId), status: "failed", result: { status: 1 }, report: { status: "failed", summary: "Wrapper failed before recovery" } };
  storeJob(f, job);
  assert.equal(observe(f, job).journalFinishedStatus, "failed");
  const failedPath = path.join(f.runs, runId, "jobs", `${job.id}.report.json`), failedReport = fs.readFileSync(failedPath, "utf8");
  const recovered = observe(f, job, { status: "completed", result: { status: 0 }, report: { status: "completed", summary: "Recovered exact-turn success" } });
  assert.equal(recovered.journalFinishedStatus, "completed");
  observe(f, job);
  const finishes = f.rows(runId).filter(row => row.type === "job_finished");
  assert.deepEqual(finishes.map(row => row.status), ["failed", "completed"]);
  assert.deepEqual(finishes.map(row => row.report), [`jobs/${job.id}.report.json`, `jobs/${job.id}.completed.report.json`]);
  assert.equal(fs.readFileSync(failedPath, "utf8"), failedReport);
  const completedPath = path.join(f.runs, runId, finishes[1].report);
  assert.equal(JSON.parse(fs.readFileSync(completedPath)).summary, recovered.report.summary);
  assert.equal(fs.statSync(completedPath).mode & 0o777, 0o600);
  const before = snapshot(path.join(f.runs, runId));
  assert.equal(finishJournalJob(job, { status: "failed", summary: "Duplicate failure" }, f.env), false);
  assert.equal(finishJournalJob(recovered, { status: "completed", summary: "Duplicate success" }, f.env), true);
  assert.deepEqual(snapshot(path.join(f.runs, runId)), before, "earlier statuses and duplicate reports stay immutable");
  const view = showRun(f.cwd, SESSION, runId, f.env);
  assert.equal(view.jobs[0].status, "completed");
  assert.equal(view.jobs[0].report, finishes[1].report);

  // Stale observer holding an old failed snapshot must not overwrite an already-recovered finish.
  const g = fixture(), otherRun = g.start(), stale = { ...linked(g, otherRun), status: "failed", result: { status: 1 }, report: { status: "failed", summary: "Stale wrapper failure" } };
  storeJob(g, stale);
  const current = observe(g, stale, { status: "completed", recovered: true, result: { status: 0 }, report: { status: "completed", summary: "Recovered first" } });
  assert.equal(finishJournalJob(stale, stale.report, g.env), false);
  withEnv(g.env, () => recordFinishedJob(stale));
  assert.equal(showRun(g.cwd, SESSION, otherRun, g.env).jobs[0].status, "completed");
  assert.deepEqual(g.rows(otherRun).filter(row => row.type === "job_finished").map(row => row.status), ["completed"]);
  assert.equal(JSON.parse(fs.readFileSync(path.join(g.state, "jobs", `${current.id}.json`))).journalFinishedStatus, "completed");
});

test("finish returns a boolean and retries a failed append without overwriting its report", t => {
  const f = fixture(), runId = f.start(), job = linked(f, runId);
  for (const patch of [{ runId: null }, { jobClass: "review" }, { status: "queued" }, { status: "running" }, { id: "unlinked" }]) {
    assert.equal(finishJournalJob({ ...job, ...patch }, { status: "completed" }, f.env), false);
  }
  const open = fs.openSync;
  const deny = t.mock.method(fs, "openSync", function(file, flags, ...args) {
    if (file === f.file(runId) && (flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR))) throw new Error("fixture append denied");
    return open.call(this, file, flags, ...args);
  });
  const report = { status: "completed", summary: "First published report" };
  assert.equal(finishJournalJob(job, report, f.env), false);
  deny.mock.restore();
  assert.equal(f.rows(runId).filter(row => row.type === "job_finished").length, 0);
  const file = path.join(f.runs, runId, "jobs", `${job.id}.report.json`), before = fs.readFileSync(file, "utf8");
  assert.equal(finishJournalJob(job, { status: "completed", summary: "Later observer" }, f.env), true);
  assert.equal(fs.readFileSync(file, "utf8"), before);
  assert.equal(finishJournalJob(job, report, f.env), true);
  assert.equal(f.rows(runId).filter(row => row.type === "job_finished").length, 1);
});

test("journal write failures never change direct task outcome, and terminal writes can be retried", async t => {
  if (!await requireLocalSockets(t)) return;
  const f = fixture(), runId = f.start("Journal write failure safety", []);
  const preload = path.join(f.root, "deny-journal.cjs");
  fs.writeFileSync(preload, `const fs = require('node:fs'); const open = fs.openSync; fs.openSync = function(file, flags, ...rest) { if (String(file).endsWith('/journal.jsonl') && typeof flags === 'number' && (flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR))) throw Object.assign(new Error('fixture journal write denied'), {code:'EACCES'}); return open.call(this,file,flags,...rest); };`);
  const before = f.rows(runId);
  const report = json(f.call(["task", "--direct", "--sandbox", "read-only"], "Check write failure.", { NODE_OPTIONS: `--require=${preload}` }));
  assert.equal(report.status, "completed"); assert.deepEqual(f.rows(runId), before);
  const jobsDir = path.join(f.runs, runId, "jobs");
  assert.deepEqual(fs.existsSync(jobsDir) ? fs.readdirSync(jobsDir) : [], []);
  const deniedJob = JSON.parse(fs.readFileSync(path.join(f.state, "jobs", `${report.jobId}.json`)));
  assert.equal(deniedJob.runId, undefined);
  assert.match(deniedJob.journalWarning, /Automatic journal linkage failed \(EACCES\)/);
  const diagnostics = fs.readFileSync(deniedJob.logFile, "utf8").split("\n").filter(line => line.includes("Automatic journal linkage failed"));
  assert.equal(diagnostics.length, 1, "automatic linkage failure is logged once across launcher and worker");

  // Unrecorded terminal finishes block passed close until recorded (or job record is missing/corrupt).
  const failedJob = { ...linked(f, runId, "job-unrecorded"), status: "failed" };
  const jobFile = storeJob(f, failedJob);
  assert.deepEqual(validateRun(f.cwd, SESSION, runId, f.env).issues.map(issue => [issue.kind, issue.jobId]),
    [["unrecorded_finish", failedJob.id], ["no_verdict", failedJob.id]]);
  assert.throws(() => closeRun(f.cwd, SESSION, { judgment: "passed", summary: "Unrecorded" }, runId, f.env), { code: "RUN_HAS_OPEN_ISSUES" });
  fs.writeFileSync(jobFile, "not JSON");
  assert.deepEqual(validateRun(f.cwd, SESSION, runId, f.env), { runId, ok: true, issues: [] });
  storeJob(f, failedJob);
  addEntry(f.cwd, SESSION, "verdict", { ...verdict(failedJob.id), criteria: [] }, runId, f.env);
  assert.deepEqual(validateRun(f.cwd, SESSION, runId, f.env).issues.map(issue => issue.kind), ["unrecorded_finish"]);
  assert.equal(finishJournalJob(failedJob, { status: "failed", summary: "Retried finish" }, f.env), true);
  assert.deepEqual(closeRun(f.cwd, SESSION, { judgment: "passed", summary: "Finish and verdict retained" }, runId, f.env).openIssues, []);
});

test("SessionStart adds one recovery line only for the active session, SessionEnd preserves runs", () => {
  const f = fixture();
  const lifecycle = (event, session = SESSION, source = "resume") => run(process.execPath, [hook, event], { cwd: f.cwd, env: { ...f.env, CODEX_COMPANION_BIN: path.join(f.root, "missing-codex") }, input: JSON.stringify({ cwd: f.cwd, session_id: session, source }) });
  const baseline = lifecycle("SessionStart"); assert.equal(baseline.status, 0);
  const runId = f.start("Long goal\n" + "x".repeat(150));
  for (const source of ["resume", "compact"]) {
    const result = lifecycle("SessionStart", SESSION, source), value = json(result), context = value.hookSpecificOutput.additionalContext;
    const original = JSON.parse(baseline.stdout).hookSpecificOutput.additionalContext;
    assert.ok(context.startsWith(original + "\n")); assert.equal(context.split("\n").length, original.split("\n").length + 1);
    assert.ok(context.includes(runId)); assert.ok(context.includes("fugato journal show")); assert.equal(context.includes("CODEX_COMPANION"), false); assert.ok(context.length - original.length < 300);
  }
  const direct = activeRunContext(f.cwd, SESSION, f.env);
  assert.ok(direct.includes("Run fugato journal show to recover"));
  assert.equal(direct.includes("CODEX_COMPANION"), false);
  assert.equal(lifecycle("SessionStart", "another-session").stdout, baseline.stdout);
  assert.equal(lifecycle("SessionEnd").status, 0); assert.equal(fs.existsSync(f.pointer), true);
  json(f.journal(["close"], { judgment: "abandoned", summary: "Stopped" }));
  assert.equal(lifecycle("SessionStart").stdout, baseline.stdout);
});

test("summarizeUsage and renderUsageTotals keep partial Gemini usage and group by backend and model", () => {
  const codex = { request: { model: "gpt-6-astra" }, result: { usage: { inputTokens: 100, cachedInputTokens: 20, outputTokens: 10, totalTokens: 110 } } };
  const gemini = { request: { backend: "antigravity", model: "gemini-4-neon" }, result: { model: "gemini-4-neon", usage: { inputTokens: 400, outputTokens: 60, totalTokens: 460 } } };
  const mixed = summarizeUsage([codex, gemini, { usage: { inputTokens: 5, cachedInputTokens: -1 } }, { usage: {} }, null]);
  assert.deepEqual(mixed, {
    inputTokens: 500, cachedInputTokens: 20, outputTokens: 70, totalTokens: 570, jobsWithUsage: 2, jobsWithoutUsage: 3,
    jobsByKey: { inputTokens: 2, cachedInputTokens: 1, outputTokens: 2, totalTokens: 2 }, partialKeys: ["cachedInputTokens"],
    byBackendModel: [
      { backend: "antigravity", model: "gemini-4-neon", inputTokens: 400, outputTokens: 60, totalTokens: 460, jobs: 1 },
      { backend: "codex", model: "gpt-6-astra", inputTokens: 100, cachedInputTokens: 20, outputTokens: 10, totalTokens: 110, jobs: 1 }
    ]
  });
  assert.equal("cachedInputTokens" in mixed.byBackendModel[0], false);
  assert.equal(renderUsageTotals(mixed), [
    "Usage totals: input 500, cached 20 (partial: 1/2), output 70, total 570 (2 job(s) with usage; 3 job(s) without usage).",
    "  antigravity / gemini-4-neon: input 400, output 60, total 460 (1 job(s))",
    "  codex / gpt-6-astra: input 100, cached 20, output 10, total 110 (1 job(s))"
  ].join("\n"));
  assert.equal(renderUsageTotals(summarizeUsage([gemini])), [
    "Usage totals: input 400, cached unknown, output 60, total 460 (1 job(s) with usage; 0 job(s) without usage).",
    "  antigravity / gemini-4-neon: input 400, output 60, total 460 (1 job(s))"
  ].join("\n"));
  const partialGroup = summarizeUsage([gemini, { backend: "antigravity", selectedModel: "gemini-4-neon", usage: { inputTokens: 100, cachedInputTokens: 25, outputTokens: 15, totalTokens: 115 } }]);
  assert.equal(renderUsageTotals(partialGroup).split("\n")[1], "  antigravity / gemini-4-neon: input 500, cached 25 (partial: 1/2), output 75, total 575 (2 job(s))");
  assert.equal(renderUsageTotals(summarizeUsage([codex])), [
    "Usage totals: input 100, cached 20, output 10, total 110 (1 job(s) with usage; 0 job(s) without usage).",
    "  codex / gpt-6-astra: input 100, cached 20, output 10, total 110 (1 job(s))"
  ].join("\n"));
});

test("cleanup plans and removes expired open/closed runs and pointers, retaining activity and run copies", async () => {
  const f = fixture(), closed = f.start("Empty completed run", []);
  closeRun(f.cwd, SESSION, { judgment: "passed", summary: "Old completed run" }, closed, f.env); age(f, closed);
  const stale = f.start("Stale open run"); age(f, stale);
  const plan = planRetention({ env: f.env, days: 30 });
  assert.deepEqual(new Set(plan.runs.map(run => run.runId)), new Set([closed, stale])); assert.ok(fs.existsSync(f.pointer));
  const applied = await applyRetention(plan);
  assert.equal(applied.runsDeleted, 2); assert.equal(fs.existsSync(f.pointer), false); assert.equal(fs.existsSync(f.file(closed)), false);

  const recent = f.start("Recent"), job = linked(f, recent);
  finishJournalJob(job, { status: "completed" }, f.env);
  const old = new Date(Date.now() - 45 * 86400000).toISOString();
  storeJob(f, { ...job, createdAt: old, updatedAt: old, completedAt: old, pid: null, result: { turnEnded: true } });
  const copies = snapshot(path.join(f.runs, recent));
  const result = await applyRetention(planRetention({ env: f.env }));
  assert.equal(result.jobsDeleted, 1); assert.equal(result.runsDeleted, 0); assert.deepEqual(snapshot(path.join(f.runs, recent)), copies);
  age(f, recent); const stalePlan = planRetention({ env: f.env });
  addEntry(f.cwd, SESSION, "decision", { summary: "Still active", basis: "Fresh work" }, recent, f.env);
  assert.equal((await applyRetention(stalePlan)).runsDeleted, 0, "recheck activity under the journal lock");
  age(f, recent);
  assert.equal((await runAutomaticRetention({ cwd: f.cwd, env: f.env, deleteThread: async () => ({}) })).runsDeleted, 1);
  assert.equal(fs.existsSync(f.pointer), false);

  const missing = f.start("Missing run"); fs.rmSync(path.join(f.runs, missing), { recursive: true });
  const missingPlan = planRetention({ env: f.env });
  assert.equal(missingPlan.runSessions[0].reason, "missing_run");
  const replacement = f.start("Replacement run");
  assert.equal((await applyRetention(missingPlan)).runSessionsDeleted, 0, "stale plans cannot erase a replacement session pointer");
  assert.equal(JSON.parse(fs.readFileSync(f.pointer)).runId, replacement);
  fs.rmSync(path.join(f.runs, replacement), { recursive: true });
  assert.equal((await applyRetention(planRetention({ env: f.env }))).runSessionsDeleted, 1);
  assert.equal(fs.existsSync(f.pointer), false);
});

test("cleanup protects expired open runs with active linked jobs in planning and stale-plan pruning", async () => {
  for (const scenario of [{ status: "running" }, { status: "queued", crossWorkspace: true }, { status: "running", legacy: true }]) {
    const f = fixture(), runId = f.start();
    const workspaceRoot = scenario.crossWorkspace ? path.join(f.root, "worker-workspace") : f.cwd;
    fs.mkdirSync(workspaceRoot, { recursive: true });
    const job = linked({ ...f, cwd: workspaceRoot }, runId);
    storeJob(f, job);
    if (scenario.legacy) fs.writeFileSync(f.file(runId), f.rows(runId).map(row => {
      if (row.type === "job_started") delete row.workspaceRoot;
      return JSON.stringify(row);
    }).join("\n") + "\n");
    age(f, runId);
    const stalePlan = planRetention({ env: f.env });
    assert.deepEqual(stalePlan.runs.map(run => run.runId), [runId]);
    storeJob(f, { ...job, status: scenario.status });
    const protectedPlan = planRetention({ env: f.env });
    assert.deepEqual(protectedPlan.errors, []);
    assert.deepEqual(protectedPlan.runs, []);
    assert.deepEqual(protectedPlan.runSessions, []);
    const retained = await applyRetention(stalePlan);
    assert.deepEqual(retained.errors, []);
    assert.equal(retained.runsDeleted, 0, "recheck the linked job under the journal lock");
    assert.equal(retained.runSessionsDeleted, 0);
    assert.equal(fs.existsSync(f.file(runId)), true);
    assert.equal(fs.existsSync(f.pointer), true);
    storeJob(f, { ...job, status: "completed" });
    const expired = planRetention({ env: f.env });
    assert.deepEqual(expired.runs.map(run => run.runId), [runId]);
    const removed = await applyRetention(expired);
    assert.deepEqual(removed.errors, []);
    assert.equal(removed.runsDeleted, 1);
    assert.equal(removed.runSessionsDeleted, 1);
    assert.equal(fs.existsSync(f.file(runId)), false);
    assert.equal(fs.existsSync(f.pointer), false);
  }
});

test("closed runs, finished links and missing or unreadable job records still expire", async () => {
  for (const scenario of ["closed", "finished", "missing", "unreadable"]) {
    const f = fixture(), runId = f.start(), job = linked(f, runId);
    if (scenario !== "missing") {
      const file = storeJob(f, { ...job, status: scenario === "finished" ? "completed" : "running" });
      if (scenario === "unreadable") fs.writeFileSync(file, "not JSON");
    }
    if (scenario === "closed") closeRun(f.cwd, SESSION, { judgment: "abandoned", summary: "Closed with a live worker" }, runId, f.env);
    if (scenario === "finished") assert.equal(finishJournalJob(job, { status: "completed" }, f.env), true);
    age(f, runId);
    const plan = planRetention({ env: f.env });
    assert.deepEqual(plan.runs.map(run => run.runId), [runId], scenario);
    assert.equal((await applyRetention(plan)).runsDeleted, 1, scenario);
    assert.equal(fs.existsSync(f.file(runId)), false);
  }
});

test("accepted continuation, follow-up and resolves verdicts clear no_verdict and open_rework on superseded ancestors only", () => {
  const f = fixture(), runId = f.start("Clear superseded ancestor issues", ["Criterion A"]);
  const linkAndFinish = (jobId, { status = "completed", threadId = "thread-1", continuationOf, followUpOf } = {}) => {
    const job = { id: jobId, workspaceRoot: f.cwd, sessionId: SESSION, jobClass: "task", agentName: "Ada", title: jobId,
      model: "fixture-model", effort: "high", sandbox: "read-only", status, threadId,
      ...(continuationOf ? { continuationOf } : {}), ...(followUpOf ? { followUpOf } : {}) };
    const linkedRun = linkJournalJob(job, `Brief for ${jobId}\n`, f.env);
    assert.deepEqual(linkedRun, { runId, runStateDir: f.state });
    assert.equal(finishJournalJob({ ...job, ...linkedRun }, { status, summary: `${jobId} ${status}` }, f.env), true);
    return { ...job, ...linkedRun };
  };

  // Blocked parent (unjudged) -> interrupted middle continuation (unjudged) -> accepted child;
  // plus an independent unjudged job sharing the same thread without lineage links.
  const grandparent = linkAndFinish("job-blocked-parent", { status: "blocked", threadId: "thread-shared" });
  const parent = linkAndFinish("job-interrupted-mid", { status: "interrupted", threadId: "thread-shared", continuationOf: grandparent.id });
  const child = linkAndFinish("job-accepted-child", { status: "completed", threadId: "thread-shared", continuationOf: parent.id });
  const independent = linkAndFinish("job-independent", { status: "completed", threadId: "thread-shared" });

  // Non-acceptance on child does not clear no_verdict on unjudged ancestors.
  addEntry(f.cwd, SESSION, "verdict", { jobId: child.id, verdict: "REWORK", criteria: [], reason: "Needs another pass" }, runId, f.env);
  let checked = validateRun(f.cwd, SESSION, runId, f.env);
  assert.deepEqual(checked.issues.filter(i => i.kind === "no_verdict").map(i => i.jobId), [grandparent.id, parent.id, independent.id]);
  assert.deepEqual(checked.issues.filter(i => i.kind === "open_rework").map(i => i.jobId), [child.id]);

  // Follow-up child accepted with ACCEPT clears no_verdict on unjudged ancestors AND open_rework on child.
  const followUp = linkAndFinish("job-followup-accepted", { status: "completed", threadId: "thread-shared", followUpOf: child.id });
  addEntry(f.cwd, SESSION, "verdict", { jobId: followUp.id, verdict: "ACCEPT", criteria: [{ criterion: "1", evidence: "Verified final continuation", result: "met" }], reason: "Accepted final continuation" }, runId, f.env);
  checked = validateRun(f.cwd, SESSION, runId, f.env);
  assert.deepEqual(checked.issues.map(i => [i.kind, i.jobId]), [["no_verdict", independent.id]]);
  assert.deepEqual(showRun(f.cwd, SESSION, runId, f.env).openItems, [{ jobId: independent.id, reason: "no_verdict" }]);

  // Explicit resolves with ACCEPT_WITH_GLUE requires a started issuing job and clears an unjudged superseded ancestor chain.
  const orphanAncestor = linkAndFinish("job-orphan-ancestor", { status: "blocked", threadId: "thread-other" });
  const orphanChild = linkAndFinish("job-orphan-child", { status: "interrupted", threadId: "thread-other", continuationOf: orphanAncestor.id });
  assert.throws(
    () => addEntry(f.cwd, SESSION, "verdict", { jobId: "job-replacement", verdict: "ACCEPT_WITH_GLUE", criteria: [], reason: "Unstarted", resolves: [orphanChild.id] }, runId, f.env),
    /started issuing job/
  );
  const replacement = linkAndFinish("job-replacement", { status: "completed", threadId: "thread-fresh" });
  addEntry(f.cwd, SESSION, "verdict", { jobId: replacement.id, verdict: "ACCEPT_WITH_GLUE", criteria: [], reason: "Replaced interrupted chain", resolves: [orphanChild.id] }, runId, f.env);
  checked = validateRun(f.cwd, SESSION, runId, f.env);
  assert.deepEqual(checked.issues.map(i => [i.kind, i.jobId]), [["no_verdict", independent.id]]);

  // A later rejection on a superseded parent reopens open_rework on that parent.
  addEntry(f.cwd, SESSION, "verdict", { jobId: parent.id, verdict: "REWORK", criteria: [], reason: "Late finding on ancestor" }, runId, f.env);
  checked = validateRun(f.cwd, SESSION, runId, f.env);
  assert.deepEqual(checked.issues.map(i => [i.kind, i.jobId]), [["open_rework", parent.id], ["no_verdict", independent.id]]);

  // Re-accepting the descendant and judging the independent job makes the run clean for passed close.
  addEntry(f.cwd, SESSION, "verdict", { jobId: followUp.id, verdict: "ACCEPT", criteria: [], reason: "Resolved late finding" }, runId, f.env);
  addEntry(f.cwd, SESSION, "verdict", { jobId: independent.id, verdict: "ACCEPT", criteria: [], reason: "Verified independent job" }, runId, f.env);
  assert.deepEqual(validateRun(f.cwd, SESSION, runId, f.env), { runId, ok: true, issues: [] });
  assert.deepEqual(closeRun(f.cwd, SESSION, { judgment: "passed", summary: "All lineages verified" }, runId, f.env).openIssues, []);
});

test("journal refuses symlinked run directories and files without touching their targets", () => {
  const f = fixture(), outside = path.join(f.root, "outside"); fs.mkdirSync(outside);
  fs.mkdirSync(f.state, { recursive: true }); fs.symlinkSync(outside, f.runs);
  assert.throws(() => startRun(f.cwd, SESSION, { goal: "Unsafe", criteria: [] }, f.env));
  assert.deepEqual(fs.readdirSync(outside), []);
  fs.unlinkSync(f.runs); const runId = f.start(), target = path.join(outside, "keep");
  fs.writeFileSync(target, "keep"); fs.unlinkSync(f.file(runId)); fs.symlinkSync(target, f.file(runId));
  assert.throws(() => addEntry(f.cwd, SESSION, "criteria", { criteria: ["Unsafe"] }, runId, f.env));
  assert.equal(fs.readFileSync(target, "utf8"), "keep");
  const g = fixture(); fs.mkdirSync(g.stateRoot, { recursive: true }); fs.symlinkSync(outside, g.sessions);
  assert.throws(() => startRun(g.cwd, SESSION, { goal: "Unsafe session pointer", criteria: [] }, g.env));
  assert.deepEqual(fs.readdirSync(outside), ["keep"]);
  fs.unlinkSync(g.sessions); const safeRun = g.start();
  const saved = fs.readFileSync(g.pointer, "utf8");
  fs.writeFileSync(g.pointer, JSON.stringify({ runId: safeRun, stateDir: outside }));
  assert.throws(() => showRun(g.cwd, SESSION, undefined, g.env)); assert.equal(fs.readFileSync(target, "utf8"), "keep");
  fs.writeFileSync(g.pointer, saved); fs.unlinkSync(g.pointer); fs.symlinkSync(target, g.pointer);
  assert.throws(() => showRun(g.cwd, SESSION, undefined, g.env)); assert.equal(fs.readFileSync(target, "utf8"), "keep");
});

test("age cleanup preserves an unrecorded journal finish until an idempotent retry", async t => {
  const f = fixture(), runId = f.start("Keep evidence", []), old = "2000-01-01T00:00:00.000Z";
  const resultFile = path.join(f.state, "jobs", "task-old-a.result.json");
  const job = { id: "task-old-a", status: "completed", jobClass: "task", workspaceRoot: f.cwd, sessionId: SESSION,
    updatedAt: old, completedAt: old, resultFile, result: { turnEnded: true } };
  Object.assign(job, linkJournalJob(job, "Fixture brief", f.env));
  assert.equal(job.runId, runId);
  storeJob(f, job); fs.writeFileSync(resultFile, JSON.stringify({ summary: "Only result" }));
  const rename = fs.renameSync;
  const failed = t.mock.method(fs, "renameSync", function (src, dst) {
    if (dst.includes(`${path.sep}runs${path.sep}`) && dst.endsWith(".report.json")) throw new Error("fixture journal unavailable");
    return rename(src, dst);
  });
  withEnv(f.env, () => recordFinishedJob(job));
  failed.mock.restore();
  assert.ok(validateRun(f.cwd, SESSION, runId, f.env).issues.some(issue => issue.kind === "unrecorded_finish"));
  assert.equal((await applyRetention(planRetention({ days: 1, env: f.env }))).jobsDeleted, 0);
  assert.ok(fs.existsSync(resultFile));
  withEnv(f.env, () => { recordFinishedJob(job); recordFinishedJob(job); });
  assert.equal(readJobFile(path.join(f.state, "jobs", `${job.id}.json`)).journalFinishedStatus, "completed");
  assert.equal(f.rows(runId).filter(row => row.type === "job_finished").length, 1);
});

test("intentional run retirement releases a failed finish without inventing a report", async t => {
  for (const cross of [false, true]) {
    const f = fixture(), runId = f.start(), old = "2000-01-01T00:00:00.000Z";
    const cwd = cross ? path.join(f.root, "other") : f.cwd;
    fs.mkdirSync(cwd, { recursive: true });
    const job = { ...linked({ ...f, cwd }, runId), result: { turnEnded: true }, completedAt: old, updatedAt: old };
    const file = storeJob(f, job);
    const rename = fs.renameSync;
    const failure = t.mock.method(fs, "renameSync", (src, dst) => {
      if (dst.endsWith(".report.json")) throw new Error("fixture unavailable");
      return rename(src, dst);
    });
    withEnv(f.env, () => recordFinishedJob(job));
    failure.mock.restore();
    assert.equal(journalFinishPending(readJobFile(file)), true);
    age(f, runId);
    const preview = planRetention({ days: 1, env: f.env });
    assert.equal(preview.jobs.length, 0);
    assert.equal(journalFinishPending(readJobFile(file)), true, "preview leaves protection intact");
    const first = await applyRetention(preview);
    assert.deepEqual(first.errors, []);
    assert.equal(first.runsDeleted, 1);
    const second = planRetention({ days: 1, env: f.env });
    assert.deepEqual(second.jobs.map(entry => entry.jobId), [job.id]);
    const index = JSON.parse(fs.readFileSync(path.join(resolveStateDir(cwd, f.env), "state.json"))).jobs[0];
    for (const record of [readJobFile(file), index]) {
      assert.equal(record.runId, runId);
      assert.equal(record.journalFinishedStatus, undefined);
      assert.equal(Boolean(record.runId && record.journalFinishedStatus !== record.status), true, "older readers retain the job");
      assert.equal(journalFinishPending(record), false);
      assert.equal(journalFinishPending({ ...record, id: "different" }), true);
      assert.equal(journalFinishPending({ ...record, runId: "different" }), true);
      assert.equal(journalFinishPending({ ...record, runStateDir: f.root }), true);
    }
    assert.equal((await applyRetention(second)).jobsDeleted, 1);
    assert.equal(fs.existsSync(file), false);
  }
});

test("missing or damaged journals keep unacknowledged jobs protected", async () => {
  for (const damage of ["missing", "broken", "truncated"]) {
    const f = fixture(), runId = f.start(), old = "2000-01-01T00:00:00.000Z";
    const file = storeJob(f, { ...linked(f, runId), result: { turnEnded: true }, completedAt: old, updatedAt: old });
    age(f, runId);
    const plan = planRetention({ days: 1, env: f.env });
    if (damage === "missing") fs.renameSync(path.dirname(f.file(runId)), path.join(f.root, "absent"));
    else if (damage === "broken") fs.writeFileSync(f.file(runId), "{broken\n");
    else fs.appendFileSync(f.file(runId), '{"type":"job_fi');
    assert.equal((await applyRetention(plan)).runsDeleted, 0);
    assert.equal(planRetention({ days: 1, env: f.env }).jobs.length, 0);
    assert.equal(journalFinishPending(readJobFile(file)), true);
  }
});

test("retirement retries a busy linked workspace and releases count protection after recovery", async () => {
  const f = fixture(), runId = f.start(), cwd = path.join(f.root, "other");
  fs.mkdirSync(cwd);
  const job = { ...linked({ ...f, cwd }, runId), threadId: null, result: { turnEnded: true },
    completedAt: "2000-01-01T00:00:00Z", updatedAt: "2000-01-01T00:00:00Z" };
  const file = storeJob(f, job), state = resolveStateDir(cwd, f.env);
  const pressure = () => withEnv(f.env, () => updateState(cwd, index => {
    index.jobs = [index.jobs.find(item => item.id === job.id), ...Array.from({ length: 51 }, (_, i) =>
      ({ id: "recent-" + i, status: "completed", updatedAt: new Date().toISOString() }))];
  }));
  pressure();
  assert.ok(fs.existsSync(file));
  age(f, runId);
  const preview = planRetention({ days: 1, env: f.env });
  const lock = path.join(state, ".state-lock"), owner = path.join(lock, "owner-" + process.pid + "-abc");
  fs.mkdirSync(lock); fs.writeFileSync(owner, "");
  const first = await applyRetention(preview);
  assert.equal(first.runsDeleted, 0);
  assert.ok(first.errors.some(error => error.runId === runId));
  assert.equal(journalFinishPending(readJobFile(file)), true);
  assert.deepEqual(listRuns(f.cwd, f.env), [], "the retired run cannot be selected again");
  fs.unlinkSync(owner); fs.rmdirSync(lock);
  const retry = await applyRetention(planRetention({ days: 1, env: f.env }));
  assert.deepEqual(retry.errors, []);
  assert.equal(retry.runsDeleted, 1);
  assert.equal(journalFinishPending({ ...readJobFile(file), status: "failed" }), false);
  pressure();
  assert.equal(fs.existsSync(file), false, "count pruning can evict this old job");
});

test("applyRetention re-reads linked run journals fresh and preserves jobs on post-plan corruption", async () => {
  const f = fixture(), runId = f.start("Fresh apply", []), old = "2000-01-01T00:00:00.000Z";
  const resultFile = path.join(f.state, "jobs", "task-finish.result.json");
  const job = { id: "task-finish", status: "completed", jobClass: "task", workspaceRoot: f.cwd, sessionId: SESSION,
    runId, updatedAt: old, completedAt: old, resultFile, result: { turnEnded: true } };
  Object.assign(job, linkJournalJob(job, "Brief", f.env));
  storeJob(f, job); fs.writeFileSync(resultFile, JSON.stringify({ summary: "Done" }));
  withEnv(f.env, () => recordFinishedJob(job));
  const unack = { ...readJobFile(path.join(f.state, "jobs", `${job.id}.json`)), journalFinishedStatus: undefined };
  storeJob(f, unack);
  const preview = planRetention({ days: 1, env: f.env });
  assert.equal(preview.jobs.length, 1);
  fs.writeFileSync(f.file(runId), "{corrupt\n");
  const applied = await applyRetention(preview);
  assert.equal(applied.jobsDeleted, 0);
  assert.ok(fs.existsSync(path.join(f.state, "jobs", `${job.id}.json`)));
});

test("updateJobUnderJournalLock publishes linkage inside linkJournalJob callbacks and enforces workspace and re-entry guards", t => {
  const f = fixture(), runId = f.start("Link under one lock", []);
  const baseJob = id => ({ id, workspaceRoot: f.cwd, cwd: f.cwd, sessionId: SESSION, jobClass: "task", status: "queued",
    title: "Queued task", model: "gpt-6-astra", effort: "xhigh", sandbox: "read-only" });
  const assertRefusedClose = jobId => assert.throws(
    () => closeRun(f.cwd, SESSION, { judgment: "passed", summary: "Premature" }, runId, f.env),
    err => err.code === "RUN_HAS_OPEN_ISSUES" && err.validation.issues.some(i => i.kind === "unfinished_job" && i.jobId === jobId)
  );

  // 1. Same-workspace linkage under the held journal lock + validation/re-entry guards.
  const sameId = "task-modes1-same", sameJob = baseJob(sameId);
  withEnv(f.env, () => updateState(f.cwd, cur => { cur.jobs.unshift(sameJob); }));
  let reentrantError = null;
  const linkedSame = withEnv(f.env, () => linkJournalJob(sameJob, "Exact brief\n", f.env, linkage => {
    try { updateJob(f.cwd, sameId, () => linkage); } catch (error) { reentrantError = error; }
    assert.equal(updateJobUnderJournalLock(f.cwd, sameId, () => linkage).runId, runId);
  }));
  assert.match(reentrantError?.message ?? "", /Re-entrant/);
  assert.equal(linkedSame.runId, runId);
  assert.equal(readJobFile(path.join(f.state, "jobs", `${sameId}.json`)).runId, runId);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.state, "state.json"), "utf8")).jobs.find(j => j.id === sameId).runId, runId);
  assertRefusedClose(sameId);
  withEnv(f.env, () => {
    assert.throws(() => updateJobUnderJournalLock(f.cwd, sameId, () => ({ id: "wrong-id" })), /ID/);
    assert.throws(() => updateState(f.cwd, () => { updateJobUnderJournalLock(f.cwd, sameId, () => ({ phase: "reenter" })); }), /Re-entrant/);
  });

  // 2. Cross-workspace linkage acquires the job workspace's state lock (journal -> state ordering).
  const otherCwd = path.join(f.root, "workspace-b"); fs.mkdirSync(otherCwd, { recursive: true });
  const otherStateDir = resolveStateDir(otherCwd, f.env);
  assert.notEqual(otherStateDir, f.state);
  const crossId = "task-modes1-cross", crossJob = { ...baseJob(crossId), workspaceRoot: otherCwd, cwd: otherCwd, request: { run: runId } };
  withEnv(f.env, () => updateState(otherCwd, cur => { cur.jobs.unshift(crossJob); }));
  const lockAcquisitions = [], origRename = fs.renameSync;
  const spy = t.mock.method(fs, "renameSync", function (src, dst) {
    if (String(dst) === path.join(otherStateDir, ".state-lock")) lockAcquisitions.push(String(dst));
    return origRename.call(this, src, dst);
  });
  try {
    const crossLinked = withEnv(f.env, () => linkJournalJob(crossJob, "Cross brief\n", f.env, linkage => {
      updateJobUnderJournalLock(otherCwd, crossId, () => linkage);
    }));
    assert.deepEqual([crossLinked.runId, crossLinked.runStateDir], [runId, f.state]);
  } finally { spy.mock.restore(); }
  assert.equal(lockAcquisitions.length, 1);
  assertRefusedClose(crossId);

  // 3. afterStart callback runs after job_started is appended and publishes linkage under the held lock.
  const afterId = "task-modes1-after-start", afterJob = { ...baseJob(afterId), request: { run: runId } };
  withEnv(f.env, () => updateState(f.cwd, cur => { cur.jobs.unshift(afterJob); }));
  const afterLinked = withEnv(f.env, () => linkJournalJob(afterJob, "After brief\n", f.env, undefined, linkage => {
    assert.ok(f.rows(runId).some(row => row.type === "job_started" && row.jobId === afterId));
    updateJobUnderJournalLock(f.cwd, afterId, () => linkage);
  }));
  assert.equal(afterLinked.runId, runId);
  assertRefusedClose(afterId);
});

test("reciprocal explicit links serialize before either workspace lock and exclude concurrent close", async t => {
  const f = fixture(), other = path.join(f.root, "other");
  fs.mkdirSync(other);
  const first = f.start("First", []), second = startRun(other, "second", { goal: "Second", criteria: [] }, f.env).runId;
  const jobs = [f.cwd, other].map((workspaceRoot, i) => ({ id: "link-" + i, workspaceRoot, jobClass: "task",
    status: "queued", sessionId: SESSION, request: { run: i ? first : second } }));
  for (const job of jobs) storeJob(f, job);
  const state = new URL("../plugins/codex/scripts/lib/state.mjs", import.meta.url).href;
  const gate = path.join(f.root, "close-attempt"), ready = path.join(f.root, "ready"), contended = path.join(f.root, "contended");
  // The first process pauses inside beforeStart. The second either takes
  // the opposite run lock (the old cycle) or waits on the shared outer lock.
  const launch = i => new Promise(resolve => {
    const source = `
      import fs from "node:fs";
      import { linkJournalJob } from ${JSON.stringify(journalModule)};
      import { updateJobUnderJournalLock } from ${JSON.stringify(state)};
      const job = ${JSON.stringify(jobs[i])}, rename = fs.renameSync;
      const locks = [];
      fs.renameSync = (src, dst) => {
        if (dst.endsWith(".state-lock")) {
          locks.push(dst);
          try { return rename(src, dst); }
          catch (error) { fs.writeFileSync(${JSON.stringify(contended)}, ""); throw error; }
        }
        return rename(src, dst);
      };
      linkJournalJob(job, "brief", process.env, linkage => {
        fs.writeFileSync(${JSON.stringify(i ? contended : ready)}, "");
        const wait = new Int32Array(new SharedArrayBuffer(4)), deadline = Date.now() + 5000;
        while (!fs.existsSync(${JSON.stringify(gate)})) {
          if (Date.now() >= deadline) throw new Error("close barrier timed out");
          Atomics.wait(wait, 0, 0, 5);
        }
        updateJobUnderJournalLock(job.workspaceRoot, job.id, () => linkage, { lockTimeoutMs: 0 });
      });
      console.log(JSON.stringify(locks));
    `;
    const child = spawn(process.execPath, ["--input-type=module", "-e", source], { cwd: f.cwd, env: f.env });
    let out = "", err = "";
    child.stdout.on("data", chunk => { out += chunk; });
    child.stderr.on("data", chunk => { err += chunk; });
    child.on("close", code => resolve({ code, out, err }));
  });
  const a = launch(0);
  await waitForCondition(() => fs.existsSync(ready), "first link", 5000);
  const b = launch(1);
  await waitForCondition(() => fs.existsSync(contended), "reciprocal link", 5000);
  const rename = fs.renameSync;
  const spy = t.mock.method(fs, "renameSync", (src, dst) => {
    if (dst === path.join(f.sessions, ".state-lock")) fs.writeFileSync(gate, "");
    return rename(src, dst);
  });
  let closeError;
  try { closeRun(other, SESSION, { judgment: "passed", summary: "Too soon" }, second, f.env); }
  catch (error) { closeError = error; }
  finally { spy.mock.restore(); }
  const results = await Promise.all([a, b]);
  for (const [i, result] of results.entries()) {
    assert.equal(result.code, 0, result.err);
    assert.equal(JSON.parse(result.out)[0], path.join(f.sessions, ".state-lock"));
    const job = jobs[i], linked = readJobFile(path.join(resolveStateDir(job.workspaceRoot, f.env), "jobs", job.id + ".json"));
    assert.equal(linked.runId, job.request.run);
    assert.ok(showRun(f.cwd, SESSION, job.request.run, f.env).jobs.some(item => item.jobId === job.id));
  }
  assert.equal(closeError?.code, "RUN_HAS_OPEN_ISSUES");
  assert.ok(closeError.validation.issues.some(item => item.kind === "unfinished_job" && item.jobId === jobs[0].id));
});

test("codex-companion task dispatch links under one journal lock so interleaved closeRun fails with unfinished_job", () => {
  const f = fixture(); initGitRepo(f.cwd);
  const runId = f.start("Single lock dispatch", []);
  const lockDir = path.join(f.state, ".state-lock"), closeOut = path.join(f.root, "close-out.json");
  const entry = path.join(f.root, "interleave-close.mjs");
  const cliUrl = new URL("../plugins/codex/scripts/codex-companion.mjs", import.meta.url).href;
  fs.writeFileSync(entry, `
    import fs from "node:fs"; import path from "node:path"; import { syncBuiltinESMExports } from "node:module";
    import { closeRun } from ${JSON.stringify(journalModule)};
    const rename = fs.renameSync, rmdir = fs.rmdirSync;
    let linkageJobId = null, probed = false;
    fs.renameSync = function (src, dst) {
      const res = rename.call(this, src, dst);
      if (!probed && String(dst).startsWith(${JSON.stringify(path.join(f.state, "jobs") + path.sep)}) && String(dst).endsWith(".json")) {
        try { const p = JSON.parse(fs.readFileSync(dst, "utf8")); if (p.runId === ${JSON.stringify(runId)} && p.status === "queued") linkageJobId = p.id; } catch {}
      }
      return res;
    };
    fs.rmdirSync = function (target, ...rest) {
      const res = rmdir.call(this, target, ...rest);
      if (linkageJobId && !probed && String(target) === ${JSON.stringify(lockDir)}) {
        probed = true;
        try {
          const closed = closeRun(${JSON.stringify(f.cwd)}, ${JSON.stringify(SESSION)}, { judgment: "passed", summary: "Interleaved" }, ${JSON.stringify(runId)}, process.env);
          fs.writeFileSync(${JSON.stringify(closeOut)}, JSON.stringify({ ok: true, jobId: linkageJobId, closed }));
        } catch (error) {
          fs.writeFileSync(${JSON.stringify(closeOut)}, JSON.stringify({ ok: false, jobId: linkageJobId, code: error.code ?? null, issues: error.validation?.issues ?? [] }));
        }
      }
      return res;
    };
    syncBuiltinESMExports();
    process.argv = [process.execPath, ${JSON.stringify(cli)}, "task", "--run", ${JSON.stringify(runId)}, "--json", "Run"];
    await import(${JSON.stringify(cliUrl)});
  `);
  const dispatched = run(process.execPath, [entry], { cwd: f.cwd, env: f.env });
  assert.equal(dispatched.status, 0, dispatched.stderr + dispatched.stdout);
  const report = JSON.parse(dispatched.stdout), observed = JSON.parse(fs.readFileSync(closeOut, "utf8"));
  assert.equal(observed.ok, false); assert.equal(observed.code, "RUN_HAS_OPEN_ISSUES");
  assert.ok(observed.issues.some(issue => issue.kind === "unfinished_job" && issue.jobId === report.jobId));
  const rows = f.rows(runId);
  assert.ok(rows.some(row => row.type === "job_started" && row.jobId === report.jobId));
  assert.ok(rows.some(row => row.type === "job_finished" && row.jobId === report.jobId));
  assert.equal(rows.some(row => row.type === "run_closed"), false);
});

test("a post-link persistence failure rolls back dispatch and records the rejected job as failed in its run journal", () => {
  const f = fixture(); initGitRepo(f.cwd);
  const runId = f.start("Fail persistence after linking", []), fault = path.join(f.root, "postlink-fault.cjs");
  fs.writeFileSync(fault, `const fs = require('node:fs'), write = fs.writeFileSync;
let armedJob, thrown = false;
fs.writeFileSync = function(file, data, ...args) {
  if (typeof file === 'number' && typeof data === 'string') {
    try { const row = JSON.parse(data); if (row.type === 'job_started') armedJob = row.jobId; } catch {}
  }
  if (armedJob && !thrown && typeof file === 'string' && require('node:path').basename(file).startsWith('.state.json.')) {
    thrown = true;
    const error = new Error('Injected post-link index failure'); error.code = 'EIO'; throw error;
  }
  return write.call(this, file, data, ...args);
};
require('node:module').syncBuiltinESMExports();\n`);
  const rejected = f.call(["task", "--fresh", "--run", runId, "--direct", "--sandbox", "read-only"], "Must not launch after persistence fails.", {
    NODE_OPTIONS: [f.env.NODE_OPTIONS, `--require=${fault}`].filter(Boolean).join(" ")
  });
  assert.equal(rejected.status, 1, rejected.stderr + rejected.stdout);
  const errReport = JSON.parse(rejected.stdout.trimEnd().split("\n").filter(line => line.startsWith("{")).at(-1));
  assert.match(errReport.summary, new RegExp(`Journal ${runId} recorded the rejected dispatch as failed\\.`));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.state, "state.json"), "utf8")).jobs, []);
  const finish = f.rows(runId).find(row => row.type === "job_finished");
  assert.equal(finish?.status, "failed");
  assert.match(JSON.parse(fs.readFileSync(path.join(f.runs, runId, finish.report), "utf8")).summary, /Dispatch rejected before worker launch/);
});
