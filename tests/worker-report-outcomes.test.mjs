import "./test-environment.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { reportMarkdown, textWidth } from "../plugins/codex/hooks/native-agent.mjs";
import { commandResult, toolActivityItem } from "../plugins/codex/scripts/lib/antigravity.mjs";
import { directReport, envelopeBytes, fullReport, progressSnapshot } from "../plugins/codex/scripts/lib/job-runtime.mjs";
import { actionApprovalOptions, parseActionApprovalAnswer } from "../plugins/codex/scripts/lib/server-requests.mjs";
import { isC2Report } from "../plugins/codex/scripts/lib/report-delivery.mjs";
import { buildWorkerReport, parseStructuredReport } from "../plugins/codex/scripts/lib/worker-report.mjs";
import { workspaceChangeAttribution } from "../plugins/codex/scripts/lib/workspace-changes.mjs";

const run = (command, exitCode, cwd = "/repo", status = exitCode ? "failed" : "completed") =>
  ({ command, exitCode, cwd, status });
const plain = node => typeof node === "string" ? node : node.children.map(plain).join("");
const card = (report, columns = 120, limit = 60) =>
  reportMarkdown({ text: JSON.stringify(report) }, { viewport: { columns } }, limit).children.map(plain);

function project(commandExecutions, claims = [], extra = {}) {
  const structured = parseStructuredReport(JSON.stringify({ status: "completed", summary: "Finished.", verification: claims }));
  const result = { status: 0, rawOutput: structured.summary, structured, commandExecutions, ...extra };
  const job = { id: "task-outcomes", result };
  const payload = buildWorkerReport(result, { jobId: job.id });
  const report = directReport(payload, job);
  assert.ok(isC2Report(report));
  assert.ok(envelopeBytes(report) <= 2000);
  return { report, details: fullReport(payload, job) };
}

test("prose about credentials survives summaries, findings, claims, questions and guidance", () => {
  for (const text of [
    "Added the --token flag to the CLI. All 40 tests pass. Files: a.mjs, b.mjs.",
    "The parser now reads `password: string` from the schema. Remaining risk: none.",
    "token = parser.next(); the loop ends correctly. 12 tests pass.",
    "Requests send an Authorization: header now. Next I fixed the cache.",
    "password: required, token=undefined, --token process.env.TOKEN, --api-key $TOKEN, --access-token <token>.",
    "Basic checks passed. npm_config_prefix and npm_execpath are set. The --token flag is required.",
    "git push -u origin main; sort -u; curl url | sort -u; curl url && git push -u origin main"
  ]) {
    const fields = { summary: text, keyFindings: [text], assumptions: [text], verification: [text], question: text };
    const result = { status: 0, structured: { status: "needs_input", blockers: [], ...fields },
      deniedActions: [{ code: "approval_denied", guidance: text }], notice: text };
    const payload = buildWorkerReport(result);
    const report = directReport(payload, { result });
    assert.equal(report.summary, text);
    assert.equal(report.question.text, text);
    assert.deepEqual(report.checks.claimed, [text]);
    for (const view of [payload, fullReport(payload, { result }), report]) {
      assert.deepEqual(view.keyFindings, [text]);
      assert.deepEqual(view.assumptions, [text]);
      assert.equal(view.deniedActions[0].guidance, text);
      assert.equal(view.notice, text);
    }
  }
});

