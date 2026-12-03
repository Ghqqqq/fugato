import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { installFakeAntigravity } from "./fake-antigravity-fixture.mjs";
import { initGitRepo, makeTempDir, waitForCondition, writeExecutable } from "./helpers.mjs";
import { AcpClient } from "../plugins/codex/scripts/lib/acp-client.mjs";
import { acpProcessGone } from "../plugins/codex/scripts/lib/acp-process.mjs";
import { runAntigravityTurn } from "../plugins/codex/scripts/lib/antigravity.mjs";
import { tryAcquireConcurrency } from "../plugins/codex/scripts/lib/concurrency.mjs";
import { answerQuestion, PARENT_BRIDGE_ENV } from "../plugins/codex/scripts/lib/job-runtime.mjs";
import { contextSetup } from "../plugins/codex/scripts/lib/setup-config.mjs";
import { readJobFile, resolveJobFile, unresolvedTask, updateJob, upsertJob, writeJobFile } from "../plugins/codex/scripts/lib/state.mjs";
import { reconcileLostTurn } from "../plugins/codex/scripts/codex-companion.mjs";

const cli = fileURLToPath(new URL("../plugins/codex/scripts/codex-companion.mjs", import.meta.url));
const fugato = fileURLToPath(new URL("../plugins/codex/bin/fugato", import.meta.url));
const bridgeScript = fileURLToPath(new URL("../plugins/codex/scripts/parent-bridge-mcp.mjs", import.meta.url));

function fixture() {
  const dir = makeTempDir("acp-lifecycle-"), repo = path.join(dir, "repo");
  fs.mkdirSync(repo);
  initGitRepo(repo);
  const executable = path.join(dir, "agy"), events = path.join(dir, "requests.jsonl");
  fs.writeFileSync(events, "");
  writeExecutable(executable, "#!" + process.execPath + "\n" + String.raw`
const fs = require("node:fs"), readline = require("node:readline"), { spawn } = require("node:child_process");
if (process.argv.includes("--help")) process.exit(0);
const { ACP_MODE: mode, ACP_EVENTS: file } = process.env;
let sessionId = process.env.ACP_SESSION_ID || "session-" + process.pid;
const configOptions = [{ id: "model", type: "select", currentValue: "gemini-fixture",
  options: [{ value: "gemini-fixture", name: "Gemini fixture" }] }];
const send = message => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
readline.createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line);
  fs.appendFileSync(file, JSON.stringify({ pid: process.pid, method, params }) + "\n");
  if (method === "initialize") send({ id, result: { protocolVersion: 1, agentInfo: { name: "agy", version: "1.5.16" },
    agentCapabilities: { loadSession: true } } });
  if (method === "session/new") send({ id, result: { sessionId, configOptions } });
  if (method === "session/load") {
    sessionId = params.sessionId;
    if (mode !== "hold-load") send({ id, result: { configOptions } });
  }
  if (method === "session/prompt" && mode === "orphan") {
    // The group leader exits on SIGTERM. Its tool survives until SIGKILL.
    spawn(process.execPath, ["-e",
      'process.on("SIGTERM", () => {}); require("node:fs").writeFileSync(process.env.ACP_EVENTS + ".tool", String(process.pid)); setInterval(() => {}, 1000)'],
      { stdio: "ignore" });
  }
  if (method === "session/prompt" && mode === "complete") {
    const answer = { status: "completed", summary: "The assignment is complete.", key_findings: ["Fixture finding"],
      assumptions: [], verification: ["Fixture check"], blockers: [], question: null };
    send({ method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: JSON.stringify(answer) } } } });
    send({ id, result: { stopReason: "end_turn", usage: { inputTokens: 9, outputTokens: 3, totalTokens: 12 } } });
  }
  if (method === "session/prompt" && mode === "survive-eof") setInterval(() => {}, 1000);
  // A held prompt deliberately receives no session/cancel acknowledgement.
});
`);
  const env = { ...buildEnv(dir), FUGATO_ANTIGRAVITY_BIN: executable, ACP_EVENTS: events,
    CODEX_COMPANION_BIN: path.join(dir, "missing-codex"), CODEX_COMPANION_SESSION_ID: "acp-lifecycle" };
  const command = (args, { mode = "complete", status = 0, script = cli, direct = false } = {}) => {
    const run = spawnSync(process.execPath, [script, ...args], { cwd: repo, env: { ...env, ACP_MODE: mode },
      encoding: "utf8", timeout: 30000, killSignal: "SIGKILL" });
    assert.equal(run.status, status, run.error?.message ?? (run.stderr + run.stdout));
    return JSON.parse(direct ? run.stdout.trim().split("\n").at(-1) : run.stdout);
  };
  const job = id => JSON.parse(fs.readFileSync(resolveJobFile(repo, id), "utf8"));
  const requests = method => fs.readFileSync(events, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse)
    .filter(request => request.method === method);
  const launch = (mode, ...flags) => command(["task", "--backend", "antigravity", "--detached", "--json", ...flags, "Run the assignment."], { mode });
  const complete = (...flags) => command(["task", ...flags, "--direct", "Finish the follow-up."], { direct: true });
  return { command, complete, launch, job, requests, dir, repo, env, events, executable };
}

