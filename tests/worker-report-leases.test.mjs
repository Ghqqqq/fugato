import test from "node:test";
import assert from "node:assert/strict";
import { workerReportHarness } from "./fake-codex-fixture.mjs";
import { parseStructuredReport } from "../plugins/codex/scripts/lib/worker-report.mjs";
import { isC2Report } from "../plugins/codex/scripts/lib/report-delivery.mjs";
import { fullReport } from "../plugins/codex/scripts/lib/job-runtime.mjs";
import { listJobs, updateJob, updateState } from "../plugins/codex/scripts/lib/state.mjs";

const {
  lifecycle, storedFixtureJob
} = await workerReportHarness();

const {
  fs, path, makeTempDir, run, redactActivity, writeJobFile, upsertJob, directReport, buildWorkerReport, AGENT_NAMES, splitRawArgumentString, script, fixture, json, directLines, direct, job
} = lifecycle;

test("report v2 is decision-first and bounded; result and wait details retain usage deltas", () => {
  const usage = { inputTokens: 150, cachedInputTokens: 40, outputTokens: 30, reasoningOutputTokens: 10, totalTokens: 180 };
  const f = fixture("review-ok");
  const first = direct(f.call("task", "--direct", "fixture"));
  assert.deepEqual(first.usage, usage, "usage sums both requests, including the update before turn/start responds");
  const threadId = storedFixtureJob(f, first.jobId).threadId;
  const follow = direct(f.call("task", "--thread", threadId, "--direct", "fixture"));
  assert.deepEqual(follow.usage, usage, "follow-ups report the whole turn's delta from cumulative thread totals");
  assert.deepEqual(json(f.call("result", follow.worker, "--details")).usage, usage);
  assert.deepEqual(storedFixtureJob(f, follow.jobId).result.usage, usage);
  assert.equal(Object.hasOwn(directReport({ status: "completed", summary: "Completed." }), "usage"), false);
});

