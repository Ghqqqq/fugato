import "./test-environment.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { makeTempDir, run } from "./helpers.mjs";
import { register, reportMarkdown } from "../plugins/codex/hooks/native-agent.mjs";
import { applyPreset } from "../plugins/codex/hooks/presets.mjs";
import { registerRoundtableNotifier, stopRoundtableMember } from "../plugins/codex/hooks/roundtable-notifier.mjs";
import { mapPermissionPolicy } from "../plugins/codex/scripts/lib/permission-policy.mjs";
import { validateAntigravityTask } from "../plugins/codex/scripts/lib/backends.mjs";
import { isC2Report } from "../plugins/codex/scripts/lib/report-delivery.mjs";
import { upsertJob, writeJobFile } from "../plugins/codex/scripts/lib/state.mjs";
import * as forum from "../plugins/codex/scripts/lib/forum.mjs";
import { resolveRoster } from "../plugins/codex/scripts/lib/roundtable-personas.mjs";

const native = "fugato:codex-native", gemini = "fugato:gemini-native", key = "native:v2:S:a";
const companionScript = fileURLToPath(new URL("../plugins/codex/scripts/codex-companion.mjs", import.meta.url));
const flag = (argv, name) => argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined;
const ok = value => ({ exitCode: 0, stdout: JSON.stringify(value), stderr: "" });
const noop = async e => e;
// Node 18 has no Promise.withResolvers.
const defer = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };

// Each registration has fresh in-process hooks over the same serialized host
// store. The runner tracks task intent, owner, question and thread separately.
function host() {
  const records = new Map(), jobs = new Map(), calls = [], timers = new Map();
  const row = { id: "a", type: native, name: "Ada", status: "running" };
  let hooks, serial = 0, time = 10000;
  const timer = (ms, fn) => {
    timers.set(ms, fn);
    return { cancel() { if (timers.get(ms) === fn) timers.delete(ms); } };
  };
  const h = {
    row, jobs, calls, timers,
    state: () => structuredClone(records.get(key)),
    advance: ms => { time += ms; },
    requests: verb => calls.filter(c => c.argv[2] === verb),
    report(job) {
      return { status: job.pendingQuestion ? "needs_answer" : job.status, jobId: job.id,
        worker: "Ada", summary: "Report", next: null, details: `fugato result '${job.id}' --details`,
        ...(job.pendingQuestion ? { question: job.pendingQuestion } : {}) };
    },
    launch(request) {
      const { argv } = request;
      const id = "task-" + (jobs.size + 1);
      const job = { id, sessionId: "S", dispatchSessionId: "S", dispatchNonce: flag(argv, "--dispatch-nonce"),
        ownerId: flag(argv, "--owner") || "owner-" + id, threadId: flag(argv, "--thread") || "thread-" + id,
        agentName: "Ada", status: "completed", request: { sandbox: flag(argv, "--turn-sandbox") || flag(argv, "--sandbox"),
          ...(row.type === gemini ? { backend: "antigravity" } : {}) } };
      jobs.set(id, job);
      return h.report(job);
    },
    run(argv) {
      if (argv[1] === "-p") return { exitCode: 0, stdout: "/host/node" };
      if (argv[2] === "status") {
        if (!argv.includes("--all")) return ok({ job: jobs.get(argv[3]) });
        return ok({ running: [...jobs.values()], latestFinished: null, recent: [] });
      }
      if (argv[2] === "result") return ok(h.report(jobs.get(argv[3])));
      if (argv[2] === "cancel") return ok({ jobId: argv[3], status: "cancelled", confirmation: "unconfirmed" });
      if (argv[2] === "forum") return ok({});
      throw new Error("Unexpected run " + argv[2]);
    },
    spawn(request) {
      const { argv } = request;
      if (argv[2] === "task") return h.launch(request);
      if (["answer", "wait", "result"].includes(argv[2])) return h.report(jobs.get(argv[3]));
      throw new Error("Unexpected spawn " + argv[2]);
    },
    reload() {
      hooks = new Map();
      register((event, matcher, fn) => {
        if (typeof matcher === "function") fn = matcher;
        hooks.set(event, fn);
        return { catch() {} };
      });
    },
    async invoke(event, input, next = noop) { return hooks.get(event)(h.$, input, next); },
    async spawnAgent(type = native, mode = "default", resume = false) {
      if (type) row.type = type;
      return h.invoke("agent.spawn", { tool_use_id: "use-" + ++serial,
        ...(type ? { subagentType: type } : {}), ...(resume ? { resume: { agentId: "a" } } : {}),
        permissionMode: mode, name: row.name }, async () => ({ agentId: "a" }));
    },
    async start(turnId, text) { await h.invoke("turn.start", { agentId: "a", turnId, text }); },
    async step(turnId) {
      const stream = await h.invoke("turn.step", { agentId: "a", turnId, index: 0 }, async function* () {
        assert.fail("Unexpected model call");
      });
      let chunk;
      do { chunk = await stream.next(); } while (!chunk.done);
      return JSON.parse(chunk.value.answer);
    },
    async turn(turnId, text = "Continue") { await h.start(turnId, text); return h.step(turnId); },
    async stop(turnId) { return h.invoke("turn.complete", { agentId: "a", turnId, isAborted: true }); },
    async feedback(report) {
      return h.invoke("classic.SubagentStop", { agent_id: "a", session_id: "S", stop_hook_active: false,
        last_assistant_message: JSON.stringify(report) }, () => ({ block: "Verify again" }));
    },
    async send(text, inbox) {
      return h.invoke("session.send", { to: "Ada", text }, e => { inbox.push(e.text); return { isDelivered: true }; });
    }
  };
  h.$ = {
    plugin: { root: "/plugin" }, clock: { now: async () => time, every: timer, after: timer },
    session: { id: async () => "S", root: async () => "/repo", cwd: async () => "/repo", append: async () => ({}) },
    env: { get: async () => undefined }, settings: { read: async () => ({}) }, agent: { list: async () => [row] },
    fs: { stat: async path => ({ kind: "dir", realPath: path }) }, ui: { invalidate() {}, log() {} },
    store: { get: async k => structuredClone(records.get(k)), keys: async () => [...records.keys()],
      set: async (k, v) => records.set(k, structuredClone(v)), delete: async k => records.delete(k) },
    process: {
      async run(argv, init) { calls.push({ kind: "run", argv, init, time }); return h.run(argv, init); },
      spawn(request) {
        calls.push({ kind: "spawn", ...request, time });
        const response = h.spawn(request);
        const result = Promise.resolve(response).then(
          value => ({ code: typeof value?.exitCode === "number" ? value.exitCode : 0 }),
          () => ({ code: 1 })
        );
        const stream = (async function* () {
          const value = await response;
          if (typeof value?.exitCode === "number") {
            if (value.stdout) yield { stream: "stdout", text: value.stdout };
            if (value.stderr) yield { stream: "stderr", text: value.stderr };
          } else {
            yield { stream: "stdout", text: JSON.stringify(value) + "\n" };
          }
        })();
        return Object.assign(stream, { result });
      }
    }
  };
  h.reload();
  return h;
}

