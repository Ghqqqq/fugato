import { EventEmitter } from "node:events";
import fs from "node:fs";
import net from "node:net";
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

  // Stale broker spawn lock alone (without broker.json) and explicit missing FUGATO_ANTIGRAVITY_BIN.
  fs.rmSync(path.join(stateDir, "broker.json"));
  const lockAndBinReport = await runDoctor({ cwd: f.repo, offline: true, env: { ...f.env, FUGATO_ANTIGRAVITY_BIN: path.join(f.root, "missing-agy") } });
  const lockOnly = findCheck(lockAndBinReport, "runtime.broker");
  assert.equal(lockOnly.status, "warn");
  assert.equal(lockOnly.code, "broker_stale_lock");
  assert.match(lockOnly.fix, /broker-spawn|grace/i);
  const missingConfiguredAgy = findCheck(lockAndBinReport, "antigravity.binary");
  assert.equal(missingConfiguredAgy.code, "antigravity_binary_missing");
  assert.match(missingConfiguredAgy.summary, /Configured FUGATO_ANTIGRAVITY_BIN/);

  installFakeFugatoLive(f.claudeRoot, { invalidManifest: true });
  const brokenLive = findCheck(await runDoctor({ cwd: f.repo, offline: true, env: f.env }), "plugins.fugato_live");
  assert.equal(brokenLive.status, "warn");
  assert.equal(brokenLive.code, "fugato_live_manifest_invalid");
  assert.ok(brokenLive.fix);

  // Obstructed .state-lock regular file warns on state.workspace without modifying or removing it.
  const lockFile = path.join(stateDir, ".state-lock");
  fs.writeFileSync(lockFile, "keep");
  const workspace = findCheck(await runDoctor({ cwd: f.repo, offline: true, env: f.env }), "state.workspace");
  assert.equal(workspace.status, "warn");
  assert.match(workspace.summary, /\.state-lock/);
  assert.equal(fs.readFileSync(lockFile, "utf8"), "keep");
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
  const pref3b = path.join(f3b.isolated, "duet", "config.toml");
  fs.mkdirSync(path.dirname(pref3b), { recursive: true });
  fs.writeFileSync(pref3b, 'permission_mapping = "claude"\ndefault_sandbox = "read-only"\n[roles.implement]\nmodel = "gemini-4-neon"\n');
  const beforeSeat = await runDoctor({ cwd: f3b.repo, offline: true, env: f3b.env });
  assert.equal(findCheck(beforeSeat, "config.permission_mapping").code, "permission_mapping_ok");
  assert.equal(findCheck(beforeSeat, "config.default_sandbox").code, "default_sandbox_ok");
  fs.appendFileSync(pref3b, '[roundtable.personas.critic]\nmodel = "gemini-4-neon"\n');
  const report3b = await runDoctor({ cwd: f3b.repo, offline: true, env: f3b.env });
  assert.equal(report3b.ok, false);
  assert.equal(findCheck(report3b, "config.permission_mapping").code, "permission_mapping_gemini_conflict");
  assert.match(findCheck(report3b, "config.permission_mapping").summary, /critic/);
  assert.match(findCheck(report3b, "config.default_sandbox").summary, /critic/);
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

  // FUGATO_LIVE_PLUGIN_ROOT override and display sanitizer redaction + 32-char truncation.
  const liveRoot = path.join(f.root, "live-root");
  const manifest = path.join(liveRoot, ".claude-plugin", "plugin.json");
  fs.mkdirSync(path.dirname(manifest), { recursive: true });
  for (const [version, marker, truncated] of [
    ["https://user:URL_SECRET_315@example.com", "URL_SECRET_315", true],
    ['{"access_token":"DUMMY_315"}', "DUMMY_315", false],
    ["Authorization: Basic RFVNTVk6MzE1", "RFVNTVk6MzE1", false]
  ]) {
    fs.writeFileSync(manifest, JSON.stringify({ name: "fugato-live", version }));
    const live = findCheck(await runDoctor({ cwd: f.repo, offline: true, env: { ...f.env, FUGATO_LIVE_PLUGIN_ROOT: liveRoot } }), "plugins.fugato_live");
    assert.equal(live.code, "fugato_live_ok");
    assert.equal(live.summary.includes(marker), false, `Secret leaked: ${marker}`);
    assert.match(live.summary, /\[REDACTED\]/);
    if (truncated) assert.match(live.summary, /…/);
  }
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

function installCustomAgy(f) {
  f.env.FUGATO_ANTIGRAVITY_BIN = path.join(f.root, "custom-agy");
  writeExecutable(f.env.FUGATO_ANTIGRAVITY_BIN, `#!${process.execPath}
if (process.argv.includes("--version")) {
  console.log(process.env.DOCTOR_BANNER || "agy 1.5.16");
  process.exit(Number(process.env.DOCTOR_EXIT || 0));
}
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id } = JSON.parse(line);
  console.log(JSON.stringify({ id, jsonrpc: "2.0", ...JSON.parse(process.env.DOCTOR_RESPONSE) }));
});
`);
}

