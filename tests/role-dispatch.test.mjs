import test from "node:test";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { lifecycleHarness } from "./fake-codex-fixture.mjs";
import { approveDuet } from "../plugins/codex/scripts/duet-permission-hook.mjs";
import { isC2Report } from "../plugins/codex/scripts/lib/report-delivery.mjs";
import { personaModelsSetup, roleModelsSetup } from "../plugins/codex/scripts/lib/setup-config.mjs";
import { backendForModel, expandRole } from "../plugins/codex/scripts/lib/roles.mjs";
import { PERSONAS, PERSONA_IDS, resolveRoster } from "../plugins/codex/scripts/lib/roundtable-personas.mjs";
import { formatRoleSummary } from "../plugins/codex/scripts/lib/ultra-codex-mode.mjs";
import { renderRoleTable } from "../plugins/codex/scripts/lib/render.mjs";
import { renderModels } from "../plugins/codex/scripts/lib/models.mjs";

const { fixture, fs, path, run, direct, json, hook } = await lifecycleHarness();
const launcher = fileURLToPath(new URL("../plugins/codex/bin/fugato", import.meta.url));
const freshError = "role flags apply to a fresh dispatch; follow-ups keep the recorded model and effort (use --model/--effort to change them)";
const call = (f, args, input) => run(process.execPath, [launcher, ...args], { env: f.env, cwd: f.repo, input });
const role = (table, id) => table.roles.find(row => row.id === id);

test("fugato task expands model and effort once and leaves resumed settings intact", () => {
  const f = fixture("task-ok");
  f.env.FUGATO_ANTIGRAVITY_BIN = path.join(f.dir, "missing-agy");
  const dispatch = (...flags) => {
    const report = direct(call(f, ["task", ...flags], "Run the fixture."));
    assert.equal(report.status, "completed", JSON.stringify(report));
    return { report, turn: f.state().lastTurnStart, request: json(f.call("status", report.jobId, "--json")).job.request };
  };
  for (const [flags, model, effort] of [
    [["--role", "implement", "--effort", "medium"], "gpt-6.2-sol", "medium"],
    [["--high-stakes"], "gpt-6.2-astra", "xhigh"]
  ]) {
    const { turn, request } = dispatch(...flags);
    assert.deepEqual([turn.model, turn.effort, request.model, request.effort], [model, effort, model, effort]);
    assert.equal("role" in request, flags.includes("--role"));
    assert.equal("highStakes" in request, flags.includes("--high-stakes"));
  }
  roleModelsSetup({ env: f.env, models: ["implement=first-model:low"] });
  const before = dispatch("--role", "implement");
  assert.deepEqual([before.turn.model, before.turn.effort], ["first-model", "low"]);
  roleModelsSetup({ env: f.env, models: ["implement=second-model:max"] });
  const resumed = dispatch("--to", before.report.jobId);
  assert.deepEqual([resumed.turn.threadId, resumed.turn.model, resumed.turn.effort], [before.turn.threadId, "first-model", "low"]);
  assert.ok(!("role" in resumed.request) && !("highStakes" in resumed.request));
});

test("job details and both status views expose dispatch choices while compact reports keep the v2 schema", () => {
  const f = fixture("task-ok");
  const report = direct(call(f, ["task", "--role", "review", "--high-stakes"], "Review the fixture."));
  assert.equal(report.status, "completed");
  const details = json(f.call("result", report.jobId, "--details"));
  const singleSnapshot = json(f.call("status", report.jobId, "--json"));
  assert.ok(!("roles" in singleSnapshot));
  const single = singleSnapshot.job;
  const latest = json(f.call("status", "--json")).latestFinished;
  for (const record of [details, single.request, single, latest]) {
    assert.deepEqual([record.role, record.highStakes, record.model, record.effort], ["review", true, "gpt-6.2-astra", "xhigh"]);
  }
  for (const args of [["status"], ["status", report.jobId]]) {
    const status = f.call(...args);
    assert.equal(status.status, 0, status.stderr);
    assert.match(status.stdout, /role: review \| high-stakes/);
    assert.equal(status.stdout.includes("Worker roles"), args.length === 1);
  }
  for (const compact of [report, json(f.call("result", report.jobId))]) {
    assert.equal(isC2Report(compact), true);
    assert.ok(!("role" in compact) && !("highStakes" in compact));
  }
});

