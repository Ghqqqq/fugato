import "./test-environment.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { spawn, spawnSync } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { initGitRepo, makeTempDir, run, waitForCondition } from "./helpers.mjs";
import { buildEnv } from "./fake-codex-fixture.mjs";
import { installFakeAntigravity } from "./fake-antigravity-fixture.mjs";
import { handoffSteering, queueGeminiNote, drainGeminiNotes, finalizeUnconsumedGeminiNotes, startSteeringDrain } from "../plugins/codex/scripts/lib/steering.mjs";
import { registerSteering, GEMINI_BUSY } from "../plugins/codex/hooks/steering.mjs";
import { reportMarkdown } from "../plugins/codex/hooks/native-agent.mjs";
import { runAntigravityTurn } from "../plugins/codex/scripts/lib/antigravity.mjs";
import { FRESH_ROLE_ERROR } from "../plugins/codex/scripts/lib/command-options.mjs";
import { answerQuestion, directReport, envelopeBytes, progressSnapshot, PARENT_BRIDGE_ENV } from "../plugins/codex/scripts/lib/job-runtime.mjs";
import { renderJobStatusReport } from "../plugins/codex/scripts/lib/render.mjs";
import { isC2Report } from "../plugins/codex/scripts/lib/report-delivery.mjs";
import { buildWorkerReport, REPORT_LINE_BUDGET } from "../plugins/codex/scripts/lib/worker-report.mjs";
import { createRoom, postEvent } from "../plugins/codex/scripts/lib/forum.mjs";
import { readJobFile, resolveJobFile, resolveStateDir, updateJob, upsertJob, writeJobFile } from "../plugins/codex/scripts/lib/state.mjs";

const bridgeScript = fileURLToPath(new URL("../plugins/codex/scripts/parent-bridge-mcp.mjs", import.meta.url));
const companionScript = fileURLToPath(new URL("../plugins/codex/scripts/codex-companion.mjs", import.meta.url));
const GEMINI_TYPE = "fugato:gemini-native";
const CODEX_TYPE = "fugato:codex-native";

function seedJob(workspaceRoot, isoHome, patch) {
  const prev = process.env.CODEX_COMPANION_HOME;
  process.env.CODEX_COMPANION_HOME = isoHome;
  try {
    const threadId = patch.threadId !== undefined ? patch.threadId : "thr-default";
    const turnId = patch.turnId !== undefined ? patch.turnId : "acp-turn-default";
    const job = {
      workspaceRoot, status: "running", pid: process.pid, sessionId: "chair-session", ownerId: "owner-1",
      backend: "antigravity", threadId, turnId,
      turnSubmission: patch.turnSubmission !== undefined ? patch.turnSubmission : { at: new Date().toISOString(), transport: "acp-stdio", threadId },
      request: { backend: "antigravity" }, ...patch
    };
    upsertJob(workspaceRoot, job);
    writeJobFile(workspaceRoot, job.id, job);
    return job;
  } finally {
    if (prev === undefined) delete process.env.CODEX_COMPANION_HOME;
    else process.env.CODEX_COMPANION_HOME = prev;
  }
}

async function withIsolatedHome(isoHome, fn) {
  const prev = process.env.CODEX_COMPANION_HOME;
  process.env.CODEX_COMPANION_HOME = isoHome;
  try { return await fn(); }
  finally {
    if (prev === undefined) delete process.env.CODEX_COMPANION_HOME;
    else process.env.CODEX_COMPANION_HOME = prev;
  }
}

function startBridge(t, { cwd, env }) {
  const child = spawn(process.execPath, [bridgeScript], { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
  t.after(() => { try { child.kill("SIGKILL"); } catch {} });
  const pending = new Map();
  let nextId = 1;
  createInterface({ input: child.stdout }).on("line", line => {
    const msg = JSON.parse(line);
    const waiter = pending.get(msg.id);
    if (waiter) { pending.delete(msg.id); waiter(msg); }
  });
  const request = (method, params = {}) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`Timeout waiting for ${method}`)); }, 15_000);
    pending.set(id, msg => { clearTimeout(timer); resolve(msg); });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  });
  return { child, request };
}

function makeCliFixture(acpOptions = "normal") {
  const dir = makeTempDir("steer-gemini-cli-");
  const repo = path.join(dir, "repo");
  fs.mkdirSync(repo, { recursive: true });
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "app.txt"), "hello gemini steer\n");
  assert.equal(run("git", ["add", "app.txt"], { cwd: repo }).status, 0);
  assert.equal(run("git", ["commit", "-m", "initial"], { cwd: repo }).status, 0);
  const acp = installFakeAntigravity(dir, acpOptions);
  const env = {
    ...buildEnv(dir), FUGATO_ANTIGRAVITY_BIN: acp.binary,
    CODEX_COMPANION_BIN: path.join(dir, "missing-codex"),
    CODEX_COMPANION_HOME: path.join(dir, "isolated"),
    CLAUDE_PLUGIN_DATA: path.join(dir, "data"),
    CODEX_COMPANION_SESSION_ID: "gemini-steer-session"
  };
  const call = (args, input) => spawnSync(process.execPath, [companionScript, ...args], {
    cwd: repo, env, input, encoding: "utf8", timeout: 30_000, killSignal: "SIGKILL"
  });
  const stored = id => JSON.parse(fs.readFileSync(path.join(resolveStateDir(repo, env), "jobs", `${id}.json`), "utf8"));
  return { dir, repo, env, acp, call, stored };
}

