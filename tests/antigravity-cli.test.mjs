import fs from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { makeTempDir, initGitRepo, waitForCondition, writeExecutable } from "./helpers.mjs";
import { buildEnv } from "./fake-codex-fixture.mjs";
import { installFakeAntigravity } from "./fake-antigravity-fixture.mjs";
import { resolveStateDir, updateJob } from "../plugins/codex/scripts/lib/state.mjs";
import { reconcileAutomaticTask } from "../plugins/codex/scripts/lib/retention.mjs";
import { antigravityTaskSettings } from "../plugins/codex/scripts/codex-companion.mjs";
import { validateAntigravityTask } from "../plugins/codex/scripts/lib/backends.mjs";
import { buildWorkerReport } from "../plugins/codex/scripts/lib/worker-report.mjs";
import { commandResult, geminiModelOption, inputCommand, sessionConfiguration, setSelection } from "../plugins/codex/scripts/lib/antigravity.mjs";

const script = fileURLToPath(new URL("../plugins/codex/scripts/codex-companion.mjs", import.meta.url));

function fixture(options = "normal") {
  const dir = makeTempDir("agy-cli-"), repo = path.join(dir, "repo");
  fs.mkdirSync(repo); initGitRepo(repo);
  const acp = installFakeAntigravity(dir, options);
  const codexCalls = path.join(dir, "unexpected-codex.jsonl");
  const codexTrap = path.join(dir, "unexpected-codex");
  writeExecutable(codexTrap, `#!/usr/bin/env node\nrequire("node:fs").appendFileSync(${JSON.stringify(codexCalls)}, JSON.stringify(process.argv.slice(2)) + "\\n"); process.exit(97);\n`);
  const env = { ...buildEnv(dir), FUGATO_ANTIGRAVITY_BIN: acp.binary,
    CODEX_COMPANION_BIN: path.join(dir, "missing-codex"),
    CODEX_COMPANION_HOME: path.join(dir, "isolated"), CLAUDE_PLUGIN_DATA: path.join(dir, "data"),
    CODEX_COMPANION_SESSION_ID: "antigravity-cli-session" };
  const invoke = (args, input) => spawnSync(process.execPath, [script, ...args], {
    cwd: repo, env, input, encoding: "utf8", timeout: 30000, killSignal: "SIGKILL"
  });
  const stored = id => JSON.parse(fs.readFileSync(path.join(resolveStateDir(repo, env), "jobs", `${id}.json`), "utf8"));
  const withHome = fn => {
    const prevHome = process.env.CODEX_COMPANION_HOME, prevBin = process.env.CODEX_COMPANION_BIN;
    process.env.CODEX_COMPANION_HOME = env.CODEX_COMPANION_HOME;
    process.env.CODEX_COMPANION_BIN = env.CODEX_COMPANION_BIN;
    try { return fn(); }
    finally {
      if (prevHome === undefined) delete process.env.CODEX_COMPANION_HOME; else process.env.CODEX_COMPANION_HOME = prevHome;
      if (prevBin === undefined) delete process.env.CODEX_COMPANION_BIN; else process.env.CODEX_COMPANION_BIN = prevBin;
    }
  };
  const patch = (id, fields) => withHome(() => updateJob(repo, id, () => fields));
  return { dir, repo, env, acp, codexCalls, codexTrap, stored, patch, withHome, invoke,
    call: (...args) => invoke(args),
    requests: () => { try { return acp.requests(); } catch (error) { if (error.code === "ENOENT") return []; throw error; } } };
}

function json(result, status = 0) {
  assert.equal(result.status, status, `${result.error?.message ?? ""}\n${result.stderr}\n${result.stdout}`);
  return JSON.parse(result.stdout);
}
function direct(result, status = 0) {
  assert.equal(result.status, status, `${result.error?.message ?? ""}\n${result.stderr}\n${result.stdout}`);
  return JSON.parse(result.stdout.trim().split("\n").at(-1));
}
const prompts = f => f.requests().filter(message => message.method === "session/prompt");
const assertNoCodex = f => assert.equal(fs.existsSync(f.codexCalls), false, "Google tasks must never invoke Codex");

