import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { performance } from "node:perf_hooks";
import fs from "node:fs";
import path from "node:path";
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

import { isolatedCodexCommand } from "../plugins/codex/scripts/lib/codex-home.mjs";
import { buildEnv as fixtureEnv, installFakeCodex as generateFakeCodex } from "./fake-codex-fixture.mjs";
import { initGitRepo, linkStaticExecutable, makeTempDir, run, requireLocalSockets, readyBroker } from "./helpers.mjs";
import { CodexAppServerClient } from "../plugins/codex/scripts/lib/app-server.mjs";
import { loadBrokerSession } from "../plugins/codex/scripts/lib/broker-lifecycle.mjs";
import { getCodexAuthStatus } from "../plugins/codex/scripts/lib/codex.mjs";
import { getWorkingTreeState } from "../plugins/codex/scripts/lib/git.mjs";
import { buildSingleJobSnapshot, buildStatusSnapshot, readStoredJob, resolveResultJob } from "../plugins/codex/scripts/lib/job-control.mjs";
import { directReport, fullReport } from "../plugins/codex/scripts/lib/job-runtime.mjs";
import * as render from "../plugins/codex/scripts/lib/render.mjs";
import { listJobs, resolveStateDir, upsertJob, updateJob, writeJobFile, setConfig } from "../plugins/codex/scripts/lib/state.mjs";
import { parseArgs, splitRawArgumentString, splitReviewArgumentString } from "../plugins/codex/scripts/lib/args.mjs";
import { agentMessageActivity } from "../plugins/codex/scripts/lib/activity.mjs";
import { queueGeminiNote } from "../plugins/codex/scripts/lib/steering.mjs";
import { claudeSnapshotFile, recordClaudeTranscript, readClaudeTranscript, readClaudeSnapshot, writeClaudeSnapshot } from "../plugins/codex/scripts/lib/claude-memory.mjs";
import { instructionInventory } from "../plugins/codex/hooks/claude-memory.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PLUGIN_ROOT = path.join(ROOT, "plugins", "codex");
const SCRIPT = path.join(PLUGIN_ROOT, "scripts", "codex-companion.mjs");
const STOP_HOOK = path.join(PLUGIN_ROOT, "scripts", "stop-review-gate-hook.mjs");
const SESSION_HOOK = path.join(PLUGIN_ROOT, "scripts", "session-lifecycle-hook.mjs");

const FAKE_CODEX_FIXTURE = fileURLToPath(new URL("./fixtures/fake-codex.cjs", import.meta.url));
const cacheRoot = makeTempDir("runtime-codex-");
let runtimeFakeCodexFixture = null;
function ensureRuntimeFakeCodexFixture() {
  if (!runtimeFakeCodexFixture) {
    const original = fs.readFileSync(FAKE_CODEX_FIXTURE, "utf8");
    const source = original.replace("function taskPayload(prompt, resume) {",
      "function taskPayload(prompt, resume) { if (process.env.CODEX_FIXTURE_TASK_OUTPUT !== undefined) return process.env.CODEX_FIXTURE_TASK_OUTPUT;");
    assert.notEqual(source, original);
    runtimeFakeCodexFixture = path.join(cacheRoot, "fake-codex-runtime.cjs");
    fs.writeFileSync(runtimeFakeCodexFixture, source, { encoding: "utf8", mode: 0o755 });
  }
  return runtimeFakeCodexFixture;
}
const fixtureStatePath = dir => path.join(dir, "fake-codex-state.json");
function installFakeCodex(dir, behavior = "review-ok", { mutable = false } = {}) {
  if (mutable) return generateFakeCodex(dir, behavior, { mutable: true });
  const statePath = fixtureStatePath(dir);
  fs.writeFileSync(path.join(dir, "fake-codex-config.json"), JSON.stringify({ statePath, behavior }), "utf8");
  linkStaticExecutable(path.join(dir, "codex"), ensureRuntimeFakeCodexFixture());
  if (process.platform === "win32") {
    fs.writeFileSync(path.join(dir, "codex.cmd"), `@echo off\r\nnode "%~dp0codex" %*\r\n`, { encoding: "utf8" });
  }
}
const buildEnv = dir => ({ ...fixtureEnv(dir), CODEX_FIXTURE_STATE_PATH: fixtureStatePath(dir) });

let committedRepoTemplate = null;
function initCommittedRepo(repo) {
  if (!committedRepoTemplate) {
    committedRepoTemplate = path.join(cacheRoot, "committed-repo");
    fs.mkdirSync(committedRepoTemplate, { recursive: true });
    initGitRepo(committedRepoTemplate);
    fs.writeFileSync(path.join(committedRepoTemplate, "README.md"), "hello\n");
    assert.equal(run("git", ["add", "README.md"], { cwd: committedRepoTemplate }).status, 0);
    assert.equal(run("git", ["commit", "-m", "init"], { cwd: committedRepoTemplate }).status, 0);
  }
  fs.cpSync(committedRepoTemplate, repo, { recursive: true });
}

function runtimeFixture(behavior = "review-ok") {
  const repo = makeTempDir(), binDir = makeTempDir();
  installFakeCodex(binDir, behavior);
  initCommittedRepo(repo);
  return { repo, binDir, env: buildEnv(binDir) };
}

function seedLegacyJobs(workspace, jobs, config = {}) {
  const stateDir = resolveStateDir(workspace), jobsDir = path.join(stateDir, "jobs");
  fs.mkdirSync(jobsDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, "state.json"), JSON.stringify({ version: 1, config, jobs }));
  for (const job of jobs) fs.writeFileSync(path.join(jobsDir, `${job.id}.json`), JSON.stringify(job));
  return { stateDir, jobsDir };
}

function withEnv(overrides, fn) {
  const previous = new Map();
  for (const [key, value] of Object.entries(overrides)) {
    previous.set(key, Object.hasOwn(process.env, key) ? process.env[key] : undefined);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try { return fn(); }
  finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

after(() => fs.rmSync(cacheRoot, { recursive: true, force: true }));

async function waitFor(predicate, { timeoutMs = 60000, intervalMs = 50 } = {}) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const value = await predicate();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
  throw new Error("Timed out waiting for condition.");
}

test("setup readiness uses app-server auth and config, without requiring npm", async t => {
  for (const [behavior, ready] of [["review-ok", true], ["config-read-fails", false]]) {
    const binDir = makeTempDir();
    installFakeCodex(binDir, behavior);
    fs.symlinkSync(process.execPath, path.join(binDir, "node"));
    const result = run(process.execPath, [SCRIPT, "setup", "--json"], {
      cwd: ROOT, env: { ...buildEnv(binDir), PATH: binDir }
    });
    assert.equal(result.status, 0, `${behavior}: ${result.stderr}`);
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.ready, ready, behavior);
    assert.equal(payload.auth.loggedIn, ready, behavior);
    assert.equal(payload.npm.available, false);
    assert.equal(payload.defaultMode, "off");
  }
  for (const [accountResponse, configResponse, expectedMethod] of [
    [{ account: { type: "apiKey" }, requiresOpenaiAuth: true }, { config: { model_provider: "openai" } }, "apiKey"],
    [{ account: null, requiresOpenaiAuth: false }, { config: { model_provider: "custom", model_providers: { custom: { name: "Custom", env_key: "MY_KEY" } } } }, null]
  ]) {
    const mock = t.mock.method(CodexAppServerClient, "connect", async () => ({
      request: async method => method === "account/read" ? accountResponse : configResponse,
      close: async () => {}
    }));
    try {
      const auth = await getCodexAuthStatus(ROOT, { availability: { available: true } });
      assert.equal(auth.loggedIn, true);
      assert.equal(auth.authMethod, expectedMethod);
    } finally { mock.mock.restore(); }
  }
});

