import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDir, initGitRepo, run, writeExecutable } from "./helpers.mjs";
import { buildEnv } from "./fake-codex-fixture.mjs";
import { clearMode, effectiveMaxWorkers, isModeCommandPrompt, MODE_NAMES, pruneModes, readMode, reminderText, setMode, modeFile, PROTOCOL_DIR, PROTOCOL_PARTS, protocolFile, protocolHeader, protocolParts, protocolVersion } from "../plugins/codex/scripts/lib/ultra-codex-mode.mjs";
import { resolveStateDir } from "../plugins/codex/scripts/lib/state.mjs";
import { defaultModeSetup, dispatchPreference, effectiveRoleTable, readNativeUnavailable, roleModelsSetup } from "../plugins/codex/scripts/lib/setup-config.mjs";
import { runWithRetainedStdin } from "./stdin-fixture.mjs";

const script = new URL("../plugins/codex/scripts/codex-companion.mjs", import.meta.url).pathname;
const promptHook = new URL("../plugins/codex/scripts/ultra-codex-hook.mjs", import.meta.url).pathname;
const lifecycleHook = new URL("../plugins/codex/scripts/session-lifecycle-hook.mjs", import.meta.url).pathname;
const SESSION = "11111111-aaaa-4bbb-8ccc-000000000001";
const MODES = [
  { name: "ultra", verb: "ultra", flags: ["--thorough", "--max-workers", "4"], options: { scale: "thorough", maxWorkers: 4 } },
  { name: "pair", verb: "pair", flags: [], options: {} },
  { name: "duel", verb: "duel", flags: ["--rounds", "2"], options: { rounds: 2 } },
  { name: "roundtable", verb: "roundtable", flags: ["--intensity", "deep", "--roles", "steward,critic,improver"], options: { intensity: "deep", roles: ["steward", "critic", "improver"] } }
];
function fixture() {
  const dir = makeTempDir(), repo = path.join(dir, "repo");
  fs.mkdirSync(repo); initGitRepo(repo);
  const baseEnv = { ...buildEnv(dir), CODEX_COMPANION_HOME: path.join(dir, "isolated"), CLAUDE_PLUGIN_DATA: path.join(dir, "data"),
    FUGATO_ANTIGRAVITY_BIN: path.join(dir, "fixture-agy.exe") };
  const env = { ...baseEnv, CODEX_COMPANION_SESSION_ID: SESSION };
  const json = result => { assert.equal(result.status, 0, result.stderr + result.stdout); return JSON.parse(result.stdout); };
  const call = (...args) => run(process.execPath, [script, ...args], { cwd: repo, env });
  const prompt = (text, sessionId = SESSION) => run(process.execPath, [promptHook], { cwd: repo, env: baseEnv,
    input: JSON.stringify({ session_id: sessionId, cwd: repo, prompt: text }) });
  const lifecycle = (event, input) => run(process.execPath, [lifecycleHook, event], { cwd: repo, env: baseEnv,
    input: JSON.stringify({ session_id: SESSION, cwd: repo, ...input }) });
  return { dir, repo, env, baseEnv, json, call, prompt, lifecycle, modeFile: id => modeFile(repo, id, env) };
}