const alive = pid => {
  try { process.kill(pid, 0); return true; }
  catch (error) { if (error.code === "ESRCH") return false; throw error; }
};
async function killWorker(f, id) {
  const { pid } = f.job(id);
  process.kill(pid, "SIGKILL");
  await waitForCondition(() => !alive(pid), "worker exit", 15000);
}

test("a follow-up killed before session/prompt is recorded as notStarted and can continue", async () => {
  const f = fixture();
  const first = f.complete("--backend", "antigravity");
  const follow = f.command(["task", "--continue", first.jobId, "--detached", "--json", "Run the assignment."], { mode: "hold-load" });
  await waitForCondition(() => f.requests("session/load").length, "pending session/load", 30000);
  assert.equal(f.job(follow.jobId).turnSubmission, null);
  await killWorker(f, follow.jobId);
  const next = f.complete("--continue", follow.jobId);
  const lost = f.job(follow.jobId);
  assert.equal(lost.status, "failed");
  assert.equal(lost.turnResolution, "notStarted");
  assert.equal(lost.result.turnEnded, true);
  assert.equal(unresolvedTask(lost), false);
  assert.equal(next.status, "completed");
  assert.equal(f.job(next.jobId).threadId, f.job(first.jobId).threadId);
  assert.equal(f.requests("session/prompt").length, 2);
});

test("implicit --resume-last recovers a crashed ACP worker before resuming its thread", async () => {
  const f = fixture(), first = f.launch("hold");
  await waitForCondition(() => f.requests("session/prompt").length, "prompt", 30000);
  const original = f.job(first.jobId);
  await killWorker(f, first.jobId);
  await waitForCondition(() => !alive(original.acpProcessPid), "ACP exit on EOF", 15000);
  const next = f.complete("--backend", "antigravity", "--resume-last");
  assert.equal(next.status, "completed");
  assert.equal(f.job(next.jobId).threadId, original.threadId);
  assert.equal(f.job(first.jobId).turnResolution, "unknown");
});