test("slash commands preserve stdin arguments and review native terminal results", () => {
  const repo = makeTempDir(), binDir = makeTempDir();
  installFakeCodex(binDir, "with-reasoning", { mutable: true });
  const fake = path.join(binDir, "codex"), source = fs.readFileSync(fake, "utf8");
  const reply = 'send({ id: message.id, result: { turn: buildTurn(turnId), reviewThreadId: reviewThread.id } });';
  assert.ok(source.includes(reply));
  fs.writeFileSync(fake, source
    .replace("function structuredReviewPayload(prompt) {", `function structuredReviewPayload(prompt) {
      if (process.env.CODEX_FIXTURE_REVIEW_RAW !== undefined) return process.env.CODEX_FIXTURE_REVIEW_RAW;`)
    .replace(reply, `${reply}
      if (process.env.CODEX_FIXTURE_NATIVE_FAILURE) {
        send({ method: "turn/completed", params: { threadId: reviewThread.id, turn: buildTurn(turnId, "failed", { message: "SYNTHETIC_REVIEW_FAILURE", codexErrorInfo: "internalServerError", additionalDetails: null }) } });
        break;
      }`));
  initCommittedRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "changed\n");

  const env = { ...buildEnv(binDir), CODEX_COMPANION_APP_SERVER_ENDPOINT: `unix:${path.join(binDir, "missing.sock")}` };
  const result = run("node", [SCRIPT, "review", "--args-stdin"], { cwd: repo, env, input: "--json --scope working-tree" });
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.codex.status, 0);
  assert.equal(payload.turnEnded, true);
  assert.ok(payload.threadId);
  const reviewId = /Job handle: ([^;]+);/.exec(result.stderr)[1];
  const reviewLog = fs.readFileSync(path.join(resolveStateDir(repo, env), "jobs", `${reviewId}.log`), "utf8");
  assert.ok(payload.codex.reasoning.length);
  assert.ok(reviewLog.includes(payload.codex.reasoning));
  assert.ok(reviewLog.includes(payload.codex.stdout));

  // Unit checks for --cwd quoting, 8000-char compact summary truncation, and review detail projection.
  const spacedCwd = path.join(repo, "sub space");
  assert.equal(parseArgs(["--cwd", spacedCwd], { valueOptions: ["cwd"] }).options.cwd, spacedCwd);
  assert.equal(parseArgs([`--cwd=${spacedCwd}`], { valueOptions: ["cwd"] }).options.cwd, spacedCwd);
  assert.deepEqual(splitRawArgumentString(`--cwd '${spacedCwd}'`), ["--cwd", spacedCwd]);
  const longReview = {
    verdict: "needs-attention", summary: "Review findings.", next_steps: [],
    findings: Array.from({ length: 24 }, (_, index) => ({ severity: "high", title: `Finding ${index}`,
      body: "Concrete failure scenario. ".repeat(22), file: "src/app.js", line_start: 1, line_end: 2,
      confidence: 0.9, recommendation: `Guard case ${index}.` }))
  };
  const rendered = render.renderReviewResult({ parsed: longReview }, { reviewLabel: "Adversarial Review", targetLabel: "working tree" });
  const syntheticJob = { id: "review-long", status: "completed", jobClass: "review", workspaceRoot: repo, rendered,
    rawOutputFile: path.join(repo, "raw.txt"), resultFile: path.join(repo, "res.json"), result: { result: longReview } };
  const compactLong = directReport({ status: "completed", jobId: syntheticJob.id, summary: rendered, next: "ignored" }, syntheticJob, env);
  assert.equal(compactLong.summaryTruncated, true);
  assert.equal(compactLong.summary.length, 8000);
  assert.equal(compactLong.next, null);
  const detailLong = render.renderReviewDetails(fullReport({ status: "completed", jobId: syntheticJob.id }, syntheticJob), syntheticJob);
  assert.equal(detailLong.continuationCommand ?? null, null);
  assert.deepEqual(detailLong.findings, longReview.findings);
  assert.ok(detailLong.reviewOutput.includes(longReview.findings.at(-1).recommendation));

  // Slash-command markdown templates prevent shell injection via --args-stdin.
  const sourcePath = path.join(env.HOME, ".claude", "projects", "My Projects", "session.jsonl");
  fs.mkdirSync(path.dirname(sourcePath), { recursive: true });
  fs.writeFileSync(sourcePath, `${JSON.stringify({ type: "user", cwd: repo, message: { role: "user", content: "Quoted source fixture" } })}\n`);
  const cancelId = "args-cancel", logFile = path.join(resolveStateDir(repo), "jobs", `${cancelId}.log`);
  fs.writeFileSync(logFile, "");
  const cancelJob = { id: cancelId, status: "running", jobClass: "task", workspaceRoot: repo, updatedAt: new Date().toISOString(), logFile };
  upsertJob(repo, cancelJob); writeJobFile(repo, cancelId, cancelJob);
  const shellMarkers = ["args-dollar", "args-backtick", "args-semicolon"].map(name => path.join(binDir, name));
  const sessionLiteral = `$(touch ${shellMarkers[0]}) \`touch ${shellMarkers[1]}\`;touch ${shellMarkers[2]};$HOME`;
  for (const [command, raw, expectedExit, check] of [
    ["transfer", `--source "${sourcePath}" --json`, 0, value => assert.equal(value.sourcePath, fs.realpathSync(sourcePath))],
    ["status", `"${reviewId}" --json`, 0, value => assert.equal(value.job.id, reviewId)],
    ["result", `"${reviewId}" --details`, 0, value => assert.equal(value.jobId, reviewId)],
    ["cancel", `"${cancelId}" --json`, 2, value => { assert.equal(value.jobId, cancelId); assert.equal(value.confirmation, "unconfirmed"); }]
  ]) {
    const template = fs.readFileSync(path.join(PLUGIN_ROOT, "commands", `${command}.md`), "utf8").match(/```bash\n([\s\S]*?)\n```/)[1];
    const shell = template.replaceAll("${CLAUDE_PLUGIN_ROOT}", PLUGIN_ROOT).replaceAll("$ARGUMENTS", `${raw} --cwd "${repo}" --session '${sessionLiteral}'`);
    const response = run("bash", ["-c", shell], { cwd: repo, env });
    assert.equal(response.status, expectedExit, response.stderr);
    check(JSON.parse(response.stdout));
    assert.deepEqual(shellMarkers.map(marker => fs.existsSync(marker)), [false, false, false]);
  }

  const marker = path.join(binDir, "focus-executed");
  const literal = `reject --focus-on-races but allow --focus-on-errors; $(touch ${marker}) \`touch ${marker}\` $HOME`;
  for (const command of ["review", "adversarial-review"]) {
    const template = fs.readFileSync(path.join(PLUGIN_ROOT, "commands", `${command}.md`), "utf8").match(/```bash\n([\s\S]*?)\n```/)[1];
    const shell = template.replaceAll("${CLAUDE_PLUGIN_ROOT}", PLUGIN_ROOT)
      .replaceAll("$ARGUMENTS", `--wait --background --scope working-tree --json ${literal}`);
    const reviewed = run("bash", ["-c", shell], { cwd: repo, env });
    assert.equal(reviewed.status, command === "review" ? 1 : 0, reviewed.stderr);
    assert.equal(fs.existsSync(marker), false);
    if (command === "adversarial-review") {
      const state = JSON.parse(fs.readFileSync(fixtureStatePath(binDir), "utf8"));
      assert.ok(state.lastTurnStart.prompt.includes(literal));
    }
  }

  // Invalid review output and native review failure CLI contracts.
  env.CODEX_FIXTURE_REVIEW_RAW = "not valid JSON";
  const invalid = run("node", [SCRIPT, "adversarial-review", "--json"], { cwd: repo, env });
  assert.equal(invalid.status, 1, invalid.stderr);
  assert.equal(JSON.parse(invalid.stdout).errorCode, "review_output_invalid");
  const invalidId = /Job handle: ([^;]+);/.exec(invalid.stderr)[1];
  const invalidCompact = JSON.parse(run("node", [SCRIPT, "result", invalidId], { cwd: repo, env }).stdout);
  const invalidDetails = JSON.parse(run("node", [SCRIPT, "result", invalidId, "--details"], { cwd: repo, env }).stdout);
  assert.equal(invalidCompact.status, "failed");
  assert.equal(invalidCompact.blockers[0].code, "review_output_invalid");
  assert.equal(invalidDetails.errorCode, "review_output_invalid");
  assert.equal(fs.readFileSync(invalidDetails.rawOutputFile, "utf8"), "not valid JSON");

  delete env.CODEX_FIXTURE_REVIEW_RAW;
  env.CODEX_FIXTURE_NATIVE_FAILURE = "1";
  const failed = run("node", [SCRIPT, "review", "--json"], { cwd: repo, env });
  assert.equal(failed.status, 1, failed.stderr);
  const failure = JSON.parse(failed.stdout);
  assert.equal(failure.codex.status, 1);
  assert.equal(failure.turnEnded, true);
  assert.equal(failure.error, "SYNTHETIC_REVIEW_FAILURE");
  const jobId = /Job handle: ([^;]+);/.exec(failed.stderr)[1];
  const reported = run("node", [SCRIPT, "result", jobId], { cwd: repo, env });
  assert.equal(reported.status, 1);
  assert.equal(JSON.parse(reported.stdout).status, "failed");
  assert.ok(JSON.parse(reported.stdout).summary.includes(failure.error));
});

test("task lets Codex handle provider auth and rejected credentials", () => {
  for (const [behavior, expectedStatus] of [["provider-no-auth", 0], ["auth-run-fails", 1]]) {
    const { repo, binDir, env } = runtimeFixture(behavior);
    const result = run(process.execPath, [SCRIPT, "task", "check authentication"], { cwd: repo, env });
    assert.equal(result.status, expectedStatus, `${behavior}: ${result.stderr}`);
    if (expectedStatus === 0) {
      assert.equal(JSON.parse(fs.readFileSync(fixtureStatePath(binDir))).threads[0].turns[0].status, "completed");
    }
  }
});

test("transfer imports the selected Claude session over inherited paths", () => {
  const home = makeTempDir(), repo = path.join(home, "repo"), binDir = makeTempDir();
  const sessionId = "sess-native-transfer";
  fs.mkdirSync(repo, { recursive: true });
  const projectDir = path.join(home, ".claude", "projects", "-repo");
  const sourcePath = path.join(projectDir, `${sessionId}.jsonl`);
  const parentPath = path.join(projectDir, "parent-session.jsonl");
  fs.mkdirSync(projectDir, { recursive: true });
  installFakeCodex(binDir);
  initGitRepo(repo);

  fs.writeFileSync(sourcePath, [
    { type: "custom-title", customTitle: "Native transfer" },
    { type: "user", cwd: repo, message: { role: "user", content: "Initial request" } },
    { type: "assistant", cwd: repo, message: { role: "assistant", content: "Initial answer" } },
    { type: "user", cwd: repo, message: { role: "user", content: "/fugato:transfer" } }
  ].map(entry => JSON.stringify(entry)).join("\n") + "\n", "utf8");
  fs.writeFileSync(parentPath, JSON.stringify({ type: "user", cwd: repo, message: { role: "user", content: "Parent transcript" } }) + "\n");
  const env = { ...buildEnv(binDir), HOME: home, CODEX_HOME: path.join(home, ".codex"),
    CODEX_COMPANION_SESSION_ID: "parent-session", CODEX_COMPANION_TRANSCRIPT_PATH: parentPath };
  recordClaudeTranscript({ sessionId, transcriptPath: sourcePath }, env);
  const result = run("node", [SCRIPT, "transfer", "--session", sessionId, "--json"], { cwd: repo, env });

  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  const canonicalSourcePath = fs.realpathSync(sourcePath);
  assert.equal(payload.threadId, "thr_1");
  assert.equal(payload.resumeCommand, isolatedCodexCommand(["resume", "thr_1"], { ...buildEnv(binDir), HOME: home, CODEX_HOME: path.join(home, ".codex") }));
  assert.equal(payload.sourcePath, canonicalSourcePath);
  assert.equal(payload.sessionId, sessionId);

  const fakeState = JSON.parse(fs.readFileSync(fixtureStatePath(binDir), "utf8"));
  assert.equal(fakeState.threads.length, 1);
  assert.equal(fakeState.threads[0].ephemeral, false);
  assert.equal(fakeState.threads[0].name, null, "non-conversational title records are excluded from the slice");
  assert.notEqual(fakeState.lastExternalAgentImport.sourcePath, canonicalSourcePath);
  assert.equal(fs.existsSync(fakeState.lastExternalAgentImport.sourcePath), false);
  assert.deepEqual(fakeState.threads[0].visibleMessages.map(message => message.text), ["Initial request", "Initial answer", "/fugato:transfer"]);
});

