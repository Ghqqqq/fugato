import "./test-environment.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { initGitRepo, makeTempDir, run, writeExecutable } from "./helpers.mjs";
import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { installFakeAntigravity } from "./fake-antigravity-fixture.mjs";
import { approveDuet } from "../plugins/codex/scripts/duet-permission-hook.mjs";
import { listModels, readModelCache } from "../plugins/codex/scripts/lib/models.mjs";
import { formatRoundtableStartMembers } from "../plugins/codex/scripts/codex-companion.mjs";
import { register as registerNative } from "../plugins/codex/hooks/register.mjs";
import { AGENT_TYPE } from "../plugins/codex/hooks/native-agent.mjs";
import { applyPreset } from "../plugins/codex/hooks/presets.mjs";

const PLUGIN_ROOT = fileURLToPath(new URL("../plugins/codex", import.meta.url));
const COMPANION = path.join(PLUGIN_ROOT, "scripts", "codex-companion.mjs");
const FUGATO_BIN = path.join(PLUGIN_ROOT, "bin", "fugato");

function codexFixture(behavior = "task-ok") {
  const dir = makeTempDir("f12-wc-");
  const repo = path.join(dir, "repo");
  fs.mkdirSync(repo);
  initGitRepo(repo);
  installFakeCodex(dir, behavior);
  const isolated = path.join(dir, "isolated");
  fs.mkdirSync(isolated, { recursive: true });
  const env = {
    ...buildEnv(dir),
    CODEX_COMPANION_HOME: isolated,
    CLAUDE_PLUGIN_DATA: path.join(dir, "data"),
    CODEX_COMPANION_SESSION_ID: "f12-wc-session"
  };
  const stateFile = path.join(dir, "fake-codex-state.json");
  const cacheFile = path.join(isolated, "models_cache.json");
  const writeCache = models => fs.writeFileSync(cacheFile, JSON.stringify({
    fetched_at: "2026-12-01T00:00:00Z",
    models
  }));
  const call = (args, input = "Run the fixture.", extraEnv = {}) => run(
    process.execPath,
    [FUGATO_BIN, ...args],
    { cwd: repo, env: { ...env, ...extraEnv }, input }
  );
  const companion = (args, input = "") => run(
    process.execPath,
    [COMPANION, ...args],
    { cwd: repo, env, input }
  );
  const direct = result => {
    assert.equal(result.status, 0, result.stderr + result.stdout);
    return JSON.parse(result.stdout.trim().split("\n").at(-1));
  };
  const json = result => {
    assert.equal(result.status, 0, result.stderr + result.stdout);
    return JSON.parse(result.stdout);
  };
  const state = () => JSON.parse(fs.readFileSync(stateFile, "utf8"));
  return { dir, repo, isolated, env, stateFile, cacheFile, writeCache, call, companion, direct, json, state };
}