test("mode operations and lifecycle cleanup refuse symlinked mode-directory ancestors", () => {
  for (const linked of ["duet", "ultra-codex"]) {
    const f = fixture(), home = f.env.CODEX_COMPANION_HOME, outside = path.join(f.dir, "outside-modes");
    const target = linked === "duet" ? path.join(outside, "ultra-codex") : outside;
    fs.mkdirSync(target, { recursive: true });
    const link = linked === "duet" ? path.join(home, "duet") : path.join(home, "duet", "ultra-codex");
    fs.mkdirSync(path.dirname(link), { recursive: true }); fs.symlinkSync(outside, link);
    const file = path.join(target, `${SESSION}.json`), stale = path.join(target, "stale-session.json");
    const bytes = JSON.stringify({ scale: "quick", maxWorkers: 2 });
    fs.writeFileSync(file, bytes); fs.writeFileSync(stale, bytes);
    const old = new Date(Date.now() - 31 * 86400000); fs.utimesSync(stale, old, old);
    assert.equal(readMode(f.repo, SESSION, f.env), null);
    assert.throws(() => setMode(f.repo, SESSION, { name: "pair" }, f.env), /symlink|unsafe/i);
    assert.equal(clearMode(f.repo, SESSION, f.env), false);
    assert.equal(pruneModes(f.repo, undefined, f.env), 0);
    if (linked === "duet") {
      for (const event of ["SessionStart", "SessionEnd"]) {
        const result = run(process.execPath, [lifecycleHook, event], { cwd: f.repo,
          env: { ...f.env, CODEX_COMPANION_BIN: "fixture-disabled" },
          input: JSON.stringify({ session_id: SESSION, cwd: f.repo, source: "startup" }) });
        assert.equal(result.status, 0, result.stderr);
        assert.equal(fs.readFileSync(file, "utf8"), bytes);
        assert.equal(fs.readFileSync(stale, "utf8"), bytes);
      }
      assert.deepEqual(fs.readdirSync(target).sort(), [`${SESSION}.json`, "stale-session.json"].sort());
      // A missing mode child must not permit mkdir through a linked ancestor.
      fs.rmSync(target, { recursive: true });
      assert.throws(() => setMode(f.repo, SESSION, { name: "pair" }, f.env), /symlink|unsafe/i);
      assert.equal(fs.existsSync(target), false);
    }
  }
});

test("modes switch on and off across workspaces while reminders and lifecycle stay session-bound", async () => {
  const f = fixture(), other = path.join(f.dir, "other");
  fs.mkdirSync(other); initGitRepo(other);
  assert.equal(f.prompt("task").stdout, "");
  const context = result => f.json(result).hookSpecificOutput.additionalContext;
  const baseline = context(f.lifecycle("SessionStart", { source: "compact" }));
  const mode = MODES[0], [core, active] = protocolParts(mode.name);
  const on = f.json(f.call(mode.verb, "on", ...mode.flags, "--json"));
  assert.deepEqual(on.activeMode, { name: mode.name, options: mode.options, since: on.since });
  assert.deepEqual(
    { protocolFile: on.protocolFile, protocolVersion: on.protocolVersion, protocolCoreFile: on.protocolCoreFile, protocolCoreVersion: on.protocolCoreVersion },
    { protocolFile: active.file, protocolVersion: active.version, protocolCoreFile: core.file, protocolCoreVersion: core.version }
  );
  const status = f.json(f.call(mode.verb, "status", "--cwd", other, "--json"));
  assert.deepEqual(status.activeMode, on.activeMode);
  assert.equal(modeFile(other, SESSION, f.env), f.modeFile(SESSION));
  assert.equal(fs.statSync(f.modeFile(SESSION)).mode & 0o777, 0o600);
  const reminder = f.prompt("substantive task").stdout.trim();
  assert.ok(reminder.length > 0 && reminder.length <= 280);
  assert.ok(reminder.includes(`core.md@${core.version}`) && reminder.includes(`${mode.name}.md@${active.version}`));
  assert.equal(f.prompt("task", "another-session").stdout, "");
  assert.equal(f.prompt(`/fugato:${mode.verb} off`).stdout, "");
  assert.equal(f.lifecycle("SessionEnd", { reason: "prompt_input_exit", cwd: other }).status, 0);
  assert.equal(context(f.lifecycle("SessionStart", { source: "resume", cwd: other })), `${baseline}\n${reminder}`);
  assert.equal(context(f.lifecycle("SessionStart", { source: "compact" })), `${baseline}\n${reminder}`);
  assert.deepEqual(readMode(f.repo, SESSION, f.env).options, mode.options);
  const off = f.json(f.call(mode.verb, "off", "--json"));
  assert.equal(off.wasOn, true);
  assert.equal(f.prompt("task").stdout, "");
  assert.equal(context(f.lifecycle("SessionStart", { source: "clear" })), baseline);

  setMode(f.repo, SESSION, { name: "ultra" }, f.env);
  const retained = await runWithRetainedStdin(promptHook, [], JSON.stringify({ session_id: SESSION, cwd: f.repo, prompt: "task" }), { cwd: f.repo, env: f.baseEnv });
  assert.equal(retained.status, 0, retained.stderr);
  assert.equal(retained.inputEnded, false);
  assert.ok(retained.stdout.length > 0);
  assert.equal(f.prompt("/pair-review parser").stdout.length > 0, true);
  const stale = setMode(f.repo, "stale-session", {}, f.env), recent = setMode(f.repo, "recent-session", {}, f.env);
  const legacy = path.join(resolveStateDir(other, f.env), "ultra-codex", `${SESSION}.json`);
  fs.mkdirSync(path.dirname(legacy), { recursive: true }); fs.writeFileSync(legacy, "{}");
  const old = new Date(Date.now() - 40 * 86400000); fs.utimesSync(stale.file, old, old);
  assert.equal(f.lifecycle("SessionEnd", { cwd: other }).status, 0);
  assert.equal(fs.existsSync(f.modeFile(SESSION)), true);
  assert.equal(fs.existsSync(legacy), true);
  assert.equal(context(f.lifecycle("SessionStart", { source: "startup" })), baseline);
  assert.equal(fs.existsSync(f.modeFile(SESSION)), false);
  assert.equal(fs.existsSync(legacy), false);
  assert.equal(fs.existsSync(stale.file), false);
  assert.equal(fs.existsSync(recent.file), true);
});