const question = id => ({ id, text: "Choose a color", options: ["Blue"], kind: "question", expiresInSec: 60 });
function parked(h) {
  h.report = job => ({ status: "needs_answer", jobId: job.id, worker: "Ada", summary: "Choose",
    next: null, details: null, question: job.pendingQuestion ||= question("q1") });
  const launch = h.launch;
  h.launch = request => { const report = launch(request); h.jobs.get(report.jobId).status = "running"; return report; };
}

test("reload restores role presets and thread on typed and untyped resume across permission modes", async () => {
  for (const [role, typed] of [["implementer", false], ["reviewer", true]]) {
    const h = host(), type = "fugato:codex-" + role;
    await h.spawnAgent(type);
    h.reload();
    assert.equal((await h.turn("lost")).blockers[0].code, "native_binding_unavailable");
    // Old bindings could have persisted the type alone.
    const old = h.state(); delete old.preset; await h.$.store.set(key, old);
    for (const mode of ["default", "plan", "default"]) {
      h.reload();
      await h.spawnAgent(typed ? type : null, mode, true);
      const beforeCount = h.requests("task").length;
      assert.equal((await h.turn("t" + beforeCount)).status, "completed");
      const { argv, input } = h.requests("task").at(-1);
      assert.equal(flag(argv, "--agent-type"), type);
      assert.equal(flag(argv, "--claude-permission-mode"), mode);
      if (beforeCount > 0) assert.equal(flag(argv, "--thread"), "thread-task-1");
      assert.ok(flag(argv, "--sandbox"));
      assert.equal(flag(argv, "--turn-sandbox") || flag(argv, "--sandbox"),
        role === "implementer" && mode !== "plan" ? "workspace-write" : "read-only");
      assert.match(input, new RegExp("^Codex " + role + " role:"));
    }
  }
});