test("quoted slash-command arguments preserve backslashes, empty values and separator boundaries", () => {
  const raw = String.raw`--cwd 'C:\work\repo'`;
  const expected = ["--cwd", String.raw`C:\work\repo`];
  assert.deepEqual(splitRawArgumentString(raw), expected);
  assert.deepEqual(splitReviewArgumentString(raw, { valueOptions: ["cwd"] }), expected);
  const separated = String.raw`--cwd 'C:\work\repo\' -- check 'literal focus'`;
  const separatedTokens = ["--cwd", "C:\\work\\repo\\", "--", "check 'literal focus'"];
  assert.deepEqual(splitRawArgumentString(separated, { literalAfterSeparator: true }), separatedTokens);
  assert.deepEqual(splitReviewArgumentString(separated, { valueOptions: ["cwd"] }), separatedTokens);
  assert.deepEqual(splitRawArgumentString("'' \"\" tail"), ["", "", "tail"]);
  assert.deepEqual(splitReviewArgumentString("--cwd '' focus", { valueOptions: ["cwd"] }), ["--cwd", "", "--", "focus"]);
  assert.deepEqual(splitReviewArgumentString('--cwd "" -- focus', { valueOptions: ["cwd"] }), ["--cwd", "", "--", "focus"]);
  assert.throws(() => parseArgs(["--default-sandbox", "", "danger-full-access"], { valueOptions: ["default-sandbox"] }), /Missing value for --default-sandbox/);
  const passthrough = parseArgs(["--direct", "--", "--help", "--json", "--follow", "-x"], {
    booleanOptions: ["direct", "help", "json", "follow"], rejectUnknown: true
  });
  assert.equal(passthrough.options.direct, true);
  assert.equal(passthrough.options.help, undefined);
  assert.deepEqual(passthrough.positionals, ["--help", "--json", "--follow", "-x"]);
  const winCwd = String.raw`C:\Work Files\Repo`, winConfig = { valueOptions: ["cwd"] };
  for (const fn of [splitRawArgumentString, splitReviewArgumentString]) {
    for (const tail of ["", " -- exact focus"]) {
      const tokens = fn(`--cwd "${winCwd}"${tail}`, winConfig);
      assert.equal(parseArgs(tokens, winConfig).options.cwd, winCwd);
      if (tail) assert.deepEqual(tokens.slice(2), fn === splitRawArgumentString ? ["--", "exact", "focus"] : ["--", "exact focus"]);
    }
  }
});

test("transfer fails visibly when native import is unsupported or returns no ledger record", () => {
  for (const [behavior, args] of [
    ["external-import-unsupported", ["--json"]],
    ["external-import-no-ledger", []]
  ]) {
    const home = makeTempDir(), repo = path.join(home, "repo"), binDir = makeTempDir();
    const projectDir = path.join(home, ".claude", "projects", "-repo"), sourcePath = path.join(projectDir, "session.jsonl");
    fs.mkdirSync(repo, { recursive: true }); fs.mkdirSync(projectDir, { recursive: true });
    installFakeCodex(binDir, behavior);
    initGitRepo(repo);
    fs.writeFileSync(sourcePath, `${JSON.stringify({ type: "user", cwd: repo, message: { role: "user", content: "Continue this work." } })}\n`, "utf8");
    const result = run("node", [SCRIPT, "transfer", "--source", sourcePath, ...args], {
      cwd: repo, env: { ...buildEnv(binDir), HOME: home, CODEX_HOME: path.join(home, ".codex") }
    });
    assert.notEqual(result.status, 0, behavior);
    assert.ok((result.stderr + result.stdout).trim().length > 0, behavior);
  }
});

function forkFixture(behavior = "review-ok") {
  const directory = makeTempDir("duet14-f-"), repo = path.join(directory, "repo");
  fs.mkdirSync(repo);
  initGitRepo(repo);
  installFakeCodex(directory, behavior);
  const env = { ...buildEnv(directory), CODEX_COMPANION_HOME: path.join(directory, "isolated"),
    CLAUDE_PLUGIN_DATA: path.join(directory, "data"), CODEX_COMPANION_SESSION_ID: "fork-contract" };
  const projects = path.join(env.HOME, ".claude", "projects");
  const source = path.join(projects, "-repo", "fork-contract.jsonl");
  fs.mkdirSync(path.dirname(source), { recursive: true });
  const contents = [
    { type: "user", message: { content: "Synthetic prior request" } },
    { type: "assistant", message: { content: "Synthetic prior answer" } }
  ].map(row => JSON.stringify(row)).join("\n") + "\n";
  fs.writeFileSync(source, contents);
  env.CODEX_COMPANION_TRANSCRIPT_PATH = source;
  const call = (...args) => run(path.join(PLUGIN_ROOT, "bin", "duet"), args, { cwd: repo, env, input: "Synthetic fork brief." });
  const json = result => {
    assert.equal(result.status, 0, result.stderr || result.stdout);
    try { return JSON.parse(result.stdout); }
    catch { return JSON.parse(result.stdout.trim().split("\n").at(-1)); }
  };
  const statePath = path.join(directory, "fake-codex-state.json");
  return { directory, repo, env, source, projects, contents, call, json,
    state: () => fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath)) : null,
    stored: id => json(call("result", id, "--json")).storedJob };
}

test("session transcript records preserve instruction snapshots and SessionEnd deletes only its own snapshot", () => {
  const dir = makeTempDir("claude-snap-"), repo = path.join(dir, "repo");
  fs.mkdirSync(repo);
  const env = { ...process.env, CLAUDE_PLUGIN_DATA: path.join(dir, "data"), CODEX_COMPANION_HOME: path.join(dir, "home") };
  const sessionId = "snapshot-session", otherSessionId = "other-session";
  const transcript = path.join(dir, "transcript.jsonl"), otherTranscript = path.join(dir, "other.jsonl");
  const snapshot = claudeSnapshotFile(sessionId, env), otherSnapshot = claudeSnapshotFile(otherSessionId, env);

  const written = writeClaudeSnapshot({ sessionId, cwd: repo, ...instructionInventory([{ path: "/loaded/CLAUDE.md", kind: "user", content: "Existing rule" }]) }, env);
  recordClaudeTranscript({ sessionId, transcriptPath: transcript }, env);
  recordClaudeTranscript({ sessionId: otherSessionId, transcriptPath: otherTranscript }, env);
  assert.equal(readClaudeTranscript(sessionId, env), transcript);
  assert.equal(readClaudeSnapshot(sessionId, env).hash, written.hash);
  assert.deepEqual(readClaudeSnapshot(sessionId, env).entries.map(entry => entry.path), ["/loaded/CLAUDE.md"]);
  writeClaudeSnapshot({ sessionId: otherSessionId, cwd: repo, ...instructionInventory([{ path: "/loaded/other.md", kind: "user", content: "Other rule" }]) }, env);
  assert.equal(readClaudeTranscript(otherSessionId, env), otherTranscript);
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(snapshot).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.dirname(snapshot)).mode & 0o777, 0o700);
  }
  const end = run(process.execPath, [SESSION_HOOK, "SessionEnd"], {
    cwd: repo, env, input: JSON.stringify({ session_id: sessionId, cwd: repo })
  });
  assert.equal(end.status, 0, end.stderr);
  assert.equal(fs.existsSync(snapshot), false, "SessionEnd removes its own snapshot");
  assert.equal(fs.existsSync(otherSnapshot), true, "SessionEnd preserves another session's snapshot");
});

test("fork imports a private snapshot despite live appends and early completion", () => {
  const f = forkFixture("external-import-early");
  f.json(run(process.execPath, [SCRIPT, "setup", "--default-sandbox", "read-only", "--json"], { cwd: f.repo, env: f.env }));
  const result = f.json(f.call("task", "--fork", "--model", "fixture-fork", "--effort", "high", "--fast"));
  assert.equal(result.status, "completed");
  const job = f.stored(result.jobId);
  const imported = f.state().lastExternalAgentImport;
  assert.equal(job.threadId, imported.threadId);
  assert.equal(f.state().lastThreadResume.threadId, imported.threadId);
  assert.equal(f.state().lastTurnStart.threadId, imported.threadId);
  assert.ok(f.state().lastTurnStart.prompt.includes("Synthetic fork brief."));
  assert.equal(job.request.forked, true);
  assert.equal(job.request.forkSourceSha256, createHash("sha256").update(f.contents).digest("hex"));
  assert.equal(job.request.forkSlice.fromCompactBoundary, false);
  assert.equal(job.request.forkSlice.sourceBytes, Buffer.byteLength(f.contents));
  assert.ok(job.request.forkSlice.slicedBytes <= 2 * 1024 * 1024);
  assert.equal(job.request.forkImportId, imported.importId);
  assert.deepEqual([job.request.model, job.request.effort, job.request.sandbox, job.request.serviceTier], ["fixture-fork", "high", "read-only", "priority"]);
  assert.equal(f.state().lastThreadResume.model, "fixture-fork");
  assert.equal(f.state().lastTurnStart.effort, "high");
  assert.equal(f.state().lastTurnStart.serviceTier, "priority");
  assert.equal(f.state().lastTurnStart.sandboxPolicy.type, "readOnly");
  assert.ok(fs.statSync(f.source).size > Buffer.byteLength(f.contents));
  assert.deepEqual(imported.messages.map(message => message.text), ["Synthetic prior request", "Synthetic prior answer"]);
  const migration = f.state().externalAgentImports[0];
  assert.notEqual(migration.sourcePath, fs.realpathSync(f.source));
  assert.equal(fs.existsSync(path.dirname(migration.sourcePath)), false);
  if (process.platform !== "win32") assert.deepEqual([migration.sourceMode, migration.directoryMode], [0o600, 0o700]);
  assert.deepEqual(migration.params.migrationItems.map(item => item.itemType), ["SESSIONS"]);
  for (const key of ["plugins", "mcpServers", "hooks", "subagents", "commands"]) assert.deepEqual(migration.params.migrationItems[0].details[key], []);
  const details = f.json(f.call("result", result.worker, "--details"));
  for (const key of ["forked", "forkSourceSha256", "forkImportId", "forkLabel", "threadId"]) {
    assert.equal(details[key], job.request[key]);
    assert.equal(Object.hasOwn(result, key), false, "fork provenance stays out of the compact report");
  }
});