test("reminders list only overridden roles and qualify model slugs that collide with the role table", () => {
  const f = fixture();
  roleModelsSetup({ env: f.env, models: ["implement=gpt-6.1-sol:medium", "verify=gpt-6.2-sol:high", "architect=gpt-6.1-astra:xhigh"] });
  const table = effectiveRoleTable({ env: f.env, cwd: f.repo });
  const render = input => reminderText(setMode(f.repo, SESSION, input, f.env), PROTOCOL_DIR, table);
  const ultraReminder = render({ name: "ultra" });
  assert.match(ultraReminder, /^Ultra mode \(auto, max \d+ auto; roles: overrides implement gpt-6\.1-sol\/medium, architect gpt-6\.1-astra\/xhigh, verify gpt-6\.2-sol\/high; Gemini off\)\. Apply /);
  assert.equal(ultraReminder.includes("scan "), false, "compact reminder must omit non-overridden roles");
  assert.equal(ultraReminder.includes("high-stakes"), false, "compact reminder must omit non-overridden high-stakes");
  const pairReminder = render({ name: "pair" });
  assert.match(pairReminder, /^Pair mode \(max 2 rework; roles: overrides implement gpt-6\.1-sol\/medium, verify gpt-6\.2-sol\/high; Gemini off\)\. Apply /);
  assert.equal(pairReminder.includes("architect"), false, "pair reminder must list only pair-relevant overrides");
  const duelReminder = render({ name: "duel", options: { rounds: 1 } });
  assert.match(duelReminder, /^Duel mode \(max 1 rounds; roles: overrides implement gpt-6\.1-sol\/medium, verify gpt-6\.2-sol\/high, architect gpt-6\.1-astra\/xhigh; Gemini off\)\. Apply /);
});