test("plan mode uses a temporary turn-sandbox restriction alongside the implementer ceiling", async () => {
  const h = host(), type = "fugato:codex-implementer";
  let inherited;
  for (const mode of ["plan", "default"]) {
    await h.spawnAgent(type, mode, !!inherited);
    assert.equal((await h.turn(mode)).status, "completed");
    const { argv } = h.requests("task").at(-1);
    assert.equal(flag(argv, "--sandbox"), "workspace-write");
    assert.equal(flag(argv, "--turn-sandbox"), mode === "plan" ? "read-only" : undefined);
    const policy = mapPermissionPolicy({ mode, explicitSandbox: inherited || flag(argv, "--sandbox") });
    inherited = policy.explicitSandbox;
    assert.equal(policy.sandbox, mode === "plan" ? "read-only" : "workspace-write");
  }
  const caller = host();
  await caller.spawnAgent(native, "plan");
  await caller.turn("caller", "DUET: --sandbox read-only\nKeep this ceiling");
  assert.equal(flag(caller.requests("task")[0].argv, "--sandbox"), "read-only");
});

test("fresh recycled id starts a new reviewer job even after a reload", async () => {
  for (const pending of [true, false]) {
    const h = host();
    if (pending) parked(h);
    await h.spawnAgent("fugato:codex-implementer");
    await h.turn("old");
    h.reload();
    await h.spawnAgent("fugato:codex-reviewer");
    const result = await h.turn("new", "Review");
    assert.equal(result.jobId, "task-2");
    const request = h.requests("task").at(-1);
    assert.ok(request.argv.includes("--fresh"));
    assert.equal(flag(request.argv, "--sandbox"), "read-only");
    assert.match(request.input, /^Codex reviewer role:/);
    assert.equal(h.requests("answer").length, 0);
  }
});

test("refused fresh admission on a reused agent id never leaves the predecessor binding usable on retry", async () => {
  const guardKey = "native:binding-failed:v1:S:a";
  const h = host();
  parked(h);
  await h.spawnAgent("fugato:codex-implementer");
  await h.turn("old");
  const predecessor = h.state();
  assert.equal(predecessor.jobId, "task-1");
  h.reload();
  await h.spawnAgent("fugato:codex-reviewer");
  const refusal = await h.turn("refused", "x".repeat(65537));
  assert.equal(refusal.status, "blocked");
  assert.equal(refusal.blockers[0].code, "native_message_too_large");
  assert.equal(h.state(), undefined);
  assert.equal(await h.$.store.get(guardKey), undefined);
  assert.equal(h.requests("task").length, 1);
  assert.equal(h.requests("answer").length, 0);

  // Same-module, post-reload, and resumed retries must all fail closed.
  assert.equal((await h.turn("retry-same", "Blue")).blockers[0].code, "native_binding_gone");
  h.reload();
  assert.equal((await h.turn("retry-reload", "Blue")).blockers[0].code, "native_binding_gone");
  h.reload();
  await h.spawnAgent("fugato:codex-reviewer", "default", true);
  assert.equal((await h.turn("retry-resume", "Blue")).blockers[0].code, "native_binding_gone");
  assert.equal(h.requests("task").length, 1);
  assert.equal(h.requests("answer").length, 0);

  // Only a new fresh spawn starts a replacement read-only reviewer job.
  h.reload();
  await h.spawnAgent("fugato:codex-reviewer");
  const replacement = await h.turn("replacement", "Review the replacement task.");
  assert.equal(replacement.jobId, "task-2");
  assert.notEqual(h.state().threadId, predecessor.threadId);
  assert.ok(h.requests("task").at(-1).argv.includes("--fresh"));
  assert.equal(flag(h.requests("task").at(-1).argv, "--sandbox"), "read-only");
});

test("two pending answers keep the first displayed question across the host queue and reload", async () => {
  const h = host(), inbox = [];
  parked(h);
  await h.spawnAgent(); await h.turn("ask");
  h.row.status = "idle";
  await Promise.all([h.send("Blue", inbox), h.send("Blue", inbox)]);
  const spawn = h.spawn;
  h.spawn = request => {
    if (request.argv[2] === "answer") h.jobs.get("task-1").pendingQuestion = question("q2");
    return spawn(request);
  };
  const receive = (turn, text) => h.turn(turn, "The coordinator sent a message while you were working:\n" + text +
    "\n\nAddress this before completing your current task.");
  assert.equal((await receive("answer", inbox.shift())).question.id, "q2");
  h.reload();
  assert.equal((await receive("stale", inbox.shift())).question.id, "q2");
  assert.deepEqual(h.requests("answer").map(r => [flag(r.argv, "--question"), r.input]), [["q1", "Blue"]]);
});