test("an unacknowledged cancel records process exit and reports a usable continuation", async () => {
  const f = fixture(), { jobId } = f.launch("hold");
  await waitForCondition(() => f.requests("session/prompt").length, "prompt", 30000);
  const cancelled = f.command(["cancel", jobId, "--json"], { status: 2 });
  assert.equal(cancelled.confirmation, "unconfirmed");
  const lost = f.job(jobId);
  assert.equal(lost.status, "cancelled");
  assert.equal(lost.acpProcessExited, true);
  assert.equal(lost.result.interruptionConfirmed, false);
  assert.equal(lost.result.turnEnded, true);
  assert.equal(lost.turnResolution, "unknown");
  assert.equal(unresolvedTask(lost), false);
  const details = f.command(["result", jobId, "--details"], { status: 1 });
  assert.match(details.recovery.detail, /outcome is unknown/i);
  assert.doesNotMatch(JSON.stringify(details), /"cancelCommand"|"thread_busy"/);
  assert.ok(details.continuationCommand.includes(`--continue '${jobId}'`));
  const next = f.complete("--continue", jobId);
  assert.equal(next.status, "completed");
  assert.equal(f.job(next.jobId).threadId, lost.threadId);
  assert.equal(f.requests("session/cancel").length, 1);
  assert.equal(f.requests("session/prompt").length, 2);
});

test("cancelling a crashed worker by name stops its ACP group including a stubborn tool", async t => {
  const f = fixture();
  const { jobId } = f.launch("orphan", "--name", "OrphanWorker");
  await waitForCondition(() => fs.existsSync(f.events + ".tool"), "tool startup", 30000);
  const tool = Number(fs.readFileSync(f.events + ".tool", "utf8")), lost = f.job(jobId);
  t.after(() => {
    for (const pid of [tool, lost.acpProcessPid]) if (alive(pid)) process.kill(pid, "SIGKILL");
  });
  await killWorker(f, jobId);
  assert.ok(alive(lost.acpProcessPid) && alive(tool));
  const cancelled = f.command(["cancel", "OrphanWorker", "--json"], { script: fugato, status: 2 });
  assert.equal(cancelled.confirmation, "unconfirmed");
  await waitForCondition(() => !alive(lost.acpProcessPid) && !alive(tool), "orphaned group exit", 15000);
  assert.equal(f.job(jobId).acpProcessExited, true);
  assert.equal(f.job(jobId).result.interruptionConfirmed, false);
  assert.equal(f.job(jobId).turnResolution, "unknown");
  const next = f.complete("--to", "OrphanWorker");
  assert.equal(next.status, "completed");
  assert.equal(f.job(next.jobId).threadId, lost.threadId);
  assert.equal(f.requests("session/prompt").length, 2);
});

test("recovery publishes only the ended result artifact for the exact ACP assignment", async () => {
  const f = fixture(), { jobId } = f.complete("--backend", "antigravity");
  const original = f.job(jobId), bytes = fs.readFileSync(original.resultFile, "utf8");
  if (process.platform !== "win32") assert.equal(original.acpProcessExited, true);
  const saved = JSON.parse(bytes);
  const losePublication = () => updateJob(f.repo, jobId, () => ({ status: "running", phase: "working",
    pid: original.acpProcessPid, completedAt: null, recovered: false, result: null, report: null, recovery: null, turnResolution: null }));
  losePublication();
  const report = f.command(["result", jobId, "--details"]);
  const recovered = f.job(jobId);
  assert.equal(report.status, "completed");
  assert.equal(recovered.turnResolution, "completed");
  assert.equal(recovered.result.status, 0);
  assert.equal(recovered.result.turnEnded, true);
  assert.deepEqual(recovered.result.structured.keyFindings, ["Fixture finding"]);
  assert.deepEqual(recovered.result.usage, { inputTokens: 9, outputTokens: 3, totalTokens: 12 });
  assert.equal(fs.readFileSync(original.resultFile, "utf8"), bytes);

  for (const mismatch of [{ jobId: "other-job" }, { threadId: "other-session" }, { turnId: "other-turn" }, { turnEnded: false }]) {
    losePublication();
    fs.writeFileSync(original.resultFile, JSON.stringify({ ...saved, ...mismatch }));
    await reconcileLostTurn(f.repo, f.job(jobId));
    assert.equal(f.job(jobId).turnResolution, "unknown");
  }
  // Cancelling a dead ACP worker with a mismatched artifact preserves cancelled/unconfirmed/unknown.
  losePublication();
  updateJob(f.repo, jobId, () => ({ pid: 2147483647, acpProcessExited: true }));
  fs.writeFileSync(original.resultFile, JSON.stringify({ ...saved, jobId: "other-job" }));
  const cancelled = f.command(["cancel", jobId, "--json"], { status: 2 });
  assert.equal(cancelled.confirmation, "unconfirmed");
  const settled = f.job(jobId);
  assert.deepEqual([settled.status, settled.report.status, settled.result.workerStatus], ["cancelled", "cancelled", "cancelled"]);
  assert.equal(settled.result.interruptionReason, "cancelled_by_user");
  assert.equal(settled.result.interruptionConfirmed, false);
  assert.equal(settled.turnResolution, "unknown");
  assert.equal(f.requests("session/prompt").length, 1);
});