test("fork rejects oversized sources before import and import failure never starts a turn", () => {
  const f = forkFixture("external-import-fails");
  f.env.CODEX_COMPANION_IMPORT_MAX_BYTES = String(Buffer.byteLength(f.contents) - 1);
  assert.equal(f.call("task", "--fork").status, 1);
  assert.equal(f.state()?.externalAgentImports?.length ?? 0, 0);
  delete f.env.CODEX_COMPANION_IMPORT_MAX_BYTES;
  const failed = f.call("task", "--fork");
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /SESSIONS.*conversion.*Synthetic transcript conversion failed/);
  assert.equal(f.state().externalAgentImports.length, 1);
  assert.equal(f.state().threads.length, 0);
  assert.equal(f.state().lastTurnStart, undefined);
  assert.deepEqual(fs.readdirSync(f.projects), ["-repo"], "failed imports remove their snapshots");
});

test("fork import persists on the reservation before enqueue and retries reuse it after source deletion", () => {
  const f = forkFixture();
  const args = ["task", "--fork", "--source", f.source, "--direct", "--quiet", "--dispatch-nonce", "fork-crash-nonce", "Fork"];
  const preload = path.join(f.directory, "crash-after-import.mjs");
  fs.writeFileSync(preload, `import fs from "node:fs";
    const append = fs.appendFileSync;
    fs.appendFileSync = function(file, data, ...rest) {
      if (typeof data === "string" && data.includes("Queued for background execution.")) throw new Error("simulated launcher death");
      return append.call(this, file, data, ...rest);
    };`);
  const interrupted = run(process.execPath, ["--import", preload, SCRIPT, ...args], { cwd: f.repo, env: f.env });
  assert.equal(interrupted.status, 1);
  const stateDir = resolveStateDir(f.repo, f.env);
  const [reserved] = JSON.parse(fs.readFileSync(path.join(stateDir, "state.json"), "utf8")).jobs;
  const imported = f.state().lastExternalAgentImport;
  assert.deepEqual([reserved.status, reserved.threadId, reserved.forkImportId], ["queued", imported.threadId, imported.importId]);
  const storedPrivate = () => JSON.parse(fs.readFileSync(path.join(stateDir, "jobs", `${reserved.id}.json`), "utf8"));
  assert.deepEqual([storedPrivate().threadId, storedPrivate().forkImportId, storedPrivate().forked], [imported.threadId, imported.importId, true]);

  // Live launcher retry waits without re-importing.
  withEnv(f.env, () => updateJob(f.repo, reserved.id, () => ({ launcherPid: process.pid })));
  const whileAlive = f.json(run(process.execPath, [SCRIPT, "task", "--fork", "--source", f.source, "--direct", "--quiet",
    "--dispatch-nonce", "fork-crash-nonce", "--timeout-sec", "1", "Fork"], { cwd: f.repo, env: f.env }));
  assert.deepEqual([whileAlive.jobId, whileAlive.status], [reserved.id, "queued"]);
  assert.equal(f.state().externalAgentImports.length, 1);

  // Post-crash retry and post-completion replay both reuse the persisted import after source deletion.
  withEnv(f.env, () => updateJob(f.repo, reserved.id, () => ({ launcherPid: 2147483647 })));
  fs.unlinkSync(f.source);
  const retried = f.json(run(process.execPath, [SCRIPT, ...args], { cwd: f.repo, env: f.env }));
  assert.deepEqual([retried.jobId, retried.status], [reserved.id, "completed"]);
  assert.equal(f.json(run(process.execPath, [SCRIPT, ...args], { cwd: f.repo, env: f.env })).jobId, reserved.id);
  assert.equal(f.state().externalAgentImports.length, 1);
  assert.deepEqual([storedPrivate().request.threadId, storedPrivate().request.forkImportId, storedPrivate().request.forked],
    [imported.threadId, imported.importId, true]);
});

test("adversarial base review returns structured findings and asks Codex to collect larger diffs", () => {
  const { repo, binDir, env } = runtimeFixture();
  fs.mkdirSync(path.join(repo, "src"));
  run("git", ["checkout", "-b", "feature"], { cwd: repo });
  for (const name of ["a.js", "b.js", "c.js"]) {
    fs.writeFileSync(path.join(repo, "src", name), `export const value = "PROMPT_SELF_COLLECT_${name}";\n`);
  }
  run("git", ["add", "src"], { cwd: repo });
  run("git", ["commit", "-m", "feature"], { cwd: repo });

  const result = run("node", [SCRIPT, "adversarial-review", "--base", "main", "--json"], { cwd: repo, env });
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.codex.status, 0);
  assert.equal(payload.turnEnded, true);
  assert.ok(payload.threadId);
  assert.equal(payload.target.baseRef, "main");
  assert.equal(payload.result.verdict, "needs-attention");
  assert.ok(payload.result.findings.length);
  assert.equal(payload.parseError, null);
  const state = JSON.parse(fs.readFileSync(fixtureStatePath(binDir), "utf8"));
  assert.doesNotMatch(state.lastTurnStart.prompt, /PROMPT_SELF_COLLECT_/);
  // Native branch review passes the verified qualified base ref.
  const nativeBranch = run("node", [SCRIPT, "review", "--scope", "branch"], { cwd: repo, env });
  assert.equal(nativeBranch.status, 0, nativeBranch.stderr);
  assert.match(nativeBranch.stdout, /Reviewed changes against refs\/heads\/main\./);
});

test("task resume discovery stays in the current Claude session", () => {
  const dir = makeTempDir("resume-scope-"), repo = path.join(dir, "repo");
  fs.mkdirSync(repo);
  const env = { ...process.env, CLAUDE_PLUGIN_DATA: path.join(dir, "data"), CODEX_COMPANION_HOME: path.join(dir, "home"),
    CODEX_COMPANION_SESSION_ID: "sess-current" };
  const jobs = [
    { id: "task-current", jobClass: "task", sessionId: "sess-current", threadId: "thr_current" },
    { id: "task-other", jobClass: "task", sessionId: "sess-other", threadId: "thr_other" },
    { id: "review-current", jobClass: "review", sessionId: "sess-current", threadId: "thr_review" },
    { id: "gate-current", jobClass: "task", title: "Codex Stop Gate Review", sessionId: "sess-current", threadId: "thr_gate" },
    { id: "task-running", jobClass: "task", sessionId: "sess-other", status: "running" }
  ].map((job, index) => ({ status: "completed", updatedAt: `2026-03-24T20:0${index}:00.000Z`, ...job }));
  withEnv(env, () => seedLegacyJobs(repo, jobs));
  const call = (...args) => run(process.execPath, [SCRIPT, ...args], { cwd: repo, env });
  const candidate = call("task-resume-candidate", "--json");
  assert.equal(candidate.status, 0, candidate.stderr);
  assert.equal(JSON.parse(candidate.stdout).candidate.id, "task-current");
  assert.equal(JSON.parse(candidate.stdout).candidate.threadId, "thr_current");
  withEnv(env, () => seedLegacyJobs(repo, jobs.filter(job => job.id !== "task-current")));
  assert.equal(JSON.parse(call("task-resume-candidate", "--json").stdout).available, false);
  assert.equal(call("task", "--resume-last", "follow up").status, 1);
});

test("session start hook exports unchanged environment and keeps context when exports fail", () => {
  const repo = makeTempDir(), envFile = path.join(makeTempDir(), "claude-env.sh");
  fs.writeFileSync(envFile, "", "utf8");
  const pluginDataDir = makeTempDir(), transcriptPath = path.join(repo, "session.jsonl");
  const baseEnv = { ...process.env, CLAUDE_PLUGIN_DATA: pluginDataDir, CODEX_COMPANION_HOME: path.join(repo, "isolated") };

  const result = run("node", [SESSION_HOOK, "SessionStart"], {
    cwd: repo, env: { ...baseEnv, CLAUDE_ENV_FILE: envFile },
    input: JSON.stringify({ hook_event_name: "SessionStart", session_id: "sess-current", transcript_path: transcriptPath, cwd: repo })
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.readFileSync(envFile, "utf8"),
    `export CODEX_COMPANION='${SCRIPT}'\nexport CODEX_COMPANION_SESSION_ID='sess-current'\nexport CODEX_COMPANION_SESSION_CWD='${repo}'\nexport CODEX_COMPANION_TRANSCRIPT_PATH='${transcriptPath}'\nexport CLAUDE_PLUGIN_DATA='${pluginDataDir}'\nexport CODEX_COMPANION_HOME='${path.join(repo, "isolated")}'\n`);
  const output = JSON.parse(result.stdout);
  assert.deepEqual(Object.keys(output), ["hookSpecificOutput"]);
  assert.equal(output.hookSpecificOutput.hookEventName, "SessionStart");
  assert.ok(output.hookSpecificOutput.additionalContext.length);

  // Stdin event without env file, and unwritable CLAUDE_ENV_FILE directory still emit context & record transcript.
  const stdinEvent = run(process.execPath, [SESSION_HOOK], {
    cwd: repo, env: { ...baseEnv, CLAUDE_ENV_FILE: "" },
    input: JSON.stringify({ hook_event_name: "SessionStart", cwd: repo })
  });
  assert.equal(stdinEvent.status, 0, stdinEvent.stderr);
  assert.deepEqual(JSON.parse(stdinEvent.stdout), output);
  const failedExport = run(process.execPath, [SESSION_HOOK, "SessionStart"], {
    cwd: repo, env: { ...baseEnv, CLAUDE_ENV_FILE: repo, CODEX_COMPANION_BIN: "fixture-disabled" },
    input: JSON.stringify({ session_id: "sess-export-fail", cwd: repo, transcript_path: transcriptPath })
  });
  assert.equal(failedExport.status, 0, failedExport.stderr);
  assert.equal(JSON.parse(failedExport.stdout).hookSpecificOutput.hookEventName, "SessionStart");
  assert.equal(readClaudeTranscript("sess-export-fail", baseEnv), transcriptPath);
});

test("task collaboration returns the parent result across subagent interleavings", () => {
  const { repo, env } = runtimeFixture("with-subagent-no-main-turn-completed");
  env.CODEX_FIXTURE_TASK_OUTPUT = "PARENT_FINAL_SENTINEL";
  const result = run(process.execPath, [SCRIPT, "task", "challenge the current design"], { cwd: repo, env });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), env.CODEX_FIXTURE_TASK_OUTPUT);
});