test("every follow-up selector, fork and roundtable seat refuses fresh role flags before lookup", () => {
  const f = fixture();
  const cases = [
    [["--to", "Ada"], ["--role", "implement"]], [["--thread", "thread-1"], ["--high-stakes"]],
    [["--continue", "task-1"], ["--role", "implement"]], [["--resume"], ["--high-stakes"]],
    [["--resume-last"], ["--role", "implement"]], [["--fork"], ["--high-stakes"]],
    [["--roundtable", "rt-test-room", "--persona", "critic"], ["--role", "implement"]]
  ];
  for (const [selector, flag] of cases) {
    const result = call(f, ["task", ...selector, ...flag], "Continue.");
    assert.equal(result.status, 1);
    assert.equal(result.stderr.trim(), freshError);
  }
  assert.equal(fs.existsSync(path.join(f.dir, "fake-codex-state.json")), false);
});

for (const [command, flags, stdin] of [["review", ["--role", "review"], false], ["adversarial-review", ["--high-stakes"], true]]) {
  test(`${command} refuses role flags in option position before starting a reviewer`, () => {
    const f = fixture("review-ok");
    const message = "review commands do not take --role or --high-stakes; pass --model/--effort to choose the reviewer";
    const result = stdin ? call(f, [command, "--args-stdin"], flags.join(" ")) : call(f, [command, ...flags]);
    assert.equal(result.status, 1);
    assert.equal(result.stderr.trim(), message);
    assert.equal(fs.existsSync(path.join(f.dir, "fake-codex-state.json")), false);
    if (command === "adversarial-review") {
      fs.writeFileSync(path.join(f.repo, "fixture.txt"), "Reviewable content\n");
      const literal = call(f, [command, "--wait", "--json", "--", "--high-stakes"]);
      assert.equal(literal.status, 0, literal.stderr);
      assert.match(f.state().lastTurnStart.prompt, /--high-stakes/);
    }
  });
}

test("role and high-stakes task flags reject duplicates and high-stakes takes only the bare form", () => {
  const f = fixture();
  for (const [flags, message] of [
    [["--high-stakes", "--high-stakes"], "Pass --high-stakes only once."],
    [["--role", "nonexistent", "--role=implement"], "Pass --role only once."],
    [["--high-stakes=false", "--effort", "low"], "Pass --high-stakes as a bare flag."]
  ]) {
    const result = call(f, ["task", ...flags], "Check the fixture.");
    assert.equal(result.status, 1);
    assert.equal(result.stderr.trim(), message);
  }
  assert.equal(fs.existsSync(path.join(f.dir, "fake-codex-state.json")), false);
  assert.equal(json(f.call("status", "--json")).latestFinished, null);
});

test("setup saves role overrides and every catalog reports the effective table with relative agy discovery", () => {
  const f = fixture();
  // Only --cwd contains the relative ACP executable. Discovery never runs it.
  fs.writeFileSync(path.join(f.dir, "local-agy"), "#!/bin/sh\nexit 99\n", { mode: 0o755 });
  f.env.FUGATO_ANTIGRAVITY_BIN = "./local-agy";
  const saved = json(f.call("setup", "--cwd", f.dir, "--role-model", "implement=custom-worker:medium", "--role-model", "debug=custom-debug", "--json"));
  assert.equal(saved.roles.gemini.installed, true);
  assert.equal(saved.roles.gemini.executable, path.join(f.dir, "local-agy"));
  assert.deepEqual(role(saved.roles, "implement"), { id: "implement", backend: "codex", model: "custom-worker", effort: "medium", source: "saved" });
  assert.equal(role(saved.roles, "debug").model, "custom-debug");
  const status = json(f.call("status", "--cwd", f.dir, "--json"));
  assert.deepEqual(status.roles, saved.roles);
  for (const key of ["config", "running", "latestFinished", "recent"]) assert.ok(key in status);
  fs.writeFileSync(path.join(f.env.CODEX_COMPANION_HOME, "models_cache.json"), JSON.stringify({ models: [{ slug: "custom-worker" }] }));
  f.env.CODEX_COMPANION_BIN = path.join(f.dir, "missing-codex");
  const models = json(f.call("models", "--cwd", f.dir, "--json"));
  assert.deepEqual(models.roles, saved.roles);
  assert.ok(models.tiers.strong && models.tiers.routine && Array.isArray(models.models[0].inUse));
});