test("an accepted cancellation is honored when recovering an ended ACP result", () => {
  const f = fixture(), { jobId } = f.complete("--backend", "antigravity");
  const original = f.job(jobId);
  updateJob(f.repo, jobId, () => ({ status: "running", phase: "working", pid: original.acpProcessPid,
    completedAt: null, result: null, report: null, cancelRequested: { reason: "cancelled_by_user", at: new Date().toISOString() } }));
  const details = f.command(["result", jobId, "--details"], { status: 1 });
  const recovered = f.job(jobId), artifact = JSON.parse(fs.readFileSync(original.resultFile, "utf8"));
  assert.equal(details.status, "cancelled");
  assert.equal(details.interruptionReason, "cancelled_by_user");
  assert.ok(details.continuationCommand.includes(jobId));
  assert.equal(recovered.status, "cancelled");
  assert.equal(recovered.turnResolution, "completed");
  for (const payload of [recovered.result, artifact]) {
    assert.equal(payload.status, 1);
    assert.equal(payload.workerStatus, "cancelled");
    assert.equal(payload.interruptionReason, "cancelled_by_user");
    assert.equal(payload.interruptionConfirmed, false);
    assert.deepEqual(payload.structured, original.result.structured);
    assert.deepEqual(payload.usage, original.result.usage);
    assert.equal(payload.rawOutput, original.result.rawOutput);
  }
});

test("a newer detached agy acp survives cancellation of a job that recorded the same PID", async t => {
  const f = fixture(), { jobId } = f.launch("hold");
  await waitForCondition(() => f.requests("session/prompt").length, "prompt", 30000);
  const original = f.job(jobId);
  assert.ok(Number.isFinite(Date.parse(original.acpProcessRecordedAt)));
  assert.equal(typeof original.acpProcessStart, "string");
  assert.ok(original.acpProcessStart.length > 0);
  await killWorker(f, jobId);
  await waitForCondition(() => !alive(original.acpProcessPid), "ACP exit on EOF", 15000);

  const replacement = spawn(f.executable, ["acp"], { detached: true, stdio: ["pipe", "ignore", "ignore"], env: f.env });
  t.after(() => replacement.kill("SIGKILL"));
  replacement.stdin.write(JSON.stringify({ id: 1, method: "initialize" }) + "\n");
  await waitForCondition(() => f.requests("initialize").some(request => request.pid === replacement.pid), "replacement ACP startup", 15000);
  updateJob(f.repo, jobId, () => ({ acpProcessPid: replacement.pid }));
  const olderStart = original.acpProcessStart.startsWith("ps:") ? "ps:Wed Jan  1 00:00:00 2020"
    : original.acpProcessStart.startsWith("linux:") ? "linux:00000000-0000-0000-0000-000000000000:1"
    : "win:2020-01-01T00:00:00.000Z";
  assert.notEqual(f.job(jobId).acpProcessStart, olderStart);
  // Restore an older start identity so the replacement PID represents PID reuse without sleeping.
  updateJob(f.repo, jobId, () => ({ acpProcessRecordedAt: "2020-01-01T00:00:00.000Z", acpProcessStart: olderStart }));
  f.command(["cancel", jobId, "--json"], { status: 2 });
  assert.ok(alive(replacement.pid));
  assert.equal(f.job(jobId).acpProcessExited, true);
  assert.equal(f.job(jobId).turnResolution, "unknown");
});