test("a deferred steer cannot answer the question displayed before its delivery", async () => {
  const h = host(), inbox = [];
  await h.spawnAgent(); await h.turn("start");
  const run = h.run;
  h.run = argv => argv[2] === "steer" ? ok({ jobId: "task-1", status: "deferred", fallback: true,
    deliveryId: flag(argv, "--delivery-id") }) : run(argv);
  await h.send("Blue", inbox);
  const job = h.jobs.get("task-1");
  job.status = "running"; job.pendingQuestion = question("q1");
  await h.$.store.set(key, { ...h.state(), status: "needs_answer", questionId: "q1", answer: h.report(job) });
  h.reload();
  assert.equal((await h.turn("delivery", inbox.shift())).question.id, "q1");
  assert.equal(h.requests("answer").length, 0);
});

test("owner stop skips cancel after known ownership movement and honors atomic refusal", async () => {
  const moved = host();
  await moved.spawnAgent(); await moved.turn("t");
  Object.assign(moved.jobs.get("task-1"), { sessionId: "adopter", ownerId: "new" });
  await moved.stop("t");
  assert.equal(moved.requests("cancel").length, 0);

  const h = host();
  await h.spawnAgent(); await h.turn("t");
  h.jobs.get("task-1").status = "running";
  const run = h.run;
  h.run = argv => argv[2] === "cancel" ? { ...ok({ status: "ownership_moved" }), exitCode: 2 } : run(argv);
  await h.stop("t");
  const cancel = h.requests("cancel")[0];
  assert.equal(flag(cancel.argv, "--owner"), "owner-task-1");
  assert.equal(flag(cancel.argv, "--session"), "S");
  assert.deepEqual(h.calls.slice(h.calls.indexOf(cancel) + 1), []);
  assert.equal(h.state().cancellation, undefined);
});

test("predecessor progress cannot replace new Gemini follow-up handles", async () => {
  const h = host();
  await h.spawnAgent(gemini); await h.turn("t1");
  const run = h.run, entered = defer(), release = defer(), progressGate = defer(), newJob = defer();
  let oldReads = 0;
  h.run = async argv => {
    if (argv[2] === "status" && argv[3] === "task-1") {
      if (++oldReads === 1) { entered.resolve(); await release.promise; }
      else await progressGate.promise;
    }
    if (argv[2] === "status" && argv[3] === "task-2") newJob.resolve();
    return run(argv);
  };
  const follow = h.turn("t2");
  await entered.promise;
  const early = h.timers.get(1500)();
  await new Promise(resolve => setImmediate(resolve));
  release.resolve();
  await newJob.promise;
  await new Promise(resolve => setImmediate(resolve));
  progressGate.resolve(); await early;
  const result = await follow;
  assert.equal(result.status, "completed");
  assert.equal(result.jobId, "task-2");
  assert.equal(h.state().jobId, "task-2");
  assert.equal(h.state().intent.nonce, "S:a:t2");
});

test("interrupted turns suppress new and already-pending stop feedback", async () => {
  for (const late of [false, true]) {
    const h = host();
    await h.spawnAgent();
    const report = await h.turn("t");
    const interrupt = () => Object.assign(h.jobs.get(report.jobId), { status: "cancelled", interruptionConfirmed: true });
    if (!late) interrupt();
    const observed = await h.feedback(report);
    if (!late) assert.equal(observed.block, undefined);
    else { assert.ok(observed.block); interrupt(); }
    await h.step("t");
    assert.equal(h.requests("task").length, 1);
    assert.equal((await h.turn("parent", "Explicit follow-up")).jobId, "task-2");
  }
});

test("projected turnEnded resolves failed Gemini and Codex feedback paths", async () => {
  for (const type of [gemini, native]) {
    const h = host();
    await h.spawnAgent(type);
    const report = await h.turn("t");
    const job = h.jobs.get(report.jobId);
    Object.assign(job, { status: "failed", turnEnded: true });
    if (type === gemini) assert.equal((await h.turn("follow")).jobId, "task-2");
    else {
      assert.ok((await h.feedback(report)).block);
      assert.equal((await h.step("t")).jobId, "task-2");
    }
  }
});