function createSteeringHookHarness(sessionId = "chair-session") {
  let handler = null;
  const on = (event, fn) => { assert.equal(event, "session.send"); handler = fn; return { catch: () => {} }; };
  const hasRoleHeader = text => /^\s*DUET:\s+.*(?:--role(?:=|\s)|--high-stakes\b)/.test(text.split(/\r?\n/, 1)[0] ?? "");
  registerSteering(on, hasRoleHeader);
  assert.ok(handler);
  const notices = [], runs = [], store = new Map();
  let agents = [];
  let runImpl = async () => ({ exitCode: 0, stdout: "", stderr: "", isStdoutTruncated: false });
  const $ = {
    plugin: { root: "/plugin" },
    clock: { now: async () => 1_800_000_000_000 },
    session: { id: async () => sessionId, append: async row => { notices.push(row); return {}; } },
    agent: { list: async () => agents },
    store: { get: async key => store.get(key) },
    process: { run: async (argv, init) => { runs.push({ argv, init }); return runImpl(argv, init); } }
  };
  const invoke = (event, next = async e => ({ isDelivered: true, fallbackEvent: e })) => handler($, event, next);
  return { $, notices, runs, store, invoke, setAgents: list => { agents = list; }, setRun: fn => { runImpl = fn; } };
}

test("idle steering skips unchanged inboxes but rechecks replacements and always drains on stop", async t => {
  const cwd = makeTempDir(), { CODEX_COMPANION_HOME: home } = process.env;
  const job = seedJob(cwd, home, { id: "job-idle", backend: "codex", request: {} });
  const file = resolveJobFile(cwd, job.id).replace(/\.json$/, ".steering.json");
  const publish = deliveries => {
    fs.writeFileSync(file + ".new", JSON.stringify({ version: 1, deliveries }));
    fs.renameSync(file + ".new", file);
  };
  publish([]);
  const read = fs.readFileSync;
  let reads = 0, tick;
  t.mock.method(fs, "readFileSync", (name, ...args) => {
    if (name === file) reads++;
    return read(name, ...args);
  });
  t.mock.method(globalThis, "setInterval", callback => { tick = callback; });
  const sent = [], errors = [];
  const stop = startSteeringDrain(cwd, job.id, { ...job,
    request: async message => { sent.push(message.input[0].text); return { turnId: job.turnId }; },
    onError: error => errors.push(error) });
  const flush = () => new Promise(resolve => setImmediate(resolve));
  await flush();
  for (let i = 0; i < 5; i++) { tick(); await flush(); }
  assert.equal(reads, 1);
  const row = { sessionId: job.sessionId, ownerId: job.ownerId, deliveryId: "d1", status: "queued", text: "First" };
  publish([row]); tick(); await flush();
  assert.deepEqual(sent, ["First"]);
  publish([{ ...row, deliveryId: "d2", text: "Final" }]);
  await stop();
  assert.deepEqual(errors, []);
  assert.equal(JSON.parse(read(file)).deliveries[0].status, "deferred");
});

