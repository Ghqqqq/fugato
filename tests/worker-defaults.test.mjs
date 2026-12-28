import test from "node:test";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { lifecycleHarness } from "./fake-codex-fixture.mjs";
import { defaultModeSetup, personaModelsSetup, readPersonaModels, readWorkerDefaults, roleModelsSetup, workerDefaultsSetup } from "../plugins/codex/scripts/lib/setup-config.mjs";
import { setMode } from "../plugins/codex/scripts/lib/ultra-codex-mode.mjs";
import { PERSONAS } from "../plugins/codex/scripts/lib/roundtable-personas.mjs";
import { BUILTIN_ROLES } from "../plugins/codex/scripts/lib/roles.mjs";

const { fs, path, fixture, json, direct, run, hook } = await lifecycleHarness();
const BUILTIN = { model: "gpt-6-astra", effort: "xhigh", routineModel: "gpt-6.1-sol" };
const DEFAULTS = { defaultModel: "saved-worker", defaultEffort: "high", ultraRoutineModel: "saved-routine" };
const preferenceFile = f => path.join(f.env.CODEX_COMPANION_HOME, "duet", "config.toml");
const snapshot = dir => fs.readdirSync(dir, { recursive: true }).sort().map(name => {
  const file = path.join(dir, name);
  return [name, fs.statSync(file).isFile() ? fs.readFileSync(file).toString("base64") : null];
});

test("persona mappings preview, save, report field sources and reset independently of worker defaults", () => {
  const f = fixture(), file = preferenceFile(f), initial = snapshot(f.dir);
  const models = ["critic=saved-critic:xhigh", "improver=spark"];
  const preview = personaModelsSetup({ env: f.env, models, dryRun: true });
  assert.deepEqual(snapshot(f.dir), initial);
  assert.deepEqual(preview.personaModels.critic, { model: { value: "saved-critic", source: "saved" }, effort: { value: "xhigh", source: "saved" } });
  assert.ok(preview.warnings.some(warning => /could not be checked/.test(warning)));
  defaultModeSetup({ env: f.env, mode: "roundtable" });
  fs.appendFileSync(file, '# keep\n[custom]\nvalue = "untouched"\n');
  const before = fs.readFileSync(file, "utf8");
  const saved = json(f.call("setup", "--persona-model", models[0], "--persona-model", models[1], "--json"));
  assert.equal(fs.readFileSync(saved.backups[0], "utf8"), before);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.statSync(saved.backups[0]).mode & 0o777, 0o600);
  assert.match(fs.readFileSync(file, "utf8"), /\["roundtable"\."personas"\."critic"\]/);
  assert.deepEqual(readPersonaModels({ ...f.env, CLAUDE_PLUGIN_DATA: undefined }), {
    critic: { model: "saved-critic", effort: "xhigh" }, improver: { model: "gpt-5.3-codex-spark" }
  });
  assert.equal(saved.personaModels.improver.effort.source, "built-in");
  assert.deepEqual(personaModelsSetup({ env: f.env, models }).changedFiles, []);
  assert.deepEqual(json(f.call("setup", "--json")).personaModels, saved.personaModels);
  personaModelsSetup({ env: f.env, models: ["critic=other-critic"] });
  assert.deepEqual(readPersonaModels(f.env).critic, { model: "other-critic" });
  personaModelsSetup({ env: f.env, models: ["critic=default", "improver=default"] });
  assert.deepEqual(readPersonaModels(f.env), {});
  for (const [id, persona] of Object.entries(PERSONAS)) {
    assert.deepEqual(personaModelsSetup({ env: f.env }).personaModels[id], {
      model: { value: BUILTIN_ROLES[persona.role].model, source: "built-in" }, effort: { value: persona.effort, source: "built-in" }
    });
  }
  assert.ok(fs.readFileSync(file, "utf8").startsWith(before));
  assert.deepEqual(readWorkerDefaults(f.env), BUILTIN);
});

test("persona mapping batches reject invalid ids, models, efforts and duplicates before writes", () => {
  const f = fixture(), before = snapshot(f.dir);
  for (const models of [
    ["unknown=valid"], ["critic=../model"], ["critic=model:unlisted"],
    ["critic=model", "critic=other"], ["critic=model", "improver=invalid:effort"]
  ]) {
    assert.throws(() => personaModelsSetup({ env: f.env, models }), models.join(" "));
    assert.deepEqual(snapshot(f.dir), before);
  }
  const mixed = f.call("setup", "--persona-model", "critic=model", "--default-mode", "roundtable");
  assert.equal(mixed.status, 1);
  assert.match(mixed.stderr, /Run --persona-model separately/);
  assert.deepEqual(snapshot(f.dir), before);
});