function mockBrokerFixture(t) {
  const f = createFixture({ withAgy: false }), targets = [], requests = [];
  f.env.CODEX_COMPANION_BIN = path.join(f.root, "version-codex");
  writeExecutable(f.env.CODEX_COMPANION_BIN, `#!${process.execPath}\nconsole.log("codex-cli 0.1.0");\n`);
  f.env.CODEX_COMPANION_APP_SERVER_ENDPOINT = `unix:${path.join(f.root, "selected")}`;
  const reply = { mode: "matching" };
  t.mock.method(net, "createConnection", options => {
    targets.push(options.path);
    const socket = new EventEmitter();
    socket.destroy = () => { socket.destroyed = true; };
    socket.setEncoding = () => {};
    socket.writable = true;
    socket.write = line => {
      const request = JSON.parse(line);
      requests.push(request.method);
      if (request.method === "initialize" && reply.mode === "close") {
        queueMicrotask(() => socket.emit("close"));
      } else if (request.id) {
        const result = request.method === "initialize"
          ? { codexCompanionHome: fs.realpathSync(f.isolated), codexCompanionRuntime: reply.mode === "stale" ? "obsolete" : request.params.codexCompanionRuntime }
          : { account: { type: "chatgpt" }, requiresOpenaiAuth: true };
        queueMicrotask(() => socket.emit("data", JSON.stringify({ id: request.id, result }) + "\n"));
      }
    };
    queueMicrotask(() => socket.emit("connect"));
    return socket;
  });
  return { ...f, reply, targets, requests };
}

test("doctor classifies provider and CLI failures without copying credentials into JSON or text", async () => {
  const f = createFixture({ withAgy: false });
  const markers = ["DUMMY_OAUTH_912", "RFVNTVk6MTI=", "URL_SECRET_912"];
  const detail = `{"access_token":"${markers[0]}"} Authorization: Basic ${markers[1]} https://user:${markers[2]}@example.com`;
  installCustomAgy(f);
  const codex = path.join(f.root, "noisy-codex");
  f.env.CODEX_COMPANION_BIN = codex;
  f.env.DOCTOR_RESPONSE = JSON.stringify({ error: { code: -32110, message: detail } });
  writeExecutable(codex, `#!${process.execPath}
console.log(${JSON.stringify(detail)});
process.exit(process.argv.includes("--version") ? Number(process.env.DOCTOR_EXIT || 0) : 1);
`);
  for (const exit of [0, 1]) {
    f.env.DOCTOR_EXIT = String(exit);
    f.env.DOCTOR_BANNER = exit ? detail : "agy 1.5.16";
    const report = await runDoctor({ cwd: f.repo, env: f.env, offline: false });
    assert.equal(findCheck(report, "codex.binary").code, exit ? "codex_binary_missing" : "codex_app_server_unavailable");
    assert.equal(findCheck(report, exit ? "antigravity.binary" : "antigravity.auth").code,
      exit ? "antigravity_binary_unusable" : "antigravity_acp_error");
    for (const output of [JSON.stringify(report), renderDoctorReport(report)]) {
      assert.ok(markers.every(marker => !output.includes(marker)), "raw provider or CLI error in doctor output");
    }
  }
});

test("doctor broker and account probes require matching initialize results and honor explicit endpoint overrides", async t => {
  const f = mockBrokerFixture(t);
  for (const mode of ["close", "stale", "matching"]) {
    f.requests.length = 0;
    f.reply.mode = mode;
    const report = await runDoctor({ cwd: f.repo, env: f.env, offline: false });
    const broker = findCheck(report, "runtime.broker");
    if (mode === "matching") {
      assert.equal(broker.code, "broker_ok");
      assert.ok(f.requests.includes("account/read"));
      assert.equal(findCheck(report, "codex.auth").code, "codex_auth_ok");
    } else {
      assert.equal(broker.status, "warn");
      if (mode === "stale") assert.equal(broker.code, "broker_runtime_stale");
      assert.deepEqual(f.requests, ["initialize"]);
      assert.equal(findCheck(report, "codex.auth").code, "codex_auth_absent");
    }
  }

  const state = resolveStateDir(f.repo, f.env);
  fs.mkdirSync(state, { recursive: true });
  const record = path.join(state, "broker.json"), recorded = path.join(f.root, "recorded");
  for (const contents of [JSON.stringify({ endpoint: `unix:${recorded}`, pid: 71239 }), "{"]) {
    fs.writeFileSync(record, contents);
    const broker = findCheck(await runDoctor({ cwd: f.repo, env: f.env, offline: true }), "runtime.broker");
    assert.equal(f.targets.at(-1), path.join(f.root, "selected"));
    assert.equal(broker.code, "broker_ok");
    assert.match(broker.summary, /CODEX_COMPANION_APP_SERVER_ENDPOINT/);
    assert.doesNotMatch(broker.summary, /71239/);
  }
});