test("only credential values change in long summaries, quoted and escaped JSON and repeated headers", () => {
  const middle = 'Used --token abcdefghij12, _authToken=npm_short. Authorization: Bearer abcdefghij34. ' +
    'Then curl -u name:pw https://example.org && curl --user "alice:two words" /path. ' +
    'See {"password":"two \\"quoted\\" words","Authorization":"Basic dXNlcjpwYXNz","ok":true} ' +
    String.raw`and {\"_auth\":\"a b\",\"Authorization\":\"Bearer xyz\",\"keep\":42}.`;
  const masked = 'Used --token [REDACTED], _authToken=[REDACTED]. Authorization: Bearer [REDACTED]. ' +
    'Then curl -u name:[REDACTED] https://example.org && curl --user "alice:[REDACTED]" /path. ' +
    'See {"password":"[REDACTED]","Authorization":"Basic [REDACTED]","ok":true} ' +
    String.raw`and {\"_auth\":\"[REDACTED]\",\"Authorization\":\"Bearer [REDACTED]\",\"keep\":42}.`;
  const surround = text => "Before. ".repeat(450) + text + " After.".repeat(550) + " All 40 tests pass.";
  const structured = parseStructuredReport(JSON.stringify({ status: "completed", summary: surround(middle) }));
  const result = { status: 0, structured };
  const payload = buildWorkerReport(result);
  for (const view of [fullReport(payload, { result }), directReport(payload, { result })]) {
    assert.equal(view.summary, surround(masked));
  }
  const secrets = "npm_short ghp_secret github_pat_short sk-secret xoxb-secret xoxc-secret xox-1234 AKIAEXAMPLE eyJabc.def.ghi";
  assert.equal(directReport({ status: "completed", summary: secrets + ". Done." }).summary,
    Array(9).fill("[REDACTED]").join(" ") + ". Done.");
  const text = "Basic dXNlcjpwYXNz. _auth=abCDEf+/ghij==; --token abcdefghijk; passed.";
  assert.equal(directReport({ status: "completed", summary: text }).summary,
    "Basic [REDACTED]. _auth=[REDACTED]; --token abcdefghijk; passed.");
  const quoted = JSON.stringify(JSON.stringify({ password: 'a "quoted" value', ok: true }));
  assert.equal(directReport({ status: "completed", summary: quoted }).summary,
    JSON.stringify(JSON.stringify({ password: "[REDACTED]", ok: true })));
  const mixed = 'See [token=abcdefghij12], curl -u user:"a b" -H "Authorization: Example abcdefghij34". Done.';
  assert.equal(directReport({ status: "completed", summary: mixed }).summary,
    'See [token=[REDACTED]], curl -u user:"[REDACTED]" -H "Authorization: Example [REDACTED]". Done.');
});

test("captured commands mask short explicit values and preserve arguments, placeholders and exit status", () => {
  for (const [command, expected = command] of [
    ["PASSWORD=X tool --password X --token X --token=X _authToken=X --verbose",
      "PASSWORD=[REDACTED] tool --password [REDACTED] --token [REDACTED] --token=[REDACTED] _authToken=[REDACTED] --verbose"],
    ["curl -u name:X -H 'Authorization: Bearer X' https://example.org | sort -u",
      "curl -u name:[REDACTED] -H 'Authorization: Bearer [REDACTED]' https://example.org | sort -u"],
    ['curl --user=user:"pass word" --token=pass\\ word --verbose',
      'curl --user=user:"[REDACTED]" --token=[REDACTED] --verbose'],
    ['tool --token "$TOKEN" --api-key ${X} --access-token <token> PASSWORD=process.env.X'],
    ["git push -u origin main; curl url && sort -u"]
  ]) {
    const { report, details } = project([run(command, 0)]);
    const checks = [expected + ": exit 0, completed"];
    assert.deepEqual(report.checks.ran, checks);
    assert.deepEqual(details.verification, checks);
    const legacy = buildWorkerReport({ status: 0, rawOutput: "Done.", commandExecutions: [run(command, 0)] });
    assert.deepEqual(legacy.verification, checks);
    assert.deepEqual(directReport(legacy).checks.ran, checks);
    assert.equal(toolActivityItem({ kind: "execute", rawInput: { CommandLine: command } }, []).command, expected);
  }
});