test("compact reminderText stays <= 280 chars for all four modes with a >=100-char protocol path and stays hash-invalidated", () => {
  const f = fixture();
  const pad = Math.max(1, 100 - f.dir.length - "/protocol".length - 1);
  const longDir = path.join(f.dir, "p".repeat(pad), "protocol");
  assert.ok(longDir.length >= 100, `expected >=100-char protocolDir, got ${longDir.length}`);
  fs.mkdirSync(longDir, { recursive: true });
  for (const part of PROTOCOL_PARTS) fs.copyFileSync(protocolFile(part), protocolFile(part, longDir));

  const tableOff = effectiveRoleTable({ env: f.env, cwd: f.repo });
  writeExecutable(f.env.FUGATO_ANTIGRAVITY_BIN, "");
  const tableOn = effectiveRoleTable({ env: f.env, cwd: f.repo });

  const cases = [
    { name: "ultra", options: { scale: "thorough", maxWorkers: "auto" } },
    { name: "pair", options: {} },
    { name: "duel", options: { rounds: 3 } },
    { name: "roundtable", options: { intensity: "deep", roles: ["steward", "critic", "improver"] } }
  ];
  for (const table of [tableOff, tableOn]) {
    const geminiState = table.gemini.installed ? "Gemini on" : "Gemini off";
    for (const mode of cases) {
      const [core, active] = protocolParts(mode.name, longDir);
      const text = reminderText(mode, longDir, table);
      assert.ok(text.length <= 280, `${mode.name} (${geminiState}) length ${text.length} > 280: ${text}`);
      const locator = `paths from fugato ${mode.name} status --for-command`;
      const expanded = text.replace(locator, longDir);
      assert.ok(text.includes(expanded.length <= 280 ? longDir : locator));
      assert.ok(text.includes(`core.md@${core.version}`) && text.includes(`${mode.name}.md@${active.version}`));
      assert.ok(text.includes(geminiState));
    }
  }
  const before = reminderText({ name: "pair", options: {} }, longDir, tableOff);
  fs.appendFileSync(protocolFile("pair", longDir), "\nExtra protocol note.\n");
  const [, updatedPair] = protocolParts("pair", longDir);
  const after = reminderText({ name: "pair", options: {} }, longDir, tableOff);
  assert.notEqual(after, before);
  assert.ok(after.includes(`pair.md@${updatedPair.version}`));
});

test("mode replacement and targeted off leave running jobs and other sessions intact", t => {
  const f = fixture(), stateDir = resolveStateDir(f.repo, f.env);
  fs.mkdirSync(stateDir, { recursive: true });
  const jobs = [
    { id: "running", sessionId: SESSION, workspaceRoot: f.repo, status: "running" },
    { id: "gemini-job", sessionId: SESSION, workspaceRoot: f.repo, backend: "antigravity", status: "running" },
    { id: "foreign", sessionId: "other-session", workspaceRoot: f.repo, status: "running" }
  ];
  const stateFile = path.join(stateDir, "state.json"); fs.writeFileSync(stateFile, JSON.stringify({ jobs, config: {} }));
  const first = f.json(f.call("pair", "on", "--json"));
  const next = f.json(f.call("duel", "on", "--json"));
  assert.deepEqual(next.replacedMode, first.activeMode);
  assert.deepEqual(next.runningJobs.map(job => job.jobId), ["running", "gemini-job"]);
  const before = fs.readFileSync(f.modeFile(SESSION), "utf8");
  assert.equal(f.json(f.call("pair", "off", "--json")).wasOn, false);
  assert.equal(fs.readFileSync(f.modeFile(SESSION), "utf8"), before);
  assert.equal(f.json(f.call("duel", "off", "--json")).wasOn, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(stateFile, "utf8")).jobs, jobs);

  // Human mode replacement and off output list active cross-backend jobs, and clearMode propagates unlink EACCES.
  f.json(f.call("pair", "on", "--json"));
  for (const action of [["duel", "on"], ["duel", "off"]]) {
    const out = f.call(...action);
    assert.equal(out.status, 0, out.stderr);
    assert.match(out.stdout, /^Jobs from this session still running: .*gemini-job \(running\)/m);
  }
  const duel = setMode(f.repo, SESSION, { name: "duel" }, f.env);
  const unlink = fs.unlinkSync;
  t.mock.method(fs, "unlinkSync", file => {
    if (file === duel.file) throw Object.assign(new Error("Removal denied"), { code: "EACCES" });
    return unlink(file);
  });
  assert.throws(() => clearMode(f.repo, SESSION, f.env, { name: "duel" }), { code: "EACCES" });
});

