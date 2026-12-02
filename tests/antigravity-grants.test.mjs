import "./test-environment.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { buildEnv } from "./fake-codex-fixture.mjs";
import { installFakeAntigravity } from "./fake-antigravity-fixture.mjs";
import { initGitRepo, makeTempDir, writeExecutable } from "./helpers.mjs";
import { resolveStateDir } from "../plugins/codex/scripts/lib/state.mjs";
import { acpPolicyDenial, resumableDenial, runAntigravityTurn, runCommandPrefix } from "../plugins/codex/scripts/lib/antigravity.mjs";
import { parseActionApprovalAnswer, actionApprovalOptions, jobGrantOption } from "../plugins/codex/scripts/lib/server-requests.mjs";
import { register as registerPlugin } from "../plugins/codex/hooks/register.mjs";
import { isValidActionApprovalAnswer } from "../plugins/codex/hooks/native-agent.mjs";

const plugin = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "plugins", "codex");
const script = path.join(plugin, "scripts", "codex-companion.mjs");

function seedRepoTargets(repo) {
  fs.mkdirSync(path.join(repo, "tests"), { recursive: true });
  fs.mkdirSync(path.join(repo, "plugins", "codex"), { recursive: true });
  fs.writeFileSync(path.join(repo, "tests", "a.test.mjs"), "");
  fs.writeFileSync(path.join(repo, "tests", "b.test.mjs"), "");
  fs.writeFileSync(path.join(repo, "tests", "c.test.mjs"), "");
}

function cliFixture(t, options = "grant-sequence") {
  const dir = makeTempDir("agy-grants-"), repo = path.join(dir, "repo");
  fs.mkdirSync(repo); initGitRepo(repo); seedRepoTargets(repo);
  const acp = installFakeAntigravity(dir, options);
  const codexTrap = path.join(dir, "codex-trap");
  writeExecutable(codexTrap, "#!/usr/bin/env node\nprocess.exit(97);\n");
  const env = {
    ...buildEnv(dir),
    FUGATO_ANTIGRAVITY_BIN: acp.binary,
    CODEX_COMPANION_BIN: codexTrap,
    CODEX_COMPANION_HOME: path.join(dir, "isolated"),
    CLAUDE_PLUGIN_DATA: path.join(dir, "data"),
    CODEX_COMPANION_SESSION_ID: "agy-grants-session"
  };
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const invoke = (args, input) => spawnSync(process.execPath, [script, ...args], {
    cwd: repo, env, input, encoding: "utf8", timeout: 30000, killSignal: "SIGKILL"
  });
  const stored = id => JSON.parse(fs.readFileSync(path.join(resolveStateDir(repo, env), "jobs", `${id}.json`), "utf8"));
  return { dir, repo, env, acp, invoke, call: (...args) => invoke(args), stored };
}