test("lib/steering validates Gemini admission/IDs/sanitised text, orders deferrals before MAX_DELIVERIES, and seals on finalize", async t => {
  const dir = makeTempDir("steer-gemini-lib-"), repo = path.join(dir, "repo"), isoHome = path.join(dir, "isolated");
  fs.mkdirSync(repo, { recursive: true });
  const steer = (id, deliveryId, text) => handoffSteering(repo, id, { deliveryId, text, sessionId: "chair-session", ownerId: "owner-1" });

  await withIsolatedHome(isoHome, async () => {
    seedJob(repo, isoHome, { id: "job-active" });

    await assert.rejects(() => steer("job-active", "a".repeat(65), "Valid text."), /1 to 64 characters/);
    for (const badId of ["bad id", "bad/id", "id\n1", "id\x1b[31m"]) {
      await assert.rejects(() => steer("job-active", badId, "Valid text."), /\[A-Za-z0-9\._:-\]/);
    }
    for (const emptyAfterSanitise of ["\x1b[31m", "\u202e\x07\t", "\x1b[0m   \u2066"]) {
      await assert.rejects(() => steer("job-active", "ansi-only", emptyAfterSanitise), /non-empty displayable text/i);
      await assert.rejects(() => queueGeminiNote(repo, "job-active", emptyAfterSanitise, { source: "denial-guidance" }), /non-empty displayable text/i);
    }

    // Valid 64-char deliveryId returns immediately without scheduling a Codex poll timer.
    const exact64 = "aA0._:-" + "x".repeat(57);
    const timers = [];
    const origSetTimeout = globalThis.setTimeout;
    t.mock.method(globalThis, "setTimeout", (...args) => { timers.push(args[1]); return origSetTimeout(...args); });
    const receipt = await steer("job-active", exact64, "Narrow scope to parser.mjs.");
    t.mock.restoreAll();
    assert.deepEqual(receipt, { jobId: "job-active", deliveryId: exact64, status: "queued", fallback: false, reason: null });
    assert.deepEqual(timers, [], "Gemini handoffSteering must return immediately without polling");

    // Idempotent retry succeeds; mismatched text throws.
    assert.deepEqual(await steer("job-active", exact64, "Narrow scope to parser.mjs."), receipt);
    await assert.rejects(() => steer("job-active", exact64, "Different text."), /different text/i);

    const guidance = await queueGeminiNote(repo, "job-active", "Use workspace_grep instead of shell rg.", { source: "denial-guidance" });
    assert.equal(guidance.status, "queued");
    assert.equal(guidance.source, "denial-guidance");
    await assert.rejects(() => queueGeminiNote(repo, "job-active", "Bad source", { source: "invalid" }), /Unsupported Gemini note source/);

    // drainGeminiNotes atomically marks both applied with appliedAt and redacts stored text.
    const drained = await drainGeminiNotes(repo, "job-active");
    assert.deepEqual(drained.map(({ id, text, source }) => ({ id, text, source })), [
      { id: exact64, text: "Narrow scope to parser.mjs.", source: "chair-steer" },
      { id: guidance.id, text: "Use workspace_grep instead of shell rg.", source: "denial-guidance" }
    ]);
    assert.ok(drained.every(note => Number.isFinite(Date.parse(note.at))));
    assert.deepEqual(await drainGeminiNotes(repo, "job-active"), []);
    const persisted = JSON.parse(fs.readFileSync(resolveJobFile(repo, "job-active").replace(/\.json$/, ".steering.json"), "utf8"));
    for (const row of persisted.deliveries) {
      assert.equal(row.status, "applied");
      assert.ok(Number.isFinite(Date.parse(row.appliedAt)));
      assert.equal(row.text, undefined);
      assert.equal(row.textHash.length, 64);
    }

    // Unsubmitted or cancelling jobs defer with fallback: true.
    for (const [id, patch] of [
      ["job-unsub-1", { turnSubmission: null, turnId: null, threadId: null }],
      ["job-unsub-2", { turnSubmission: null, turnId: null, threadId: "resumed-thr" }],
      ["job-unsub-3", { turnSubmission: null }],
      ["job-cancelling", { cancelRequested: { reason: "cancelled_by_user", at: new Date().toISOString() } }]
    ]) {
      seedJob(repo, isoHome, { id, ...patch });
      assert.deepEqual(await steer(id, `del-${id}`, "Wait."), { jobId: id, deliveryId: `del-${id}`, status: "deferred", fallback: true, reason: "no_active_turn" });
    }

    // Pending question defers with fallback: true once, then false on retry.
    seedJob(repo, isoHome, { id: "job-question", pendingQuestion: { id: "q-1", kind: "action-approval", text: "Allow edit?" } });
    assert.deepEqual(await steer("job-question", "del-q", "Redirect."), { jobId: "job-question", deliveryId: "del-q", status: "deferred", fallback: true, reason: "pending_question" });
    assert.deepEqual(await steer("job-question", "del-q", "Redirect."), { jobId: "job-question", deliveryId: "del-q", status: "deferred", fallback: false, reason: "pending_question" });

    // Deferral reasons precede MAX_DELIVERIES (inbox_full).
    seedJob(repo, isoHome, { id: "job-full" });
    fs.writeFileSync(resolveJobFile(repo, "job-full").replace(/\.json$/, ".steering.json"), JSON.stringify({
      version: 1, deliveries: Array.from({ length: 256 }, (_, i) => ({ deliveryId: `old-${i}`, status: "applied", textHash: "0".repeat(64) }))
    }));
    assert.deepEqual(await steer("job-full", "overflow-active", "Over limit."), { jobId: "job-full", deliveryId: "overflow-active", status: "failed", fallback: false, reason: "inbox_full" });
    for (const [id, patch, reason] of [
      ["full-q", { pendingQuestion: { id: "q-full", kind: "action-approval", text: "Edit?" } }, "pending_question"],
      ["full-p", { pendingQuestion: null, request: { backend: "antigravity", permissionPolicy: { mode: "default" } } }, "permission_mapping"],
      ["full-e", { status: "completed", request: { backend: "antigravity" } }, "no_active_turn"]
    ]) {
      updateJob(repo, "job-full", () => patch);
      assert.deepEqual(await steer("job-full", id, "Check precedence."), { jobId: "job-full", deliveryId: id, status: "deferred", fallback: true, reason });
    }

    // finalizeUnconsumedGeminiNotes seals an empty inbox so late steers before completed status defer.
    seedJob(repo, isoHome, { id: "job-race-seal", status: "running" });
    assert.deepEqual(await finalizeUnconsumedGeminiNotes(repo, "job-race-seal"), []);
    assert.ok(JSON.parse(fs.readFileSync(resolveJobFile(repo, "job-race-seal").replace(/\.json$/, ".steering.json"), "utf8")).sealedAt);
    assert.deepEqual(await steer("job-race-seal", "late-steer", "Late."), { jobId: "job-race-seal", deliveryId: "late-steer", status: "deferred", fallback: true, reason: "no_active_turn" });
    const directLate = await queueGeminiNote(repo, "job-race-seal", "Direct late.", { source: "denial-guidance" });
    assert.deepEqual([directLate.status, directLate.fallback, directLate.reason], ["deferred", true, "no_active_turn"]);
    assert.deepEqual(await drainGeminiNotes(repo, "job-race-seal"), []);

    // Remaining queued rows become deferred/turn_ended, redacted, and returned once.
    seedJob(repo, isoHome, { id: "job-unconsumed" });
    await queueGeminiNote(repo, "job-unconsumed", "Undelivered 1.", { source: "chair-steer", deliveryId: "u-1" });
    await queueGeminiNote(repo, "job-unconsumed", "Undelivered 2.", { source: "chair-steer", deliveryId: "u-2" });
    assert.deepEqual(await finalizeUnconsumedGeminiNotes(repo, "job-unconsumed"), [{ id: "u-1", text: "Undelivered 1." }, { id: "u-2", text: "Undelivered 2." }]);
    assert.deepEqual(await drainGeminiNotes(repo, "job-unconsumed"), []);
    assert.deepEqual(await finalizeUnconsumedGeminiNotes(repo, "job-unconsumed"), []);
    const endedInbox = JSON.parse(fs.readFileSync(resolveJobFile(repo, "job-unconsumed").replace(/\.json$/, ".steering.json"), "utf8"));
    assert.ok(endedInbox.sealedAt);
    for (const row of endedInbox.deliveries) {
      assert.deepEqual([row.status, row.reason, row.text], ["deferred", "turn_ended", undefined]);
      assert.ok(row.fallbackClaimedAt);
    }
  });
});