test("task --ultrafast sends serviceTier ultrafast on turn/start; follow-ups inherit it and --normal resets it", () => {
  const f = codexFixture();
  f.writeCache([
    {
      slug: "gpt-6.2-sol",
      display_name: "GPT-6.2 Sol",
      supported_reasoning_levels: [{ effort: "high" }],
      default_reasoning_level: "high",
      service_tiers: [
        { id: "priority", name: "Priority", description: "Fast tier" },
        { id: "ultrafast", name: "Ultrafast", description: "The fastest available responses for latency-sensitive work." }
      ]
    }
  ]);

  const first = f.direct(f.call(["task", "--fresh", "--model", "gpt-6.2-sol", "--effort", "high", "--ultrafast"]));
  assert.equal(first.status, "completed");
  assert.equal(f.state().lastTurnStart.serviceTier, "ultrafast");
  const firstDetails = f.json(f.companion(["result", first.jobId, "--details"]));
  assert.equal(firstDetails.serviceTier, "ultrafast");

  // --to follow-up inherits ultrafast when no speed flag is given.
  const viaTo = f.direct(f.call(["task", "--to", first.worker], "Follow up via --to."));
  assert.equal(viaTo.status, "completed");
  assert.equal(f.state().lastTurnStart.serviceTier, "ultrafast");
  assert.equal(f.json(f.companion(["result", viaTo.jobId, "--details"])).serviceTier, "ultrafast");

  // --thread follow-up inherits ultrafast when no speed flag is given.
  const viaThread = f.direct(f.call(["task", "--thread", firstDetails.threadId], "Follow up via --thread."));
  assert.equal(viaThread.status, "completed");
  assert.equal(f.state().lastTurnStart.serviceTier, "ultrafast");

  // --resume-last inherits ultrafast when no speed flag is given.
  const viaResume = f.direct(f.call(["task", "--resume-last"], "Follow up via --resume-last."));
  assert.equal(viaResume.status, "completed");
  assert.equal(f.state().lastTurnStart.serviceTier, "ultrafast");

  // --continue inherits ultrafast and rejects an explicit --ultrafast override.
  const badContinue = f.call(["task", "--continue", viaResume.jobId, "--ultrafast"], "Should fail.");
  assert.equal(badContinue.status, 1);
  assert.match(badContinue.stderr, /--continue inherits the original job's ultrafast setting/);
  const viaContinue = f.direct(f.call(["task", "--continue", viaResume.jobId], "Follow up via --continue."));
  assert.equal(viaContinue.status, "completed");
  assert.equal(f.state().lastTurnStart.serviceTier, "ultrafast");

  // --normal resets inherited ultrafast back to null.
  const reset = f.direct(f.call(["task", "--to", first.worker, "--normal"], "Reset speed to normal."));
  assert.equal(reset.status, "completed");
  assert.equal(f.state().lastTurnStart.serviceTier, null);
  assert.equal(f.json(f.companion(["result", reset.jobId, "--details"])).serviceTier, null);

  // Follow-up after --normal stays normal, and --fast switches to priority.
  const staysNormal = f.direct(f.call(["task", "--to", first.worker], "Stay normal."));
  assert.equal(staysNormal.status, "completed");
  assert.equal(f.state().lastTurnStart.serviceTier, null);
  const toFast = f.direct(f.call(["task", "--to", first.worker, "--fast"], "Switch to fast."));
  assert.equal(toFast.status, "completed");
  assert.equal(f.state().lastTurnStart.serviceTier, "priority");
});

test("conflicting speed flags are rejected before launch and help documents --ultrafast", () => {
  const f = codexFixture();
  for (const flags of [
    ["--fast", "--normal"],
    ["--fast", "--ultrafast"],
    ["--normal", "--ultrafast"],
    ["--fast", "--normal", "--ultrafast"]
  ]) {
    const failed = f.call(["task", ...flags], "Must not start.");
    assert.equal(failed.status, 1, flags.join(" "));
    assert.match(failed.stderr, /Choose one of --fast, --normal or --ultrafast\./, flags.join(" "));
  }
  assert.equal(fs.existsSync(f.stateFile), false, "conflicting speed flags must not launch Codex");

  const help = f.call(["task", "--help"], "");
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /--ultrafast/);
});

test("Gemini (backend antigravity) rejects --ultrafast before launch like --fast", () => {
  const dir = makeTempDir("f12-wc-gemini-");
  const repo = path.join(dir, "repo");
  fs.mkdirSync(repo);
  initGitRepo(repo);
  const acp = installFakeAntigravity(dir);
  const env = {
    ...buildEnv(dir),
    FUGATO_ANTIGRAVITY_BIN: acp.binary,
    CODEX_COMPANION_HOME: path.join(dir, "isolated"),
    CLAUDE_PLUGIN_DATA: path.join(dir, "data"),
    CODEX_COMPANION_SESSION_ID: "f12-wc-gemini-session"
  };

  const refused = run(process.execPath, [FUGATO_BIN, "task", "--backend", "antigravity", "--ultrafast"], {
    cwd: repo, env, input: "Must not launch Gemini."
  });
  assert.equal(refused.status, 1);
  assert.match(refused.stderr + refused.stdout, /--ultrafast is only supported by the Codex backend\./);
  assert.deepEqual(acp.requests(), [], "Antigravity must not be launched on --ultrafast");

  const allowedFalse = run(process.execPath, [FUGATO_BIN, "task", "--backend", "antigravity", "--ultrafast=false"], {
    cwd: repo, env, input: "Allowed with =false."
  });
  assert.equal(allowedFalse.status, 0, allowedFalse.stderr + allowedFalse.stdout);
});