function turnFixture(t, options) {
  const dir = makeTempDir("agy-grant-turn-"), repo = path.join(dir, "repo");
  fs.mkdirSync(repo); seedRepoTargets(repo);
  const acp = installFakeAntigravity(dir, options);
  const prev = process.env.FUGATO_ANTIGRAVITY_BIN;
  process.env.FUGATO_ANTIGRAVITY_BIN = acp.binary;
  t.after(() => {
    if (prev === undefined) delete process.env.FUGATO_ANTIGRAVITY_BIN;
    else process.env.FUGATO_ANTIGRAVITY_BIN = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const run = opts => runAntigravityTurn(repo, { executionCwd: repo, prompt: "Run tests.", sandbox: "danger-full-access", ...opts });
  return { dir, repo, acp, run };
}

function json(result, status = 0) {
  assert.equal(result.status, status, `${result.error?.message ?? ""}\n${result.stderr}\n${result.stdout}`);
  return JSON.parse(result.stdout);
}

test("parseActionApprovalAnswer and isValidActionApprovalAnswer accept only exact allowed forms", () => {
  const opts3 = actionApprovalOptions("node --test");
  const opts2 = actionApprovalOptions();
  assert.deepEqual(opts3, ["Allow once", 'Allow "node --test" for this job', "Deny"]);
  assert.deepEqual(opts2, ["Allow once", "Deny"]);
  assert.equal(jobGrantOption("claude plugin test"), 'Allow "claude plugin test" for this job');

  assert.deepEqual(parseActionApprovalAnswer("Allow once", opts3), { valid: true, decision: "once" });
  assert.deepEqual(parseActionApprovalAnswer('Allow "node --test" for this job', opts3), { valid: true, decision: "job_grant" });
  assert.deepEqual(parseActionApprovalAnswer("Deny", opts3), { valid: true, decision: "deny" });
  assert.deepEqual(parseActionApprovalAnswer("Deny: use workspace_grep instead", opts3), {
    valid: true, decision: "deny", guidance: "use workspace_grep instead"
  });
  assert.deepEqual(parseActionApprovalAnswer(`Deny: ${"g".repeat(1000)}`, opts3), {
    valid: true, decision: "deny", guidance: "g".repeat(1000)
  });

  const invalidForBoth = [
    "yes", "Allow", "allow once", "deny", "Deny:", "Deny:   ",
    "deny: use workspace_grep", "Deny use workspace_grep",
    `Deny: ${"g".repeat(1001)}`,
    'Allow "claude plugin test" for this job',
    'Allow "node --test" for this job.'
  ];
  for (const input of invalidForBoth) {
    assert.deepEqual(parseActionApprovalAnswer(input, opts3), { valid: false, decision: "deny" }, input);
    assert.equal(isValidActionApprovalAnswer(input.trim(), opts3), false, input);
  }
  assert.deepEqual(parseActionApprovalAnswer('Allow "node --test" for this job', opts2), { valid: false, decision: "deny" });
  assert.equal(isValidActionApprovalAnswer('Allow "node --test" for this job', opts2), false);
  assert.equal(isValidActionApprovalAnswer("Allow once", opts2), true);
  assert.equal(isValidActionApprovalAnswer("Deny", opts2), true);
  assert.equal(isValidActionApprovalAnswer("Deny: use workspace_grep instead", opts2), true);
  assert.equal(isValidActionApprovalAnswer('Allow "node --test" for this job', opts3), true);
});

test("scoped job grant offers three options, auto-allows matching later command, and still parks unsafe chain with two options", t => {
  const f = cliFixture(t, "grant-sequence");
  const launch = json(f.call("task", "--backend", "antigravity", "--detached", "--json", "Run tests."));

  const first = json(f.call("wait", launch.jobId, "--owner", launch.ownerId, "--json"));
  assert.equal(first.status, "needs_answer");
  assert.match(first.question.text, /node --test tests\/a\.test\.mjs/);
  assert.deepEqual(first.question.options, ["Allow once", 'Allow "node --test" for this job', "Deny"]);

  json(f.invoke(["answer", launch.jobId, "--question", first.question.id, "--owner", launch.ownerId, "--json"], 'Allow "node --test" for this job'));

  const next = json(f.call("wait", launch.jobId, "--owner", launch.ownerId, "--json"));
  assert.equal(next.status, "needs_answer");
  assert.match(next.question.text, /node --test a\.mjs && echo done/);
  assert.deepEqual(next.question.options, ["Allow once", "Deny"]);

  json(f.invoke(["answer", launch.jobId, "--question", next.question.id, "--owner", launch.ownerId, "--json"], "Deny"));
  const done = f.call("wait", launch.jobId, "--owner", launch.ownerId, "--json");
  assert.equal(done.status, 2, done.stderr + done.stdout);

  const responses = f.acp.state().serverResponses.map(r => r.result.outcome.optionId);
  assert.deepEqual(responses, ["allow", "allow", "deny"]);

  const job = f.stored(launch.jobId);
  const autoAllowed = (job.activity ?? []).filter(ev => ev.type === "permissionAutoAllowed");
  assert.deepEqual(autoAllowed.map(ev => ev.text), ["job grant auto-allowed: node --test"]);
  const executed = job.result.commandExecutions.map(c => c.command);
  assert.ok(executed.includes("node --test tests/a.test.mjs"), JSON.stringify(executed));
  assert.ok(executed.includes("node --test tests/b.test.mjs"), JSON.stringify(executed));
  assert.equal(executed.includes("node --test a.mjs && echo done"), false, JSON.stringify(executed));
  assert.equal(fs.existsSync(path.join(f.env.CODEX_COMPANION_HOME, "duet", "config.toml")), false);
  assert.equal("jobGrants" in job, false);
});

test("a granted prefix never auto-allows a different prefix or a path escaping cwd", async t => {
  const req = (toolCallId, CommandLine) => {
    const rawInput = { CommandLine };
    return {
      method: "session/request_permission",
      params: {
        toolCall: { sessionUpdate: "tool_call", toolCallId, name: "run_command", kind: "execute", status: "pending", rawInput, args: rawInput },
        options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }]
      }
    };
  };
  const f = turnFixture(t, {
    serverRequests: [
      req("grant-node", "node --test tests/a.test.mjs"),
      req("other-prefix", "claude plugin test plugins/codex"),
      req("escape-path", "node --test ../outside.test.mjs")
    ],
    turnUpdates: []
  });
  const seen = [], activity = [];
  await f.run({
    onProgress: event => activity.push(...(event.activity ?? [])),
    onApprovalRequest: request => {
      seen.push([request.toolCall.toolCallId, request.options]);
      if (request.toolCall.toolCallId === "grant-node") return { decision: "job_grant" };
      if (request.toolCall.toolCallId === "other-prefix") return { decision: "once" };
      return { decision: "deny" };
    }
  });
  assert.deepEqual(seen, [
    ["grant-node", ["Allow once", 'Allow "node --test" for this job', "Deny"]],
    ["other-prefix", ["Allow once", 'Allow "claude plugin test" for this job', "Deny"]],
    ["escape-path", ["Allow once", "Deny"]]
  ]);
  assert.deepEqual(activity.filter(ev => ev.type === "permissionAutoAllowed"), []);
  assert.deepEqual(f.acp.state().serverResponses.map(r => r.result.outcome.optionId), ["allow", "allow", "deny"]);
});

