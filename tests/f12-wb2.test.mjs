import "./test-environment.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { spawnOwned as spawn } from "../plugins/codex/scripts/lib/process.mjs";
import { lifecycleHarness, buildEnv } from "./fake-codex-fixture.mjs";
import { linkStaticExecutable, makeTempDir, run } from "./helpers.mjs";
import { closeRun, linkJournalJob, startRun, validateRun } from "../plugins/codex/scripts/lib/run-journal.mjs";
import * as state from "../plugins/codex/scripts/lib/state.mjs";
import { readModelCache } from "../plugins/codex/scripts/lib/models.mjs";
import { roleModelsSetup, workerDefaultsSetup } from "../plugins/codex/scripts/lib/setup-config.mjs";

const { fixture, script, json } = await lifecycleHarness();
const launcher = fileURLToPath(new URL("../plugins/codex/bin/duet", import.meta.url));
const fakeModelsCodex = fileURLToPath(new URL("./fixtures/fake-models-codex.cjs", import.meta.url));
const journalModule = new URL("../plugins/codex/scripts/lib/run-journal.mjs", import.meta.url).href;
const stateModule = new URL("../plugins/codex/scripts/lib/state.mjs", import.meta.url).href;

const readJson = file => JSON.parse(fs.readFileSync(file, "utf8"));

function isolatedEnv(t, prefix = "wb2-") {
  const root = makeTempDir(prefix);
  const cwd = path.join(root, "workspace");
  const home = path.join(root, "isolated");
  const data = path.join(root, "data");
  fs.mkdirSync(cwd, { recursive: true });
  const saved = {
    CODEX_COMPANION_HOME: process.env.CODEX_COMPANION_HOME,
    CLAUDE_PLUGIN_DATA: process.env.CLAUDE_PLUGIN_DATA,
    CODEX_COMPANION_SESSION_ID: process.env.CODEX_COMPANION_SESSION_ID
  };
  const session = `${prefix}session`;
  const env = {
    ...buildEnv(root),
    CODEX_COMPANION_HOME: home,
    CLAUDE_PLUGIN_DATA: data,
    CODEX_COMPANION_SESSION_ID: session
  };
  Object.assign(process.env, {
    CODEX_COMPANION_HOME: home,
    CLAUDE_PLUGIN_DATA: data,
    CODEX_COMPANION_SESSION_ID: session
  });
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, cwd, home, data, session, env };
}