test("default-mode setup previews, persists and initializes only fresh sessions", () => {
  const f = fixture(), file = path.join(f.env.CODEX_COMPANION_HOME, "duet", "config.toml");
  assert.equal(defaultModeSetup({ env: f.env }).defaultMode, "off");
  assert.equal(defaultModeSetup({ env: f.env, mode: "roundtable", dryRun: true }).defaultMode, "roundtable");
  assert.equal(fs.existsSync(file), false);
  defaultModeSetup({ env: f.env, mode: "roundtable" });
  fs.appendFileSync(file, '# preserved\n[custom]\nvalue = "untouched"\n');
  const preference = fs.readFileSync(file, "utf8");
  assert.equal(defaultModeSetup({ env: { ...f.env, CLAUDE_PLUGIN_DATA: undefined } }).defaultMode, "roundtable");
  setMode(f.repo, SESSION, { name: "duel" }, f.env);
  assert.equal(f.lifecycle("SessionStart", { source: "startup" }).status, 0);
  assert.equal(readMode(f.repo, SESSION, f.env).name, "roundtable");
  assert.deepEqual(readMode(f.repo, SESSION, f.env).options, { intensity: "standard", roles: null });
  clearMode(f.repo, SESSION, f.env);
  assert.equal(f.lifecycle("SessionStart", { source: "resume" }).status, 0);
  assert.equal(readMode(f.repo, SESSION, f.env), null);
  assert.equal(fs.readFileSync(file, "utf8"), preference);
  fs.writeFileSync(file, 'defaultMode = "unterminated');
  setMode(f.repo, SESSION, { name: "pair" }, f.env);
  assert.equal(f.lifecycle("SessionStart", { source: "startup" }).status, 0);
  assert.equal(readMode(f.repo, SESSION, f.env), null);
});