test("hooks/steering routes running Gemini to steer with <=64 char IDs, passes reserved Answer syntax to next(e), and keeps needs_answer untouched", async () => {
  assert.equal(typeof GEMINI_BUSY, "string");
  const longSession = "12345678-1234-4123-8123-1234567890ab";
  const h = createSteeringHookHarness(longSession);
  const longAgentId = "agent-gemini-very-long-identifier-1234567890";
  const key = `native:v2:${longSession}:${longAgentId}`;
  const setState = patch => h.store.set(key, { session: longSession, cwd: "/repo", jobId: "task-gem-1", ownerId: "owner-gem-1", ...patch });
  const steerReply = (status, reason = null, jobId = "task-gem-1") => async argv => ({
    exitCode: 0, stdout: JSON.stringify({ jobId, deliveryId: argv[argv.indexOf("--delivery-id") + 1], status, fallback: false, reason }), stderr: "", isStdoutTruncated: false
  });
  h.setAgents([{ id: longAgentId, name: "Curie", type: GEMINI_TYPE, status: "running" }]);
  setState({ status: "running" });

  let observedDeliveryId = null, fallbackCalls = 0;
  h.setRun(async (argv, init) => {
    assert.equal(argv[2], "steer");
    assert.equal(argv[3], "task-gem-1");
    assert.equal(init.stdin, "Skip benchmarks and finish tests.");
    observedDeliveryId = argv[argv.indexOf("--delivery-id") + 1];
    return steerReply("queued")(argv);
  });
  assert.deepEqual(await h.invoke({ to: "Curie", text: "Skip benchmarks and finish tests." }, async () => { fallbackCalls++; return { isDelivered: true }; }), { isDelivered: true });
  assert.equal(fallbackCalls, 0);
  assert.equal(h.runs.length, 1);
  assert.match(observedDeliveryId, /^[A-Za-z0-9._:-]{1,64}$/);
  assert.equal(h.notices.at(-1).message.content[0].text, "Gemini steering queued.");

  // Reserved Answer syntax always bypasses steering before any steer call.
  const runsBeforeReserved = h.runs.length;
  for (const [patch, answerMsg] of [
    [{ status: "running" }, "Answer q1\nDeny"],
    [{ status: "needs_answer", intent: { kind: "answer", turnId: "turn-2" } }, "Answer q1\nDeny"],
    [{ status: "needs_answer", intent: { kind: "answer", turnId: "turn-2" } }, "  Answer\tq2\r\nAllow once"]
  ]) {
    setState(patch);
    const forwarded = [];
    assert.deepEqual(await h.invoke({ to: "Curie", text: answerMsg }, async e => { forwarded.push(e.text); return { isDelivered: true }; }), { isDelivered: true });
    assert.deepEqual(forwarded, [answerMsg]);
  }
  assert.equal(h.runs.length, runsBeforeReserved);

  // ANSI-only text and role headers on a running Gemini worker are refused without a steer call.
  setState({ status: "running" });
  const ansiForwarded = [];
  assert.deepEqual(await h.invoke({ to: "Curie", text: "\x1b[31m" }, async e => { ansiForwarded.push(e.text); return { isDelivered: true }; }), { isDelivered: false, reason: GEMINI_BUSY });
  assert.deepEqual(ansiForwarded, []);
  assert.deepEqual(await h.invoke({ to: "Curie", text: "DUET: --role debug\nSwitch role." }, async () => { fallbackCalls++; return { isDelivered: true }; }), { isDelivered: false, reason: FRESH_ROLE_ERROR });
  assert.equal(h.runs.length, runsBeforeReserved);

  // Failure and unknown receipts use Gemini-labelled notices and reasons.
  h.setRun(steerReply("failed", "inbox_full"));
  const failed = await h.invoke({ to: "Curie", text: "Another note." }, async () => { fallbackCalls++; return { isDelivered: true }; });
  assert.equal(failed.isDelivered, false);
  assert.match(failed.reason, /^Gemini steering failed \(inbox_full\)/);
  assert.equal(h.notices.at(-1).message.content[0].text, "Gemini steering failed.");

  h.setRun(async () => { throw new Error("transport lost"); });
  const unknown = await h.invoke({ to: "Curie", text: "Ambiguous note." }, async () => { fallbackCalls++; return { isDelivered: true }; });
  assert.equal(unknown.isDelivered, false);
  assert.match(unknown.reason, /^Gemini steering outcome unknown;/);
  assert.equal(fallbackCalls, 0);

  // Parked needs_answer never steers ordinary messages; idle agent takes ordinary queue.
  const runsBeforeAnswer = h.runs.length;
  for (const [agentStatus, patch] of [
    ["running", { status: "needs_answer" }],
    ["running", { status: "running", answer: { status: "needs_answer" } }],
    ["completed", { status: "running" }]
  ]) {
    h.setAgents([{ id: longAgentId, name: "Curie", type: GEMINI_TYPE, status: agentStatus }]);
    setState(patch);
    const forwarded = [];
    const res = await h.invoke({ to: "Curie", text: "Ordinary parked message." }, async e => { forwarded.push(e.text); return { isDelivered: true }; });
    assert.deepEqual(res, agentStatus === "running" ? { isDelivered: false, reason: GEMINI_BUSY } : { isDelivered: true });
    assert.deepEqual(forwarded, agentStatus === "running" ? [] : ["Ordinary parked message."]);
  }
  assert.equal(h.runs.length, runsBeforeAnswer);

  // Post-answer running Gemini still steers non-Answer messages; Codex keeps Codex-labelled notices.
  h.setAgents([{ id: longAgentId, name: "Curie", type: GEMINI_TYPE, status: "running" }]);
  setState({ status: "needs_answer", intent: { kind: "answer", turnId: "turn-2" } });
  h.setRun(steerReply("queued"));
  assert.deepEqual(await h.invoke({ to: "Curie", text: "Post-approval redirect." }, async () => assert.fail("Expected steer")), { isDelivered: true });
  assert.equal(h.runs.length, runsBeforeAnswer + 1);
  assert.equal(h.notices.at(-1).message.content[0].text, "Gemini steering queued.");

  h.setAgents([{ id: "cdx-1", name: "Noether", type: CODEX_TYPE, status: "running" }]);
  h.store.set(`native:v2:${longSession}:cdx-1`, { session: longSession, cwd: "/repo", jobId: "task-cdx-1", ownerId: "owner-cdx-1", status: "running" });
  h.setRun(steerReply("applied", null, "task-cdx-1"));
  assert.deepEqual(await h.invoke({ to: "Noether", text: "Codex steer." }), { isDelivered: true });
  assert.equal(h.notices.at(-1).message.content[0].text, "Codex steering applied.");
});

