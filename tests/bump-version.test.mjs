import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = path.join(ROOT, "scripts", "bump-version.mjs");
const fixtures = [];
const run = (command, args, options) => spawnSync(command, args, { ...options, encoding: "utf8" });
after(() => {
  for (const fixture of fixtures) fs.rmSync(fixture, { recursive: true, force: true });
});

function writeJson(filePath, json) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(json, null, 2)}\n`);
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function makeVersionFixture(version = "1.0.2") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "duet-bump-version-"));
  fixtures.push(root);

  writeJson(path.join(root, "package.json"), {
    name: "@openai/codex-plugin-cc",
    version
  });
  writeJson(path.join(root, "package-lock.json"), {
    name: "@openai/codex-plugin-cc",
    version,
    lockfileVersion: 3,
    packages: {
      "": {
        name: "@openai/codex-plugin-cc",
        version
      }
    }
  });
  writeJson(path.join(root, "plugins", "codex", ".claude-plugin", "plugin.json"), {
    name: "fugato",
    version
  });
  writeJson(path.join(root, "plugins", "codex-live", ".claude-plugin", "plugin.json"), {
    name: "fugato-live",
    version
  });
  writeJson(path.join(root, ".claude-plugin", "marketplace.json"), {
    metadata: {
      version
    },
    plugins: [
      {
        name: "fugato",
        version
      },
      {
        name: "fugato-live",
        version
      }
    ]
  });

  return root;
}

test("bump-version updates every release manifest", () => {
  const root = makeVersionFixture();

  const result = run(process.execPath, [SCRIPT, "--root", root, "1.2.3"], {
    cwd: ROOT
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(readJson(path.join(root, "package.json")).version, "1.2.3");
  assert.equal(readJson(path.join(root, "package-lock.json")).version, "1.2.3");
  assert.equal(readJson(path.join(root, "package-lock.json")).packages[""].version, "1.2.3");
  assert.equal(readJson(path.join(root, "plugins", "codex", ".claude-plugin", "plugin.json")).version, "1.2.3");
  assert.equal(readJson(path.join(root, "plugins", "codex-live", ".claude-plugin", "plugin.json")).version, "1.2.3");
  assert.equal(readJson(path.join(root, ".claude-plugin", "marketplace.json")).metadata.version, "1.2.3");
  assert.equal(readJson(path.join(root, ".claude-plugin", "marketplace.json")).plugins[0].version, "1.2.3");
  assert.equal(readJson(path.join(root, ".claude-plugin", "marketplace.json")).plugins[1].version, "1.2.3");
});

test("bump-version check mode reports stale metadata and independent fugato-live drift", () => {
  const current = run(process.execPath, [SCRIPT, "--check"], { cwd: ROOT });
  assert.equal(current.status, 0, current.stderr);
  const root = makeVersionFixture();
  writeJson(path.join(root, "package.json"), { name: "@openai/codex-plugin-cc", version: "1.0.3" });
  const result = run(process.execPath, [SCRIPT, "--root", root, "--check"], { cwd: ROOT });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /plugins\/codex\/\.claude-plugin\/plugin\.json version/);
  assert.match(result.stderr, /plugins\/codex-live\/\.claude-plugin\/plugin\.json version/);
  assert.match(result.stderr, /plugins\[fugato-live\]\.version/);
  assert.match(result.stderr, /\.claude-plugin\/marketplace\.json metadata\.version/);
  for (const target of ["manifest", "marketplace"]) {
    const drifted = makeVersionFixture();
    const file = path.join(drifted, target === "manifest" ? "plugins/codex-live/.claude-plugin/plugin.json" : ".claude-plugin/marketplace.json");
    const json = readJson(file);
    if (target === "manifest") json.version = "0.0.0";
    else json.plugins.find(plugin => plugin.name === "fugato-live").version = "0.0.0";
    writeJson(file, json);
    const check = run(process.execPath, [SCRIPT, "--root", drifted, "--check"], { cwd: ROOT });
    assert.notEqual(check.status, 0);
    assert.match(check.stderr, target === "manifest" ? /plugins\/codex-live\// : /plugins\[fugato-live\]/);
  }
});

test("bump-version locates marketplace plugins by name", () => {
  const root = makeVersionFixture();
  const file = path.join(root, ".claude-plugin/marketplace.json");
  const json = readJson(file);
  json.plugins.reverse();
  json.plugins.unshift({ name: "unrelated", version: "9.0.0" });
  writeJson(file, json);
  const result = run(process.execPath, [SCRIPT, "--root", root, "1.2.3"], { cwd: ROOT });
  assert.equal(result.status, 0, result.stderr);
  const plugins = readJson(file).plugins;
  assert.equal(plugins.find(plugin => plugin.name === "unrelated").version, "9.0.0");
  for (const name of ["fugato", "fugato-live"]) {
    assert.equal(plugins.find(plugin => plugin.name === name).version, "1.2.3");
  }
  const check = run(process.execPath, [SCRIPT, "--root", root, "--check"], { cwd: ROOT });
  assert.equal(check.status, 0, check.stderr);
});

test("bump and check modes require valid SemVer identifiers", () => {
  for (const [version, args] of [["1.2.3-01", ["1.2.3-01"]], ["1.2.3+", ["--check"]]]) {
    const root = makeVersionFixture(version);
    const result = run(process.execPath, [SCRIPT, "--root", root, ...args], { cwd: ROOT });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Expected a SemVer version/, version);
  }
  const root = makeVersionFixture(), valid = "1.2.3-alpha.0.01a-x+001.build-2";
  for (const args of [[valid], ["--check", valid]]) {
    const result = run(process.execPath, [SCRIPT, "--root", root, ...args], { cwd: ROOT });
    assert.equal(result.status, 0, result.stderr);
  }
});

test("a malformed release target leaves every manifest untouched", () => {
  const manifests = ["package.json", "package-lock.json", "plugins/codex/.claude-plugin/plugin.json",
    "plugins/codex-live/.claude-plugin/plugin.json", ".claude-plugin/marketplace.json"];
  const root = makeVersionFixture(), target = path.join(root, ".claude-plugin/marketplace.json");
  const malformed = readJson(target);
  malformed.plugins.pop();
  writeJson(target, malformed);
  const files = manifests.map(name => path.join(root, name));
  for (const manifest of files) fs.utimesSync(manifest, 1, 1);
  const snapshot = () => files.map(manifest => [fs.readFileSync(manifest, "utf8"), fs.statSync(manifest).mtimeMs]);
  const before = snapshot();
  const result = run(process.execPath, [SCRIPT, "--root", root, "1.2.3"], { cwd: ROOT });
  assert.equal(result.status, 1);
  assert.deepEqual(snapshot(), before);
});
