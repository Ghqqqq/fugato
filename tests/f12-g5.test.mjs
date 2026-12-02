import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import test from "node:test";
import { buildEnv } from "./fake-codex-fixture.mjs";
import { makeTempDir, writeExecutable } from "./helpers.mjs";
import { installCuaFixture } from "./cua-config-fixture.mjs";
import { resolveIsolatedCodexHome } from "../plugins/codex/scripts/lib/codex-home.mjs";
import { runDoctor, renderDoctorReport } from "../plugins/codex/scripts/lib/doctor.mjs";
import { permissionWorktree, mapPermissionPolicy } from "../plugins/codex/scripts/lib/permission-policy.mjs";
import { resolveStateDir } from "../plugins/codex/scripts/lib/state.mjs";
import {
  browserOriginSetup, ensureBrowserApproval, budgetDefaultsSetup, defaultSandboxSetup,
  personaModelsSetup, readWorkerDefaults, roleModelsSetup, workerDefaultsSetup
} from "../plugins/codex/scripts/lib/setup-config.mjs";
import { syncToolConfig } from "../plugins/codex/scripts/lib/tool-config.mjs";

function fixture(t) {
  const dir = fs.realpathSync(makeTempDir("g5-")), home = path.join(dir, "isolated");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { ...buildEnv(dir), CODEX_COMPANION_HOME: home, CLAUDE_CONFIG_DIR: path.join(dir, "claude"),
    CLAUDE_PLUGIN_DATA: path.join(dir, "data"), FUGATO_ANTIGRAVITY_BIN: path.join(dir, "missing-agy"),
    CODEX_COMPANION_BIN: path.join(dir, "missing-codex"), PATH: dir };
  const pref = path.join(home, "duet", "config.toml");
  fs.mkdirSync(path.dirname(pref), { recursive: true });
  const doctor = (offline = true) => runDoctor({ env, cwd: dir, offline });
  return { dir, home, env, pref, doctor };
}
const check = (report, id) => report.checks.find(row => row.id === id);
function catalog(f, entries, ageHours = 0) {
  fs.writeFileSync(path.join(f.home, "models_cache.json"), JSON.stringify({
    fetched_at: new Date(Date.now() - ageHours * 3600000).toISOString(),
    models: entries.map(([slug, efforts = []]) => ({ slug, supported_reasoning_levels: efforts.map(effort => ({ effort })) }))
  }));
}

test("SETUP-1 startup and explicit approval read the preference under both writers' locks", t => {
  const f = fixture(t), runtime = path.join(f.home, "browser/config.toml");
  fs.mkdirSync(path.dirname(runtime), { recursive: true });
  const original = fs.readFileSync, reads = [];
  t.mock.method(fs, "readFileSync", function(file, ...args) {
    if (file === f.pref) reads.push([f.pref, runtime].every(target => fs.existsSync(`${target}.duet-lock`)));
    return original.call(this, file, ...args);
  });
  for (const edit of [
    () => browserOriginSetup({ env: f.env, approval: "never-ask" }),
    () => ensureBrowserApproval({ env: f.env }),
    () => browserOriginSetup({ env: f.env, approval: "ask" })
  ]) {
    reads.length = 0;
    edit();
    assert.ok(reads.length && reads.every(Boolean), "preference snapshot must remain locked through reconciliation");
  }
});

test("SETUP-1 saved ask repairs stale never_ask, backs it up and preserves custom settings", t => {
  const f = fixture(t), file = path.join(f.home, "browser/config.toml");
  browserOriginSetup({ env: f.env, approval: "ask" });
  const other = '[origins]\nallowed = ["https://example.com"]\n';
  const stale = 'approval_mode = "never_ask"\n' + other;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, stale);
  const repaired = ensureBrowserApproval({ env: f.env });
  assert.equal(repaired.approval, "ask");
  assert.deepEqual(repaired.changedFiles, [file]);
  assert.equal(fs.readFileSync(repaired.backups[0], "utf8"), stale);
  assert.equal(fs.readFileSync(file, "utf8"), other);
  fs.writeFileSync(file, 'approval_mode = "manual"\n' + other);
  assert.deepEqual(ensureBrowserApproval({ env: f.env }).changedFiles, []);
});

