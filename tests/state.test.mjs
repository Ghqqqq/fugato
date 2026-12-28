import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

import { initGitRepo, makeTempDir, run } from "./helpers.mjs";
import { ensureStateDir, listJobs, listSessionJobs, loadState, readJobFile, resolveJobFile, resolveJobLogFile, resolveStateDir, resolveStateDirForRoot, resolveStateFile, resolveStateRoot, saveState, updateJob, updateState, upsertJob, writeJobFile } from "../plugins/codex/scripts/lib/state.mjs";
import { buildSingleJobSnapshot, buildStatusSnapshot, readStoredJob, resolveResultJob } from "../plugins/codex/scripts/lib/job-control.mjs";

test("resolveStateDir is a per-workspace directory under the isolated home, independent of CLAUDE_PLUGIN_DATA and the temp dir", () => {
  const workspace = makeTempDir();
  const stateDir = resolveStateDir(workspace);
  const stateRoot = resolveStateRoot();

  assert.equal(stateRoot, path.join(path.resolve(process.env.CODEX_COMPANION_HOME), "duet", "state"));
  assert.equal(path.dirname(stateDir), stateRoot);
  assert.match(path.basename(stateDir), /.+-[a-f0-9]{16}$/);
  assert.equal(stateDir.startsWith(os.tmpdir() + path.sep + "codex-companion-isolated"), false);
  // The plugin id (and so CLAUDE_PLUGIN_DATA) changed when the marketplace was
  // renamed; the state location must not follow it, nor vanish outside Claude.
  for (const env of [{ ...process.env, CLAUDE_PLUGIN_DATA: makeTempDir() }, { ...process.env, CLAUDE_PLUGIN_DATA: "" }]) {
    assert.equal(resolveStateDir(workspace, env), stateDir);
  }
  ensureStateDir(workspace);
  for (const dir of [stateRoot, stateDir, path.join(stateDir, "jobs")]) assert.equal(fs.statSync(dir).mode & 0o777, 0o700, dir);

  // Recorded roots use the same key, including legacy subdirectory/alias
  // records and repositories that have since been deleted.
  assert.equal(resolveStateDirForRoot(workspace), stateDir);
  const repo = makeTempDir(), nested = path.join(repo, "nested");
  initGitRepo(repo); fs.mkdirSync(nested);
  const repoState = resolveStateDir(repo), alias = path.join(workspace, "repo-alias");
  fs.symlinkSync(repo, alias, process.platform === "win32" ? "junction" : "dir");
  for (const root of [repo, nested, alias]) assert.equal(resolveStateDirForRoot(root), repoState);
  ensureStateDir(repo);
  const jobs = [repo, nested, alias].map((workspaceRoot, i) => ({ id: `task-root-${i}`, workspaceRoot, sessionId: "root-mapping" }));
  fs.writeFileSync(path.join(repoState, "state.json"), JSON.stringify({ jobs }));
  assert.deepEqual(listSessionJobs(nested, "root-mapping").map(job => job.id).sort(), jobs.map(job => job.id));
  fs.rmSync(repo, { recursive: true, force: true });
  assert.equal(resolveStateDirForRoot(repo), repoState);

  const physical = makeTempDir(), aliasRoot = makeTempDir(), nonGitAlias = path.join(aliasRoot, "other-name");
  fs.symlinkSync(physical, nonGitAlias, process.platform === "win32" ? "junction" : "dir");
  const canonicalDir = resolveStateDir(physical);
  const aliasKey = `other-name-${createHash("sha256").update(fs.realpathSync(physical)).digest("hex").slice(0, 16)}`;
  const aliasDir = path.join(resolveStateRoot(), aliasKey);
  assert.equal(resolveStateDir(nonGitAlias), aliasDir);
  assert.equal(resolveStateDirForRoot(nonGitAlias), aliasDir);
  assert.notEqual(aliasDir, canonicalDir);
  writeJobFile(physical, "task-physical-job", { id: "task-physical-job", status: "completed" });
  saveState(physical, { jobs: [{ id: "task-physical-job", status: "completed" }] });
  writeJobFile(nonGitAlias, "task-alias-job", { id: "task-alias-job", status: "completed" });
  saveState(nonGitAlias, { jobs: [{ id: "task-alias-job", status: "completed" }] });
  assert.deepEqual(listJobs(nonGitAlias).map(job => job.id), ["task-alias-job"], "an existing physical-path history does not hide alias history");
  assert.deepEqual(listJobs(physical).map(job => job.id), ["task-physical-job"]);
  const legacyRoot = path.join(process.env.CLAUDE_PLUGIN_DATA, "state");
  fs.mkdirSync(legacyRoot, { recursive: true });
  fs.renameSync(aliasDir, path.join(legacyRoot, aliasKey));
  const stateModule = new URL("../plugins/codex/scripts/lib/state.mjs", import.meta.url).href;
  const migrated = run(process.execPath, ["--input-type=module", "-e", `import {listJobs} from ${JSON.stringify(stateModule)}; console.log(JSON.stringify(listJobs(${JSON.stringify(nonGitAlias)}).map(job => job.id)));`]);
  assert.equal(migrated.status, 0, migrated.stderr);
  assert.deepEqual(JSON.parse(migrated.stdout), ["task-alias-job"], "legacy alias history migrates under its original key");
  assert.equal(resolveStateDir(nonGitAlias), aliasDir);
  assert.deepEqual(listJobs(physical).map(job => job.id), ["task-physical-job"]);
});

