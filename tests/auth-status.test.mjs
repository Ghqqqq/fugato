import test from "node:test";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { makeTempDir, run } from "./helpers.mjs";
import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { classifyRuntimeError } from "../plugins/codex/scripts/lib/runtime-errors.mjs";
import { codexRuntimeDiagnostic } from "../plugins/codex/scripts/lib/codex-home.mjs";

const script = fileURLToPath(new URL("../plugins/codex/scripts/codex-companion.mjs", import.meta.url));

test("setup classifies transport failure classes as unreachable without suggesting login", () => {
  for (const [message, reason] of [
    ["workspace routing discovery timed out", "timeout"],
    ["connect EPERM /tmp/runtime.sock", "sandbox-or-permission"],
    ["connect ECONNREFUSED", "socket"],
    ["getaddrinfo ENOTFOUND api.example.test", "network"]
  ]) {
    assert.deepEqual(classifyRuntimeError(new Error(message)), { status: "unreachable", reason, detail: message });
  }
  const bin = makeTempDir();
  installFakeCodex(bin, "auth-error:workspace routing discovery timed out");
  const result = run(process.execPath, [script, "setup", "--json"], { env: buildEnv(bin) });
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.ready, false);
  assert.equal(report.auth.status, "unreachable");
  assert.equal(report.auth.reason, "timeout");
});

test("confirmed logout still prints isolated login, unknown runtime errors do not", () => {
  const bin = makeTempDir();
  installFakeCodex(bin, "logged-out");
  const result = run(process.execPath, [script, "setup", "--json"], { env: buildEnv(bin) });
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.auth.status, "unauthenticated");
  assert.equal(classifyRuntimeError(new Error("config/read failed")).status, "unknown");
  assert.equal(classifyRuntimeError(new Error("authentication expired")).status, "unauthenticated");
});

test("setup reports an invokable fugato when CODEX_COMPANION is unset", () => {
  const bin = makeTempDir("duet14-a-"); installFakeCodex(bin);
  const duet = fileURLToPath(new URL("../plugins/codex/bin/fugato", import.meta.url));
  fs.symlinkSync(duet, path.join(bin, "fugato"));
  const env = { ...buildEnv(bin), CODEX_COMPANION_HOME: path.join(bin, "isolated"), CODEX_COMPANION: undefined };
  const result = run(process.execPath, [script, "setup", "--json"], { cwd: bin, env });
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.ready, true);
  assert.deepEqual(report.invocation, { duet: { available: true, path: path.join(bin, "fugato") }, companionEnv: { set: false, path: null } });
  assert.equal(report.codex.source, "PATH");
  assert.equal(report.codex.executable, path.join(bin, "codex"));
});

test("setup and codexRuntimeDiagnostic identify broken pins and desktop-managed runtimes", () => {
  const bin = makeTempDir("duet14-a-"); installFakeCodex(bin);
  const home = path.join(bin, "isolated"), missing = path.join(bin, "missing-codex");
  fs.mkdirSync(home);
  fs.writeFileSync(path.join(home, "runtime.json"), JSON.stringify({ codexBinary: missing }));
  const env = { ...buildEnv(bin), CODEX_COMPANION_HOME: home };
  for (const source of ["runtime.json", "CODEX_COMPANION_BIN"]) {
    if (source === "CODEX_COMPANION_BIN") env.CODEX_COMPANION_BIN = path.join(bin, "missing-env-codex");
    const diagnostic = codexRuntimeDiagnostic(bin, { available: false }, env);
    assert.equal(diagnostic.source, source);
    assert.equal(diagnostic.executable, env.CODEX_COMPANION_BIN || missing);
    assert.deepEqual(diagnostic.pathCodex, { path: path.join(bin, "codex"), available: true });
  }
  delete env.CODEX_COMPANION_BIN;
  // Without a pin, an unavailable PATH runtime gets repair guidance for that executable.
  const unpinned = { ...env, CODEX_COMPANION_HOME: path.join(bin, "unpinned-home") };
  fs.mkdirSync(unpinned.CODEX_COMPANION_HOME);
  assert.equal(codexRuntimeDiagnostic(bin, { available: false }, unpinned).guidance,
    `Selected executable ${path.join(bin, "codex")} (source: PATH) is unavailable. Repair or replace ${path.join(bin, "codex")}, or change PATH to select a working Codex runtime.`);
  fs.rmSync(path.join(home, "runtime.json"));
  const restored = codexRuntimeDiagnostic(bin, { available: true }, env);
  assert.equal(restored.source, "PATH");
  assert.equal(restored.executable, path.join(bin, "codex"));

  let checkedCliWarning = false;
  for (const location of [".codex/plugins/.plugin-appserver/codex-cli/bin/codex", "ChatGPT.app/Contents/Resources/codex-cli/codex", "stable/codex"]) {
    const executable = path.join(bin, location), managed = !location.startsWith("stable/");
    fs.mkdirSync(path.dirname(executable), { recursive: true });
    fs.copyFileSync(path.join(bin, "codex"), executable);
    const pin = JSON.stringify({ codexBinary: executable });
    fs.writeFileSync(path.join(home, "runtime.json"), pin);
    const pinned = codexRuntimeDiagnostic(bin, { available: true }, env);
    assert.equal(pinned.source, "runtime.json");
    assert.equal(pinned.warning?.code ?? null, managed ? "desktop_managed_codex_runtime" : null);
    if (managed && !checkedCliWarning) {
      checkedCliWarning = true;
      const setup = run(process.execPath, [script, "setup", "--json"], { cwd: bin, env });
      assert.equal(setup.status, 0, setup.stderr);
      const report = JSON.parse(setup.stdout);
      assert.equal(report.ready, true);
      assert.equal(report.codex.warning?.code, "desktop_managed_codex_runtime");
      assert.ok(report.nextSteps.includes(report.codex.warning.message));
      assert.equal(fs.readFileSync(path.join(home, "runtime.json"), "utf8"), pin);
    }

    const aliasDir = path.join(bin, `alias-${managed ? location.split("/")[0] : "stable"}`);
    fs.mkdirSync(aliasDir, { recursive: true });
    const alias = path.join(aliasDir, "codex"); fs.symlinkSync(executable, alias);
    for (const source of ["CODEX_COMPANION_BIN", "PATH"]) {
      fs.rmSync(path.join(home, "runtime.json"), { force: true });
      const selected = { ...env, CODEX_COMPANION_BIN: source === "CODEX_COMPANION_BIN" ? alias : "", PATH: `${aliasDir}${path.delimiter}${env.PATH}` };
      const diagnostic = codexRuntimeDiagnostic(bin, { available: true }, selected);
      assert.equal(diagnostic.source, source);
      assert.equal(diagnostic.warning?.code ?? null, managed ? "desktop_managed_codex_runtime" : null);
    }
  }
});
