import "./test-environment.mjs";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { makeTempDir, initGitRepo, run } from "./helpers.mjs";
import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PLUGIN_ROOT = path.join(ROOT, "plugins", "codex");

function read(relativePath) {
  return fs.readFileSync(path.join(PLUGIN_ROOT, relativePath), "utf8");
}

test("hooks keep session-end cleanup and stop gating enabled", () => {
  const { hooks } = JSON.parse(read("hooks/hooks.json"));
  const commands = event => hooks[event].filter(group => !group.matcher)
    .flatMap(group => group.hooks.filter(hook => hook.type === "command").map(hook => hook.command));
  for (const event of ["SessionStart", "SessionEnd"]) {
    assert.deepEqual(commands(event), ['node "${CLAUDE_PLUGIN_ROOT}/scripts/session-lifecycle-hook.mjs" ' + event], event);
  }
  const stop = commands("Stop");
  assert.deepEqual(stop, ['node "${CLAUDE_PLUGIN_ROOT}/scripts/stop-review-gate-hook.mjs"'], "Stop");

  const repo = makeTempDir(), bin = makeTempDir();
  initGitRepo(repo);
  installFakeCodex(bin);
  const env = { ...buildEnv(bin), CODEX_COMPANION_HOME: path.join(bin, "isolated"), CLAUDE_PLUGIN_ROOT: PLUGIN_ROOT };
  for (const enabled of [true, false]) {
    const flag = enabled ? "--enable-review-gate" : "--disable-review-gate";
    const setup = run(process.execPath, [path.join(PLUGIN_ROOT, "scripts/codex-companion.mjs"), "setup", flag, "--json"], { cwd: repo, env });
    assert.equal(setup.status, 0, setup.stderr);
    assert.equal(JSON.parse(setup.stdout).reviewGateEnabled, enabled);
    const result = run("sh", ["-c", stop[0]], { cwd: repo, env, input: JSON.stringify({ cwd: repo }) });
    assert.equal(result.status, 0, result.stderr);
    if (enabled) assert.match(JSON.parse(result.stdout).systemMessage, /Skipping Codex stop-time review: no workspace changes/);
    else assert.equal(result.stdout, "");
    assert.equal(result.stderr, "");
  }
});

test("fugato and duet share state through PATH symlinks, forward stdin and preserve exit codes", () => {
  const dir = makeTempDir("duet14-a-"), repo = path.join(dir, "repo");
  fs.mkdirSync(repo); initGitRepo(repo); installFakeCodex(dir);
  fs.symlinkSync(path.join(PLUGIN_ROOT, "bin", "fugato"), path.join(dir, "fugato"));
  fs.symlinkSync(path.join(PLUGIN_ROOT, "bin", "duet"), path.join(dir, "duet"));
  const env = { ...buildEnv(dir), CODEX_COMPANION: undefined, CODEX_COMPANION_SESSION_ID: undefined, CODEX_COMPANION_HOME: path.join(dir, "isolated") };
  env.PATH = `${dir}${path.delimiter}${env.PATH}`;
  const result = run("fugato", ["task", "--cwd", repo], { cwd: dir, env, input: "Review this synthetic fixture. $(literal) `literal`\n" });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /^Fugato: no Claude session id;/);
  const report = JSON.parse(result.stdout.trim().split("\n").at(-1));
  assert.equal(report.status, "completed");
  const stored = run("duet", ["result", report.worker, "--cwd", repo, "--json"], { cwd: dir, env });
  assert.equal(stored.status, 0, stored.stderr);
  assert.equal(run("fugato", ["result", report.worker, "--cwd", repo, "--json"], { cwd: dir, env }).stdout, stored.stdout);
  assert.equal(JSON.parse(stored.stdout).storedJob.sessionId, null);
  const state = JSON.parse(fs.readFileSync(path.join(dir, "fake-codex-state.json")));
  assert.ok(state.lastTurnStart.prompt.startsWith("Review this synthetic fixture. $(literal) `literal`"));
  assert.equal(state.threads.length, 1);
  const failed = run("fugato", ["task", "--cwd", repo, "--sandbox", "invalid"], { env, input: "Must not start." });
  assert.equal(failed.status, 1);
  assert.equal(JSON.parse(failed.stdout).status, "error");
  const legacyFailed = run("duet", ["task", "--cwd", repo, "--sandbox", "invalid"], { env, input: "Must not start." });
  assert.equal(legacyFailed.status, failed.status);
  assert.equal(legacyFailed.stdout, failed.stdout);
  assert.equal(legacyFailed.stderr, failed.stderr);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "fake-codex-state.json"))).nextTurnId, state.nextTurnId);
});