test("SETUP-2 / SEC-14 first-use homes reject nested case and normalization aliases before setup writes", t => {
  const f = fixture(t), normal = path.join(f.env.HOME, "Caf\u00e9");
  for (const [isolated, override] of [
    [path.join(f.env.HOME, ".CoDeX", "nested"), {}],
    [path.join(f.env.HOME, "CaFe\u0301"), { CODEX_COMPANION_NORMAL_SQLITE_HOME: path.join(normal, "sqlite") }]
  ]) {
    const env = { ...f.env, ...override, CODEX_COMPANION_HOME: isolated };
    assert.throws(() => defaultSandboxSetup({ env, mode: "read-only" }), /overlap/);
    assert.equal(fs.existsSync(isolated), false);
  }
  assert.equal(resolveIsolatedCodexHome(f.env), f.home);
});

function installAgy(f) {
  f.env.FUGATO_ANTIGRAVITY_BIN = path.join(f.dir, "agy");
  writeExecutable(f.env.FUGATO_ANTIGRAVITY_BIN, `#!${process.execPath}
if (process.argv.includes("--version")) {
  console.log(process.env.G5_BANNER || "agy 1.5.16");
  process.exit(Number(process.env.G5_EXIT || 0));
}
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id } = JSON.parse(line);
  console.log(JSON.stringify({ id, jsonrpc: "2.0", ...JSON.parse(process.env.G5_RESPONSE) }));
});
`);
}

test("SETUP-3 doctor classifies provider and CLI failures without copying credentials into JSON or text", async t => {
  const f = fixture(t);
  const markers = [
    "DUMMY_OAUTH_912", "RFVNTVk6MTI=", "DUMMY_UNLABELLED_764", "URL_SECRET_912",
    "OAUTH_TOKEN_912", "CLIENT_SECRET_912", "CREDENTIAL_912", "SESSION_ID_912",
    "PRIVATE_KEY_912", "LONG_BASE64_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789",
    "LONG_HEX_0123456789abcdef0123456789abcdef"
  ];
  const detail = [
    `{"access_token":"${markers[0]}","oauth_token":"${markers[4]}","client_secret":"${markers[5]}"}`,
    `{"credential":"${markers[6]}","session_id":"${markers[7]}","private_key":"${markers[8]}"}`,
    `{\\"oauth_token\\":\\"${markers[4]}\\",\\"client_secret\\":\\"${markers[5]}\\"}`,
    `Authorization: Basic ${markers[1]} Bearer ${markers[2]} Token ${markers[3]}`,
    `https://user:${markers[3]}@example.com`,
    `oauth_token=${markers[4]} client_secret: ${markers[5]} credential = ${markers[6]}`,
    `session_id=${markers[7]} private_key=${markers[8]} encoded=${markers[9]} hex=${markers[10]}`
  ].join(" ");
  installAgy(f);
  const codex = path.join(f.dir, "codex");
  f.env.CODEX_COMPANION_BIN = codex;
  f.env.G5_RESPONSE = JSON.stringify({ error: { code: -32110, message: detail } });
  writeExecutable(codex, `#!${process.execPath}
console.log(${JSON.stringify(detail)});
process.exit(process.argv.includes("--version") ? Number(process.env.G5_EXIT || 0) : 1);
`);
  for (const exit of [0, 1]) {
    f.env.G5_EXIT = String(exit);
    f.env.G5_BANNER = exit ? detail : "agy 1.5.16";
    const report = await f.doctor(false);
    assert.equal(check(report, "codex.binary").code, exit ? "codex_binary_missing" : "codex_app_server_unavailable");
    assert.equal(check(report, exit ? "antigravity.binary" : "antigravity.auth").code,
      exit ? "antigravity_binary_unusable" : "antigravity_acp_error");
    for (const output of [JSON.stringify(report), renderDoctorReport(report)]) {
      assert.ok(markers.every(marker => !output.includes(marker)), "raw provider or CLI error in doctor output");
    }
  }
});