test("high-stakes rooms use Astra for each persona except explicit room model overrides", () => {
  const f = fixture();
  personaModelsSetup({ env: f.env, models: ["critic=saved-critic:low"] });
  const room = json(call(f, ["roundtable", "start", "--cwd", f.dir, "--intensity", "full", "--high-stakes",
    "--persona-model", "improver=room-model:medium", "--json"], "Check a high-stakes change."));
  assert.equal(room.members.length, 6);
  for (const seat of room.members) assert.equal(seat.model, seat.persona === "improver" ? "room-model" : "gpt-6.2-astra");
  assert.equal(room.members.find(seat => seat.persona === "critic").effort, "low");
  assert.equal(room.members.find(seat => seat.persona === "improver").effort, "medium");
});

test("setup and roundtable status show the standard Codex seat for every Claude-backed persona role", () => {
  const f = fixture();
  const ids = new Set(Object.values(PERSONAS).map(persona => persona.role));
  roleModelsSetup({ env: f.env, models: [...ids].map(id => `${id}=claude`) });
  const setup = json(f.call("setup", "--json")), status = json(f.call("roundtable", "status", "--json"));
  const room = json(call(f, ["roundtable", "start", "--cwd", f.dir, "--roles", PERSONA_IDS.join(","), "--json"], "Review the fixture."));
  assert.deepEqual(status.personaModels, setup.personaModels);
  for (const { persona, model, effort } of resolveRoster({ roles: PERSONA_IDS })) {
    const seat = room.members.find(member => member.persona === persona);
    assert.deepEqual([seat.backend, seat.model, seat.effort], ["codex", model, effort]);
    assert.deepEqual(setup.personaModels[persona], {
      model: { value: model, source: "fallback" }, effort: { value: effort, source: "built-in" }
    });
  }
  const override = personaModelsSetup({ env: f.env, models: ["critic=custom:low"], dryRun: true });
  assert.deepEqual(override.personaModels.critic, {
    model: { value: "custom", source: "saved" }, effort: { value: "low", source: "saved" }
  });
});

test("role, persona and room mappings prefer whole catalog slugs before parsing a colon effort", () => {
  const f = fixture(), home = f.env.CODEX_COMPANION_HOME, fetchedAt = new Date().toISOString();
  fs.mkdirSync(path.join(home, "duet"), { recursive: true });
  fs.writeFileSync(path.join(home, "models_cache.json"), JSON.stringify({
    fetched_at: fetchedAt, models: [{ slug: "vendor" }, { slug: "vendor:v1", supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }] }]
  }));
  fs.writeFileSync(path.join(home, "duet", "models-snapshot.json"), JSON.stringify({
    version: 1, source: "app-server", fetchedAt, models: [{ slug: "vendor:high", visibility: "hide" }]
  }));
  const settings = ["vendor:v1", "vendor:high", "vendor:v1:low", "vendor@high"];
  const expected = [["vendor:v1", "high"], ["vendor:high", "medium"], ["vendor:v1", "low"], ["vendor", "high"]];
  const roles = ["implement", "review", "verify", "debug"];
  const { table } = roleModelsSetup({ env: f.env, models: roles.map((id, i) => id + "=" + settings[i]) });
  assert.deepEqual(roles.map(id => [role(table, id).model, role(table, id).effort]), expected);
  for (const setting of ["vendor:v1:medium", "vendor:v1@medium"]) {
    assert.throws(() => roleModelsSetup({ env: f.env, models: ["scan=" + setting] }), /effort.*vendor:v1.*low/);
  }
  assert.throws(() => personaModelsSetup({ env: f.env, models: ["critic=vendor:unknown@"] }), /vendor:unknown is not listed/);
  const ids = ["improver", "conjecturer", "critic", "steward"];
  const mappings = ids.map((id, i) => id + "=" + settings[i]);
  const { personaModels } = personaModelsSetup({ env: f.env, models: mappings, dryRun: true });
  assert.deepEqual(ids.map(id => [personaModels[id].model.value, personaModels[id].effort.value]), expected);
  const room = json(call(f, ["roundtable", "start", "--cwd", f.dir, "--roles", ids.join(","),
    ...mappings.flatMap(value => ["--persona-model", value]), "--json"], "Review the fixture."));
  assert.deepEqual(room.members.map(row => [row.model, row.effort]), expected);
});

