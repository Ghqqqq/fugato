import fs from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDir, initGitRepo, run } from "./helpers.mjs";
import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { spawnOwned } from "../plugins/codex/scripts/lib/process.mjs";
import { readStoredJob } from "../plugins/codex/scripts/lib/job-control.mjs";
import { resolveSessionMarkersRoot, writeSessionMarker } from "../plugins/codex/scripts/lib/session-markers.mjs";
import {
  getConfig,
  importLegacyJob,
  legacyStateRoots,
  listJobs,
  lookupJobFile,
  loadState,
  resolveJobFile,
  resolveJobLogFile,
  resolveStateDir,
  updateJob,
  writeJobFile
} from "../plugins/codex/scripts/lib/state.mjs";

const script = fileURLToPath(new URL("../plugins/codex/scripts/codex-companion.mjs", import.meta.url));
const stateModule = new URL("../plugins/codex/scripts/lib/state.mjs", import.meta.url).href;

function withEnv(env, fn) {
  const prev = {};
  for (const [k, v] of Object.entries(env)) {
    prev[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try { return fn(); }
  finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

function unitFixture(t) {
  const dir = makeTempDir("state-mig-"), repo = path.join(dir, "repo");
  fs.mkdirSync(repo);
  t?.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = {
    CODEX_COMPANION_HOME: path.join(dir, "isolated"),
    HOME: path.join(dir, "home"),
    USERPROFILE: path.join(dir, "home"),
    TMPDIR: path.join(dir, "tmp"),
    CLAUDE_PLUGIN_DATA: path.join(dir, "data"),
    CODEX_COMPANION_SESSION_ID: "fixture-session"
  };
  const stateDir = resolveStateDir(repo, env), key = path.basename(stateDir);
  const legacyRoots = {
    oldPluginId: path.join(env.HOME, ".claude", "plugins", "data", "codex-codex-isolated-local", "state"),
    newPluginId: path.join(env.HOME, ".claude", "plugins", "data", "codex-duet", "state"),
    pluginData: path.join(env.CLAUDE_PLUGIN_DATA, "state"),
    tmp: path.join(env.TMPDIR, "codex-companion-isolated")
  };
  const seed = (root, jobs, config = {}) => {
    const target = path.join(root, key);
    fs.mkdirSync(path.join(target, "jobs"), { recursive: true, mode: 0o700 });
    fs.chmodSync(root, 0o700); fs.chmodSync(target, 0o700);
    fs.writeFileSync(path.join(target, "state.json"), JSON.stringify({ config, jobs }), { mode: 0o600 });
    for (const job of jobs) fs.writeFileSync(path.join(target, "jobs", `${job.id}.json`), JSON.stringify(job), { mode: 0o600 });
    return target;
  };
  const readState = d => JSON.parse(fs.readFileSync(path.join(d, "state.json"), "utf8"));
  const marker = () => JSON.parse(fs.readFileSync(path.join(stateDir, ".legacy-migration.json"), "utf8"));
  return { dir, repo, env, stateDir, key, legacyRoots, seed, readState, marker };
}

// Earlier releases stored jobs under CLAUDE_PLUGIN_DATA (whose value followed the
// plugin id: it changed when the marketplace was renamed) or, outside Claude,
// under the temp dir. These fixtures recreate such directories exactly as an
// older release left them, including artifact paths inside them.
function fixture() {
  const dir = makeTempDir(); installFakeCodex(dir);
  const repo = path.join(dir, "repo"); fs.mkdirSync(repo); initGitRepo(repo);
  const env = { ...buildEnv(dir), CLAUDE_PLUGIN_DATA: path.join(dir, "data"), CODEX_COMPANION_SESSION_ID: "fixture-session" };
  const stateDir = resolveStateDir(repo, env), key = path.basename(stateDir);
  const legacyRoots = {
    oldPluginId: path.join(env.HOME, ".claude", "plugins", "data", "codex-codex-isolated-local", "state"),
    newPluginId: path.join(env.HOME, ".claude", "plugins", "data", "codex-duet", "state"),
    pluginData: path.join(env.CLAUDE_PLUGIN_DATA, "state"),
    tmp: path.join(env.TMPDIR, "codex-companion-isolated")
  };
  const call = (args, overrides = {}) => run(process.execPath, [script, ...args], { cwd: repo, env: { ...env, ...overrides } });
  const json = (result, code = 0) => { assert.equal(result.status, code, result.stderr + result.stdout); return JSON.parse(result.stdout); };
  // Move the workspace's current state into a legacy root, rewriting recorded
  // absolute paths so the records look as if that release had written them.
  const relocate = root => {
    const target = path.join(root, key);
    fs.mkdirSync(root, { recursive: true });
    fs.cpSync(stateDir, target, { recursive: true });
    fs.rmSync(path.join(target, ".legacy-migration.json"), { force: true });
    for (const file of [path.join(target, "state.json"), ...fs.readdirSync(path.join(target, "jobs")).filter(n => n.endsWith(".json")).map(n => path.join(target, "jobs", n))]) {
      fs.writeFileSync(file, fs.readFileSync(file, "utf8").split(stateDir).join(target));
    }
    fs.rmSync(stateDir, { recursive: true, force: true });
    return target;
  };
  const readState = dir => JSON.parse(fs.readFileSync(path.join(dir, "state.json"), "utf8"));
  const marker = () => JSON.parse(fs.readFileSync(path.join(stateDir, ".legacy-migration.json"), "utf8"));
  return { dir, repo, env, stateDir, key, legacyRoots, call, json, relocate, readState, marker, fake: () => JSON.parse(fs.readFileSync(path.join(dir, "fake-codex-state.json"))) };
}

test("status, missing job lookups, Stop and SessionEnd leave untouched workspaces absent and retry later migration", t => {
  const f = unitFixture(t);
  const hook = name => fileURLToPath(new URL("../plugins/codex/scripts/" + name + ".mjs", import.meta.url));
  for (const args of [[script, "status", "--json"], [hook("stop-review-gate-hook")], [hook("session-lifecycle-hook"), "SessionEnd"]]) {
    const result = run(process.execPath, args, { cwd: f.repo, env: f.env, input: JSON.stringify({ cwd: f.repo, session_id: "fixture-session" }) });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(fs.existsSync(f.stateDir), false, args.join(" "));
  }
  withEnv(f.env, () => {
    assert.deepEqual(listJobs(f.repo), []);
    assert.equal(getConfig(f.repo).stopReviewGate, false);
    assert.equal(fs.existsSync(lookupJobFile(f.repo, "task-missing-a")), false);
    assert.equal(readStoredJob(f.repo, "task-missing-a"), null);
    assert.equal(fs.existsSync(f.stateDir), false);
    f.seed(f.legacyRoots.pluginData, [{ id: "task-old-a", status: "completed", workspaceRoot: f.repo }]);
    assert.deepEqual(listJobs(f.repo).map(job => job.id), ["task-old-a"]);
  });
});

test("jobs written under the old plugin-data directory are found by status, result and --continue", () => {
  const f = fixture();
  const done = f.json(f.call(["task", "--json", "--report", "fixture work"]));
  assert.equal(done.status, "completed");
  assert.ok(fs.existsSync(path.join(f.stateDir, "jobs", `${done.jobId}.json`)));
  const legacyDir = f.relocate(f.legacyRoots.oldPluginId);
  assert.equal(fs.existsSync(f.stateDir), false);

  const status = f.json(f.call(["status", done.jobId, "--json"]));
  assert.equal(status.job.id, done.jobId);
  assert.equal(status.job.status, "completed");
  assert.ok(status.job.logFile.startsWith(legacyDir), "artifact paths stay where the older release wrote them");
  assert.ok(fs.existsSync(status.job.logFile));
  assert.ok(fs.existsSync(path.join(legacyDir, "jobs", `${done.jobId}.json`)));
  for (const dir of [f.stateDir, path.join(f.stateDir, "jobs")]) assert.equal(fs.statSync(dir).mode & 0o777, 0o700);

  const report = f.json(f.call(["result", done.jobId, "--details"]));
  assert.deepEqual([report.jobId, report.status, report.model, report.effort, report.serviceTier], [done.jobId, "completed", "gpt-6-astra", "xhigh", null]);
  assert.ok(fs.existsSync(report.resultFile));

  const next = f.json(f.call(["task", "--continue", done.jobId, "--json", "--report"]));
  assert.equal(next.status, "completed");
  assert.equal(next.threadId, done.threadId);
  assert.equal(f.fake().lastThreadResume.threadId, done.threadId);
  const listed = f.json(f.call(["status", "--json"]));
  assert.deepEqual([listed.latestFinished, ...listed.recent].map(j => j.id).sort(), [done.jobId, next.jobId].sort());
});

test("migration merges every legacy root once, keeps the newer record and is idempotent", t => {
  const f = unitFixture(t);
  const rec = (id, summary, updatedAt, threadId) => ({ id, status: "completed", jobClass: "task", threadId, summary, updatedAt, workspaceRoot: f.repo });
  const oldDir = f.seed(f.legacyRoots.oldPluginId, [
    rec("task-legacy-1", "stale copy", "2000-01-01T00:00:00.000Z", "thr_1"),
    rec("task-legacy-3", "newer in old root", "2999-01-01T00:00:00.000Z", "thr_3")
  ]);
  const newDir = f.seed(f.legacyRoots.pluginData, [
    rec("task-legacy-1", "newer copy", "2026-01-02T00:00:00.000Z", "thr_1"),
    rec("task-legacy-2", "second job", "2026-01-03T00:00:00.000Z", "thr_2"),
    rec("task-legacy-3", "older copy", "2998-01-01T00:00:00.000Z", "thr_3")
  ]);
  const jobs = withEnv(f.env, () => listJobs(f.repo));
  assert.deepEqual(jobs.map(j => j.id).sort(), ["task-legacy-1", "task-legacy-2", "task-legacy-3"]);
  assert.equal(jobs.find(j => j.id === "task-legacy-3").summary, "newer in old root");
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.stateDir, "jobs", "task-legacy-1.json"))).summary, "newer copy");
  assert.deepEqual(Object.keys(f.marker().sources).sort(), [oldDir, newDir].sort());
  const before = JSON.stringify(f.readState(f.stateDir));
  withEnv(f.env, () => listJobs(f.repo));
  assert.equal(JSON.stringify(f.readState(f.stateDir)), before, "second read is idempotent");
  assert.equal(new Set(f.readState(f.stateDir).jobs.map(j => j.id)).size, 3);

  // Migration publishes only the 50 selected jobs into private storage.
  const cap = unitFixture(t);
  const capRec = (id, updatedAt) => ({
    id, status: "completed", jobClass: "task", threadId: "shared", turnId: "turn",
    updatedAt, completedAt: updatedAt, workspaceRoot: cap.repo, result: { turnEnded: true }
  });
  const older = capRec("task-old-a", "2000-01-01T00:00:00.000Z");
  cap.seed(cap.legacyRoots.pluginData, [...Array.from({ length: 50 }, (_, i) => capRec(`task-new-${i}`, "2001-01-01T00:00:00.000Z")), older]);
  const ids = withEnv(cap.env, () => listJobs(cap.repo).map(job => job.id));
  assert.equal(ids.length, 50);
  assert.equal(ids.includes(older.id), false);
  assert.deepEqual(fs.readdirSync(path.join(cap.stateDir, "jobs")).sort(), ids.map(id => `${id}.json`).sort());
});