test("SETUP-3 the doctor display sanitizer covers quoted credential fields and Basic headers", async t => {
  const f = fixture(t);
  f.env.FUGATO_LIVE_PLUGIN_ROOT = path.join(f.dir, "live");
  const manifest = path.join(f.env.FUGATO_LIVE_PLUGIN_ROOT, ".claude-plugin", "plugin.json");
  fs.mkdirSync(path.dirname(manifest), { recursive: true });
  const values = [
    ['{"access_token":"DUMMY_315"}', "DUMMY_315"],
    ["Authorization: Basic RFVNTVk6MzE1", "RFVNTVk6MzE1"],
    ["https://user:URL_SECRET_315@example.com", "URL_SECRET_315"],
    ['{"oauth_token":"OAUTH_TOKEN_315"}', "OAUTH_TOKEN_315"],
    ['{"client_secret":"CLIENT_SECRET_315"}', "CLIENT_SECRET_315"],
    ['{"credential":"CREDENTIAL_315"}', "CREDENTIAL_315"],
    ['{"session_id":"SESSION_ID_315"}', "SESSION_ID_315"],
    ['{"private_key":"PRIVATE_KEY_315"}', "PRIVATE_KEY_315"],
    ['{\\"oauth_token\\":\\"ESCAPED_TOKEN_315\\"}', "ESCAPED_TOKEN_315"],
    ["Token LONG_BASE64_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789", "LONG_BASE64_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"],
    ["oauth_token=LONG_BASE64_KEY_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789", "LONG_BASE64_KEY_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"],
    ["private_key=0123456789abcdef0123456789abcdef0123456789abcdef", "0123456789abcdef0123456789abcdef0123456789abcdef"]
  ];
  for (const [version, marker] of values) {
    fs.writeFileSync(manifest, JSON.stringify({ name: "fugato-live", version }));
    const result = check(await f.doctor(), "plugins.fugato_live");
    assert.equal(result.code, "fugato_live_ok");
    for (const output of [JSON.stringify(result), renderDoctorReport({ ok: true, checks: [result] })]) {
      assert.doesNotMatch(output, new RegExp(marker.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    }
  }
});

function syncFixture(f) {
  const { resources, template } = installCuaFixture(f.dir);
  return () => syncToolConfig({ env: f.env, chatgptResources: resources, cuaTemplate: template });
}
test("SETUP-4 tool sync preserves a dangling destination link", t => {
  const f = fixture(t), destination = path.join(f.home, "config.toml"), sync = syncFixture(f);
  fs.symlinkSync("missing-dotfiles", destination);
  assert.throws(sync, /symlink/);
  assert.equal(fs.readlinkSync(destination), "missing-dotfiles");
});
test("SETUP-4 tool sync rechecks a replaced directory entry before publishing", t => {
  const f = fixture(t), destination = path.join(f.home, "config.toml"), sync = syncFixture(f);
  const original = fs.writeFileSync;
  t.mock.method(fs, "writeFileSync", function(file, ...args) {
    const result = original.call(this, file, ...args);
    if (typeof file === "string" && file.startsWith(destination + ".") && file.endsWith(".tmp")) {
      fs.symlinkSync("missing-dotfiles", destination);
    }
    return result;
  });
  assert.throws(sync, /symlink/);
  assert.equal(fs.readlinkSync(destination), "missing-dotfiles");
});

test("SETUP-5 persona setup extends the deepest table in a mixed dotted-key document", t => {
  const f = fixture(t), header = "[roundtable.personas]";
  const before = 'roundtable.title = "weekly"\n' + header + '\nconjecturer.model = "one"\n[notes]\ntitle = "preserve"\n';
  fs.writeFileSync(f.pref, before);
  const result = personaModelsSetup({ env: f.env, models: ["critic=two"] });
  assert.equal(fs.readFileSync(result.backups[0], "utf8"), before);
  const after = fs.readFileSync(f.pref, "utf8");
  assert.equal(after, before.replace(header, header + '\n"critic"."model" = "two"'));
  for (const conflict of ['[roundtable.personas.critic.model]\nlabel = "keep"\n', '[[roundtable.personas.critic]]\nlabel = "keep"\n']) {
    fs.writeFileSync(f.pref, conflict);
    assert.throws(() => personaModelsSetup({ env: f.env, models: ["critic=two"] }), /conflicts/);
    assert.equal(fs.readFileSync(f.pref, "utf8"), conflict);
  }
});

test("SETUP-6 budget setup reads TOML integer separators and can reset them to off", t => {
  const f = fixture(t), other = '# preserve\n[notes]\ntitle = "weekly"\n';
  for (const [literal, expected] of [["100_000", 100000], ["+1_234", 1234], ["0x1_FF", 511], ["0o7_7", 63], ["0b1_0", 2]]) {
    const before = `default_max_tokens = ${literal}\n${other}`;
    fs.writeFileSync(f.pref, before);
    assert.equal(budgetDefaultsSetup({ env: f.env }).defaultMaxTokens, expected);
    const reset = budgetDefaultsSetup({ env: f.env, maxTokens: "off" });
    assert.equal(reset.defaultMaxTokens, "off");
    assert.equal(fs.readFileSync(reset.backups[0], "utf8"), before);
    assert.ok(fs.readFileSync(f.pref, "utf8").endsWith(other));
  }
  for (const invalid of ["1__0", "1_", "_1", "0_1", "-1", "9_007_199_254_740_993"]) {
    fs.writeFileSync(f.pref, `default_max_tokens = ${invalid}\n`);
    assert.throws(() => budgetDefaultsSetup({ env: f.env }));
  }
  // An oversized but syntactically valid integer can still be repaired.
  assert.equal(budgetDefaultsSetup({ env: f.env, maxTokens: "off" }).defaultMaxTokens, "off");
});

test("SETUP-7 Codex roleless defaults reject Gemini and safely ignore an incompatible saved model", t => {
  const f = fixture(t), builtin = readWorkerDefaults(f.env).model;
  assert.throws(() => workerDefaultsSetup({ env: f.env, defaultModel: "gemini-4-neon" }), /Codex/);
  assert.equal(fs.existsSync(f.pref), false);
  const before = 'defaultModel = "gemini-4-neon"\ndefaultEffort = "low"\n';
  fs.writeFileSync(f.pref, before);
  assert.equal(readWorkerDefaults(f.env).model, builtin);
  assert.equal(readWorkerDefaults(f.env).effort, "low");
  assert.equal(fs.readFileSync(f.pref, "utf8"), before);
  assert.doesNotThrow(() => roleModelsSetup({ env: f.env, models: ["implement=gemini-4-neon"], dryRun: true }));
});

test("SETUP-8 role and persona setup use efforts advertised for the selected fresh model", t => {
  const f = fixture(t), entries = [["small", ["low"]], ["large", ["ultra"]], ["unspecified"]];
  catalog(f, entries);
  for (const [setup, id] of [[roleModelsSetup, "implement"], [personaModelsSetup, "critic"]]) {
    const choose = pair => setup({ env: f.env, models: [`${id}=${pair}`], dryRun: true });
    assert.throws(() => choose("small:ultra"), /effort.*small.*low/);
    assert.doesNotThrow(() => choose("small:low"));
    assert.doesNotThrow(() => choose("unspecified:ultra"));
  }
  catalog(f, entries, 48);
  assert.doesNotThrow(() => roleModelsSetup({ env: f.env, models: ["implement=small:ultra"], dryRun: true }));
});

function brokerFixture(t) {
  const f = fixture(t), targets = [], requests = [];
  f.env.CODEX_COMPANION_BIN = path.join(f.dir, "codex");
  writeExecutable(f.env.CODEX_COMPANION_BIN, `#!${process.execPath}\nconsole.log("codex-cli 0.1.0");\n`);
  f.env.CODEX_COMPANION_APP_SERVER_ENDPOINT = "unix:" + path.join(f.dir, "selected");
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
          ? { codexCompanionHome: f.home, codexCompanionRuntime: reply.mode === "stale" ? "obsolete" : request.params.codexCompanionRuntime }
          : { account: { type: "chatgpt" } };
        queueMicrotask(() => socket.emit("data", JSON.stringify({ id: request.id, result }) + "\n"));
      }
    };
    queueMicrotask(() => socket.emit("connect"));
    return socket;
  });
  return { ...f, reply, targets, requests };
}
test("SETUP-9 broker health and account probes require matching initialize results", async t => {
  const f = brokerFixture(t);
  for (const mode of ["close", "stale", "matching"]) {
    f.requests.length = 0;
    f.reply.mode = mode;
    const report = await f.doctor(false);
    const broker = check(report, "runtime.broker");
    if (mode === "matching") {
      assert.equal(broker.code, "broker_ok");
      assert.ok(f.requests.includes("account/read"));
      assert.equal(check(report, "codex.auth").code, "codex_auth_ok");
    } else {
      assert.equal(broker.status, "warn");
      if (mode === "stale") assert.equal(broker.code, "broker_runtime_stale");
      assert.deepEqual(f.requests, ["initialize"]);
      assert.equal(check(report, "codex.auth").code, "codex_auth_absent");
    }
  }
});