test("status scopes jobs to the current session and --all recovers workspace sessions", () => {
  const dir = makeTempDir("status-scope-"), repo = path.join(dir, "repo");
  fs.mkdirSync(repo);
  const env = { ...process.env, CLAUDE_PLUGIN_DATA: path.join(dir, "data"), CODEX_COMPANION_HOME: path.join(dir, "home"),
    CODEX_COMPANION_SESSION_ID: "help-session" };
  const jobs = [
    { id: "task-active", status: "running", phase: "reviewing", sessionId: "session-a" },
    { id: "task-finished", status: "completed", sessionId: "session-a" },
    { id: "task-legacy", jobClass: "task", status: "completed", ownerId: "legacy-session-with-long-id" },
    { id: "task-unowned", status: "completed", sessionId: null }
  ].map((job, index) => ({ ...job, updatedAt: `2026-03-18T15:0${9 - index}:00.000Z` }));
  const stateDir = resolveStateDir(repo, env), jobsDir = path.join(stateDir, "jobs");
  fs.mkdirSync(jobsDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, "state.json"), JSON.stringify({ version: 1, config: {}, jobs }));

  withEnv(env, () => {
    const empty = buildStatusSnapshot(repo, { env });
    assert.deepEqual(empty.running, []);
    assert.equal(empty.latestFinished, null);
    assert.throws(() => resolveResultJob(repo), /No finished Codex jobs/);

    const snapshot = buildStatusSnapshot(repo, { all: true, env });
    const listed = [...snapshot.running, snapshot.latestFinished, ...snapshot.recent];
    assert.deepEqual(listed.map(job => job.id), jobs.map(job => job.id));
    for (const job of listed) assert.ok(job.sessionLabel.length);
    const human = render.renderStatusReport(snapshot, { all: true });
    for (const job of listed) assert.ok(human.includes(job.id) && human.includes(job.sessionLabel));

    const scoped = buildStatusSnapshot(repo, { env: { ...env, CODEX_COMPANION_SESSION_ID: "session-a" } });
    assert.deepEqual([scoped.running[0].id, scoped.latestFinished.id], ["task-active", "task-finished"]);
    assert.equal(scoped.running[0].phase, "reviewing");
    assert.ok(!Object.hasOwn(scoped.running[0], "sessionLabel"));

    fs.writeFileSync(path.join(jobsDir, "task-legacy.json"), "{malformed");
    const usage = { inputTokens: 10, cachedInputTokens: 4, outputTokens: 3, totalTokens: 13 };
    const expectedTotals = {
      ...usage, jobsWithUsage: 1, jobsWithoutUsage: 3,
      jobsByKey: { inputTokens: 1, cachedInputTokens: 1, outputTokens: 1, totalTokens: 1 }, partialKeys: [],
      byBackendModel: [{ backend: "codex", model: "unknown", ...usage, jobs: 1 }]
    };
    fs.writeFileSync(path.join(jobsDir, "task-finished.json"), JSON.stringify({ ...jobs[1], usage }));
    const damaged = buildStatusSnapshot(repo, { all: true, env });
    assert.deepEqual([...damaged.running, damaged.latestFinished, ...damaged.recent].map(job => job.id), jobs.map(job => job.id));
    assert.deepEqual(damaged.usageTotals, expectedTotals);
    const cliDamaged = run(process.execPath, [SCRIPT, "status", "--all", "--json"], { cwd: repo, env });
    assert.equal(cliDamaged.status, 0, cliDamaged.stderr);
    const cliPayload = JSON.parse(cliDamaged.stdout);
    assert.deepEqual([...cliPayload.running, cliPayload.latestFinished, ...cliPayload.recent].map(job => job.id), jobs.map(job => job.id));
    assert.deepEqual(cliPayload.usageTotals, expectedTotals);

    fs.writeFileSync(path.join(jobsDir, "task-finished.json"), JSON.stringify({ ...jobs[1], result: { usage } }));
    fs.writeFileSync(path.join(jobsDir, "task-active.json"), JSON.stringify({ ...jobs[0], result: { usage } }));
    fs.writeFileSync(path.join(stateDir, "state.json"), JSON.stringify({ version: 1, config: {}, jobs: jobs.map(job => ({ ...job, usage: null })) }));
    assert.deepEqual(buildStatusSnapshot(repo, { all: true, env }).usageTotals, expectedTotals);

    updateJob(repo, "task-finished", () => ({ status: "completed" }));
    fs.unlinkSync(path.join(jobsDir, "task-finished.json"));
    assert.deepEqual(listJobs(repo).find(job => job.id === "task-finished").usage, usage);
    assert.deepEqual(buildStatusSnapshot(repo, { all: true, env }).usageTotals, expectedTotals);
  });
});

test("status previews recent structured activity and identifies the worker and run settings", () => {
  const workspace = makeTempDir(), logFile = path.join(workspace, "worker.log");
  fs.writeFileSync(logFile, "[now] Activity recorded.\n");
  const job = { id: "task-activity", jobClass: "task", status: "running", pid: process.pid,
    agentName: "StatusWorker", request: { model: "fixture-model", effort: "high", sandbox: "workspace-write" }, logFile };
  seedLegacyJobs(workspace, [job]);
  const activity = [
    ...Array.from({ length: 8 }, (_, i) => ({ type: "agentMessage", text: `Older message ${i}` })),
    { type: "commandExecution", command: "npm run build", lifecycle: "completed", status: "completed", exitCode: 0 },
    { type: "commandExecution", command: "npm test", lifecycle: "started", status: "inProgress" },
    { type: "commandExecution", command: "npm test", lifecycle: "completed", status: "failed", exitCode: 4 },
    { type: "fileChange", path: "src/fix.mjs", kind: "update", status: "completed", added: 2, removed: 1 },
    { type: "agentMessage", text: "\x1b[31mChecking\x1b[0m the fix\nwith evidence.\u202e" }
  ].map((event, index) => ({ ...event, seq: index + 1 }));
  writeJobFile(workspace, job.id, { ...job, activity, activityPendingTools: { private: 1 } });

  const current = buildSingleJobSnapshot(workspace, job.id).job;
  assert.equal(current.model, job.request.model);
  assert.equal(current.effort, job.request.effort);
  assert.equal(current.sandbox, job.request.sandbox);
  assert.equal(current.progressPreview.length, 8);
  assert.match(current.progressPreview.join("\n"), /npm run build.*exit 0/);
  assert.match(current.progressPreview.join("\n"), /npm test.*exit 4/);
  assert.match(current.progressPreview.join("\n"), /src\/fix\.mjs/);
  assert.match(current.progressPreview.at(-1), /Checking the fix with evidence/);
  assert.doesNotMatch(current.progressPreview.join("\n"), /Activity recorded|Older message 0|[\x1b\u202e]/);
  assert.equal(current.activity, undefined);
  assert.equal(current.activityPendingTools, undefined);
  for (const human of [render.renderJobStatusReport(current), render.renderStatusReport(buildStatusSnapshot(workspace, { all: true }), { all: true })]) {
    assert.match(human, /StatusWorker/);
    assert.match(human, /fixture-model.*high/);
    assert.match(human, /workspace-write/);
  }
});

test("human status exposes the pending question and choices without changing the job or JSON", () => {
  const workspace = makeTempDir();
  const job = { id: "task-question", jobClass: "task", status: "running", phase: "needs_answer", pid: process.pid,
    ownerId: "fixture-owner", leaseRenewedAt: Date.now(), leaseExpiresAt: Date.now() + 60000,
    pendingQuestion: { id: "q1", kind: "question", text: "Which fixture approach?", options: ["Small", "Broad"] } };
  upsertJob(workspace, job);
  const jobFile = writeJobFile(workspace, job.id, job);
  const before = fs.readFileSync(jobFile, "utf8");
  const single = buildSingleJobSnapshot(workspace, job.id).job;
  const list = buildStatusSnapshot(workspace);
  for (const human of [render.renderJobStatusReport(single), render.renderStatusReport(list)]) {
    for (const value of [job.pendingQuestion.text, ...job.pendingQuestion.options]) assert.ok(human.includes(value));
  }
  assert.deepEqual(single.pendingQuestion, job.pendingQuestion);
  assert.equal(fs.readFileSync(jobFile, "utf8"), before, "observation cannot answer or renew the lease");
});

test("human blocked rendering from the full report preserves summary and identifiers without changing stored JSON", () => {
  const workspace = makeTempDir();
  const report = { status: "blocked", summary: "Stopped: fixture dependency unavailable.\n  Detail stays unchanged.\n",
    blockers: [{ code: "stale_browser_tab_claim", message: "Fixture tab already claimed", app: "Chrome", tabId: "tab-1", sessionId: "session-1" }] };
  const job = { id: "task-blocked", status: "blocked", jobClass: "task", threadId: "thr_blocked" };
  const storedJob = { ...job, result: { rawOutput: report.summary }, report };
  upsertJob(workspace, job);
  const jobFile = writeJobFile(workspace, job.id, storedJob);
  const before = fs.readFileSync(jobFile, "utf8");
  const human = render.renderStoredJobResult(job, readStoredJob(workspace, job.id));
  assert.ok(human.includes(report.summary));
  for (const value of Object.values(report.blockers[0])) assert.ok(human.includes(value));
  assert.equal(fs.readFileSync(jobFile, "utf8"), before);
});

