import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { initGitRepo, linkStaticExecutable, makeTempDir, run } from "./helpers.mjs";
import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { listModels, readModelCache } from "../plugins/codex/scripts/lib/models.mjs";
import { CodexAppServerClient } from "../plugins/codex/scripts/lib/app-server.mjs";
import { roleModelsSetup, workerDefaultsSetup } from "../plugins/codex/scripts/lib/setup-config.mjs";

const plugin = new URL("../plugins/codex/", import.meta.url);
const launcher = fileURLToPath(new URL("bin/duet", plugin));
const fakeModelsCodex = fileURLToPath(new URL("./fixtures/fake-models-codex.cjs", import.meta.url));
const fetchedAt = "2026-10-31T00:00:00Z";
const models = [
  { slug: "fixture-routine", display_name: "Routine", description: "Fast workhorse", visibility: "list", priority: 2,
    supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }], default_reasoning_level: "low", context_window: 128000 },
  { slug: "fixture-strong", display_name: "Strong", description: "Most capable", visibility: "list", priority: 1,
    supported_reasoning_levels: [{ effort: "high" }, { effort: "xhigh" }], default_reasoning_level: "xhigh", context_window: 256000 },
  { slug: "fixture-hidden", display_name: "Hidden", description: "Preview", visibility: "hide", priority: 3,
    supported_reasoning_levels: [{ effort: "ultra" }], default_reasoning_level: "ultra", context_window: 512000 }
];

function fixture({ cache = true, runtime = null, runtimeModels = models } = {}) {
  const dir = makeTempDir("models-"), home = path.join(dir, "isolated");
  fs.mkdirSync(home);
  const env = { ...buildEnv(dir), CODEX_COMPANION_HOME: home, CLAUDE_PLUGIN_DATA: path.join(dir, "data"),
    CODEX_COMPANION_BIN: path.join(dir, runtime ? "codex" : "missing-codex"), CODEX_COMPANION_SESSION_ID: "models-test" };
  const cacheFile = path.join(home, "models_cache.json"), calls = path.join(dir, "calls.jsonl"), pidFile = path.join(dir, "pid");
  const writeCache = (entries = models) => fs.writeFileSync(cacheFile, JSON.stringify({ fetched_at: fetchedAt, identity: { token: "CACHE_SECRET" },
    client_version: "fixture", etag: "PRIVATE_ETAG", models: entries.map(model => ({ ...model, token: "MODEL_SECRET" })) }));
  if (cache) writeCache();
  if (runtime) {
    fs.writeFileSync(path.join(dir, "models-fixture-config.json"), JSON.stringify({
      behavior: runtime, models: runtimeModels, calls, pidFile
    }), "utf8");
    linkStaticExecutable(env.CODEX_COMPANION_BIN, fakeModelsCodex);
  }
  return { dir, home, env, cacheFile, writeCache, calls, pidFile,
    call: (...args) => run(process.execPath, [launcher, ...args], { env, cwd: dir }) };
}
function json(result) {
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.doesNotMatch(result.stdout + result.stderr, /CACHE_SECRET|MODEL_SECRET|RUNTIME_SECRET|PRIVATE_ETAG|identity|token/);
  return JSON.parse(result.stdout);
}