test("commandResult and buildWorkerReport follow run_command precedence and verification formatting", () => {
  const cmds = [
    commandResult({ toolCallId: "1", kind: "execute", status: "completed", rawInput: { command: "pwd" }, title: "Current directory" }),
    commandResult({ toolCallId: "2", kind: "execute", status: "completed", rawInput: "ls -a", title: "List files" }),
    commandResult({ toolCallId: "3", kind: "execute", status: "completed", rawInput: {}, title: "ls -l" }),
    commandResult({ toolCallId: "4", kind: "execute", status: "completed", rawInput: { CommandLine: "python3 test_calc.py", command: "legacy" }, title: "Run tests", rawOutput: { exitCode: 0 } })
  ];
  assert.equal(inputCommand({ CommandLine: "python3 test_calc.py", command: "legacy" }), "python3 test_calc.py");
  assert.deepEqual(cmds.map(v => v.command), ["pwd", "ls -a", "ls -l", "python3 test_calc.py"]);
  const report = buildWorkerReport({ status: 0, finalMessage: '{"status":"completed","summary":"ok"}', commandExecutions: cmds, touchedFiles: [] }, { jobId: "job-1" });
  assert.ok(report.verification.includes("python3 test_calc.py: exit 0, completed"));
});

test("Google tasks run without Codex and continuations retain their backend and session", () => {
  const f = fixture();
  const first = direct(f.call("task", "--backend", "antigravity", "--model", "gemini-4-neon", "--effort", "high",
    "--name", "GeminiWorker", "--direct", "Complete the fixture assignment."));
  assert.equal(first.status, "completed");
  const original = f.stored(first.jobId);
  assert.equal(original.request.backend, "antigravity");
  assert.equal(original.request.model, "gemini-4-neon");
  assert.equal(original.request.effort, "high");
  assert.equal(original.request.sandbox, "danger-full-access");
  assert.ok(original.threadId);
  assert.equal(original.result.backend, "antigravity");
  assert.equal(original.result.turnEnded, true);
  assert.equal(prompts(f).length, 1);
  assert.equal(fs.existsSync(path.join(f.env.CODEX_COMPANION_HOME, "config.toml")), false,
    "Google dispatch cannot write Codex runtime setup");
  const status = f.call("status", first.jobId);
  assert.equal(status.status, 0, status.stderr);
  assert.doesNotMatch(status.stdout, /Resume in Codex|Codex session ID/i,
    "status cannot direct a Google worker to Codex resume");

  f.env.CODEX_COMPANION_BIN = f.codexTrap;
  for (const flags of [["--to", first.worker], ["--continue", first.jobId]]) {
    const next = direct(f.call("task", ...flags, "--direct", "Verify the previous answer."));
    assert.equal(next.status, "completed");
    const saved = f.stored(next.jobId);
    assert.equal(saved.threadId, original.threadId);
    assert.equal(saved.request.backend, "antigravity");
    assert.deepEqual([saved.request.model, saved.request.effort], ["gemini-4-neon", "high"]);
  }
  assert.equal(prompts(f).length, 3);
  assert.equal(f.requests().filter(message => message.method === "session/load").length, 2);
  const switched = f.call("task", "--to", first.worker, "--backend", "codex", "--json", "Continue.");
  assert.notEqual(switched.status, 0);
  assert.match(switched.stderr + switched.stdout, /backend|provider/i);
  assert.equal(prompts(f).length, 3, "a backend switch must fail before submitting a prompt");
  assertNoCodex(f);
});