test("parent-bridge drains live Gemini notes once and refuses drain on cancelled or Codex bridges", async t => {
  const dir = makeTempDir("steer-gemini-bridge-"), repo = path.join(dir, "repo"), isoHome = path.join(dir, "isolated");
  fs.mkdirSync(repo, { recursive: true });
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "app.txt"), "hello steering bridge\n");
  assert.equal(run("git", ["add", "app.txt"], { cwd: repo }).status, 0);
  assert.equal(run("git", ["commit", "-m", "initial"], { cwd: repo }).status, 0);
  const env = { ...process.env, CODEX_COMPANION_HOME: isoHome, CODEX_COMPANION_SESSION_ID: "chair-session" };

  // 1. Plain antigravity bridge: workspace_list drain-once, answered ask_parent mixed drain, cancelled ask_parent no-drain.
  seedJob(repo, isoHome, { id: "job-plain", threadId: "thr-plain", turnId: "turn-plain" });
  const plainBridge = startBridge(t, { cwd: repo, env: {
    ...env, [PARENT_BRIDGE_ENV.cwd]: repo, [PARENT_BRIDGE_ENV.jobId]: "job-plain",
    CODEX_COMPANION_BRIDGE_BACKEND: "antigravity", CODEX_COMPANION_BRIDGE_EXEC_CWD: repo
  } });
  const callPlain = async (name, args = {}) => (await plainBridge.request("tools/call", { name, arguments: args })).result;

  await withIsolatedHome(isoHome, () => handoffSteering(repo, "job-plain", {
    deliveryId: "plain-1", text: "Check edge cases in parser.", sessionId: "chair-session", ownerId: "owner-1"
  }));
  const firstList = await callPlain("workspace_list", { depth: 1 });
  assert.equal(firstList.isError, false);
  assert.deepEqual(firstList.content.length, 2);
  assert.equal(firstList.content[1].text, "[Chair steering update — apply immediately]\nCheck edge cases in parser.");
  assert.equal((await callPlain("workspace_list", { depth: 1 })).content.length, 1);

  await withIsolatedHome(isoHome, async () => {
    await queueGeminiNote(repo, "job-plain", "Keep diff under 50 lines.", { source: "chair-steer" });
    await queueGeminiNote(repo, "job-plain", "Do not run rm.", { source: "denial-guidance" });
  });
  const askPromise = callPlain("ask_parent", { question: "Proceed with option A?" });
  await waitForCondition(() => JSON.parse(fs.readFileSync(path.join(resolveStateDir(repo, env), "jobs", "job-plain.json"), "utf8")).pendingQuestion?.id, "ask_parent pending", 20_000);
  await withIsolatedHome(isoHome, () => {
    const job = readJobFile(resolveJobFile(repo, "job-plain"));
    answerQuestion(repo, "job-plain", job.pendingQuestion.id, "Yes, option A.");
  });
  const askRes = await askPromise;
  assert.equal(askRes.content[0].text, "Yes, option A.");
  assert.equal(askRes.content[1].text, "[Chair steering update — apply immediately]\nKeep diff under 50 lines.\n\n[Chair denial guidance]\nDo not run rm.");

  await withIsolatedHome(isoHome, () => queueGeminiNote(repo, "job-plain", "Must remain undrained on cancel.", { source: "chair-steer", deliveryId: "cancel-note" }));
  const cancelAsk = callPlain("ask_parent", { question: "Will be cancelled?" });
  await waitForCondition(() => JSON.parse(fs.readFileSync(path.join(resolveStateDir(repo, env), "jobs", "job-plain.json"), "utf8")).pendingQuestion?.id, "cancel ask_parent pending", 20_000);
  await withIsolatedHome(isoHome, () => updateJob(repo, "job-plain", () => ({ cancelRequested: { reason: "cancelled_by_user", at: new Date().toISOString() } })));
  const cancelledReply = await cancelAsk;
  assert.equal(cancelledReply.content.length, 1);
  assert.doesNotMatch(cancelledReply.content[0].text, /Chair steering update/);
  await withIsolatedHome(isoHome, async () => {
    assert.deepEqual(await finalizeUnconsumedGeminiNotes(repo, "job-plain"), [{ id: "cancel-note", text: "Must remain undrained on cancel." }]);
  });

  // 2. Roundtable antigravity bridge stacks unread footer + steering footer once; Codex bridge never drains Gemini notes.
  const room = createRoom({
    sessionId: "chair-session", workspaceRoot: repo, goal: "Roundtable steering.",
    members: [
      { persona: "critic", model: "gemini-4-neon", effort: "high", backend: "antigravity" },
      { persona: "improver", model: "gpt-6.2-sol", effort: "high", backend: "codex" }
    ]
  }, env);
  const criticWs = room.members.find(m => m.persona === "critic").workspace.path;
  seedJob(criticWs, isoHome, { id: "job-rt", threadId: "thr-rt", turnId: "turn-rt", request: { backend: "antigravity", roundtable: { roomId: room.roomId, persona: "critic" } } });
  const rtBridge = startBridge(t, { cwd: criticWs, env: {
    ...env, [PARENT_BRIDGE_ENV.cwd]: criticWs, [PARENT_BRIDGE_ENV.jobId]: "job-rt",
    CODEX_COMPANION_BRIDGE_BACKEND: "antigravity", CODEX_COMPANION_BRIDGE_EXEC_CWD: criticWs
  } });
  const callRt = async (name, args = {}) => (await rtBridge.request("tools/call", { name, arguments: args })).result;

  postEvent(room.roomId, "chair", { kind: "decision", body: "Scope updated." }, env);
  await withIsolatedHome(isoHome, () => handoffSteering(criticWs, "job-rt", {
    deliveryId: "rt-post-1", text: "Wrap up after posting.", sessionId: "chair-session", ownerId: "owner-1"
  }));
  const postRes = await callRt("forum_post", { kind: "intent", body: "Initial critic post." });
  assert.equal(postRes.content.length, 3);
  assert.match(postRes.content[1].text, /1 unread for you/);
  assert.equal(postRes.content[2].text, "[Chair steering update — apply immediately]\nWrap up after posting.");
  const listAfterPost = await callRt("workspace_list", { depth: 1 });
  assert.equal(listAfterPost.content.length, 2);
  assert.match(listAfterPost.content[1].text, /1 unread for you/);

  const improverWs = room.members.find(m => m.persona === "improver").workspace.path;
  seedJob(improverWs, isoHome, { id: "job-cdx", threadId: "thr-cdx", turnId: "turn-cdx", backend: "codex", request: { backend: "codex", roundtable: { roomId: room.roomId, persona: "improver" } } });
  await withIsolatedHome(isoHome, () => queueGeminiNote(improverWs, "job-cdx", "Untouched by Codex.", { source: "chair-steer" }));
  const cdxBridge = startBridge(t, { cwd: improverWs, env: {
    ...env, [PARENT_BRIDGE_ENV.cwd]: improverWs, [PARENT_BRIDGE_ENV.jobId]: "job-cdx", CODEX_COMPANION_BRIDGE_BACKEND: "codex"
  } });
  assert.equal((await cdxBridge.request("tools/call", { name: "forum_read", arguments: {} })).result.content.length, 1);
});