test("offline role, persona and room mappings explain and accept explicit colon slugs", () => {
  const f = fixture();
  const start = value => call(f, ["roundtable", "start", "--cwd", f.dir, "--roles", "critic", "--persona-model", value, "--json"], "Review.");
  for (const [setup, id] of [[roleModelsSetup, "implement"], [personaModelsSetup, "critic"]]) {
    assert.throws(() => setup({ env: f.env, models: [id + "=vendor:v1"] }), /vendor:v1@/);
  }
  const invalid = start("critic=vendor:v1");
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /Invalid persona effort\..*vendor:v1@/);
  for (const [setting, model, effort] of [["vendor:low@", "vendor:low", "high"], ["vendor:v1@low", "vendor:v1", "low"], ["vendor:low", "vendor", "low"]]) {
    const { table } = roleModelsSetup({ env: f.env, models: ["implement=" + setting], dryRun: true });
    const row = role(table, "implement");
    const { critic } = personaModelsSetup({ env: f.env, models: ["critic=" + setting], dryRun: true }).personaModels;
    const [seat] = json(start("critic=" + setting)).members;
    for (const pair of [[row.model, row.effort], [critic.model.value, critic.effort.value], [seat.model, seat.effort]]) {
      assert.deepEqual(pair, [model, effort]);
    }
  }
});

test("permission hook accepts fresh role flags and declines invalid combinations", () => {
  const f = fixture();
  const env = { ...f.env, PATH: path.dirname(launcher) };
  const approved = flags => approveDuet({ hook_event_name: "PreToolUse", tool_name: "Bash", permission_mode: "default",
    session_id: f.env.CODEX_COMPANION_SESSION_ID, tool_use_id: "tool-a", cwd: f.repo, tool_input: { command: "fugato task " + flags } }, env)
    .hookSpecificOutput?.permissionDecision === "allow";
  for (const flags of ["--role implement --effort medium", "--role=debug --high-stakes", "--high-stakes",
    "--role implement --model spark"]) assert.ok(approved(flags), flags);
  for (const flags of ["--role unknown", "--role debug --to Ada", "--high-stakes --effort high", "--high-stakes --model spark",
    "--backend antigravity --role read --model gemini-4-neon", "--backend antigravity --high-stakes",
    "--role implement --model gemini-4-neon", "--backend antigravity --role read --model gpt-6.2-sol",
    "--high-stakes=false", "--high-stakes --high-stakes", "--role debug --role implement",
    "--role review --roundtable rt-test-room --persona critic"]) assert.equal(approved(flags), false, flags);
});

test("permission hook resolves saved role backends using the task workspace and its installed executable", () => {
  const f = fixture();
  const withAgy = path.join(f.repo, "with-agy");
  fs.mkdirSync(withAgy);
  fs.writeFileSync(path.join(withAgy, "agy"), "#!/bin/sh\nexit 99\n", { mode: 0o755 });
  const env = { ...f.env, PATH: path.dirname(launcher), FUGATO_ANTIGRAVITY_BIN: "./agy" };
  const approved = flags => approveDuet({
    hook_event_name: "PreToolUse", tool_name: "Bash", permission_mode: "default",
    session_id: f.env.CODEX_COMPANION_SESSION_ID, tool_use_id: "tool-a", cwd: f.repo,
    tool_input: { command: "fugato task " + flags }
  }, env).hookSpecificOutput?.permissionDecision === "allow";
  roleModelsSetup({ env: f.env, models: ["implement=gemini-4-neon", "read=gpt-6.2-sol"] });
  assert.equal(approved("--role implement --cwd with-agy"), false);
  assert.equal(approved("--role implement --model gpt-6.2-sol --cwd with-agy"), false);
  assert.equal(approved("--role implement"), true, "Codex fallback applies in the workspace without agy");
  assert.equal(approved("--role read --cwd with-agy"), true, "The saved Codex model applies to a built-in Gemini role");
  assert.equal(approved("--role read --backend antigravity --cwd with-agy"), false);
});