test("completion after a backward clock correction preserves the published job and artifacts", () => {
  const workspace = makeTempDir(), future = new Date(Date.now() + 3600000).toISOString();
  const jobs = Array.from({ length: 200 }, (_, i) => ({ id: `anchor-${i}`, workspaceRoot: workspace, jobClass: "task", status: "completed",
    threadId: `thread-${i}`, turnId: `turn-${i}`, createdAt: future, updatedAt: future, result: { status: 0, turnEnded: true } }));
  for (const job of jobs) writeJobFile(workspace, job.id, job);
  saveState(workspace, { jobs });
  const job = { id: "just-finished", workspaceRoot: workspace, jobClass: "task", status: "running", threadId: "new-thread", turnId: "new-turn" };
  writeJobFile(workspace, job.id, job);
  updateState(workspace, state => { state.jobs.unshift(job); });
  const artifacts = [resolveJobLogFile(workspace, job.id), resolveJobFile(workspace, job.id).replace(/\.json$/, ".output.txt"), resolveJobFile(workspace, job.id).replace(/\.json$/, ".result.json")];
  for (const file of artifacts) fs.writeFileSync(file, "finished artifact");
  updateJob(workspace, job.id, () => ({ status: "completed", completedAt: new Date().toISOString(), result: { status: 0, turnEnded: true } }));
  assert.equal(JSON.parse(fs.readFileSync(resolveJobFile(workspace, job.id))).status, "completed");
  upsertJob(workspace, { id: job.id, summary: "Updated terminal index entry" });
  assert.equal(fs.existsSync(resolveJobFile(workspace, job.id)), true);
  assert.ok(loadState(workspace).jobs.some(record => record.id === job.id));
  assert.ok(artifacts.every(file => fs.existsSync(file)));
});

