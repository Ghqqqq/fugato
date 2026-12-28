import "./test-environment.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnOwned as spawn } from "../plugins/codex/scripts/lib/process.mjs";
import test from "node:test";
import assert from "node:assert/strict";

import {
  loadState,
  resolveJobFile,
  resolveJobLogFile,
  resolveStateDir,
  saveState,
  updateState,
  upsertJob,
  writeJobFile
} from "../plugins/codex/scripts/lib/state.mjs";

const stateModule = new URL("../plugins/codex/scripts/lib/state.mjs", import.meta.url).href;
const workersByWorkspace = new Map();

function fixture(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "codex-state-concurrency-"));
  const workers = [];
  workersByWorkspace.set(cwd, workers);
  t.after(async () => {
    for (const { child } of workers) {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
    await Promise.allSettled(workers.map(run => run.done));
    fs.rmSync(resolveStateDir(cwd), { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
    workersByWorkspace.delete(cwd);
  });
  return cwd;
}

function worker(t, cwd, source) {
  const script = `
    import fs from "node:fs";
    import assert from "node:assert/strict";
    import * as state from ${JSON.stringify(stateModule)};
    const cwd = ${JSON.stringify(cwd)};
    const pause = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    const ready = () => new Promise(resolve => {
      process.once("message", resolve);
      process.send("ready");
    });
    ${source}
    process.disconnect();
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
    cwd,
    env: process.env,
    stdio: ["ignore", "pipe", "pipe", "ipc"]
  });
  let stderr = "";
  child.stderr.on("data", chunk => { stderr += chunk; });
  const ready = new Promise((resolve, reject) => {
    child.once("message", resolve);
    child.once("error", reject);
    child.once("exit", code => reject(new Error(`Worker exited before ready (${code}): ${stderr}`)));
  });
  // Some workers do not need a start barrier.
  void ready.catch(() => {});
  const done = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ code, signal, stderr }));
  });
  const run = { child, ready, done };
  workersByWorkspace.get(cwd).push(run);
  return run;
}

async function expectSuccess(run) {
  const result = await run.done;
  assert.equal(result.code, 0, result.stderr);
}

test("a job writer starting inside retirement survives removal of the empty jobs directory", async t => {
  const cwd = fixture(t), dir = resolveStateDir(cwd), jobs = path.join(dir, "jobs");
  const marker = path.join(dir, ".legacy-migration.json"), old = new Date(Date.now() - 2 * 86400000);
  fs.mkdirSync(jobs, { recursive: true });
  fs.writeFileSync(marker, JSON.stringify({ version: 1, migratedAt: old.toISOString(), sources: {}, pending: [] }));
  for (const file of [jobs, marker, dir]) fs.utimesSync(file, old, old);
  const retention = new URL("../plugins/codex/scripts/lib/retention.mjs", import.meta.url).href;
  const barrier = path.join(cwd, "writer-started");
  const writer = worker(t, cwd, `
    await ready();
    const mkdir = fs.mkdirSync;
    fs.mkdirSync = (target, ...args) => {
      if (target.startsWith(${JSON.stringify(path.join(dir, ".owner-"))})) fs.writeFileSync(${JSON.stringify(barrier)}, "waiting");
      return mkdir(target, ...args);
    };
    const job = { id: "new-job", status: "queued", workspaceRoot: cwd };
    state.writeJobFile(cwd, job.id, job);
    state.upsertJob(cwd, job);
  `);
  await writer.ready;
  const cleaner = worker(t, cwd, `
    const { runAutomaticRetention } = await import(${JSON.stringify(retention)});
    const rmdir = fs.rmdirSync;
    fs.rmdirSync = (target, ...args) => {
      if (target === ${JSON.stringify(jobs)}) {
        assert.ok(fs.existsSync(${JSON.stringify(path.join(dir, ".state-lock"))}));
        process.send("retiring");
        const deadline = Date.now() + 5000;
        while (!fs.existsSync(${JSON.stringify(barrier)}) && Date.now() < deadline) pause(5);
        assert.ok(fs.existsSync(${JSON.stringify(barrier)}), "writer reached the held lock");
      }
      return rmdir(target, ...args);
    };
    const result = await runAutomaticRetention({ broker: null });
    assert.deepEqual(result.errors, []);
  `);
  assert.equal(await cleaner.ready, "retiring");
  writer.child.send("go");
  await Promise.all([expectSuccess(writer), expectSuccess(cleaner)]);
  assert.equal(loadState(cwd).jobs[0].id, "new-job");
  assert.equal(JSON.parse(fs.readFileSync(resolveJobFile(cwd, "new-job"))).status, "queued");
});

test("concurrent processes retain every job, progress update, and artifact", async t => {
  const cwd = fixture(t);
  const runs = Array.from({ length: 4 }, (_, index) => worker(t, cwd, `
    await ready();
    for (let iteration = 0; iteration < 3; iteration++) {
      const id = "worker-${index}-" + iteration;
      const logFile = state.resolveJobLogFile(cwd, id);
      fs.writeFileSync(logFile, id);
      state.writeJobFile(cwd, id, { id, result: "retained" });
      state.updateState(cwd, current => {
        const count = current.config.completedUpdates || 0;
        pause(4);
        current.config.completedUpdates = count + 1;
        current.jobs.push({ id, status: "running", logFile });
      });
      state.upsertJob(cwd, { id, status: "completed", summary: "done" });
    }
  `));
  await Promise.all(runs.map(run => run.ready));
  for (const run of runs) run.child.send("go");
  await Promise.all(runs.map(expectSuccess));
  const result = loadState(cwd);
  assert.equal(result.config.completedUpdates, 12);
  assert.equal(result.jobs.length, 12);
  for (const job of result.jobs) {
    assert.equal(job.status, "completed");
    assert.equal(job.summary, "done");
    assert.equal(fs.readFileSync(job.logFile, "utf8"), job.id);
    assert.equal(JSON.parse(fs.readFileSync(resolveJobFile(cwd, job.id), "utf8")).result, "retained");
  }
});

test("saving a stale snapshot removes only its intended jobs and preserves later work", t => {
  const cwd = fixture(t);
  upsertJob(cwd, { id: "remove", status: "completed" });
  upsertJob(cwd, { id: "keep", status: "running", phase: "starting" });
  const snapshot = loadState(cwd);
  upsertJob(cwd, { id: "keep", status: "completed", phase: "done" });
  const logFile = resolveJobLogFile(cwd, "new");
  fs.writeFileSync(logFile, "new worker log");
  writeJobFile(cwd, "new", { result: "new worker result" });
  upsertJob(cwd, { id: "new", status: "running", logFile });
  saveState(cwd, {
    ...snapshot,
    config: { ...snapshot.config, stopReviewGate: true },
    jobs: snapshot.jobs.filter(job => job.id !== "remove")
  });
  const result = loadState(cwd);
  assert.deepEqual(new Set(result.jobs.map(job => job.id)), new Set(["keep", "new"]));
  assert.equal(result.jobs.find(job => job.id === "keep").phase, "done");
  assert.equal(result.config.stopReviewGate, true);
  assert.equal(fs.readFileSync(logFile, "utf8"), "new worker log");
  assert.equal(JSON.parse(fs.readFileSync(resolveJobFile(cwd, "new"), "utf8")).result, "new worker result");
});

test("a throwing mutation releases the lock without publishing partial changes", t => {
  const cwd = fixture(t);
  assert.throws(() => updateState(cwd, current => {
    current.jobs.push({ id: "partial" });
    throw new Error("mutation failed");
  }), /mutation failed/);
  upsertJob(cwd, { id: "after-failure" });
  assert.deepEqual(loadState(cwd).jobs.map(job => job.id), ["after-failure"]);
});

test("a killed lock owner cannot block the next process or publish partial changes", async t => {
  const cwd = fixture(t);
  upsertJob(cwd, { id: "before-kill" });
  const killed = worker(t, cwd, `
    state.updateState(cwd, current => {
      current.jobs.push({ id: "partial" });
      process.send("ready");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    });
  `);
  await killed.ready;
  killed.child.kill("SIGKILL");
  await killed.done;
  upsertJob(cwd, { id: "after-kill" });
  assert.deepEqual(new Set(loadState(cwd).jobs.map(job => job.id)), new Set(["before-kill", "after-kill"]));
});

test("concurrent readers see complete JSON while job results are replaced", async t => {
  const cwd = fixture(t);
  const size = 16 * 1024;
  writeJobFile(cwd, "result", { sequence: 0, payload: "x".repeat(size) });
  const writer = worker(t, cwd, `
    await ready();
    for (let sequence = 1; sequence <= 15; sequence++) {
      state.writeJobFile(cwd, "result", { sequence, payload: "x".repeat(${size}) });
    }
  `);
  const reader = worker(t, cwd, `
    const jobFile = state.resolveJobFile(cwd, "result");
    await ready();
    for (let iteration = 0; iteration < 40; iteration++) {
      const result = state.readJobFile(jobFile);
      assert.equal(result.payload.length, ${size});
      assert.ok(Number.isInteger(result.sequence));
    }
  `);
  await Promise.all([writer.ready, reader.ready]);
  writer.child.send("go");
  reader.child.send("go");
  await Promise.all([expectSuccess(writer), expectSuccess(reader)]);
});