test("Claude role overrides render across setup, models and SessionStart, block CLI task dispatch and reset cleanly", () => {
  const f = fixture("review-ok");
  const configured = roleModelsSetup({ env: f.env, cwd: f.repo, models: ["verify=claude"] });
  const row = role(configured.table, "verify");
  assert.deepEqual(row, { id: "verify", backend: "claude", model: "inherit", effort: null, source: "saved" });
  assert.equal(backendForModel("claude"), "claude");
  assert.match(formatRoleSummary(configured.table), /verify claude\/inherit/);
  assert.match(renderRoleTable(configured.table), /verify \| claude \| inherit \|  \| saved/);
  assert.match(renderModels({
    source: "fixture", fetchedAt: null, droppedInvalid: 0, models: [],
    tiers: { strong: { value: "gpt-6-astra", source: "built-in" }, effort: { value: "xhigh", source: "built-in" }, routine: { value: "gpt-6.1-sol", source: "built-in" } },
    roles: configured.table
  }), /Claude role rows: verify claude\/inherit/);
  assert.throws(() => expandRole(configured.table, { role: "verify" }), /Claude subagent with the Agent tool.*no DUET header/);

  const refused = f.call("task", "--role", "verify", "Do not dispatch this fixture.");
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /Claude subagent with the Agent tool.*no DUET header/);

  const session = run(process.execPath, [hook, "SessionStart"], {
    cwd: f.repo, env: f.env, input: JSON.stringify({ session_id: f.env.CODEX_COMPANION_SESSION_ID, cwd: f.repo, source: "startup" })
  });
  assert.equal(session.status, 0, session.stderr);
  assert.match(JSON.parse(session.stdout).hookSpecificOutput.additionalContext, /Worker roles: .*verify claude\/inherit/);

  const reset = roleModelsSetup({ env: f.env, cwd: f.repo, models: ["verify=default"] });
  assert.deepEqual(role(reset.table, "verify"), {
    id: "verify", backend: "codex", model: "gpt-6.2-astra", effort: "xhigh", source: "built-in"
  });
});

test("pair and duel disclose roleless Codex fallbacks for Claude-backed roles before dispatch", () => {
  const f = fixture("task-ok");
  const settings = { implement: ["gpt-6.2-sol", "high"], verify: ["gpt-6.2-astra", "xhigh"], architect: ["gpt-6.2-astra", "xhigh"] };
  const configured = roleModelsSetup({ env: f.env, cwd: f.repo, models: Object.keys(settings).map(id => id + "=claude") });
  for (const [id, [model, effort]] of Object.entries(settings)) {
    assert.throws(() => expandRole(configured.table, { role: id, model, effort }), /Claude subagent/);
  }
  const read = file => fs.readFileSync(new URL("../plugins/codex/" + file, import.meta.url), "utf8");
  for (const mode of ["pair", "duel"]) {
    const result = f.call(mode, "status", "--for-command");
    assert.equal(result.status, 0, result.stderr);
    for (const [id, [model, effort]] of Object.entries(settings)) {
      const example = `${id} (claude) → --model ${model} --effort ${effort}`;
      assert.equal(result.stdout.includes(example), mode !== "pair" || id !== "architect", result.stdout);
    }
    for (const file of [`commands/${mode}.md`, `prompts/protocol/${mode}.md`, "prompts/protocol/core.md"]) {
      const text = read(file);
      assert.match(text, /Claude.*Codex fallback.*--model.*--effort.*(?:omit|without).*--role/i, file);
      assert.match(text, /(?:tell the user|announce|report).*fallback/i, file);
    }
  }
  const flags = f.call("duel", "status", "--for-command").stdout.match(/verify \(claude\) → (--model \S+ --effort \w+)/)[1].split(" ");
  const report = direct(call(f, ["task", ...flags, "--sandbox", "read-only"], "Verify the fixture."));
  assert.equal(report.status, "completed");
  const turn = f.state().lastTurnStart;
  assert.deepEqual([turn.model, turn.effort, turn.sandboxPolicy.type], [...settings.verify, "readOnly"]);
});