test("persona summaries report the source of the seat's model independently of role effort", () => {
  const f = fixture(), file = preferenceFile(f);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `ultraRoutineModel = "legacy-routine"
[roles.implement]
effort = "max"
[roles.verify]
model = "gemini-custom"
`);
  const { personaModels } = personaModelsSetup({ env: f.env });
  assert.deepEqual(personaModels.improver, { model: { value: "legacy-routine", source: "legacy" }, effort: { value: "high", source: "built-in" } });
  assert.deepEqual(personaModels.critic, { model: { value: "gpt-6.2-astra", source: "fallback" }, effort: { value: "high", source: "built-in" } });
});

test("persona setup saves Gemini models with provider efforts and rejects invalid Gemini entries before writes", () => {
  const f = fixture(), cache = path.join(f.env.CODEX_COMPANION_HOME, "models_cache.json");
  fs.mkdirSync(path.dirname(cache), { recursive: true });
  fs.writeFileSync(cache, JSON.stringify({ fetched_at: new Date().toISOString(), models: [{ slug: "valid-model" }] }));
  const before = snapshot(f.dir);
  for (const bad of ["calibrator=gemini-4-neon:max", "calibrator=gemini-bad/model"]) {
    assert.throws(() => personaModelsSetup({ env: f.env, models: ["critic=valid-model", bad] }), bad);
    assert.deepEqual(snapshot(f.dir), before);
  }
  const saved = personaModelsSetup({ env: f.env, models: ["calibrator=gemini-4-neon:XHigh", "conjecturer=gemini-4-neon"] });
  assert.ok(saved.warnings.some(warning => /gemini-4-neon.*Antigravity/.test(warning)));
  assert.deepEqual(readPersonaModels(f.env), {
    conjecturer: { model: "gemini-4-neon" }, calibrator: { model: "gemini-4-neon", effort: "xhigh" }
  });
  assert.deepEqual(saved.personaModels.calibrator, { model: { value: "gemini-4-neon", source: "saved" }, effort: { value: "xhigh", source: "saved" } });
  assert.deepEqual(saved.personaModels.conjecturer, { model: { value: "gemini-4-neon", source: "saved" }, effort: { value: "medium", source: "built-in" } });
});

test("worker defaults preview, save and reset together while preserving unrelated preferences", () => {
  const f = fixture(), file = preferenceFile(f), initial = snapshot(f.dir);
  assert.deepEqual(readWorkerDefaults(f.env), BUILTIN);
  workerDefaultsSetup({ env: f.env, ...DEFAULTS, dryRun: true });
  assert.deepEqual(snapshot(f.dir), initial);
  defaultModeSetup({ env: f.env, mode: "pair" });
  fs.appendFileSync(file, '# preserved\n[custom]\nvalue = "untouched"\n');
  const original = fs.readFileSync(file, "utf8");
  const saved = json(f.call("setup", "--default-model", "saved-worker", "--default-effort", "high", "--ultra-routine-model", "saved-routine", "--json"));
  assert.deepEqual(readWorkerDefaults({ ...f.env, CLAUDE_PLUGIN_DATA: undefined }), { model: "saved-worker", effort: "high", routineModel: "saved-routine" });
  assert.equal(fs.readFileSync(saved.backups[0], "utf8"), original);
  assert.deepEqual(workerDefaultsSetup({ env: f.env, ...DEFAULTS }).changedFiles, []);
  workerDefaultsSetup({ env: f.env, defaultModel: "default", defaultEffort: "default", ultraRoutineModel: "default" });
  assert.deepEqual(readWorkerDefaults(f.env), BUILTIN);
  assert.equal(fs.readFileSync(file, "utf8"), original);
});

