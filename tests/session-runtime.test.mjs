import test from "node:test";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { makeTempDir, run } from "./helpers.mjs";
import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { saveBrokerSession } from "../plugins/codex/scripts/lib/broker-lifecycle.mjs";
import { getSessionRuntimeStatus } from "../plugins/codex/scripts/lib/codex.mjs";
import { readJobFile, resolveJobFile, resolveStateDir, updateJob, upsertJob, writeJobFile } from "../plugins/codex/scripts/lib/state.mjs";
import { adoptJob, requestCancel } from "../plugins/codex/scripts/lib/job-runtime.mjs";
import { pruneSessionMarkers, writeSessionMarker } from "../plugins/codex/scripts/lib/session-markers.mjs";
import { claudeSnapshotFile, recordClaudeTranscript } from "../plugins/codex/scripts/lib/claude-memory.mjs";
import { setMode } from "../plugins/codex/scripts/lib/ultra-codex-mode.mjs";
import { runWithRetainedStdin } from "./stdin-fixture.mjs";

function withEnv(overrides, fn) {
  const previous = new Map();
  for (const [key, value] of Object.entries(overrides)) {
    previous.set(key, Object.hasOwn(process.env, key) ? process.env[key] : undefined);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try { return fn(); }
  finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test("empty runtime endpoint falls back to saved workspace broker and honors --cwd", () => {
  const repo = makeTempDir();
  const invocationWorkspace = makeTempDir();
  const bin = makeTempDir();
  installFakeCodex(bin);
  saveBrokerSession(repo, { endpoint: "unix:/fixture/saved.sock" });
  for (const endpoint of [undefined, "", "  "]) {
    const env = { CODEX_COMPANION_APP_SERVER_ENDPOINT: endpoint };
    assert.equal(getSessionRuntimeStatus(env, repo).endpoint, "unix:/fixture/saved.sock");
    assert.equal(getSessionRuntimeStatus(env, repo).mode, "shared");
  }
  assert.equal(getSessionRuntimeStatus({ CODEX_COMPANION_APP_SERVER_ENDPOINT: "unix:/fixture/override.sock" }, repo).endpoint, "unix:/fixture/override.sock");
  const companion = fileURLToPath(new URL("../plugins/codex/scripts/codex-companion.mjs", import.meta.url));
  const status = run(process.execPath, [companion, "status", "--json", "--cwd", repo], { cwd: invocationWorkspace, env: buildEnv(bin) });
  assert.equal(status.status, 0, status.stderr);
  assert.equal(JSON.parse(status.stdout).sessionRuntime.mode, "shared");
  assert.equal(JSON.parse(status.stdout).sessionRuntime.endpoint, "unix:/fixture/saved.sock");
  const setup = run(process.execPath, [companion, "setup", "--cwd", repo, "--json"], { cwd: invocationWorkspace, env: buildEnv(bin) });
  assert.equal(setup.status, 0, setup.stderr);
  assert.equal(JSON.parse(setup.stdout).sessionRuntime.mode, "shared");
  assert.equal(JSON.parse(setup.stdout).sessionRuntime.endpoint, "unix:/fixture/saved.sock");
  assert.equal(getSessionRuntimeStatus({ CODEX_COMPANION_APP_SERVER_ENDPOINT: "" }, makeTempDir()).mode, "direct");
});

// Shared fixture; these contracts were moved from worker-lifecycle to balance file runtime.
{
const {
  fs, path, makeTempDir, initGitRepo, run, resolveIsolatedCodexHome, resolveSessionMarkersRoot, AGENT_NAMES, hook, fixture, json, direct, waitUntil, job
} = await (await import('./fake-codex-fixture.mjs')).lifecycleHarness();

test("SessionEnd cleans up despite retained stdin and malformed session entries", async () => {
  const f = fixture(), sessionId = "fixture-session", dir = resolveStateDir(f.repo, f.env);
  const savedMode = setMode(f.repo, sessionId, { name: "ultra" }, f.env);
  recordClaudeTranscript({ sessionId, transcriptPath: path.join(f.repo, "transcript.jsonl") }, f.env);
  const snapshot = claudeSnapshotFile(sessionId, f.env);
  const record = { id: "late-eof-job", status: "running", jobClass: "task", sessionId, workspaceRoot: f.repo };
  const file = path.join(dir, "jobs", `${record.id}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(record));
  const index = path.join(dir, "state.json"), bytes = JSON.stringify({ jobs: [null, false, 7, "bad", [], record] });
  fs.writeFileSync(index, bytes);
  const stopped = run(process.execPath, [fileURLToPath(new URL("../plugins/codex/scripts/stop-review-gate-hook.mjs", import.meta.url))], {
    cwd: f.repo, env: f.env, input: JSON.stringify({ session_id: sessionId, cwd: f.repo }) });
  assert.equal(stopped.status, 0, stopped.stderr);
  assert.equal(fs.readFileSync(index, "utf8"), bytes, "inventory reads never rewrite malformed entries");
  const ended = await runWithRetainedStdin(hook, ["SessionEnd"], JSON.stringify({ session_id: sessionId, cwd: f.repo }), {
    cwd: f.repo, env: f.env
  });
  assert.equal(ended.status, 0, ended.stderr);
  assert.equal(ended.inputEnded, false);
  assert.equal(fs.existsSync(savedMode.file), true, "the session mode remains available for resume");
  assert.equal(fs.existsSync(snapshot), false);
  assert.equal(JSON.parse(fs.readFileSync(file)).cancelRequested?.reason, "session_end");
});

test("SessionEnd shares one deadline across snapshot contention, inventory and cancellation", () => {
  const f = fixture(), dir = resolveStateDir(f.repo, f.env), id = "deadline-job";
  const memoryDir = path.join(path.dirname(dir), "claude-memory"), lock = path.join(memoryDir, ".state-lock");
  fs.mkdirSync(lock, { recursive: true }); fs.writeFileSync(path.join(lock, `owner-${process.pid}-fixture`), "");
  const record = { id, status: "running", jobClass: "task", sessionId: "fixture-session", workspaceRoot: f.repo };
  const file = path.join(dir, "jobs", `${id}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(record));
  fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({ jobs: [record] }));
  const preload = path.join(f.dir, "deadline-clock.mjs"), trace = path.join(f.dir, "clock.json");
  fs.writeFileSync(preload, `
    import fs from "node:fs";
    const start = Date.now(); let elapsed = 0, lockWait = 0;
    Date.now = () => start + elapsed;
    Atomics.wait = (_array, _index, _value, ms) => { elapsed += ms; lockWait += ms; return "timed-out"; };
    globalThis.setTimeout = (callback, ms) => { elapsed += ms; queueMicrotask(callback); };
    process.on("exit", () => fs.writeFileSync(${JSON.stringify(trace)}, JSON.stringify({ elapsed, lockWait })));
  `);
  const ended = run(process.execPath, ["--import", preload, hook, "SessionEnd"], { cwd: f.repo, env: f.env,
    input: JSON.stringify({ session_id: "fixture-session", cwd: f.repo }) });
  assert.equal(ended.status, 0, ended.stderr);
  const clock = JSON.parse(fs.readFileSync(trace));
  assert.ok(clock.lockWait >= 1000, "the live snapshot lock was contended");
  assert.ok(clock.elapsed <= 4000, `all simulated waits share the four-second budget: ${clock.elapsed}`);
  assert.equal(JSON.parse(fs.readFileSync(file)).cancelRequested.reason, "session_end");
  assert.ok(fs.existsSync(lock), "a live owner's lock is preserved");
});

test("SessionEnd cancels legacy session owners across workspaces without cancelling foreign jobs", async () => {
  const f = fixture(), launch = json(f.call("task", "--detached", "--json", "--owner", "fixture-session", "fixture"));
  await waitUntil(() => job(f, launch.jobId).turnId);
  withEnv(f.env, () => updateJob(f.repo, launch.jobId, () => ({ sessionId: undefined, activity: undefined, activityCursors: undefined, activitySeq: undefined })));
  f.env.CODEX_COMPANION_SESSION_ID = "foreign-session";
  const foreign = json(f.call("task", "--detached", "--json", "foreign fixture"));
  f.env.CODEX_COMPANION_SESSION_ID = "fixture-session";
  await waitUntil(() => job(f, foreign.jobId).turnId);
  const parentRepo = makeTempDir(); initGitRepo(parentRepo);
  const end = run(process.execPath, [hook, "SessionEnd"], { cwd: parentRepo, env: f.env, input: JSON.stringify({ session_id: "fixture-session", cwd: parentRepo }) });
  assert.equal(end.status, 0, end.stderr);
  const result = json(f.call("result", launch.jobId, "--details"), 1);
  assert.equal(result.status, "interrupted"); assert.equal(result.interruptionReason, "session_end"); assert.equal(result.interruptionConfirmed, true);
  assert.equal(job(f, foreign.jobId).status, "running");
  json(f.call("cancel", foreign.jobId, "--json"));
});

test("SessionEnd rechecks the session after adoption during its inventory", () => {
  const expectSession = session => current => (current.sessionId === undefined ? current.ownerId : current.sessionId) === session;
  for (const destination of ["fixture-session", "replacement-session"]) {
    const dir = makeTempDir("session-adopt-"), repo = path.join(dir, "repo"), id = "session-end-adoption";
    fs.mkdirSync(repo);
    const env = { CLAUDE_PLUGIN_DATA: path.join(dir, "data"), CODEX_COMPANION_HOME: path.join(dir, "home") };
    const record = { id, jobClass: "task", status: "running", workspaceRoot: repo, sessionId: "fixture-session", ownerId: "old-owner",
      ownerAttached: false, leaseSec: 180, leaseExpiresAt: Date.now() + 180000, createdAt: new Date().toISOString() };
    const current = withEnv(env, () => {
      upsertJob(repo, record);
      writeJobFile(repo, id, record);
      assert.equal(adoptJob(repo, id, destination).adopted, true);
      const cancelled = requestCancel(repo, id, "session_end", { lockTimeoutMs: 0, expect: expectSession("fixture-session") });
      assert.equal(Boolean(cancelled), destination === "fixture-session");
      return readJobFile(resolveJobFile(repo, id));
    });
    assert.equal(current.sessionId, destination);
    assert.notEqual(current.ownerId, record.ownerId);
    assert.equal(current.status, "running");
    if (destination === "fixture-session") assert.equal(current.cancelRequested?.reason, "session_end");
    else assert.equal(current.cancelRequested, undefined);
  }
});

test("direct tasks write private atomic session markers", () => {
  const f = fixture("task-ok"), canonicalHome = resolveIsolatedCodexHome(f.env);
  fs.mkdirSync(canonicalHome); const alias = path.join(f.dir, "home-alias"); fs.symlinkSync(canonicalHome, alias); f.env.CODEX_COMPANION_HOME = alias;
  const root = resolveSessionMarkersRoot(f.env); assert.equal(root, path.join(canonicalHome, "duet", "sessions"));
  const launched = direct(f.call("task", "--direct", "marker fixture"));
  const saved = job(f, launched.jobId), markerFile = path.join(root, "fixture-session", `${launched.jobId}.json`);
  const marker = JSON.parse(fs.readFileSync(markerFile, "utf8"));
  assert.deepEqual(marker, { v: 1, jobId: launched.jobId, jobFile: saved.logFile.replace(/\.log$/, ".json"), logFile: saved.logFile, title: saved.title, name: saved.agentName, summary: "marker fixture", workspaceRoot: f.repo, createdAt: saved.createdAt });
  assert.ok(AGENT_NAMES.includes(saved.agentName));
  assert.equal(launched.worker, saved.agentName);
  assert.equal(fs.statSync(markerFile).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(markerFile)).mode & 0o777, 0o700);
  assert.ok(fs.existsSync(marker.jobFile)); assert.ok(fs.existsSync(marker.logFile));
  assert.deepEqual(fs.readdirSync(path.join(root, "fixture-session")), [`${launched.jobId}.json`], "no temporary marker files remain");
});

test("missing or unsafe session IDs leave no marker and marker write failures never throw", t => {
  const dir = makeTempDir("marker-guard-"), repo = path.join(dir, "repo");
  fs.mkdirSync(repo);
  const env = { CODEX_COMPANION_HOME: path.join(dir, "home"), CLAUDE_PLUGIN_DATA: path.join(dir, "data") };
  const root = resolveSessionMarkersRoot(env);
  withEnv(env, () => {
    for (const sessionId of ["", "../escape"]) {
      writeSessionMarker({ sessionId, id: "task-1", workspaceRoot: repo, title: "t", summary: "s", createdAt: new Date().toISOString() });
      assert.equal(fs.existsSync(root), false);
    }
    fs.mkdirSync(path.dirname(root), { recursive: true });
    fs.writeFileSync(root, "not a directory");
    const warnings = [];
    t.mock.method(process.stderr, "write", chunk => { warnings.push(String(chunk)); return true; });
    writeSessionMarker({ sessionId: "fixture-session", id: "task-1", workspaceRoot: repo, title: "t", summary: "s", createdAt: new Date().toISOString() });
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /Session marker not written:/);
    assert.equal(fs.readFileSync(root, "utf8"), "not a directory");
  });
});

