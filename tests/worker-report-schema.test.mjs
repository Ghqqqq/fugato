import fs from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";
import { buildWorkerReport, classifyWorkerOutcome, classifyBrowserBlocker, parseStructuredReport } from "../plugins/codex/scripts/lib/worker-report.mjs";
import { classifyCodexError, classifyKnownBlockers, normalizeCodexErrorInfo, toolCallBlockers } from "../plugins/codex/scripts/lib/blockers.mjs";
import { workerReportHarness } from "./fake-codex-fixture.mjs";
import { splitRawArgumentString } from "../plugins/codex/scripts/lib/args.mjs";
import { directReport, fullReport } from "../plugins/codex/scripts/lib/job-runtime.mjs";
import { isC2Report } from "../plugins/codex/scripts/lib/report-delivery.mjs";

const {
  fixture, storedFixtureJob, switchingFixture, directJson, checkDecisionReport
} = await workerReportHarness();

test("stale browser claims have a distinct blocker and compact report budgets origin grants within 60 lines", () => {
  const text = "Tab 123 is already part of browser session 00000000-0000-0000-0000-000000000001";
  const report = buildWorkerReport({ status: 0, rawOutput: text });
  assert.equal(report.status, "blocked");
  assert.deepEqual(report.browserBlocker, { kind: "stale_browser_tab_claim", tabId: "123", sessionId: "00000000-0000-0000-0000-000000000001" });
  assert.equal(report.blockers[0].code, "stale_browser_tab_claim");
  assert.equal(report.blockers[0].sessionId, "00000000-0000-0000-0000-000000000001");
  assert.equal(report.blockers[0].tabId, "123");
  assert.equal(buildWorkerReport({ status: 1, error: text }).browserBlocker.kind, "stale_browser_tab_claim");
  assert.equal(classifyBrowserBlocker("a tab is already part of another session"), null);
  assert.equal(classifyBrowserBlocker("Tab 123 is already part of browser session malformed"), null);

  const budgeted = buildWorkerReport({
    status: 0, rawOutput: `${text}\nAssumptions\nPending decision\nMore findings\nOther findings`,
    touchedFiles: Array(40).fill("changed.js"), preExistingChanges: Array(30).fill("dirty.js"),
    commandExecutions: Array(10).fill({ command: "node --test", exitCode: 0, status: "completed" }),
    approvedBrowserOrigins: Array.from({ length: 10 }, (_, i) => `https://fixture${i}.example`)
  });
  assert.equal(budgeted.approvedBrowserOriginsOmitted, 7);
  assert.equal(budgeted.preExistingChangesOmitted, 27);
  assert.equal(budgeted.touchedFiles.length + budgeted.touchedFilesOmitted, 40);
  assert.equal(budgeted.browserBlocker.sessionId, "00000000-0000-0000-0000-000000000001");
  assert.ok(`${JSON.stringify(budgeted, null, 2)}\n`.split("\n").length <= 60);
});

test("compact worker report is bounded, separates claims and preserves full output", () => {
  const f = fixture("verbose-task");
  const response = f.call("task", "--fresh", "--report", "--json", "investigate");
  assert.equal(response.status, 0, response.stderr);
  const report = JSON.parse(response.stdout);
  assert.equal(report.status, "completed");
  assert.ok(response.stdout.split("\n").length <= 60);
  assert.equal(fs.readFileSync(report.rawOutputFile, "utf8").split("\n").length, 300);
  assert.ok(JSON.parse(fs.readFileSync(report.resultFile)).rawOutput.includes("Finding 299"));
  const restored = f.call("result", report.jobId, "--report", "--json");
  assert.equal(restored.status, 0, restored.stderr);
  assert.equal(JSON.parse(restored.stdout).summary, fs.readFileSync(report.rawOutputFile, "utf8").trim().slice(0, 8000));
  const legacy = JSON.parse(f.call("result", report.jobId, "--json").stdout);
  assert.deepEqual(legacy.storedJob.report, report);
  assert.ok(legacy.storedJob.result.rawOutput.includes("Finding 299"));
  assert.equal(f.state().nextTurnId, 2);
});