test("concurrent first starts migrate once and agree", async t => {
  const f = unitFixture(t);
  const seeded = [0, 1, 2].map(i => ({ id: `task-concurrent-${i}`, status: "completed", jobClass: "task", workspaceRoot: f.repo, updatedAt: `2026-01-0${i + 1}T00:00:00.000Z` }));
  const legacyDir = f.seed(f.legacyRoots.tmp, seeded);
  const probe = `import { listJobs } from ${JSON.stringify(stateModule)}; console.log(JSON.stringify(listJobs(${JSON.stringify(f.repo)}).map(j => j.id).sort()));`;
  const results = await Promise.all([0, 1, 2].map(() => new Promise(resolve => {
    const child = spawnOwned(process.execPath, ["--input-type=module", "-e", probe], { cwd: f.repo, env: { ...process.env, ...f.env }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    child.stdout.on("data", c => { out += c; }); child.stderr.on("data", c => { err += c; });
    child.on("exit", code => resolve({ code, out, err }));
  })));
  for (const r of results) assert.equal(r.code, 0, r.err);
  const expected = seeded.map(j => j.id).sort();
  for (const r of results) assert.deepEqual(JSON.parse(r.out), expected);
  assert.deepEqual(Object.keys(f.marker().sources), [legacyDir]);
  assert.equal(f.marker().sources[legacyDir].imported, 3);
  assert.equal(f.readState(f.stateDir).jobs.length, 3);
});

test("a legacy job whose worker is still alive is served in place, then merged when it ends", async t => {
  const f = unitFixture(t);
  const worker = spawnOwned(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  t.after(() => { if (worker.exitCode === null && worker.signalCode === null) worker.kill("SIGKILL"); });
  const id = "task-legacy-live", doneId = "task-legacy-done", now = Date.now();
  const legacyDir = path.join(f.legacyRoots.newPluginId, f.key);
  const record = { id, status: "running", jobClass: "task", title: "Codex Task", workspaceRoot: f.repo, ownerId: "old-owner", sessionId: "fixture-session", pid: worker.pid,
    threadId: "thr_live", turnId: "turn_live", leaseSec: 180, leaseRenewedAt: now, leaseExpiresAt: now + 180000, createdAt: new Date(now).toISOString(), updatedAt: new Date(now).toISOString(),
    logFile: path.join(legacyDir, "jobs", `${id}.log`), request: { model: "gpt-6-astra", effort: "low", serviceTier: "priority" } };
  const finished = { id: doneId, status: "completed", jobClass: "task", workspaceRoot: f.repo, sessionId: "fixture-session", updatedAt: new Date(now - 1000).toISOString() };
  f.seed(f.legacyRoots.newPluginId, [record, finished]);
  fs.writeFileSync(record.logFile, "[fixture] running\n");

  const listed = withEnv(f.env, () => listJobs(f.repo));
  assert.deepEqual(listed.map(j => j.id).sort(), [doneId, id]);
  assert.equal(withEnv(f.env, () => resolveJobFile(f.repo, id)), path.join(legacyDir, "jobs", `${id}.json`));
  assert.deepEqual(f.marker().pending.map(p => [p.id, p.stateDir]), [[id, legacyDir]]);
  assert.equal(fs.existsSync(path.join(f.stateDir, "jobs", `${id}.json`)), false, "not copied while its worker owns it");
  withEnv(f.env, () => writeSessionMarker(record));
  const adoptedMarker = JSON.parse(fs.readFileSync(path.join(resolveSessionMarkersRoot(f.env), record.sessionId, `${id}.json`), "utf8"));
  assert.equal(adoptedMarker.jobFile, path.join(legacyDir, "jobs", `${id}.json`));
  assert.deepEqual(JSON.parse(fs.readFileSync(adoptedMarker.jobFile, "utf8")), record);

  const cancel = run(process.execPath, [script, "cancel", id, "--json"], { cwd: f.repo, env: { ...process.env, ...f.env } });
  assert.equal(cancel.status, 2, "unconfirmed cancel routes to legacy record");
  const legacyRecord = JSON.parse(fs.readFileSync(path.join(legacyDir, "jobs", `${id}.json`)));
  assert.equal(legacyRecord.cancelRequested?.reason, "cancelled_by_user");

  const completed = { ...legacyRecord, status: "completed", pid: null, summary: "finished by the old worker", updatedAt: new Date().toISOString(), cancelRequested: null, result: { status: 0, rawOutput: "done" } };
  fs.writeFileSync(path.join(legacyDir, "jobs", `${id}.json`), JSON.stringify(completed));
  const endedState = f.readState(legacyDir);
  endedState.jobs = endedState.jobs.map(j => j.id === id ? { ...j, status: "completed", pid: null, summary: "finished by the old worker", updatedAt: completed.updatedAt } : j);
  fs.writeFileSync(path.join(legacyDir, "state.json"), JSON.stringify(endedState));
  worker.kill("SIGKILL");
  await new Promise(resolve => worker.on("exit", resolve));

  const realNow = Date.now;
  t.mock.method(Date, "now", () => realNow() + 2000);
  const after = withEnv(f.env, () => listJobs(f.repo)).find(j => j.id === id);
  t.mock.restoreAll();
  assert.equal(after.status, "completed");
  assert.equal(after.summary, "finished by the old worker");
  assert.deepEqual(f.marker().pending, []);
  const migrated = JSON.parse(fs.readFileSync(path.join(f.stateDir, "jobs", `${id}.json`)));
  assert.deepEqual([migrated.request.serviceTier, migrated.request.effort], ["priority", "low"]);
});

test("after migration, a job that an older session writes later is still found by id and merged", t => {
  const f = unitFixture(t);
  const rec = (id, threadId, summary) => ({ id, status: "completed", jobClass: "task", threadId, summary, updatedAt: new Date().toISOString(), workspaceRoot: f.repo });
  const legacyDir = f.seed(f.legacyRoots.oldPluginId, [rec("task-initial", "thr_init", "init")]);
  withEnv(f.env, () => listJobs(f.repo));
  assert.deepEqual(Object.keys(f.marker().sources), [legacyDir]);
  const late = rec("task-written-later", "thr_later", "late");
  const late2 = rec("task-written-thr", "thr_by_thread", "by-thread");
  for (const job of [late, late2]) fs.writeFileSync(path.join(legacyDir, "jobs", `${job.id}.json`), JSON.stringify(job), { mode: 0o600 });
  const state = f.readState(legacyDir);
  state.jobs.unshift(late, late2);
  fs.writeFileSync(path.join(legacyDir, "state.json"), JSON.stringify(state), { mode: 0o600 });

  assert.equal(withEnv(f.env, () => importLegacyJob(f.repo, "task-nonexistent")), false);
  assert.equal(withEnv(f.env, () => importLegacyJob(f.repo, late.id)), true);
  assert.ok(fs.existsSync(path.join(f.stateDir, "jobs", `${late.id}.json`)));
  assert.equal(withEnv(f.env, () => importLegacyJob(f.repo, "thr_by_thread")), true);
  assert.ok(fs.existsSync(path.join(f.stateDir, "jobs", `${late2.id}.json`)));
});

test("migration and later imports require owned legacy paths with root-specific safe permissions", { skip: process.platform === "win32" }, t => {
  const f = unitFixture(t), foreign = new Set();
  const record = id => ({ id, status: "completed", workspaceRoot: f.repo, updatedAt: "2999-01-01T00:00:00.000Z" });
  const tmp = f.seed(f.legacyRoots.tmp, [record("task-loose-root")], { stopReviewGate: true });
  fs.chmodSync(f.legacyRoots.tmp, 0o775);
  const workspace = f.seed(f.legacyRoots.oldPluginId, [record("task-loose-dir")]);
  f.seed(f.legacyRoots.pluginData, [record("task-alien-root")]); foreign.add(f.legacyRoots.pluginData);
  const trusted = f.seed(f.legacyRoots.newPluginId, [record("task-private-ok"), record("task-loose-file"), record("task-alien-file"),
    { ...record("task-private-live"), status: "running", pid: process.pid }], { homeGroupWrite: true });
  for (const directory of [f.legacyRoots.newPluginId, trusted, path.join(trusted, "jobs")]) fs.chmodSync(directory, 0o775);
  for (const file of ["state.json", "jobs/task-private-ok.json", "jobs/task-private-live.json"]) fs.chmodSync(path.join(trusted, file), 0o664);
  fs.chmodSync(path.join(trusted, "jobs", "task-loose-file.json"), 0o666);
  foreign.add(path.join(trusted, "jobs", "task-alien-file.json"));
  fs.chmodSync(workspace, 0o700); foreign.add(workspace);

  const lstat = fs.lstatSync;
  t.mock.method(fs, "lstatSync", function(file, ...args) {
    const stat = lstat.call(this, file, ...args);
    if (stat && foreign.has(String(file))) return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { uid: process.getuid() + 1 });
    return stat;
  });
  withEnv(f.env, () => {
    assert.deepEqual(listJobs(f.repo).map(job => job.id).sort(), ["task-private-live", "task-private-ok"]);
    const cfg = getConfig(f.repo);
    assert.equal(cfg.stopReviewGate, false);
    assert.equal(cfg.homeGroupWrite, true, "group-writable home indexes still migrate their config");
    fs.chmodSync(trusted, 0o777);
    assert.equal(resolveJobFile(f.repo, "task-private-live").startsWith(trusted + path.sep), false, "pending paths are revalidated before serving");
    const realNow = Date.now;
    const nowMock = t.mock.method(Date, "now", () => realNow() + 2000);
    loadState(f.repo);
    nowMock.mock.restore();
    assert.deepEqual(f.marker().pending, [], "settling drops a source that became writable");
    assert.equal(importLegacyJob(f.repo, "task-loose-root"), false);
    fs.chmodSync(f.legacyRoots.tmp, 0o700);
    fs.chmodSync(tmp, 0o770);
    assert.equal(importLegacyJob(f.repo, "task-loose-root"), false);
    fs.chmodSync(tmp, 0o700);
    assert.equal(importLegacyJob(f.repo, "task-loose-root"), true, "a now-private root is eligible for a later import");
    const movedRoot = `${f.legacyRoots.tmp}.moved`;
    fs.renameSync(f.legacyRoots.tmp, movedRoot);
    fs.symlinkSync(movedRoot, f.legacyRoots.tmp);
    assert.equal(legacyStateRoots().includes(movedRoot), false);
    assert.ok(fs.existsSync(path.join(tmp, "jobs", "task-loose-root.json")));
  });
});

test("legacy ingestion rejects malformed job IDs and mismatched private records before path use", t => {
  const f = unitFixture(t), directory = path.join(f.legacyRoots.tmp, f.key), jobsDir = path.join(directory, "jobs");
  fs.mkdirSync(jobsDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(f.legacyRoots.tmp, 0o700); fs.chmodSync(directory, 0o700);
  const valid = ["task-m123-abc123", "review-m123-abc", "job-m123-"];
  const invalid = ["../escaped", "task-m123-../escape", "task-m123-foo\\bar", "..", "ordinary", "task-m123-tooLong", "task-m123-abc1234"];
  const record = id => ({ id, status: "completed", workspaceRoot: f.repo, updatedAt: "2999-01-01T00:00:00.000Z" });
  fs.writeFileSync(path.join(directory, "state.json"), JSON.stringify({ jobs: [...valid, ...invalid].map(record) }), { mode: 0o600 });
  for (const id of valid) fs.writeFileSync(path.join(jobsDir, `${id}.json`), JSON.stringify(record(id)), { mode: 0o600 });
  fs.writeFileSync(path.join(jobsDir, "task-m123-other.json"), JSON.stringify(record("../private-escape")), { mode: 0o600 });
  withEnv(f.env, () => {
    assert.deepEqual(listJobs(f.repo).map(job => job.id).sort(), valid.sort());
    for (const id of invalid.slice(0, 4)) {
      for (const op of [() => resolveJobFile(f.repo, id), () => resolveJobLogFile(f.repo, id), () => writeJobFile(f.repo, id, { id }), () => updateJob(f.repo, id, () => ({}))]) {
        assert.throws(op, /Invalid.*job.*ID/i);
      }
    }
  });
  assert.equal(fs.existsSync(path.join(f.stateDir, "escaped.json")), false);
  assert.equal(fs.existsSync(path.join(f.stateDir, "private-escape.json")), false);
});

test("migration retries an interrupted index publication using the surviving private record", t => {
  const f = unitFixture(t);
  const job = { id: "task-old-a", status: "completed", jobClass: "task", updatedAt: "2000-01-01T00:00:00.000Z", workspaceRoot: f.repo };
  f.seed(f.legacyRoots.pluginData, [job]);
  const rename = fs.renameSync;
  const fault = t.mock.method(fs, "renameSync", (src, dst) => {
    if (dst === path.join(f.stateDir, "state.json")) throw new Error("fixture index unavailable");
    return rename(src, dst);
  });
  assert.throws(() => withEnv(f.env, () => listJobs(f.repo)), /fixture index unavailable/);
  fault.mock.restore();
  assert.ok(fs.existsSync(path.join(f.stateDir, "jobs", `${job.id}.json`)));
  assert.deepEqual(withEnv(f.env, () => listJobs(f.repo)).map(row => row.id), [job.id]);
});

test("a malformed migration entry is backed up and pending live work is rediscovered", t => {
  const f = unitFixture(t);
  const job = { id: "task-old-a", status: "running", pid: process.pid, jobClass: "task", updatedAt: "2000-01-01T00:00:00.000Z", workspaceRoot: f.repo };
  const legacyDir = f.seed(f.legacyRoots.pluginData, [job]);
  const corrupt = { version: 1, pending: [null], sources: { [legacyDir]: { imported: 0 } } };
  fs.mkdirSync(f.stateDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(f.stateDir, ".legacy-migration.json"), JSON.stringify(corrupt), { mode: 0o600 });
  assert.equal(withEnv(f.env, () => listJobs(f.repo))[0].id, job.id);
  assert.equal(f.marker().pending[0].stateDir, legacyDir);
  const backup = fs.readdirSync(f.stateDir).find(name => name.startsWith(".legacy-migration.json.unreadable-"));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.stateDir, backup), "utf8")), corrupt);
});