test("pre-submit throw seals inbox, records unconsumed steers on the job record, and finalize error records blocker+notice", async t => {
  const prevBin = process.env.FUGATO_ANTIGRAVITY_BIN;
  t.after(() => {
    if (prevBin === undefined) delete process.env.FUGATO_ANTIGRAVITY_BIN;
    else process.env.FUGATO_ANTIGRAVITY_BIN = prevBin;
  });

  // Part A: Pre-submit throw seals inbox and persists unconsumedSteers onto the job record.
  const dirA = makeTempDir("steer-presubmit-"), isoHomeA = path.join(dirA, "isolated");
  const fakeA = installFakeAntigravity(dirA, { modelIds: ["gemini-3.8-flash"], currentModel: "gemini-3.8-flash", currentEffort: "medium" });
  process.env.FUGATO_ANTIGRAVITY_BIN = fakeA.binary;
  await withIsolatedHome(isoHomeA, async () => {
    seedJob(dirA, isoHomeA, { id: "job-pre-throw", turnSubmission: null, turnId: null, threadId: null });
    await queueGeminiNote(dirA, "job-pre-throw", "Steer queued before pre-submit throw.", { source: "chair-steer", deliveryId: "pre-throw-1" });
    await assert.rejects(() => runAntigravityTurn(dirA, {
      jobId: "job-pre-throw", model: "gemini-4-neon", prompt: "Fail before prompt.", sandbox: "danger-full-access"
    }), /Unsupported Antigravity model/);
    const inboxFile = resolveJobFile(dirA, "job-pre-throw").replace(/\.json$/, ".steering.json");
    const inbox = JSON.parse(fs.readFileSync(inboxFile, "utf8"));
    assert.ok(inbox.sealedAt, "Pre-submit throw must seal the steering inbox");
    const row = inbox.deliveries.find(entry => entry.deliveryId === "pre-throw-1");
    assert.deepEqual([row.status, row.reason], ["deferred", "turn_ended"]);
    assert.deepEqual(readJobFile(resolveJobFile(dirA, "job-pre-throw")).unconsumedSteers, [
      { id: "pre-throw-1", text: "Steer queued before pre-submit throw." }
    ]);
  });

  // Part B: Corrupt steering inbox at turn end records a blocker and notice instead of silently swallowing.
  const dirB = makeTempDir("steer-finalize-err-"), isoHomeB = path.join(dirB, "isolated");
  const fakeB = installFakeAntigravity(dirB, "normal");
  process.env.FUGATO_ANTIGRAVITY_BIN = fakeB.binary;
  await withIsolatedHome(isoHomeB, async () => {
    // This run owns an unsubmitted job. A live turn would reject a second
    // submission before the corrupt inbox is finalized.
    seedJob(dirB, isoHomeB, { id: "job-corrupt-steer", turnSubmission: null, turnId: null, threadId: null });
    fs.writeFileSync(resolveJobFile(dirB, "job-corrupt-steer").replace(/\.json$/, ".steering.json"), "{corrupt json");
    const result = await runAntigravityTurn(dirB, {
      jobId: "job-corrupt-steer", prompt: "Run with corrupt steering inbox.", sandbox: "danger-full-access"
    });
    assert.ok(result.blockers.some(b => b.code === "steering_finalize_failed"));
    assert.match(result.notice, /Could not finalize Gemini steering inbox/i);
  });
});