test("legacy shortcut previews match applied role tables for changes, resets and role overrides", () => {
  const f = fixture(), file = preferenceFile(f);
  roleModelsSetup({ env: f.env, models: ["implement=pinned:low", "judge=claude"] });
  fs.writeFileSync(path.join(f.dir, "local-agy"), "", { mode: 0o755 });
  f.env.FUGATO_ANTIGRAVITY_BIN = "./local-agy";
  const setup = (...args) => json(f.call("setup", "--cwd", f.dir, "--json", ...args));
  for (const value of ["custom", "default"]) {
    const args = ["--default-model", value, "--ultra-routine-model", value === "custom" ? "routine" : value];
    const before = fs.readFileSync(file, "utf8"), preview = setup(...args, "--dry-run");
    assert.equal(fs.readFileSync(file, "utf8"), before);
    assert.deepEqual(preview.backups, []);
    const applied = setup(...args);
    for (const key of ["defaultModel", "ultraRoutineModel", "defaultEffort", "roles"]) assert.deepEqual(preview[key], applied[key]);
    assert.equal(preview.roles.gemini.installed, true);
    const rows = Object.fromEntries(preview.roles.roles.map(row => [row.id, row]));
    assert.equal(rows.verify.model, value === "default" ? BUILTIN_ROLES.verify.model : "custom");
    assert.equal(rows.scan.model, value === "default" ? BUILTIN_ROLES.scan.model : "routine");
    assert.deepEqual([rows.implement.model, rows.implement.effort, rows.judge.backend], ["pinned", "low", "claude"]);
  }
});