test("dispatch setup previews, persists across plugin data paths and resets startup routing", t => {
  const f = fixture(), file = path.join(f.env.CODEX_COMPANION_HOME, "duet", "config.toml");
  assert.equal(dispatchPreference(f.env), "auto");
  assert.equal(f.json(f.call("setup", "--dispatch", "bash", "--session", SESSION, "--dry-run", "--json")).dispatch, "bash");
  assert.equal(fs.existsSync(file), false);
  f.json(f.call("setup", "--dispatch", "bash", "--json"));
  assert.equal(dispatchPreference({ ...f.env, CLAUDE_PLUGIN_DATA: undefined }), "bash");
  const alias = path.join(f.dir, "plugin-alias");
  fs.symlinkSync(new URL("../plugins/codex", import.meta.url).pathname, alias, "dir");
  const helper = run(process.execPath, [path.join(alias, "scripts", "lib", "setup-config.mjs"), "dispatch-status"], { cwd: f.repo, env: f.env });
  assert.deepEqual({ exit: helper.status, output: helper.stdout },
    { exit: 0, output: JSON.stringify({ dispatch: "bash", nativeUnavailable: null }) + "\n" });
  f.baseEnv.CODEX_COMPANION_BIN = "fixture-disabled";
  const context = () => f.json(f.lifecycle("SessionStart", { source: "startup" })).hookSpecificOutput.additionalContext;
  assert.match(context(), /background Bash.*fugato task/);
  assert.match(context(), /fugato task --role <id> --normal/);
  assert.match(context(), /fugato task --backend antigravity --role <id> --normal/);
  assert.doesNotMatch(context(), /Agent\(subagent_type:/);
  const before = fs.readFileSync(file, "utf8");
  assert.equal(f.call("setup", "--dispatch", "invalid").status, 1);
  assert.equal(fs.readFileSync(file, "utf8"), before);

  const markerFile = path.join(path.dirname(file), "native-unavailable.json");
  const marker = { at: new Date(Date.now() - 25 * 3600000).toISOString(), reason: "missing_turn_start" };
  fs.writeFileSync(markerFile, JSON.stringify(marker));
  assert.equal(readNativeUnavailable(f.env), null);
  marker.at = new Date(Math.floor(Date.now() / 1000) * 1000).toISOString();
  marker.availableAt = new Date(Date.now() + 86400000).toISOString();
  fs.writeFileSync(markerFile, JSON.stringify(marker));
  assert.deepEqual(readNativeUnavailable(f.env), { at: marker.at, reason: marker.reason });
  const anchor = Date.parse(marker.at), future = { unavailableAt: new Date(anchor + 7 * 86400000).toISOString(),
    availableAt: marker.availableAt, reason: marker.reason };
  fs.writeFileSync(markerFile, JSON.stringify(future));
  fs.utimesSync(markerFile, anchor / 1000, anchor / 1000);
  const now = t.mock.method(Date, "now", () => anchor + 3600000);
  assert.deepEqual(readNativeUnavailable(f.env), { at: marker.at, reason: marker.reason });
  now.mock.mockImplementation(() => anchor + 86400000);
  assert.equal(readNativeUnavailable(f.env), null);
  fs.utimesSync(markerFile, new Date(future.unavailableAt), new Date(future.unavailableAt));
  assert.equal(readNativeUnavailable(f.env), null);
  now.mock.restore();
  fs.writeFileSync(markerFile, JSON.stringify({ availableAt: marker.availableAt }));
  assert.equal(readNativeUnavailable(f.env), null);

  fs.writeFileSync(markerFile, JSON.stringify(marker));
  f.json(f.call("setup", "--dispatch", "auto", "--dry-run", "--json"));
  assert.equal(fs.existsSync(markerFile), true);
  f.json(f.call("setup", "--dispatch", "native", "--json"));
  assert.equal(fs.existsSync(markerFile), false);
  assert.match(context(), /Agent\(subagent_type:/);
});

test("mode CLI rejects malformed controls before writes and keeps command preambles inert", () => {
  const f = fixture();
  setMode(f.repo, SESSION, { name: "pair" }, f.env);
  const file = f.modeFile(SESSION), before = fs.readFileSync(file, "utf8");
  for (const args of [
    ["setup", "--default-mode", "invalid"], ["ultra-codex", "on", "--max-workers", "65"],
    ["duel", "on", "--rounds", "4"], ["roundtable", "on", "--roles", "critic,critic"]
  ]) {
    assert.equal(f.call(...args).status, 1, args.join(" "));
    assert.equal(fs.readFileSync(file, "utf8"), before);
  }
  assert.equal(run(process.execPath, [script, "pair", "on"], { cwd: f.repo, env: f.baseEnv }).status, 1);
  assert.equal(f.json(run(process.execPath, [script, "pair", "status", "--json"], { cwd: f.repo, env: f.baseEnv })).sessionId, null);
  for (const mode of MODES) {
    const command = fs.readFileSync(new URL(`../plugins/codex/commands/${mode.verb}.md`, import.meta.url), "utf8");
    assert.doesNotMatch(command, /^!`[^\n]*\$ARGUMENTS/m);
  }
  const mode = MODES[0], [core, active] = protocolParts(mode.name);
  const preamble = run(process.execPath, [script, mode.verb, "status", "--for-command"], { cwd: f.repo, env: f.env, input: "$(exit 93) `exit 94`; off" });
  assert.equal(preamble.status, 0, preamble.stderr);
  assert.ok(preamble.stdout.includes(`Read both ${core.file} (core v${core.version}) and ${active.file} (${mode.name} v${active.version})`));
  for (const otherMode of MODE_NAMES.filter(name => name !== mode.name)) {
    assert.equal(preamble.stdout.includes(`${otherMode}.md`), false);
  }
  for (const args of [[mode.verb, "status"], [mode.verb, "--help"]]) {
    const res = f.call(...args);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout.includes("Read both") || res.stdout.includes(core.file) || res.stdout.includes(active.file), false);
  }
  assert.equal(fs.readFileSync(file, "utf8"), before);
  for (const part of PROTOCOL_PARTS) {
    const protocol = fs.readFileSync(protocolFile(part), "utf8");
    assert.equal(protocol.split("\n")[0], protocolHeader(part, protocolVersion(protocol)));
  }
  assert.equal(fs.existsSync(path.join(path.dirname(PROTOCOL_DIR), "ultra-codex-protocol.md")), false);
  assert.equal(isModeCommandPrompt("/fugato:ultra task"), true);
  assert.equal(isModeCommandPrompt("/fugato:ultra-codex task"), true);
  assert.equal(isModeCommandPrompt(" /ultra status"), true);
  assert.equal(isModeCommandPrompt("/fugato:ultrasonic task"), false);
});

test("ultra and roundtable options survive reactivation, status is read-only and legacy records migrate without rewriting on read", () => {
  const f = fixture(), file = f.modeFile(SESSION), since = "2026-01-01T00:00:00.000Z";
  const rt = setMode(f.repo, SESSION, { name: "roundtable", options: { intensity: "full", roles: ["critic", "integrator"] } }, f.env);
  assert.deepEqual(setMode(f.repo, SESSION, { name: "roundtable" }, f.env).options, rt.options);
  const rtBefore = fs.readFileSync(file, "utf8");
  assert.equal(f.json(f.call("roundtable", "--json")).mode, "on");
  assert.equal(fs.readFileSync(file, "utf8"), rtBefore);

  // ultra CLI and legacy ultra-codex alias share mode state and output semantics.
  const primary = f.json(f.call("ultra", "on", "--quick", "--max-workers", "3", "--json"));
  const alias = f.json(f.call("ultra-codex", "status", "--json"));
  assert.deepEqual(alias.activeMode, primary.activeMode);
  assert.equal(alias.modeName, "ultra");
  assert.equal(f.json(f.call("ultra-codex", "off", "--json")).wasOn, true);
  assert.equal(f.json(f.call("ultra", "status", "--json")).mode, "off");

  setMode(f.repo, SESSION, { name: "ultra", options: { maxWorkers: "unlimited" } }, f.env);
  const again = setMode(f.repo, SESSION, { name: "ultra", options: { scale: "quick" } }, f.env);
  assert.deepEqual(again.options, { scale: "quick", maxWorkers: "unlimited" });
  for (const [stored, setting] of [[80, 80], [0, "auto"]]) {
    const bytes = JSON.stringify({ sessionId: SESSION, scale: "thorough", maxWorkers: stored, since });
    fs.writeFileSync(file, bytes);
    assert.deepEqual(readMode(f.repo, SESSION, f.env).options, { scale: "thorough", maxWorkers: setting });
    assert.equal(fs.readFileSync(file, "utf8"), bytes);
    const migrated = setMode(f.repo, SESSION, {}, f.env);
    assert.deepEqual(migrated.options, { scale: "auto", maxWorkers: setting });
    assert.equal(migrated.since, since);
    assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).schemaVersion, 2);
  }
  assert.deepEqual([effectiveMaxWorkers("auto", 1), effectiveMaxWorkers("auto", 18)], [1, 16]);
  for (const value of ["broken JSON", { schemaVersion: 2, name: "duel", options: { rounds: 4 } },
    { schemaVersion: 2, name: "roundtable", options: { intensity: ["standard"], roles: null } },
    { schemaVersion: 2, name: "roundtable", options: { intensity: "standard", roles: ["critic", "critic"] } },
    { sessionId: "foreign", scale: "quick" }]) {
    const bytes = typeof value === "string" ? value : JSON.stringify(value); fs.writeFileSync(file, bytes);
    assert.equal(readMode(f.repo, SESSION, f.env), null);
    assert.equal(fs.readFileSync(file, "utf8"), bytes);
  }
});

test("startup shares one legacy listing, ignores fresh modes and never waits on maintenance locks", () => {
  const f = fixture(), root = path.dirname(resolveStateDir(f.repo, f.env)), modeDir = path.dirname(f.modeFile(SESSION));
  const legacy = path.join(resolveStateDir(f.repo, f.env), "ultra-codex", SESSION + ".json");
  fs.mkdirSync(path.dirname(legacy), { recursive: true });
  fs.writeFileSync(legacy, "{}");
  setMode(f.repo, "fresh", { name: "pair" }, f.env);
  defaultModeSetup({ env: f.env, mode: "pair" });
  const preload = path.join(f.dir, "observe.mjs"), trace = path.join(f.dir, "trace.json");
  fs.writeFileSync(preload, `
    import fs from "node:fs";
    const root = ${JSON.stringify(root)}, lock = ${JSON.stringify(path.join(modeDir, ".state-lock"))};
    const read = fs.readdirSync, rename = fs.renameSync, start = Date.now();
    let scans = 0, locks = 0, waited = 0;
    fs.readdirSync = (target, ...args) => { if (target === root) scans++; return read(target, ...args); };
    fs.renameSync = (src, dst) => { if (dst === lock) locks++; return rename(src, dst); };
    Date.now = () => start + waited;
    Atomics.wait = (_, i, v, ms) => { waited += ms; return "timed-out"; };
    process.on("exit", () => fs.writeFileSync(${JSON.stringify(trace)}, JSON.stringify({ scans, locks, waited })));
  `);
  const observe = source => {
    const args = source === "prompt" ? [promptHook] : [lifecycleHook, "SessionStart"];
    const result = run(process.execPath, ["--import", preload, ...args], { cwd: f.repo,
      env: { ...f.env, CODEX_COMPANION_BIN: "fixture-disabled" },
      input: JSON.stringify({ cwd: f.repo, source, prompt: "task", session_id: SESSION, transcript_path: path.join(f.repo, "transcript") }) });
    assert.equal(result.status, 0, result.stderr);
    if (source !== "startup") assert.match(result.stdout, /Pair mode/);
    return JSON.parse(fs.readFileSync(trace));
  };
  const startup = observe("startup");
  assert.equal(startup.scans, 1);
  assert.equal(fs.existsSync(legacy), false);
  assert.deepEqual(observe("resume"), { scans: 1, locks: 0, waited: 0 });
  assert.deepEqual(observe("prompt"), { scans: 0, locks: 0, waited: 0 });
  const stale = setMode(f.repo, "expired", { name: "duel" }, f.env).file;
  fs.utimesSync(stale, 0, 0);
  for (const dir of [modeDir, path.join(root, "claude-memory")]) {
    const lock = path.join(dir, ".state-lock");
    fs.mkdirSync(lock, { recursive: true });
    fs.writeFileSync(path.join(lock, "owner-" + process.pid + "-abc"), "");
  }
  assert.equal(observe("resume").waited, 0);
  assert.equal(observe("startup").waited, 0);
  assert.ok(fs.existsSync(stale));
});

test("pruning rechecks an expired mode file under the replacement lock", t => {
  const f = fixture(), { file } = setMode(f.repo, SESSION, { name: "pair" }, f.env);
  const dir = path.dirname(file);
  fs.utimesSync(file, 0, 0);
  const origReaddir = fs.readdirSync, origLstat = fs.lstatSync;
  let replaced = false, lockedAtLstat = false;
  t.mock.method(fs, "readdirSync", function (target, ...args) {
    const entries = origReaddir.call(this, target, ...args);
    if (target === dir && !replaced) {
      replaced = true;
      setMode(f.repo, SESSION, { name: "duel" }, f.env);
    }
    return entries;
  });
  t.mock.method(fs, "lstatSync", function (target, ...args) {
    if (target === file && replaced) {
      lockedAtLstat = fs.existsSync(path.join(dir, ".state-lock"));
      assert.throws(() => setMode(f.repo, SESSION, { name: "pair" }, f.env), /Re-entrant/);
    }
    return origLstat.call(this, target, ...args);
  });
  assert.equal(pruneModes(f.repo, 1000, f.env), 0);
  assert.equal(replaced, true);
  assert.equal(lockedAtLstat, true);
  assert.equal(readMode(f.repo, SESSION, f.env)?.name, "duel");
});
