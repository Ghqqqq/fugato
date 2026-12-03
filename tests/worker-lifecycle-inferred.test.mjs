import test from 'node:test';
import assert from 'node:assert/strict';
import { lifecycleHarness } from './fake-codex-fixture.mjs';
import { buildWorkerReport } from '../plugins/codex/scripts/lib/worker-report.mjs';
import { directReport } from '../plugins/codex/scripts/lib/job-runtime.mjs';
import { readTomlField } from '../plugins/codex/scripts/lib/setup-config.mjs';
import { unresolvedTask, upsertJob, writeJobFile } from '../plugins/codex/scripts/lib/state.mjs';
import { appendActivity, planActivity } from '../plugins/codex/scripts/lib/activity.mjs';
const {
  fs, path, makeTempDir, resolveStateDir, run, browserOriginSetup, transportSetup, redactActivity, itemActivity, activityReader, formatActivity, readJobFile, resolveSessionMarkersRoot, script, alive, fixture, json, direct, directError, waitUntil, patchJob
} = await lifecycleHarness();

const storedJob = (f, id) => readJobFile(path.join(resolveStateDir(f.repo, f.env), "jobs", `${id}.json`));

test("transport setup is opt-in, merges the hand-written provider, backs up once and is idempotent", () => {
  const dir = makeTempDir(), home = path.join(dir, "isolated"), env = { ...process.env, CODEX_COMPANION_HOME: home };
  fs.mkdirSync(home);
  const file = path.join(home, "config.toml");
  const before = 'model_provider = "openai-http"\n# retained\n[model_providers.openai-http]\nname = "OpenAI HTTP"\nbase_url = "https://chatgpt.com/backend-api/codex"\nwire_api = "responses"\nrequires_openai_auth = true\nsupports_websockets = false\n';
  fs.writeFileSync(file, before);
  assert.deepEqual(transportSetup({ mode: "http", env }).changedFiles, []);
  assert.equal(transportSetup({ env }).transport, "http"); assert.equal(fs.readFileSync(file, "utf8"), before);
  const changed = transportSetup({ mode: "websocket", env });
  assert.equal(changed.backups.length, 1); assert.equal(fs.readFileSync(changed.backups[0], "utf8"), before);
  assert.match(fs.readFileSync(file, "utf8"), /# retained/);
  assert.deepEqual(transportSetup({ mode: "websocket", env }).changedFiles, []);
  assert.equal(transportSetup({ mode: "status", env }).transport, "websocket");
  assert.throws(() => transportSetup({ mode: "auto", env }), /must be/);
});

test("browser origin allow/revoke merges global settings and removes exact stale denies only", () => {
  const dir = makeTempDir(), home = path.join(dir, "isolated"), env = { ...process.env, CODEX_COMPANION_HOME: home };
  const browser = path.join(home, "browser"), sessions = path.join(browser, "sessions");
  fs.mkdirSync(sessions, { recursive: true });
  const global = path.join(browser, "config.toml"), session = path.join(sessions, "fixture-thread.toml");
  const before = '# retained\n[origins]\nallowed = ["https://other.example"] # preserved comment\ndenied = ["https://EXAMPLE.COM:443"]\n[other]\nkeep = "value"\n';
  const first = "https://example.com", second = "https://second.example", child = "https://child.example.com";
  const threadBefore = `[origins]\nallowed = ["${first}"]\ndenied = ["${first}", "${second}", "${child}"]\n[other]\nkeep = true\n`;
  fs.writeFileSync(global, before); fs.writeFileSync(session, threadBefore);
  const settings = file => ["allowed", "denied"].map(key => readTomlField(fs.readFileSync(file, "utf8"), ["origins", key]));
  assert.throws(() => browserOriginSetup({ allow: [second, "https://bad.example/path"], env }), /requires an HTTP/);
  assert.throws(() => browserOriginSetup({ revoke: [second, "https://bad.example/path"], env }), /requires an HTTP/);
  assert.equal(fs.readFileSync(global, "utf8"), before); assert.equal(fs.readFileSync(session, "utf8"), threadBefore);
  assert.equal(browserOriginSetup({ allow: ["HTTPS://EXAMPLE.COM:443"], env, dryRun: true }).changedFiles.length, 2);
  assert.equal(fs.readFileSync(global, "utf8"), before);
  const allowed = browserOriginSetup({ allow: ["HTTPS://EXAMPLE.COM:443", second], env });
  assert.deepEqual(settings(global), [["https://other.example", first, second], []]);
  assert.deepEqual(settings(session), [[first], [child]]);
  assert.equal(allowed.changedFiles.length, 2); assert.equal(allowed.backups.length, 2);
  assert.match(fs.readFileSync(global, "utf8"), /# preserved comment/);
  assert.match(fs.readFileSync(session, "utf8"), /keep = true/);
  assert.deepEqual(browserOriginSetup({ allow: [first], env }).changedFiles, []);
  const revoked = browserOriginSetup({ revoke: [first, second], env });
  assert.deepEqual(settings(global), [["https://other.example"], [first, second]]);
  assert.ok(revoked.denied.includes(first) && !revoked.allowed.includes(first));
  assert.deepEqual(settings(session), [[first], [child]], "global revocation takes precedence over a saved thread allow");
  assert.ok(browserOriginSetup({ env }).denied.includes(first));
});

test("activity preserves evidence, excludes tool payloads, preserves graphemes and reports file and command outcomes", () => {
  const starts = new Map();
  assert.equal(redactActivity("ANSWER=Yes\x1b[31m\u202e"), "ANSWER=Yes ");
  assert.equal(new Set([activityReader("a"), activityReader("b"), activityReader(undefined)]).size, 3);
  const tool = itemActivity({ type: "mcpToolCall", id: "mcp-call", tool: "inspect", arguments: "PRIVATE_ARGS", result: "PRIVATE_RESULT" }, "completed", starts, "mcp-call");
  assert.equal(tool[0].callId, "mcp-call");
  assert.doesNotMatch(JSON.stringify(tool), /PRIVATE/);
  const message = itemActivity({ type: "agentMessage", text: JSON.stringify({ status: "completed", summary: "Completed fixture work.", key_findings: ["PRIVATE_FIELD"] }) }, "completed", starts, "message")[0];
  assert.equal(message.body, "Completed fixture work.");
  assert.doesNotMatch(JSON.stringify(message), /PRIVATE_FIELD/);
  const changes = itemActivity({ type: "fileChange", status: "completed", changes: [
    { path: "new", kind: { type: "add" }, diff: "+++content\n---content\nplain\n" },
    { path: "legacy", kind: "update", diff: "@@ -1 +1 @@\n-PRIVATE_OLD\n+PRIVATE_NEW\n" },
    { path: "unknown", kind: { type: "update" }, diff: "opaque payload" }
  ] }, "completed", starts, "files");
  assert.deepEqual(changes.map(({ added, removed }) => [added, removed]), [[3, undefined], [1, 1], [undefined, undefined]]);
  assert.doesNotMatch(JSON.stringify(changes), /PRIVATE|diff|content/);
  assert.match(formatActivity({ ...changes[0], seq: 1 }), /\+3/);
  assert.doesNotMatch(formatActivity({ ...changes[0], status: "failed", seq: 1 }), /\+3/);
  for (const [status, exitCode] of [["failed", 0], ["failed", 9], ["completed", null]]) {
    assert.doesNotMatch(formatActivity({ seq: 1, type: "commandExecution", command: "node --test", status, exitCode }), /Done/);
  }
  const command = "env -u A X='" + "prefix ".repeat(24) + "' node --test x";
  const original = { type: "commandExecution", command, status: "completed", exitCode: 0 };
  assert.equal(itemActivity(original, "completed", starts, "command")[0].command, "node --test x");
  const evidence = directReport(buildWorkerReport({ status: 0, commandExecutions: [original] }), { result: { commandExecutions: [original] } });
  assert.ok(evidence.checks.ran[0].startsWith(command));
  for (const unsafe of ["BASH_ENV=./hook /bin/bash -c 'cat input'", "X=$(touch output) cat input"]) {
    assert.ok(formatActivity({ seq: 1, type: "commandExecution", command: unsafe, exitCode: 0 }).includes(unsafe));
  }
  assert.ok(itemActivity({ type: "commandExecution", command: "cat input\ntouch output" }, "completed", starts, "multiline")[0].command.endsWith("…"));
  for (const grapheme of ["👩‍💻", "e\u0301"]) {
    const prefix = "node " + "x".repeat(153);
    const event = itemActivity({ type: "commandExecution", command: prefix + grapheme + "/tail.mjs", status: "completed", exitCode: 0 }, "completed", new Map(), "unicode")[0];
    assert.equal(event.command, prefix + "…");
    assert.doesNotMatch(formatActivity({ ...event, seq: 1 }), /\p{Surrogate}/u);
    assert.equal(itemActivity({ type: "agentMessage", text: "x".repeat(599) + grapheme + "/tail" }, "completed", new Map(), "message")[0].text, "x".repeat(599));
  }
});

test("inferred final answers confirm the exact turn or remain recoverable by name and job ID", async () => {
  const changeServer = (f, patch) => fs.writeFileSync(path.join(f.dir, "fake-codex-state.json"), JSON.stringify({ ...f.state(), ...patch }));
  const markTurn = (f, job, status) => {
    const server = f.state();
    Object.assign(server.threads.find(t => t.id === job.threadId).turns.find(t => t.id === job.turnId),
      { status, completedAt: status === "inProgress" ? null : Math.floor(Date.now() / 1000) });
    changeServer(f, server);
  };

  // Unresolved inferred running turn blocks --continue, preserves output across exact cancel, and unblocks follow-ups.
  const f = fixture("inferred-final:running", { mutable: true });
  f.env.CODEX_COMPANION_INFERRED_RECHECK_MS = "3600000";
  const binary = path.join(f.dir, "codex"), source = fs.readFileSync(binary, "utf8"), interruptCase = 'case "turn/interrupt": {';
  assert.ok(source.includes(interruptCase));
  fs.writeFileSync(binary, source.replace(interruptCase, `${interruptCase}\n    if (state.rejectInterrupt) throw new Error("Fixture interrupt refused");`));
  const first = direct(f.call("task", "--fresh", "--direct", "--quiet", "fixture"));
  const original = storedJob(f, first.jobId);
  assert.equal(first.status, "completed");
  assert.equal(original.result.inferredCompletion, true);
  assert.equal(original.result.turnEnded, false);
  assert.equal(original.result.turnStatus, "inProgress");
  assert.equal(unresolvedTask(original), true);
  assert.equal(unresolvedTask({ ...original, result: { ...original.result, inferredCompletion: undefined } }), false);
  assert.equal(unresolvedTask({ ...original, result: { ...original.result, turnEnded: true } }), false);
  await waitUntil(() => !alive(f.requests()[0].serverId));
  const blocked = direct(f.call("task", "--continue", first.jobId, "--direct", "--quiet", "follow up"), 2);
  assert.equal(blocked.blockers[0].code, "thread_busy"); assert.equal(blocked.blockers[0].predecessorJobId, first.jobId);
  assert.ok(blocked.blockers[0].cancelCommand);
  const status = json(f.call("status", first.jobId, "--json"));
  assert.equal(status.job.status, "completed"); assert.equal(status.job.turnResolution, "in_progress");
  // Refused cancel persists cancelRequested without clobbering output; later exact cancel confirms and preserves rawOutput.
  changeServer(f, { rejectInterrupt: true });
  assert.equal(json(f.call("cancel", original.agentName, "--json"), 2).confirmation, "unconfirmed");
  assert.equal(storedJob(f, first.jobId).cancelRequested.reason, "cancelled_by_user");
  changeServer(f, { rejectInterrupt: false, allowInterrupt: true });
  const offset = f.requests().length;
  const cancelled = json(f.call("cancel", original.agentName, "--json"));
  assert.equal(cancelled.confirmation, "confirmed"); assert.equal(cancelled.turnInterrupted, true);
  const interrupts = f.requests().slice(offset).filter(r => r.method === "turn/interrupt");
  assert.equal(interrupts.length, 1); assert.deepEqual(interrupts[0].params, { threadId: original.threadId, turnId: original.turnId });
  const resolved = storedJob(f, first.jobId);
  assert.equal(resolved.status, "cancelled"); assert.equal(resolved.result.turnEnded, true);
  assert.equal(resolved.result.interruptionReason, "cancelled_by_user");
  assert.equal(resolved.result.rawOutput, original.result.rawOutput);
  assert.deepEqual(resolved.result.structured, original.result.structured);
  assert.equal(fs.readFileSync(resolved.rawOutputFile, "utf8"), original.result.rawOutput);
  assert.equal(unresolvedTask(resolved), false);
  assert.equal(direct(f.call("task", "--continue", first.jobId, "--direct", "--quiet", "follow up")).status, "completed");

  // Historical owner-signal detach acts as stop evidence during recovery without writing cancelRequested.
  const sig = fixture("inferred-final:running");
  sig.env.CODEX_COMPANION_INFERRED_RECHECK_MS = "3600000";
  const sigFirst = direct(sig.call("task", "--fresh", "--direct", "--quiet", "fixture"));
  const sigOriginal = storedJob(sig, sigFirst.jobId);
  await waitUntil(() => !alive(sig.requests()[0].serverId));
  patchJob(sig, sigFirst.jobId, { ownerAttachedAt: Date.now(), ownerDetachedAt: Date.now(), ownerDetachReason: "signal" });
  markTurn(sig, sigOriginal, "interrupted");
  const sigReport = json(sig.call("result", sigFirst.jobId, "--details"), 1);
  const sigResolved = storedJob(sig, sigFirst.jobId);
  assert.equal(sigReport.status, "interrupted");
  assert.equal(sigResolved.result.interruptionReason, "owner_stopped");
  assert.equal(sigResolved.cancelRequested, undefined);
  assert.equal(sigResolved.result.rawOutput, sigOriginal.result.rawOutput);
  assert.equal(unresolvedTask(sigResolved), false);

  // Subagent turns without a main turn/completed event still confirm via exact thread/read.
  const subagent = fixture("with-subagent-no-main-turn-completed");
  const subFirst = direct(subagent.call("task", "--fresh", "--direct", "--quiet", "fixture"));
  assert.equal(subFirst.status, "completed");
  assert.equal(storedJob(subagent, subFirst.jobId).result.inferredCompletion, true);
  assert.equal(subagent.requests().filter(r => r.method === "thread/read").length, 1);

  // Unreadable history during confirmation keeps the inferred answer eligible for exact-turn recovery.
  const unreadable = fixture("inferred-final:unreadable");
  unreadable.env.CODEX_COMPANION_INFERRED_RECHECK_MS = "3600000";
  const unconfirmed = direct(unreadable.call("task", "--fresh", "--direct", "--quiet", "fixture"));
  const unreadableJob = storedJob(unreadable, unconfirmed.jobId);
  assert.equal(unconfirmed.status, "completed");
  assert.equal(unreadableJob.result.inferredCompletion, true);
  assert.equal(unreadableJob.result.turnEnded, false);
  assert.equal(unreadableJob.result.turnStatus, null);
  assert.equal(unresolvedTask(unreadableJob), true);
});

test("direct mode validates incompatible options before creating state", () => {
  const dir = makeTempDir(), env = { ...process.env, CODEX_COMPANION_HOME: path.join(dir, "isolated"), CODEX_COMPANION_SESSION_ID: "direct-validate" };
  const call = (...args) => run(process.execPath, [script, ...args], { cwd: dir, env });
  assert.equal(call("task", "--quiet", "fixture").status, 1);
  for (const args of [["--direct", "--json"], ["--direct", "--timeout-sec", "3601"],
    ["--direct", "--lease-sec", "bad"], ["--direct", "--prompt-file", path.join(dir, "missing")]]) {
    directError(call("task", ...args, "fixture"));
  }
  directError(call("wait", "missing-job", "--direct", "--json"));
  assert.equal(fs.existsSync(path.join(env.CODEX_COMPANION_HOME, "duet", "state")), false);
  assert.equal(fs.existsSync(resolveSessionMarkersRoot(env)), false);
});

test("result delivers the stored inferred answer while exact-turn recovery is unreachable", () => {
  const f = fixture("lost-turn:unreadable");
  f.env.CODEX_COMPANION_HOME = process.env.CODEX_COMPANION_HOME;
  const now = Math.floor(Date.now() / 1000);
  fs.writeFileSync(path.join(f.dir, "fake-codex-state.json"), JSON.stringify({ appServerStarts: 0, threads: [
    { id: "thread", cwd: f.repo, createdAt: now, updatedAt: now, turns: [{ id: "turn", status: "inProgress", items: [], startedAt: now, completedAt: null }] }
  ] }));
  const answer = "Captured answer.";
  const job = { id: "inferred-unreachable", workspaceRoot: f.repo, sessionId: f.env.CODEX_COMPANION_SESSION_ID, ownerId: "owner",
    jobClass: "task", kind: "task", request: { cwd: f.repo }, createdAt: new Date().toISOString(), status: "completed",
    threadId: "thread", turnId: "turn", result: { status: 0, rawOutput: answer, inferredCompletion: true, turnEnded: false } };
  upsertJob(f.repo, job); writeJobFile(f.repo, job.id, job);
  const report = json(f.call("result", job.id, "--details", "--json"));
  assert.equal(report.status, "completed");
  assert.equal(report.summary, answer);
  assert.equal(report.recovery.status, "unreachable");
  assert.equal(report.blockers?.some(b => b.code === "thread_busy"), false);
  assert.equal(storedJob(f, job.id).result.turnEnded, false);
  assert.ok(f.requests().some(r => r.method === "thread/read" && r.params.threadId === "thread" && r.params.includeTurns));
  const compact = json(f.call("result", job.id, "--report"));
  assert.equal(compact.status, "completed");
  assert.match(compact.notice, /unavailable/i);
  const raw = json(f.call("result", job.id, "--json"));
  assert.equal(raw.storedJob.result.rawOutput, answer);
  assert.equal(raw.recovery.status, "unreachable");
});

test("exact-turn reconciliation retains an inferred needs_input report and exit code", () => {
  const f = fixture("lost-turn:interrupted");
  f.env.CODEX_COMPANION_HOME = process.env.CODEX_COMPANION_HOME;
  const now = Math.floor(Date.now() / 1000);
  fs.writeFileSync(path.join(f.dir, "fake-codex-state.json"), JSON.stringify({ appServerStarts: 0, threads: [
    { id: "thread", cwd: f.repo, createdAt: now, updatedAt: now, turns: [{ id: "turn", status: "interrupted", items: [], startedAt: now, completedAt: now }] }
  ] }));
  const structured = { status: "needs_input", summary: "Captured report.", question: "Which scope?", blockers: [], keyFindings: [], assumptions: [], verification: [] };
  const job = { id: "inferred-needs-input", workspaceRoot: f.repo, sessionId: f.env.CODEX_COMPANION_SESSION_ID, ownerId: "owner",
    jobClass: "task", kind: "task", request: { cwd: f.repo }, createdAt: new Date().toISOString(), status: "needs_input",
    threadId: "thread", turnId: "turn", report: { jobId: "inferred-needs-input", ...structured },
    result: { status: 0, workerStatus: "needs_input", rawOutput: structured.summary, structured, inferredCompletion: true, turnEnded: false } };
  upsertJob(f.repo, job); writeJobFile(f.repo, job.id, job);
  const report = json(f.call("result", job.id, "--details"), 2);
  assert.deepEqual([report.status, report.exitCode, report.summary, report.question], ["needs_input", 2, structured.summary, structured.question]);
  const saved = storedJob(f, job.id);
  assert.deepEqual([saved.turnResolution, saved.result.turnEnded, saved.result.status], ["interrupted", true, 2]);
  assert.deepEqual(saved.result.structured, structured);
});

test("plan history stays below the delivery reader limit and preserves completion counts", () => {
  const plan = Array.from({ length: 300 }, () => ({ step: "設".repeat(80), status: "pending" }));
  let job = {};
  for (let i = 0; i < plan.length; i++) {
    plan[i].status = "completed";
    job = appendActivity(job, planActivity(plan));
  }
  assert.ok(Buffer.byteLength(JSON.stringify(job, null, 2)) < 16 * 1024 * 1024);
  assert.equal(job.activityTotals.events, 300);
  assert.match(formatActivity(job.activity.at(-2)), /299\/300/);
  assert.match(formatActivity(job.activity.at(-1)), /300\/300/);
  const giant = [...Array.from({ length: 2000 }, () => ({ step: "Done", status: "completed" })), { step: "Active tail", status: "inProgress" }];
  const last = appendActivity(job, planActivity(giant)).activity.at(-1);
  assert.ok(last.steps.length < giant.length);
  assert.match(formatActivity(last), /2000\/2001 · Active tail/);
});