test("catalog check rejects models without ultrafast before launch, passes through when unavailable, and never blocks priority", async () => {
  const f = codexFixture();

  // 1. Catalog missing -> passes through.
  assert.equal(fs.existsSync(f.cacheFile), false);
  const noCatalog = f.direct(f.call(["task", "--fresh", "--model", "gpt-6.2-sol", "--ultrafast"]));
  assert.equal(noCatalog.status, "completed");
  assert.equal(f.state().lastTurnStart.serviceTier, "ultrafast");

  const turnsBefore = f.state().nextTurnId;

  // 2. Catalog lists model with priority only (no ultrafast) -> fails before launch.
  f.writeCache([
    {
      slug: "gpt-6.1-terra",
      display_name: "GPT-6.1 Terra",
      service_tiers: [{ id: "priority", name: "Priority", description: "Fast" }]
    },
    {
      slug: "gpt-5.3-codex-spark",
      display_name: "Spark",
      service_tiers: []
    },
    {
      slug: "gpt-legacy-no-tiers",
      display_name: "Legacy"
    },
    {
      slug: "gpt-6.2-astra",
      display_name: "Astra",
      serviceTiers: [{ id: "priority" }, { id: "ultrafast" }, { id: "bad\nINJECTED" }]
    }
  ]);

  const parsedCache = readModelCache(f.env);
  assert.deepEqual(parsedCache.models.find(m => m.slug === "gpt-6.1-terra").serviceTiers, ["priority"]);
  assert.deepEqual(parsedCache.models.find(m => m.slug === "gpt-5.3-codex-spark").serviceTiers, []);
  assert.equal(parsedCache.models.find(m => m.slug === "gpt-legacy-no-tiers").serviceTiers, null);
  assert.deepEqual(parsedCache.models.find(m => m.slug === "gpt-6.2-astra").serviceTiers, ["priority", "ultrafast"]);

  const rejectedPriorityOnly = f.call(["task", "--fresh", "--model", "gpt-6.1-terra", "--ultrafast"]);
  assert.equal(rejectedPriorityOnly.status, 1);
  assert.match(rejectedPriorityOnly.stderr, /Model gpt-6\.1-terra does not offer the ultrafast tier; use --fast or --normal\./);

  // Alias spark resolves to gpt-5.3-codex-spark and rejects empty service_tiers list.
  const rejectedEmpty = f.call(["task", "--fresh", "--model", "spark", "--ultrafast"]);
  assert.equal(rejectedEmpty.status, 1);
  assert.match(rejectedEmpty.stderr, /Model gpt-5\.3-codex-spark does not offer the ultrafast tier; use --fast or --normal\./);

  // Follow-up inheriting ultrafast while switching to a model without ultrafast also fails before launch.
  const rejectedFollowUp = f.call(["task", "--to", noCatalog.worker, "--model", "gpt-6.1-terra"], "Switch model while inheriting ultrafast.");
  assert.equal(rejectedFollowUp.status, 1);
  assert.match(rejectedFollowUp.stderr, /Model gpt-6\.1-terra does not offer the ultrafast tier; use --fast or --normal\./);

  assert.equal(f.state().nextTurnId, turnsBefore, "catalog rejections must happen before launch");

  // 3. Do not add a check for priority (--fast still passes even with empty service_tiers).
  const fastOnEmpty = f.direct(f.call(["task", "--fresh", "--model", "spark", "--fast"]));
  assert.equal(fastOnEmpty.status, "completed");
  assert.equal(f.state().lastTurnStart.serviceTier, "priority");

  // 4. Model without serviceTiers in catalog (tier list unavailable) passes through.
  const noTierList = f.direct(f.call(["task", "--fresh", "--model", "gpt-legacy-no-tiers", "--ultrafast"]));
  assert.equal(noTierList.status, "completed");
  assert.equal(f.state().lastTurnStart.serviceTier, "ultrafast");

  // 5. Model absent from catalog passes through.
  const unlistedModel = f.direct(f.call(["task", "--fresh", "--model", "gpt-unlisted-preview", "--ultrafast"]));
  assert.equal(unlistedModel.status, "completed");
  assert.equal(f.state().lastTurnStart.serviceTier, "ultrafast");

  // 6. Model whose catalog entry lists ultrafast passes.
  const listedUltrafast = f.direct(f.call(["task", "--fresh", "--model", "gpt-6.2-astra", "--ultrafast"]));
  assert.equal(listedUltrafast.status, "completed");
  assert.equal(f.state().lastTurnStart.serviceTier, "ultrafast");

  // 7. listModels preserves app-server serviceTiers as well.
  const fakeAppServer = path.join(f.dir, "fake-models-app-server");
  writeExecutable(fakeAppServer, `#!${process.execPath}
const readline = require("node:readline");
readline.createInterface({ input: process.stdin }).on("line", line => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") process.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + "\\n");
  if (msg.method === "model/list") {
    process.stdout.write(JSON.stringify({
      id: msg.id,
      result: {
        data: [{
          model: "gpt-6.2-sol",
          displayName: "Sol",
          description: "Fast model",
          hidden: false,
          defaultReasoningEffort: "high",
          supportedReasoningEfforts: [{ reasoningEffort: "high" }],
          serviceTiers: [
            { id: "priority", name: "Priority", description: "Fast" },
            { id: "ultrafast", name: "Ultrafast", description: "Fastest" }
          ]
        }],
        nextCursor: null
      }
    }) + "\\n");
  }
});
`);
  const listed = await listModels({ env: { ...f.env, CODEX_COMPANION_BIN: fakeAppServer }, cwd: f.repo });
  assert.equal(listed.source, "app-server");
  assert.deepEqual(listed.models[0].serviceTiers, ["priority", "ultrafast"]);
});