test("a live ACP prompt sharing a Codex thread handle does not block a Codex continuation", async t => {
  const f = fixture();
  installFakeCodex(f.dir);
  f.env.CODEX_COMPANION_BIN = path.join(f.dir, "codex");
  const first = f.complete("--backend", "codex");
  const threadId = f.job(first.jobId).threadId;
  f.env.ACP_SESSION_ID = threadId;
  const acp = f.launch("hold");
  await waitForCondition(() => f.requests("session/prompt").length, "colliding ACP prompt", 30000);
  t.after(() => f.command(["cancel", acp.jobId, "--json"], { status: 2 }));
  assert.equal(f.job(acp.jobId).threadId, threadId);
  const next = f.complete("--continue", first.jobId);
  assert.equal(next.status, "completed");
  assert.equal(f.job(next.jobId).threadId, threadId);
  assert.equal(f.job(acp.jobId).status, "running");
  assert.equal(f.requests("session/cancel").length, 0);
  assert.equal(f.requests("session/prompt").length, 1);
});

test("ACP admission in another workspace protects a dead worker's live prompt", async t => {
  const f = fixture(), { jobId } = f.launch("survive-eof");
  await waitForCondition(() => f.requests("session/prompt").length, "prompt", 30000);
  const original = f.job(jobId);
  t.after(() => { if (alive(original.acpProcessPid)) process.kill(original.acpProcessPid, "SIGKILL"); });
  await killWorker(f, jobId);
  const other = makeTempDir("acp-other-workspace-");
  initGitRepo(other);
  const blocked = f.command(["task", "--backend", "antigravity", "--thread", original.threadId,
    "--cwd", other, "--sandbox", "danger-full-access", "--direct", "Continue elsewhere."], { direct: true, status: 2 });
  assert.equal(blocked.status, "blocked");
  const blocker = blocked.blockers.find(item => item.code === "thread_busy");
  assert.ok(blocker?.cancelCommand.includes(jobId));
  assert.ok(blocker.recoveryCommand.includes(jobId));
  assert.equal(f.requests("session/load").length, 0);
  assert.equal(f.requests("session/prompt").length, 1);
  assert.ok(alive(original.acpProcessPid));
});

test("ACP admission blocks on a missing private job in another workspace", () => {
  const f = fixture(), threadId = "missing-private-acp-thread";
  upsertJob(f.repo, { id: "missing-acp-job", workspaceRoot: f.repo, backend: "antigravity",
    threadId, jobClass: "task", status: "running" });
  assert.equal(fs.existsSync(resolveJobFile(f.repo, "missing-acp-job")), false);
  const other = makeTempDir("acp-missing-record-");
  initGitRepo(other);
  const blocked = f.command(["task", "--backend", "antigravity", "--thread", threadId,
    "--cwd", other, "--sandbox", "danger-full-access", "--direct", "Continue elsewhere."], { direct: true, status: 2 });
  const blocker = blocked.blockers.find(item => item.code === "thread_busy");
  assert.equal(blocked.status, "blocked");
  assert.match(blocker.message, /ownership.*unknown.*incomplete/i);
  assert.equal(blocker.predecessorJobId, undefined);
  assert.equal(blocker.cancelCommand, undefined);
  assert.equal(blocker.recoveryCommand, undefined);
  assert.equal(f.requests("session/load").length, 0);
  assert.equal(f.requests("session/prompt").length, 0);
});