test("redaction finishes on 200 KB messages with repeated curl invocations and incomplete quotes", () => {
  const module = new URL("../plugins/codex/scripts/lib/worker-report.mjs", import.meta.url);
  // A node:test timeout cannot interrupt a synchronous regexp.
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { redactDenialCredentials, redactQuestion, buildWorkerReport } from "${module}";
    for (const text of ["curl ".repeat(40000), "token=".repeat(34000), "token=" + "}".repeat(200000),
                        'password="'.repeat(20001), "Authorization: header ".repeat(10000)]) {
      redactDenialCredentials(text);
      redactQuestion(text);
      buildWorkerReport({ status: 0, rawOutput: "Done.", commandExecutions: [{ command: text }] });
    }
  `], { timeout: 5000, encoding: "utf8" });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
});

test("completed structured summaries about starting a program stay completed, plans and waits need input", () => {
  for (const [expected, summaries] of [
    ["completed", ["Starting the agent now works. Tested in two sessions.", "Starting from the root, I verified all 30 packages.",
      "Working on Linux now succeeds.", "Next I verified the fix.", "Let me know if you want more details.", "正在运行的测试已通过。"]],
    ["needs_input", ["I'll start by inspecting the repository and then implement the change.",
      "I have not started yet.", "I'm waiting for your confirmation before proceeding.", "Awaiting your answer.", "我将先检查仓库。"]]
  ]) for (const summary of summaries) {
    const structured = parseStructuredReport(JSON.stringify({ status: "completed", summary }));
    const result = { status: 0, structured, rawOutput: summary };
    const report = buildWorkerReport(result);
    for (const view of [report, fullReport(report, { result }), directReport(report, { result })]) {
      assert.equal(view.status, expected, summary);
      assert.equal(Boolean(view.question), expected === "needs_input", summary);
    }
  }
});

test("pending action approval options survive projection exactly and archived options are redacted", () => {
  const command = "npm run test:sk-demo", options = actionApprovalOptions(command);
  const pending = { kind: "action-approval", id: "q-1", text: command, options, expiresAt: Date.now() + 60000 };
  const job = { id: "task-approval", status: "running", workspaceRoot: process.cwd(), createdAt: new Date().toISOString(),
    request: { backend: "antigravity" }, pendingQuestion: pending };
  const payload = progressSnapshot(job);
  const compact = directReport(payload, job);
  assert.ok(payload.questionMessage.includes(JSON.stringify(options[1])));
  for (const view of [payload, fullReport(payload, job), compact]) {
    assert.deepEqual(view.question.options, options);
    assert.equal(parseActionApprovalAnswer(view.question.options[1], options).decision, "job_grant");
  }
  assert.ok(card({ ...compact, next: "SendMessage to Ada" }).join(" ").includes(options[1]));
  const finished = { ...payload, status: "blocked", questionHistory: [{ ...pending, answer: options[1] }] };
  for (const view of [fullReport(finished), directReport(finished)]) {
    assert.doesNotMatch(JSON.stringify(view), /sk-demo/);
    assert.match(view.question.options[1], /REDACTED/);
  }
  const ordinary = directReport({ ...payload, question: { ...pending, kind: "question" } });
  assert.match(ordinary.question.options[1], /REDACTED/);
});

test("known zero commands survive both views and appear on native cards only beside claims", () => {
  for (const claims of [[], ["manual inspection"]]) {
    const known = project([], claims), unknown = project(undefined, claims);
    for (const view of [known.report, known.details]) assert.equal(view.checks?.total, 0);
    for (const view of [unknown.report, unknown.details]) assert.equal(Object.hasOwn(view.checks ?? {}, "total"), false);
    assert.equal(card(known.report).includes("  checks    0 commands"), claims.length > 0);
    assert.doesNotMatch(card(unknown.report).join("\n"), /0 commands/);
    if (claims.length) assert.ok(card(known.report).includes("  claimed   manual inspection"));
  }
});

test("27-command cards distinguish repaired tests, command omissions and claimed checks", () => {
  const tests = ["npm test", "npm run lint"].map(name => name + " " + "界".repeat(300));
  const commands = [...tests.map(name => run(name, 1)),
    ...Array.from({ length: 23 }, (_, i) => run("cat " + i + "界".repeat(300), 0)), ...tests.map(name => run(name, 0))];
  const { report, details } = project(commands, ["manual inspection"]);
  for (const view of [report, details]) {
    assert.equal(view.checks.total, 27);
    assert.equal(view.checks.failed, 2);
    assert.equal(view.checks.passedLater, 2);
  }
  assert.equal(details.verification.length, 27);
  assert.equal(report.checks.ran.length, 2);
  assert.ok(report.checks.ran.every(value => value.endsWith(": exit 0, completed")));
  assert.equal(report.checks.omitted, 25);
  assert.ok(card(report).includes("  checks    27 commands · 2 failed · 2 passed later · 25 not shown"));
  assert.ok(card(report).includes("  claimed   manual inspection"));

  const other = project(Array.from({ length: 27 }, (_, i) => run("cat " + i + "x".repeat(300), Number(i < 13))),
    Array.from({ length: 503 }, (_, i) => "claim " + i + "y".repeat(300))).report;
  const { ran, claimed, omitted } = other.checks;
  assert.ok(ran.length < 13);
  assert.equal(ran.length + claimed.length + omitted, 530);
  assert.ok(card(other).includes("  checks    27 commands · 13 failed · " + (27 - ran.length) + " not shown"));
  assert.match(card(other).join("\n"), new RegExp("\\+" + (503 - Math.min(claimed.length, 3)) + " more"));
});

test("check outcomes use exact command and cwd, retain the last result and require a final known pass", () => {
  const commands = [run("npm test", 1), run("npm test", 1), run("npm test", 0), run("npm test", 1, "/other"),
    run("npm  test", 1), run("npm run lint", 1), run("npm run lint", null), run("npm run build", 1),
    run("npm run build", 0), run("npm run build", 1), run("check", 1), run("check", 0, "/repo", "failed"),
    run(null, 1), run(null, 0)];
  const { report } = project(commands);
  assert.equal(report.checks.total, commands.length);
  assert.equal(report.checks.failed, 10);
  assert.equal(report.checks.passedLater, 2);
  assert.deepEqual(report.checks.ran, ["npm test: exit 0, completed", "npm test: exit 1, failed", "npm test: exit 1, failed",
    "npm run lint: exit unknown, completed", "npm run build: exit 1, failed", "check: exit 0, failed",
    "command: exit 1, failed", "command: exit 0, completed"]);
  const many = project([run("npm test", 1), run("npm test", 0), run("npm run lint", 0),
    run("npm run build", 0), run("git diff --check", 1), ...Array.from({ length: 501 }, (_, i) => run("cat " + i, 0))]).report;
  assert.deepEqual(many.checks.ran.slice(0, 4), ["npm test: exit 0, completed", "npm run lint: exit 0, completed",
    "npm run build: exit 0, completed", "git diff --check: exit 1, failed"]);
  const mixed = project([run("npm run build", 0), ...Array.from({ length: 100 }, (_, i) => run("cat " + i, 1))]).report;
  assert.equal(mixed.checks.ran[0], "npm run build: exit 0, completed");
  assert.equal(mixed.checks.ran.at(-1), "cat 99: exit 1, failed");
});

test("overlapping writers keep the shared-edit warning next to the paths even on clipped native cards", () => {
  const job = { id: "task-outcomes", workspaceRoot: "/repo", sandbox: "workspace-write", status: "running" };
  const shared = workspaceChangeAttribution(job, [job, { ...job, id: "task-peer" }]);
  const { report } = project([], [], { ...shared, touchedFiles: ["a.js", "b.js", "p".repeat(220)] });
  assert.equal(report.changedFilesNote, shared.changedFilesNote);
  assert.equal(report.changedFilesShared, true);
  for (const [columns, limit] of [[120, 60], [30, 60], [30, 9]]) {
    const rows = card({ ...report, summary: "Long summary. ".repeat(180) }, columns, limit);
    assert.ok(rows.length <= limit && rows.every(row => textWidth(row) <= columns));
    const text = rows.join(" ").replace(/\s+/g, " ");
    assert.match(text, /other workers' edits/);
    assert.match(text, /a\.js · b\.js/);
  }
});

test("Gemini reruns need matching known working directories, including after storage", () => {
  const execute = (cwdFields, exitCode) => commandResult({ kind: "execute", status: exitCode ? "failed" : "completed",
    rawInput: { CommandLine: "npm test", ...cwdFields }, rawOutput: { exitCode } });
  const fail = execute({ Cwd: "/repo/a" }, 1);
  assert.equal(fail.cwd, "/repo/a");
  for (const cwd of ["/repo/b", "", undefined, "a".repeat(4097)]) {
    const later = execute({ cwd }, 0);
    assert.equal(later.cwd, cwd === "/repo/b" ? cwd : undefined);
    const { report } = project([fail, later]);
    assert.equal(report.checks.passedLater, undefined);
    assert.equal(report.checks.ran.length, 2);
  }
  const { report } = project(JSON.parse(JSON.stringify([fail, execute({ cwd: "/repo/a" }, 0)])));
  assert.equal(report.checks.passedLater, 1);
  assert.deepEqual(report.checks.ran, ["npm test: exit 0, completed"]);
});