test("models CLI uses the sanitized cache, marks roleless defaults and optionally includes hidden models", () => {
  const f = fixture();
  const defaults = json(f.call("models", "--json"));
  assert.deepEqual(defaults.tiers, {
    strong: { value: "gpt-6-astra", source: "built-in" },
    effort: { value: "xhigh", source: "built-in" },
    routine: { value: "gpt-6.1-sol", source: "built-in" }
  });
  workerDefaultsSetup({ env: f.env, defaultModel: "fixture-strong", defaultEffort: "high", ultraRoutineModel: "fixture-routine" });
  const report = json(f.call("models", "--json"));
  assert.equal(report.source, "cache");
  assert.equal(report.fallbackReason, "unavailable");
  assert.deepEqual(report.models.map(model => model.slug), ["fixture-strong", "fixture-routine"]);
  assert.deepEqual(report.models.map(model => model.inUse), [["default"], ["ultra-routine"]]);
  assert.deepEqual(report.models[0].efforts, ["high", "xhigh"]);
  assert.equal(report.models[0].contextWindow, 256000);
  assert.equal(report.tiers.strong.source, "saved");
  const human = f.call("models");
  assert.equal(human.status, 0, human.stderr);
  assert.match(human.stdout, /fixture-strong.*default/);
  assert.match(human.stdout, /fixture-routine.*ultra-routine/);
  assert.doesNotMatch(human.stdout, /Fugato tiers:/);
  assert.doesNotMatch(human.stdout + human.stderr, /fixture-hidden|SECRET|identity|token/);
  assert.equal(json(f.call("models", "--all", "--json")).models[2].visibility, "hide");
  fs.rmSync(f.cacheFile);
  assert.equal(f.call("models", "--json").status, 1);
});

test("models prefers the paginated app-server catalog and closes its runtime", () => {
  const f = fixture({ runtime: "ok" }); f.writeCache([{ ...models[0], slug: "cache-only" }]);
  const report = json(f.call("models", "--all", "--json"));
  assert.equal(report.source, "app-server");
  assert.equal(Object.hasOwn(report, "fallbackReason"), false);
  assert.deepEqual(report.models.map(model => model.slug), models.map(model => model.slug));
  assert.equal(report.models[0].contextWindow, null);
  const calls = fs.readFileSync(f.calls, "utf8").trim().split("\n").map(JSON.parse).filter(call => call.method === "model/list");
  assert.deepEqual(calls.map(call => call.params.cursor), [null, "second-page"]);
  assert.ok(calls.every(call => call.params.includeHidden));
  assert.throws(() => process.kill(Number(fs.readFileSync(f.pidFile, "utf8")), 0), { code: "ESRCH" });
});

test("cursor loops, errors and a stalled app-server report fallbackReason and clean up", async t => {
  for (const [runtime, expectedReason] of [["loop", "invalid"], ["error", "unavailable"]]) {
    const f = fixture({ runtime });
    const report = await listModels({ env: f.env, cwd: f.dir, timeoutMs: 3000 });
    assert.equal(report.source, "cache", runtime);
    assert.equal(report.fallbackReason, expectedReason, runtime);
    assert.equal(report.models.length, 2);
    assert.doesNotMatch(JSON.stringify(report), /SECRET|identity|token/);
    if (fs.existsSync(f.pidFile)) assert.throws(() => process.kill(Number(fs.readFileSync(f.pidFile, "utf8")), 0), { code: "ESRCH" }, runtime);
  }
  const stalled = fixture();
  let closed = false;
  t.mock.method(CodexAppServerClient, "connect", async () => ({
    request: async () => { throw Object.assign(new Error("timed out"), { code: "ETIMEDOUT" }); },
    close: async () => { closed = true; }
  }));
  const report = await listModels({ env: stalled.env, cwd: stalled.dir, timeoutMs: 3000 });
  assert.equal(report.source, "cache");
  assert.equal(report.fallbackReason, "timeout");
  assert.equal(report.models.length, 2);
  assert.equal(closed, true);
});