test("a --report worker runs with the worker-report schema and the parent reads the declared report", () => {
  const f = fixture("review-ok");
  const response = f.call("task", "--report", "--json", "implement safely");
  assert.equal(response.status, 0, response.stderr);
  const report = JSON.parse(response.stdout);
  const schema = f.state().lastTurnStart.outputSchema;
  assert.deepEqual(Object.keys(schema.properties).sort(), ["assumptions", "blockers", "key_findings", "question", "status", "summary", "verification"]);
  assert.equal(schema.additionalProperties, false, "strict structured output requires a closed object");
  assert.deepEqual(schema.required.sort(), Object.keys(schema.properties).sort(), "strict structured output requires every property");
  assert.equal(report.status, "completed");
  assert.equal(report.reportFormat, "structured");
  assert.deepEqual(report.keyFindings, ["Fixture finding one", "Fixture finding two"]);
  assert.deepEqual(report.assumptions, ["Fixture assumption"]);
  assert.deepEqual(report.claimedVerification, ["fixture check: passed"]);
  // The summary is the prose the parent reads; the raw output file holds it, not the JSON envelope.
  assert.equal(fs.readFileSync(report.rawOutputFile, "utf8"), "Handled the requested task.\nTask prompt accepted.");
  const stored = JSON.parse(fs.readFileSync(report.resultFile, "utf8"));
  assert.equal(stored.rawOutput, "Handled the requested task.\nTask prompt accepted.");
  assert.equal(stored.structured.status, "completed");
  checkDecisionReport(f, f.call("wait", report.jobId, "--direct"), "completed", 0);
  // A task without --report (stop-gate hook, plain rescue) keeps prose output and no schema.
  const plain = f.call("task", "--json", "implement safely");
  assert.equal(plain.status, 0, plain.stderr);
  assert.equal(f.state().lastTurnStart.outputSchema, null);
  assert.equal(JSON.parse(plain.stdout).rawOutput, "Handled the requested task.\nTask prompt accepted.");
});

test("declared blockers override completed while failures and essential questions retain their outcomes", () => {
  const f = fixture("structured-blocked");
  const response = f.call("task", "--direct", "install the dependency");
  assert.equal(response.status, 2, response.stderr);
  const report = directJson(response), details = directJson(f.call("result", report.jobId, "--details"));
  assert.equal(report.status, "blocked"); assert.equal(details.declaredStatus, "blocked");
  checkDecisionReport(f, response, "blocked", 2);
  assert.deepEqual(report.blockers, [{ code: "missing_dependency", message: "fixture-dep is not installed" }]);
  assert.equal(JSON.parse(f.call("status", report.jobId, "--json").stdout).job.status, "blocked");

  const saved = storedFixtureJob(f, report.jobId), payload = saved.result;
  assert.equal(buildWorkerReport({ ...payload, status: 1 }).status, "failed");
  for (const declaredStatus of ["blocked", "completed"]) {
    const withBlockers = buildWorkerReport({ ...payload, structured: { ...payload.structured, status: declaredStatus } });
    assert.equal(withBlockers.status, "blocked"); assert.equal(withBlockers.declaredStatus, declaredStatus);
    const essential = buildWorkerReport({ ...payload, structured: { ...payload.structured, status: declaredStatus, blockers: [], question: "Which branch?" } });
    assert.equal(essential.status, "needs_input"); assert.equal(essential.declaredStatus, declaredStatus);
    assert.equal(essential.question, "Which branch?");
  }

  // Older stored reports claiming completed with blockers or questions re-project to exit 2.
  const { declaredStatus: _old, ...oldReport } = saved.report;
  const legacyBlocked = { ...saved, status: "completed", report: { ...oldReport, status: "completed" },
    result: { ...payload, structured: { ...payload.structured, status: "completed" } } };
  assert.equal(directReport(legacyBlocked.report, legacyBlocked).status, "blocked");
  assert.equal(fullReport(legacyBlocked.report, legacyBlocked).declaredStatus, "completed");
  storedFixtureJob(f, report.jobId, { status: "completed", report: legacyBlocked.report, result: legacyBlocked.result });
  const observedBlocked = f.call("result", report.jobId);
  assert.equal(observedBlocked.status, 2);
  assert.equal(directJson(observedBlocked).status, "blocked", "older stored reports cannot claim completed with blockers");

  const question = "Which branch should receive the legacy fix?";
  const legacyQuestion = { ...saved, report: { ...oldReport, status: "completed", blockers: [] },
    result: { ...payload, structured: { ...payload.structured, status: "completed", blockers: [], question } } };
  for (const projected of [directReport(legacyQuestion.report, legacyQuestion), fullReport(legacyQuestion.report, legacyQuestion)]) {
    assert.equal(projected.status, "needs_input");
    assert.equal(typeof projected.question === "string" ? projected.question : projected.question.text, question);
  }
});