test("legacy Codex recovery and terminal cleanup stay isolated from a colliding ACP job", t => {
  // Fake Codex allocates the same first thread in each fixture. Give its
  // global thread inventory the same isolated home as this fixture's runtime.
  const previous = process.env.CODEX_COMPANION_HOME;
  process.env.CODEX_COMPANION_HOME = makeTempDir("codex-turn-attribution-");
  t.after(() => { process.env.CODEX_COMPANION_HOME = previous; });
  const f = fixture();
  installFakeCodex(f.dir);
  f.env.CODEX_COMPANION_BIN = path.join(f.dir, "codex");
  const { jobId } = f.complete("--backend", "codex");
  const original = f.job(jobId);
  const { backend, ...legacyRequest } = original.request;

  // Part 1: missing turn ID recovers via thread/read alongside an unsubmitted ACP job.
  const acp = { id: "colliding-acp", workspaceRoot: f.repo, backend: "antigravity", threadId: original.threadId,
    turnSubmission: null, turnId: null, startedAt: original.startedAt, jobClass: "task", status: "running", pid: process.pid };
  upsertJob(f.repo, acp); writeJobFile(f.repo, acp.id, acp);
  const lost = updateJob(f.repo, jobId, () => ({ backend: undefined, request: legacyRequest, turnId: null,
    result: null, report: null, status: "failed", pid: null }));
  assert.ok(lost.turnSubmission);
  assert.equal(unresolvedTask(lost), true);
  f.command(["status", jobId, "--json"]);
  const recovered = f.job(jobId);
  assert.equal(recovered.status, "completed");
  assert.equal(recovered.recovery.source, "thread/read");
  assert.equal(recovered.recovery.turnId, original.turnId);
  assert.equal(f.job(acp.id).turnSubmission, null);

  // Part 2: cancelling a never-submitted legacy Codex job cleans Codex terminals while ACP is live on the same handle.
  const liveAcp = { ...acp, turnId: "acp-active" };
  upsertJob(f.repo, liveAcp); writeJobFile(f.repo, liveAcp.id, liveAcp);
  updateJob(f.repo, jobId, () => ({ backend: undefined, request: legacyRequest, turnId: null,
    turnSubmission: null, result: null, report: null, recovery: null, recovered: false, status: "failed", pid: null }));
  const cancel = f.command(["cancel", jobId, "--json"]);
  assert.equal(f.job(jobId).recovery.turnStatus, "notStarted");
  assert.equal(cancel.turnInterruptAttempted, false);
  assert.equal(cancel.backgroundTerminals.cleaned, true);
  const requests = fs.readFileSync(path.join(f.dir, "fake-codex-state.json.requests.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
  assert.deepEqual(requests.filter(r => r.method === "thread/backgroundTerminals/clean").map(r => r.params.threadId), [original.threadId]);
  assert.deepEqual(f.job(liveAcp.id), liveAcp);
});

test("ACP admission ignores a missing private Codex job with the same handle in another workspace", () => {
  const f = fixture(), first = f.complete("--backend", "antigravity");
  const { threadId } = f.job(first.jobId);
  const other = makeTempDir("legacy-codex-index-");
  initGitRepo(other);
  upsertJob(other, { id: "missing-codex", workspaceRoot: other, threadId, jobClass: "task", status: "running" });
  assert.equal(fs.existsSync(resolveJobFile(other, "missing-codex")), false);
  const next = f.complete("--continue", first.jobId);
  assert.equal(next.status, "completed");
  assert.deepEqual(f.requests("session/load").map(request => request.params.sessionId), [threadId]);
});

test("parent questions reach their own backend when ACP and Codex share thread and turn handles", async t => {
  const f = fixture(), threadId = "shared-thread", turnId = "shared-turn";
  const agy = { id: "acp-bridge-job", workspaceRoot: f.repo, backend: "antigravity", request: { backend: "antigravity" }, threadId, turnId, status: "running", pid: process.pid };
  const codex = { id: "legacy-bridge-job", workspaceRoot: f.repo, threadId, turnId, status: "running", pid: process.pid };
  for (const job of [agy, codex]) { upsertJob(f.repo, job); writeJobFile(f.repo, job.id, job); }
  const jobEnv = { [PARENT_BRIDGE_ENV.cwd]: f.repo, [PARENT_BRIDGE_ENV.jobId]: agy.id, CODEX_COMPANION_BRIDGE_BACKEND: "antigravity" };
  const threadEnv = { [PARENT_BRIDGE_ENV.cwd]: f.repo, [PARENT_BRIDGE_ENV.threadId]: threadId };
  for (const [target, other, binding] of [
    [agy.id, codex.id, jobEnv],
    [agy.id, codex.id, { ...threadEnv, CODEX_COMPANION_BRIDGE_BACKEND: "antigravity" }],
    [codex.id, agy.id, threadEnv]
  ]) {
    const bridge = spawn(process.execPath, [bridgeScript], { cwd: f.repo, env: { ...f.env, ...binding }, stdio: ["pipe", "pipe", "inherit"] });
    t.after(() => bridge.kill());
    let reply;
    createInterface({ input: bridge.stdout }).on("line", line => { reply = JSON.parse(line); });
    bridge.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {
      name: "ask_parent", arguments: { question: "Which sample?" }
    } }) + "\n");
    await waitForCondition(() => reply || f.job(target).pendingQuestion || f.job(other).pendingQuestion, "bridge question", 15000);
    assert.ok(!f.job(other).pendingQuestion);
    const pending = f.job(target).pendingQuestion;
    assert.equal(pending?.text, "Which sample?");
    answerQuestion(f.repo, target, pending.id, "Sample B");
    await waitForCondition(() => reply, "bridge answer", 15000);
    assert.equal(reply.result.content[0].text, "Sample B");
    bridge.stdin.end();
  }
});