test("both Codex model shortcuts reject incompatible flags and ignore incompatible saved values", () => {
  const f = fixture(), file = preferenceFile(f);
  for (const flag of ["--default-model", "--ultra-routine-model"]) {
    for (const model of ["gemini-4-neon", "claude"]) {
      const result = f.call("setup", flag, model, "--json");
      assert.equal(result.status, 1, `${flag} ${model}`);
      assert.match(result.stderr, new RegExp(`${flag}.*Codex`));
      assert.equal(fs.existsSync(file), false);
    }
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  for (const model of ["gemini-4-neon", "claude"]) {
    const saved = `defaultModel = "${model}"\nultraRoutineModel = "${model}"\ndefaultEffort = "low"\n`;
    fs.writeFileSync(file, saved);
    assert.deepEqual(readWorkerDefaults(f.env), { ...BUILTIN, effort: "low" });
    const summary = workerDefaultsSetup({ env: f.env });
    for (const key of ["defaultModel", "ultraRoutineModel"]) assert.equal(summary[key].source, "built-in");
    assert.equal(fs.readFileSync(file, "utf8"), saved);
  }
});

test("worker defaults reject unsafe tokens without writes and tolerate malformed preferences", () => {
  const f = fixture(), file = preferenceFile(f), before = snapshot(f.dir);
  for (const options of [{ defaultModel: "../model" }, { ultraRoutineModel: "has spaces" }, { defaultEffort: "unlisted" }]) {
    assert.throws(() => workerDefaultsSetup({ env: f.env, ...options }));
    assert.deepEqual(snapshot(f.dir), before);
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  for (const text of ['defaultModel = "unterminated', 'defaultModel = "bad/model"\ndefaultEffort = "HIGH"\n', 'defaultModel = "one"\ndefaultModel = "two"\n']) {
    fs.writeFileSync(file, text);
    assert.deepEqual(readWorkerDefaults(f.env), BUILTIN);
    assert.equal(fs.readFileSync(file, "utf8"), text);
  }
  fs.rmSync(file); fs.mkdirSync(file);
  assert.deepEqual(readWorkerDefaults(f.env), BUILTIN);

  // Codex roleless defaults reject Gemini and safely ignore an incompatible saved model.
  const g = fixture(), gFile = preferenceFile(g);
  assert.throws(() => workerDefaultsSetup({ env: g.env, defaultModel: "gemini-4-neon" }), /Codex/);
  assert.equal(fs.existsSync(gFile), false);
  fs.mkdirSync(path.dirname(gFile), { recursive: true });
  const savedGemini = 'defaultModel = "gemini-4-neon"\ndefaultEffort = "low"\n';
  fs.writeFileSync(gFile, savedGemini);
  assert.equal(readWorkerDefaults(g.env).model, BUILTIN.model);
  assert.equal(readWorkerDefaults(g.env).effort, "low");
  assert.equal(fs.readFileSync(gFile, "utf8"), savedGemini);
  assert.doesNotThrow(() => roleModelsSetup({ env: g.env, models: ["implement=gemini-4-neon"], dryRun: true }));
});

test("model setup validates both tiers against the isolated catalog and warns when it is unavailable", () => {
  const f = fixture(), file = preferenceFile(f), cache = path.join(f.env.CODEX_COMPANION_HOME, "models_cache.json");
  fs.mkdirSync(path.dirname(cache), { recursive: true });
  const models = [{ slug: "fixture-hidden", visibility: "hide" }];
  fs.writeFileSync(cache, JSON.stringify({ fetched_at: new Date().toISOString(), models }));
  const before = snapshot(f.dir);
  assert.throws(() => workerDefaultsSetup({ env: f.env, defaultModel: "unknown-model" }), /fugato models/);
  assert.throws(() => workerDefaultsSetup({ env: f.env, ultraRoutineModel: "unknown-model" }), /fugato models/);
  assert.deepEqual(snapshot(f.dir), before);
  const saved = workerDefaultsSetup({ env: f.env, defaultModel: "fixture-hidden", ultraRoutineModel: "fixture-hidden" });
  assert.equal(saved.defaultModel.value, "fixture-hidden");
  assert.equal(saved.ultraRoutineModel.value, "fixture-hidden");
  workerDefaultsSetup({ env: f.env, defaultModel: "default", ultraRoutineModel: "default" });
  assert.deepEqual(readWorkerDefaults(f.env), BUILTIN);
  fs.writeFileSync(cache, JSON.stringify({ fetched_at: new Date(Date.now() - 48 * 3600000).toISOString(), models }));
  const stale = workerDefaultsSetup({ env: f.env, defaultModel: "new-worker" });
  fs.writeFileSync(cache, JSON.stringify({ models }));
  const undated = workerDefaultsSetup({ env: f.env, ultraRoutineModel: "new-routine" });
  for (const result of [stale, undated]) {
    assert.ok(result.warnings.some(warning => /cache.*(?:48 hours|unknown age).*fugato models/.test(warning)));
  }
  fs.rmSync(cache);
  const unchecked = workerDefaultsSetup({ env: f.env, ...DEFAULTS });
  assert.ok(unchecked.warnings.some(warning => /could not be checked.*fugato models/.test(warning)));
  assert.equal(readWorkerDefaults(f.env).model, "saved-worker");
  assert.ok(fs.existsSync(file));
});

test("tasks accept cached default efforts and explicit overrides while rejecting unlisted efforts", () => {
  const f = fixture("task-ok");
  fs.mkdirSync(f.env.CODEX_COMPANION_HOME, { recursive: true });
  fs.writeFileSync(path.join(f.env.CODEX_COMPANION_HOME, "models_cache.json"), JSON.stringify({ models: [
    { slug: "fixture-worker", visibility: "hide", supported_reasoning_levels: [{ effort: "ultra" }] },
    { slug: "saved-worker" }
  ] }));
  workerDefaultsSetup({ env: f.env, defaultModel: "saved-worker", defaultEffort: "ultra" });
  assert.equal(direct(f.call("task", "--direct", "--effort", "unlisted", "fixture"), 1).status, "error");
  assert.equal(fs.existsSync(path.join(f.dir, "fake-codex-state.json")), false);
  const task = (...flags) => {
    const report = direct(f.call("task", "--direct", ...flags, "fixture"));
    assert.equal(report.status, "completed");
    return f.state().lastTurnStart;
  };
  const saved = task();
  assert.deepEqual([saved.model, saved.effort], ["saved-worker", "ultra"]);
  const explicit = task("--model", "spark", "--effort", "max");
  assert.deepEqual([explicit.model, explicit.effort], ["gpt-5.3-codex-spark", "max"]);
});

test("reviews honor saved model and effort defaults, validate efforts and accept explicit overrides", () => {
  const f = fixture("review-ok");
  workerDefaultsSetup({ env: f.env, defaultModel: "saved-reviewer", defaultEffort: "medium" });
  fs.writeFileSync(path.join(f.repo, "untracked.txt"), "reviewable work\n");
  const invalid = f.call("review", "--effort", "unlisted", "--json");
  assert.equal(invalid.status, 1, invalid.stderr);
  assert.match(invalid.stderr, /Unsupported reasoning effort/);
  for (const command of ["review", "adversarial-review"]) {
    const review = (...flags) => {
      json(f.call(command, "--scope", "working-tree", "--json", ...flags));
      const state = f.state();
      return command === "review"
        ? [state.lastThreadStart.model, state.lastThreadStart.config?.model_reasoning_effort]
        : [state.lastTurnStart.model, state.lastTurnStart.effort];
    };
    assert.deepEqual(review(), ["saved-reviewer", "medium"]);
    assert.deepEqual(review("--model", "explicit-reviewer", "--effort", "high"), ["explicit-reviewer", "high"]);
  }
});

test("startup, mode status and reminders expose effective worker models without starting a runtime", () => {
  const f = fixture();
  workerDefaultsSetup({ env: f.env, ...DEFAULTS });
  setMode(f.repo, f.env.CODEX_COMPANION_SESSION_ID, { name: "ultra" }, f.env);
  f.env.CODEX_COMPANION_BIN = path.join(f.dir, "missing-codex");
  const start = run(process.execPath, [hook, "SessionStart"], { cwd: f.repo, env: f.env, input: JSON.stringify({ cwd: f.repo }) });
  const status = f.call("ultra-codex", "status");
  const reminder = run(process.execPath, [fileURLToPath(new URL("../plugins/codex/scripts/ultra-codex-hook.mjs", import.meta.url))], {
    cwd: f.repo, env: f.env, input: JSON.stringify({ cwd: f.repo, session_id: f.env.CODEX_COMPANION_SESSION_ID, prompt: "task" })
  });
  for (const res of [start, status, reminder]) assert.equal(res.status, 0, res.stderr);
  assert.ok(start.stdout.includes("saved-worker") && [status.stdout, reminder.stdout].every(text => ["saved-worker", "saved-routine"].every(model => text.includes(model))));
  assert.equal(fs.existsSync(path.join(f.dir, "fake-codex-state.json")), false);
});

test("persona setup extends the deepest table in a mixed dotted-key document and rejects conflicts", () => {
  const f = fixture(), pref = preferenceFile(f), header = "[roundtable.personas]";
  fs.mkdirSync(path.dirname(pref), { recursive: true });
  const before = 'roundtable.title = "weekly"\n' + header + '\nconjecturer.model = "one"\n[notes]\ntitle = "preserve"\n';
  fs.writeFileSync(pref, before);
  const result = personaModelsSetup({ env: f.env, models: ["critic=two"] });
  assert.equal(fs.readFileSync(result.backups[0], "utf8"), before);
  assert.equal(fs.readFileSync(pref, "utf8"), before.replace(header, header + '\n"critic"."model" = "two"'));
  for (const conflict of ['[roundtable.personas.critic.model]\nlabel = "keep"\n', '[[roundtable.personas.critic]]\nlabel = "keep"\n']) {
    fs.writeFileSync(pref, conflict);
    assert.throws(() => personaModelsSetup({ env: f.env, models: ["critic=two"] }), /conflicts/);
    assert.equal(fs.readFileSync(pref, "utf8"), conflict);
  }
});

test("role and persona setup use efforts advertised for the selected fresh model", () => {
  const f = fixture(), cache = path.join(f.env.CODEX_COMPANION_HOME, "models_cache.json");
  fs.mkdirSync(path.dirname(cache), { recursive: true });
  const writeCatalog = (entries, ageHours = 0) => fs.writeFileSync(cache, JSON.stringify({
    fetched_at: new Date(Date.now() - ageHours * 3600000).toISOString(),
    models: entries.map(([slug, efforts = []]) => ({ slug, supported_reasoning_levels: efforts.map(effort => ({ effort })) }))
  }));
  const entries = [["small", ["low"]], ["large", ["ultra"]], ["unspecified"]];
  writeCatalog(entries);
  for (const [setup, id] of [[roleModelsSetup, "implement"], [personaModelsSetup, "critic"]]) {
    const choose = pair => setup({ env: f.env, models: [`${id}=${pair}`], dryRun: true });
    assert.throws(() => choose("small:ultra"), /effort.*small.*low/);
    assert.doesNotThrow(() => choose("small:low"));
    assert.doesNotThrow(() => choose("unspecified:ultra"));
  }
  writeCatalog(entries, 48);
  assert.doesNotThrow(() => roleModelsSetup({ env: f.env, models: ["implement=small:ultra"], dryRun: true }));
});