test("saveState prunes dropped job artifacts when indexed jobs exceed the cap", () => {
  const workspace = makeTempDir();
  const stateFile = resolveStateFile(workspace);
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  const jobs = Array.from({ length: 51 }, (_, index) => {
    const jobId = `job-${index}`;
    const updatedAt = new Date(Date.UTC(2026, 0, 1, 0, index, 0)).toISOString();
    const logFile = resolveJobLogFile(workspace, jobId);
    const jobFile = resolveJobFile(workspace, jobId);
    fs.writeFileSync(logFile, `log ${jobId}\n`, "utf8");
    fs.writeFileSync(jobFile, JSON.stringify({ id: jobId, status: "completed" }), "utf8");
    return { id: jobId, status: "completed", logFile, updatedAt, createdAt: updatedAt };
  });
  const steeringFile = resolveJobFile(workspace, "job-0").replace(/\.json$/, ".steering.json");
  fs.writeFileSync(steeringFile, JSON.stringify({ version: 1, deliveries: [] }));
  fs.mkdirSync(`${steeringFile}.lock`);
  fs.writeFileSync(path.join(`${steeringFile}.lock`, "owner-2147483647-stale"), "");
  saveState(workspace, { version: 1, config: { stopReviewGate: false }, jobs });

  const jobsDir = path.dirname(resolveJobFile(workspace, "job-0"));
  assert.equal(fs.existsSync(resolveJobFile(workspace, "job-50")), true);
  assert.equal(fs.existsSync(resolveJobLogFile(workspace, "job-50")), true);
  assert.equal(fs.existsSync(steeringFile), false);
  assert.equal(fs.existsSync(`${steeringFile}.lock`), false);
  const savedState = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  assert.deepEqual(savedState.jobs.map(job => job.id), Array.from({ length: 50 }, (_, index) => `job-${50 - index}`));
  assert.deepEqual(fs.readdirSync(jobsDir).sort(),
    Array.from({ length: 50 }, (_, index) => `job-${index + 1}`).flatMap(jobId => [`${jobId}.json`, `${jobId}.log`]).sort());

  // Active jobs survive beyond the 50-finished-job cap alongside the 50 newest finished jobs.
  const activeWs = makeTempDir(), activeLog = resolveJobLogFile(activeWs, "active-0");
  fs.writeFileSync(activeLog, "still running");
  writeJobFile(activeWs, "active-0", { id: "active-0", status: "running" });
  const active = Array.from({ length: 62 }, (_, index) => ({
    id: `active-${index}`, status: index < 60 ? "running" : "queued",
    updatedAt: "2025-01-01T00:00:00.000Z", ...(index === 0 ? { logFile: activeLog } : {})
  }));
  const finished = Array.from({ length: 55 }, (_, index) => ({
    id: `finished-${index}`, status: "completed", updatedAt: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString()
  }));
  saveState(activeWs, { jobs: [...active, ...finished] });
  const retained = loadState(activeWs);
  assert.equal(retained.jobs.length, 112);
  assert.deepEqual(new Set(retained.jobs.filter(j => j.id.startsWith("active-")).map(j => j.id)), new Set(active.map(j => j.id)));
  assert.deepEqual(retained.jobs.filter(j => j.status === "completed").map(j => j.id),
    Array.from({ length: 50 }, (_, index) => `finished-${54 - index}`));
  assert.equal(fs.readFileSync(activeLog, "utf8"), "still running");

  // Newer refused attempts must not displace a private started thread anchor; changing the record to notStarted allows pruning.
  const anchored = makeTempDir();
  const anchors = Array.from({ length: 60 }, (_, i) => {
    const job = { id: `anchor-${i}`, threadId: `thread-${i}`, jobClass: "task", status: "completed",
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(), updatedAt: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString() };
    fs.writeFileSync(resolveJobFile(anchored, job.id), JSON.stringify({ ...job, turnId: `turn-${i}`, result: { structured: { status: "completed" } } }));
    return job;
  });
  saveState(anchored, { jobs: anchors });
  const refused = { ...anchors[0], id: "refused", createdAt: "2026-02-01T00:00:00.000Z", updatedAt: "2026-02-01T00:00:00.000Z", result: { structured: { status: "blocked" } } };
  fs.writeFileSync(resolveJobFile(anchored, refused.id), JSON.stringify(refused));
  assert.ok(saveState(anchored, { jobs: [...anchors, refused] }).jobs.some(job => job.id === "anchor-0"));
  fs.writeFileSync(resolveJobFile(anchored, "anchor-0"), JSON.stringify({ ...anchors[0], recovery: { turnStatus: "notStarted" }, result: { structured: { status: "blocked" } } }));
  const rechecked = updateState(anchored, () => {});
  assert.equal(rechecked.jobs.some(job => job.id === "anchor-0"), false);
  assert.ok(rechecked.jobs.some(job => job.id === "refused"));

  // Count pruning preserves journal evidence and attached terminal readers beyond the 50-job cap.
  const preserved = makeTempDir(), old = "2000-01-01T00:00:00.000Z";
  const special = [
    { id: "journal", status: "completed", jobClass: "task", runId: "run-1", updatedAt: old, completedAt: old, result: { turnEnded: true } },
    { id: "attached", status: "completed", jobClass: "task", ownerAttached: true, updatedAt: old, completedAt: old, result: { turnEnded: true } }
  ];
  const newer = Array.from({ length: 50 }, (_, i) => ({
    id: `new-${i}`, status: "completed", jobClass: "task", updatedAt: "2001-01-01", completedAt: "2001-01-01", result: { turnEnded: true }
  }));
  for (const job of [...newer, ...special]) writeJobFile(preserved, job.id, job);
  fs.writeFileSync(resolveStateFile(preserved), JSON.stringify({ jobs: [...newer, ...special].map(({ result, ...entry }) => entry) }));
  updateState(preserved, () => {});
  for (const job of special) assert.ok(fs.existsSync(resolveJobFile(preserved, job.id)));
  assert.equal(listJobs(preserved).length, 52);
});