test("concurrency admission skips acpProcessGone for live antigravity wrappers and probes dead wrappers out of lock", () => {
  const dir = makeTempDir("acp-concurrency-"), env = buildEnv(dir);
  const concurrencyDir = path.join(env.CODEX_COMPANION_HOME, "duet", "concurrency");
  const slotsFile = path.join(concurrencyDir, "slots.json");
  const liveJob = path.join(dir, "live-acp.json"), nextJob = path.join(dir, "next-acp.json");
  const write = (file, data) => fs.writeFileSync(file, JSON.stringify(data), { mode: 0o600 });
  write(liveJob, { id: "live-acp", backend: "antigravity", request: { backend: "antigravity" },
    acpProcessPid: process.pid, acpProcessExited: false, turnId: "acp-live", turnSubmission: { at: new Date().toISOString() } });
  write(nextJob, { id: "next-acp", backend: "antigravity", request: { backend: "antigravity" } });

  const first = tryAcquireConcurrency({ limit: 1, jobFile: liveJob, env, backend: "antigravity" });
  assert.ok(first);
  first.submitted();

  let probeCalls = 0;
  const spyProbe = job => {
    probeCalls++;
    assert.equal(fs.existsSync(path.join(concurrencyDir, ".state-lock")), false,
      "acpProcessGone must never execute while holding the concurrency lock");
    return acpProcessGone(job);
  };
  assert.equal(tryAcquireConcurrency({ limit: 1, jobFile: nextJob, env, backend: "antigravity", acpProcessGone: spyProbe }), null);
  const second = tryAcquireConcurrency({ limit: 2, jobFile: nextJob, env, backend: "antigravity", acpProcessGone: spyProbe });
  assert.ok(second);
  second.release();
  assert.equal(probeCalls, 0);

  const dead = spawnSync(process.execPath, ["-e", ""], { encoding: "utf8" });
  assert.equal(dead.status, 0);
  assert.equal(alive(dead.pid), false);
  const saved = JSON.parse(fs.readFileSync(slotsFile, "utf8"));
  saved[0].pid = dead.pid;
  write(slotsFile, saved);
  write(liveJob, { id: "live-acp", backend: "antigravity", request: { backend: "antigravity" },
    acpProcessPid: dead.pid, acpProcessExited: false, turnId: "acp-live", turnSubmission: { at: new Date().toISOString() } });

  assert.equal(tryAcquireConcurrency({ limit: 1, jobFile: nextJob, env, backend: "antigravity",
    acpProcessGone: () => { probeCalls++; return false; } }), null);
  assert.equal(probeCalls, 1);

  const reclaimed = tryAcquireConcurrency({ limit: 1, jobFile: nextJob, env, backend: "antigravity", acpProcessGone: spyProbe });
  assert.ok(reclaimed);
  assert.equal(probeCalls, 2);
  reclaimed.release();

  write(slotsFile, saved);
  write(liveJob, { id: "live-acp", backend: "antigravity", request: { backend: "antigravity" },
    acpProcessPid: dead.pid, acpProcessExited: true, turnId: "acp-live", turnSubmission: { at: new Date().toISOString() } });
  const exited = tryAcquireConcurrency({ limit: 1, jobFile: nextJob, env, backend: "antigravity", acpProcessGone: spyProbe });
  assert.ok(exited);
  assert.equal(probeCalls, 2);
  exited.release();
});