test("end-to-end Gemini turn drains mid-turn steer at bridge boundary and reports undrained steers at turn end", async () => {
  // Part A: Live bridge drain once -> no unconsumedSteers at turn end.
  const gateA = path.join(makeTempDir("steer-gate-a-"), "release-a");
  const fA = makeCliFixture({ behavior: "steer-bridge", promptGate: gateA });
  const launchA = JSON.parse(fA.call(["task", "--backend", "antigravity", "--detached", "--json", "Run bridge steering task."]).stdout);
  await waitForCondition(() => fA.stored(launchA.jobId).turnId && fA.stored(launchA.jobId).turnSubmission, "Gemini turn A submitted", 30_000);
  const steerCli = fA.call(["steer", launchA.jobId, "--delivery-id", "e2e-bridge-1", "--owner", launchA.ownerId], "Focus on edge cases now.");
  assert.equal(steerCli.status, 0, steerCli.stderr + steerCli.stdout);
  assert.deepEqual(JSON.parse(steerCli.stdout), { jobId: launchA.jobId, deliveryId: "e2e-bridge-1", status: "queued", fallback: false, reason: null });
  fs.writeFileSync(gateA, "go");
  await waitForCondition(() => fA.stored(launchA.jobId).status === "completed", "Gemini turn A completed", 30_000);

  const replies = fA.acp.state().steerBridgeReplies;
  assert.equal(replies.length, 2);
  assert.equal(replies[0].content[1].text, "[Chair steering update — apply immediately]\nFocus on edge cases now.");
  assert.equal(replies[1].content.length, 1);
  const compactA = JSON.parse(fA.call(["result", launchA.jobId, "--report"]).stdout);
  assert.equal(compactA.unconsumedSteers, undefined);
  assert.equal(isC2Report(compactA), true);

  // Part B: Pure-reasoning turn with undrained steers -> reported in compact report and passes isC2Report.
  const gateB = path.join(makeTempDir("steer-gate-b-"), "release-b");
  const fB = makeCliFixture({ behavior: "normal", promptGate: gateB });
  const launchB = JSON.parse(fB.call(["task", "--backend", "antigravity", "--detached", "--json", "Pure reasoning turn."]).stdout);
  await waitForCondition(() => fB.stored(launchB.jobId).turnId && fB.stored(launchB.jobId).turnSubmission, "Gemini turn B submitted", 30_000);
  for (const [id, text] of [["e2e-undrained-1", "Check null inputs too."], ["e2e-undrained-2", "Add regression test."]]) {
    const res = fB.call(["steer", launchB.jobId, "--delivery-id", id, "--owner", launchB.ownerId], text);
    assert.equal(res.status, 0, res.stderr + res.stdout);
    assert.equal(JSON.parse(res.stdout).status, "queued");
  }
  fs.writeFileSync(gateB, "go");
  await waitForCondition(() => fB.stored(launchB.jobId).status === "completed", "Gemini turn B completed", 30_000);
  const compactB = JSON.parse(fB.call(["result", launchB.jobId, "--report"]).stdout);
  assert.deepEqual(compactB.unconsumedSteers, [
    { id: "e2e-undrained-1", text: "Check null inputs too." },
    { id: "e2e-undrained-2", text: "Add regression test." }
  ]);
  assert.match(compactB.notice, /2 mid-turn steering messages were not delivered/i);
  assert.equal(isC2Report(compactB), true);
});

test("report limits keep full reports within REPORT_LINE_BUDGET (max 3 + omitted) and heavy compact envelopes <= 2000 B", () => {
  const many = [
    ...Array.from({ length: 10 }, (_, i) => ({ id: `steer-${i + 1}`, text: `Instruction ${i + 1}: ` + "x".repeat(400) })),
    { id: "ansi-only", text: "\x1b[31m\u202e\x07" }
  ];
  const cmd = [{ command: "node --test tests/steering-gemini.test.mjs", exitCode: 0, status: "completed" }];
  const full = buildWorkerReport({
    status: 0, backend: "antigravity", rawOutput: "Completed the task.",
    touchedFiles: ["src/a.mjs", "src/b.mjs"], commandExecutions: cmd, unconsumedSteers: many
  }, { jobId: "task-bounded-steers" });
  assert.ok(`${JSON.stringify(full, null, 2)}\n`.split("\n").length <= REPORT_LINE_BUDGET);
  assert.ok((full.unconsumedSteers?.length ?? 0) <= 3);
  assert.equal((full.unconsumedSteers?.length ?? 0) + (full.unconsumedSteersOmitted ?? 0), 10);
  assert.ok((full.unconsumedSteers ?? []).every(e => e.text.length > 0 && e.text.length <= 240));
  assert.match(full.notice, /10 mid-turn steering messages were not delivered/);

  const withEvidence = directReport({ ...full, blockers: [{ code: "check_blocker", message: "Keep this important blocker message intact." }] },
    { id: "task-bounded-steers", workspaceRoot: process.cwd(), request: { backend: "antigravity" }, result: { commandExecutions: cmd } });
  assert.deepEqual(withEvidence.changedFiles, ["src/a.mjs", "src/b.mjs"]);
  assert.equal(withEvidence.checks.ran.length, 1);
  assert.equal(withEvidence.blockers[0].message, "Keep this important blocker message intact.");
  assert.equal((withEvidence.unconsumedSteers?.length ?? 0) + (withEvidence.unconsumedSteersOmitted ?? 0), 10);
  assert.ok(envelopeBytes(withEvidence) <= 2000);
  assert.equal(isC2Report(withEvidence), true);

  const longModel = "gemini-4-neon-" + "m".repeat(186);
  const heavy = directReport({
    ...full, status: "blocked", backend: "antigravity", changedFilesShared: true,
    changedFilesNote: "Concurrent worker edited files in shared workspace: " + "n".repeat(540),
    usage: { inputTokens: 123456, cachedInputTokens: 65432, outputTokens: 9876, reasoningOutputTokens: 4321, totalTokens: 133332 },
    blockers: [{ code: "approval_denied", message: "Antigravity permission denied for heavy envelope test. " + "b".repeat(160) }]
  }, { id: "task-heavy-envelope", workspaceRoot: process.cwd(), request: { backend: "antigravity", model: longModel }, result: { model: longModel, commandExecutions: cmd } });
  assert.ok(envelopeBytes(heavy) <= 2000);
  assert.equal(isC2Report(heavy), true);
  assert.equal((heavy.unconsumedSteers?.length ?? 0) + (heavy.unconsumedSteersOmitted ?? 0), 10);
  assert.ok(reportMarkdown({ text: JSON.stringify(heavy) }, { viewport: { columns: 120 } }));

  for (const bad of [
    { unconsumedSteers: [] },
    { unconsumedSteers: Array.from({ length: 4 }, (_, i) => ({ id: `s${i}`, text: "a" })) },
    { unconsumedSteers: [{ id: "bad id", text: "a" }] },
    { unconsumedSteers: [{ id: "a".repeat(65), text: "a" }] },
    { unconsumedSteers: [{ id: "s1", text: "" }] },
    { unconsumedSteers: [{ id: "s1", text: "a", extra: 1 }] },
    { unconsumedSteersOmitted: -1 }
  ]) {
    assert.equal(isC2Report({ ...withEvidence, ...bad }), false, JSON.stringify(bad));
  }
  // Truncating an unconsumed steering excerpt at a surrogate-pair emoji boundary avoids lone surrogates.
  const prefix = "x".repeat(239);
  const unicodeReport = buildWorkerReport({ rawOutput: "Finished.", status: 0, unconsumedSteers: [{ id: "unicode", text: prefix + "😀" }] }, { jobId: "unicode" });
  assert.equal(unicodeReport.unconsumedSteers[0].text, prefix);
  const unicodeDelivered = JSON.parse(JSON.stringify(directReport(unicodeReport)));
  assert.equal(unicodeDelivered.unconsumedSteers[0].text, prefix);
  assert.ok(isC2Report(unicodeDelivered));
});