test("owner stop budgets interruption before slow roundtable bookkeeping", async () => {
  const h = host();
  await h.spawnAgent(); await h.turn("t");
  const job = h.jobs.get("task-1"); job.status = "running";
  await h.$.store.set(key, { ...h.state(), roundtable: { roomId: "rt-abc-def", persona: "critic" } });
  h.reload();
  const run = h.run;
  h.run = (argv, init) => {
    if (argv[1] === "-p") h.advance(Math.min(5100, init.timeoutMs));
    if (argv[2] === "forum") h.advance(Math.min(900, init.timeoutMs));
    return run(argv, init);
  };
  await h.stop("t");
  const cancel = h.requests("cancel")[0], forumCall = h.requests("forum")[0];
  assert.ok(cancel);
  assert.ok(cancel.time < 14500);
  assert.ok(forumCall && h.calls.indexOf(cancel) < h.calls.indexOf(forumCall));
});

test("restore only the start context of a definitely unlaunched task", async () => {
  for (const ambiguous of [false, true]) {
    const h = host();
    await h.spawnAgent();
    await h.invoke("classic.SubagentStart", { agent_id: "a", session_id: "S", agent_type: native },
      () => ({ additionalContext: ["Required startup context"] }));
    const spawn = h.spawn;
    h.spawn = () => {
      if (ambiguous) return Promise.reject(new Error("Lost pipe"));
      throw new Error("spawn refused");
    };
    assert.equal((await h.turn("t")).status, "blocked");
    h.spawn = spawn; h.reload();
    if (ambiguous) {
      assert.equal((await h.turn("retry")).status, "blocked");
      assert.equal(h.requests("task").length, 1);
    } else {
      assert.equal((await h.turn("retry")).status, "completed");
      assert.match(h.requests("task").at(-1).input, /Required startup context/);
      await h.turn("again");
      assert.doesNotMatch(h.requests("task").at(-1).input, /Required startup context/);
    }
  }
});

test("failed, claimed and omitted checks cannot establish a pass in reportMarkdown", () => {
  const report = { status: "completed", worker: "Ada", jobId: "task-1", summary: "Done", next: null, details: null,
    checks: { ran: ["npm test: exit 1, failed"], claimed: ["manual check"], omitted: 3, failed: 1 } };
  const card = JSON.stringify(reportMarkdown({ text: JSON.stringify(report) }, { viewport: { columns: 100 } }));
  assert.match(card, /1 shown/); assert.match(card, /1 failed/); assert.match(card, /3 not shown/); assert.doesNotMatch(card, /passed/);
});

test("release only the reservation token of a denied pre-spawn Agent call", async () => {
  const h = host(), run = h.run;
  const names = new Map();
  h.run = argv => {
    if (argv[2] !== "reserve-name") return run(argv);
    const token = flag(argv, "--release-token");
    if (token) { assert.ok(names.delete(token)); return ok({ released: true }); }
    const name = names.size ? "Turing" : "Ada"; names.set("token-" + name, name); return ok({ name, token: "token-" + name });
  };
  const call = (id, next) => h.invoke("tool.call", { tool: "Agent", tool_use_id: id, name: "Ada", subagent_type: native }, next);
  assert.deepEqual(await call("deny", () => ({ deny: "denied" })), { deny: "denied" });
  h.reload();
  let selected;
  await call("retry", e => { selected = e.name; return { result: {} }; });
  assert.equal(selected, "Ada");
  assert.deepEqual([...names.values()], ["Ada"]);
  assert.equal(h.requests("reserve-name").filter(r => r.argv.includes("--release-token")).length, 1);
});

test("native next fits the final 2000-byte UTF-8 compact report", async () => {
  const h = host(), basic = h.report;
  h.report = job => {
    const report = { ...basic(job), changedFiles: ["src/" + "界".repeat(225), "lib/" + "é".repeat(230), "test/file"] };
    const { summary, ...envelope } = report;
    report.changedFiles[2] += "x".repeat(1996 - Buffer.byteLength(JSON.stringify(envelope)));
    assert.ok(isC2Report(report));
    return report;
  };
  await h.spawnAgent();
  const report = await h.turn("t");
  assert.ok(isC2Report(report));
  assert.equal(report.next, "SendMessage to Ada to continue");
  assert.equal(report.changedFiles.length + report.changedFilesOmitted, 3);
});