test("simulated win32 enumeration failure sets ACP_TREE_UNCONFIRMED, retains submitted slot, and records blocker", async t => {
  const dir = makeTempDir("acp-win32-unconfirmed-");
  const isolated = path.join(dir, "isolated");
  const prevHome = process.env.CODEX_COMPANION_HOME, prevBin = process.env.FUGATO_ANTIGRAVITY_BIN;
  const fake = installFakeAntigravity(dir, "normal");
  process.env.CODEX_COMPANION_HOME = isolated;
  process.env.FUGATO_ANTIGRAVITY_BIN = fake.binary;
  const slotsFile = path.join(isolated, "duet", "concurrency", "slots.json");
  t.after(() => {
    if (prevHome === undefined) delete process.env.CODEX_COMPANION_HOME;
    else process.env.CODEX_COMPANION_HOME = prevHome;
    if (prevBin === undefined) delete process.env.FUGATO_ANTIGRAVITY_BIN;
    else process.env.FUGATO_ANTIGRAVITY_BIN = prevBin;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  contextSetup({ env: process.env, maxConcurrent: 1 });
  const jobId = "job-win32-unconfirmed";
  const job = { id: jobId, workspaceRoot: dir, backend: "antigravity", status: "running", pid: process.pid, request: { backend: "antigravity" } };
  upsertJob(dir, job);
  writeJobFile(dir, jobId, job);

  const failingRunner = (command, args) => (/powershell\.exe$/i.test(command)
    ? { command, args, status: 1, signal: null, stdout: "", stderr: "WMI Win32_Process enumeration failed", error: null }
    : { command, args, status: 128, signal: null, stdout: "", stderr: "Process not found", error: null });
  const originalClose = AcpClient.prototype.close;
  t.mock.method(AcpClient.prototype, "close", function () {
    return originalClose.call(this, { platform: "win32", runCommandImpl: failingRunner });
  });

  const result = await runAntigravityTurn(dir, { jobId, prompt: "Complete the fixture task.", sandbox: "danger-full-access" });
  assert.equal(result.acpProcessExited, false);
  assert.equal(result.acpTreeCleanupUnconfirmed, true);
  assert.ok(result.blockers.some(blocker => blocker.code === "acp_tree_unconfirmed"));

  const stored = readJobFile(resolveJobFile(dir, jobId));
  assert.equal(stored.acpProcessExited, false);
  assert.equal(stored.acpTreeCleanupUnconfirmed, true);
  const slots = JSON.parse(fs.readFileSync(slotsFile, "utf8"));
  assert.equal(slots.length, 1);
  assert.equal(slots[0].submitted, true);
  assert.equal(tryAcquireConcurrency({ limit: 1, env: process.env }), null);
});