test("count pruning keeps active private records and unknown states beyond the ended history cap", () => {
  const cwd = makeTempDir();
  const retained = ["running", "queued", "paused", "unknown", "missing", "index"].map(id =>
    ({ id, status: id === "index" ? "paused" : "completed", updatedAt: "2000-01-01" }));
  for (const job of retained) writeJobFile(cwd, job.id, { ...job, status: job.id === "index" ? "completed" : job.id === "missing" ? undefined : job.id });
  const newer = Array.from({ length: 51 }, (_, i) => ({ id: "new-" + i, status: "completed", updatedAt: "2001-01-01" }));
  const { jobs } = saveState(cwd, { jobs: [...newer, ...retained] });
  assert.equal(jobs.length, 50 + retained.length);
  for (const job of retained) {
    assert.ok(jobs.some(row => row.id === job.id));
    assert.ok(fs.existsSync(resolveJobFile(cwd, job.id)));
  }
});

test("unreadable indexes degrade for reads and are rebuilt, never emptied, by writers", t => {
  const missing = makeTempDir();
  assert.deepEqual(loadState(missing).jobs, []);
  assert.equal(updateState(missing, state => { state.config.stopReviewGate = true; }).config.stopReviewGate, true);
  const keptFiles = workspace => fs.readdirSync(resolveStateDir(workspace)).filter(name => name.startsWith("state.json.unreadable-"));

  for (const fault of ["EIO", "invalid-json"]) {
    const workspace = makeTempDir(), id = "retained";
    writeJobFile(workspace, id, { id, status: "completed", result: "retained result" });
    saveState(workspace, { config: { sentinel: "retained config" }, jobs: [{ id, status: "completed" }, { id: "other", status: "completed" }] });
    const file = resolveStateFile(workspace), jobFile = resolveJobFile(workspace, id);
    if (fault !== "EIO") fs.writeFileSync(file, '{"jobs":[');
    const before = fs.readFileSync(file, "utf8"), read = fs.readFileSync;
    const reader = t.mock.method(fs, "readFileSync", function(target, ...args) {
      if (target === file && fault === "EIO") throw Object.assign(new Error("injected state read failure"), { code: "EIO" });
      return read.call(this, target, ...args);
    });
    try {
      assert.deepEqual(loadState(workspace).jobs, []);
      assert.deepEqual(listJobs(workspace), []);
      assert.deepEqual(keptFiles(workspace), []);
      assert.equal(updateJob(workspace, id, () => null).status, "completed");
    } finally { reader.mock.restore(); }
    assert.equal(updateJob(workspace, id, () => ({ phase: "changed" })).phase, "changed");
    const kept = keptFiles(workspace);
    assert.equal(kept.length, 1);
    assert.equal(read(path.join(resolveStateDir(workspace), kept[0]), "utf8"), before);
    assert.equal(JSON.parse(read(jobFile, "utf8")).result, "retained result");
    const rebuilt = loadState(workspace);
    assert.deepEqual(rebuilt.jobs.map(job => [job.id, job.phase, job.result]), [[id, "changed", undefined]]);
    saveState(workspace, { ...rebuilt, jobs: [{ id, status: "running" }] });
    assert.equal(updateJob(workspace, id, () => null).status, "completed");
    assert.equal(loadState(workspace).jobs.find(job => job.id === id).status, "completed");
  }

  // Cold reads leave a damaged destination untouched without marking migration complete; the first writer rebuilds and migrates.
  const workspace = makeTempDir(), stateDir = resolveStateDir(workspace), stateFile = resolveStateFile(workspace);
  const legacyDir = path.join(process.env.CLAUDE_PLUGIN_DATA, "state", path.basename(stateDir));
  ensureStateDir(workspace);
  fs.mkdirSync(path.join(legacyDir, "jobs"), { recursive: true });
  fs.writeFileSync(path.join(legacyDir, "state.json"), JSON.stringify({ jobs: [{ id: "task-legacy-state", status: "completed" }] }));
  const damaged = '{"jobs":[';
  fs.writeFileSync(stateFile, damaged);
  const marker = path.join(stateDir, ".legacy-migration.json");
  assert.deepEqual(loadState(workspace).jobs, []);
  assert.equal(fs.readFileSync(stateFile, "utf8"), damaged);
  assert.equal(fs.existsSync(marker), false);

  updateState(workspace, () => {});
  assert.deepEqual(keptFiles(workspace).map(name => fs.readFileSync(path.join(stateDir, name), "utf8")), [damaged]);
  assert.deepEqual(loadState(workspace).jobs.map(job => job.id), ["task-legacy-state"]);
  assert.equal(fs.existsSync(marker), true);
});