test("parseStructuredReport accepts the schema object or a trailing json block and rejects prose", () => {
  const object = { status: "needs_input", summary: "Need the target branch.", key_findings: [], assumptions: ["x"], verification: [], blockers: [], question: "Which branch should receive the fix?" };
  const parsed = parseStructuredReport(JSON.stringify(object));
  assert.equal(parsed.status, "needs_input");
  assert.equal(parsed.question, "Which branch should receive the fix?");
  const fenced = parseStructuredReport(`Done.\n\n\`\`\`json\n${JSON.stringify({ ...object, status: "completed", question: null })}\n\`\`\``);
  assert.equal(fenced.status, "completed");
  assert.equal(fenced.question, null);
  assert.equal(parseStructuredReport("Implemented the fix. Tests passed."), null);
  assert.equal(parseStructuredReport(JSON.stringify({ status: "done", summary: "x" })), null, "unknown status is not a report");
  assert.equal(parseStructuredReport(JSON.stringify({ verdict: "approve", summary: "x" })), null);

  // Domain statuses and descriptions of blocked requests are report content,
  // not worker outcomes. Keep the schema-less interpretation unchanged.
  for (const [summary, proseStatus] of [
    ["Fixed the filter: orders with status: pending are now hidden. Tests pass.", "needs_input"],
    ['Done. The API now returns status="running" while the export is in progress.', "needs_input"],
    ["Blocked unauthorized requests and verified the regression tests passed.", "blocked"],
    ["Fixed the Debugger unattached warning; work remains in an unrelated backlog.", "blocked"]
  ]) {
    const structured = { ...parsed, status: "completed", summary, question: null };
    const report = buildWorkerReport({ status: 0, rawOutput: summary, structured }, { jobId: "schema-unit" });
    const job = { id: "schema-unit", workspaceRoot: process.cwd(), status: report.status, result: { status: 0, rawOutput: summary, structured }, report };
    assert.equal(report.status, "completed");
    assert.equal(directReport(report, job).status, "completed");
    assert.equal(directReport(report, job).blockers?.length ?? 0, 0);
    assert.equal(fullReport(report, job).status, "completed");
    assert.equal(classifyWorkerOutcome(summary), proseStatus);
  }
  const completed = { ...parsed, status: "completed", summary: "Fixed the message that incorrectly said work remains.", question: null };
  assert.equal(buildWorkerReport({ status: 0, rawOutput: completed.summary, structured: completed }).status, "completed");
  assert.equal(classifyWorkerOutcome(completed.summary), "needs_input");
  // Declared completed with a plan-only summary is still needs_input; declared needs_input carries its question.
  const plan = "I'll start by inspecting the repository and then implement the change.";
  const over = buildWorkerReport({ status: 0, rawOutput: plan, structured: { ...parsed, status: "completed", summary: plan, question: null } });
  assert.equal(over.status, "needs_input");
  const asks = buildWorkerReport({ status: 0, rawOutput: object.summary, structured: parsed });
  assert.equal(asks.status, "needs_input");
  assert.equal(asks.question, "Which branch should receive the fix?");
  assert.equal(asks.blockers[0].code, "needs_input");
  // A captured runtime refusal outranks a declared completed.
  const captured = buildWorkerReport({ status: 0, rawOutput: "Done.", structured: { ...parsed, status: "completed", summary: "Done.", question: null }, blockers: [{ code: "computer_use_app_not_approved", app: "com.google.Chrome" }] });
  assert.equal(captured.status, "blocked");
  const runtimeError = buildWorkerReport({ status: 0, rawOutput: "Done.", structured: completed, error: "Debugger unattached" });
  assert.equal(runtimeError.status, "blocked");
  assert.equal(runtimeError.blockers[0].code, "browser_tab_debugger_unattached");
  // Declared blocked without entries names the summary.
  const bare = buildWorkerReport({ status: 0, rawOutput: "Blocked by the firewall.", structured: { ...parsed, status: "blocked", summary: "Blocked by the firewall.", question: null } });
  assert.deepEqual(bare.blockers, [{ code: "reported_blocked", message: "Blocked by the firewall." }]);
  // Only a whole report or a final report fence can replace the worker message.
  const sampleFence = "```json\n" + JSON.stringify({ status: "completed", summary: "Example only.", blockers: [], question: null }) + "\n```";
  const embedded = `${sampleFence}\n\nWhich workspace should I use?`;
  assert.equal(parseStructuredReport(embedded), null);
  const embeddedFallback = buildWorkerReport({ status: 0, rawOutput: embedded });
  assert.equal(embeddedFallback.status, "needs_input");
  assert.match(embeddedFallback.question, /Which workspace/);
  assert.equal(parseStructuredReport(`${sampleFence}\n\nActual result\n\n\`\`\`json\n${JSON.stringify({ status: "completed", summary: "Finished.", blockers: [], question: null })}\n\`\`\``).summary, "Finished.");
});