test("SETUP-10 doctor selects the explicit broker endpoint and attributes only its PID", async t => {
  const f = brokerFixture(t), state = resolveStateDir(f.dir, f.env);
  fs.mkdirSync(state, { recursive: true });
  const record = path.join(state, "broker.json"), recorded = path.join(f.dir, "recorded");
  for (const contents of [JSON.stringify({ endpoint: "unix:" + recorded, pid: 71239 }), "{"]) {
    fs.writeFileSync(record, contents);
    const broker = check(await f.doctor(), "runtime.broker");
    assert.equal(f.targets.at(-1), path.join(f.dir, "selected"));
    assert.equal(broker.code, "broker_ok");
    assert.match(broker.summary, /CODEX_COMPANION_APP_SERVER_ENDPOINT/);
    assert.doesNotMatch(broker.summary, /71239/);
  }
});

test("SETUP-11 unreadable admission state and a concurrently removed approvals directory remain local checks", async t => {
  const f = fixture(t), admission = path.join(f.home, "duet/antigravity-session-admission");
  const approvals = path.join(resolveStateDir(f.dir, f.env), "approvals");
  for (const dir of [admission, approvals]) fs.mkdirSync(dir, { recursive: true });
  const original = fs.readdirSync;
  let approvalError = "ENOENT";
  t.mock.method(fs, "readdirSync", function(dir, ...args) {
    const code = dir === admission ? "EACCES" : dir === approvals ? approvalError : null;
    if (code) throw Object.assign(new Error("fixture directory error"), { code });
    return original.call(this, dir, ...args);
  });
  for (const code of ["ENOENT", "EACCES"]) {
    approvalError = code;
    const report = await f.doctor();
    assert.equal(check(report, "state.admission_locks").code, "admission_locks_unreadable");
    assert.equal(check(report, "state.approval_artifacts").code, code === "ENOENT" ? "approval_artifacts_ok" : "approval_artifacts_unreadable");
    assert.equal(check(report, "state.workspace").code, "state_workspace_ok");
  }
});