test("runCommandPrefix enforces rawInput key allowlist, exact Cwd realpath equality, non-empty toolCallId, and denies git grants", t => {
  const dir = makeTempDir("agy-rawinput-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repo = path.join(dir, "repo");
  fs.mkdirSync(path.join(repo, "sub", "tests"), { recursive: true });
  seedRepoTargets(repo);
  fs.writeFileSync(path.join(repo, "sub", "tests", "a.test.mjs"), "");
  const makeCall = (toolCallId, rawInput) => ({
    tool: { toolCallId, name: "run_command", kind: "execute", rawInput, args: rawInput },
    diffs: []
  });
  assert.equal(runCommandPrefix(makeCall("ok-root-cwd", { CommandLine: "node --test tests/a.test.mjs", Cwd: repo, WaitMsBeforeAsync: 5000, toolSummary: "ok" }), repo), "node --test");
  for (const [label, toolCallId, rawInput] of [
    ["unknown-env", "1", { CommandLine: "node --test tests/a.test.mjs", env: { NODE_OPTIONS: "--eval=1" } }],
    ["unknown-bg", "2", { CommandLine: "node --test tests/a.test.mjs", IsBackground: true }],
    ["unknown-daemon", "3", { CommandLine: "node --test tests/a.test.mjs", IsDaemon: false }],
    ["sub-cwd", "4", { CommandLine: "node --test tests/a.test.mjs", Cwd: "sub" }],
    ["git-ineligible", "5", { CommandLine: "git diff --stat" }],
    ["blank-id", "   ", { CommandLine: "node --test tests/a.test.mjs" }]
  ]) {
    assert.equal(runCommandPrefix(makeCall(toolCallId, rawInput), repo), null, label);
  }
  assert.equal(acpPolicyDenial({ name: "run_command", kind: "execute", rawInput: { CommandLine: "node --test tests/a.test.mjs", WorkingDirectory: dir } }, repo).code, "outside_workspace");
});

test("job grants do not carry over into a continuation turn", async t => {
  const f = turnFixture(t, "grant-single-test");
  const seen1 = [], seen2 = [], autoAllowed = [];
  const first = await f.run({
    onApprovalRequest: req => { seen1.push(req.options); return { decision: "job_grant" }; }
  });
  assert.equal(first.status, 0);
  assert.deepEqual(seen1, [["Allow once", 'Allow "node --test" for this job', "Deny"]]);

  const cont = await f.run({
    resumeThreadId: first.threadId,
    onProgress: ev => autoAllowed.push(...(ev.activity ?? []).filter(item => item.type === "permissionAutoAllowed")),
    onApprovalRequest: req => { seen2.push(req.options); return { decision: "once" }; }
  });
  assert.equal(cont.status, 0);
  assert.deepEqual(seen2, [["Allow once", 'Allow "node --test" for this job', "Deny"]]);
  assert.deepEqual(autoAllowed, []);
});

test("fugato answer handles Deny: <guidance>, plain Deny, and rejects invalid text as deny", async t => {
  const cases = [
    ["guided deny", "Deny: use workspace_grep instead", "use workspace_grep instead"],
    ["plain deny", "Deny", undefined],
    ["invalid text yes is denied", "yes", undefined]
  ];
  for (const [label, answerText, expectedGuidance] of cases) {
    await t.test(label, () => {
      const f = cliFixture(t, "grant-single-test");
      const launch = json(f.call("task", "--backend", "antigravity", "--detached", "--json", label));
      const pending = json(f.call("wait", launch.jobId, "--owner", launch.ownerId, "--json"));
      assert.equal(pending.status, "needs_answer");
      json(f.invoke(["answer", launch.jobId, "--question", pending.question.id, "--owner", launch.ownerId, "--json"], answerText));
      const waited = f.call("wait", launch.jobId, "--owner", launch.ownerId, "--json");
      const soft = expectedGuidance !== undefined;
      assert.equal(waited.status, soft ? 0 : 2, waited.stderr + waited.stdout);
      assert.deepEqual(f.acp.state().serverResponses.map(r => r.result.outcome.optionId), ["deny"]);
      const job = f.stored(launch.jobId);
      if (soft) {
        assert.equal(job.status, "completed");
        assert.deepEqual(job.result.blockers, []);
        assert.deepEqual(job.result.deniedActions, [{ code: "approval_denied", guidance: expectedGuidance, tool: "run_command", target: "node --test tests/c.test.mjs" }]);
        assert.deepEqual(job.report.deniedActions, [{ code: "approval_denied", tool: "run_command", target: "node --test tests/c.test.mjs", guidance: expectedGuidance }]);
        assert.match(job.result.notice, /denied action came with guidance/);
        assert.equal(job.result.unconsumedSteers, undefined, "denial guidance is not reported as an unconsumed steer");
      } else {
        assert.equal(job.status, "blocked");
        assert.equal(job.result.blockers[0].code, "approval_denied");
        assert.equal(job.report.blockers[0].code, "approval_denied");
        assert.equal("guidance" in job.result.blockers[0], false);
        assert.equal("guidance" in job.report.blockers[0], false);
      }
    });
  }
});

// In-memory mock host harness exercising the real native-agent.mjs hooks without subprocesses.
function mockedNativeHarness(scriptedFlow) {
  const repo = "/tmp/mock-native-repo";
  const store = new Map(), hooks = new Map(), controller = new AbortController();
  const agents = [{ id: "gemini-1", type: "fugato:gemini-native", name: "GeminiGrant", status: "running" }];
  const clone = value => JSON.parse(JSON.stringify(value));
  const answerCalls = [];
  let state = scriptedFlow.initial(), lastNonce = null;
  const spawnJson = (payload, code = 0) => {
    const result = Promise.resolve({ code, signal: null });
    async function* stream() {
      yield { stream: "stdout", text: `${JSON.stringify(payload)}\n` };
      return { code, signal: null };
    }
    return Object.assign(stream(), { result });
  };
  const jobWithNonce = () => ({ ...state.job, dispatchNonce: lastNonce, request: { backend: "antigravity", dispatchNonce: lastNonce } });
  const $ = {
    plugin: { name: "fugato", root: plugin },
    session: { id: async () => "native-grant-session", cwd: async () => repo, root: async () => repo, append: async () => ({ uuid: "u-1" }) },
    agent: { list: async () => agents },
    state: { get: async () => ({ version: 0 }), set: async () => ({ isSet: true, version: 1 }) },
    settings: { read: async () => ({}) },
    command: { list: async () => [] },
    store: {
      get: async key => (store.has(key) ? clone(store.get(key)) : undefined),
      keys: async () => [...store.keys()],
      delete: async key => { store.delete(key); },
      set: async (key, value) => { store.set(key, clone(value)); }
    },
    env: { get: async () => undefined, set: async () => {} },
    fs: { exists: async () => true, stat: async () => ({ kind: "dir", size: 0, mtimeMs: 0, realPath: repo }) },
    ui: { invalidate() {}, log() {} },
    clock: { now: async () => Date.now(), every: () => ({ cancel() {} }), after: () => ({ cancel() {} }) },
    process: {
      run: async argv => {
        if (argv[0] === "node" && argv[1] === "-p") return { exitCode: 0, stdout: `${process.execPath}\n`, stderr: "", isStdoutTruncated: false, isStderrTruncated: false };
        const sub = argv[2];
        if (sub === "status") {
          const payload = argv.includes("--all") ? { running: [jobWithNonce()], latestFinished: null, recent: [] } : { job: jobWithNonce() };
          return { exitCode: 0, stdout: JSON.stringify(payload), stderr: "", isStdoutTruncated: false, isStderrTruncated: false };
        }
        if (sub === "result") return { exitCode: 0, stdout: JSON.stringify(state.report), stderr: "", isStdoutTruncated: false, isStderrTruncated: false };
        return { exitCode: 0, stdout: "{}", stderr: "", isStdoutTruncated: false, isStderrTruncated: false };
      },
      spawn: request => {
        const sub = request.argv[2];
        if (sub === "task") {
          const idx = request.argv.indexOf("--dispatch-nonce");
          if (idx >= 0) lastNonce = request.argv[idx + 1];
          return spawnJson(state.report);
        }
        if (sub === "answer") {
          answerCalls.push({ questionId: request.argv[request.argv.indexOf("--question") + 1], input: request.input });
          state = scriptedFlow.onAnswer(request.input, state);
          return spawnJson(state.report);
        }
        return spawnJson(state.report);
      }
    }
  };
  const on = (name, matcher, handler) => {
    const fn = typeof matcher === "function" ? matcher : handler;
    const list = hooks.get(name) ?? [];
    list.push(fn);
    hooks.set(name, list);
    return { catch() {} };
  };
  registerPlugin(on);
  const invoke = async (name, event, next) => {
    const fns = hooks.get(name) ?? [];
    let current = Object.assign(next, { signal: controller.signal });
    for (let i = fns.length - 1; i >= 0; i--) {
      const fn = fns[i], down = current;
      current = Object.assign(ev => fn($, ev, down), { signal: controller.signal });
    }
    return current(event);
  };
  let turnNum = 0;
  const runTurn = async text => {
    const turnId = `turn-${++turnNum}`;
    if (turnNum === 1) {
      await invoke("agent.spawn", {
        tool_use_id: "spawn-1", prompt: text, description: "Native grant test",
        subagentType: "fugato:gemini-native", provider: { plugin: "fugato", tier: "user" },
        parentModel: "haiku", background: true, permissionMode: "default", fork: false,
        name: "GeminiGrant", cwd: repo
      }, async () => ({ model: "haiku", agentId: "gemini-1" }));
    }
    agents[0].status = "running";
    await invoke("turn.start", { agentId: "gemini-1", turnId, text }, async e => ({ turnId: e.turnId }));
    const stream = await invoke("turn.step", { agentId: "gemini-1", turnId, index: 0, model: "haiku", effort: "low", messageCount: 1 }, async function* () {
      assert.fail("native hook must handle the turn");
    });
    let item;
    do { item = await stream.next(); } while (!item.done);
    await invoke("turn.complete", { agentId: "gemini-1", turnId, answer: item.value.answer, durationMs: 1, isAborted: false, reason: "answer" }, async e => ({ text: e.answer }));
    agents[0].status = "completed";
    return JSON.parse(item.value.answer);
  };
  return { runTurn, answerCalls };
}

test("native adapter validator accepts Deny: <guidance> and job grants while refusing invalid answers", async () => {
  const mkPending = (id, text, options) => ({
    job: { id: "job-native-1", status: "running", backend: "antigravity", ownerId: "own-1", threadId: "t-1", sessionId: "native-grant-session", pendingQuestion: { id, kind: "action-approval", text, options } },
    report: { status: "needs_answer", jobId: "job-native-1", ownerId: "own-1", threadId: "t-1", backend: "antigravity", worker: "GeminiGrant", question: { id, kind: "action-approval", text, options } }
  });
  const q1Opts = ["Allow once", 'Allow "node --test" for this job', "Deny"];
  const q2Opts = ["Allow once", "Deny"];

  const h = mockedNativeHarness({
    initial: () => mkPending("q-1", "Run node --test tests/a.test.mjs", q1Opts),
    onAnswer: input => {
      if (input === 'Allow "node --test" for this job') return mkPending("q-2", "Run node --test a.mjs && echo done", q2Opts);
      if (input.startsWith("Deny:")) {
        return {
          job: { id: "job-native-1", status: "completed", backend: "antigravity", ownerId: "own-1", threadId: "t-1", sessionId: "native-grant-session" },
          report: { status: "completed", jobId: "job-native-1", ownerId: "own-1", threadId: "t-1", backend: "antigravity", worker: "GeminiGrant", summary: "Done.", notice: "One denied action came with guidance." }
        };
      }
      return {
        job: { id: "job-native-1", status: "blocked", backend: "antigravity", ownerId: "own-1", threadId: "t-1", sessionId: "native-grant-session" },
        report: { status: "blocked", jobId: "job-native-1", ownerId: "own-1", threadId: "t-1", backend: "antigravity", worker: "GeminiGrant", summary: "Denied." }
      };
    }
  });

  const q1 = await h.runTurn("Run sequence.");
  assert.equal(q1.status, "needs_answer");
  assert.deepEqual(q1.question.options, q1Opts);
  assert.match(q1.next, /Allow "node --test" for this job/);
  assert.match(q1.next, /Deny: <guidance>/);

  for (const bad of ["yes", "Allow", "Deny:", "Deny:   ", 'Allow "claude plugin test" for this job', `Deny: ${"z".repeat(1001)}`]) {
    const refused = await h.runTurn(`Answer ${q1.question.id}\n${bad}`);
    assert.equal(refused.status, "needs_answer", bad);
    assert.equal(refused.question.id, q1.question.id, bad);
    assert.ok(refused.notice, bad);
  }
  assert.deepEqual(h.answerCalls, []);

  // Accepts displayed 3-option job grant and formats the subsequent 2-option card without a grant option.
  const q2 = await h.runTurn(`Answer ${q1.question.id}\nAllow "node --test" for this job`);
  assert.equal(q2.status, "needs_answer");
  assert.deepEqual(q2.question.options, q2Opts);
  assert.equal(q2.next, `SendMessage to ${q2.worker}: "Answer ${q2.question.id}\nAllow once" (or Deny, or Deny: <guidance>)`);

  // Refuses a job-grant reply on a 2-option card without invoking answer.
  const refusedGrant = await h.runTurn(`Answer ${q2.question.id}\nAllow "node --test" for this job`);
  assert.equal(refusedGrant.status, "needs_answer");
  assert.equal(refusedGrant.question.id, q2.question.id);
  assert.match(refusedGrant.notice, /Deny: <guidance>/);
  assert.equal(h.answerCalls.length, 1);

  // Accepts Deny: <guidance> and delivers the exact body to answer.
  const guided = await h.runTurn(`Answer ${q2.question.id}\nDeny: use workspace_grep instead`);
  assert.equal(guided.status, "completed");
  assert.match(guided.notice, /denied action came with guidance/);
  assert.deepEqual(h.answerCalls, [
    { questionId: "q-1", input: 'Allow "node --test" for this job' },
    { questionId: "q-2", input: "Deny: use workspace_grep instead" }
  ]);
});

test("resumableDenial and mixed guided/plain denials keep both blockers without resuming in either order", async t => {
  assert.equal(resumableDenial({ kind: "acp-permission", code: "approval_denied", guidance: "Use workspace_edit." }), true);
  assert.equal(resumableDenial({ kind: "acp-permission", code: "approval_denied" }), false);
  assert.equal(resumableDenial({ kind: "acp-policy", code: "protected_home" }), true);
  assert.equal(resumableDenial({ kind: "acp-policy", code: "policy_error" }), false);

  const guidance = "Use workspace_edit.";
  for (const guidedFirst of [true, false]) {
    const f = turnFixture(t, "mixed-denials");
    let index = 0;
    const result = await f.run({
      onApprovalRequest: () => ((index++ === 0) === guidedFirst ? { decision: "deny", guidance } : { decision: "deny" })
    });
    assert.equal(f.acp.requests().filter(frame => frame.method === "session/prompt").length, 1);
    assert.deepEqual(result.blockers.map(({ code, guidance: g }) => [code, g]),
      [guidedFirst, !guidedFirst].map(guided => ["approval_denied", guided ? guidance : undefined]));
    assert.equal(result.denialResumes, undefined);
  }
});