test("quoted Windows drive and UNC paths reach stat with original separators", async () => {
  for (const cwd of [String.raw`C:\work tree\pkg`, String.raw`\\server\share\work tree`]) {
    const h = host(), paths = [];
    h.$.fs.stat = async p => { paths.push(p); return { kind: "dir", realPath: p }; };
    h.$.session.cwd = async () => "C:\\base";
    await h.spawnAgent(); await h.turn("t", `DUET: --cwd "${cwd}"\nWork here`);
    assert.deepEqual(paths.slice(-2), [cwd, "/plugin/scripts/codex-companion.mjs"]);
    assert.equal(h.requests("task")[0].cwd, cwd);
  }
});

test("native replay delivers the companion's recovered launch stop without a new task", async () => {
  for (const [reason, status] of [["cancelled_by_user", "cancelled"], ["owner_lost", "interrupted"]]) {
    const h = host(), cwd = makeTempDir("native-recover-");
    await h.spawnAgent();
    await h.turn("first");
    const { jobId, threadId, answeredTurn, answer, finishedAt, ...intentOnly } = h.state();
    const job = { ...h.jobs.get(jobId), id: "task-" + reason, workspaceRoot: cwd, jobClass: "task", status: "queued",
      createdAt: "2000-01-01T00:00:00Z", threadId: null, launcherPid: 2147483647, turnSubmission: null, cancelRequested: { reason } };
    upsertJob(cwd, job); writeJobFile(cwd, job.id, job);
    h.jobs.clear();
    h.jobs.set(job.id, job);
    await h.$.store.set(key, { ...intentOnly, status: "running" });
    h.reload();
    h.spawn = ({ argv }) => {
      assert.equal(argv[2], "wait");
      const result = run(process.execPath, [companionScript, "wait", job.id, "--direct", "--session", "S",
        "--owner", flag(argv, "--owner"), "--timeout-sec", "1"], { cwd });
      const snapshot = run(process.execPath, [companionScript, "status", job.id, "--json", "--session", "S"], { cwd });
      h.jobs.set(job.id, JSON.parse(snapshot.stdout).job);
      return { exitCode: result.status, stdout: result.stdout, stderr: result.stderr };
    };
    const replay = await h.step("first");
    assert.equal(replay.status, status);
    assert.equal(h.state().answer.status, status);
    assert.equal(h.requests("task").length, 1);
  }
});

test("dispatch intents and nonce recovery enforce owner identity across rotation and adoption", async () => {
  // 1. Adopted dispatch recognized during rejected-launch nonce lookup without closing agent.
  {
    const h = host(), launch = h.launch;
    await h.spawnAgent();
    h.$.process.spawn = request => {
      const { jobId } = launch(request);
      Object.assign(h.jobs.get(jobId), { sessionId: "adopter", ownerId: "replacement" });
      return Object.assign((async function* () {
        yield { stream: "stdout", text: JSON.stringify({ status: "error", summary: "Lost original wait" }) };
      })(), { result: Promise.resolve({ code: 1 }) });
    };
    assert.match((await h.turn("t")).summary, /ownership moved/i);
    assert.equal(await h.$.store.get("native:closed:v1:S:a"), undefined);
  }
  // 2. Unbound intent refused after same-session owner rotation.
  {
    const h = host(), launch = h.launch;
    h.launch = request => {
      const report = launch(request), job = h.jobs.get(report.jobId);
      Object.assign(job, { retiredOwnerIds: [job.ownerId], ownerId: "replacement" });
      return report;
    };
    await h.spawnAgent();
    assert.equal((await h.turn("t")).status, "blocked");
    assert.notEqual(h.state().ownerId, "replacement");
    assert.equal(h.requests("wait").length, 0);
  }
  // 3. Task intent persists ownerId and rejects rotated owner on intent-only recovery.
  {
    const h = host();
    await h.spawnAgent();
    const first = await h.turn("first"), before = h.state();
    assert.equal(before.intent.kind, "task");
    assert.equal(before.intent.ownerId, "owner-task-1");
    Object.assign(h.jobs.get(first.jobId), { status: "running", ownerId: "replacement-owner" });
    const { jobId: _j, ownerId: _o, answeredTurn: _at, answer: _a, finishedAt: _f, ...intentOnly } = before;
    await h.$.store.set(key, { ...intentOnly, status: "running" });
    h.reload();
    const recovered = await h.step("first");
    assert.equal(recovered.status, "blocked");
    assert.match(recovered.summary, /ownership|owner/i);
    assert.equal(h.state().intent.ownerId, "owner-task-1");
    assert.equal(h.requests("wait").length, 0);
  }
  // 4. Answer intent rejects rotated owner before accepting the handle.
  {
    const h = host(), spawn = h.spawn;
    parked(h); await h.spawnAgent();
    const asked = await h.turn("ask");
    assert.equal(h.state().intent.ownerId, "owner-task-1");
    h.spawn = request => {
      if (request.argv[2] === "answer") {
        Object.assign(h.jobs.get(asked.jobId), { pendingQuestion: null, status: "completed", ownerId: "replacement-owner" });
      }
      return spawn(request);
    };
    const answered = await h.turn("reply", "Blue");
    assert.equal(answered.status, "blocked");
    assert.match(answered.summary, /ownership|owner/i);
    assert.equal(h.state().intent.kind, "answer");
    assert.equal(h.requests("wait").length, 0);
  }
});