test("pruneSessionMarkers removes only stale markers without following symlinks", t => {
  const dir = makeTempDir("marker-prune-"), repo = path.join(dir, "repo");
  fs.mkdirSync(repo);
  const env = { ...process.env, CODEX_COMPANION_HOME: path.join(dir, "home"), CLAUDE_PLUGIN_DATA: path.join(dir, "data") };
  const root = resolveSessionMarkersRoot(env), old = new Date(Date.now() - 31 * 86400000);
  for (const session of ["stale", "fresh", "mixed"]) {
    const directory = path.join(root, session); fs.mkdirSync(directory, { recursive: true });
    const file = path.join(directory, "job.json"); fs.writeFileSync(file, "{}");
    if (session !== "fresh") fs.utimesSync(file, old, old);
    if (session === "mixed") fs.writeFileSync(path.join(directory, "newer.json"), "{}");
  }
  const withinRetention = path.join(root, "mixed", "eight-days.json");
  fs.writeFileSync(withinRetention, "{}");
  const eightDays = new Date(Date.now() - 8 * 86400000); fs.utimesSync(withinRetention, eightDays, eightDays);
  const staleTemporary = path.join(root, "mixed", ".job.old.tmp"), freshTemporary = path.join(root, "mixed", ".job.new.tmp");
  fs.writeFileSync(staleTemporary, "partial"); fs.utimesSync(staleTemporary, old, old); fs.writeFileSync(freshTemporary, "partial");
  const unrelated = path.join(root, "mixed", "keep.txt"); fs.writeFileSync(unrelated, "keep"); fs.utimesSync(unrelated, old, old);
  const outside = path.join(dir, "outside-markers"); fs.mkdirSync(outside); fs.writeFileSync(path.join(outside, "old.json"), "{}");
  fs.symlinkSync(outside, path.join(root, "linked-session"));

  pruneSessionMarkers(30 * 86400000, { env });
  assert.equal(fs.existsSync(path.join(root, "stale")), false);
  for (const session of ["fresh", "mixed", "linked-session"]) assert.equal(fs.existsSync(path.join(root, session)), true);
  assert.equal(fs.existsSync(path.join(root, "mixed", "job.json")), false);
  assert.equal(fs.readFileSync(path.join(root, "mixed", "newer.json"), "utf8"), "{}");
  assert.equal(fs.existsSync(withinRetention), true, "the former 7-day cutoff no longer applies");
  assert.equal(fs.existsSync(staleTemporary), false); assert.equal(fs.readFileSync(freshTemporary, "utf8"), "partial");
  assert.equal(fs.readFileSync(unrelated, "utf8"), "keep");
  assert.equal(fs.existsSync(path.join(outside, "old.json")), true);

  const racingDirectory = path.join(root, "racing"), stale = path.join(racingDirectory, "old.json"), fresh = path.join(racingDirectory, "new.json");
  fs.mkdirSync(racingDirectory); fs.writeFileSync(stale, "{}"); fs.utimesSync(stale, old, old);
  const lstat = fs.lstatSync;
  const mockLstat = t.mock.method(fs, "lstatSync", function(file, ...args) {
    const result = lstat.call(this, file, ...args);
    if (file === stale) fs.writeFileSync(fresh, "fresh during prune");
    return result;
  });
  pruneSessionMarkers(30 * 86400000, { env });
  mockLstat.mock.restore();
  assert.equal(fs.existsSync(stale), false);
  assert.equal(fs.readFileSync(fresh, "utf8"), "fresh during prune", "a marker created after the age snapshot survives");

  fs.rmSync(root, { recursive: true }); fs.writeFileSync(root, "unavailable");
  assert.ok(pruneSessionMarkers(30 * 86400000, { env }).errors.length > 0);

  const linkedHome = path.join(dir, "linked-home"), linkedOutside = path.join(dir, "linked-outside");
  const externalRoot = path.join(linkedOutside, "sessions"), externalSession = path.join(externalRoot, "stale");
  fs.mkdirSync(linkedHome); fs.mkdirSync(externalSession, { recursive: true });
  const externalMarker = path.join(externalSession, "old.json"); fs.writeFileSync(externalMarker, "untouched"); fs.utimesSync(externalMarker, old, old);
  fs.symlinkSync(linkedOutside, path.join(linkedHome, "duet"));
  const linkedEnv = { ...env, CODEX_COMPANION_HOME: linkedHome };
  const warnings = [];
  const mockStderr = t.mock.method(process.stderr, "write", chunk => { warnings.push(String(chunk)); return true; });
  pruneSessionMarkers(30 * 86400000, { env: linkedEnv });
  withEnv(linkedEnv, () => writeSessionMarker({ sessionId: "new-session", id: "new-job", workspaceRoot: repo }));
  mockStderr.mock.restore();
  assert.equal(warnings.length, 1);
  assert.equal(fs.readFileSync(externalMarker, "utf8"), "untouched");
  assert.deepEqual(fs.readdirSync(externalRoot), ["stale"], "no marker directory is written outside the isolated home");
});

