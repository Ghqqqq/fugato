import "./test-environment.mjs";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { makeTempDir } from "./helpers.mjs";
import { approveDuet } from "../plugins/codex/scripts/duet-permission-hook.mjs";

const fugatoLauncher = fs.realpathSync(fileURLToPath(new URL("../plugins/codex/bin/fugato", import.meta.url)));
const duetLauncher = fs.realpathSync(fileURLToPath(new URL("../plugins/codex/bin/duet", import.meta.url)));
const quotedFugato = `'${fugatoLauncher.replace(/'/g, `'"'"'`)}'`;
const quotedDuet = `'${duetLauncher.replace(/'/g, `'"'"'`)}'`;

const hookInput = command => ({
  hook_event_name: "PreToolUse",
  tool_name: "Bash",
  permission_mode: "default",
  session_id: "session-doctor",
  tool_use_id: "tool-doctor",
  cwd: process.cwd(),
  tool_input: { command }
});

function fixtureEnv() {
  const root = makeTempDir("doctor-perm-");
  const home = path.join(root, "isolated");
  fs.mkdirSync(home, { recursive: true });
  return {
    ...process.env,
    HOME: root,
    USERPROFILE: root,
    CLAUDE_CONFIG_DIR: path.join(root, ".claude"),
    CODEX_COMPANION_HOME: home,
    PATH: path.dirname(process.execPath)
  };
}

test("permission hook allows read-only fugato doctor commands and binds session literally", () => {
  const env = fixtureEnv();
  const allowed = [
    ["fugato doctor", `${quotedFugato} 'doctor' '--session' 'session-doctor'`],
    ["fugato doctor --json --offline --cwd '/tmp/a b'", `${quotedFugato} 'doctor' '--json' '--offline' '--cwd' '/tmp/a b' '--session' 'session-doctor'`],
    ["duet doctor --json", `${quotedDuet} 'doctor' '--json' '--session' 'session-doctor'`],
    [`${fugatoLauncher} doctor --json`, `${quotedFugato} 'doctor' '--json' '--session' 'session-doctor'`]
  ];
  for (const [command, expected] of allowed) {
    const output = approveDuet(hookInput(command), env).hookSpecificOutput;
    assert.equal(output?.permissionDecision, "allow", command);
    assert.equal(output.updatedInput.command, expected, command);
    assert.equal(output.updatedInput.command.includes("--tool-use-id"), false);
  }
  const rewrite = approveDuet(hookInput("fugato doctor --offline --json"), env).hookSpecificOutput.updatedInput.command;
  const second = approveDuet(hookInput(rewrite), env).hookSpecificOutput;
  assert.equal(second?.permissionDecision, "allow");
  assert.equal(second.updatedInput.command, rewrite);
});

test("permission hook rejects malformed or invalid fugato doctor flags", () => {
  const env = fixtureEnv();
  for (const command of [
    "fugato doctor extra",
    "fugato doctor --fix",
    "fugato doctor --args-stdin",
    "fugato doctor --json --json",
    "fugato doctor --offline=maybe",
    "fugato doctor --session other-session",
    "fugato doctor --help --json"
  ]) {
    assert.deepEqual(approveDuet(hookInput(command), env), {}, command);
  }
});