test("successful MCP content cannot block a completed report or enter its blocker record", () => {
  const text = "Manual excerpt: Debugger unattached. Tab 123 was closed. Private document sentence.";
  const item = { type: "mcpToolCall", status: "completed", server: "documents",
    error: { message: text }, result: { isError: false, content: [{ type: "text", text }], structuredContent: { error: text } } };
  const blockers = toolCallBlockers(item);
  assert.equal(buildWorkerReport({ status: 0, structured: parseStructuredReport(JSON.stringify({ status: "completed", summary: "Finished.", blockers: [], question: null })), blockers }).status, "completed");
  assert.deepEqual(blockers, []);
  const [resultError] = toolCallBlockers({ ...item, result: { ...item.result, isError: true } });
  assert.deepEqual([resultError.code, resultError.tabId, resultError.message], ["browser_tab_debugger_unattached", "123", "Debugger unattached"]);
  assert.doesNotMatch(JSON.stringify(resultError), /Manual excerpt|Private document sentence/);
  for (const failed of [{ ...item, status: "failed" }, { ...item, runtimeError: true }]) {
    const [record] = toolCallBlockers(failed);
    assert.deepEqual([record.tabId, record.code], ["123", "browser_tab_debugger_unattached"]);
    assert.doesNotMatch(JSON.stringify(record), /Manual excerpt|Private document sentence/);
  }
});

test("question-only is needs_input, not success", () => {
  const f = fixture("question-only");
  const response = f.call("task", "--report", "--json", "implement safely");
  assert.equal(response.status, 2, response.stderr);
  const report = JSON.parse(response.stdout);
  assert.equal(report.status, "needs_input");
  assert.ok(report.question);
  assert.equal(JSON.parse(f.call("status", report.jobId, "--json").stdout).job.status, "needs_input");
  assert.equal(f.call("result", report.jobId, "--report", "--json").status, 2);
  assert.equal(f.state().nextTurnId, 2);
  checkDecisionReport(f, f.call("wait", report.jobId, "--direct"), "needs_input", 2);
});