test("SessionEnd refreshes late publications and adoptions, even with a busy lock or empty first scan", () => {
  for (const empty of [false, true]) {
    const f = fixture(), chair = path.join(f.dir, "chair"), other = path.join(f.dir, "other");
    fs.mkdirSync(chair); fs.mkdirSync(other);
    const state = resolveStateDir(f.repo, f.env), index = path.join(state, "state.json");
    const job = (id, sessionId, workspaceRoot = f.repo) => ({ id, jobClass: "task", status: "running", sessionId, workspaceRoot });
    const before = [job("in", "elsewhere"), ...(empty ? [] : [job("old", "ending"), job("out", "ending")])];
    const after = [job("in", "ending"), job("late", "ending"), job("out", "elsewhere"),
      ...(empty ? [] : [job("old", "ending")])];
    const put = (dir, jobs) => {
      fs.mkdirSync(path.join(dir, "jobs"), { recursive: true });
      for (const record of jobs) fs.writeFileSync(path.join(dir, "jobs", record.id + ".json"), JSON.stringify(record));
      fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({ jobs }));
    };
    put(state, after);
    const second = resolveStateDir(other, f.env), duplicate = job("late", "ending", other);
    put(second, [duplicate]);
    const preload = path.join(f.dir, "publish.mjs"), trace = path.join(f.dir, "elapsed");
    fs.writeFileSync(preload, `
      import fs from "node:fs";
      import path from "node:path";
      const start = Date.now(), read = fs.readFileSync;
      let elapsed = 0, release;
      Date.now = () => start + elapsed;
      globalThis.setTimeout = (fn, ms) => { elapsed += ms; release?.(); queueMicrotask(fn); };
      Atomics.wait = (_, i, v, ms) => { elapsed += ms; };
      process.on("exit", () => fs.writeFileSync(${JSON.stringify(trace)}, String(elapsed)));
      const index = ${JSON.stringify(index)}, lock = ${JSON.stringify(path.join(state, ".state-lock"))};
      const owner = path.join(lock, "owner-" + process.pid + "-abc");
      // The first inventory sees the snapshot from immediately before publication.
      const initial = new Map([[index, ${JSON.stringify(before)}], [${JSON.stringify(path.join(second, "state.json"))}, []]]);
      fs.readFileSync = (file, ...args) => {
        if (!initial.has(file)) return read(file, ...args);
        const jobs = initial.get(file);
        initial.delete(file);
        if (file === index) {
          fs.mkdirSync(lock); fs.writeFileSync(owner, "");
          release = () => { fs.unlinkSync(owner); fs.rmdirSync(lock); release = null; };
        }
        return JSON.stringify({ jobs });
      };
    `);
    const result = run(process.execPath, ["--import", preload, hook, "SessionEnd"], { cwd: chair, env: f.env,
      input: JSON.stringify({ cwd: chair, session_id: "ending" }) });
    assert.equal(result.status, 0, result.stderr);
    assert.ok(Number(fs.readFileSync(trace, "utf8")) <= 4000);
    const reason = (dir, id) => readJobFile(path.join(dir, "jobs", id + ".json")).cancelRequested?.reason;
    assert.equal(reason(state, "out"), undefined);
    assert.equal(reason(state, "in"), "session_end");
    assert.equal(reason(state, "late"), "session_end");
    assert.equal(reason(second, "late"), "session_end");
    if (!empty) assert.equal(reason(state, "old"), "session_end");
  }
});

