import test from "node:test";
import assert from "node:assert/strict";
import { lifecycleHarness, installFakeCodex } from "./fake-codex-fixture.mjs";
import { BUDGET_NOTE, advanceBudget, budgetLimit, newJobBudget } from "../plugins/codex/scripts/lib/job-budget.mjs";
import { budgetDefaultsSetup } from "../plugins/codex/scripts/lib/setup-config.mjs";
import { unresolvedTask, writeJobFile, resolveJobFile, updateJob } from "../plugins/codex/scripts/lib/state.mjs";
import { approveDuet } from "../plugins/codex/scripts/duet-permission-hook.mjs";
import { isC2Report } from "../plugins/codex/scripts/lib/report-delivery.mjs";
import { JobRuntime, askParentQuestion, directReport, fullReport, pauseAdjustment, progressSnapshot, recordTurnBudgetEnd, recordTurnTokenUsage, requestCancel } from "../plugins/codex/scripts/lib/job-runtime.mjs";
import { CodexAppServerClient } from "../plugins/codex/scripts/lib/app-server.mjs";
import { runAppServerTurn } from "../plugins/codex/scripts/lib/codex.mjs";
import { makeTempDir } from "./helpers.mjs";

const { fs, path, fixture, json, direct, readJobFile, resolveStateDir, waitUntil } = await lifecycleHarness();
const job = (f, id) => readJobFile(path.join(resolveStateDir(f.repo, f.env), "jobs", `${id}.json`));
function withEnv(env, fn) {
  const prev = {};
  for (const [k, v] of Object.entries(env)) { prev[k] = process.env[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  try { return fn(); } finally { for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
}

test("a durable budget exceedance survives cancellation persistence failure and respects a competing stop", t => {
  t.mock.method(globalThis, "setInterval", () => null);
  const cwd = path.join(process.env.CODEX_COMPANION_TEST_ROOT, "budget-cancel");
  fs.mkdirSync(cwd, { recursive: true });
  const id = "budget-cancel", file = resolveJobFile(cwd, id);
  writeJobFile(cwd, id, { id, status: "running", turnId: "turn-budget", budget: newJobBudget(1) });
  const runtime = new JobRuntime(cwd, id);
  const rename = fs.renameSync;
  let failed = false;
  t.mock.method(fs, "renameSync", function(source, target) {
    if (target === file && JSON.parse(fs.readFileSync(source)).cancelRequested) {
      failed = true;
      throw Object.assign(new Error("Injected cancellation write failure"), { code: "EIO" });
    }
    return rename.call(this, source, target);
  });
  try {
    updateJob(cwd, id, current => ({ budget: { ...current.budget, consumedMs: 60000 } }));
    runtime.checkBudget();
    assert.equal(failed, true);
    assert.equal(readJobFile(file).budget.exceeded, "max_minutes");
    assert.equal(runtime.reason, "budget_exceeded:max_minutes");
    assert.equal(runtime.abort.signal.reason, runtime.reason);
  } finally { runtime.close(); }
  writeJobFile(cwd, "competing-stop", { id: "competing-stop", status: "running", turnId: "turn-competing", budget: newJobBudget(1) });
  const competing = new JobRuntime(cwd, "competing-stop");
  try {
    updateJob(cwd, "competing-stop", current => ({ budget: { ...current.budget, exceeded: "max_minutes" }, cancelRequested: { reason: "cancelled_by_user" } }));
    competing.stop("budget_exceeded:max_minutes", { expect: current => !current.cancelRequested });
    assert.equal(competing.reason, "cancelled_by_user");
  } finally { competing.close(); }
});

test("every watchdog tick evaluates running time without repeated writes and close preserves completed status", t => {
  let now = 100000, tick;
  t.mock.method(Date, "now", () => now);
  t.mock.method(globalThis, "setInterval", callback => { tick = callback; return null; });
  const cwd = path.join(process.env.CODEX_COMPANION_TEST_ROOT, "budget-ticks");
  fs.mkdirSync(cwd, { recursive: true });
  const id = "budget-ticks", file = resolveJobFile(cwd, id);
  writeJobFile(cwd, id, { id, jobClass: "task", status: "running", turnId: "turn-ticks", budget: { ...newJobBudget(0.01), runningSince: now } });
  const runtime = new JobRuntime(cwd, id);
  const before = fs.readFileSync(file, "utf8");
  try {
    now += 250; tick();
    assert.equal(runtime.reason, null);
    assert.equal(fs.readFileSync(file, "utf8"), before, "an ordinary tick evaluates in memory");
    now += 500; tick();
    assert.equal(runtime.reason, "budget_exceeded:max_minutes", "a sub-two-second budget stops on the next tick");
    assert.equal(readJobFile(file).budget.consumedMs, 750);
  } finally { runtime.close(); }
  const finishedId = "budget-finished", finishedFile = resolveJobFile(cwd, finishedId);
  writeJobFile(cwd, finishedId, { id: finishedId, jobClass: "task", status: "running", turnId: "turn-finished", budget: { ...newJobBudget(0.01), runningSince: now } });
  const finished = new JobRuntime(cwd, finishedId);
  now += 750;
  finished.close();
  const record = readJobFile(finishedFile);
  assert.equal(record.budget.exceeded, "max_minutes");
  assert.equal(record.budget.consumedMs, 750);
  assert.equal(record.cancelRequested, undefined);
  assert.equal(finished.reason, null);
  const report = { status: "completed", summary: "Finished the turn." };
  assert.match(fullReport(report, record).budgetNote, /completed.*max_minutes/i);
  const compact = directReport(report, record);
  assert.equal(compact.status, "completed");
  assert.match(compact.summary, /completed.*max_minutes/i);
  assert.equal(compact.blockers, undefined);
});

test("running-time budgets exclude queueing and parent questions and interrupt a long turn without stranding its thread", async () => {
  let current = { status: "queued", budget: newJobBudget(1) };
  current.budget = advanceBudget(current, 1000);
  assert.equal(current.budget.consumedMs, 0);
  current = { ...current, status: "running", turnId: "turn-fixture" };
  current.budget = advanceBudget(current, 2000);
  current.budget = advanceBudget(current, 2500, { running: false });
  current.pendingQuestion = { id: "question-fixture" };
  current.budget = advanceBudget(current, 90000);
  assert.equal(current.budget.consumedMs, 500);
  current.budget = advanceBudget(current, 91000, { running: true });
  current.pendingQuestion = null;
  current.budget = advanceBudget(current, 92000);
  assert.equal(current.budget.consumedMs, 1500);

  const f = fixture("writer-lock");
  const launch = json(f.call("task", "--detached", "--max-minutes", "1", "--json", "hold shared runtime"));
  await waitUntil(() => job(f, launch.jobId).turnId);
  // Advance durable consumption in-process; the fake turn stays in progress until the watchdog sends turn/interrupt.
  withEnv(f.env, () => updateJob(f.repo, launch.jobId, current => ({ budget: { ...current.budget, consumedMs: 60000 } })));
  await waitUntil(() => job(f, launch.jobId).status === "interrupted");
  const ended = job(f, launch.jobId);
  assert.equal(ended.result.interruptionReason, "budget_exceeded:max_minutes");
  assert.equal(ended.result.interruptionConfirmed, true);
  assert.equal(ended.budget.exceeded, "max_minutes");
  assert.equal(ended.budget.runningSince, null);
  assert.equal(unresolvedTask(ended), false);
  const report = json(f.call("result", launch.jobId), 1);
  assert.ok(report.blockers.some(blocker => blocker.code === "budget_exceeded" && /max_minutes/.test(blocker.message)));
  const details = json(f.call("result", launch.jobId, "--details"), 1);
  assert.deepEqual(details.reason, { code: "budget_exceeded", limit: "max_minutes", maximum: 60000, consumed: ended.budget.consumedMs, unit: "milliseconds" });
  assert.equal(direct(f.call("task", "--thread", ended.threadId, "--direct", "finish fixture")).status, "completed");
});

test("token budgets interrupt on a usage update, retain the overshoot and exclude previous turns", () => {
  const f = fixture("writer-lock");
  const stopped = direct(f.call("task", "--direct", "--max-tokens", "150", "hold shared runtime"), 1);
  assert.equal(isC2Report(stopped), true);
  assert.equal(stopped.status, "interrupted");
  assert.ok(stopped.blockers.some(blocker => blocker.code === "budget_exceeded" && /max_tokens/.test(blocker.message)));
  const ended = job(f, stopped.jobId);
  assert.equal(ended.result.interruptionReason, "budget_exceeded:max_tokens");
  assert.equal(ended.result.interruptionConfirmed, true);
  assert.equal(ended.budget.consumedTokens, 180);
  assert.equal(ended.budget.maxTokens, 150);
  assert.equal(unresolvedTask(ended), false);
  const resumed = direct(f.call("task", "--thread", ended.threadId, "--direct", "--max-tokens", "200", "finish fixture"));
  assert.equal(resumed.status, "completed");
  assert.equal(job(f, resumed.jobId).budget.consumedTokens, 180);
  assert.equal(f.requests().filter(request => request.method === "turn/interrupt").length, 1);
});

test("budgets default off; setup previews, saves and resets defaults and explicit task limits override them", () => {
  const f = fixture("task-ok");
  assert.match(BUDGET_NOTE, /overshoot by one usage update/);
  const preview = budgetDefaultsSetup({ maxMinutes: 2.5, maxTokens: 300, dryRun: true, env: f.env });
  assert.equal(preview.defaultMaxMinutes, 2.5);
  assert.equal(fs.existsSync(path.join(f.env.CODEX_COMPANION_HOME, "duet", "config.toml")), false);
  const defaults = budgetDefaultsSetup({ env: f.env });
  assert.deepEqual([defaults.defaultMaxMinutes, defaults.defaultMaxTokens], ["off", "off"]);
  budgetDefaultsSetup({ maxMinutes: 2.5, maxTokens: 300, env: f.env });
  const saved = direct(f.call("task", "--direct", "fixture"));
  assert.deepEqual([job(f, saved.jobId).budget.maxMinutes, job(f, saved.jobId).budget.maxTokens], [2.5, 300]);
  const override = direct(f.call("task", "--direct", "--max-minutes", "4", "--max-tokens", "400", "fixture"));
  assert.deepEqual([job(f, override.jobId).budget.maxMinutes, job(f, override.jobId).budget.maxTokens], [4, 400]);
  assert.equal(budgetDefaultsSetup({ maxMinutes: "off", maxTokens: "off", env: f.env }).defaultMaxTokens, "off");
  assert.throws(() => budgetLimit("0", "max-tokens"));
  assert.throws(() => budgetLimit("0", "max-minutes"));
  const permission = command => approveDuet({ hook_event_name: "PreToolUse", tool_name: "Bash", permission_mode: "default", session_id: "fixture-session", tool_use_id: "budget-tool", cwd: f.repo, tool_input: { command } }, { ...f.env, PATH: path.dirname(process.execPath) });
  assert.equal(permission("fugato task --max-minutes 2.5 --max-tokens 300").hookSpecificOutput.permissionDecision, "allow");
  assert.deepEqual(permission("fugato task --max-tokens 1.5"), {});
});

test("a regressing total-token counter preserves the original enforcement baseline", async t => {
  const dir = makeTempDir("budget-regress-");
  installFakeCodex(dir, "review-ok");
  const prevBin = process.env.CODEX_COMPANION_BIN;
  process.env.CODEX_COMPANION_BIN = path.join(dir, "codex");
  t.after(() => {
    if (prevBin === undefined) delete process.env.CODEX_COMPANION_BIN;
    else process.env.CODEX_COMPANION_BIN = prevBin;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const client = {
    serverRequestPolicy: {}, transport: "direct", stderr: "", exitPromise: new Promise(() => {}),
    setNotificationHandler(fn) { this.notificationHandler = fn; },
    setServerRequestContext(threadId, turnId) { this.serverRequestPolicy = { threadId, turnId }; },
    async close() {},
    async request(method) {
      if (method === "thread/start") return { thread: { id: "root" }, sandbox: { type: "readOnly" } };
      if (method === "turn/start") {
        for (const [tokens, cached] of [[1060, 30], [1030, 10], [1260, 50]]) {
          const total = { totalTokens: tokens, inputTokens: tokens, cachedInputTokens: cached, outputTokens: 0, reasoningOutputTokens: 0 };
          this.notificationHandler?.({ method: "thread/tokenUsage/updated", params: { threadId: "root", turnId: "one",
            tokenUsage: { total, last: { ...total, inputTokens: 60, totalTokens: 60 } } } });
        }
        this.notificationHandler?.({ method: "turn/completed", params: { threadId: "root", turn: { id: "one", status: "completed", items: [], error: null } } });
        return { turn: { id: "one", status: "inProgress", items: [], error: null } };
      }
      throw new Error("Unexpected method " + method);
    }
  };
  t.mock.method(CodexAppServerClient, "connect", async () => client);
  const id = "budget-regress";
  writeJobFile(dir, id, { id, status: "running", ownerAttached: true, leaseExpiresAt: Date.now() + 180000, threadId: "root", turnId: "one", budget: newJobBudget(null, 100) });
  const runtime = new JobRuntime(dir, id);
  t.after(() => runtime.close());
  const result = await runAppServerTurn(dir, { prompt: "fixture" });
  assert.equal(result.usage, undefined);
  assert.equal(runtime.reason, "budget_exceeded:max_tokens");
  assert.equal(runtime.budgetTokens, 260);
});

test("budget setup reads TOML integer separators, rejects invalid literals, and resets oversized values to off", t => {
  const dir = makeTempDir("budget-toml-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env, CODEX_COMPANION_HOME: path.join(dir, "isolated") };
  const pref = path.join(env.CODEX_COMPANION_HOME, "duet", "config.toml");
  fs.mkdirSync(path.dirname(pref), { recursive: true });
  const other = '# preserve\n[notes]\ntitle = "weekly"\n';
  for (const [literal, expected] of [["100_000", 100000], ["0x1_FF", 511]]) {
    const before = `default_max_tokens = ${literal}\n${other}`;
    fs.writeFileSync(pref, before);
    assert.equal(budgetDefaultsSetup({ env }).defaultMaxTokens, expected);
    const reset = budgetDefaultsSetup({ env, maxTokens: "off" });
    assert.equal(reset.defaultMaxTokens, "off");
    assert.equal(fs.readFileSync(reset.backups[0], "utf8"), before);
    assert.ok(fs.readFileSync(pref, "utf8").endsWith(other));
  }
  for (const invalid of ["1__0", "-1", "9_007_199_254_740_993"]) {
    fs.writeFileSync(pref, `default_max_tokens = ${invalid}\n`);
    assert.throws(() => budgetDefaultsSetup({ env }));
  }
  assert.equal(budgetDefaultsSetup({ env, maxTokens: "off" }).defaultMaxTokens, "off");
});

test("an abandoned question resumes wall time at its deadline exactly once", t => {
  let now = 100000, tick = null;
  t.mock.method(Date, "now", () => now);
  t.mock.method(globalThis, "setInterval", cb => { tick = cb; return null; });
  const cwd = makeTempDir("budget-q-"), id = "runtime";
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const expiresAt = now + 1200;
  const budget = { ...newJobBudget(0.02), consumedMs: 100 };
  const pendingQuestion = { id: "q", options: [], expiresAt };
  const file = writeJobFile(cwd, id, { id, workspaceRoot: cwd, jobClass: "task", status: "running", turnId: "turn", pendingQuestion, budget });
  const runtime = new JobRuntime(cwd, id);
  try {
    now = expiresAt - 1; tick();
    assert.equal(readJobFile(file).budget.consumedMs, 100);
    now = expiresAt + 300; tick();
    assert.equal(progressSnapshot(readJobFile(file)).question, undefined);
    assert.equal(readJobFile(file).budget.consumedMs, 400);
    now += 800; tick();
    assert.equal(runtime.reason, "budget_exceeded:max_minutes");
    assert.equal(readJobFile(file).budget.consumedMs, 1200);
    assert.deepEqual(readJobFile(file).pendingQuestion, pendingQuestion);
    const answered = { ...pendingQuestion, answer: "accepted" };
    assert.equal(advanceBudget({ status: "running", turnId: "turn", budget, pendingQuestion: answered }, expiresAt + 250).consumedMs, 350);
    assert.equal(answered.answer, "accepted");
    const sleeping = { status: "running", turnId: "turn", budget, pendingQuestion };
    const wake = expiresAt + 90000;
    Object.assign(sleeping, pauseAdjustment(sleeping, 91000, wake));
    assert.equal(advanceBudget(sleeping, wake + 100).consumedMs, 200, "time asleep is excluded if the question expired during sleep");
  } finally { runtime.close(); }
});

for (const first of ["watchdog", "usage", "completion", "close", "cancel", "question"]) {
  test(`wake before ${first} excludes sleep once from budget and lease accounting`, async t => {
    let now = 100000, tick;
    t.mock.method(Date, "now", () => now);
    t.mock.method(globalThis, "setInterval", cb => { tick = cb; return null; });
    const cwd = makeTempDir("budget-wake-"), id = "wake";
    const gap = 120000, threadId = "root", turnId = "one";
    const file = writeJobFile(cwd, id, { id, workspaceRoot: cwd, jobClass: "task", status: "running",
      leaseSec: 20, leaseRenewedAt: now, leaseExpiresAt: now + 20000, questionTimeoutSec: 1,
      threadId, turnId, budget: { ...newJobBudget(1, 100), runningSince: now } });
    const runtime = new JobRuntime(cwd, id), signal = runtime.abort.signal;
    try {
      now += 250;
      tick();
      let pending, wakeQuestion;
      if (first === "question") {
        t.mock.method(globalThis, "setTimeout", cb => { wakeQuestion = cb; return null; });
        pending = askParentQuestion(cwd, id, { question: "Choose scope?" }, { signal });
      }
      now += gap;
      if (first === "watchdog") tick();
      if (first === "completion") recordTurnBudgetEnd(signal, threadId, turnId);
      if (first === "close") runtime.close();
      if (first === "cancel") requestCancel(cwd, id);
      if (pending) { wakeQuestion(); assert.equal((await pending).resolution, "timeout"); }
      if (first !== "close") {
        recordTurnTokenUsage(threadId, turnId, { totalTokens: 20 });
        tick();
        now += 100;
        recordTurnBudgetEnd(signal, threadId, turnId);
      }
      const saved = readJobFile(file);
      assert.equal(runtime.reason, first === "cancel" ? "cancelled_by_user" : null);
      assert.equal(saved.budget.exceeded, undefined);
      assert.equal(saved.budget.consumedMs, ["watchdog", "usage", "question"].includes(first) ? 350 : 250);
      if (["watchdog", "usage", "question"].includes(first)) assert.equal(saved.budget.consumedTokens, 20);
      assert.equal(saved.lastPauseMs, gap);
      assert.equal(saved.leaseExpiresAt, 120000 + gap);
      assert.equal(saved.leaseRenewedAt, 100000 + gap);
    } finally { if (first !== "close") runtime.close(); }
  });
}

test("confirmed root end freezes the budget before cleanup and preserves later cancellation", t => {
  let now = 100000, tick = null;
  t.mock.method(Date, "now", () => now);
  t.mock.method(globalThis, "setInterval", cb => { tick = cb; return null; });
  const cwd = makeTempDir("budget-freeze-"), id = "runtime";
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const file = writeJobFile(cwd, id, { id, workspaceRoot: cwd, jobClass: "task", status: "running", threadId: "root", turnId: "turn", budget: newJobBudget(1) });
  const runtime = new JobRuntime(cwd, id);
  const end = (threadId, turnId) => recordTurnBudgetEnd(runtime.abort.signal, threadId, turnId);
  try {
    // Simulate an awake minute with regular heartbeats, distinct from a suspend.
    for (let i = 0; i < 59; i++) { now += 1000; tick(); }
    now += 500;
    end("subagent", "turn");
    end("root", "older");
    assert.equal(readJobFile(file).budget.turnEndedAt, undefined);
    runtime.checkBudget();
    now += 450;
    end("root", "turn");
    now += 150;
    end("root", "turn");
    tick();
    assert.equal(runtime.checkBudget(), false);
    assert.equal(runtime.reason, null);
    assert.equal(readJobFile(file).budget.consumedMs, 59950);
    assert.equal(readJobFile(file).budget.runningSince, null);
    updateJob(cwd, id, () => ({ cancelRequested: { reason: "cancelled_by_user" } }));
    tick();
    assert.equal(runtime.reason, "cancelled_by_user");
  } finally { runtime.close(); }
  assert.equal(readJobFile(file).budget.consumedMs, 59950);
});

test("a bridge timeout before the worker wakes shifts the parked budget and lease only once", async t => {
  // A separate module instance has the bridge's empty runtime registry.
  const bridge = await import("../plugins/codex/scripts/lib/job-runtime.mjs?bridge");
  let now = 100000, monotonic = 50000, tick, wake;
  t.mock.method(Date, "now", () => now);
  t.mock.method(process.hrtime, "bigint", () => BigInt(monotonic) * 1000000n);
  t.mock.method(globalThis, "setInterval", cb => { tick = cb; return null; });
  t.mock.method(globalThis, "setTimeout", cb => { wake = cb; return null; });
  const cwd = makeTempDir("budget-bridge-wake-"), id = "wake";
  const file = writeJobFile(cwd, id, { id, workspaceRoot: cwd, status: "running", threadId: "root", turnId: "one",
    leaseSec: 20, leaseRenewedAt: now, leaseExpiresAt: now + 20000, questionTimeoutSec: 1, budget: newJobBudget(1) });
  const runtime = new JobRuntime(cwd, id);
  try {
    now += 250; monotonic += 250; tick();
    const pending = bridge.askParentQuestion(cwd, id, { question: "Choose scope?" });
    now += 120000;
    wake();
    assert.equal((await pending).resolution, "timeout");
    now += 100; monotonic += 100;
    tick();
    runtime.recordTurnBudgetEnd("root", "one");
    const saved = readJobFile(file);
    assert.equal(runtime.reason, null);
    assert.equal(saved.budget.consumedMs, 350);
    assert.equal(saved.leaseExpiresAt, 240000);
    assert.equal(saved.lastPauseMs, 120000);
  } finally { runtime.close(); }
});

test("runAppServerTurn freezes the wall budget before slow client.close cleanup", async t => {
  let now = 200000, tick = null;
  t.mock.method(Date, "now", () => now);
  t.mock.method(globalThis, "setInterval", cb => { if (!tick) tick = cb; return { unref() {} }; });
  t.mock.method(globalThis, "clearInterval", () => {});
  const cwd = makeTempDir("budget-close-"), id = "freeze-before-close";
  installFakeCodex(cwd, "review-ok");
  const prevBin = process.env.CODEX_COMPANION_BIN;
  process.env.CODEX_COMPANION_BIN = path.join(cwd, "codex");
  t.after(() => {
    if (prevBin === undefined) delete process.env.CODEX_COMPANION_BIN;
    else process.env.CODEX_COMPANION_BIN = prevBin;
    fs.rmSync(cwd, { recursive: true, force: true });
  });
  const file = writeJobFile(cwd, id, {
    id, workspaceRoot: cwd, jobClass: "task", status: "running",
    threadId: "root", turnId: "one", budget: { ...newJobBudget(0.01), runningSince: now }
  });
  const runtime = new JobRuntime(cwd, id);
  let closeChecked = false;
  const client = {
    serverRequestPolicy: {}, transport: "direct", stderr: "", exitPromise: new Promise(() => {}),
    setNotificationHandler(fn) { this.notificationHandler = fn; },
    setServerRequestContext(threadId, turnId) { this.serverRequestPolicy = { threadId, turnId }; },
    async close() {
      now += 1500; // Slow cleanup exceeds the 600 ms wall budget after turn/completed.
      tick();
      assert.equal(runtime.checkBudget(), false);
      closeChecked = true;
    },
    async request(method) {
      if (method === "thread/start") return { thread: { id: "root" }, sandbox: { type: "readOnly" } };
      if (method === "turn/start") {
        now += 100;
        this.notificationHandler?.({ method: "turn/completed", params: { threadId: "root", turn: { id: "one", status: "completed", items: [], error: null } } });
        return { turn: { id: "one", status: "inProgress", items: [], error: null } };
      }
      throw new Error("Unexpected method " + method);
    }
  };
  t.mock.method(CodexAppServerClient, "connect", async () => client);
  try {
    const result = await runAppServerTurn(cwd, { prompt: "complete quickly", signal: runtime.abort.signal });
    assert.equal(result.turnEnded, true);
    assert.equal(closeChecked, true);
    assert.equal(runtime.reason, null);
    const stored = readJobFile(file);
    assert.equal(stored.budget.turnEndedAt, 200100);
    assert.equal(stored.budget.consumedMs, 100);
    assert.equal(stored.budget.runningSince, null);
    assert.equal(stored.budget.exceeded, undefined);
  } finally { runtime.close(); }
});