test("native DUET header accepts --ultrafast, rejects combinations/inline values/Gemini, and updates guide/presets", async () => {
  assert.deepEqual(
    applyPreset({ flags: ["--ultrafast"], brief: "Check." }, { rolePrompt: null, sandbox: null, speed: "fast" }).flags,
    ["--ultrafast"]
  );
  const h = host();
  const composed = await h.invoke("prompt.compose", { tools: ["Agent"] }, async () => ({ sections: [] }));
  const guide = composed.sections.find(section => section.id === "fugato:native-dispatch");
  assert.ok(guide, "expected fugato:native-dispatch guide section");
  assert.match(guide.text, /--fast\|--normal\|--ultrafast/);

  await h.spawnAgent(native);
  const accepted = await h.turn("ok", "DUET: --model gpt-6.2-sol --effort high --ultrafast\nInspect the code.");
  assert.equal(accepted.status, "completed");
  assert.ok(h.requests("task").at(-1).argv.includes("--ultrafast"));

  for (const [i, bad] of ["DUET: --fast --ultrafast", "DUET: --normal --ultrafast", "DUET: --fast --normal",
    "DUET: --ultrafast=true", "DUET: --ultrafast=false"].entries()) {
    const badHost = host();
    await badHost.spawnAgent(native);
    const blocked = await badHost.turn("bad-" + i, `${bad}\nNever launch.`);
    assert.equal(blocked.status, "blocked", bad);
    assert.match(blocked.summary, /Invalid DUET header\. Allowed flags: .*--fast\/--normal\/--ultrafast/, bad);
    assert.equal(badHost.requests("task").length, 0, "invalid DUET headers must not spawn companion");
  }

  const g = host();
  g.spawn = request => {
    assert.equal(request.argv[2], "task");
    assert.equal(flag(request.argv, "--backend"), "antigravity");
    assert.ok(request.argv.includes("--ultrafast"));
    try {
      validateAntigravityTask({ options: { ultrafast: true }, sandbox: flag(request.argv, "--sandbox") ?? "danger-full-access" });
      assert.fail("expected validateAntigravityTask to reject --ultrafast");
    } catch (error) {
      return { exitCode: 1, stdout: JSON.stringify({ status: "error", summary: error.message }) + "\n", stderr: "" };
    }
  };
  await g.spawnAgent(gemini);
  const geminiBlocked = await g.turn("gem", "DUET: --ultrafast\nNever launch Gemini.");
  assert.equal(geminiBlocked.status, "blocked");
  assert.match(geminiBlocked.summary, /--ultrafast is only supported by the Codex backend\./);
});

function notifierFixture({ sessionId = "rt-session", cwd = "/repo", runImpl }) {
  const hooks = new Map(), timers = new Map(), notices = [], store = new Map();
  registerRoundtableNotifier((name, fn) => { hooks.set(name, fn); return { catch() {} }; });
  let tick;
  const $ = {
    session: { id: async () => sessionId, root: async () => cwd, append: async args => { notices.push(args); return {}; } },
    store: { get: async k => store.get(k), keys: async () => [...store.keys()],
      set: async (k, v) => store.set(k, v), delete: async k => store.delete(k) },
    env: { get: async () => null }, plugin: { root: path.dirname(path.dirname(companionScript)) },
    clock: { now: async () => 1000, every: (_ms, cb) => { tick = cb; return { cancel() {} }; },
      after: (ms, cb) => { timers.set(ms, cb); return { cancel() { timers.delete(ms); } }; } },
    process: { run: async (argv, options) => {
      if (argv[0] === "node" && argv[1] === "-p") return { exitCode: 0, stdout: process.execPath };
      return runImpl(argv, options);
    } }
  };
  return { $, notices, store, timers, tick: () => tick(),
    start: () => hooks.get("session.start")($, {}, async () => {}),
    end: () => hooks.get("session.end")($, { sessionId }, async () => {}) };
}