test("v2 budgets UTF-8 text and counts omitted files/checks while details keeps expanded lists", () => {
  // cli-4: full blocker objects survive details while compact reports retain their budget.
  const blockers = Array.from({ length: 7 }, (_, i) => ({ code: `fixture_${i}`, message: "x".repeat(280) + `\x1b[31mTAIL_${i}\x1b[0m`,
    app: null, tabId: `tab-${i}`, sessionId: `session-${i}` }));
  const structuredBlockers = parseStructuredReport(JSON.stringify({ status: "blocked", summary: "Stopped: fixture dependencies unavailable.",
    key_findings: [], assumptions: [], verification: [], question: null,
    blockers: blockers.map(({ tabId, sessionId, ...blocker }) => ({ ...blocker, tab_id: tabId, session_id: sessionId })) }));
  const resultWithBlockers = { status: 0, structured: structuredBlockers, rawOutput: structuredBlockers.summary };
  const blockerReport = buildWorkerReport(resultWithBlockers, { jobId: "blocked-job" });
  const blockerJob = { id: "blocked-job", workspaceRoot: process.cwd(), status: "blocked", result: resultWithBlockers, report: blockerReport };
  const redactedBlockers = blockers.map(blocker => ({ ...blocker, message: redactActivity(blocker.message) }));
  const fullBlockers = fullReport(blockerReport, blockerJob);
  assert.deepEqual(fullBlockers.blockers, redactedBlockers);
  assert.equal(fullBlockers.blockersOmitted, 0);
  const compactBlockers = directReport(blockerReport, blockerJob);
  assert.ok(compactBlockers.blockers.length <= 3);
  assert.equal(isC2Report(compactBlockers), true);
  assert.ok(compactBlockers.blockers.every(blocker => blocker.message.length <= 240));
  assert.equal(blockerReport.blockers.length + blockerReport.blockersOmitted, blockers.length);
  const withShortRuntimeRefusal = fullReport(blockerReport, { ...blockerJob, result: { ...resultWithBlockers,
    blockers: [{ ...blockers[0], message: "Short runtime refusal." }] } });
  assert.deepEqual(withShortRuntimeRefusal.blockers, redactedBlockers);

  const cwd = makeTempDir(), id = "long-structured-report", createdAt = new Date().toISOString();
  const entries = ["\x1b[31mLong finding\x1b[0m\n" + "detail ".repeat(80).trimEnd(), "字".repeat(2100), ...Array.from({ length: 28 }, (_, i) => `Entry ${i}\nwith details`)];
  const structured = parseStructuredReport(JSON.stringify({ status: "completed", summary: "Completed the work. " + "字".repeat(9000), key_findings: entries, assumptions: entries, verification: entries, blockers: [], question: null }));
  const result = { status: 0, structured, rawOutput: structured.summary, touchedFiles: entries,
    commandExecutions: entries.map(command => ({ command, exitCode: 0, status: "completed" })) };
  const report = buildWorkerReport(result, { jobId: id });
  const record = { id, workspaceRoot: cwd, jobClass: "task", status: "completed", createdAt, result, report,
    activity: Array.from({ length: 75 }, (_, i) => ({ seq: i + 1, type: "agentMessage", text: "\x1b[31mFixture\x1b[0m\n\r\u202e " + "details ".repeat(40) })) };
  writeJobFile(cwd, id, record); upsertJob(cwd, record);
  const output = run(process.execPath, [script, "wait", id, "--direct"], { cwd });
  const compact = direct(output);
  assert.equal(directLines(output.stdout).length, 76, "direct progress has no feed cap");
  assert.equal(compact.summary.length, 8000); assert.equal(compact.summaryTruncated, true);
  assert.equal(compact.details, `fugato result '${id}' --details`, "unnamed jobs use the job ID");
  const { summary, ...envelope } = compact;
  assert.ok(Buffer.byteLength(JSON.stringify(envelope)) <= 2000);
  assert.equal(compact.changedFiles.length + compact.changedFilesOmitted, entries.length);
  assert.equal(compact.checks.ran.length + compact.checks.claimed.length + compact.checks.omitted, entries.length * 2);
  assert.deepEqual(compact, directReport(report, { ...record, workspaceRoot: process.cwd(), result: { ...result,
    structured: { ...structured, keyFindings: entries.slice(0, 12), assumptions: entries.slice(0, 12) } } }), "expanded storage preserves compact v2");

  const full = fullReport(report, record);
  const expanded = entries.map(value => redactActivity(value).slice(0, 2000));
  const ran = result.commandExecutions.map(c => redactActivity(`${c.command}: exit ${c.exitCode}, ${c.status}`).slice(0, 2000));
  for (const key of ["keyFindings", "assumptions"]) {
    assert.deepEqual(full[key], expanded, key);
    assert.ok(full[key][0].length > 300 && full[key][0].includes("\n") && full[key][1].length === 2000);
    assert.ok(report[key][0].length <= 300, "non-direct lists retain the report builder's bounds");
  }
  assert.deepEqual(full.touchedFiles, expanded);
  assert.deepEqual(full.verification, ran);
  assert.deepEqual(full.claimedVerification, expanded);
  for (const key of ["touchedFilesOmitted", "verificationOmitted", "claimedVerificationOmitted", "keyFindingsOmitted", "assumptionsOmitted"]) assert.equal(full[key], 0);
  assert.equal(compact.checks.failed, undefined, "successful checks omit the failure count");
  assert.equal(full.checks?.failed, undefined, "successful details omit the failure count");
  assert.ok(report.assumptions.length <= 3 && report.claimedVerification.length <= 3);

  const checks = Array.from({ length: 503 }, (_, i) => `Check ${i}`);
  const parsed = parseStructuredReport(JSON.stringify({ status: "completed", summary: "Completed.", verification: checks, key_findings: checks, assumptions: checks }));
  assert.deepEqual(parsed.verification, checks.slice(0, 500));
  assert.equal(parsed.verificationOmitted, 3);
  const largeResult = { ...result, touchedFiles: checks, structured: parsed, commandExecutions: checks.map(command => ({ command, exitCode: 0, status: "completed" })) };
  const largeReport = buildWorkerReport(largeResult, { jobId: id });
  const largeRecord = { ...record, result: largeResult, report: largeReport };
  const capped = fullReport(largeReport, largeRecord), cappedCompact = directReport(largeReport, largeRecord);
  for (const key of ["touchedFiles", "verification", "claimedVerification", "keyFindings", "assumptions"]) {
    assert.equal(capped[key].length, 500);
    assert.equal(capped[`${key}Omitted`], 3);
  }
  assert.equal(cappedCompact.changedFiles.length + cappedCompact.changedFilesOmitted, checks.length);
  assert.equal(cappedCompact.checks.ran.length + cappedCompact.checks.claimed.length + cappedCompact.checks.omitted, checks.length * 2);

  const ordinary = Array.from({ length: 40 }, (_, i) => ({ command: `printf ${i} ${"x".repeat(80)}`, exitCode: 0, status: "completed" }));
  const checkCommands = ["npm test", "npm run lint", "pnpm run build", "yarn test", "node --test", "python -m pytest", "go test ./...",
    "cargo test", "cargo build", "tsc --noEmit", "npx eslint .", "make test", "pnpm run typecheck", "npm run test:unit", "yarn lint", "yarn build"];
  const failedByExit = { command: "git diff --check", exitCode: 1, status: "completed" };
  const failedByStatus = { command: "sh verify.sh", exitCode: null, status: "failed" };
  for (const { name, commands, failed, kept } of [
    { name: "long failing command", commands: [{ command: "x".repeat(400), exitCode: 1, status: "failed" }], failed: 1, kept: [] },
    { name: "5000 captured commands", commands: [...Array.from({ length: 4999 }, (_, i) => ({ command: `printf ${i}`, exitCode: i < 100 ? 1 : 0,
      status: i < 100 ? "failed" : "completed" })), { command: "npm test", exitCode: 1, status: "failed" }], failed: 101, kept: ["npm test: exit 1, failed"] },
    { name: "check priority and recency", commands: [...checkCommands.map(command => ({ command, exitCode: 0, status: "completed" })), failedByExit, failedByStatus, ...ordinary],
      failed: 2, kept: [...checkCommands.map(command => `${command}: exit 0, completed`), "git diff --check: exit 1, completed", "sh verify.sh: exit unknown, failed"] }
  ]) {
    const checkResult = { status: 0, rawOutput: "Completed.", commandExecutions: commands };
    const checkReport = buildWorkerReport(checkResult, { jobId: id });
    const checkRecord = { ...record, result: checkResult, report: checkReport };
    const projected = directReport(checkReport, checkRecord), details = fullReport(checkReport, checkRecord);
    assert.equal(projected.checks.failed, failed, name);
    assert.equal(details.checks.failed, failed, name);
    assert.equal(details.verification.length, Math.min(500, commands.length), name);
    assert.equal(details.verificationOmitted, Math.max(0, commands.length - 500), name);
    assert.equal(projected.checks.ran.length + projected.checks.omitted, commands.length, name);
    assert.ok(projected.checks.ran.every(value => value.length <= 240), name);
    assert.ok(kept.every(value => projected.checks.ran.includes(value)), name);
    const { summary: _s, ...checkEnvelope } = projected;
    assert.ok(Buffer.byteLength(JSON.stringify(checkEnvelope)) <= 2000, name);
    if (name === "long failing command") assert.ok(projected.checks.ran[0].endsWith(": exit 1, failed"));
    else {
      const chronology = projected.checks.ran.map(value => commands.findIndex(c => value === `${c.command}: exit ${c.exitCode ?? "unknown"}, ${c.status}`));
      assert.deepEqual(chronology, [...chronology].sort((a, b) => a - b), name);
      assert.ok(projected.checks.omitted > 0, name);
      if (name === "check priority and recency") {
        const survivingOrdinary = projected.checks.ran.filter(value => value.startsWith("printf "));
        assert.ok(survivingOrdinary.length > 0);
        assert.deepEqual(survivingOrdinary, ordinary.slice(-survivingOrdinary.length).map(c => `${c.command}: exit 0, completed`));
      }
    }
  }

  const pending = directReport({ status: "needs_answer", jobId: id, question: { id: "q", text: "字".repeat(1000), options: Array(6).fill("字".repeat(160)), expiresAt: Date.now() + 10000 }, blockers: [{ code: "fixture", message: "字".repeat(500) }] });
  const { summary: _ps, ...pendingEnvelope } = pending;
  assert.ok(Buffer.byteLength(JSON.stringify(pendingEnvelope)) <= 2000);
  assert.equal(pending.next, `fugato answer ${id} --question 'q'`);
  for (const options of [Array(165).fill("12345678"), Array(500).fill(""), Array(500).fill("😀".repeat(80))]) {
    const question = { id: "question-'quoted", text: "Choose a scope.", options };
    const fitted = directReport({ status: "needs_answer", jobId: id, question });
    const { summary: _qs, ...qEnvelope } = fitted;
    assert.ok(Buffer.byteLength(JSON.stringify(qEnvelope)) <= 2000);
    assert.equal(fitted.question.options.length + (fitted.question.optionsOmitted ?? 0), options.length);
    assert.deepEqual(splitRawArgumentString(fitted.next), ["fugato", "answer", id, "--question", question.id]);
    assert.equal(question.options.length, options.length, "fitting leaves the full options intact");
  }
  const astral = "a".repeat(7999) + "😀";
  const unicode = directReport({ status: "completed", jobId: id, summary: astral });
  assert.equal(unicode.summary, astral.slice(0, 7999));
  assert.equal(unicode.summaryTruncated, true);
  assert.equal(fullReport({ status: "completed", jobId: id, summary: astral }, { ...record, result: { ...result, structured: { ...structured, summary: astral } } }).summary, unicode.summary);

  const errorReport = buildWorkerReport({ status: 0, rawOutput: "Completed.", error: "Runtime error." });
  assert.equal(errorReport.status, "blocked");
  assert.equal(errorReport.blockers[0].code, "error");
  const recoveryCommand = "fugato status predecessor --json";
  const busy = directReport({ status: "blocked", jobId: id, blockers: [{ code: "thread_busy", message: "Active predecessor.", recoveryCommand }] });
  assert.equal(busy.blockers[0].recoveryCommand, recoveryCommand);
  assert.equal(busy.next, recoveryCommand);
  assert.equal(directReport({ status: "blocked", jobId: id, blockers: [{ code: "thread_busy", cancelCommand: "fugato cancel original" }] }).next, null);

  // Legacy blocker without predecessorJobId drops overlong cancelCommand in compact while keeping it in details.
  const hugeWorkspace = path.join(cwd, "w".repeat(1500), "w".repeat(1500));
  const legacyBusy = { status: "blocked", jobId: id, blockers: [{ code: "thread_busy", message: "Active predecessor.",
    cancelCommand: `fugato cancel pred --cwd '${hugeWorkspace}'`, recoveryCommand: `fugato status pred --cwd '${hugeWorkspace}' --json` }] };
  const legacyJob = { id, workspaceRoot: hugeWorkspace, request: { cwd: hugeWorkspace }, status: "blocked", report: legacyBusy };
  const legacyCompact = directReport(legacyBusy, legacyJob);
  assert.equal(Object.hasOwn(legacyCompact.blockers[0], "cancelCommand"), false);
  assert.equal(fullReport(legacyBusy, legacyJob).blockers[0].cancelCommand, legacyBusy.blockers[0].cancelCommand);

  for (const fields of [
    { app: "com.apple.TextEdit" }, { app: "Fixture  App", sessionId: "Fixture  Session" },
    { tab_id: "123", session_id: "00000000-0000-0000-0000-000000000001" },
    { app: "字".repeat(1000), tabId: "😀".repeat(1000), sessionId: "s".repeat(1000) }
  ]) {
    const parsedFields = parseStructuredReport(JSON.stringify({ status: "blocked", summary: "Blocked.", blockers: [{ code: "fixture", message: "字".repeat(1000), ...fields }] }));
    const projected = directReport(buildWorkerReport({ status: 0, structured: parsedFields }, { jobId: id }));
    const { summary: _fs, ...fieldEnvelope } = projected;
    assert.ok(Buffer.byteLength(JSON.stringify(fieldEnvelope)) <= 2000);
    for (const key of ["app", "tabId", "sessionId"]) {
      const value = parsedFields.blockers[0][key];
      if (value && value.length <= 240) assert.equal(projected.blockers[0][key], value);
      if (value) assert.ok(projected.blockers[0][key].length <= 240);
    }
  }

  // Recovery commands must fit even when shell quoting expands a real cwd.
  let longCwd = cwd;
  while (longCwd.length < 935) longCwd = path.join(longCwd, "w".repeat(Math.min(70, 936 - longCwd.length)));
  const quotedCwd = path.join(cwd, ...Array(10).fill("q" + "'".repeat(40)));
  for (const [i, workspace] of [path.join(cwd, "short"), longCwd, quotedCwd].entries()) {
    for (const code of ["context_window_exceeded", "provider_refused"]) {
      const jobId = `recovery-${i}-${code}`;
      const outcome = { status: "blocked", jobId, blockers: [{ code, message: "Fixture" }] };
      const projected = directReport(outcome, { id: jobId, jobClass: "task", workspaceRoot: workspace, request: { cwd: workspace }, status: "blocked" });
      const { summary: _rs, ...rEnvelope } = projected;
      assert.equal(isC2Report(projected), true);
      assert.ok(Buffer.byteLength(JSON.stringify(rEnvelope)) <= 2000);
      assert.equal(projected.next === null, workspace === quotedCwd);
      if (projected.next !== null) assert.deepEqual(splitRawArgumentString(projected.next), ["fugato", "task", "--fresh", "--cwd", workspace]);
    }
    if (workspace !== quotedCwd) {
      fs.mkdirSync(workspace, { recursive: true });
      const jobId = `recovery-${i}-answer`;
      const pendingQuestion = { id: "current", text: "Continue?", options: [], expiresAt: Date.now() + 60000 };
      const ansRecord = { id: jobId, jobClass: "task", workspaceRoot: workspace, request: { cwd: workspace }, createdAt, status: "running", pid: process.pid, pendingQuestion };
      const file = writeJobFile(workspace, jobId, ansRecord); upsertJob(workspace, ansRecord);
      const ansCompact = json(run(process.execPath, [script, "answer", jobId, "--question", "stale", "--direct", "--quiet"], { cwd }), 1);
      const { summary: _as, ...aEnvelope } = ansCompact;
      assert.equal(isC2Report(ansCompact), true);
      assert.ok(Buffer.byteLength(JSON.stringify(aEnvelope)) <= 2000);
      assert.equal(ansCompact.next === null, workspace === longCwd);
      if (ansCompact.next !== null) assert.deepEqual(splitRawArgumentString(ansCompact.next), splitRawArgumentString(ansCompact.details).slice(0, -1));
      assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).pendingQuestion, pendingQuestion);
    }
  }
});