test("status and result snapshots repair terminal private publication ahead of the index", () => {
  for (const view of ["list", "result", "latest"]) {
    const cwd = makeTempDir("repair-index-"), session = "session-repair";
    const older = { id: "older", workspaceRoot: cwd, sessionId: session, jobClass: "task", status: "completed",
      updatedAt: "2000-01-01T00:00:00.000Z", result: { status: 0, rawOutput: "old" } };
    const active = { id: "newer", workspaceRoot: cwd, sessionId: session, jobClass: "task", status: "running",
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
    upsertJob(cwd, older); writeJobFile(cwd, older.id, older);
    upsertJob(cwd, active);
    writeJobFile(cwd, active.id, { ...active, status: "completed", phase: "done", result: { status: 0, rawOutput: "new", turnEnded: true } });
    assert.equal(listJobs(cwd).find(j => j.id === active.id).status, "running");
    if (view === "list") {
      const snap = buildStatusSnapshot(cwd, { env: { ...process.env, CODEX_COMPANION_SESSION_ID: session } });
      assert.equal(snap.running.length, 0);
      assert.equal(snap.latestFinished.id, active.id);
      assert.equal(snap.latestFinished.result, undefined);
    } else {
      const prev = process.env.CODEX_COMPANION_SESSION_ID;
      process.env.CODEX_COMPANION_SESSION_ID = session;
      try {
        const resolved = resolveResultJob(cwd, view === "result" ? active.id : undefined);
        assert.equal(resolved.job.id, active.id);
        assert.equal(readStoredJob(cwd, resolved.job.id).result.rawOutput, "new");
      } finally {
        if (prev === undefined) delete process.env.CODEX_COMPANION_SESSION_ID;
        else process.env.CODEX_COMPANION_SESSION_ID = prev;
      }
    }
    assert.equal(listJobs(cwd).find(j => j.id === active.id).status, "completed");
  }
});

test("status projects authoritative private turnEnded for exact and listed jobs", () => {
  const cwd = makeTempDir("turn-ended-proj-"), session = "session-proj";
  const seed = (id, patch) => {
    const record = { id, workspaceRoot: cwd, sessionId: session, jobClass: "task", createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(), status: "running", ...patch };
    upsertJob(cwd, { id }); updateJob(cwd, id, () => record);
    return id;
  };
  const failedAcp = seed("failed-acp", { status: "failed", backend: "antigravity",
    result: { status: 1, turnEnded: true, error: "fixture", rawOutput: "private output" } });
  const pending = seed("pending", { pid: process.pid, result: { turnEnded: false } });
  const env = { ...process.env, CODEX_COMPANION_SESSION_ID: session };
  for (const job of [buildSingleJobSnapshot(cwd, failedAcp, { env }).job, buildStatusSnapshot(cwd, { all: true, env }).latestFinished]) {
    assert.deepEqual([job.id, job.turnEnded, job.result], [failedAcp, true, undefined]);
  }
  assert.equal(buildSingleJobSnapshot(cwd, pending, { env }).job.turnEnded, false);
  const legacy = seed("legacy", { status: "completed", result: { status: 0, rawOutput: "original result" } });
  assert.equal(buildSingleJobSnapshot(cwd, legacy, { env }).job.turnEnded, true);
  const refused = seed("refused", { status: "blocked", turnSubmission: null, result: { turnEnded: false } });
  assert.equal(buildSingleJobSnapshot(cwd, refused, { env }).job.turnEnded, true);
});

test("mismatched private IDs are rejected on read and update and protected during pruning or removal", () => {
  const ws = makeTempDir("state-id-"), old = "2000-01-01T00:00:00.000Z";
  const rec = (id, extra = {}) => ({ id, status: "completed", jobClass: "task", updatedAt: old, completedAt: old, result: { turnEnded: true }, ...extra });
  const a = rec("a"), b = rec("b");
  for (const job of [a, b]) writeJobFile(ws, job.id, job);
  saveState(ws, { jobs: [a, b] });
  fs.writeFileSync(resolveJobFile(ws, "a"), JSON.stringify(b));
  const baseline = fs.readFileSync(resolveStateFile(ws), "utf8");
  assert.throws(() => updateJob(ws, "a", () => ({ phase: "changed" })), /ID/);
  assert.equal(fs.readFileSync(resolveStateFile(ws), "utf8"), baseline);
  assert.deepEqual(JSON.parse(fs.readFileSync(resolveJobFile(ws, "a"), "utf8")), b);
  const { id, ...legacy } = a;
  fs.writeFileSync(resolveJobFile(ws, "a"), JSON.stringify(legacy));
  assert.equal(updateJob(ws, "a", () => ({ phase: "updated" })).id, id);
  assert.throws(() => updateJob(ws, "a", () => ({ id: "b" })), /ID/);

  const pruneWs = makeTempDir("state-id-prune-"), victim = rec("victim"), foreign = rec("foreign");
  const newer = Array.from({ length: 50 }, (_, i) => rec(`new-${i}`, { updatedAt: "2001-01-01" }));
  for (const job of [...newer, victim, foreign]) writeJobFile(pruneWs, job.id, job);
  fs.writeFileSync(resolveStateFile(pruneWs), JSON.stringify({ jobs: [...newer, victim, foreign].map(({ result, ...entry }) => entry) }));
  fs.writeFileSync(resolveJobFile(pruneWs, victim.id), JSON.stringify(foreign));
  const victimLog = resolveJobLogFile(pruneWs, victim.id);
  fs.writeFileSync(victimLog, "keep log");
  assert.throws(() => readJobFile(resolveJobFile(pruneWs, victim.id)), /ID/);
  updateState(pruneWs, () => {});
  const state = JSON.parse(fs.readFileSync(resolveStateFile(pruneWs), "utf8"));
  assert.ok(state.jobs.some(job => job.id === victim.id));
  assert.equal(new Set(state.jobs.map(job => job.id)).size, state.jobs.length);
  assert.deepEqual(JSON.parse(fs.readFileSync(resolveJobFile(pruneWs, victim.id), "utf8")), foreign);
  updateState(pruneWs, next => { next.jobs = next.jobs.filter(job => job.id !== victim.id); });
  assert.deepEqual(JSON.parse(fs.readFileSync(resolveJobFile(pruneWs, victim.id), "utf8")), foreign);
  assert.ok(fs.existsSync(victimLog));
});

test("private publication rejects linked jobs and workspace directories", () => {
  const root = makeTempDir("state-link-"), cwd = path.join(root, "workspace"), outside = path.join(root, "elsewhere");
  fs.mkdirSync(cwd); fs.mkdirSync(outside);
  const dir = resolveStateDir(cwd);
  fs.mkdirSync(dir, { recursive: true });
  fs.symlinkSync(outside, path.join(dir, "jobs"), "dir");
  assert.throws(() => writeJobFile(cwd, "a", { id: "a" }), /directory/i);
  assert.deepEqual(fs.readdirSync(outside), []);
  fs.unlinkSync(path.join(dir, "jobs")); fs.rmdirSync(dir); fs.symlinkSync(outside, dir, "dir");
  assert.throws(() => resolveJobFile(cwd, "a"), /directory/i);
  assert.deepEqual(fs.readdirSync(outside), []);
});

test("submission and ownership changes flush the private file before rename and its directory after", t => {
  const ws = makeTempDir("state-fsync-"), old = "2000-01-01T00:00:00.000Z";
  const job = { id: "a", status: "completed", jobClass: "task", updatedAt: old, turnSubmission: null };
  writeJobFile(ws, "a", job);
  saveState(ws, { jobs: [job] });
  listJobs(ws);
  const file = resolveJobFile(ws, "a"), directory = path.dirname(file), events = [];
  const sync = fs.fsyncSync, rename = fs.renameSync;
  t.mock.method(fs, "fsyncSync", fd => {
    events.push(["flush", fs.fstatSync(fd).ino]);
    return sync(fd);
  });
  t.mock.method(fs, "renameSync", (src, dst) => {
    const result = rename(src, dst);
    if (dst === file) events.push(["publish", fs.statSync(dst).ino]);
    return result;
  });
  for (const patch of [{ turnSubmission: { at: old } }, { ownerId: "new-owner", sessionId: "new-session" }]) {
    events.length = 0; updateJob(ws, "a", () => patch);
    const inode = fs.statSync(file).ino, expected = [["flush", inode], ["publish", inode]];
    if (process.platform !== "win32") expected.push(["flush", fs.statSync(directory).ino]);
    assert.deepEqual(events.slice(0, expected.length), expected);
  }
});

test("workspace index retains compact outcome evidence across updateJob, upsertJob, rebuild, and migration", () => {
  const ws = makeTempDir("state-live1-"), stateFile = resolveStateFile(ws);
  const indexed = (id, file = stateFile) => JSON.parse(fs.readFileSync(file, "utf8")).jobs.find(j => j.id === id);
  const assertEvidence = (row, { turnEnded, interruptionConfirmed, interruptionReason, inferredCompletion }) => {
    assert.equal(row.result, undefined); assert.equal(row.report, undefined);
    assert.equal(row.turnEnded, turnEnded);
    if (interruptionConfirmed !== undefined) assert.equal(row.interruptionConfirmed, interruptionConfirmed);
    if (interruptionReason === undefined) assert.equal("interruptionReason" in row, false);
    else assert.equal(row.interruptionReason, interruptionReason);
    if (inferredCompletion === undefined) assert.equal("inferredCompletion" in row, false);
    else assert.equal(row.inferredCompletion, inferredCompletion);
  };

  // 1. updateJob preserves compact fields across unrelated updates and recovery.
  const id = "task-live1-interrupted";
  updateState(ws, cur => { cur.jobs.unshift({ id, jobClass: "task", workspaceRoot: ws, status: "running", turnId: "turn-1" }); });
  updateJob(ws, id, () => ({ status: "interrupted", completedAt: new Date().toISOString(), result: { turnEnded: false, interruptionConfirmed: false } }));
  updateJob(ws, id, () => ({ cursor: 3, summary: "Unresolved interruption" }));
  assertEvidence(indexed(id), { turnEnded: false, interruptionConfirmed: false });
  updateJob(ws, id, () => ({ result: { turnEnded: false, interruptionConfirmed: false, interruptionReason: "owner_stopped", inferredCompletion: true } }));
  assertEvidence(indexed(id), { turnEnded: false, interruptionConfirmed: false, interruptionReason: "owner_stopped", inferredCompletion: true });
  updateJob(ws, id, () => ({ recovered: true, result: { turnEnded: true, interruptionConfirmed: true, interruptionReason: "owner_stopped", inferredCompletion: false } }));
  assertEvidence(indexed(id), { turnEnded: true, interruptionConfirmed: true, interruptionReason: "owner_stopped" });

  // 2. writeJobFile + upsertJob path.
  const upsertId = "task-live1-upsert";
  writeJobFile(ws, upsertId, { id: upsertId, jobClass: "task", workspaceRoot: ws, status: "interrupted", turnId: "turn-2",
    result: { turnEnded: false, interruptionConfirmed: false, interruptionReason: "lease_expired" } });
  upsertJob(ws, { id: upsertId, jobClass: "task", workspaceRoot: ws, status: "interrupted", turnId: "turn-2" });
  assertEvidence(indexed(upsertId), { turnEnded: false, interruptionConfirmed: false, interruptionReason: "lease_expired" });

  // 3. Rebuild from private files after index corruption.
  const inferredId = "task-live1-inferred";
  writeJobFile(ws, inferredId, { id: inferredId, jobClass: "task", workspaceRoot: ws, status: "completed", turnId: "turn-3",
    result: { turnEnded: false, inferredCompletion: true } });
  fs.writeFileSync(stateFile, "{corrupt");
  updateJob(ws, upsertId, () => null);
  assertEvidence(indexed(upsertId), { turnEnded: false, interruptionConfirmed: false, interruptionReason: "lease_expired" });
  assertEvidence(indexed(inferredId), { turnEnded: false, inferredCompletion: true });

  // 4. Legacy migration path.
  const migWs = makeTempDir("state-live1-mig-"), migStateDir = resolveStateDir(migWs);
  const legacyDir = path.join(process.env.CLAUDE_PLUGIN_DATA, "state", path.basename(migStateDir));
  fs.mkdirSync(path.join(legacyDir, "jobs"), { recursive: true, mode: 0o700 });
  const legacyId = "task-m123-live1";
  const legacyJob = { id: legacyId, jobClass: "task", workspaceRoot: migWs, status: "interrupted", turnId: "turn-legacy",
    updatedAt: "2026-10-01T00:00:00.000Z", result: { turnEnded: false, interruptionConfirmed: false } };
  fs.writeFileSync(path.join(legacyDir, "jobs", `${legacyId}.json`), JSON.stringify(legacyJob), { mode: 0o600 });
  fs.writeFileSync(path.join(legacyDir, "state.json"), JSON.stringify({ version: 1, jobs: [{ ...legacyJob, result: undefined }] }), { mode: 0o600 });
  listJobs(migWs);
  assertEvidence(indexed(legacyId, path.join(migStateDir, "state.json")), { turnEnded: false, interruptionConfirmed: false });
});