test("cache and API catalogs reject unsafe tokens and bound untrusted display fields", async () => {
  const controls = "\u0000\n\u202e", invalid = ["fixture --sandbox danger-full-access", "../fixture", "x".repeat(101), null];
  const hostile = { ...models[0], slug: "fixture-safe", display_name: `display${controls}${"x".repeat(2048)}`,
    description: `description${controls}${"x".repeat(2048)}`, default_reasoning_level: `default${controls}${"x".repeat(2048)}`,
    supported_reasoning_levels: [{ effort: "ultra" }, { effort: "high\n" }, { effort: "x".repeat(65) }] };
  const entries = [hostile, { ...models[0], slug: " SPARK " }, ...invalid.map(slug => ({ ...models[0], slug }))];
  const f = fixture({ runtime: "catalog", runtimeModels: entries });
  fs.writeFileSync(f.cacheFile, JSON.stringify({ fetched_at: "2026-10-31 (\nINJECTED\n)", models: entries }));
  for (const [label, report, expectedSource] of [
    ["cache", readModelCache(f.env), "cache"],
    ["app-server", await listModels({ env: f.env, cwd: f.dir }), "app-server"]
  ]) {
    assert.equal(report.source, expectedSource, label);
    assert.deepEqual(report.models.map(model => model.slug), ["fixture-safe", "gpt-5.3-codex-spark"]);
    assert.equal(report.droppedInvalid, invalid.length);
    assert.equal(report.fetchedAt, new Date(report.fetchedAt).toISOString());
    for (const field of ["displayName", "description", "defaultEffort"]) {
      assert.ok(report.models[0][field].length <= 1024);
      assert.doesNotMatch(report.models[0][field], /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu);
    }
    assert.deepEqual(report.models[0].efforts, ["ultra"]);
    assert.doesNotMatch(JSON.stringify(report), /--sandbox|INJECTED/);
  }
});

test("catalog byte and entry caps reject oversized caches and paginated API totals", async () => {
  const f = fixture(), body = JSON.stringify({ models: [models[0]] }), limit = 8 * 1024 * 1024;
  fs.writeFileSync(f.cacheFile, body + " ".repeat(limit - Buffer.byteLength(body)));
  assert.equal(readModelCache(f.env).models.length, 1);
  fs.appendFileSync(f.cacheFile, " ");
  assert.equal(readModelCache(f.env), null);
  const entries = Array.from({ length: 1001 }, (_, index) => ({ ...models[0], slug: `fixture-${index}` }));
  f.writeCache(entries);
  assert.equal(readModelCache(f.env), null);
  const oversized = fixture({ runtime: "paged", runtimeModels: entries });
  const oversizedReport = await listModels({ env: oversized.env, cwd: oversized.dir });
  assert.equal(oversizedReport.source, "cache");
  assert.equal(oversizedReport.fallbackReason, "invalid");
});

test("models rejects invalid options and overlapping homes before runtime startup", async () => {
  const f = fixture({ runtime: "ok" });
  assert.equal(f.call("models", "--typo").status, 1);
  const env = { ...f.env, CODEX_COMPANION_HOME: f.env.CODEX_HOME };
  assert.equal(readModelCache(env), null);
  await assert.rejects(listModels({ env }), /must not overlap/);
  assert.equal(fs.existsSync(f.pidFile), false);
});