test("direct tasks preserve lease precedence, input forms, run settings and continuation inheritance", () => {
  const f = fixture("review-ok"); f.env.CODEX_COMPANION_LEASE_SEC = "27";
  const promptFile = path.join(f.repo, "prompt.txt"); fs.writeFileSync(promptFile, "fixture from prompt file");
  const firstOutput = f.call("task", "--direct", "--quiet", "--fresh", "--prompt-file", promptFile, "--model", "spark", "--effort", "high", "--fast", "--write", "--sandbox", "workspace-write", "--approve-browser-origin", "https://example.com", "--approve-computer-app", "com.apple.TextEdit", "--owner", "explicit-owner", "--question-timeout-sec", "42", "--cwd", f.repo);
  const first = direct(firstOutput);
  assert.equal(directLines(firstOutput.stdout).length, 1, "task --direct --quiet prints just its JSON");
  const observed = f.call("wait", first.jobId, "--direct");
  assert.deepEqual(direct(observed), first);
  assert.equal(`${directLines(observed.stdout).at(-1)}\n`, firstOutput.stdout, "quiet and streaming task payloads are byte-identical for the same job");
  const firstDetails = json(f.call("result", first.jobId, "--details"));
  assert.ok(AGENT_NAMES.includes(first.worker));
  assert.equal(job(f, first.jobId).agentName, first.worker);
  assert.equal(job(f, first.jobId).leaseSec, 27); assert.equal(firstDetails.ownerId, "explicit-owner");
  assert.equal(firstDetails.model, "gpt-5.3-codex-spark"); assert.equal(firstDetails.effort, "high"); assert.equal(firstDetails.serviceTier, "priority");
  assert.equal(job(f, first.jobId).questionTimeoutSec, 42);
  assert.match(f.state().lastTurnStart.prompt, /fixture from prompt file/);
  const continued = direct(run(process.execPath, [script, "task", "--continue", first.jobId, "--direct", "--report", "--lease-sec", "39"], { cwd: f.repo, env: f.env, input: "fixture from stdin" }));
  assert.equal(job(f, continued.jobId).leaseSec, 39); const continuedDetails = json(f.call("result", continued.jobId, "--details"));
  assert.equal(continuedDetails.threadId, firstDetails.threadId);
  for (const key of ["agentName", "sandbox", "model", "effort", "serviceTier", "approvedBrowserOrigins", "approvedComputerApps"]) assert.deepEqual(continuedDetails[key], firstDetails[key], key);
  assert.match(f.state().lastTurnStart.prompt, /fixture from stdin/);
  const threaded = direct(f.call("task", "--direct", "--thread", firstDetails.threadId, "--normal", "fixture next turn"));
  assert.equal(threaded.worker, first.worker);
  assert.equal(job(f, threaded.jobId).agentName, first.worker);
  const threadedDetails = json(f.call("result", threaded.jobId, "--details"));
  assert.equal(threadedDetails.threadId, firstDetails.threadId); assert.equal(threadedDetails.serviceTier, null);

  const mutate = fn => {
    const previous = process.env.CODEX_COMPANION_HOME;
    process.env.CODEX_COMPANION_HOME = f.env.CODEX_COMPANION_HOME;
    try { fn(); return listJobs(f.repo); } finally { process.env.CODEX_COMPANION_HOME = previous; }
  };
  const older = direct(f.call("task", "--fresh", "--direct", "--sandbox", "danger-full-access", "--effort", "high", "fixture"));
  const anchor = direct(f.call("task", "--to", older.worker, "--direct", "--sandbox", "read-only", "--effort", "low", "--dispatch-nonce", "retained-dispatch", "fixture"));
  const threadId = storedFixtureJob(f, anchor.jobId).threadId;
  mutate(() => updateJob(f.repo, older.jobId, () => ({ activityCursors: { observer: 1 } })));
  const indexed = mutate(() => updateState(f.repo, state => state.jobs.push(...Array.from({ length: 55 }, (_, i) => ({
    id: `filler-${i}`, threadId: `filler-thread-${i}`, status: "completed", jobClass: "task", result: { turnEnded: true },
    sessionId: "fixture-session", createdAt: new Date(Date.now() + i + 1).toISOString(), updatedAt: new Date(Date.now() + i + 1).toISOString()
  })))));
  assert.ok(indexed.some(record => record.id === anchor.jobId));
  const visible = json(f.call("status", "--all", "--json"));
  assert.equal(visible.recent.length + 1, 50);
  assert.ok(!visible.recent.some(record => record.id === anchor.jobId));
  mutate(() => updateState(f.repo, state => state.jobs.push({ id: "foreign-nonce", threadId: "foreign-thread", jobClass: "task",
    sessionId: "another-session", dispatchNonce: "retained-dispatch", status: "completed", result: { turnEnded: true }, createdAt: new Date().toISOString() })));
  const nonce = json(f.call("status", "--all", "--json", "--dispatch-nonce", "retained-dispatch"));
  assert.deepEqual([...nonce.running, nonce.latestFinished, ...nonce.recent].filter(Boolean).map(record => record.id), [anchor.jobId]);
  const resumed = direct(f.call("task", "--thread", threadId, "--direct", "fixture"));
  const settings = storedFixtureJob(f, resumed.jobId).request;
  assert.deepEqual([settings.sandbox, settings.effort], ["read-only", "low"]);
  mutate(() => updateState(f.repo, state => { state.jobs = state.jobs.filter(entry => entry.threadId !== threadId); }));
  const turns = f.state().nextTurnId;
  const unknown = direct(f.call("task", "--thread", threadId, "--direct", "fixture"), 2);
  assert.equal(unknown.blockers[0].code, "thread_settings_unknown");
  assert.equal(f.state().nextTurnId, turns);
  assert.equal(direct(f.call("task", "--thread", threadId, "--sandbox", "read-only", "--direct", "fixture")).status, "completed");

  const initial = direct(f.call("task", "--fresh", "--direct", "--sandbox", "read-only", "--model", "gpt-5.4", "--effort", "low", "--fast", "fixture"));
  const resumedThread = storedFixtureJob(f, initial.jobId).threadId;
  for (const flag of ["--resume", "--resume-last"]) {
    const follow = direct(f.call("task", flag, "--direct", "fixture"));
    const record = storedFixtureJob(f, follow.jobId);
    assert.equal(record.threadId, resumedThread);
    assert.deepEqual([record.request.sandbox, record.request.model, record.request.effort, record.request.serviceTier], ["read-only", "gpt-5.4", "low", "priority"]);
    assert.equal(f.state().lastTurnStart.sandboxPolicy.type, "readOnly");
  }
  mutate(() => updateState(f.repo, state => { state.jobs = [{ id: "unknown-resume", jobClass: "task", status: "completed",
    sessionId: "fixture-session", threadId: resumedThread, result: { turnEnded: true }, createdAt: new Date().toISOString() }]; }));
  const beforeUnknown = f.state().nextTurnId;
  for (const flag of ["--resume", "--resume-last"]) {
    assert.equal(direct(f.call("task", flag, "--direct", "fixture"), 2).blockers[0].code, "thread_settings_unknown");
  }
  assert.equal(f.state().nextTurnId, beforeUnknown);
  assert.equal(direct(f.call("task", "--resume-last", "--sandbox", "read-only", "--direct", "fixture")).status, "completed");
});
