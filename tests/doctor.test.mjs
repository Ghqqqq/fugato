import fs from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDir, initGitRepo, run, writeExecutable } from "./helpers.mjs";
import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { installFakeAntigravity } from "./fake-antigravity-fixture.mjs";
import { resolveStateDir } from "../plugins/codex/scripts/lib/state.mjs";
import { runDoctor, renderDoctorReport } from "../plugins/codex/scripts/lib/doctor.mjs";

const cli = fileURLToPath(new URL("../plugins/codex/scripts/codex-companion.mjs", import.meta.url));
const DEAD_PID = 2147483647;

function snapshotTree(target) {
  let stat;
  try {
    stat = fs.lstatSync(target);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  if (stat.isSymbolicLink()) return { type: "symlink", link: fs.readlinkSync(target) };
  if (stat.isDirectory()) {
    return {
      type: "dir",
      entries: fs.readdirSync(target).sort().map(name => [name, snapshotTree(path.join(target, name))])
    };
  }
  if (stat.isFile()) return { type: "file", content: fs.readFileSync(target, "utf8") };
  return { type: "other" };
}

function writeFakeAgy(binDir, { version = "1.5.16", versionOutput = null, extraStderr = "" } = {}) {
  const file = path.join(binDir, "agy");
  const out = versionOutput ?? `agy ${version}\n`;
  writeExecutable(file, `#!${process.execPath}
const args = process.argv.slice(2);
if (args.includes("--version")) {
  ${extraStderr ? `process.stderr.write(${JSON.stringify(extraStderr)});` : ""}
  process.stdout.write(${JSON.stringify(out)}); process.exit(0);
}
process.exit(0);
`);
  return file;
}

function installFakeFugatoLive(claudeRoot, { version = "1.10.0", invalidManifest = false } = {}) {
  const pluginDir = path.join(claudeRoot, "plugins", "cache", "fugato", "fugato-live", version);
  fs.mkdirSync(path.join(pluginDir, ".claude-plugin"), { recursive: true });
  fs.writeFileSync(
    path.join(pluginDir, ".claude-plugin", "plugin.json"),
    invalidManifest ? "{ broken json" : JSON.stringify({ name: "fugato-live", version }, null, 2)
  );
  fs.mkdirSync(path.join(claudeRoot, "plugins"), { recursive: true });
  fs.writeFileSync(
    path.join(claudeRoot, "plugins", "installed_plugins.json"),
    JSON.stringify({ version: 2, plugins: { "fugato-live@fugato": [{ scope: "user", installPath: pluginDir, version }] } })
  );
  return pluginDir;
}

function createFixture({ withCodex = true, withAgy = true, agyVersion = "1.5.16", withLive = true, withHome = true, codexBehavior = "review-ok" } = {}) {
  const root = makeTempDir("doctor-");
  const repo = path.join(root, "repo");
  const binDir = path.join(root, "bin");
  const agyBinDir = path.join(root, "agy-bin");
  const home = path.join(root, "home");
  const claudeRoot = path.join(home, ".claude");
  const isolated = path.join(root, "isolated");

  for (const dir of [repo, binDir, agyBinDir, home]) fs.mkdirSync(dir, { recursive: true });
  initGitRepo(repo);

  if (withHome) fs.mkdirSync(isolated, { recursive: true });
  if (withCodex) installFakeCodex(binDir, codexBehavior);
  const agyPath = withAgy ? writeFakeAgy(agyBinDir, { version: agyVersion }) : null;
  if (withLive) installFakeFugatoLive(claudeRoot);

  const env = {
    ...buildEnv(binDir),
    HOME: home,
    USERPROFILE: home,
    CLAUDE_CONFIG_DIR: claudeRoot,
    CLAUDE_PLUGIN_DATA: path.join(root, "data"),
    CODEX_COMPANION_HOME: isolated,
    CODEX_HOME: path.join(home, ".codex"),
    CODEX_SQLITE_HOME: path.join(home, ".codex"),
    FUGATO_ANTIGRAVITY_BIN: agyPath ?? "",
    PATH: `${binDir}${path.delimiter}${path.dirname(process.execPath)}`
  };
  if (!withCodex) env.CODEX_COMPANION_BIN = path.join(root, "missing-codex");

  return { root, repo, binDir, agyBinDir, home, claudeRoot, isolated, env, agyPath };
}

function findCheck(report, id) {
  const found = report.checks.find(entry => entry.id === id);
  assert.ok(found, `Missing check '${id}'. Present: ${report.checks.map(entry => entry.id).join(", ")}`);
  return found;
}

function assertValidSchema(report) {
  assert.equal(typeof report.ok, "boolean");
  assert.ok(Array.isArray(report.checks) && report.checks.length >= 10);
  const ids = new Set();
  for (const entry of report.checks) {
    assert.deepEqual(Object.keys(entry).sort(), ["code", "fix", "id", "status", "summary"]);
    assert.ok(typeof entry.id === "string" && entry.id.length > 0 && !ids.has(entry.id));
    ids.add(entry.id);
    assert.ok(["pass", "warn", "fail"].includes(entry.status));
    assert.ok(typeof entry.code === "string" && entry.code.length > 0);
    assert.ok(typeof entry.summary === "string" && entry.summary.length > 0);
    assert.ok(entry.fix === null || (typeof entry.fix === "string" && entry.fix.length > 0));
  }
  assert.equal(report.ok, report.checks.every(entry => entry.status !== "fail"));
}

test("doctor --offline --json and table output match schema and leave temp home unchanged", () => {
  const f = createFixture();
  const beforeIsolated = snapshotTree(f.isolated);
  const beforeHome = snapshotTree(f.home);

  const result = run(process.execPath, [cli, "doctor", "--offline", "--json"], { cwd: f.repo, env: f.env });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const report = JSON.parse(result.stdout);
  assertValidSchema(report);
  assert.equal(report.ok, true);
  assert.equal(findCheck(report, "codex.binary").status, "pass");
  assert.equal(findCheck(report, "codex.home").status, "pass");
  assert.equal(findCheck(report, "codex.auth").code, "codex_auth_skipped_offline");
  assert.equal(findCheck(report, "antigravity.binary").status, "pass");
  assert.equal(findCheck(report, "antigravity.auth").code, "antigravity_auth_skipped_offline");
  assert.equal(findCheck(report, "plugins.fugato_live").status, "pass");

  assert.deepEqual(snapshotTree(f.isolated), beforeIsolated, "isolated home must remain unchanged");
  assert.deepEqual(snapshotTree(f.home), beforeHome, "user home must remain unchanged");
  assert.equal(fs.existsSync(path.join(f.binDir, "fake-codex-state.json")), false, "offline doctor must never start codex app-server");

  const table = run(process.execPath, [cli, "doctor", "--offline"], { cwd: f.repo, env: f.env });
  assert.equal(table.status, 0, table.stderr);
  assert.match(table.stdout, /Fugato Doctor: OK/);
  assert.match(table.stdout, /codex\.binary/);
  assert.deepEqual(snapshotTree(f.isolated), beforeIsolated);
});

test("doctor --offline leaves a missing isolated home uncreated (never mkdir)", async () => {
  const f = createFixture({ withHome: false });
  assert.equal(fs.existsSync(f.isolated), false);
  const report = await runDoctor({ cwd: f.repo, offline: true, env: f.env });
  assertValidSchema(report);
  assert.equal(report.ok, true);
  const homeCheck = findCheck(report, "codex.home");
  assert.equal(homeCheck.status, "warn");
  assert.equal(homeCheck.code, "codex_home_missing");
  assert.ok(homeCheck.fix);
  assert.equal(fs.existsSync(f.isolated), false, "doctor must never create missing isolated home");
});

test("online doctor spawns zero Codex app-server / ACP sessions and leaves temp home unchanged", async () => {
  const f = createFixture({ withAgy: false });
  const acp = installFakeAntigravity(path.join(f.root, "fake-acp"), { version: "1.5.16" });
  f.env.FUGATO_ANTIGRAVITY_BIN = acp.binary;

  const beforeIsolated = snapshotTree(f.isolated);
  const beforeHome = snapshotTree(f.home);
  const absentReport = await runDoctor({ cwd: f.repo, offline: false, env: f.env });
  assertValidSchema(absentReport);
  assert.equal(findCheck(absentReport, "codex.auth").status, "warn");
  assert.equal(findCheck(absentReport, "codex.auth").code, "codex_auth_absent");
  assert.equal(findCheck(absentReport, "antigravity.binary").status, "pass");
  assert.equal(findCheck(absentReport, "antigravity.auth").code, "antigravity_acp_initialized");
  assert.deepEqual(acp.requests().map(req => req.method), ["initialize"]);
  assert.equal(fs.existsSync(path.join(f.binDir, "fake-codex-state.json")), false, "online doctor must never spawn codex app-server");
  assert.deepEqual(snapshotTree(f.isolated), beforeIsolated);
  assert.deepEqual(snapshotTree(f.home), beforeHome);

  fs.writeFileSync(path.join(f.isolated, "auth.json"), JSON.stringify({ secret: "must-not-read-or-echo" }));
  const beforeWithAuth = snapshotTree(f.isolated);
  const presentReport = await runDoctor({ cwd: f.repo, offline: false, env: f.env });
  assert.equal(findCheck(presentReport, "codex.auth").status, "pass");
  assert.equal(findCheck(presentReport, "codex.auth").code, "codex_auth_present_unverified");
  assert.equal(JSON.stringify(presentReport).includes("must-not-read-or-echo"), false);
  assert.deepEqual(snapshotTree(f.isolated), beforeWithAuth);
});

test("doctor detects and gives actionable fixes for missing agy, native-unavailable, missing/broken fugato-live, dead admission locks, stale broker socket/lock, and orphaned approval artifacts", async () => {
  const f = createFixture({ withAgy: false, withLive: false });
  const duetDir = path.join(f.isolated, "duet");
  fs.mkdirSync(duetDir, { recursive: true });
  fs.writeFileSync(path.join(duetDir, "native-unavailable.json"), JSON.stringify({ at: new Date(Date.now() - 3600_000).toISOString(), reason: "missing_turn_start" }));

  const admissionLockDir = path.join(duetDir, "antigravity-session-admission", "sessionhash.lock");
  fs.mkdirSync(admissionLockDir, { recursive: true });
  fs.writeFileSync(path.join(admissionLockDir, `owner-${DEAD_PID}-deadbeef`), "");

  const stateDir = resolveStateDir(f.repo, f.env);
  fs.mkdirSync(stateDir, { recursive: true });
  const staleSockPath = path.join(f.root, "stale-broker.sock");
  fs.writeFileSync(staleSockPath, "");
  fs.writeFileSync(path.join(stateDir, "broker.json"), JSON.stringify({ pid: DEAD_PID, endpoint: `unix:${staleSockPath}` }));
  const brokerLockDir = path.join(duetDir, "broker-spawn", `${path.basename(stateDir)}.lock`);
  fs.mkdirSync(brokerLockDir, { recursive: true });
  fs.writeFileSync(path.join(brokerLockDir, `owner-${DEAD_PID}-deadcafe`), "");

  const orphanApprovalDir = path.join(stateDir, "approvals", "task-orphan-1");
  fs.mkdirSync(orphanApprovalDir, { recursive: true });
  fs.writeFileSync(path.join(orphanApprovalDir, `${"a".repeat(64)}.txt`), "staged approval payload");

  const beforeIsolated = snapshotTree(f.isolated);
  const report = await runDoctor({ cwd: f.repo, offline: true, env: f.env });
  assertValidSchema(report);
  assert.equal(report.ok, true);
  for (const [id, code] of [
    ["antigravity.binary", "antigravity_binary_missing"],
    ["dispatch.mode", "native_unavailable_active"],
    ["plugins.fugato_live", "fugato_live_missing"],
    ["state.admission_locks", "admission_locks_dead_owner"],
    ["runtime.broker", "broker_stale_socket_and_lock"],
    ["state.approval_artifacts", "approval_artifacts_orphaned"]
  ]) {
    const entry = findCheck(report, id);
    assert.equal(entry.status, "warn", id);
    assert.equal(entry.code, code, id);
    assert.ok(entry.fix, `${id} should include a fix`);
  }
  assert.deepEqual(snapshotTree(f.isolated), beforeIsolated);

  installFakeFugatoLive(f.claudeRoot, { invalidManifest: true });
  const brokenLive = findCheck(await runDoctor({ cwd: f.repo, offline: true, env: f.env }), "plugins.fugato_live");
  assert.equal(brokenLive.status, "warn");
  assert.equal(brokenLive.code, "fugato_live_manifest_invalid");
  assert.ok(brokenLive.fix);
});

test("doctor fails (exit 1) on missing Codex binary, symlinked isolated home, or permission_mapping=claude with Gemini roles", async () => {
  // 1. Missing Codex binary via CLI -> exit 1.
  const f1 = createFixture({ withCodex: false });
  const r1 = run(process.execPath, [cli, "doctor", "--offline", "--json"], { cwd: f1.repo, env: f1.env });
  assert.equal(r1.status, 1, r1.stderr + r1.stdout);
  const report1 = JSON.parse(r1.stdout);
  assertValidSchema(report1);
  assert.equal(report1.ok, false);
  assert.equal(findCheck(report1, "codex.binary").status, "fail");
  assert.ok(findCheck(report1, "codex.binary").fix);

  // 2. Symlinked isolated home -> fail.
  const f2 = createFixture({ withHome: false });
  const realTarget = path.join(f2.root, "real-target");
  fs.mkdirSync(realTarget, { recursive: true });
  fs.symlinkSync(realTarget, f2.isolated);
  const report2 = await runDoctor({ cwd: f2.repo, offline: true, env: f2.env });
  assert.equal(report2.ok, false);
  assert.equal(findCheck(report2, "codex.home").status, "fail");
  assert.equal(findCheck(report2, "codex.home").code, "codex_home_symlink");

  // 3. permission_mapping=claude with active Gemini roles and explicit Gemini roundtable seats.
  const f3 = createFixture();
  fs.mkdirSync(path.join(f3.isolated, "duet"), { recursive: true });
  fs.writeFileSync(path.join(f3.isolated, "duet", "config.toml"), 'permission_mapping = "claude"\ndefault_sandbox = "read-only"\n');
  const report3 = await runDoctor({ cwd: f3.repo, offline: true, env: f3.env });
  assert.equal(report3.ok, false);
  assert.equal(findCheck(report3, "config.permission_mapping").code, "permission_mapping_gemini_conflict");
  assert.equal(findCheck(report3, "config.default_sandbox").code, "default_sandbox_gemini_conflict");

  const f3b = createFixture({ withAgy: false });
  fs.mkdirSync(path.join(f3b.isolated, "duet"), { recursive: true });
  fs.writeFileSync(path.join(f3b.isolated, "duet", "config.toml"), 'permission_mapping = "claude"\n[roundtable.personas.critic]\nmodel = "gemini-4-neon"\n');
  const report3b = await runDoctor({ cwd: f3b.repo, offline: true, env: f3b.env });
  assert.equal(report3b.ok, false);
  assert.equal(findCheck(report3b, "config.permission_mapping").code, "permission_mapping_gemini_conflict");
  assert.match(findCheck(report3b, "config.permission_mapping").summary, /critic/);
});

test("doctor enforces per-probe timeout on hanging probes without stalling", async () => {
  const f = createFixture({ withAgy: false });
  const acp = installFakeAntigravity(path.join(f.root, "hang-acp"), { behavior: "initialize-hang" });
  f.env.FUGATO_ANTIGRAVITY_BIN = acp.binary;

  const report = await runDoctor({ cwd: f.repo, offline: false, env: f.env, probeTimeoutMs: 300 });
  assertValidSchema(report);
  const auth = findCheck(report, "antigravity.auth");
  assert.equal(auth.status, "warn");
  assert.equal(auth.code, "antigravity_acp_timeout");
  assert.ok(auth.fix);
});

test("doctor never leaks tokens, cookies or secrets from env, config, auth files or stderr", async () => {
  const f = createFixture({ withAgy: false });
  const secrets = [
    "sk-fake-env-secret-9876543210",
    "AIzaFakeGeminiSecret9876543210",
    "supersecretcookie9876543210",
    "eyJhbGciOiJIUzI1NiJ9.supersecretjwtpayload.sig9876543210",
    "sk-config-secret-9876543210",
    "sk-stderr-secret-9876543210"
  ];
  fs.writeFileSync(path.join(f.isolated, "auth.json"), JSON.stringify({ access_token: secrets[3], api_key: secrets[0] }));
  fs.writeFileSync(path.join(f.isolated, "config.toml"), `bearer_token = "${secrets[4]}"\n`);
  const noisyAgy = path.join(f.agyBinDir, "agy");
  writeExecutable(noisyAgy, `#!${process.execPath}
process.stderr.write("error: Authorization: Bearer ${secrets[5]} token=${secrets[0]} cookie=${secrets[2]}\\n");
process.exit(1);
`);
  const env = {
    ...f.env,
    FUGATO_ANTIGRAVITY_BIN: noisyAgy,
    OPENAI_API_KEY: secrets[0],
    GEMINI_API_KEY: secrets[1],
    FUGATO_TEST_COOKIE: `session=${secrets[2]}`
  };
  const report = await runDoctor({ cwd: f.repo, offline: false, env });
  const combined = `${JSON.stringify(report)}\n${renderDoctorReport(report)}`;
  for (const secret of secrets) assert.equal(combined.includes(secret), false, `Secret leaked: ${secret}`);
});

test("doctor CLI rejects invalid flags without mutating state and supports --args-stdin", () => {
  const f = createFixture();
  const before = snapshotTree(f.isolated);

  const viaStdin = run(process.execPath, [cli, "doctor", "--args-stdin"], { cwd: f.repo, env: f.env, input: "--offline --json\n" });
  assert.equal(viaStdin.status, 0, viaStdin.stderr);
  assertValidSchema(JSON.parse(viaStdin.stdout));

  const bad = run(process.execPath, [cli, "doctor", "--unknown"], { cwd: f.repo, env: f.env });
  assert.equal(bad.status, 1);
  assert.deepEqual(snapshotTree(f.isolated), before);

  const rendered = renderDoctorReport({
    ok: false,
    checks: [{ id: "codex.binary", status: "fail", code: "codex_binary_missing", summary: "missing", fix: "install codex" }]
  });
  assert.match(rendered, /ISSUES FOUND/);
  assert.match(rendered, /Fix: install codex/);
});