test("question detection keeps delivered findings with an optional follow-up complete", () => {
  assert.equal(classifyWorkerOutcome("Implemented the fix. Tests passed. Would you like details?"), "completed");
  assert.equal(classifyWorkerOutcome("Status: needs_input\nWhich target?"), "needs_input");
  assert.equal(classifyWorkerOutcome("请确认要使用哪个数据库？"), "needs_input");
  assert.equal(classifyWorkerOutcome("Which files should be changed?"), "needs_input");
  assert.equal(classifyWorkerOutcome("Please confirm whether tests passed."), "needs_input");
  assert.equal(classifyWorkerOutcome("I will implement the changes once tests have passed."), "needs_input");
  assert.equal(classifyWorkerOutcome("", 1), "failed");
  const report = buildWorkerReport({ status: 0, rawOutput: "Fixed issue", touchedFiles: Array(40).fill("a.js"), commandExecutions: [{ command: "node --test", exitCode: 1, status: "failed" }] });
  assert.equal(report.touchedFiles.length + report.touchedFilesOmitted, 40);
});

test("runtime refusals and declared blocks retain typed blockers and their status precedence", () => {
  const rawOutput = [
    "**Blocked before native capture.** No new screenshots were taken.",
    "- `cua.getApp(\"Google Chrome\")` failed: `Computer Use was not approved to use Google Chrome`.",
    "| Tab | Session | Result |", "| --- | --- | --- |",
    "| `128187414` | `codex-readme-shots` | Could not close: `Debugger unattached`. May require manual closure. |",
    "The first tab failed inspection, rebinding, and close operations with `Debugger unattached`.",
    "Assumptions", "None beyond the above."
  ].join("\n");
  const report = buildWorkerReport({ status: 0, rawOutput, approvedComputerApps: ["com.google.Chrome"], touchedFiles: Array(40).fill("changed.js"), preExistingChanges: Array(30).fill("dirty.js"), commandExecutions: Array(10).fill({ command: "node --test", exitCode: 0, status: "completed" }), approvedBrowserOrigins: Array.from({ length: 10 }, (_, i) => `https://fixture${i}.example`) });
  assert.equal(report.status, "blocked");
  assert.deepEqual(report.approvedComputerApps, ["com.google.Chrome"]);
  assert.deepEqual(report.blockers.map(b => b.code), ["computer_use_app_not_approved", "browser_tab_debugger_unattached"]);
  assert.equal(report.blockers[0].app, "Google Chrome");
  assert.deepEqual([report.blockers[1].tabId, report.blockers[1].sessionId, report.blockers[1].closed], ["128187414", "codex-readme-shots", false]);
  assert.equal(report.blockersOmitted, 1, "the declared block is counted when the budget drops it");
  assert.ok(`${JSON.stringify(report, null, 2)}\n`.split("\n").length <= 60);
  const declared = buildWorkerReport({ status: 0, rawOutput: "Blocked: the review cannot proceed without the design file.\nDetails follow." });
  assert.equal(declared.status, "blocked");
  assert.deepEqual(declared.blockers, [{ code: "reported_blocked", message: "Blocked: the review cannot proceed without the design file." }]);
  assert.equal(buildWorkerReport({ status: 0, rawOutput: "Status: blocked\nWaiting on credentials." }).status, "blocked");
  // Captured runtime blockers make a turn blocked even when the final answer claims success.
  const captured = buildWorkerReport({ status: 0, rawOutput: "Done, screenshots attached.", blockers: [{ code: "computer_use_app_not_approved", app: "com.google.Chrome", message: "Computer Use elicitation for com.google.Chrome cancelled (no-flag)" }] });
  assert.equal(captured.status, "blocked");
  assert.equal(captured.blockers[0].app, "com.google.Chrome");
  assert.equal(classifyWorkerOutcome("Computer Use is blocked from using the app 'com.evil.App' by your organization's policy."), "blocked");
  assert.equal(classifyWorkerOutcome("Implemented the unblocking fix; tests passed."), "completed");
  assert.equal(buildWorkerReport({ status: 1, error: "Computer Use was not approved to use Google Chrome" }).status, "failed");

  // Table-driven classification, next-command routing and blocker precedence.
  const cyberMessage = "This content was flagged for possible cybersecurity risk. Fixture evidence.";
  const genericMessage = "Synthetic runtime failure evidence.";
  const unitCases = [
    ["cyberPolicy", genericMessage, "provider_refused", ["fugato", "task", "--fresh"]],
    ["usageLimitExceeded", genericMessage, "usage_limit", ["fugato", "task", "--to", "err-job"]],
    ["sessionBudgetExceeded", genericMessage, "usage_limit", ["fugato", "task", "--to", "err-job"]],
    ["contextWindowExceeded", genericMessage, "context_window_exceeded", ["fugato", "task", "--fresh"]],
    ["unauthorized", genericMessage, "auth_required", ["fugato", "setup"]],
    [null, cyberMessage, "provider_refused", ["fugato", "task", "--fresh"]],
    [undefined, cyberMessage, "provider_refused", ["fugato", "task", "--fresh"]],
    ["other", cyberMessage, "error", ["fugato", "task", "--to", "err-job"]],
    ["serverOverloaded", cyberMessage, "error", ["fugato", "task", "--to", "err-job"]],
    [{ httpConnectionFailed: { httpStatusCode: 503 } }, genericMessage, "error", ["fugato", "task", "--to", "err-job"]]
  ];
  for (const [codexErrorInfo, message, code, next] of unitCases) {
    assert.equal(classifyCodexError(codexErrorInfo, message)?.code ?? "error", code);
    const built = buildWorkerReport({ status: 1, error: message, codexErrorInfo: normalizeCodexErrorInfo(codexErrorInfo) }, { jobId: "err-job" });
    const job = { id: "err-job", jobClass: "task", sessionId: "unit-session", agentName: "Ada", threadId: "thr_1", workspaceRoot: process.cwd(), request: { cwd: process.cwd() }, status: built.status, report: built };
    const compact = directReport(built, job, { CODEX_COMPANION_SESSION_ID: "unit-session" });
    assert.equal(compact.status, code === "error" ? "failed" : "blocked");
    assert.equal(compact.blockers[0].code, code);
    assert.deepEqual(splitRawArgumentString(compact.next), next);
    const { summary: _s, ...envelope } = compact;
    assert.ok(Buffer.byteLength(JSON.stringify(envelope)) <= 2000);
    if (compact.status === "blocked") {
      const recoveryCommand = "fugato status predecessor --json";
      const busy = { code: "thread_busy", recoveryCommand };
      assert.equal(directReport({ ...compact, blockers: [...compact.blockers, busy] }, job).next, recoveryCommand);
      assert.equal(directReport({ ...compact, blockers: [{ ...busy, answerCommand: "fugato answer predecessor --question q" }, ...compact.blockers] }, job).next,
        "fugato answer predecessor --question q");
    }
  }
  assert.equal(buildWorkerReport({ status: 1, rawOutput: cyberMessage, error: genericMessage }).status, "failed");
  assert.equal(buildWorkerReport({ status: 1, error: "A cybersecurity policy refusal." }).status, "failed");

  // E2E turn-error plumbing across exit 2 (direct + notification fallback), exit 1 (explicit other override) and exit 0 (completed with notification).
  const f = switchingFixture();
  const e2eCases = [
    { error: { message: genericMessage, codexErrorInfo: "cyberPolicy" }, code: "provider_refused" },
    { error: { message: genericMessage }, notification: { message: "Earlier error evidence.", codexErrorInfo: "cyberPolicy" }, code: "provider_refused" },
    { error: { message: cyberMessage, codexErrorInfo: "other" }, notification: { message: genericMessage, codexErrorInfo: "cyberPolicy" }, code: "error" },
    { notification: { message: genericMessage, codexErrorInfo: "cyberPolicy" }, status: "completed", code: null }
  ];
  for (const [index, spec] of e2eCases.entries()) {
    f.select(`turn-error:${JSON.stringify(spec)}`);
    const response = f.call("task", "--fresh", "--direct", "--sandbox", "read-only", "Check fixture outcome.");
    const compactResponse = f.call("result", directJson(response).jobId);
    const compact = directJson(compactResponse);
    const exit = spec.code === null ? 0 : spec.code === "error" ? 1 : 2;
    const status = spec.code === null ? "completed" : spec.code === "error" ? "failed" : "blocked";
    assert.equal(response.status, exit, JSON.stringify(spec));
    assert.equal(compactResponse.status, exit, JSON.stringify(spec));
    assert.equal(compact.status, status);
    assert.equal(compact.blockers?.[0]?.code ?? null, spec.code);
    const expectedNext = spec.code === null ? null : spec.code === "provider_refused" ? ["fugato", "task", "--fresh"] : ["fugato", "task", "--to", compact.worker];
    assert.deepEqual(compact.next === null ? null : splitRawArgumentString(compact.next), expectedNext);
    const detailsResponse = f.call("result", compact.jobId, "--details");
    const details = directJson(detailsResponse);
    assert.equal(detailsResponse.status, exit);
    assert.equal(details.exitCode, exit);
    const stored = JSON.parse(fs.readFileSync(details.resultFile, "utf8"));
    assert.equal(stored.status, spec.status === "completed" ? 0 : 1, "the runtime status stays separate from the report exit code");
    assert.equal(stored.codexErrorInfo ?? null, spec.error?.codexErrorInfo ?? spec.notification?.codexErrorInfo ?? null);
    if (exit === 2) {
      assert.equal(details.error, stored.error);
      assert.ok(compact.blockers[0].message);
    }
    assert.equal(f.state().nextTurnId, index + 2, "classification must not replay the turn");
  }

  // Negative and contradictory tab cleanup evidence survives compact reporting.
  for (const [diagnostic, expected] of [["Tab 123 was not closed.", false], ["Tab 123 was closed.", true],
    ["Tab 123 could not be closed.", false], ["Tab 123 was not closed. Tab 123 was closed successfully.", undefined],
    ["Tab 123 was inspected. Another window was closed.", undefined], ["Tab 123 was closed, but tab 456 was not closed.", true]]) {
    const compact = directReport(buildWorkerReport({ status: 0, blockers: classifyKnownBlockers(`Debugger unattached. ${diagnostic}`) }, { jobId: "cleanup" }));
    assert.deepEqual([compact.blockers[0].tabId, compact.blockers[0].closed], ["123", expected], diagnostic);
  }
  // Compact and details reports deduplicate runtime and structured blockers before counting omissions.
  const runtimeBlocker = { code: "computer_use_app_not_approved", app: "Example", message: "Refusal" };
  const missingBlocker = { code: "missing_dependency", message: "Tooling unavailable" };
  const mergedResult = { status: 0, blockers: [runtimeBlocker], structured: parseStructuredReport(JSON.stringify({ status: "blocked", summary: "Blocked.", blockers: [missingBlocker, runtimeBlocker], question: null })) };
  assert.deepEqual(buildWorkerReport(mergedResult, { jobId: "merge" }).blockers.map(b => b.code), [runtimeBlocker.code, missingBlocker.code]);
  mergedResult.structured.blockers.push(...Array.from({ length: 4 }, (_, i) => ({ code: `missing_${i}`, message: "Details".repeat(40) })));
  const mergedReport = buildWorkerReport(mergedResult, { jobId: "merge" });
  const mergedCompact = directReport(mergedReport, { result: mergedResult });
  assert.equal(mergedReport.blockers.length + mergedReport.blockersOmitted, 6);
  assert.equal(mergedCompact.blockers.length + mergedCompact.blockersOmitted, 6);
  assert.equal(fullReport(mergedReport, { result: mergedResult }).blockers.length, 6);
  assert.ok(isC2Report(mergedCompact));
});