test("unreadable admission state and a concurrently removed approvals directory remain local checks", async t => {
  const f = createFixture({ withAgy: false });
  const admission = path.join(f.isolated, "duet/antigravity-session-admission");
  const approvals = path.join(resolveStateDir(f.repo, f.env), "approvals");
  for (const dir of [admission, approvals]) fs.mkdirSync(dir, { recursive: true });
  const original = fs.readdirSync;
  let approvalError = "ENOENT";
  t.mock.method(fs, "readdirSync", function (dir, ...args) {
    const code = dir === admission ? "EACCES" : dir === approvals ? approvalError : null;
    if (code) throw Object.assign(new Error("fixture directory error"), { code });
    return original.call(this, dir, ...args);
  });
  for (const code of ["ENOENT", "EACCES"]) {
    approvalError = code;
    const report = await runDoctor({ cwd: f.repo, env: f.env, offline: true });
    assert.equal(findCheck(report, "state.admission_locks").code, "admission_locks_unreadable");
    assert.equal(findCheck(report, "state.approval_artifacts").code, code === "ENOENT" ? "approval_artifacts_ok" : "approval_artifacts_unreadable");
    assert.equal(findCheck(report, "state.workspace").code, "state_workspace_ok");
  }
});

test("online continuation requires ACP version and loadSession while offline reports the CLI banner", async () => {
  const f = createFixture({ withAgy: false });
  installCustomAgy(f);
  f.env.DOCTOR_BANNER = "agy 1.5.16";
  for (const [version, loadSession, supported, code] of [
    ["1.5.14", false, false, "antigravity_version_too_old"],
    ["1.5.16", false, false, "antigravity_load_session_unavailable"],
    ["1.5.15", true, true, "antigravity_binary_ok"]
  ]) {
    f.env.DOCTOR_RESPONSE = JSON.stringify({ result: { protocolVersion: 1, agentInfo: { version }, agentCapabilities: { loadSession } } });
    const binary = findCheck(await runDoctor({ cwd: f.repo, env: f.env, offline: false }), "antigravity.binary");
    assert.equal(binary.status, supported ? "pass" : "warn");
    assert.equal(binary.code, code);
    assert.equal(binary.summary.includes("continuation supported"), supported);
  }
  const offline = findCheck(await runDoctor({ cwd: f.repo, env: f.env, offline: true }), "antigravity.binary");
  assert.match(offline.summary, /1\.5\.16/);
  assert.doesNotMatch(offline.summary, /continuation supported/);
});

test("doctor never reads a rejected home's runtime pin or launches its executable", async t => {
  const f = createFixture({ withHome: false, withAgy: false });
  const target = path.join(f.root, "rejected");
  fs.mkdirSync(target);
  fs.symlinkSync(target, f.isolated);
  const pin = path.join(target, "runtime.json"), binary = path.join(target, "codex"), probes = path.join(f.root, "probes");
  writeExecutable(binary, `#!/bin/sh\necho "$*" >> "${probes}"\necho codex-cli 0.162.0\n`);
  fs.writeFileSync(pin, JSON.stringify({ codexBinary: binary }));
  const reads = [], read = fs.readFileSync;
  t.mock.method(fs, "readFileSync", (file, ...args) => {
    if (typeof file === "string" && [target, f.isolated].some(dir => file.startsWith(dir + path.sep))) reads.push(file);
    return read(file, ...args);
  });
  for (const offline of [true, false]) {
    const report = await runDoctor({ cwd: f.repo, offline, env: f.env });
    assert.equal(findCheck(report, "codex.home").code, "codex_home_symlink");
    assert.deepEqual(reads, []);
    assert.equal(fs.existsSync(probes), false);
    assert.equal(findCheck(report, "codex.binary").code, "codex_selection_unavailable");
  }
});

test("doctor reports each damaged safety preference by file and key without exposing values", async () => {
  const f = createFixture({ withAgy: false }), pref = path.join(f.isolated, "duet", "config.toml");
  fs.mkdirSync(path.dirname(pref));
  const text = 'permission_mapping.mode = "claude"\nbrowser_approval : "ask"\ncomputer_use_approval = "private-value"\n' +
    'computer_use_revoked_apps = ["bad value"]\nmax_concurrent.limit = 1\ndefault_max_tokens = [123]\n[default_sandbox]\nmode = "read-only"\n';
  fs.writeFileSync(pref, text);
  const report = await runDoctor({ cwd: f.repo, offline: true, env: f.env });
  for (const key of ["default_sandbox", "permission_mapping", "browser_approval", "computer_use_approval",
    "computer_use_revoked_apps", "max_concurrent", "default_max_tokens"]) {
    const entry = findCheck(report, "config." + key);
    assert.equal(entry.status, "fail", key);
    assert.ok(entry.summary.includes("duet/config.toml") && entry.summary.includes(key), entry.summary);
  }
  assert.doesNotMatch(JSON.stringify(report), /private-value|bad value/);
  assert.equal(fs.readFileSync(pref, "utf8"), text);
});