test("human review and result displays neutralize controls while JSON details retain worker text", () => {
  const raw = "MARK\x1b[2K\x1b]marker\x07\x85\u202e\r\n\tTAIL";
  const clean = "MARK   \n\tTAIL";
  const meta = { reviewLabel: "Review", targetLabel: "fixture", reasoningSummary: [raw] };
  const review = { verdict: "approve", summary: raw, findings: [{ severity: "low", title: raw,
    body: raw, file: raw, line_start: 1, line_end: 1, confidence: 1, recommendation: raw }], next_steps: [raw] };
  const job = { id: "task-ctrl", status: "completed", jobClass: "task", threadId: "thr_1", summary: raw };
  const storedJob = { ...job, result: { rawOutput: raw } };
  const active = { ...job, status: "running", pendingQuestion: { text: raw, options: [raw] } };
  const outputs = [
    render.renderTaskResult({ rawOutput: raw }),
    render.renderTaskResult({ failureMessage: raw }),
    render.renderStoredJobResult(job, storedJob),
    render.renderReviewResult({ parsed: review }, meta),
    render.renderReviewResult({ parseError: raw, rawOutput: raw }, meta),
    render.renderReviewResult({ parsed: {}, rawOutput: raw }, meta),
    render.renderNativeReviewResult({ stdout: raw, stderr: raw, status: 0 }, meta),
    render.renderStatusReport({ sessionRuntime: { label: "fixture" }, config: {}, running: [active], recent: [] }),
    render.renderJobStatusReport(active),
    render.renderCancelReport(active)
  ];
  assert.deepEqual(outputs.map(output => ({ marker: output.includes(clean),
    controls: /[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/.test(output) })),
    outputs.map(() => ({ marker: true, controls: false })));
  assert.equal(render.renderReviewDetails({}, { result: { result: review } }).summary, raw);
  // Malformed reviews and stderr stay inside a Markdown fence longer than embedded backticks after display cleanup.
  const diagnostic = "Unexpected output\n```\n# Worker heading\n```\x1b[0m``";
  for (const text of [render.renderReviewResult({ parsed: null, rawOutput: diagnostic }, meta),
    render.renderReviewResult({ parsed: {}, rawOutput: diagnostic }, meta),
    render.renderNativeReviewResult({ stdout: "", stderr: diagnostic, status: 1 }, meta)]) {
    assert.match(text, /\n(`{6,})text\nUnexpected output\n```\n# Worker heading\n`````\n\1\n/);
  }
});

test("shared display cleanup consumes OSC titles and links through BEL or ST", async () => {
  for (const open of ["\x1b]", "\x9d"]) for (const close of ["\x07", "\x1b\\", "\x9c"]) {
    const rawOutput = `ab${open}0;Title${close}cd ${open}8;;https://example.invalid${close}guide${open}8;;${close}\u200e\u200f\u061c`;
    assert.equal(render.renderTaskResult({ rawOutput }).trim(), "abcd guide");
    assert.equal(agentMessageActivity(rawOutput)[0].text, "abcd guide");
  }
  const cwd = makeTempDir("osc-steer-"), id = "osc-only";
  writeJobFile(cwd, id, { id, workspaceRoot: cwd, status: "running", threadId: "t1", turnId: "t2",
    ownerId: "owner", sessionId: "chair", turnSubmission: { at: new Date().toISOString() }, request: { backend: "antigravity" } });
  await assert.rejects(queueGeminiNote(cwd, id, "\x1b]0;Title\x07"), /non-empty displayable text/);
});

test("status --wait returns an active job with a timeout marker", () => {
  const workspace = makeTempDir();
  seedLegacyJobs(workspace, [{ id: "task-live", status: "running", jobClass: "task" }]);
  for (const invalid of ["-1", "1.5"]) {
    const bad = run(process.execPath, [SCRIPT, "status", "task-live", "--wait", "--timeout-ms=" + invalid, "--json"], { cwd: workspace });
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /timeout-ms/);
  }
  const immediate = run(process.execPath, [SCRIPT, "status", "task-live", "--wait", "--timeout-ms", "0", "--json"], { cwd: workspace });
  assert.equal(immediate.status, 0, immediate.stderr);
  const immediatePayload = JSON.parse(immediate.stdout);
  assert.deepEqual([immediatePayload.timeoutMs, immediatePayload.waitTimedOut, immediatePayload.job.status], [0, true, "running"]);
  const result = run(process.execPath, [SCRIPT, "status", "task-live", "--wait", "--timeout-ms", "1", "--json"], { cwd: workspace });
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.job.id, "task-live");
  assert.equal(payload.job.status, "running");
  assert.equal(payload.waitTimedOut, true);
});

test("result selects the latest finished job in scope and preserves its stored output", () => {
  const workspace = makeTempDir();
  const jobs = ["current", "other"].map((name, index) => ({
    id: `review-${name}`, status: "completed", jobClass: "review", sessionId: `sess-${name}`,
    threadId: `thr_${name}`, updatedAt: `2026-03-18T15:${10 + index}:00.000Z`,
    result: { codex: { stdout: `OUTPUT_${name}` } }
  }));
  seedLegacyJobs(workspace, jobs);
  for (const [env, expected] of [[{ CODEX_COMPANION_SESSION_ID: undefined }, jobs[1]], [{ CODEX_COMPANION_SESSION_ID: "sess-current" }, jobs[0]]]) {
    withEnv(env, () => {
      const resolved = resolveResultJob(workspace);
      const stored = readStoredJob(workspace, resolved.job.id);
      const compact = directReport({ status: stored.status, jobId: stored.id, summary: stored.result.codex.stdout }, stored);
      const details = fullReport({ status: stored.status, jobId: stored.id, threadId: stored.threadId }, stored);
      assert.equal(resolved.job.id, expected.id);
      assert.equal(compact.summary, expected.result.codex.stdout);
      assert.equal(compact.next, null);
      assert.equal(details.threadId, expected.threadId);
    });
  }
});

test("cancel across sessions does not kill an unverified legacy PID or claim confirmation", () => {
  const workspace = makeTempDir();
  const stateDir = resolveStateDir(workspace), jobsDir = path.join(stateDir, "jobs");
  fs.mkdirSync(jobsDir, { recursive: true });
  const logFile = path.join(jobsDir, "task-live.log"), jobFile = path.join(jobsDir, "task-live.json");
  fs.writeFileSync(logFile, "");
  seedLegacyJobs(workspace, [{ id: "task-live", status: "running", jobClass: "task", sessionId: "sess-other",
    pid: process.pid, logFile, updatedAt: "2026-03-18T15:30:02.000Z" }]);

  const scoped = run(process.execPath, [SCRIPT, "cancel", "--session", "sess-current", "--json"], { cwd: workspace });
  assert.equal(scoped.status, 1);
  assert.equal(JSON.parse(fs.readFileSync(jobFile)).cancelRequested, undefined);

  const cancelResult = run("node", [SCRIPT, "cancel", "task-live", "--session", "sess-current", "--json"], { cwd: workspace });
  assert.equal(cancelResult.status, 2, cancelResult.stderr);
  assert.equal(JSON.parse(cancelResult.stdout).jobId, "task-live");
  assert.equal(JSON.parse(cancelResult.stdout).confirmation, "unconfirmed");
  assert.doesNotThrow(() => process.kill(process.pid, 0));
  const state = JSON.parse(fs.readFileSync(path.join(stateDir, "state.json"), "utf8"));
  assert.equal(state.jobs.find(job => job.id === "task-live").status, "running");
  assert.equal(state.jobs.find(job => job.id === "task-live").cancelRequested.reason, "cancelled_by_user");
  assert.equal(JSON.parse(fs.readFileSync(jobFile)).status, "running");
});

test("cancel confirms turn interruption through the shared app-server", async t => {
  if (!await requireLocalSockets(t)) return;
  const repo = makeTempDir(), binDir = makeTempDir(), fakeStatePath = fixtureStatePath(binDir);
  installFakeCodex(binDir, "interruptible-slow-task");
  initCommittedRepo(repo);

  const env = buildEnv(binDir);
  const broker = await readyBroker(repo, env); t.after(broker.close);
  const launched = run("node", [SCRIPT, "task", "--background", "--json", "investigate the flaky worker timeout"], { cwd: repo, env });
  assert.equal(launched.status, 0, launched.stderr);
  const jobId = JSON.parse(launched.stdout).jobId;
  assert.ok(jobId);

  const stateDir = resolveStateDir(repo);
  const runningJob = await waitFor(() => {
    const state = JSON.parse(fs.readFileSync(path.join(stateDir, "state.json"), "utf8"));
    const job = state.jobs.find(candidate => candidate.id === jobId);
    return job?.status === "running" && job.threadId && job.turnId ? job : null;
  });

  assert.ok(loadBrokerSession(repo), "cancellation must exercise broker transport");
  const cancelResult = run("node", [SCRIPT, "cancel", jobId, "--json"], { cwd: repo, env });
  assert.equal(cancelResult.status, 0, cancelResult.stderr);
  const cancelPayload = JSON.parse(cancelResult.stdout);
  assert.equal(cancelPayload.status, "cancelled");
  assert.equal(cancelPayload.turnInterruptAttempted, true);
  assert.equal(cancelPayload.turnInterrupted, true);

  await waitFor(() => JSON.parse(fs.readFileSync(fakeStatePath, "utf8")).lastInterrupt ?? null);
  assert.deepEqual(JSON.parse(fs.readFileSync(fakeStatePath, "utf8")).lastInterrupt, {
    threadId: runningJob.threadId, turnId: runningJob.turnId
  });
});

test("stop hook blocks on findings once and skips review when stop_hook_active is true", () => {
  const repo = makeTempDir(), binDir = makeTempDir(), fakeStatePath = fixtureStatePath(binDir);
  const env = { ...buildEnv(binDir), CODEX_COMPANION_HOME: path.join(binDir, "isolated"),
    CODEX_COMPANION_SESSION_ID: "sess-stop-review",
    CODEX_FIXTURE_TASK_OUTPUT: "BLOCK: Missing empty-state guard in src/app.js:4-6.\nHandle empty input.\nPreserve retries.\nAdd a regression check.\nOmitted fifth line." };
  installFakeCodex(binDir, "refreshable-auth");
  initCommittedRepo(repo);

  const setup = run("node", [SCRIPT, "setup", "--enable-review-gate", "--json"], { cwd: repo, env });
  assert.equal(setup.status, 0, setup.stderr);
  assert.equal(JSON.parse(setup.stdout).reviewGateEnabled, true);

  assert.equal(run("node", [SCRIPT, "task", "--write", "fix the issue"], { cwd: repo, env }).status, 0);
  const taskThread = JSON.parse(fs.readFileSync(fakeStatePath, "utf8")).lastTurnStart.threadId;
  fs.writeFileSync(path.join(repo, "README.md"), "changed\n");

  const blocked = run("node", [STOP_HOOK], { cwd: repo, env,
    input: JSON.stringify({ cwd: repo, session_id: "sess-stop-review", last_assistant_message: "Updated retry logic." }) });
  assert.equal(blocked.status, 0, blocked.stderr);
  const blockedPayload = JSON.parse(blocked.stdout);
  assert.equal(blockedPayload.decision, "block");
  assert.match(blockedPayload.reason, /src\/app\.js:4-6/);

  const fakeState = JSON.parse(fs.readFileSync(fakeStatePath, "utf8"));
  const statePath = path.join(resolveStateDir(repo, env), "state.json");
  const jobsBefore = JSON.parse(fs.readFileSync(statePath, "utf8")).jobs;
  const gateJob = jobsBefore.find(job => job.title === "Codex Stop Gate Review");
  assert.ok(gateJob);
  assert.ok(blockedPayload.reason.includes(`fugato result ${gateJob.id}`));
  assert.match(blockedPayload.reason, /Handle empty input\.\nPreserve retries\.\nAdd a regression check\./);
  assert.doesNotMatch(blockedPayload.reason, /Omitted fifth line/);
  assert.equal(fakeState.lastThreadStart.ephemeral, true);

  const allowed = run("node", [STOP_HOOK], { cwd: repo, env,
    input: JSON.stringify({ cwd: repo, session_id: "sess-stop-review", stop_hook_active: true, last_assistant_message: "Fixed." }) });
  assert.equal(allowed.status, 0, allowed.stderr);
  assert.deepEqual(Object.keys(JSON.parse(allowed.stdout)), ["systemMessage"]);
  assert.deepEqual(JSON.parse(fs.readFileSync(fakeStatePath, "utf8")), fakeState);
  assert.deepEqual(JSON.parse(fs.readFileSync(statePath, "utf8")).jobs, jobsBefore);

  const resumed = run(process.execPath, [SCRIPT, "task", "--resume-last", "follow up"], { cwd: repo, env });
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.equal(JSON.parse(fs.readFileSync(fakeStatePath, "utf8")).lastTurnStart.threadId, taskThread);
});

test("stop hook skips clean workspaces and active or unresolved writers without starting a review", () => {
  const { repo, binDir, env } = runtimeFixture();
  setConfig(repo, "stopReviewGate", true);
  const stop = () => run(process.execPath, [STOP_HOOK], { cwd: repo, env,
    input: JSON.stringify({ cwd: repo, session_id: "sess-current" }) });
  const clean = stop();
  assert.equal(clean.status, 0, clean.stderr);
  assert.deepEqual(Object.keys(JSON.parse(clean.stdout)), ["systemMessage"]);
  assert.equal(fs.existsSync(fixtureStatePath(binDir)), false);

  fs.writeFileSync(path.join(repo, "untracked.txt"), "reviewable work\n");
  upsertJob(repo, { id: "writer-other-session", status: "running", jobClass: "task",
    sessionId: "sess-other", sandbox: "workspace-write", pid: process.pid });
  const writing = stop();
  assert.equal(writing.status, 0, writing.stderr);
  assert.ok(JSON.parse(writing.stdout).systemMessage.includes("writer-other-session"));
  assert.equal(fs.existsSync(fixtureStatePath(binDir)), false);

  upsertJob(repo, { id: "writer-other-session", status: "completed", pid: null, result: { turnEnded: true } });
  const inferred = { id: "inferred-writer", jobClass: "task", status: "completed", sandbox: "workspace-write",
    updatedAt: new Date(Date.now() - 60000).toISOString(), turnId: "open-turn", result: { inferredCompletion: true, turnEnded: false } };
  upsertJob(repo, { ...inferred, result: undefined });
  writeJobFile(repo, inferred.id, inferred);
  assert.ok(JSON.parse(stop().stdout).systemMessage.includes("inferred-writer"));
  upsertJob(repo, { id: inferred.id, recovered: true });
  writeJobFile(repo, inferred.id, { ...inferred, recovered: true });

  upsertJob(repo, { id: "writer-stale", status: "running", jobClass: "task", sandbox: "workspace-write",
    pid: 2147483647, updatedAt: "2000-01-01T00:00:00.000Z" });
  upsertJob(repo, { id: "writer-abandoned", status: "queued", jobClass: "task", sandbox: "workspace-write",
    createdAt: "2000-01-01T00:00:00.000Z", updatedAt: "2000-01-01T00:00:00.000Z", launcherPid: 2147483647 });
  const unresolved = { id: "writer-unresolved", status: "failed", jobClass: "task", sandbox: "workspace-write",
    turnId: "turn-unresolved", result: { failureSource: "transport", turnEnded: false } };
  upsertJob(repo, { ...unresolved, result: undefined });
  writeJobFile(repo, unresolved.id, unresolved);
  assert.ok(JSON.parse(stop().stdout).systemMessage.includes(unresolved.id));

  upsertJob(repo, { id: unresolved.id, recovered: true });
  writeJobFile(repo, unresolved.id, { ...unresolved, recovered: true });
  assert.equal(JSON.parse(stop().stdout).decision, "block", "stale/resolved records allow review");
});

test("stop gate verifies inferred blocked and needs_input writers against the private turn end", () => {
  const { repo, env } = runtimeFixture();
  setConfig(repo, "stopReviewGate", true);
  for (const status of ["blocked", "needs_input"]) {
    const job = { id: "inferred-" + status, jobClass: "task", status, sandbox: "workspace-write",
      sessionId: "other-session", updatedAt: new Date().toISOString(), turnId: "turn" };
    if (status === "blocked") Object.assign(job, { leaseExpiresAt: 0, inferredCompletion: true, turnEnded: false });
    upsertJob(repo, job);
    for (const turnEnded of [false, true]) {
      writeJobFile(repo, job.id, { ...job, result: { inferredCompletion: true, turnEnded } });
      const result = run(process.execPath, [STOP_HOOK], { cwd: repo, env, input: JSON.stringify({ cwd: repo }) });
      assert.equal(result.status, 0, result.stderr);
      const note = JSON.parse(result.stdout).systemMessage;
      if (turnEnded) assert.match(note, /no workspace changes/);
      else assert.ok(note.includes("writable task " + job.id), note);
    }
  }
});

test("stop gate protects accepted handleless writers only within their owner lease", () => {
  const { repo, env } = runtimeFixture();
  setConfig(repo, "stopReviewGate", true);
  fs.writeFileSync(path.join(repo, "README.md"), "changed\n");
  const now = Date.now();
  const accepted = { id: "accepted-writer", jobClass: "task", status: "running", sandbox: "workspace-write",
    threadId: "accepted-thread", pid: 2147483647, leaseExpiresAt: now + 60000 };
  upsertJob(repo, accepted); writeJobFile(repo, accepted.id, accepted);
  const stop = () => run(process.execPath, [STOP_HOOK], { cwd: repo, env, input: JSON.stringify({ cwd: repo }) });
  assert.ok(JSON.parse(stop().stdout).systemMessage.includes("task accepted-writer"));
  updateJob(repo, accepted.id, () => ({ leaseExpiresAt: now - 1 }));
  const legacy = { id: "legacy-accepted-writer", jobClass: "task", status: "running", sandbox: "workspace-write",
    threadId: "legacy-thread", pid: 2147483647, leaseSec: 3600, updatedAt: new Date(now - 600000).toISOString() };
  upsertJob(repo, legacy); writeJobFile(repo, legacy.id, legacy);
  assert.ok(JSON.parse(stop().stdout).systemMessage.includes("task legacy-accepted-writer"));
  updateJob(repo, legacy.id, () => ({ leaseExpiresAt: now - 1 }));
  assert.equal(JSON.parse(stop().stdout).decision, "block");
});

test("stop gate reviews when clean index metadata exceeds the limit", () => {
  const { repo, binDir, env } = runtimeFixture();
  setConfig(repo, "stopReviewGate", true);
  const preload = path.join(binDir, "large-index.mjs");
  fs.writeFileSync(preload, `
    import childProcess from "node:child_process";
    import { syncBuiltinESMExports } from "node:module";
    const spawnSync = childProcess.spawnSync;
    childProcess.spawnSync = function(command, args, options) {
      if (command === "git" && args[0] === "ls-files" && args.includes("--stage")) {
        return { status: null, error: Object.assign(new Error("large index"), { code: "ENOBUFS" }) };
      }
      if (args?.[0] === "--version" || (args?.[0] === "app-server" && args[1] === "--help")) return { status: 0, stdout: "fixture", stderr: "" };
      if (args?.[0] === ${JSON.stringify(SCRIPT)} && args[1] === "task") {
        return { status: 0, stdout: JSON.stringify({ rawOutput: "BLOCK: Review after ENOBUFS." }), stderr: "" };
      }
      return spawnSync(command, args, options);
    };
    syncBuiltinESMExports();
  `);
  const result = run(process.execPath, ["--import", preload, STOP_HOOK], { cwd: repo, env, input: JSON.stringify({ cwd: repo }) });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).decision, "block");
});