test("roundtable seats accept speed=ultrafast for Codex and reject it for Gemini", () => {
  const f = codexFixture();
  const started = f.json(f.call(["roundtable", "start", "--roles", "critic,improver", "--seat", "improver:speed=ultrafast", "--json"], "Goal"));
  assert.match(started.members[0].header, /--normal /);
  assert.match(started.members[1].header, /--ultrafast /);
  assert.doesNotMatch(started.members[1].header, /--normal/);

  const geminiSeat = { ...started.members[0], backend: "antigravity", model: "gemini-4-neon", dispatch: { speed: "ultrafast" } };
  assert.throws(
    () => formatRoundtableStartMembers(started.roomId, [geminiSeat]),
    /Invalid roundtable antigravity seat setting: speed=ultrafast\./
  );
});

test("permission hook allows --ultrafast on Codex and declines invalid combinations and Gemini --ultrafast", () => {
  const dir = makeTempDir("f12-wc-perm-");
  const isolated = path.join(dir, "isolated");
  fs.mkdirSync(isolated, { recursive: true });
  const env = {
    ...process.env,
    HOME: dir,
    USERPROFILE: dir,
    CLAUDE_CONFIG_DIR: "",
    CODEX_COMPANION_HOME: isolated,
    FUGATO_ANTIGRAVITY_BIN: process.execPath,
    PATH: path.dirname(process.execPath)
  };
  const invoke = command => approveDuet({
    hook_event_name: "PreToolUse",
    tool_name: "Bash",
    permission_mode: "default",
    session_id: "session-wc",
    tool_use_id: "tool-wc",
    cwd: process.cwd(),
    tool_input: { command: `${command} <<'DUET_TASK'\nBrief\nDUET_TASK`, run_in_background: true }
  }, env);

  assert.equal(invoke("fugato task --ultrafast").hookSpecificOutput.permissionDecision, "allow");
  assert.equal(invoke("duet task --ultrafast").hookSpecificOutput.permissionDecision, "allow");
  assert.equal(invoke("fugato task --ultrafast=false").hookSpecificOutput.permissionDecision, "allow");
  assert.equal(invoke("fugato task --backend antigravity --model gemini-4-neon --effort high --ultrafast=false").hookSpecificOutput.permissionDecision, "allow");

  for (const rejected of [
    "fugato task --fast --ultrafast",
    "fugato task --normal --ultrafast",
    "fugato task --fast --normal",
    "fugato task --fast --normal --ultrafast",
    "fugato task --continue job_1 --ultrafast",
    "fugato task --backend antigravity --model gemini-4-neon --effort high --ultrafast"
  ]) {
    assert.deepEqual(invoke(rejected), {}, rejected);
  }
});