test("a failed bridge reply keeps the note in flight and reports uncertain delivery without replay", async t => {
  const dir = makeTempDir("bridge-lost-reply-"), isoHome = path.join(dir, "isolated"), id = "lost-reply";
  fs.mkdirSync(isoHome, { recursive: true });
  await withIsolatedHome(isoHome, async () => {
    seedJob(dir, isoHome, { id });
    const jobFile = resolveJobFile(dir, id), inbox = jobFile.replace(/\.json$/, ".steering.json");
    await queueGeminiNote(dir, id, "Check this change.", { deliveryId: "steer-7" });
    const snapshot = path.join(dir, "at-write.json"), preload = path.join(dir, "fail-output.cjs");
    fs.writeFileSync(preload, `const fs = require("node:fs");
      const write = process.stdout.write.bind(process.stdout);
      process.stdout.write = (chunk, ...args) => {
        if (JSON.parse(chunk).id !== 7) return write(chunk, ...args);
        fs.copyFileSync(${JSON.stringify(inbox)}, ${JSON.stringify(snapshot)});
        args.find(arg => typeof arg === "function")?.(new Error("simulated lost write"));
        return false;
      };`);
    const child = spawn(process.execPath, ["-r", preload, bridgeScript], { cwd: dir, stdio: ["pipe", "pipe", "inherit"],
      env: { ...process.env, CODEX_COMPANION_HOME: isoHome, CODEX_COMPANION_BRIDGE_BACKEND: "antigravity",
        [PARENT_BRIDGE_ENV.cwd]: dir, [PARENT_BRIDGE_ENV.jobId]: id } });
    t.after(() => { try { child.kill("SIGKILL"); } catch {} });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "ask_parent", arguments: { question: "" } } })}\n`);
    await waitForCondition(() => fs.existsSync(snapshot), "bridge write", 4000);
    const [atWrite] = JSON.parse(fs.readFileSync(snapshot, "utf8")).deliveries;
    assert.deepEqual([atWrite.status, atWrite.text], ["submitting", "Check this change."]);
    assert.deepEqual(await drainGeminiNotes(dir, id), []);
    const unconsumedSteers = await finalizeUnconsumedGeminiNotes(dir, id);
    assert.deepEqual(unconsumedSteers, [{ id: "steer-7", text: atWrite.text, status: "unknown" }]);
    const [row] = JSON.parse(fs.readFileSync(inbox, "utf8")).deliveries;
    assert.deepEqual([row.status, typeof row.textHash, row.text], ["unknown", "string", undefined]);
    const receipt = await handoffSteering(dir, id, { deliveryId: row.deliveryId, text: atWrite.text, sessionId: "chair-session", ownerId: "owner-1" });
    assert.deepEqual([receipt.status, receipt.fallback], ["unknown", false]);
    const report = directReport(buildWorkerReport({ status: 0, rawOutput: "Finished.", unconsumedSteers }, { jobId: id }));
    assert.deepEqual(report.unconsumedSteers, unconsumedSteers);
    assert.match(report.notice, /unknown/i);
    assert.doesNotMatch(report.notice, /resend with SendMessage/i);
    assert.ok(isC2Report(report));
  });
});

test("expired unanswered slots allow steering and human status offers no answer action", async () => {
  const dir = makeTempDir("expired-steer-"), isoHome = path.join(dir, "isolated"), id = "expired-slot";
  fs.mkdirSync(isoHome, { recursive: true });
  await withIsolatedHome(isoHome, async () => {
    const job = seedJob(dir, isoHome, { id, phase: "needs_answer", pendingQuestion: { id: "old", text: "Expired?", options: [], expiresAt: Date.now() - 1 } });
    assert.equal(progressSnapshot(job).status, "running");
    const receipt = await handoffSteering(dir, id, { deliveryId: "fresh", text: "Continue.", sessionId: "chair-session", ownerId: "owner-1" });
    assert.deepEqual([receipt.status, receipt.fallback], ["queued", false]);
    assert.doesNotMatch(renderJobStatusReport(job), /Waiting for an answer|Answer it|Expired\?|needs_answer/);
  });
});