test("getWorkingTreeState propagates shrinking monotonic timeouts to nested submodules", t => {
  const repo = makeTempDir("git-budget-");
  fs.mkdirSync(path.join(repo, "nested"));
  fs.writeFileSync(path.join(repo, "nested", ".git"), "fixture gitlink\n");
  let elapsed = 1000;
  const calls = [];
  t.mock.method(performance, "now", () => elapsed);
  t.mock.method(childProcess, "spawnSync", (command, args, options) => {
    assert.equal(command, "git");
    const nested = options.cwd.endsWith(`${path.sep}nested`);
    calls.push({ timeout: options.timeout, nested });
    elapsed += 100;
    if (nested) return { status: null, error: Object.assign(new Error("slow submodule"), { code: "ETIMEDOUT" }) };
    const stdout = args[0] === "rev-parse" ? `${repo}\n`
      : args[0] === "ls-files" && args.includes("--stage") ? "160000 abcdef 0\tnested\0" : "";
    return { status: 0, stdout, stderr: "" };
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });

  assert.throws(() => getWorkingTreeState(repo, 5000), { code: "ETIMEDOUT" });
  assert.ok(calls.length >= 2);
  assert.equal(calls.at(-1).nested, true);
  assert.deepEqual(calls.map(call => call.timeout), calls.map((_, index) => 5000 - index * 100));
});