test("Google model discovery uses the ACP catalog without a Codex default or a model turn", () => {
  const f = fixture({ currentModel: "gemini-3.8-flash", currentEffort: "medium" }); f.env.CODEX_COMPANION_BIN = f.codexTrap;
  const setup = json(f.call("setup", "--backend", "antigravity", "--json"));
  assert.equal(setup.backend, "antigravity");
  assert.equal(setup.ready, true);
  assert.equal(prompts(f).length, 0);
  assert.equal(fs.existsSync(path.join(f.env.CODEX_COMPANION_HOME, "config.toml")), false);
  const catalog = json(f.call("models", "--backend", "antigravity", "--json"));
  const gemini = ["gemini-4-neon", "gemini-4-carbon", "gemini-pro-orchestrator", "gemini-3.8-flash"];
  assert.deepEqual(catalog.models.map(model => model.slug), gemini);
  assert.deepEqual(catalog.models.filter(model => model.isDefault).map(model => model.slug), ["gemini-3.8-flash"]);
  assert.deepEqual(catalog.models.filter(model => model.isFugatoDefault).map(model => model.slug), ["gemini-4-neon"]);
  const table = f.call("models", "--backend", "antigravity");
  assert.equal(table.status, 0, table.stderr);
  assert.match(table.stdout, /^gemini-4-neon \| .* \| Fugato default \|/m);
  assert.deepEqual(catalog.configOptions.find(value => value.id === "model").options.map(option => option.value), gemini);
  assert.equal(prompts(f).length, 0);
  assertNoCodex(f);
});

test("installed Gemini roles require the right backend and resolve to explicit ACP selections", () => {
  const f = fixture({ currentModel: "gemini-3.8-flash", currentEffort: "medium" });
  f.env.CODEX_COMPANION_BIN = f.codexTrap;
  for (const [flags, message] of [
    [["--role", "read"], /dispatch fugato:gemini-native/],
    [["--backend", "antigravity", "--role", "debug"], /dispatch fugato:codex-native/],
    [["--backend", "antigravity", "--high-stakes"], /dispatch fugato:codex-native/],
    [["--backend", "antigravity", "--role", "read", "--model", "gpt-6.2-sol"], /gpt-6.2-sol.*fugato:codex-native/]
  ]) {
    const refused = f.call("task", "--direct", ...flags, "Read the fixture.");
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, message);
  }
  assert.deepEqual(f.requests(), []);
  assertNoCodex(f);
  const done = direct(f.call("task", "--backend", "antigravity", "--role", "read", "--direct", "Read the fixture."));
  assert.equal(done.status, "completed");
  const { request, selectedModel, selectedEffort } = f.stored(done.jobId);
  assert.deepEqual([request.role, request.model, request.effort, selectedModel, selectedEffort],
    ["read", "gemini-4-neon", "high", "gemini-4-neon", "high"]);
  assert.ok(!("modelDefault" in request) && !("effortDefault" in request) && !("highStakes" in request));
  assert.equal(prompts(f).length, 1);
  assertNoCodex(f);
});

test("Google continuations inherit the actual fallback when Neon later becomes available", () => {
  const f = fixture({ modelIds: ["gemini-4-carbon", "gemini-3.8-flash"], currentModel: "gemini-3.8-flash", currentEffort: "medium" });
  const first = direct(f.call("task", "--backend", "antigravity", "--direct", "Use the account defaults."));
  const initial = f.stored(first.jobId);
  assert.deepEqual([initial.request.model, initial.request.effort, initial.request.modelDefault, initial.request.effortDefault],
    ["gemini-4-neon", "xhigh", true, true]);
  f.env.FUGATO_ANTIGRAVITY_BIN = installFakeAntigravity(path.join(f.dir, "restored")).binary;
  const next = direct(f.call("task", "--continue", first.jobId, "--direct", "Continue on the same model."));
  const { request, result } = f.stored(next.jobId);
  assert.deepEqual([request.model, request.effort, result.model, result.effort], ["gemini-3.8-flash", "medium", "gemini-3.8-flash", "medium"]);
  assert.ok(!request.modelDefault && !request.effortDefault);
});

