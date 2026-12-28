import fs from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDir, initGitRepo, run, waitForCondition } from "./helpers.mjs";
import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { readJobFile, resolveStateDir, updateJob, upsertJob, writeJobFile } from "../plugins/codex/scripts/lib/state.mjs";
import { defaultSandboxSetup } from "../plugins/codex/scripts/lib/setup-config.mjs";
import { requestGrantsInSession } from "../plugins/codex/scripts/lib/worker-resolve.mjs";

const duet = fileURLToPath(new URL("../plugins/codex/bin/duet", import.meta.url));
function withEnv(env, fn) {
  const prev = {};
  for (const [k, v] of Object.entries(env)) { prev[k] = process.env[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  try { return fn(); } finally { for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
}
function fixture(options) {
  const dir = makeTempDir(); installFakeCodex(dir, undefined, options);
  const repo = path.join(dir, "repo"); fs.mkdirSync(repo); initGitRepo(repo);
  const script = fileURLToPath(new URL("../plugins/codex/scripts/codex-companion.mjs", import.meta.url));
  const env = { ...buildEnv(dir), CLAUDE_PLUGIN_DATA: path.join(dir, "data") };
  const call = (...args) => run(process.execPath, [script, ...args], { cwd: repo, env });
  const stored = id => readJobFile(path.join(resolveStateDir(repo, env), "jobs", `${id}.json`));
  const json = result => {
    assert.equal(result.status, 0, result.stderr);
    try { return JSON.parse(result.stdout); }
    catch { return JSON.parse(result.stdout.trim().split("\n").at(-1)); }
  };
  return { call, dir, repo, env, script, stored, json, state: () => JSON.parse(fs.readFileSync(path.join(dir, "fake-codex-state.json"))) };
}

test("sandbox defaults apply to fresh tasks; named and thread follow-ups inherit recorded settings with explicit overrides", () => {
  const f = fixture();
  const first = f.json(f.call("task", "--json", "investigate"));
  assert.deepEqual([first.sandbox, first.approvalPolicy], ["danger-full-access", "never"]);
  assert.deepEqual(f.state().lastTurnStart.sandboxPolicy, { type: "dangerFullAccess" });
  defaultSandboxSetup({ mode: "read-only", env: f.env });
  assert.equal(f.json(f.call("task", "--write", "--json", "investigate")).sandbox, "workspace-write");
  assert.equal(f.state().lastTurnStart.sandboxPolicy.type, "workspaceWrite");
  const other = path.join(f.dir, "other-workspace"); fs.mkdirSync(other); initGitRepo(other);
  const invoke = (args, cwd = f.repo) => run(duet, args, { cwd, env: f.env, input: "Synthetic follow-up brief." });
  f.env.CODEX_COMPANION_SESSION_ID = "ignored-session";
  const session = ["--session", "addressing-session"];
  const narrow = f.json(invoke(["task", ...session, "--fresh", "--model", "fixture-reviewer", "--effort", "high", "--fast",
    "--approve-browser-origin", "https://example.com", "--approve-computer-app", "com.example.Recorded"]));
  const narrowJob = f.stored(narrow.jobId);
  const followed = f.json(invoke(["task", ...session, "--to", narrow.worker.toLowerCase()], other));
  assert.equal(f.stored(followed.jobId).threadId, narrowJob.threadId);
  assert.equal(followed.worker, narrow.worker);
  const req = f.stored(followed.jobId).request;
  assert.equal(req.cwd, f.repo);
  assert.equal(f.stored(followed.jobId).sessionId, "addressing-session");
  assert.deepEqual([req.model, req.effort, req.sandbox, req.serviceTier], ["fixture-reviewer", "high", "read-only", "priority"]);
  assert.deepEqual([req.approvedBrowserOrigins, req.approvedComputerApps], [["https://example.com"], ["com.example.Recorded"]]);
  assert.equal(f.state().lastThreadResume.sandbox, "read-only");
  assert.equal(f.state().lastTurnStart.sandboxPolicy.type, "readOnly");

  const dup = { id: "legacy-duplicate", agentName: narrow.worker, jobClass: "task", status: "completed",
    sessionId: "addressing-session", workspaceRoot: other, threadId: "foreign-thread", createdAt: new Date(Date.now() + 1000).toISOString() };
  withEnv(f.env, () => { writeJobFile(other, dup.id, dup); upsertJob(other, dup); });
  const explicit = f.json(invoke(["task", ...session, "--to", narrow.worker, "--model", "fixture-editor", "--effort", "medium", "--sandbox", "workspace-write", "--normal",
    "--approve-browser-origin", "https://override.example", "--approve-computer-app", "com.example.Override"]));
  const latest = f.stored(explicit.jobId).request;
  assert.deepEqual([latest.model, latest.effort, latest.sandbox, latest.serviceTier], ["fixture-editor", "medium", "workspace-write", null]);
  assert.deepEqual([latest.approvedBrowserOrigins, latest.approvedComputerApps], [["https://override.example"], ["com.example.Override"]]);
  assert.equal(f.stored(explicit.jobId).threadId, narrowJob.threadId, "legacy duplicate names prefer the caller workspace");
});

test("task cwd and follow-ups stay in the requested directory while state, snapshots and reviews use the repository root", () => {
  const f = fixture({ mutable: true });
  const sub = path.join(f.repo, "packages", "web");
  fs.mkdirSync(sub, { recursive: true });
  fs.writeFileSync(path.join(f.repo, "pre-existing.txt"), "baseline\n");
  const binary = path.join(f.dir, "codex");
  fs.writeFileSync(binary, fs.readFileSync(binary, "utf8").replace('case "turn/start": {', `case "turn/start": {
    fs.appendFileSync(${JSON.stringify(path.join(f.repo, "root-edited.txt"))}, "edit\\n");
    fs.appendFileSync(path.join(ensureThread(state, message.params.threadId).cwd, "cwd-edited.txt"), "edit\\n");`));
  f.env.CODEX_COMPANION_SESSION_ID = "subdirectory-session";
  const task = (...args) => f.json(run(duet, ["task", ...args], { cwd: f.repo, env: f.env, input: "Inspect the fixture." }));
  const stateDir = resolveStateDir(f.repo, f.env);
  const assertJob = (report, cwd) => {
    const job = f.stored(report.jobId);
    assert.equal(report.status, "completed");
    assert.equal(job.request.cwd, cwd);
    assert.equal(job.workspaceRoot, f.repo);
    assert.equal(path.dirname(job.resultFile), path.join(stateDir, "jobs"));
    return job;
  };
  const firstJob = assertJob(task("--cwd", sub), sub);
  assert.equal(f.state().lastThreadStart.cwd, sub);
  const details = JSON.parse(fs.readFileSync(firstJob.resultFile));
  assert.ok(details.touchedFiles.includes("packages/web/cwd-edited.txt"));
  assert.ok(details.touchedFiles.includes("root-edited.txt"));
  assert.ok(details.preExistingChanges.includes("pre-existing.txt"));
  assert.equal(details.fileTracking.status, "complete");
  const followup = assertJob(task("--thread", firstJob.threadId), sub);
  assert.equal(followup.threadId, firstJob.threadId);
  assert.equal(f.state().lastThreadResume.cwd, sub);
  const alias = path.join(f.dir, "web-alias");
  fs.symlinkSync(sub, alias, process.platform === "win32" ? "junction" : "dir");
  assertJob(task("--cwd", alias), alias);
  assert.equal(f.state().lastThreadStart.cwd, fs.realpathSync(sub));
  f.json(f.call("review", "--cwd", sub, "--scope", "working-tree", "--json"));
  assert.equal(f.state().lastThreadStart.cwd, f.repo);
});

test("named follow-ups stay session-scoped while explicit continuations inherit the selected request", () => {
  const f = fixture();
  f.env.CODEX_COMPANION_SESSION_ID = "session-a";
  const first = f.json(f.call("task", "--direct", "--fresh", "--sandbox", "read-only", "--model", "session-a-model", "--effort", "high", "--fast", "fixture"));
  const own = f.json(f.call("task", "--direct", "--to", first.worker, "--effort", "medium", "--normal", "fixture"));
  const thread = f.stored(own.jobId).threadId;
  f.env.CODEX_COMPANION_SESSION_ID = "session-b";
  const foreign = f.json(f.call("task", "--direct", "--thread", thread, "--sandbox", "danger-full-access", "--model", "session-b-model", "--effort", "max", "--fast",
    "--approve-browser-origin", "https://foreign.example", "--approve-computer-app", "com.example.Foreign", "fixture"));
  f.env.CODEX_COMPANION_SESSION_ID = "session-a";
  const followup = f.json(f.call("task", "--direct", "--to", first.worker, "fixture"));
  const req = f.stored(followup.jobId).request;
  assert.deepEqual([req.sandbox, req.model, req.effort, req.serviceTier], ["read-only", "session-a-model", "medium", null]);
  assert.deepEqual([req.approvedBrowserOrigins, req.approvedComputerApps], [[], []]);
  assert.equal(f.state().lastTurnStart.sandboxPolicy.type, "readOnly");
  const details = f.json(f.call("result", followup.jobId, "--details"));
  assert.deepEqual([details.settingsInheritance.jobId, details.settingsInheritance.skippedJobId, details.settingsInheritance.scope], [own.jobId, foreign.jobId, "session"]);
  assert.equal(Object.hasOwn(followup, "settingsInheritance"), false);

  withEnv(f.env, () => updateJob(f.repo, foreign.jobId, () => ({ approvedBrowserOrigins: ["https://one-call.example"], approvedComputerApps: ["com.example.OneCall"] })));
  const foreignJob = f.stored(foreign.jobId);
  f.env.CODEX_COMPANION_SESSION_ID = "session-c";
  const restarted = f.json(f.call("task", "--continue", foreign.jobId, "--direct", "fixture"));
  const restartedJob = f.stored(restarted.jobId);
  assert.deepEqual([restartedJob.request.continuedFrom, restartedJob.threadId, restartedJob.sessionId], [foreign.jobId, thread, "session-c"]);
  for (const key of ["sandbox", "write", "model", "effort", "serviceTier", "approvedBrowserOrigins", "approvedComputerApps"]) {
    assert.deepEqual(restartedJob.request[key], key.startsWith("approved") ? [] : foreignJob.request[key], key);
  }
  assert.equal(f.state().lastTurnStart.sandboxPolicy.type, "dangerFullAccess");
  assert.equal(f.state().lastTurnStart.computerUse.session, null);

  f.env.CODEX_COMPANION_SESSION_ID = "session-d";
  const threaded = f.json(f.call("task", "--direct", "--thread", thread, "fixture"));
  const threadedJob = f.stored(threaded.jobId);
  assert.deepEqual([threadedJob.threadId, threadedJob.sessionId], [thread, "session-d"]);
  for (const key of ["sandbox", "write", "model", "effort", "serviceTier", "approvedBrowserOrigins", "approvedComputerApps"]) {
    assert.deepEqual(threadedJob.request[key], restartedJob.request[key], key);
  }
  assert.equal(f.state().lastTurnStart.computerUse.session, null);
  const threadedDetails = f.json(f.call("result", threaded.jobId, "--details"));
  assert.deepEqual([threadedDetails.settingsInheritance.jobId, threadedDetails.settingsInheritance.scope], [restarted.jobId, "workspace"]);
  assert.equal(Object.hasOwn(threaded, "settingsInheritance"), false);
});

test("background task persists and reports the deliberately requested sandbox", async () => {
  const f = fixture();
  defaultSandboxSetup({ mode: "read-only", env: f.env });
  const queued = f.json(f.call("task", "--background", "--sandbox", "danger-full-access", "--fast", "--effort", "max", "--json", "investigate"));
  assert.equal(queued.sandbox, "danger-full-access");
  assert.equal(queued.approvalPolicy, "never+elicitations", "an owned job can forward Computer Use requests to its parent");
  const job = await waitForCondition(() => {
    const saved = f.stored(queued.jobId);
    return saved && (saved.status === "completed" || saved.status === "failed") ? saved : null;
  }, "background task completion");
  assert.equal(job.status, "completed");
  const details = f.json(f.call("result", queued.jobId, "--details"));
  assert.equal(details.sandbox, "danger-full-access");
  assert.deepEqual(f.state().lastTurnStart.sandboxPolicy, { type: "dangerFullAccess" });
  assert.deepEqual([f.state().lastTurnStart.serviceTier, f.state().lastTurnStart.effort], ["priority", "max"]);
  for (const launch of f.state().launches) assert.equal(fs.realpathSync(launch.home), fs.realpathSync(f.env.CODEX_COMPANION_HOME));
});

test("creating a nested repository mid-turn keeps artifacts under the admitted workspace", () => {
  const f = fixture(), cwd = path.join(f.repo, "pkg");
  fs.mkdirSync(cwd);
  const preload = path.join(f.dir, "nested-repo.cjs");
  fs.writeFileSync(preload, `const cp = require("node:child_process"), fs = require("node:fs");
    const write = fs.writeFileSync;
    fs.writeFileSync = function(file, data, ...rest) {
      if (typeof file === "string" && typeof data === "string" && data.includes('"turnInterruptAttempted"') &&
          !fs.existsSync(${JSON.stringify(path.join(cwd, ".git"))})) {
        cp.execFileSync("git", ["init", "-q", ${JSON.stringify(cwd)}]);
      }
      return write.call(this, file, data, ...rest);
    };`);
  const result = f.json(run(process.execPath, ["-r", preload, f.script, "task", "--cwd", cwd, "--json", "Run"], { cwd: f.repo, env: f.env }));
  assert.ok(fs.existsSync(path.join(cwd, ".git")));
  const job = f.stored(result.jobId);
  assert.equal(result.ownerId, job.ownerId);
  assert.equal(result.resultFile, job.resultFile);
  assert.equal(JSON.parse(fs.readFileSync(result.resultFile, "utf8")).jobId, job.id);
});

test("inheriting request grants requires a nonempty matching original session", () => {
  const job = { request: {}, sessionId: null, dispatchSessionId: null };
  assert.equal(requestGrantsInSession(job, null), false);
  assert.equal(requestGrantsInSession({ ...job, sessionId: "B", dispatchSessionId: "A" }, "B"), false);
  assert.equal(requestGrantsInSession({ ...job, sessionId: "A", dispatchSessionId: "A" }, "A"), true);
});

test("task --ultrafast sends serviceTier ultrafast on turn/start; follow-ups inherit it and --normal resets it", () => {
  const f = fixture();
  f.env.CODEX_COMPANION_SESSION_ID = "ultrafast-session";
  fs.mkdirSync(f.env.CODEX_COMPANION_HOME, { recursive: true });
  fs.writeFileSync(path.join(f.env.CODEX_COMPANION_HOME, "models_cache.json"), JSON.stringify({
    fetched_at: "2026-12-01T00:00:00Z",
    models: [{
      slug: "gpt-6.2-sol", display_name: "GPT-6.2 Sol",
      supported_reasoning_levels: [{ effort: "high" }], default_reasoning_level: "high",
      service_tiers: [{ id: "priority", name: "Priority" }, { id: "ultrafast", name: "Ultrafast" }]
    }]
  }));
  const invoke = (args, input = "Run the fixture.") => run(process.execPath, [duet, ...args], { cwd: f.repo, env: f.env, input });

  const first = f.json(invoke(["task", "--fresh", "--model", "gpt-6.2-sol", "--effort", "high", "--ultrafast"]));
  assert.equal(first.status, "completed");
  assert.equal(f.state().lastTurnStart.serviceTier, "ultrafast");
  assert.equal(f.json(f.call("result", first.jobId, "--details")).serviceTier, "ultrafast");

  const viaTo = f.json(invoke(["task", "--to", first.worker], "Follow up via --to."));
  assert.equal(viaTo.status, "completed");
  assert.equal(f.state().lastTurnStart.serviceTier, "ultrafast");

  const badContinue = invoke(["task", "--continue", viaTo.jobId, "--ultrafast"], "Should fail.");
  assert.equal(badContinue.status, 1);
  assert.match(badContinue.stderr, /--continue inherits the original job's ultrafast setting/);
  const viaContinue = f.json(invoke(["task", "--continue", viaTo.jobId], "Follow up via --continue."));
  assert.equal(viaContinue.status, "completed");
  assert.equal(f.state().lastTurnStart.serviceTier, "ultrafast");

  const reset = f.json(invoke(["task", "--to", first.worker, "--normal"], "Reset speed to normal."));
  assert.equal(reset.status, "completed");
  assert.equal(f.state().lastTurnStart.serviceTier, null);
  assert.equal(f.json(f.call("result", reset.jobId, "--details")).serviceTier, null);

  const toFast = f.json(invoke(["task", "--to", first.worker, "--fast"], "Switch to fast."));
  assert.equal(toFast.status, "completed");
  assert.equal(f.state().lastTurnStart.serviceTier, "priority");
});

test("conflicting speed flags are rejected before launch and help documents --ultrafast", () => {
  const f = fixture();
  const invoke = (args, input = "Must not start.") => run(process.execPath, [duet, ...args], { cwd: f.repo, env: f.env, input });
  for (const flags of [["--fast", "--ultrafast"], ["--normal", "--ultrafast"]]) {
    const failed = invoke(["task", ...flags]);
    assert.equal(failed.status, 1, flags.join(" "));
    assert.match(failed.stderr, /Choose one of --fast, --normal or --ultrafast\./, flags.join(" "));
  }
  assert.equal(fs.existsSync(path.join(f.dir, "fake-codex-state.json")), false);
  const help = invoke(["task", "--help"], "");
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /--ultrafast/);
});

test("fresh dispatch refuses damaged safety settings before launch and preserves the file", () => {
  const f = fixture();
  f.env.CODEX_COMPANION_HOME = path.join(f.dir, "isolated");
  const pref = path.join(f.env.CODEX_COMPANION_HOME, "duet", "config.toml");
  fs.mkdirSync(path.dirname(pref), { recursive: true });
  const cases = [
    ["default_sandbox", '[default_sandbox]\nmode = "read-only"'],
    ["default_sandbox", 'default_sandbox.mode = "workspace-write"'],
    ["default_sandbox", 'default_sandbox "read-only"'],
    ["default_sandbox", 'default_sandbox = "read-only"\n[default_sandbox.extras]'],
    ["default_sandbox", 'default_sandbox = "read-only"\n"default_sandbox" = "danger-full-access"'],
    ["permission_mapping", '["permission_mapping"]\nmode = "claude"'],
    ["permission_mapping", '"permission_mapping".mode = "claude"'],
    ["permission_mapping", 'permission_mapping: "claude"'],
    ["permission_mapping", 'permission_mapping = "claude'],
    ["browser_approval", '"browser_approval" "ask"'],
    ["browser_approval", 'browser_approval = "unknown"'],
    ["computer_use_approval", 'computer_use_approval = ["ask"]'],
    ["computer_use_mirrored_apps", 'computer_use_mirrored_apps = "com.example.App"'],
    ["computer_use_mirrored_pending_apps", '[[computer_use_mirrored_pending_apps]]'],
    ["computer_use_revoked_apps", 'computer_use_revoked_apps = ["invalid"]'],
    ["project_docs", 'project_docs.mode = "agents-only"'],
    ["max_concurrent", 'max_concurrent.limit = 2'],
    ["default_max_minutes", 'default_max_minutes : 1'],
    ["default_max_tokens", 'default_max_tokens = [12]']
  ];
  for (const [key, text] of cases) {
    fs.writeFileSync(pref, text);
    const result = f.call("task", "--fresh", "--json", "inspect");
    assert.notEqual(result.status, 0, text);
    assert.ok(result.stderr.includes(pref) && result.stderr.includes(key), result.stderr);
    assert.equal(fs.existsSync(path.join(f.dir, "fake-codex-state.json")), false);
    assert.equal(fs.readFileSync(pref, "utf8"), text);
  }
  const valid = '# [default_sandbox]\n"default_sandbox" = "workspace-write"\npermission_mapping = "off"\n' +
    'browser_approval = "ask"\ncomputer_use_approval = "ask"\nproject_docs = "agents-only"\n' +
    'default_max_tokens = 99_999\nmax_concurrent = 2\n[example]\ndefault_sandbox.mode = "demo"\n';
  fs.writeFileSync(pref, valid);
  assert.equal(f.json(f.call("task", "--fresh", "--json", "inspect")).sandbox, "workspace-write");
  assert.equal(fs.readFileSync(pref, "utf8"), valid);
});

test("rescue routing adds --write only to fresh edits and preserves a resumed workspace-write sandbox", () => {
  for (const file of ["agents/codex-rescue.md", "skills/codex-cli-runtime/SKILL.md"]) {
    const text = fs.readFileSync(new URL("../plugins/codex/" + file, import.meta.url), "utf8");
    assert.match(text, /only for fresh (?:implementation|edit).*--write/i);
    assert.match(text, /--to.*--resume-last.*(?:omit|never add).*--write.*recorded sandbox/i);
    assert.doesNotMatch(text, /For implementation and fix requests, add .*--write/);
  }
  const f = fixture();
  f.env.CODEX_COMPANION_SESSION_ID = "rescue-test";
  f.env.CODEX_COMPANION_HOME = path.join(f.dir, "isolated");
  defaultSandboxSetup({ env: f.env, mode: "danger-full-access" });
  const task = (...args) => f.json(run(duet, ["task", "--quiet", ...args], {
    cwd: f.repo, env: f.env, input: "apply the top fix"
  }));
  const first = task("--fresh", "--sandbox", "workspace-write");
  for (const flags of [["--to", first.jobId], ["--resume-last"]]) {
    const next = task(...flags);
    assert.equal(f.stored(next.jobId).threadId, f.stored(first.jobId).threadId);
    assert.equal(f.state().lastThreadResume.sandbox, "workspace-write");
    assert.equal(f.state().lastTurnStart.sandboxPolicy.type, "workspaceWrite");
  }
});

test("malformed isolated approval fields stop dispatch and doctor identifies the file and key", () => {
  for (const [directory, key, content] of [
    ["browser", "approval_mode", '[approval_mode]\nmode = "ask"'],
    ["browser", "origins.denied", '[origins]\ndenied = "not-an-array"'],
    ["computer-use", "apps.allowed", 'apps.allowed.mode = "ask"']
  ]) {
    const f = fixture();
    f.env.CODEX_COMPANION_HOME = path.join(f.dir, "isolated");
    const file = path.join(f.env.CODEX_COMPANION_HOME, directory, "config.toml");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    const result = f.call("task", "--fresh", "--json", "inspect");
    assert.notEqual(result.status, 0, key);
    assert.ok(result.stderr.includes(file) && result.stderr.includes(key), result.stderr);
    assert.equal(fs.existsSync(path.join(f.dir, "fake-codex-state.json")), false);
    const doctor = f.call("doctor", "--offline", "--json");
    assert.equal(doctor.status, 1);
    assert.ok(JSON.parse(doctor.stdout).checks.some(check => check.status === "fail" && check.summary.includes(key) && check.summary.includes(file)));
    assert.equal(fs.readFileSync(file, "utf8"), content);
  }
});

test("failed browser approval reconciliation cannot retain unrestricted access after ask", () => {
  const f = fixture();
  f.env.CODEX_COMPANION_HOME = path.join(f.dir, "isolated");
  const browser = path.join(f.env.CODEX_COMPANION_HOME, "browser", "config.toml");
  const prefs = path.join(f.env.CODEX_COMPANION_HOME, "duet", "config.toml");
  for (const file of [browser, prefs]) fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(browser, 'approval_mode = "never_ask"\n');
  fs.writeFileSync(prefs, 'browser_approval = "ask"\n');
  const fault = path.join(f.dir, "browser-fault.cjs");
  fs.writeFileSync(fault, `const fs = require("node:fs"), rename = fs.renameSync;
fs.renameSync = (from, to) => {
  if (to === ${JSON.stringify(browser)}) throw new Error("Write refused");
  return rename(from, to);
};`);
  const result = run(process.execPath, ["-r", fault, f.script, "task", "--fresh", "inspect"], { cwd: f.repo, env: f.env });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /browser_approval.*ask.*browser\/config\.toml/);
  assert.equal(fs.existsSync(path.join(f.dir, "fake-codex-state.json")), false);
  assert.equal(fs.readFileSync(browser, "utf8"), 'approval_mode = "never_ask"\n');
});