test("live models listing persists a sanitized snapshot that offline setup checks alongside fresh models_cache.json", async () => {
  const liveModels = [{
    slug: "catalog-new", display_name: "Catalog New", description: "Live-only model", visibility: "list", priority: 1,
    supported_reasoning_levels: [{ effort: "high" }, { effort: "ultra" }], default_reasoning_level: "high", context_window: 256000
  }];
  const f = fixture({ cache: false, runtime: "error", runtimeModels: liveModels });
  const snapshotFile = path.join(f.home, "duet", "models-snapshot.json");
  fs.writeFileSync(f.cacheFile, JSON.stringify({
    fetched_at: new Date(Date.now() - 3600000).toISOString(),
    models: [{ slug: "cached-old", supported_reasoning_levels: [{ effort: "high" }] }]
  }));
  const offlineEnv = { ...f.env, CODEX_COMPANION_BIN: path.join(f.dir, "missing-codex") };

  assert.throws(() => workerDefaultsSetup({ env: offlineEnv, defaultModel: "catalog-new" }), error => {
    assert.match(error.message, /fugato models --all/);
    assert.match(error.message, /setup uses the isolated cache/i);
    assert.doesNotMatch(error.message, /models to refresh/);
    return true;
  });
  assert.throws(() => roleModelsSetup({ env: offlineEnv, models: ["debug=catalog-new"] }), /--role-model/);

  // Failed live listing falls back to cache without creating a snapshot.
  assert.equal((await listModels({ env: f.env, cwd: f.dir })).source, "cache");
  assert.equal(fs.existsSync(snapshotFile), false);

  // Successful live listing persists a sanitized 0600 snapshot alongside the unchanged cache.
  fs.writeFileSync(path.join(f.dir, "models-fixture-config.json"), JSON.stringify({
    behavior: "catalog", models: liveModels, calls: f.calls, pidFile: f.pidFile
  }));
  const listed = await listModels({ env: f.env, cwd: f.dir });
  assert.equal(listed.source, "app-server");
  assert.deepEqual(listed.models.map(m => m.slug), ["catalog-new"]);
  assert.equal(fs.existsSync(snapshotFile), true);
  if (process.platform !== "win32") assert.equal(fs.statSync(snapshotFile).mode & 0o777, 0o600);
  const savedText = fs.readFileSync(snapshotFile, "utf8");
  assert.doesNotMatch(savedText, /RUNTIME_SECRET|token/);
  const savedSnapshot = JSON.parse(savedText);
  assert.equal(savedSnapshot.source, "app-server");
  assert.ok(Number.isFinite(Date.parse(savedSnapshot.fetchedAt)));
  assert.deepEqual(readModelCache(offlineEnv).models.map(m => m.slug), ["cached-old"]);

  // Offline setup now accepts catalog-new for defaults and roles while enforcing effort/absence/freshness rules.
  const defaultSaved = workerDefaultsSetup({ env: offlineEnv, defaultModel: "catalog-new", defaultEffort: "ultra" });
  assert.deepEqual([defaultSaved.defaultModel.value, defaultSaved.defaultEffort.value, defaultSaved.warnings], ["catalog-new", "ultra", []]);
  const roleSaved = roleModelsSetup({ env: offlineEnv, models: ["debug=catalog-new:ultra"] });
  const debugRole = roleSaved.table.roles.find(r => r.id === "debug");
  assert.deepEqual([debugRole.model, debugRole.effort, roleSaved.warnings], ["catalog-new", "ultra", []]);
  assert.throws(() => roleModelsSetup({ env: offlineEnv, models: ["debug=catalog-new:low"], dryRun: true }), /effort.*catalog-new.*high, ultra/);
  assert.throws(() => workerDefaultsSetup({ env: offlineEnv, defaultModel: "still-absent", dryRun: true }), /fugato models --all/);

  // 25-hour-old or malformed snapshots are ignored without breaking fresh-cache lookups.
  fs.writeFileSync(snapshotFile, JSON.stringify({ ...savedSnapshot, fetchedAt: new Date(Date.now() - 25 * 3600000).toISOString() }));
  assert.throws(() => workerDefaultsSetup({ env: offlineEnv, defaultModel: "catalog-new", dryRun: true }), /fugato models --all/);
  for (const broken of ["{broken", JSON.stringify({ version: 2, source: "app-server", fetchedAt: new Date().toISOString(), models: [] }), "null"]) {
    fs.writeFileSync(snapshotFile, broken);
    assert.doesNotThrow(() => workerDefaultsSetup({ env: offlineEnv, defaultModel: "cached-old", dryRun: true }));
    assert.throws(() => workerDefaultsSetup({ env: offlineEnv, defaultModel: "catalog-new", dryRun: true }), /fugato models --all/);
  }
});