test("explicit Google selections are strict while omitted defaults fall back cleanly", async () => {
  assert.deepEqual(antigravityTaskSettings({}, null, {}), { model: "gemini-4-neon", modelDefault: true, effort: "xhigh", effortDefault: true });
  assert.deepEqual(antigravityTaskSettings({ model: "gemini-3.8-flash" }, null, {}), { model: "gemini-3.8-flash", effort: "xhigh", effortDefault: true });

  const cfg = sessionConfiguration("s1");
  cfg.accept({ configOptions: [
    { id: "model", category: "model", type: "select", currentValue: "gemini-3.8-flash", options: [{ value: "gemini-3.8-flash" }] },
    { id: "thought_level", category: "thought_level", type: "select", currentValue: "medium", options: [{ value: "low" }, { value: "medium" }] }
  ] });
  const client = { request: () => { throw new Error("unexpected RPC"); } };
  await assert.rejects(setSelection(client, "s1", cfg, "model", "gemini-4-neon", false), /Unsupported Antigravity model 'gemini-4-neon'/);
  await assert.rejects(setSelection(client, "s1", cfg, "thought_level", "xhigh", false), /Unsupported Antigravity thinking level 'xhigh'/);
  assert.equal(await setSelection(client, "s1", cfg, "model", "gemini-3.8-flash", false), "gemini-3.8-flash");
  assert.equal(await setSelection(client, "s1", cfg, "thought_level", "xhigh", true), "medium");
});

test("setSelection and geminiModelOption allow only Gemini models and handle non-Gemini or empty defaults", async () => {
  const nonGemini = { id: "model", category: "model", type: "select", currentValue: "claude-opus-5-5",
    options: [{ value: "gemini-4-carbon" }, { value: "gemini-3.8-flash" }, { value: "claude-opus-5-5" }] };
  assert.equal(geminiModelOption(nonGemini).currentValue, null);
  assert.deepEqual(geminiModelOption(nonGemini).options.map(o => o.value), ["gemini-4-carbon", "gemini-3.8-flash"]);

  const cfg = sessionConfiguration("s1");
  cfg.accept({ configOptions: [
    nonGemini,
    { id: "thought_level", category: "thought_level", type: "select", currentValue: "medium", options: [{ value: "medium" }, { value: "xhigh" }] }
  ] });
  const calls = [];
  const client = {
    async request(method, params, { onResponse }) {
      calls.push(params.value);
      const next = cfg.options.map(opt => opt.id === params.configId ? { ...opt, currentValue: params.value } : opt);
      onResponse({ configOptions: next });
      return { configOptions: next };
    }
  };
  await assert.rejects(setSelection(client, "s1", cfg, "model", "claude-opus-5-5", false), /only Gemini models/);
  assert.deepEqual(calls, []);
  assert.equal(await setSelection(client, "s1", cfg, "model", "gemini-4-neon", true), "gemini-4-carbon");
  assert.equal(await setSelection(client, "s1", cfg, "thought_level", "xhigh", true), "xhigh");
  assert.deepEqual(calls, ["gemini-4-carbon", "xhigh"]);

  const emptyCfg = sessionConfiguration("s2");
  emptyCfg.accept({ configOptions: [{ id: "model", category: "model", type: "select", currentValue: "claude-opus-5-5", options: [{ value: "claude-opus-5-5" }] }] });
  await assert.rejects(setSelection(client, "s2", emptyCfg, "model", "gemini-4-neon", true), /did not advertise a Gemini model/);
});

test("Google task launches use the ACP handshake for readiness without a help probe", () => {
  const bad = fixture("no-acp");
  const failed = bad.call("task", "--backend", "antigravity", "--direct", "Check readiness.");
  assert.notEqual(failed.status, 0);
  assert.match(failed.stderr + failed.stdout, /Install Antigravity CLI/);
  assert.match(failed.stderr + failed.stdout, /agy acp --login/);
  assert.equal(prompts(bad).length, 0);
  assert.deepEqual(bad.acp.state().launches.map(launch => launch.args), [["acp"]]);
});

