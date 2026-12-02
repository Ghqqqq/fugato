import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

import { initGitRepo, makeTempDir, run } from "./helpers.mjs";
import { ensureStateDir, listJobs, listSessionJobs, loadState, resolveJobFile, resolveJobLogFile, resolveStateDir, resolveStateDirForRoot, resolveStateFile, resolveStateRoot, saveState, updateJob, updateState, upsertJob, writeJobFile } from "../plugins/codex/scripts/lib/state.mjs";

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