function spawnCloseRun(cwd, session, runId, env) {
  const code = `
    import { closeRun } from ${JSON.stringify(journalModule)};
    try {
      const closed = closeRun(${JSON.stringify(cwd)}, ${JSON.stringify(session)}, { judgment: "passed", summary: "Concurrent close" }, ${JSON.stringify(runId)}, process.env);
      process.stdout.write(JSON.stringify({ ok: true, closed }));
    } catch (error) {
      process.stdout.write(JSON.stringify({ ok: false, code: error.code ?? null, message: error.message, issues: error.validation?.issues ?? [] }));
    }
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", code], {
    cwd,
    env,
    stdio: ["ignore", "pipe", "pipe"]
  });
  let stdout = "", stderr = "";
  child.stdout.on("data", chunk => { stdout += chunk; });
  child.stderr.on("data", chunk => { stderr += chunk; });
  const done = new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", status => resolve({ status, stdout, stderr }));
  });
  return { child, done };
}

test("MODES-1: updateJobUnderJournalLock publishes linkage inside linkJournalJob callback and refuses concurrent passed closeRun", async t => {
  assert.equal(typeof state.updateJobUnderJournalLock, "function", "state.mjs must export updateJobUnderJournalLock");

  // 1. Same-workspace run: journal lock and workspace state lock share <stateDir>/.state-lock.
  const f = isolatedEnv(t, "wb2-modes1-same-");
  const { runId } = startRun(f.cwd, f.session, { goal: "Link under one lock", criteria: [] }, f.env);
  const jobId = "task-modes1-same";
  const baseJob = {
    id: jobId,
    workspaceRoot: f.cwd,
    cwd: f.cwd,
    sessionId: f.session,
    jobClass: "task",
    status: "queued",
    title: "Queued task",
    model: "gpt-6-astra",
    effort: "xhigh",
    sandbox: "read-only"
  };
  state.updateState(f.cwd, current => { current.jobs.unshift(baseJob); });

  let concurrentClose;
  let reentrantError = null;
  const linked = linkJournalJob(baseJob, "Exact brief\n", f.env, linkage => {
    // Ordinary updateJob must still refuse re-entry under the held lock.
    try { state.updateJob(f.cwd, jobId, () => linkage); }
    catch (error) { reentrantError = error; }
    // The journal-lock primitive publishes private file + index without re-entering.
    const updated = state.updateJobUnderJournalLock(f.cwd, jobId, () => linkage);
    assert.equal(updated.runId, runId);
    // Start a concurrent closeRun while the journal lock is still held, before job_started is appended.
    concurrentClose = spawnCloseRun(f.cwd, f.session, runId, f.env);
    // Give the child process a brief moment to contend on the journal lock.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 120);
  });

  assert.match(reentrantError?.message ?? "", /Re-entrant/);
  assert.equal(linked.runId, runId);
  const closeResult = await concurrentClose.done;
  assert.equal(closeResult.status, 0, closeResult.stderr);
  const closePayload = JSON.parse(closeResult.stdout);
  assert.equal(closePayload.ok, false, "passed closeRun must be refused while linked job is queued");
  assert.equal(closePayload.code, "RUN_HAS_OPEN_ISSUES");
  assert.ok(closePayload.issues.some(issue => issue.kind === "unfinished_job" && issue.jobId === jobId));

  const stateDir = state.resolveStateDir(f.cwd, f.env);
  const privateJob = readJson(path.join(stateDir, "jobs", `${jobId}.json`));
  const indexedJob = readJson(path.join(stateDir, "state.json")).jobs.find(j => j.id === jobId);
  assert.equal(privateJob.runId, runId);
  assert.equal(indexedJob.runId, runId);
  assert.equal(validateRun(f.cwd, f.session, runId, f.env).issues[0]?.kind, "unfinished_job");

  // Validation parity & non-journal lock re-entry refusal.
  assert.throws(() => state.updateJobUnderJournalLock(f.cwd, jobId, () => ({ id: "wrong-id" })), /ID/);
  assert.throws(() => state.updateState(f.cwd, () => {
    state.updateJobUnderJournalLock(f.cwd, jobId, () => ({ phase: "reenter" }));
  }), /Re-entrant/);

  // 2. Cross-workspace run: journal lock is on workspace A, job state lock is on workspace B (journal -> state).
  const otherCwd = path.join(f.root, "workspace-b");
  fs.mkdirSync(otherCwd, { recursive: true });
  const otherStateDir = state.resolveStateDir(otherCwd, f.env);
  assert.notEqual(otherStateDir, stateDir);
  const crossId = "task-modes1-cross";
  const crossJob = {
    ...baseJob,
    id: crossId,
    workspaceRoot: otherCwd,
    cwd: otherCwd,
    request: { run: runId }
  };
  state.updateState(otherCwd, current => { current.jobs.unshift(crossJob); });

  const lockAcquisitions = [];
  const origRename = fs.renameSync;
  const spy = t.mock.method(fs, "renameSync", function (src, dst) {
    if (String(dst) === path.join(otherStateDir, ".state-lock")) lockAcquisitions.push(String(dst));
    return origRename.call(this, src, dst);
  });
  let crossClose;
  try {
    const crossLinked = linkJournalJob(crossJob, "Cross brief\n", f.env, linkage => {
      state.updateJobUnderJournalLock(otherCwd, crossId, () => linkage);
      crossClose = spawnCloseRun(f.cwd, f.session, runId, f.env);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 120);
    });
    assert.equal(crossLinked.runId, runId);
    assert.equal(crossLinked.runStateDir, stateDir);
  } finally {
    spy.mock.restore();
  }
  assert.equal(lockAcquisitions.length, 1, "cross-workspace linkage must acquire the job workspace's state lock");
  const crossCloseResult = await crossClose.done;
  assert.equal(crossCloseResult.status, 0, crossCloseResult.stderr);
  const crossPayload = JSON.parse(crossCloseResult.stdout);
  assert.equal(crossPayload.ok, false);
  assert.equal(crossPayload.code, "RUN_HAS_OPEN_ISSUES");
  assert.ok(crossPayload.issues.some(issue => issue.kind === "unfinished_job" && issue.jobId === crossId));

  // 3. Interleave a concurrent closeRun strictly between job_started and linkage publication via afterStart.
  const afterId = "task-modes1-after-start";
  const afterJob = { ...baseJob, id: afterId, request: { run: runId } };
  state.updateState(f.cwd, current => { current.jobs.unshift(afterJob); });
  let afterClose;
  const afterLinked = linkJournalJob(afterJob, "After brief\n", f.env, undefined, linkage => {
    // job_started is already appended to journal.jsonl; start closeRun BEFORE publishing runId to the job record.
    const rows = fs.readFileSync(path.join(stateDir, "runs", runId, "journal.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
    assert.ok(rows.some(row => row.type === "job_started" && row.jobId === afterId));
    afterClose = spawnCloseRun(f.cwd, f.session, runId, f.env);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 120);
    // Publish linkage while the journal lock is still held; closeRun cannot proceed until after this completes.
    state.updateJobUnderJournalLock(f.cwd, afterId, () => linkage);
  });
  assert.equal(afterLinked.runId, runId);
  const afterCloseResult = await afterClose.done;
  assert.equal(afterCloseResult.status, 0, afterCloseResult.stderr);
  const afterPayload = JSON.parse(afterCloseResult.stdout);
  assert.equal(afterPayload.ok, false);
  assert.equal(afterPayload.code, "RUN_HAS_OPEN_ISSUES");
  assert.ok(afterPayload.issues.some(issue => issue.kind === "unfinished_job" && issue.jobId === afterId));
});

test("MODES-1: codex-companion task dispatch links under one journal lock so interleaved closeRun fails with unfinished_job", () => {
  const f = fixture("review-ok");
  f.env.CODEX_COMPANION_HOME = path.join(f.dir, "isolated");
  f.env.CODEX_COMPANION_SESSION_ID = path.basename(f.dir);
  const { runId } = startRun(f.repo, f.env.CODEX_COMPANION_SESSION_ID, { goal: "Single lock dispatch", criteria: [] }, f.env);
  const stateDir = state.resolveStateDir(f.repo, f.env);
  const lockDir = path.join(stateDir, ".state-lock");
  const closeOut = path.join(f.dir, "close-out.json");
  const preload = path.join(f.dir, "interleave-close.mjs");

  // Intercept the first release of the workspace lock after the private job
  // file receives runId. Before the fix, updateJob ran outside the journal
  // lock and released .state-lock before job_started was appended, allowing
  // closeRun to close the run as passed. After the fix, the lock stays held
  // until both the private linkage and job_started are written.
  fs.writeFileSync(preload, `
    import fs from "node:fs";
    import path from "node:path";
    import { syncBuiltinESMExports } from "node:module";
    import { closeRun } from ${JSON.stringify(journalModule)};
    const rename = fs.renameSync, rmdir = fs.rmdirSync;
    let linkageJobId = null, probed = false;
    fs.renameSync = function(src, dst) {
      const result = rename.call(this, src, dst);
      if (!probed && String(dst).startsWith(${JSON.stringify(path.join(stateDir, "jobs") + path.sep)}) && String(dst).endsWith(".json")) {
        try {
          const parsed = JSON.parse(fs.readFileSync(dst, "utf8"));
          if (parsed.runId === ${JSON.stringify(runId)} && parsed.status === "queued") linkageJobId = parsed.id;
        } catch {}
      }
      return result;
    };
    fs.rmdirSync = function(target, ...rest) {
      const result = rmdir.call(this, target, ...rest);
      if (linkageJobId && !probed && String(target) === ${JSON.stringify(lockDir)}) {
        probed = true;
        try {
          const closed = closeRun(${JSON.stringify(f.repo)}, ${JSON.stringify(f.env.CODEX_COMPANION_SESSION_ID)},
            { judgment: "passed", summary: "Interleaved close" }, ${JSON.stringify(runId)}, process.env);
          fs.writeFileSync(${JSON.stringify(closeOut)}, JSON.stringify({ ok: true, jobId: linkageJobId, closed }));
        } catch (error) {
          fs.writeFileSync(${JSON.stringify(closeOut)}, JSON.stringify({
            ok: false, jobId: linkageJobId, code: error.code ?? null, issues: error.validation?.issues ?? []
          }));
        }
      }
      return result;
    };
    syncBuiltinESMExports();
  `);

  const dispatched = run(process.execPath, ["--import", preload, script, "task", "--run", runId, "--json", "Run"], {
    cwd: f.repo,
    env: f.env
  });
  assert.equal(dispatched.status, 0, dispatched.stderr + dispatched.stdout);
  const report = JSON.parse(dispatched.stdout);
  const observed = readJson(closeOut);
  assert.equal(observed.ok, false, "interleaved closeRun must not pass while the linked job is queued");
  assert.equal(observed.code, "RUN_HAS_OPEN_ISSUES");
  assert.ok(observed.issues.some(issue => issue.kind === "unfinished_job" && issue.jobId === report.jobId));

  // Normal dispatch still linked and finished cleanly.
  const rows = fs.readFileSync(path.join(stateDir, "runs", runId, "journal.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
  assert.ok(rows.some(row => row.type === "job_started" && row.jobId === report.jobId));
  assert.ok(rows.some(row => row.type === "job_finished" && row.jobId === report.jobId));
  assert.equal(rows.some(row => row.type === "run_closed"), false);
});

test("LIVE-1: workspace index retains compact outcome evidence across updateJob, upsertJob, rebuild, and migration", t => {
  const f = isolatedEnv(t, "wb2-live1-");
  const stateDir = state.resolveStateDir(f.cwd, f.env);
  const stateFile = path.join(stateDir, "state.json");

  // 1. updateJob publish (interrupted with turnEnded=false, interruptionConfirmed=false, no interruptionReason)
  const id = "task-live1-interrupted";
  state.updateState(f.cwd, current => {
    current.jobs.unshift({ id, jobClass: "task", workspaceRoot: f.cwd, status: "running", turnId: "turn-1" });
  });
  state.updateJob(f.cwd, id, () => ({
    status: "interrupted",
    completedAt: new Date().toISOString(),
    result: { turnEnded: false, interruptionConfirmed: false }
  }));
  // A subsequent unrelated update must keep those compact fields in state.json while stripping result/report.
  state.updateJob(f.cwd, id, () => ({ cursor: 3, summary: "Unresolved interruption" }));
  let indexed = readJson(stateFile).jobs.find(job => job.id === id);
  assert.equal(indexed.result, undefined);
  assert.equal(indexed.report, undefined);
  assert.equal(indexed.turnEnded, false);
  assert.equal(indexed.interruptionConfirmed, false);
  assert.equal("interruptionReason" in indexed, false);
  assert.equal("inferredCompletion" in indexed, false);

  // With interruptionReason + inferredCompletion, then resolved via recovery.
  state.updateJob(f.cwd, id, () => ({
    result: { turnEnded: false, interruptionConfirmed: false, interruptionReason: "owner_stopped", inferredCompletion: true }
  }));
  indexed = readJson(stateFile).jobs.find(job => job.id === id);
  assert.equal(indexed.turnEnded, false);
  assert.equal(indexed.interruptionConfirmed, false);
  assert.equal(indexed.interruptionReason, "owner_stopped");
  assert.equal(indexed.inferredCompletion, true);

  state.updateJob(f.cwd, id, () => ({
    recovered: true,
    result: { turnEnded: true, interruptionConfirmed: true, interruptionReason: "owner_stopped", inferredCompletion: false }
  }));
  indexed = readJson(stateFile).jobs.find(job => job.id === id);
  assert.equal(indexed.turnEnded, true);
  assert.equal(indexed.interruptionConfirmed, true);
  assert.equal(indexed.interruptionReason, "owner_stopped");
  assert.equal("inferredCompletion" in indexed, false);

  // 2. writeJobFile + upsertJob path (both with full record and with index-only patch after writeJobFile).
  const upsertId = "task-live1-upsert";
  const upsertRecord = {
    id: upsertId,
    jobClass: "task",
    workspaceRoot: f.cwd,
    status: "interrupted",
    turnId: "turn-2",
    result: { turnEnded: false, interruptionConfirmed: false, interruptionReason: "lease_expired" }
  };
  state.writeJobFile(f.cwd, upsertId, upsertRecord);
  state.upsertJob(f.cwd, { id: upsertId, jobClass: "task", workspaceRoot: f.cwd, status: "interrupted", turnId: "turn-2" });
  let upserted = readJson(stateFile).jobs.find(job => job.id === upsertId);
  assert.equal(upserted.turnEnded, false);
  assert.equal(upserted.interruptionConfirmed, false);
  assert.equal(upserted.interruptionReason, "lease_expired");

  // 3. Index rebuild from private job files after corruption.
  const inferredId = "task-live1-inferred";
  state.writeJobFile(f.cwd, inferredId, {
    id: inferredId,
    jobClass: "task",
    workspaceRoot: f.cwd,
    status: "completed",
    turnId: "turn-3",
    result: { turnEnded: false, inferredCompletion: true }
  });
  fs.writeFileSync(stateFile, "{corrupt");
  state.updateJob(f.cwd, upsertId, () => null);
  const rebuiltJobs = readJson(stateFile).jobs;
  const rebuiltUpsert = rebuiltJobs.find(job => job.id === upsertId);
  const rebuiltInferred = rebuiltJobs.find(job => job.id === inferredId);
  assert.equal(rebuiltUpsert.result, undefined);
  assert.equal(rebuiltUpsert.turnEnded, false);
  assert.equal(rebuiltUpsert.interruptionConfirmed, false);
  assert.equal(rebuiltUpsert.interruptionReason, "lease_expired");
  assert.equal(rebuiltInferred.result, undefined);
  assert.equal(rebuiltInferred.turnEnded, false);
  assert.equal(rebuiltInferred.inferredCompletion, true);

  // 4. Legacy migration path.
  const migCwd = path.join(f.root, "migrated-workspace");
  fs.mkdirSync(migCwd, { recursive: true });
  const migStateDir = state.resolveStateDir(migCwd, f.env);
  const legacyDir = path.join(f.data, "state", path.basename(migStateDir));
  fs.mkdirSync(path.join(legacyDir, "jobs"), { recursive: true, mode: 0o700 });
  const legacyId = "task-m123-live1";
  const legacyJob = {
    id: legacyId,
    jobClass: "task",
    workspaceRoot: migCwd,
    status: "interrupted",
    turnId: "turn-legacy",
    updatedAt: "2026-10-01T00:00:00.000Z",
    result: { turnEnded: false, interruptionConfirmed: false }
  };
  fs.writeFileSync(path.join(legacyDir, "jobs", `${legacyId}.json`), JSON.stringify(legacyJob), { mode: 0o600 });
  fs.writeFileSync(path.join(legacyDir, "state.json"), JSON.stringify({ version: 1, jobs: [{ ...legacyJob, result: undefined }] }), { mode: 0o600 });
  state.listJobs(migCwd);
  const migrated = readJson(path.join(migStateDir, "state.json")).jobs.find(job => job.id === legacyId);
  assert.equal(migrated.result, undefined);
  assert.equal(migrated.turnEnded, false);
  assert.equal(migrated.interruptionConfirmed, false);
});

test("SETUP-13: fugato models persists a live snapshot that offline setup checks alongside fresh models_cache.json", t => {
  const dir = makeTempDir("wb2-setup13-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const home = path.join(dir, "isolated");
  fs.mkdirSync(home, { recursive: true });
  const codexBin = path.join(dir, "codex");
  const missingBin = path.join(dir, "missing-codex");
  const calls = path.join(dir, "calls.jsonl");
  const pidFile = path.join(dir, "pid");
  const cacheFile = path.join(home, "models_cache.json");
  const snapshotFile = path.join(home, "duet", "models-snapshot.json");

  const liveModels = [
    {
      slug: "catalog-new",
      display_name: "Catalog New",
      description: "Live-only model",
      visibility: "list",
      priority: 1,
      supported_reasoning_levels: [{ effort: "high" }, { effort: "ultra" }],
      default_reasoning_level: "high",
      context_window: 256000
    }
  ];
  const writeFixtureConfig = behavior => fs.writeFileSync(
    path.join(dir, "models-fixture-config.json"),
    JSON.stringify({ behavior, models: liveModels, calls, pidFile }),
    "utf8"
  );
  writeFixtureConfig("catalog");
  linkStaticExecutable(codexBin, fakeModelsCodex);

  // Fresh (1-hour-old) cache that lacks catalog-new.
  const writeFreshCache = () => fs.writeFileSync(cacheFile, JSON.stringify({
    fetched_at: new Date(Date.now() - 3600000).toISOString(),
    models: [{ slug: "cached-old", supported_reasoning_levels: [{ effort: "high" }] }]
  }));
  writeFreshCache();

  const onlineEnv = {
    ...buildEnv(dir),
    CODEX_COMPANION_HOME: home,
    CLAUDE_PLUGIN_DATA: path.join(dir, "data"),
    CODEX_COMPANION_BIN: codexBin,
    CODEX_COMPANION_SESSION_ID: "setup13-test"
  };
  const offlineEnv = { ...onlineEnv, CODEX_COMPANION_BIN: missingBin };
  const call = (env, ...args) => run(process.execPath, [launcher, ...args], { env, cwd: dir });

  // Before fugato models runs, offline setup rejects catalog-new against the fresh cache with accurate advice.
  assert.throws(() => workerDefaultsSetup({ env: offlineEnv, defaultModel: "catalog-new" }), error => {
    assert.match(error.message, /fugato models --all/);
    assert.match(error.message, /setup uses the isolated cache/i);
    assert.doesNotMatch(error.message, /models to refresh/);
    return true;
  });
  assert.throws(() => roleModelsSetup({ env: offlineEnv, models: ["debug=catalog-new"] }), /--role-model/);

  // Failed live listing (fallback to cache) must NOT write a snapshot.
  writeFixtureConfig("error");
  const fallback = json(call(onlineEnv, "models", "--json"));
  assert.equal(fallback.source, "cache");
  assert.equal(fs.existsSync(snapshotFile), false);

  // Successful live listing writes the sanitized snapshot under CODEX_COMPANION_HOME/duet/.
  writeFixtureConfig("catalog");
  const listed = json(call(onlineEnv, "models", "--json"));
  assert.equal(listed.source, "app-server");
  assert.deepEqual(listed.models.map(m => m.slug), ["catalog-new"]);
  assert.equal(fs.existsSync(snapshotFile), true, "successful live listing must write models-snapshot.json");
  if (process.platform !== "win32") assert.equal(fs.statSync(snapshotFile).mode & 0o777, 0o600);
  const savedSnapshotText = fs.readFileSync(snapshotFile, "utf8");
  assert.doesNotMatch(savedSnapshotText, /RUNTIME_SECRET|token/);
  const savedSnapshot = JSON.parse(savedSnapshotText);
  assert.equal(savedSnapshot.source, "app-server");
  assert.ok(Number.isFinite(Date.parse(savedSnapshot.fetchedAt)));
  // Confirm models_cache.json is still fresh-but-stale (unchanged).
  assert.deepEqual(readModelCache(offlineEnv).models.map(m => m.slug), ["cached-old"]);

  // Offline setup now accepts catalog-new for both --default-model and --role-model without starting a runtime!
  const defaultSaved = json(call(offlineEnv, "setup", "--default-model", "catalog-new", "--default-effort", "ultra", "--json"));
  assert.equal(defaultSaved.defaultModel.value, "catalog-new");
  assert.equal(defaultSaved.defaultEffort.value, "ultra");
  assert.deepEqual(defaultSaved.warnings, []);

  const roleSaved = json(call(offlineEnv, "setup", "--role-model", "debug=catalog-new:ultra", "--json"));
  assert.equal(roleSaved.roles.roles.find(r => r.id === "debug").model, "catalog-new");
  assert.equal(roleSaved.roles.roles.find(r => r.id === "debug").effort, "ultra");
  assert.deepEqual(roleSaved.warnings, []);

  // Snapshot effort restrictions and absent slugs are still enforced.
  assert.throws(() => roleModelsSetup({ env: offlineEnv, models: ["debug=catalog-new:low"], dryRun: true }), /effort.*catalog-new.*high, ultra/);
  assert.throws(() => workerDefaultsSetup({ env: offlineEnv, defaultModel: "still-absent", dryRun: true }), /fugato models --all/);

  // 24-hour freshness rule applies to the snapshot too: a 25-hour-old snapshot cannot bypass a fresh cache.
  fs.writeFileSync(snapshotFile, JSON.stringify({
    ...savedSnapshot,
    fetchedAt: new Date(Date.now() - 25 * 3600000).toISOString()
  }));
  assert.throws(() => workerDefaultsSetup({ env: offlineEnv, defaultModel: "catalog-new", dryRun: true }), /fugato models --all/);

  // Malformed snapshots are ignored (never fatal): cached-old still works, catalog-new is rejected.
  for (const broken of ["{broken", JSON.stringify({ version: 2, source: "app-server", fetchedAt: new Date().toISOString(), models: [] }), "null"]) {
    fs.writeFileSync(snapshotFile, broken);
    assert.doesNotThrow(() => workerDefaultsSetup({ env: offlineEnv, defaultModel: "cached-old", dryRun: true }));
    assert.throws(() => workerDefaultsSetup({ env: offlineEnv, defaultModel: "catalog-new", dryRun: true }), /fugato models --all/);
  }
});