test("Google dispatch refuses unsupported safety and Codex-only options before launching ACP", () => {
  const base = { options: {}, sandbox: "danger-full-access", permissionPolicy: null, budget: {} };
  for (const [name, patch] of [
    ["read-only", { sandbox: "read-only" }],
    ["workspace-write", { sandbox: "workspace-write" }],
    ["plan mode", { options: { "claude-permission-mode": "plan" } }],
    ["native isolation", { options: { "native-isolation": true } }],
    ["permission policy", { permissionPolicy: { mode: "default" } }],
    ["fork", { options: { fork: true } }],
    ["fast", { options: { fast: true } }],
    ["ultrafast", { options: { ultrafast: true } }],
    ["browser grants", { options: { "approve-browser-origin": ["https://example.com"] } }],
    ["Computer Use grants", { options: { "approve-computer-app": ["com.example.Fixture"] } }],
    ["token budget", { budget: { maxTokens: 200 } }]
  ]) {
    assert.throws(() => validateAntigravityTask({ ...base, ...patch }), /Antigravity|ACP|backend/i, name);
  }
  assert.doesNotThrow(() => validateAntigravityTask(base));

  // Verify CLI invokes the guard before spawning ACP or Codex, including --ultrafast refusal and --ultrafast=false acceptance.
  const f = fixture(); f.env.CODEX_COMPANION_BIN = f.codexTrap;
  const refused = f.call("task", "--backend", "antigravity", "--sandbox", "read-only", "--json", "Complete the fixture.");
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr + refused.stdout, /Antigravity|ACP/i);
  const refusedUf = f.call("task", "--backend", "antigravity", "--ultrafast", "Must not launch Gemini.");
  assert.equal(refusedUf.status, 1);
  assert.match(refusedUf.stderr + refusedUf.stdout, /--ultrafast is only supported by the Codex backend\./);
  assert.equal(f.requests().length, 0);
  assertNoCodex(f);
  const allowedUfFalse = f.call("task", "--backend", "antigravity", "--ultrafast=false", "Allowed with =false.");
  assert.equal(allowedUfFalse.status, 0, allowedUfFalse.stderr + allowedUfFalse.stdout);
});

test("Google running-time budgets stop the owned ACP turn", async () => {
  const f = fixture("hold"); f.env.CODEX_COMPANION_BIN = f.codexTrap;
  const launch = json(f.call("task", "--backend", "antigravity", "--detached", "--max-minutes", "1", "--json", "Hold until budget expires."));
  await waitForCondition(() => f.stored(launch.jobId).turnId && prompts(f).length, "Google prompt submission", 30000);
  f.patch(launch.jobId, { budget: { ...f.stored(launch.jobId).budget, consumedMs: 60000 } });
  await waitForCondition(() => ["cancelled", "interrupted"].includes(f.stored(launch.jobId).status), "Google stop confirmation", 30000);
  const saved = f.stored(launch.jobId);
  assert.equal(saved.result.turnEnded, true);
  assert.equal(saved.result.interruptionConfirmed, true);
  assert.equal(saved.result.interruptionReason, "budget_exceeded:max_minutes");
  assert.equal(f.requests().filter(message => message.method === "session/cancel").length, 1);
  assertNoCodex(f);
});

test("lost Google outcomes never send ACP session handles to Codex recovery", async () => {
  const f = fixture();
  const first = direct(f.call("task", "--backend", "antigravity", "--direct", "Complete the fixture."));
  const saved = f.stored(first.jobId), before = prompts(f).length;
  // Model loss of the wrapper's outcome receipt after session/prompt was sent.
  fs.unlinkSync(saved.resultFile);
  f.patch(first.jobId, { status: "failed", pid: null, result: null, report: null,
    recovered: false, turnResolution: null, launcherPid: null, ownerAttached: false,
    errorMessage: "Worker exited before its outcome was recorded.",
    turnSubmission: saved.turnSubmission ?? { at: new Date().toISOString() } });
  f.env.CODEX_COMPANION_BIN = f.codexTrap;
  const jobFile = path.join(resolveStateDir(f.repo, f.env), "jobs", `${first.jobId}.json`);
  await f.withHome(() => reconcileAutomaticTask(jobFile, Date.now() + 48 * 3600000, Date.now() + 15000));
  assertNoCodex(f);
  const observed = json(f.call("status", first.jobId, "--json"));
  assert.notEqual(observed.job.status, "completed");
  const cancelled = f.call("cancel", first.jobId, "--json");
  assert.ok([0, 2].includes(cancelled.status), cancelled.stderr + cancelled.stdout);
  assert.equal(prompts(f).length, before, "recovery must not replay an uncertain assignment");
  assertNoCodex(f);
});