test("a lease-free owner stop bounds forum sync by its explicit deadline", async () => {
  const calls = [];
  const { $ } = notifierFixture({
    runImpl: async (argv, options) => {
      calls.push({ member: flag(argv, "--member"), status: flag(argv, "--status"), timeoutMs: options.timeoutMs });
      return ok({});
    }
  });
  const state = persona => ({ session: "rt-session", cwd: "/repo", agentId: persona, roundtable: { roomId: "rt-unit-1", persona } });
  const now = await $.clock.now();
  await stopRoundtableMember($, state("critic"), undefined, now + 125);
  await assert.rejects(stopRoundtableMember($, state("improver"), undefined, now), /deadline expired/);
  assert.deepEqual(calls, [{ member: "critic", status: "stopped", timeoutMs: 125 }]);
  await stopRoundtableMember($, state("improver"));
  assert.deepEqual(calls.map(c => [c.member, c.timeoutMs]), [["critic", 125], ["improver", 1000]]);
});

test("resuming a roundtable session retains the acknowledged room cursor even with a new host store", async t => {
  const root = makeTempDir("rt-resume-"), cwd = path.join(root, "workspace");
  fs.mkdirSync(cwd);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { ...process.env, CODEX_COMPANION_HOME: path.join(root, "isolated"), CODEX_COMPANION_SESSION_ID: "rt-resume" };
  const room = forum.createRoom({ goal: "Verify resume", sessionId: "rt-resume", workspaceRoot: cwd,
    members: resolveRoster({ roles: ["critic", "improver"] }) }, env);
  const runImpl = async (argv, options) => {
    const result = run(process.execPath, [companionScript, ...argv.slice(2)], { cwd, env, input: options.stdin || "" });
    return { exitCode: result.status, stdout: result.stdout };
  };
  const h = notifierFixture({ sessionId: "rt-resume", cwd, runImpl });
  forum.postEvent(room.roomId, "critic", { kind: "finding", body: "First", mentions: ["chair"] }, env);
  await h.start(); await h.tick(); assert.equal(h.notices.length, 1);
  await h.end();
  const resumed = notifierFixture({ sessionId: "rt-resume", cwd, runImpl });
  await resumed.start();
  try {
    await resumed.tick(); assert.equal(resumed.notices.length, 0);
    forum.postEvent(room.roomId, "critic", { kind: "finding", body: "Second", mentions: ["chair"] }, env);
    await resumed.tick(); assert.equal(resumed.notices.length, 1);
    assert.match(JSON.stringify(resumed.notices), /#2 finding/);
  } finally { await resumed.end(); }
});

test("a stalled store write cannot hold session end or delivery in another session", async () => {
  const makeStub = (sessionId, roomId, title) => notifierFixture({
    sessionId,
    runImpl: async argv => {
      if (argv[2] === "forum" && argv[3] === "pending") {
        return ok([{ roomId, name: "chair", roomStatus: "open", events: [{ seq: 1, kind: "finding", title }] }]);
      }
      if (argv[2] === "roundtable" && argv[3] === "status") return ok({ status: "open", sessionId });
      if (argv[2] === "forum" && argv[3] === "ack") return ok({});
      throw new Error("Unexpected notifier command " + argv.slice(2).join(" "));
    }
  });
  const first = makeStub("rt-stall-1", "rt-room-1", "First");
  const second = makeStub("rt-stall-2", "rt-room-2", "Second");
  const gate = defer(), waiting = defer();
  const write = first.$.store.set;
  first.$.store.set = async (...args) => { waiting.resolve(); await gate.promise; return write(...args); };
  await first.start(); await second.start();
  const active = first.tick(); await waiting.promise;
  first.timers.get(32000)(); await active;
  const otherTick = second.tick();
  let ended = false;
  const end = first.end().then(() => { ended = true; });
  try {
    await new Promise(resolve => setImmediate(resolve));
    first.timers.get(1000)?.();
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(ended, "session teardown exceeded its clock deadline");
    assert.equal(second.notices.length, 1, "another session must write independently");
  } finally {
    gate.resolve(); await end; await otherTick; await second.end();
  }
  assert.equal(first.notices.length, 0, "an expired delivery cannot append after its write resumes");
});