test("SETUP-12 config conflicts follow effective Gemini roles and explicit seats", async t => {
  const f = fixture(t);
  fs.writeFileSync(f.pref, 'permission_mapping = "claude"\ndefault_sandbox = "read-only"\n[roles.implement]\nmodel = "gemini-4-neon"\n');
  let report = await f.doctor();
  assert.equal(check(report, "config.permission_mapping").code, "permission_mapping_ok");
  assert.equal(check(report, "config.default_sandbox").code, "default_sandbox_ok");
  fs.appendFileSync(f.pref, '[roundtable.personas.critic]\nmodel = "gemini-4-neon"\n');
  report = await f.doctor();
  assert.equal(check(report, "config.permission_mapping").code, "permission_mapping_gemini_conflict");
  assert.match(check(report, "config.default_sandbox").summary, /critic/);
});

test("SETUP-13 fresh-cache miss explains which catalog offline setup uses", t => {
  const f = fixture(t);
  catalog(f, [["cached"]]);
  assert.throws(() => workerDefaultsSetup({ env: f.env, defaultModel: "absent" }), error => {
    assert.match(error.message, /fugato models --all/);
    assert.match(error.message, /setup uses the isolated cache/i);
    assert.doesNotMatch(error.message, /models to refresh/);
    return true;
  });
});