test("SessionEnd retries a busy workspace lock before its deadline", () => {
  const f = fixture(), dir = resolveStateDir(f.repo, f.env), id = "a", sessionCwd = path.join(f.dir, "chair");
  fs.mkdirSync(sessionCwd);
  const record = { id, status: "running", jobClass: "task", workspaceRoot: f.repo, sessionId: "owner", updatedAt: "2000-01-01T00:00:00.000Z" };
  const file = path.join(dir, "jobs", `${id}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(record));
  fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({ jobs: [record] }));
  const hookUrl = new URL("../plugins/codex/scripts/session-lifecycle-hook.mjs", import.meta.url).href;
  const code = `import fs from "node:fs";
    const lock = ${JSON.stringify(path.join(dir, ".state-lock"))}, rename = fs.renameSync;
    fs.mkdirSync(lock); const owner = lock + "/owner-" + process.pid + "-abc"; fs.writeFileSync(owner, "");
    fs.renameSync = function(src, dst) {
      try { return rename(src, dst); }
      catch (error) {
        if (dst === lock) {
          fs.renameSync = rename;
          setImmediate(() => { fs.unlinkSync(owner); fs.rmdirSync(lock); });
        }
        throw error;
      }
    };
    process.argv[2] = "SessionEnd"; await import(${JSON.stringify(hookUrl)});`;
  const result = run(process.execPath, ["--input-type=module", "-e", code], {
    cwd: sessionCwd, env: f.env, input: JSON.stringify({ cwd: sessionCwd, session_id: "owner" })
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).cancelRequested?.reason, "session_end");
});
}