test("native DUET header accepts --ultrafast, rejects combinations/inline values, updates guide/presets and runs turn/start with ultrafast", async () => {
  // Preset check: preset.speed must not append a duplicate speed flag when --ultrafast is already present.
  assert.deepEqual(
    applyPreset({ flags: ["--ultrafast"], brief: "Check." }, { rolePrompt: null, sandbox: null, speed: "fast" }).flags,
    ["--ultrafast"]
  );

  const f = codexFixture("review-ok");
  const store = new Map();
  const pluginState = new Map();
  const hooks = new Map();
  let agents = [];
  const spawned = [];
  const $ = {
    plugin: { name: "fugato", root: PLUGIN_ROOT },
    session: {
      id: async () => "native-wc-session",
      cwd: async () => f.repo,
      root: async () => f.repo,
      append: async notice => ({ message: notice.message, uuid: "1" })
    },
    agent: { list: async () => agents },
    state: {
      get: async ref => pluginState.get(`${ref.plugin}:${ref.key}`) ?? { version: 0 },
      set: async (ref, value, { ifVersion } = {}) => {
        const key = `${ref.plugin}:${ref.key}`, version = pluginState.get(key)?.version ?? 0;
        if (ifVersion !== undefined && ifVersion !== version) return { isSet: false, version };
        pluginState.set(key, { value, version: version + 1 });
        return { isSet: true, version: version + 1 };
      }
    },
    settings: { read: async () => ({}) },
    env: { get: async name => ({ CODEX_COMPANION_BROKER_IDLE_SEC: "2", ...f.env })[name], set: async (name, value) => { f.env[name] = value; } },
    clock: {
      now: async () => 1800000000000,
      every: () => ({ cancel() {} }),
      after: () => ({ cancel() {} })
    },
    fs: {
      stat: async file => {
        const stat = fs.statSync(file);
        return { kind: stat.isDirectory() ? "dir" : "file", realPath: fs.realpathSync(file), size: stat.size, mtimeMs: stat.mtimeMs };
      },
      exists: async file => fs.existsSync(file),
      write: async (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); }
    },
    store: {
      get: async key => store.has(key) ? JSON.parse(JSON.stringify(store.get(key))) : undefined,
      keys: async () => [...store.keys()],
      delete: async key => { store.delete(key); },
      set: async (key, value) => { store.set(key, JSON.parse(JSON.stringify(value))); }
    },
    ui: { invalidate() {}, log() {} },
    process: {
      spawn(request) {
        spawned.push(request);
        let settle, fail;
        const result = new Promise((resolve, reject) => { settle = resolve; fail = reject; });
        result.catch(() => {});
        async function* stream() {
          const child = spawn(request.argv[0], request.argv.slice(1), {
            cwd: request.cwd,
            env: { CODEX_COMPANION_BROKER_IDLE_SEC: "2", ...f.env, ...request.env },
            stdio: ["pipe", "pipe", "pipe"]
          });
          const queue = [];
          let wake, ended = false, error, exit = { code: 1, signal: null };
          const push = value => { queue.push(value); wake?.(); };
          child.stdout.setEncoding("utf8");
          child.stderr.setEncoding("utf8");
          child.stdout.on("data", text => push({ stream: "stdout", text }));
          child.stderr.on("data", text => push({ stream: "stderr", text }));
          child.on("error", value => { error = value; ended = true; wake?.(); });
          child.on("close", (code, signal) => { exit = { code, signal }; ended = true; wake?.(); });
          child.stdin.end(request.input ?? "");
          try {
            while (!ended || queue.length) {
              if (!queue.length) { await new Promise(resolve => { wake = resolve; }); wake = undefined; continue; }
              yield queue.shift();
            }
            if (error) throw error;
            settle(exit);
            return exit;
          } catch (err) {
            fail(err);
            throw err;
          } finally {
            if (!ended) { try { child.kill("SIGTERM"); } catch {} fail(new Error("Spawn stream closed before EOF")); }
          }
        }
        return Object.assign(stream(), { result });
      },
      async run(argv, init = {}) {
        const result = spawnSync(argv[0], argv.slice(1), {
          cwd: init.cwd,
          env: { CODEX_COMPANION_BROKER_IDLE_SEC: "2", ...f.env, ...init.env },
          input: init.stdin,
          encoding: "utf8",
          timeout: init.timeoutMs
        });
        return { exitCode: result.status, stdout: result.stdout, stderr: result.stderr, isStdoutTruncated: false, isStderrTruncated: false };
      }
    }
  };

  registerNative((event, matcher, fn) => {
    if (typeof matcher === "function") fn = matcher;
    const entry = { fn, matcher: typeof matcher === "function" ? null : matcher };
    const key = event === "ui.render" ? `${event}:${matcher.component}` : event;
    if (!hooks.has(key)) hooks.set(key, entry);
    return { catch(handler) { entry.catch = handler; } };
  });

  // Verify NATIVE_GUIDE mentions --fast|--normal|--ultrafast.
  const composed = await hooks.get("prompt.compose").fn($, { tools: ["Agent"] }, async () => ({ sections: [] }));
  const guideSection = composed.sections.find(section => section.id === "fugato:native-dispatch");
  assert.ok(guideSection, "expected fugato:native-dispatch guide section");
  assert.match(guideSection.text, /--fast\|--normal\|--ultrafast/);

  async function runNativeTurn(agentId, text, number, subagentType = AGENT_TYPE) {
    const controller = new AbortController();
    const next = fn => Object.assign(fn, { signal: controller.signal });
    const spawnRes = await hooks.get("agent.spawn").fn($, {
      tool_use_id: `tu-${agentId}-${number}`,
      prompt: text,
      description: "Test native ultrafast",
      subagentType,
      provider: { plugin: "fugato", tier: "user" },
      parentModel: "haiku",
      background: true,
      permissionMode: "default",
      fork: false,
      name: agentId,
      cwd: f.repo
    }, next(async e => {
      agents = [...agents.filter(a => a.id !== agentId), { id: agentId, type: subagentType, name: e.name, description: e.description, status: "running" }];
      return { model: "haiku", agentId };
    }));
    assert.equal(spawnRes.agentId, agentId);
    await hooks.get("turn.start").fn($, { agentId, turnId: `turn-${number}`, text }, next(async e => ({ turnId: e.turnId })));
    const gen = hooks.get("turn.step").fn($, { agentId, turnId: `turn-${number}`, index: 0, model: "haiku", effort: "low", messageCount: 1 }, next(async function* () {
      throw new Error("Claude model should not run");
    }));
    let step;
    do { step = await gen.next(); } while (!step.done);
    await hooks.get("turn.complete").fn($, { agentId, turnId: `turn-${number}`, answer: step.value.answer, durationMs: 1, isAborted: false, reason: "answer" }, next(async e => ({ text: e.answer })));
    return JSON.parse(step.value.answer);
  }

  // Valid DUET header with --ultrafast launches companion and sends serviceTier "ultrafast".
  const ok = await runNativeTurn("agent-uf-ok", "DUET: --model gpt-6.2-sol --effort high --ultrafast\nInspect the code.", 1);
  assert.equal(ok.status, "completed");
  assert.equal(f.state().lastTurnStart.serviceTier, "ultrafast");
  const taskSpawn = spawned.find(req => req.argv[2] === "task");
  assert.ok(taskSpawn.argv.includes("--ultrafast"));

  // Invalid combinations and inline values on --ultrafast are rejected before launch with updated ALLOWED list.
  const spawnsBefore = spawned.length;
  for (const [index, badHeader] of [
    "DUET: --fast --ultrafast",
    "DUET: --normal --ultrafast",
    "DUET: --fast --normal",
    "DUET: --ultrafast=true",
    "DUET: --ultrafast=false"
  ].entries()) {
    const blocked = await runNativeTurn(`agent-uf-bad-${index}`, `${badHeader}\nNever launch.`, index + 2);
    assert.equal(blocked.status, "blocked", badHeader);
    assert.match(blocked.summary, /Invalid DUET header\. Allowed flags: .*--fast\/--normal\/--ultrafast/, badHeader);
  }
  assert.equal(spawned.length, spawnsBefore, "invalid DUET headers must not spawn companion");

  // Gemini native agent rejects --ultrafast before launching a worker.
  const geminiBlocked = await runNativeTurn("agent-uf-gemini", "DUET: --ultrafast\nNever launch Gemini.", 20, "fugato:gemini-native");
  assert.equal(geminiBlocked.status, "blocked");
  assert.match(geminiBlocked.summary, /--ultrafast is only supported by the Codex backend\./);
});
