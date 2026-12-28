import fs from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import crypto from "node:crypto";
import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDir, initGitRepo, run } from "./helpers.mjs";
import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { computerUseSetup, ensureComputerUseApproval, grantComputerAppsForThread, normalCodexHome, readTomlField } from "../plugins/codex/scripts/lib/setup-config.mjs";
import { acquireConfigLock } from "../plugins/codex/scripts/lib/tool-config.mjs";

const script = fileURLToPath(new URL("../plugins/codex/scripts/codex-companion.mjs", import.meta.url));
const USER_FILE = '# user\'s Codex app\n[apps]\nallowed = ["com.google.Chrome", "com.apple.finder", "not a bundle id"]\ndenied = ["com.evil.App"]\n';

function fixture(behavior = "review-ok") {
  const dir = makeTempDir(); installFakeCodex(dir, behavior);
  const repo = path.join(dir, "repo"); fs.mkdirSync(repo); initGitRepo(repo);
  const env = { ...buildEnv(dir), CODEX_COMPANION_HOME: path.join(dir, "isolated"), CLAUDE_PLUGIN_DATA: path.join(dir, "data") };
  const userDir = path.join(env.CODEX_HOME, "computer-use");
  fs.mkdirSync(path.join(userDir, "sessions"), { recursive: true });
  fs.writeFileSync(path.join(userDir, "config.toml"), USER_FILE);
  fs.writeFileSync(path.join(userDir, "sessions", "0199aaaa-bbbb-7ccc-8ddd-eeeeeeeeeeee.toml"), '[apps]\nallowed = ["com.apple.Notes"]\n');
  const digest = () => Object.fromEntries(fs.readdirSync(env.CODEX_HOME, { recursive: true }).sort().map(name => {
    const file = path.join(env.CODEX_HOME, name);
    return [name, fs.statSync(file).isFile() ? crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex") : "dir"];
  }));
  const isolatedFile = path.join(env.CODEX_COMPANION_HOME, "computer-use", "config.toml");
  const call = (...args) => run(process.execPath, [script, ...args], { cwd: repo, env });
  const json = result => { assert.equal(result.status, 0, result.stderr + result.stdout); return JSON.parse(result.stdout); };
  const state = () => JSON.parse(fs.readFileSync(path.join(dir, "fake-codex-state.json"), "utf8"));
  return { dir, repo, env, userDir, isolatedFile, call, json, state, digest, userHash: digest() };
}
const allowedIn = file => fs.existsSync(file) ? JSON.parse(/"allowed" = (\[.*\])/.exec(fs.readFileSync(file, "utf8"))?.[1] ?? "[]") : null;

test("Windows approval mirroring syncs files and commits provenance in order without syncing directories", t => {
  const f = fixture(), events = [], fsync = fs.fsyncSync, rename = fs.renameSync;
  t.mock.method(fs, "fsyncSync", fd => {
    if (fs.fstatSync(fd).isDirectory()) throw Object.assign(new Error("Directory flush is unsupported"), { code: "EPERM" });
    events.push("file-sync");
    return fsync(fd);
  });
  t.mock.method(fs, "renameSync", (from, to) => {
    if (!to.endsWith(".duet-lock")) events.push(to);
    return rename(from, to);
  });
  const result = ensureComputerUseApproval({ env: f.env, platform: "win32" });
  const preference = path.join(f.env.CODEX_COMPANION_HOME, "duet", "config.toml");
  assert.deepEqual(events, ["file-sync", preference, "file-sync", f.isolatedFile, "file-sync", preference]);
  assert.deepEqual(result.allowed, ["com.google.Chrome", "com.apple.finder"]);
  assert.deepEqual(readTomlField(fs.readFileSync(preference, "utf8"), ["computer_use_mirrored_apps"]), result.allowed);
  assert.equal(readTomlField(fs.readFileSync(preference, "utf8"), ["computer_use_mirrored_pending_apps"]), undefined);
  assert.deepEqual(ensureComputerUseApproval({ env: f.env, platform: "win32" }).changedFiles, []);
});

test("mirror copies only the user's always-allowed apps, idempotently and without touching ~/.codex", t => {
  const f = fixture();
  assert.equal(normalCodexHome(f.env), f.env.CODEX_HOME);
  const first = computerUseSetup({ env: f.env });
  assert.equal(first.preference, "mirror");
  assert.deepEqual(first.allowed, [{ app: "com.google.Chrome", source: "mirrored" }, { app: "com.apple.finder", source: "mirrored" }]);
  assert.deepEqual(first.codexApp.allowed, ["com.google.Chrome", "com.apple.finder"], "malformed entry is skipped");
  assert.deepEqual(allowedIn(f.isolatedFile), ["com.google.Chrome", "com.apple.finder"]);
  assert.doesNotMatch(fs.readFileSync(f.isolatedFile, "utf8"), /denied|com\.evil|com\.apple\.Notes/);
  assert.equal(fs.statSync(f.isolatedFile).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(path.join(f.env.CODEX_COMPANION_HOME, "computer-use")), ["config.toml"]);
  assert.deepEqual(computerUseSetup({ env: f.env }).changedFiles, [], "second pass is a no-op");
  assert.deepEqual(ensureComputerUseApproval({ env: f.env }), { computerUseApproval: "mirror", allowed: ["com.google.Chrome", "com.apple.finder"], changedFiles: [], backups: [] });
  assert.deepEqual(f.digest(), f.userHash, "user Codex home is byte-identical");
  fs.writeFileSync(path.join(f.userDir, "config.toml"), '[apps]\nallowed = ["com.apple.finder", "com.apple.Terminal"]\n');
  assert.deepEqual(computerUseSetup({ env: f.env }).allowed.map(a => a.app), ["com.apple.finder", "com.apple.Terminal"]);
  fs.writeFileSync(f.isolatedFile, '["apps"]\n"allowed" = ["com.apple.finder","com.apple.Terminal","com.local.Hand"]\n');
  assert.deepEqual(computerUseSetup({ env: f.env }).allowed.map(a => [a.app, a.source]), [["com.local.Hand", "explicit"], ["com.apple.finder", "mirrored"], ["com.apple.Terminal", "mirrored"]]);

  // Lock contention refuses without creating isolated config files.
  const locked = fixture(), lockFile = path.join(locked.env.CODEX_COMPANION_HOME, "duet", "config.toml");
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  const release = acquireConfigLock(lockFile);
  try {
    assert.throws(() => computerUseSetup({ env: locked.env }), /another process/);
    assert.equal(fs.existsSync(locked.isolatedFile), false);
    assert.equal(fs.existsSync(lockFile), false);
  } finally { release(); }

  // Interrupting mirror or ask commit boundaries preserves provenance consistency.
  for (const [operation, failAt] of [["mirror", 2], ["ask", 1]]) {
    const interrupted = fixture(), env = interrupted.env;
    const preference = path.join(env.CODEX_COMPANION_HOME, "duet", "config.toml");
    computerUseSetup({ env, approval: "ask", allow: ["com.local.Explicit"] });
    if (operation === "ask") computerUseSetup({ env, approval: "mirror" });
    let commits = 0;
    const rename = fs.renameSync;
    const fault = t.mock.method(fs, "renameSync", (from, to) => {
      if ([preference, interrupted.isolatedFile].includes(to) && ++commits === failAt) throw Object.assign(new Error("Injected mirror write failure"), { code: "EIO" });
      return rename(from, to);
    });
    try { assert.throws(() => computerUseSetup({ env, approval: operation }), { code: "EIO" }); }
    finally { fault.mock.restore(); }
    const record = fs.readFileSync(preference, "utf8");
    const provenance = [...(readTomlField(record, ["computer_use_mirrored_apps"]) ?? []), ...(readTomlField(record, ["computer_use_mirrored_pending_apps"]) ?? [])];
    assert.ok(allowedIn(interrupted.isolatedFile).filter(app => app !== "com.local.Explicit").every(app => provenance.includes(app)));
    assert.deepEqual(interrupted.digest(), interrupted.userHash);
    fs.writeFileSync(path.join(interrupted.userDir, "config.toml"), '[apps]\nallowed = []\n');
    assert.deepEqual(ensureComputerUseApproval({ env }).allowed, ["com.local.Explicit"]);
    assert.deepEqual(computerUseSetup({ env, approval: "ask" }).allowed, [{ app: "com.local.Explicit", source: "explicit" }]);
    assert.equal(readTomlField(fs.readFileSync(preference, "utf8"), ["computer_use_mirrored_pending_apps"]), undefined);
  }
  // Task startup retries a transient mirror error; persistent failure warns and keeps prior grants.
  for (const persistent of [false, true]) {
    const interrupted = fixture(), env = interrupted.env;
    const preference = path.join(env.CODEX_COMPANION_HOME, "duet", "config.toml");
    const source = path.join(interrupted.userDir, "config.toml");
    fs.writeFileSync(source, '[apps]\nallowed = []\n');
    computerUseSetup({ env, allow: ["com.local.Explicit"] });
    const previous = fs.readFileSync(interrupted.isolatedFile, "utf8");
    fs.writeFileSync(source, USER_FILE);
    const preload = path.join(interrupted.dir, "mirror-fault.cjs");
    fs.writeFileSync(preload, `const fs = require('node:fs');
const rename = fs.renameSync, files = ${JSON.stringify([preference, interrupted.isolatedFile])};
let commits = 0;
fs.renameSync = (from, to) => {
  if (files.includes(to) && (${persistent ? "to === files[1]" : "++commits === 3"})) throw Object.assign(new Error('Injected mirror write failure'), { code: 'EIO' });
  return rename(from, to);
};\n`);
    const result = run(process.execPath, [script, "task", "--json", "--report", "inspect"], {
      cwd: interrupted.repo, env: { ...env, NODE_OPTIONS: [env.NODE_OPTIONS, `--require=${preload}`].filter(Boolean).join(" ") }
    });
    assert.equal(interrupted.json(result).status, "completed");
    if (persistent) assert.match(result.stderr, /Computer Use approval preference not applied: Injected mirror write failure/);
    const seen = readTomlField(interrupted.state().lastTurnStart.computerUse.global, ["apps", "allowed"]);
    assert.deepEqual(seen, persistent ? ["com.local.Explicit"] : ["com.local.Explicit", "com.google.Chrome", "com.apple.finder"]);
    if (persistent) assert.equal(fs.readFileSync(interrupted.isolatedFile, "utf8"), previous);
    else assert.equal(readTomlField(fs.readFileSync(preference, "utf8"), ["computer_use_mirrored_pending_apps"]), undefined);
  }
});

test("ask stops mirroring and removes mirrored apps; allow/revoke/list/dry-run behave through unit and CLI", () => {
  const f = fixture();
  const listed = computerUseSetup({ env: f.env, dryRun: true });
  assert.equal(listed.dryRun, true);
  assert.equal(fs.existsSync(f.env.CODEX_COMPANION_HOME), false, "listing creates nothing");
  assert.deepEqual(listed.allowed.map(a => a.app), ["com.google.Chrome", "com.apple.finder"]);

  const dry = computerUseSetup({ env: f.env, allow: ["com.apple.Terminal"], dryRun: true });
  assert.equal(dry.dryRun, true);
  assert.equal(fs.existsSync(f.env.CODEX_COMPANION_HOME), false, "dry run writes nothing");

  const allowed = f.json(f.call("setup", "--allow-computer-app", "com.apple.Terminal", "--json")).computerUse;
  assert.deepEqual(allowed.allowed, [{ app: "com.google.Chrome", source: "mirrored" }, { app: "com.apple.finder", source: "mirrored" }, { app: "com.apple.Terminal", source: "explicit" }]);
  assert.deepEqual(allowedIn(f.isolatedFile), ["com.google.Chrome", "com.apple.finder", "com.apple.Terminal"]);

  const revoked = computerUseSetup({ env: f.env, revoke: ["com.apple.finder"] });
  assert.deepEqual(revoked.revoked, ["com.apple.finder"]);
  assert.deepEqual(computerUseSetup({ env: f.env, dryRun: true }).allowed.map(a => a.app).sort(), ["com.apple.Terminal", "com.google.Chrome"]);
  assert.deepEqual(computerUseSetup({ env: f.env, allow: ["com.apple.finder"] }).revoked, []);

  const ask = computerUseSetup({ env: f.env, approval: "ask" });
  assert.equal(ask.preference, "ask");
  assert.deepEqual(ask.allowed, [{ app: "com.apple.Terminal", source: "explicit" }, { app: "com.apple.finder", source: "explicit" }]);
  fs.writeFileSync(path.join(f.userDir, "config.toml"), '[apps]\nallowed = ["com.google.Chrome", "com.new.App"]\n');
  const userHash = f.digest();
  assert.deepEqual(computerUseSetup({ env: f.env, dryRun: true }).allowed.map(a => a.app), ["com.apple.Terminal", "com.apple.finder"]);
  assert.deepEqual(computerUseSetup({ env: f.env, approval: "mirror" }).allowed.map(a => a.app), ["com.apple.Terminal", "com.apple.finder", "com.google.Chrome", "com.new.App"]);

  const preferenceFile = path.join(f.env.CODEX_COMPANION_HOME, "duet", "config.toml"), preference = fs.readFileSync(preferenceFile, "utf8");
  const bad = f.call("setup", "--revoke-computer-app", "DO_NOT_LOG_FIXTURE", "--json");
  assert.notEqual(bad.status, 0);
  assert.doesNotMatch(bad.stderr, /DO_NOT_LOG_FIXTURE/);
  assert.equal(fs.readFileSync(preferenceFile, "utf8"), preference);
  assert.deepEqual(f.digest(), userHash, "~/.codex is never written");
  const backups = fs.readdirSync(path.join(f.env.CODEX_COMPANION_HOME, "computer-use")).filter(name => name.includes(".backup-"));
  assert.ok(backups.length >= 3);
  assert.ok(backups.every(name => (fs.statSync(path.join(f.env.CODEX_COMPANION_HOME, "computer-use", name)).mode & 0o777) === 0o600));
});

test("mirror runs before every task; a per-call --approve-computer-app grant exists only during the turn", () => {
  const f = fixture();
  const granted = f.json(f.call("task", "--json", "--report", "--approve-computer-app", "com.apple.Notes", "--approve-computer-app", " com.apple.Notes ", "--approve-computer-app", "org.mozilla.firefox", "investigate"));
  assert.deepEqual(granted.approvedComputerApps, ["com.apple.Notes", "org.mozilla.firefox"]);
  const seen = f.state().lastTurnStart.computerUse;
  assert.match(seen.session, /"allowed" = \["com\.apple\.Notes","org\.mozilla\.firefox"\]/);
  assert.match(seen.global, /com\.google\.Chrome/);
  assert.doesNotMatch(seen.global, /com\.apple\.Notes/);
  const sessions = path.join(f.env.CODEX_COMPANION_HOME, "computer-use", "sessions");
  assert.deepEqual(fs.existsSync(sessions) ? fs.readdirSync(sessions) : [], [], "grant is withdrawn when turn ends");
  assert.deepEqual(f.json(f.call("status", granted.jobId, "--json")).job.approvedComputerApps, ["com.apple.Notes", "org.mozilla.firefox"]);
  assert.notEqual(f.call("task", "--continue", granted.jobId, "--approve-computer-app", "com.apple.Notes", "again").status, 0);
  assert.deepEqual(f.digest(), f.userHash);

  // Grant helper restores pre-existing session files and rejects path traversal.
  const file = path.join(sessions, "thr_keep.toml"); fs.mkdirSync(sessions, { recursive: true }); fs.writeFileSync(file, '[apps]\nallowed = ["com.pre.Existing"]\n');
  const release = grantComputerAppsForThread("thr_keep", ["com.apple.Notes"], f.env);
  assert.deepEqual(allowedIn(file), ["com.pre.Existing", "com.apple.Notes"]);
  release();
  assert.equal(fs.readFileSync(file, "utf8"), '[apps]\nallowed = ["com.pre.Existing"]\n');
  assert.throws(() => grantComputerAppsForThread("../escape", ["com.apple.Notes"], f.env), /thread id/);
});

test("a Computer Use elicitation is accepted only with the per-call flag; otherwise the task is blocked, not completed", () => {
  const f = fixture("computer-use-requests");
  const denied = f.call("task", "--json", "--report", "capture chrome");
  assert.equal(denied.status, 2, denied.stderr);
  const report = JSON.parse(denied.stdout);
  assert.equal(report.status, "blocked");
  assert.deepEqual(report.blockers.map(b => [b.code, b.app]), [["computer_use_app_not_approved", "com.google.Chrome"]]);
  assert.deepEqual(f.state().serverRequestReplies.at(-1).result, { action: "cancel" });
  const log = fs.readFileSync(f.json(f.call("status", report.jobId, "--json")).job.logFile, "utf8");
  assert.match(log, /"kind":"computer-use-app".*"reason":"no-flag"/);
  assert.doesNotMatch(log + denied.stderr, /DO_NOT_LOG_FIXTURE|tool_params_display/);

  const approved = f.json(f.call("task", "--json", "--report", "--approve-computer-app", "com.google.Chrome", "capture chrome"));
  assert.equal(approved.status, "completed");
  assert.deepEqual(approved.blockers, []);
  assert.deepEqual(f.state().serverRequestReplies.at(-1).result, { action: "accept" });
  assert.match(f.state().lastTurnStart.computerUse.session, /com\.google\.Chrome/);
  assert.deepEqual(f.digest(), f.userHash);
});

const GRANULAR = { granular: { mcp_elicitations: true, rules: false, sandbox_approval: false, request_permissions: false, skill_approval: false } };

test("an owned job forwards an unapproved Computer Use request to the parent; the answer scopes the grant", () => {
  const f = fixture("computer-use-requests");
  computerUseSetup({ env: f.env, approval: "ask" });
  const sessionFile = threadId => path.join(f.env.CODEX_COMPANION_HOME, "computer-use", "sessions", `${threadId}.toml`);
  const answer = (launch, id, text) => run(process.execPath, [script, "answer", launch.jobId, "--owner", launch.ownerId, "--question", id, "--json"], { cwd: f.repo, env: f.env, input: text });
  const ask = text => {
    const launch = f.json(f.call("task", "--detached", "--json", "--report", "capture chrome"));
    const pending = f.json(f.call("wait", launch.jobId, "--owner", launch.ownerId, "--json", "--report"));
    assert.equal(pending.status, "needs_answer");
    assert.equal(pending.question.kind, "approval");
    assert.deepEqual(pending.question.options, ["Allow this call", "Allow for this task", "Allow always (isolated Codex home)", "Deny"]);
    assert.equal(f.json(answer(launch, pending.question.id, text)).status, "answer_submitted");
    const finished = f.call("wait", launch.jobId, "--owner", launch.ownerId, "--json", "--report");
    assert.ok([0, 2].includes(finished.status), finished.stderr + finished.stdout);
    const done = JSON.parse(finished.stdout);
    const log = fs.readFileSync(f.json(f.call("status", launch.jobId, "--json")).job.logFile, "utf8");
    assert.doesNotMatch(log, /DO_NOT_LOG_FIXTURE|tool_params_display/);
    return { done, log, reply: f.state().serverRequestReplies.at(-1), threadId: done.threadId };
  };

  const denied = ask("Deny");
  assert.deepEqual(f.state().lastThreadStart.approvalPolicy, GRANULAR);
  assert.deepEqual(f.state().lastTurnStart.approvalPolicy, GRANULAR);
  assert.equal(denied.done.status, "blocked");
  assert.equal(denied.done.approvalPolicy, "never+elicitations");
  assert.deepEqual(denied.done.blockers.map(b => [b.code, b.app]), [["computer_use_app_not_approved", "com.google.Chrome"]]);
  assert.deepEqual(denied.reply.result, { action: "cancel" });

  const task = ask("Allow for this task");
  assert.equal(task.done.status, "completed");
  assert.deepEqual(task.reply.result, { action: "accept" });
  assert.match(task.reply.computerUse.session, /com\.google\.Chrome/);
  assert.equal(fs.existsSync(sessionFile(task.threadId)), false);

  const always = ask("always");
  assert.equal(always.done.status, "completed");
  assert.match(always.reply.computerUse.global, /com\.google\.Chrome/);
  assert.deepEqual(allowedIn(f.isolatedFile), ["com.google.Chrome"]);
  assert.deepEqual(computerUseSetup({ env: f.env, dryRun: true }).allowed, [{ app: "com.google.Chrome", source: "explicit" }]);
  assert.deepEqual(f.digest(), f.userHash);
});

test("a refusal surfaced only through the tool result makes the turn blocked with a structured blocker", () => {
  const f = fixture("computer-use-denied");
  const result = f.call("task", "--json", "--report", "capture chrome");
  assert.equal(result.status, 2, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.status, "blocked");
  assert.equal(report.blockers[0].code, "computer_use_app_not_approved");
  assert.equal(report.blockers[0].app, "Google Chrome");
  assert.ok(report.blockers.some(b => b.code === "reported_blocked"), "the final answer's own 'Blocked' is kept as well");
  assert.doesNotMatch(JSON.stringify(report), /PRIVATE_FIXTURE/);
  const stored = JSON.parse(fs.readFileSync(report.resultFile, "utf8"));
  assert.equal(stored.blockers[0].code, "computer_use_app_not_approved");
  assert.doesNotMatch(JSON.stringify(stored.blockers), /PRIVATE_FIXTURE_STACK|PRIVATE_FIXTURE_ARGUMENTS/);
  assert.equal(f.json(f.call("status", report.jobId, "--json")).job.status, "blocked");
});

test("startup refuses a stale mirrored app after both removal attempts fail", () => {
  const f = fixture();
  ensureComputerUseApproval({ env: f.env });
  fs.writeFileSync(path.join(f.userDir, "config.toml"), '[apps]\nallowed = ["com.apple.finder", "com.new.App"]\n');
  const attempts = path.join(f.dir, "attempts"), preload = path.join(f.dir, "removal-fault.cjs");
  fs.writeFileSync(preload, `const fs = require("node:fs"), rename = fs.renameSync;
fs.renameSync = (from, to) => {
  if (to === ${JSON.stringify(f.isolatedFile)}) {
    fs.appendFileSync(${JSON.stringify(attempts)}, "x");
    throw Object.assign(new Error("Injected removal failure"), { code: "EACCES" });
  }
  return rename(from, to);
};`);
  const result = run(process.execPath, ["-r", preload, script, "task", "--json", "--report", "inspect"], {
    cwd: f.repo, env: f.env
  });
  assert.equal(fs.readFileSync(attempts, "utf8"), "xx");
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Computer Use.*com\.google\.Chrome.*permissions.*start again/i);
  assert.ok(result.stderr.includes(f.isolatedFile), result.stderr);
  assert.equal(fs.existsSync(path.join(f.dir, "fake-codex-state.json")), false);
  assert.deepEqual(allowedIn(f.isolatedFile), ["com.google.Chrome", "com.apple.finder"]);
  assert.equal(f.json(f.call("task", "--json", "--report", "inspect")).status, "completed");
  assert.deepEqual(allowedIn(f.isolatedFile), ["com.apple.finder", "com.new.App"]);
});
