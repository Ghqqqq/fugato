import test from 'node:test';
import assert from 'node:assert/strict';
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { lifecycleHarness } from './fake-codex-fixture.mjs';
import { runTrackedJob } from '../plugins/codex/scripts/lib/tracked-jobs.mjs';
import { readAppServerTurn } from '../plugins/codex/scripts/lib/codex.mjs';
import { readyBroker, requireLocalSockets } from './helpers.mjs';
const {
  fs, path, makeTempDir, resolveStateDir, run, writeJobFile, upsertJob, readJobFile, resolveJobFile, script, alive, fixture, json, direct, waitUntil
} = await lifecycleHarness();

const storedJob = (f, id) => readJobFile(path.join(resolveStateDir(f.repo, f.env), "jobs", `${id}.json`));
const reads = f => f.requests().filter(request => request.method === "thread/read");

test("automatic inferred-turn recheck reconciles without a command and remains bounded", async t => {
  await t.test("broker interruption after the answer is recovered automatically; duplicates do nothing", async () => {
    // The broker intentionally waits four seconds before retiring an abandoned stream.
    const f = fixture("inferred-final:running");
    Object.assign(f.env, { CODEX_COMPANION_INFERRED_RECHECK_MS: "6000", CODEX_COMPANION_INFERRED_RECHECK_RETRY_MS: "7000" });
    assert.equal(run(process.execPath, [path.join(f.dir, "codex"), "app-server"], { cwd: f.repo, env: f.env, input: "" }).status, 0);
    fs.writeFileSync(path.join(f.dir, "fake-codex-state.json"), JSON.stringify({ ...f.state(), allowInterrupt: true }));
    const first = direct(f.call("task", "--fresh", "--direct", "--quiet", "fixture"));
    const original = storedJob(f, first.jobId);
    assert.equal(original.result.inferredCompletion, true);
    assert.equal(original.result.turnEnded, false);
    const resolved = await waitUntil(() => {
      const current = storedJob(f, original.id);
      return current.recovery?.status === "recovered" && current;
    });
    assert.equal(resolved.status, "completed"); assert.equal(resolved.result.turnEnded, true);
    assert.equal(resolved.recovery.turnStatus, "interrupted");
    assert.deepEqual([resolved.recovery.threadId, resolved.recovery.turnId], [original.threadId, original.turnId]);
    assert.equal(resolved.result.rawOutput, original.result.rawOutput);
    assert.equal(JSON.parse(fs.readFileSync(resolved.resultFile)).recovery.status, "recovered");
    assert.equal(f.requests().filter(r => r.method === "turn/start").length, 1);
    const serverId = f.requests().find(r => r.method === "turn/start").serverId;
    const interrupts = f.requests().filter(r => r.method === "turn/interrupt");
    assert.ok(interrupts.length >= 1 && interrupts.every(r => r.serverId === serverId));
    assert.equal(reads(f).length, 2, "confirmation plus one automatic recheck");
    await waitUntil(() => !alive(resolved.inferredRecheck.pid));
    const dup = f.call("inferred-turn-recheck", original.id, "--cwd", f.repo);
    assert.equal(dup.status, 0); assert.equal(dup.stdout, ""); assert.equal(dup.stderr, "");
    assert.equal(reads(f).length, 2, "already recovered jobs make no additional reads");
  });

  await t.test("privateWhenBusy reads a turn privately while the shared broker is occupied", async t => {
    if (!await requireLocalSockets(t)) return;
    const f = fixture("w5-working");
    const broker = await readyBroker(f.repo, f.env);
    t.after(broker.close);
    const brokerServerPid = f.state().launches.at(-1).pid;
    const launch = json(f.call("task", "--fresh", "--detached", "--json", "fixture"));
    try {
      const active = await waitUntil(() => { const current = storedJob(f, launch.jobId); return current.turnId && current; });
      const previousHome = process.env.CODEX_COMPANION_HOME;
      process.env.CODEX_COMPANION_HOME = f.env.CODEX_COMPANION_HOME;
      let startsBefore, snapshot;
      try {
        await assert.rejects(() => readAppServerTurn(f.repo, { threadId: active.threadId, turnId: active.turnId }, { env: f.env }));
        startsBefore = f.state().appServerStarts;
        snapshot = await readAppServerTurn(f.repo, { threadId: active.threadId, turnId: active.turnId }, { env: f.env, privateWhenBusy: true });
      } finally {
        process.env.CODEX_COMPANION_HOME = previousHome;
      }
      assert.equal(snapshot.turnId, active.turnId);
      assert.equal(snapshot.turnStatus, "inProgress");
      assert.equal(f.state().appServerStarts, startsBefore + 1);
      assert.notEqual(reads(f).at(-1).serverId, brokerServerPid, "privateWhenBusy falls back to a private runtime when the shared broker is busy");
    } finally {
      f.call("cancel", launch.jobId, "--json");
    }
  });

  await t.test("a still-running turn stops after two attempts", () => {
    const f = fixture("inferred-final:running");
    Object.assign(f.env, { CODEX_COMPANION_INFERRED_RECHECK_MS: "1", CODEX_COMPANION_INFERRED_RECHECK_RETRY_MS: "1" });
    const now = Math.floor(Date.now() / 1000), iso = new Date().toISOString();
    fs.writeFileSync(path.join(f.dir, "fake-codex-state.json"), JSON.stringify({
      appServerStarts: 0, threads: [{ id: "thr_1", cwd: f.repo, createdAt: now, updatedAt: now,
        turns: [{ id: "turn_1", status: "inProgress", items: [], startedAt: now, completedAt: null }] }]
    }));
    const id = "recheck-bounded", previousHome = process.env.CODEX_COMPANION_HOME;
    const record = { id, jobClass: "task", workspaceRoot: f.repo, status: "completed", threadId: "thr_1", turnId: "turn_1",
      createdAt: iso, completedAt: iso, pid: null,
      result: { status: 0, rawOutput: "captured", inferredCompletion: true, turnEnded: false },
      inferredRecheck: { threadId: "thr_1", turnId: "turn_1", completedAt: iso, scheduledAt: iso } };
    process.env.CODEX_COMPANION_HOME = f.env.CODEX_COMPANION_HOME;
    try { writeJobFile(f.repo, id, record); upsertJob(f.repo, record); }
    finally { process.env.CODEX_COMPANION_HOME = previousHome; }
    const helper = () => f.call("inferred-turn-recheck", id, "--cwd", f.repo);
    const first = helper();
    assert.equal(first.status, 0, first.stderr); assert.equal(first.stdout, ""); assert.equal(first.stderr, "");
    const resolved = storedJob(f, id);
    assert.equal(resolved.recovery.status, "running");
    assert.equal(resolved.status, "completed");
    assert.equal(resolved.result.turnEnded, false);
    assert.equal(reads(f).length, 2, "stops after exactly two automatic checks");
    assert.equal(helper().status, 0);
    assert.equal(reads(f).length, 2, "exhausted helper is never restarted");
  });

  await t.test("terminal commits exclude confirmed, cancelled and review jobs; spawn errors stay optional", async t => {
    const cwd = makeTempDir(), spawns = [], fallbacks = [];
    const spawnSync = cp.spawnSync;
    let unrefs = 0, fault = null;
    t.mock.method(cp, "spawnSync", (command, args, options) => {
      if (command !== process.execPath || args[0] !== "--input-type=module") return spawnSync(command, args, options);
      const target = JSON.parse(args.at(-1));
      spawns.push({ command: target.command, args: target.args, detached: target.options.detached, stdio: target.options.stdio, home: options.env.CODEX_COMPANION_HOME });
      assert.equal(readJobFile(resolveJobFile(cwd, target.args[2])).status, "completed");
      if (fault) throw new Error("fixture launcher failure");
      return { status: 0, stdout: "2147483646\n" };
    });
    t.mock.method(cp, "spawn", (_command, args) => {
      fallbacks.push(args[2]);
      if (fault === "sync") throw new Error("fixture fallback failure");
      return { pid: 2147483647, once() {}, unref: () => { unrefs++; } };
    });
    syncBuiltinESMExports();
    t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
    const cases = [
      { id: "confirmed", payload: { turnEnded: true } },
      { id: "cancel-intent", job: { cancelRequested: { reason: "cancelled_by_user" } } },
      { id: "review", job: { jobClass: "review" } },
      { id: "eligible" }, { id: "eligible" }, { id: "sync-failure", fault: "sync" }, { id: "launcher-fallback", fault: "fallback" }
    ];
    for (const item of cases) {
      fault = item.fault ?? null;
      const tracked = { id: item.id, jobClass: "task", workspaceRoot: cwd, backgroundTerminals: {},
        logFile: path.join(cwd, `${item.id}.log`), rawOutputFile: path.join(cwd, `${item.id}.txt`), resultFile: path.join(cwd, `${item.id}.json`), ...item.job };
      const execution = { exitStatus: 0, jobStatus: "completed", threadId: "thread", turnId: "turn",
        payload: { status: 0, rawOutput: "captured answer", inferredCompletion: true, turnEnded: false, ...item.payload }, report: { status: "completed" } };
      assert.equal(await runTrackedJob(tracked, async () => execution), execution);
      const saved = readJobFile(resolveJobFile(cwd, item.id));
      assert.equal(Boolean(saved.inferredRecheck), ["eligible", "sync-failure", "launcher-fallback"].includes(item.id), item.id);
    }
    assert.equal(spawns.length, 3);
    assert.deepEqual(fallbacks, ["sync-failure", "launcher-fallback"]);
    assert.equal(unrefs, 1);
    for (const spawn of spawns) {
      assert.equal(spawn.command, process.execPath);
      assert.deepEqual(spawn.args, [script, "inferred-turn-recheck", spawn.args[2], "--cwd", cwd]);
      assert.equal(spawn.detached, true); assert.deepEqual(spawn.stdio, ["ignore", "ignore", "ignore"]);
    }
    assert.equal(readJobFile(resolveJobFile(cwd, "sync-failure")).status, "completed");
    assert.equal(readJobFile(resolveJobFile(cwd, "launcher-fallback")).status, "completed");
  });
});

test("inferred needs_input and blocked reports retain their outcome and schedule an exact-turn recheck", async t => {
  const calls = [], spawn = cp.spawnSync;
  t.mock.method(cp, "spawnSync", function(command, args, ...rest) {
    if (command === process.execPath && args[0] === "--input-type=module") {
      calls.push(JSON.parse(args.at(-1)).args);
      return { status: 0, stdout: "1234" };
    }
    return spawn.call(this, command, args, ...rest);
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  for (const status of ["needs_input", "blocked"]) {
    const root = makeTempDir(), job = { workspaceRoot: root, jobClass: "task", id: "task-" + status };
    const report = { status, summary: "Response captured" };
    await runTrackedJob(job, () => ({ jobStatus: status, exitStatus: 2, threadId: "thr", turnId: "turn",
      payload: { inferredCompletion: true, turnEnded: false }, report }));
    const current = readJobFile(path.join(resolveStateDir(root), "jobs", job.id + ".json"));
    assert.deepEqual(current.report, report);
    assert.equal(current.turnResolution, "unknown");
    assert.equal(current.inferredRecheck.turnId, "turn");
    assert.equal(calls.at(-1)[1], "inferred-turn-recheck");
  }
});