test("catalog check rejects models without ultrafast before launch, passes through when unavailable, and never blocks priority", async t => {
  const dir = makeTempDir("models-uf-"), repo = path.join(dir, "repo"), home = path.join(dir, "isolated");
  fs.mkdirSync(repo); fs.mkdirSync(home); initGitRepo(repo);
  installFakeCodex(dir, "task-ok");
  const env = { ...buildEnv(dir), CODEX_COMPANION_HOME: home, CLAUDE_PLUGIN_DATA: path.join(dir, "data"), CODEX_COMPANION_SESSION_ID: "models-uf-session" };
  const stateFile = path.join(dir, "fake-codex-state.json"), cacheFile = path.join(home, "models_cache.json");
  const call = (args, input = "Run the fixture.") => run(process.execPath, [launcher, ...args], { cwd: repo, env, input });
  const direct = res => { assert.equal(res.status, 0, res.stderr + res.stdout); return JSON.parse(res.stdout.trim().split("\n").at(-1)); };
  const state = () => JSON.parse(fs.readFileSync(stateFile, "utf8"));

  // 1. Catalog missing -> --ultrafast passes through.
  const noCatalog = direct(call(["task", "--fresh", "--model", "gpt-6.2-sol", "--ultrafast"]));
  assert.equal(state().lastTurnStart.serviceTier, "ultrafast");
  const turnsBefore = state().nextTurnId;

  // 2. readModelCache parses service_tiers/serviceTiers and strips control characters; pre-launch checks reject lacking models.
  fs.writeFileSync(cacheFile, JSON.stringify({
    fetched_at: "2026-12-01T00:00:00Z",
    models: [
      { slug: "gpt-6.1-terra", display_name: "Terra", service_tiers: [{ id: "priority" }] },
      { slug: "gpt-5.3-codex-spark", display_name: "Spark", service_tiers: [] },
      { slug: "gpt-legacy-no-tiers", display_name: "Legacy" },
      { slug: "gpt-6.2-astra", display_name: "Astra", serviceTiers: [{ id: "priority" }, { id: "ultrafast" }, { id: "bad\nINJECTED" }] }
    ]
  }));
  const parsed = readModelCache(env);
  assert.deepEqual(parsed.models.find(m => m.slug === "gpt-6.1-terra").serviceTiers, ["priority"]);
  assert.deepEqual(parsed.models.find(m => m.slug === "gpt-5.3-codex-spark").serviceTiers, []);
  assert.equal(parsed.models.find(m => m.slug === "gpt-legacy-no-tiers").serviceTiers, null);
  assert.deepEqual(parsed.models.find(m => m.slug === "gpt-6.2-astra").serviceTiers, ["priority", "ultrafast"]);

  for (const [args, expectedSlug] of [
    [["task", "--fresh", "--model", "gpt-6.1-terra", "--ultrafast"], "gpt-6\\.1-terra"],
    [["task", "--fresh", "--model", "spark", "--ultrafast"], "gpt-5\\.3-codex-spark"],
    [["task", "--to", noCatalog.worker, "--model", "gpt-6.1-terra"], "gpt-6\\.1-terra"]
  ]) {
    const refused = call(args);
    assert.equal(refused.status, 1, args.join(" "));
    assert.match(refused.stderr, new RegExp(`Model ${expectedSlug} does not offer the ultrafast tier; use --fast or --normal\\.`));
  }
  assert.equal(state().nextTurnId, turnsBefore, "catalog rejections must happen before launch");

  // 3. --fast/priority is never blocked even with empty service_tiers, and missing-tiers models pass through for --ultrafast.
  const fastOnEmpty = direct(call(["task", "--fresh", "--model", "spark", "--fast"]));
  assert.equal(fastOnEmpty.status, "completed");
  assert.equal(state().lastTurnStart.serviceTier, "priority");
  const noTierList = direct(call(["task", "--fresh", "--model", "gpt-legacy-no-tiers", "--ultrafast"]));
  assert.equal(noTierList.status, "completed");
  assert.equal(state().lastTurnStart.serviceTier, "ultrafast");

  // 4. listModels preserves app-server serviceTiers.
  t.mock.method(CodexAppServerClient, "connect", async () => ({
    request: async () => ({
      data: [{
        model: "gpt-6.2-sol", displayName: "Sol", description: "Fast model", hidden: false,
        defaultReasoningEffort: "high", supportedReasoningEfforts: [{ reasoningEffort: "high" }],
        serviceTiers: [{ id: "priority" }, { id: "ultrafast" }, { id: "bad\nINJECTED" }]
      }],
      nextCursor: null
    }),
    close: async () => {}
  }));
  const listed = await listModels({ env, cwd: repo });
  assert.equal(listed.source, "app-server");
  assert.deepEqual(listed.models[0].serviceTiers, ["priority", "ultrafast"]);
});