test("stop hook allows clean, disabled and empty-block reviews without blocking", () => {
  for (const [behavior, options = {}] of [
    ["adversarial-clean"],
    ["review-ok", { disabled: true }],
    ["review-ok", { raw: "BLOCK:   \n", failure: true }]
  ]) {
    const { repo, env } = runtimeFixture(behavior);
    fs.writeFileSync(path.join(repo, "README.md"), "changed\n");
    setConfig(repo, "stopReviewGate", !options.disabled);
    if (options.disabled) upsertJob(repo, { id: "task-live", status: "running", jobClass: "task", sessionId: "sess-current" });
    if (options.raw !== undefined) env.CODEX_FIXTURE_TASK_OUTPUT = options.raw;
    const result = run(process.execPath, [STOP_HOOK], { cwd: repo,
      env: { ...env, CODEX_COMPANION_SESSION_ID: "sess-current" },
      input: JSON.stringify({ cwd: repo, stop_hook_active: false }) });
    assert.equal(result.status, 0, `${behavior}: ${result.stderr}`);
    if (options.disabled || options.failure) {
      const note = JSON.parse(result.stdout);
      assert.deepEqual(Object.keys(note), ["systemMessage"]);
      assert.ok(note.systemMessage.trim().length);
    } else assert.equal(result.stdout, "");
  }
});

test("stop review reserves exit time from process start across backward clock steps and reports timeout without blocking", () => {
  const { repo, env } = runtimeFixture(), preload = path.join(repo, "stop-clock.mjs"), capture = path.join(repo, "stop-timeout.json");
  setConfig(repo, "stopReviewGate", true);
  fs.writeFileSync(preload, `
    import fs from "node:fs";
    import childProcess from "node:child_process";
    import { syncBuiltinESMExports } from "node:module";
    import { performance } from "node:perf_hooks";
    const started = Math.floor(performance.timeOrigin);
    let elapsed = 1000, wallOffset = 0;
    Object.defineProperty(performance, "now", { value: () => elapsed });
    Date.now = () => started + elapsed + wallOffset;
    process.stdin.prependOnceListener("data", () => { elapsed += 2000; wallOffset -= 60000; });
    const spawnSync = childProcess.spawnSync;
    childProcess.spawnSync = function(command, args, options) {
      if (args?.[0] === "--version" || (args?.[0] === "app-server" && args[1] === "--help")) { elapsed += 500; return { status: 0, stdout: "codex fixture", stderr: "" }; }
      if (args?.[0] === ${JSON.stringify(SCRIPT)} && args[1] === "task") {
        fs.writeFileSync(${JSON.stringify(capture)}, JSON.stringify({ elapsed, timeout: options.timeout }));
        return { status: null, error: Object.assign(new Error("review timeout"), { code: "ETIMEDOUT" }) };
      }
      return spawnSync(command, args, options);
    };
    syncBuiltinESMExports();
  `);
  const result = run(process.execPath, ["--import", preload, STOP_HOOK], { cwd: repo, env, input: JSON.stringify({ cwd: repo }) });
  assert.equal(result.status, 0, result.stderr);
  const note = JSON.parse(result.stdout);
  assert.deepEqual(Object.keys(note), ["systemMessage"]);
  assert.match(note.systemMessage, /timed out/);
  const recorded = JSON.parse(fs.readFileSync(capture, "utf8"));
  assert.equal(recorded.elapsed, 4000);
  assert.equal(recorded.timeout, 900000 - 30000 - recorded.elapsed);
});

test("review and adversarial review reuse one ready shared app-server", async t => {
  if (!await requireLocalSockets(t)) return;
  const repo = makeTempDir(), binDir = makeTempDir();
  installFakeCodex(binDir);
  initCommittedRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello again\n");
  const env = buildEnv(binDir);
  const ready = await readyBroker(repo, env); t.after(ready.close);
  assert.equal(run("node", [SCRIPT, "review"], { cwd: repo, env }).status, 0);
  assert.ok(loadBrokerSession(repo), "socket-capable runtime must start a broker");
  assert.equal(run("node", [SCRIPT, "adversarial-review"], { cwd: repo, env }).status, 0);
  assert.equal(JSON.parse(fs.readFileSync(fixtureStatePath(binDir), "utf8")).appServerStarts, 1);
});

test("human setup and status reports render checks, roles, actions and the review gate", () => {
  const roles = { roles: [{ id: "implement", backend: "codex", model: "model-a", effort: "high", source: "default" }],
    highStakes: { backend: "codex", model: "model-b", effort: "xhigh", source: "saved" } };
  const setup = render.renderSetupReport({ ready: false, node: { detail: "v22.0.0" }, npm: { detail: "10.0.0" },
    codex: { detail: "codex-cli 0.146.0" }, auth: { detail: "not logged in" }, sessionRuntime: { label: "shared broker" },
    tools: { browser: "on", computerUse: "off", nodeRepl: "on" }, reviewGateEnabled: true, defaultSandbox: "workspace-write",
    browserOrigins: { approval: "ask", preference: "never-ask" }, roles, actionsTaken: ["Wrote config.toml"], nextSteps: ["Log in"] });
  assert.match(setup, /^# Codex Setup\n\nStatus: needs attention\n/);
  for (const line of ["- tools (configuration only): browser on, computer-use off, node_repl on", "- review gate: enabled",
    "- default sandbox: workspace-write", "- browser policy for new tasks: never-ask (default; applied on first task)",
    "implement | codex | model-a | high | default", "high-stakes | codex | model-b | xhigh | saved",
    "Actions taken:\n- Wrote config.toml", "Next steps:\n- Log in"]) assert.ok(setup.includes(line), line);
  assert.ok(render.renderSetupReport({ ready: true, node: { detail: "v" }, npm: { detail: "v" }, codex: { detail: "v" },
    auth: { detail: "ok" }, sessionRuntime: { label: "direct" }, reviewGateEnabled: false,
    browserOrigins: { approval: "allow", preference: "ask" }, actionsTaken: [], nextSteps: [] })
    .includes("- browser policy for new tasks: allow (file; preserved); preference: ask"));

  const status = render.renderStatusReport({ sessionRuntime: { label: "shared broker" }, config: { stopReviewGate: true },
    running: [], latestFinished: null, recent: [], roles, needsReview: true }, { all: true });
  for (const line of ["Review gate: enabled", "No jobs recorded for this workspace.", "implement | codex | model-a | high | default",
    "The stop-time review gate is enabled."]) assert.ok(status.includes(line), line);
});

test("stop hook explains a missing runtime and a failed review instead of blocking", () => {
  const failing = runtimeFixture(`turn-error:${JSON.stringify({ status: "failed", error: { message: "Fixture review failed" } })}`);
  const stop = ({ repo, env }) => {
    const result = run(process.execPath, [STOP_HOOK], { cwd: repo, env, input: JSON.stringify({ cwd: repo, session_id: "sess-gate" }) });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  setConfig(failing.repo, "stopReviewGate", true);
  fs.writeFileSync(path.join(failing.repo, "README.md"), "changed\n");
  const failed = stop(failing);
  assert.equal(failed.decision, undefined, "a failed review never blocks the session");
  assert.match(failed.systemMessage, /^The stop-time Codex review task failed: /);

  const missing = runtimeFixture();
  setConfig(missing.repo, "stopReviewGate", true);
  fs.writeFileSync(path.join(missing.repo, "README.md"), "changed\n");
  fs.rmSync(path.join(missing.binDir, "codex"));
  const note = stop(missing);
  assert.equal(note.decision, undefined);
  assert.match(note.systemMessage, /^Codex is not set up for the review gate\..* Run \/fugato:setup\.$/s);
  assert.equal(fs.existsSync(path.join(missing.binDir, "fake-codex-state.json")), false, "no review starts without a runtime");
});

test("stop hook combines stop_hook_active and active-job notes in one nonblocking systemMessage", () => {
  const cwd = makeTempDir("stop-notes-");
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "file.txt"), "base\n");
  assert.equal(run("git", ["add", "file.txt"], { cwd }).status, 0);
  assert.equal(run("git", ["commit", "-qm", "base"], { cwd }).status, 0);
  setConfig(cwd, "stopReviewGate", true);
  upsertJob(cwd, { id: "pending-reader", jobClass: "task", sandbox: "read-only", status: "running" });
  const result = run(process.execPath, [STOP_HOOK], { cwd, env: process.env, input: JSON.stringify({ cwd, stop_hook_active: true }) });
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.deepEqual(Object.keys(payload), ["systemMessage"]);
  assert.match(payload.systemMessage, /already ran/);
  assert.match(payload.systemMessage, /pending-reader/);
});

test("stop hook treats a bare ALLOW line as unexpected output and allows ALLOW with a summary", () => {
  const cwd = makeTempDir("stop-allow-");
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "file.txt"), "base\n");
  assert.equal(run("git", ["add", "file.txt"], { cwd }).status, 0);
  assert.equal(run("git", ["commit", "-qm", "base"], { cwd }).status, 0);
  setConfig(cwd, "stopReviewGate", true);
  fs.writeFileSync(path.join(cwd, "file.txt"), "changed\n");
  const preload = path.join(cwd, "review-answer.cjs");
  fs.writeFileSync(preload, `
    const childProcess = require("node:child_process");
    const { syncBuiltinESMExports } = require("node:module");
    const original = childProcess.spawnSync;
    childProcess.spawnSync = (cmd, args, options) => {
      if (args?.[0] === "--version" || (args?.[0] === "app-server" && args[1] === "--help")) {
        return { status: 0, stdout: "codex-cli 0.146.0", stderr: "" };
      }
      if (cmd === process.execPath && args?.[1] === "task") {
        return { status: 0, stdout: JSON.stringify({ rawOutput: process.env.TEST_GATE_ANSWER }), stderr: "" };
      }
      return original(cmd, args, options);
    };
    syncBuiltinESMExports();
  `);
  const review = answer => run(process.execPath, ["-r", preload, STOP_HOOK], {
    cwd, env: { ...process.env, TEST_GATE_ANSWER: answer }, input: JSON.stringify({ cwd })
  });
  const malformed = review("ALLOW:   \nDetails on a later line");
  assert.equal(malformed.status, 0, malformed.stderr);
  assert.match(malformed.stdout ? JSON.parse(malformed.stdout).systemMessage : malformed.stderr, /unexpected answer/);
  const valid = review("ALLOW: Looks clean");
  assert.equal(valid.status, 0, valid.stderr);
  assert.equal(valid.stdout, "");
});
