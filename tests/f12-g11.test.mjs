import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { makeTempDir, initGitRepo, run } from "./helpers.mjs";
import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { backendForModel, expandRole } from "../plugins/codex/scripts/lib/roles.mjs";
import { effectiveRoleTable } from "../plugins/codex/scripts/lib/setup-config.mjs";
import { formatRoleSummary, isModeCommandPrompt } from "../plugins/codex/scripts/lib/ultra-codex-mode.mjs";
import { renderRoleTable } from "../plugins/codex/scripts/lib/render.mjs";
import { renderModels } from "../plugins/codex/scripts/lib/models.mjs";

const companion = fileURLToPath(new URL("../plugins/codex/scripts/codex-companion.mjs", import.meta.url));
const lifecycle = fileURLToPath(new URL("../plugins/codex/scripts/session-lifecycle-hook.mjs", import.meta.url));
const SESSION = "f12-g11-session";

function fixture() {
  const dir = makeTempDir("f12-g11-");
  const repo = path.join(dir, "repo");
  fs.mkdirSync(repo);
  initGitRepo(repo);
  installFakeCodex(dir, "review-ok");
  const env = { ...buildEnv(dir), CODEX_COMPANION_HOME: path.join(dir, "isolated"), CODEX_COMPANION_SESSION_ID: SESSION };
  const call = (...args) => run(process.execPath, [companion, ...args], { cwd: repo, env });
  return { dir, repo, env, call };
}

function json(result) {
  assert.equal(result.status, 0, result.stderr + result.stdout);
  return JSON.parse(result.stdout);
}

test("ultra prompt recognition accepts primary and legacy command names", () => {
  assert.equal(isModeCommandPrompt("/fugato:ultra task"), true);
  assert.equal(isModeCommandPrompt("/fugato:ultra-codex task"), true);
  assert.equal(isModeCommandPrompt(" /ultra status"), true);
  assert.equal(isModeCommandPrompt("/fugato:ultrasonic task"), false);
});

test("ultra CLI and ultra-codex alias share mode state and output semantics", () => {
  const f = fixture();
  const primary = json(f.call("ultra", "on", "--quick", "--max-workers", "3", "--json"));
  const alias = json(f.call("ultra-codex", "status", "--json"));
  assert.deepEqual(alias.activeMode, primary.activeMode);
  assert.equal(alias.modeName, "ultra");
  const off = json(f.call("ultra-codex", "off", "--json"));
  assert.equal(off.wasOn, true);
  const primaryAgain = json(f.call("ultra", "status", "--json"));
  assert.equal(primaryAgain.mode, "off");
});

test("Claude role overrides are shown by setup, status and SessionStart and reset cleanly", () => {
  const f = fixture();
  const configured = json(f.call("setup", "--role-model", "verify=claude", "--json"));
  const row = configured.roles.roles.find(item => item.id === "verify");
  assert.deepEqual(row, { id: "verify", backend: "claude", model: "inherit", effort: null, source: "saved" });
  assert.equal(backendForModel("claude"), "claude");
  assert.match(formatRoleSummary(configured.roles), /verify claude\/inherit/);
  assert.match(renderRoleTable(configured.roles), /verify \| claude \| inherit \|  \| saved/);
  assert.match(renderModels({ source: "fixture", fetchedAt: null, droppedInvalid: 0, models: [], tiers: {
    strong: { value: "gpt-6-astra", source: "built-in" }, effort: { value: "xhigh", source: "built-in" }, routine: { value: "gpt-6.1-sol", source: "built-in" }
  }, roles: configured.roles }), /Claude role rows: verify claude\/inherit/);
  assert.throws(() => expandRole(configured.roles, { role: "verify" }), /Claude subagent with the Agent tool.*no DUET header/);
  const refused = f.call("task", "--role", "verify", "Do not dispatch this fixture.");
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /Claude subagent with the Agent tool.*no DUET header/);

  const status = json(f.call("status", "--json"));
  assert.deepEqual(status.roles.roles.find(item => item.id === "verify"), row);
  const statusText = f.call("status");
  assert.equal(statusText.status, 0, statusText.stderr);
  assert.match(statusText.stdout, /verify \| claude \| inherit \|  \| saved/);
  const modeStatus = f.call("ultra", "status");
  assert.equal(modeStatus.status, 0, modeStatus.stderr);
  assert.match(modeStatus.stdout, /verify claude\/inherit/);
  const session = run(process.execPath, [lifecycle, "SessionStart"], {
    cwd: f.repo,
    env: f.env,
    input: JSON.stringify({ session_id: SESSION, cwd: f.repo, source: "startup" })
  });
  assert.equal(session.status, 0, session.stderr);
  assert.match(JSON.parse(session.stdout).hookSpecificOutput.additionalContext, /Worker roles: .*verify claude\/inherit/);

  const reset = json(f.call("setup", "--role-model", "verify=default", "--json"));
  assert.deepEqual(reset.roles.roles.find(item => item.id === "verify"), {
    id: "verify", backend: "codex", model: "gpt-6.2-astra", effort: "xhigh", source: "built-in"
  });
});

test("roundtable seats whose role is configured for Claude keep the built-in Codex model", () => {
  const f = fixture();
  json(f.call("setup", "--role-model", "verify=claude", "--json"));
  const started = run(process.execPath, [companion, "roundtable", "start", "--roles", "critic", "--json"], {
    cwd: f.repo, env: f.env, input: "Check the fixture."
  });
  const room = json(started);
  const critic = room.members.find(member => member.persona === "critic");
  assert.equal(critic.backend, "codex");
  assert.equal(critic.model, "gpt-6.2-astra");
  assert.doesNotMatch(critic.header, /inherit/);
});