test("SETUP-14 workspace health identifies an obstructed state lock", async t => {
  const f = fixture(t), state = resolveStateDir(f.dir, f.env);
  fs.mkdirSync(state, { recursive: true });
  fs.writeFileSync(path.join(state, ".state-lock"), "keep");
  const workspace = check(await f.doctor(), "state.workspace");
  assert.equal(workspace.status, "warn");
  assert.match(workspace.summary, /\.state-lock/);
  assert.equal(fs.readFileSync(path.join(state, ".state-lock"), "utf8"), "keep");
});

test("SETUP-15 online continuation requires ACP version and loadSession, offline reports the CLI banner", async t => {
  const f = fixture(t);
  installAgy(f);
  f.env.G5_BANNER = "agy 1.5.16";
  for (const [version, loadSession, supported] of [
    ["1.5.14", false, false], ["1.5.14", true, false], ["1.5.16", false, false],
    ["prefix 1.5.16", true, false], ["1.5.15", true, true]
  ]) {
    f.env.G5_RESPONSE = JSON.stringify({ result: { protocolVersion: 1, agentInfo: { version }, agentCapabilities: { loadSession } } });
    const binary = check(await f.doctor(false), "antigravity.binary");
    assert.equal(binary.status, supported ? "pass" : "warn");
    assert.equal(binary.summary.includes("continuation supported"), supported);
  }
  const offline = check(await f.doctor(), "antigravity.binary");
  assert.match(offline.summary, /1\.5\.16/);
  assert.doesNotMatch(offline.summary, /continuation supported/);
});

test("SEC-15 implicit worktree confinement recognizes alternate spelling by directory identity", t => {
  const f = fixture(t), mixed = path.join(f.dir, ".Claude", "Worktrees"), worktree = path.join(mixed, "seat");
  fs.mkdirSync(worktree, { recursive: true });
  // On a case-sensitive filesystem, supply the same directory identities the
  // standard spellings already have on a case-insensitive volume.
  const lower = path.join(f.dir, ".claude"), marker = path.join(lower, "worktrees");
  if (!fs.existsSync(lower)) fs.symlinkSync(path.dirname(mixed), lower, "dir");
  if (!fs.existsSync(marker)) fs.symlinkSync(mixed, marker, "dir");
  assert.throws(() => permissionWorktree(f.dir, { hostCwd: worktree }), /inside the isolation worktree/);
  const result = permissionWorktree(worktree);
  assert.equal(result.worktree, fs.realpathSync(worktree));
  assert.equal(mapPermissionPolicy({ mode: "bypassPermissions", configuredSandbox: "danger-full-access",
    isolated: Boolean(result.worktree) }).sandbox, "workspace-write");
});
