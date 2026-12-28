import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { initGitRepo, makeTempDir, run, waitForCondition } from "./helpers.mjs";
import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import {
  backfillCrewSession, listJobs, listSessionJobs, loadState, resolveJobFile, resolveStateDir, saveState,
  updateJob, updateState, upsertJob, writeJobFile
} from "../plugins/codex/scripts/lib/state.mjs";
import { adoptJob, answerQuestion } from "../plugins/codex/scripts/lib/job-runtime.mjs";
import { crewSessionWorkspaces, startCrewSession } from "../plugins/codex/scripts/lib/crew-index.mjs";
import { writeSessionMarker } from "../plugins/codex/scripts/lib/session-markers.mjs";
import { spawnOwned } from "../plugins/codex/scripts/lib/process.mjs";
import { runTrackedJob } from "../plugins/codex/scripts/lib/tracked-jobs.mjs";
import { claimUnreported, confirmNoticed, releaseNoticed } from "../plugins/codex/scripts/lib/report-delivery.mjs";
import { applyRetention, planRetention, runAutomaticRetention } from "../plugins/codex/scripts/lib/retention.mjs";
import { startRun } from "../plugins/codex/scripts/lib/run-journal.mjs";

const cli = fileURLToPath(new URL("../plugins/codex/scripts/codex-companion.mjs", import.meta.url));
const hook = fileURLToPath(new URL("../plugins/codex/scripts/session-lifecycle-hook.mjs", import.meta.url));
const stateModule = new URL("../plugins/codex/scripts/lib/state.mjs", import.meta.url).href;
const json = file => JSON.parse(fs.readFileSync(file, "utf8"));
const session = "crew-session", id = "task-fixture", DAY = 86400000;

function fixture(t) {
  const root = makeTempDir("crew-"), cwd = path.join(root, "repo"), home = path.join(root, "isolated");
  fs.mkdirSync(cwd);
  const original = process.env.CODEX_COMPANION_HOME;
  process.env.CODEX_COMPANION_HOME = home;
  t.after(() => { process.env.CODEX_COMPANION_HOME = original; });
  const env = { ...buildEnv(root), CODEX_COMPANION_SESSION_ID: session };
  const crew = path.join(home, "duet", "crew"), state = resolveStateDir(cwd);
  const meta = (owner = session) => path.join(crew, owner, "session.json");
  const file = (key = id, owner = session) => path.join(crew, owner, "jobs", key + ".json");
  const job = { id, sessionId: session, workspaceRoot: cwd, status: "queued", jobClass: "task",
    createdAt: new Date().toISOString(), leaseSec: 120, leaseExpiresAt: Date.now() + 120000 };
  const launch = (args, extra = {}) => run(process.execPath, [cli, "task", "--json", "--sandbox", "read-only", ...args], {
    cwd, env: { ...env, ...extra }, input: "PRIVATE-fixture-prompt"
  });
  const start = (source, session_id = session) => {
    const result = run(process.execPath, [hook, "SessionStart"], { cwd, env, input: JSON.stringify({ cwd, source, session_id }) });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).hookSpecificOutput.hookEventName, "SessionStart");
    return result;
  };
  return { root, cwd, home, env, state, crew, file, meta, job, launch, start };
}

async function legacyWriter(t, root) {
  const revision = "a6ac07a51f3bda3e0e98169b5ab9aab477eedae8";
  const repo = fileURLToPath(new URL("../", import.meta.url));
  if (run("git", ["cat-file", "-e", revision], { cwd: repo }).status !== 0) {
    // CI checks out a single commit. Still exercise the same on-disk layout.
    t.diagnostic("1.12.1 unavailable in this checkout, using its job and marker layout");
    return (job, marker = true) => {
      const dir = resolveStateDir(job.workspaceRoot);
      writeJobFile(job.workspaceRoot, job.id, job);
      fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({ version: 1, config: {}, jobs: [job] }));
      if (marker) writeSessionMarker(job);
    };
  }
  const lib = path.join(root, "1.12.1");
  fs.mkdirSync(lib);
  for (const name of ["state", "session-markers", "acp-process", "codex-home", "fs", "workspace", "process", "git"]) {
    const source = run("git", ["show", revision + ":plugins/codex/scripts/lib/" + name + ".mjs"], { cwd: repo });
    assert.equal(source.status, 0, source.stderr);
    fs.writeFileSync(path.join(lib, name + ".mjs"), source.stdout);
  }
  const old = await import(pathToFileURL(path.join(lib, "state.mjs")));
  const markers = await import(pathToFileURL(path.join(lib, "session-markers.mjs")));
  return (job, marker = true) => {
    old.writeJobFile(job.workspaceRoot, job.id, job);
    old.upsertJob(job.workspaceRoot, job);
    if (marker) markers.writeSessionMarker(job);
  };
}

test("1.12.1 jobs invalidate complete coverage for SessionEnd, notices, resume and compact", async t => {
  const { root, cwd, job, file, meta, home, start } = fixture(t);
  installFakeCodex(root);
  const writeOld = await legacyWriter(t, root);
  startCrewSession(session);
  upsertJob(cwd, { ...job, status: "completed" });
  const other = path.join(root, "other");
  fs.mkdirSync(other);
  const legacy = { ...job, workspaceRoot: other, id: "task-legacy", status: "running", reportTracking: 1 };
  writeOld(legacy);
  assert.ok(fs.existsSync(path.join(home, "duet", "sessions", session, legacy.id + ".json")));
  assert.equal(fs.existsSync(file(legacy.id)), false);
  assert.equal(json(meta()).complete, true);
  assert.deepEqual(listSessionJobs(cwd, session, { useCrew: true }).map(row => row.id).sort(), [id, legacy.id]);
  start("resume");
  await waitForCondition(() => fs.existsSync(file(legacy.id)) && !json(meta()).complete, "inventory of active legacy task");
  const ended = { ...legacy, status: "failed", completedAt: new Date(Date.now() - 20000).toISOString() };
  writeOld(ended);
  start("compact");
  await waitForCondition(() => json(meta()).complete && json(file(legacy.id)).state === "failed", "legacy ending backfilled");
  assert.equal(crewSessionWorkspaces(session).length, 2);
  // Same marker and job ID, changed private record. Force a distinct file
  // clock even on filesystems with a coarse timestamp resolution.
  writeOld({ ...ended, status: "completed" });
  const old = new Date(Date.now() - DAY);
  fs.utimesSync(file(legacy.id), old, old);
  assert.equal(crewSessionWorkspaces(session), null);
  start("compact");
  await waitForCondition(() => json(meta()).complete && json(file(legacy.id)).state === "done", "refresh stale entry");
  fs.unlinkSync(file(legacy.id));
  assert.deepEqual(claimUnreported({ sessionId: session })?.map(row => row.jobId), [legacy.id]);
});

test("SessionEnd and resume also find a 1.12.1 foreground review launched without a task marker", async t => {
  const { root, cwd, job, file, env, start } = fixture(t);
  installFakeCodex(root);
  const writeOld = await legacyWriter(t, root);
  startCrewSession(session);
  upsertJob(cwd, { ...job, status: "completed" });
  const other = path.join(root, "review-repo");
  fs.mkdirSync(other);
  const review = { workspaceRoot: other, id: "review-old", jobClass: "review", sessionId: session, status: "running", pid: process.pid };
  writeOld(review, false);
  const end = spawnOwned(process.execPath, [hook, "SessionEnd"], { cwd, env, stdio: ["pipe", "ignore", "inherit"] });
  const closed = new Promise(resolve => end.once("close", resolve));
  end.stdin.end(JSON.stringify({ cwd, session_id: session }));
  const record = resolveJobFile(other, review.id);
  await waitForCondition(() => json(record).cancelRequested || end.exitCode !== null, "SessionEnd stop");
  assert.equal(json(resolveJobFile(other, review.id)).cancelRequested?.reason, "session_end");
  updateJob(other, review.id, () => ({ status: "interrupted", pid: null }));
  assert.equal(await closed, 0);
  // The cancel above publishes a new entry. A second old review tests
  // detached resume while all known hints remain current.
  writeOld({ ...review, id: "review-second" }, false);
  start("resume");
  await waitForCondition(() => fs.existsSync(file("review-second")), "inventory of unmarked legacy review");
});

test("a queued foreground review keeps its wrapper PID while a task hides the provisional child", async t => {
  const { cwd, job, file, root } = fixture(t);
  upsertJob(cwd, { ...job, pid: process.pid, launcherPid: process.pid });
  assert.equal(json(file()).pid, null);
  const review = { workspaceRoot: cwd, id: "review-queued", jobClass: "review", sessionId: session, turnSubmission: null,
    rawOutputFile: path.join(root, "review.output.txt"), resultFile: path.join(root, "review.result.json") };
  await runTrackedJob(review, async () => {
    const queued = updateJob(cwd, review.id, () => ({ status: "queued", phase: "queued (concurrency limit)" }));
    assert.equal(queued.pid, process.pid);
    assert.equal(json(file(review.id)).pid, process.pid);
    return { exitStatus: 0, payload: { status: 0, turnEnded: true } };
  });
  assert.equal(json(file(review.id)).pid, null);
});

test("ending notices and SessionEnd find verified jobs among 1,000 workspaces", t => {
  const { cwd, job, state, file, meta } = fixture(t);
  const ended = { ...job, reportTracking: 1, status: "completed", completedAt: new Date(Date.now() - 20000).toISOString() };
  writeJobFile(cwd, id, ended);
  upsertJob(cwd, ended);
  const root = path.dirname(state), dirs = [];
  for (let i = 1; i < 1000; i++) {
    const dir = path.join(root, "empty-" + String(i).padStart(16, "0"));
    dirs.push(dir);
    fs.mkdirSync(dir);
    if (i % 2) fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({ version: 1, jobs: [] }));
  }
  const request = { sessionId: session };
  startCrewSession(session, () => false);
  const claims = claimUnreported(request);
  assert.deepEqual(claims?.map(item => item.jobId), [id], "empty folders do not count against the fallback limit");
  assert.deepEqual(releaseNoticed({ ...request, claims }), { ok: true });
  for (const dir of dirs.slice(0, 256)) fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({ jobs: [{ id: "another", sessionId: "foreign" }] }));
  assert.equal(claimUnreported(request), null, "the fallback still caps job-bearing indexes");
  startCrewSession(session, () => true);
  // The real status and owner prevail over stale session metadata.
  const staleHint = JSON.stringify({ ...json(file()), status: "running", state: "running" });
  fs.writeFileSync(file(), staleHint);
  const readdir = fs.readdirSync;
  let scans = 0;
  t.mock.method(fs, "readdirSync", (dir, ...args) => {
    if (dir === root) scans++;
    return readdir(dir, ...args);
  });
  const inventory = () => listSessionJobs(cwd, session, { useCrew: true });
  assert.deepEqual(inventory().map(item => item.status), ["completed"]);
  assert.equal(scans, 0, "a complete inventory avoids a second full state scan");
  const privateFile = resolveJobFile(cwd, id);
  fs.writeFileSync(privateFile, JSON.stringify({ ...ended, sessionId: "adopted" }));
  // A newer private file must fall back to the capped scan. Republish the
  // deliberately wrong hint to exercise owner checks with current coverage.
  const old = new Date(Date.now() - DAY);
  fs.utimesSync(file(), old, old);
  assert.equal(claimUnreported(request), null);
  fs.writeFileSync(file(), staleHint);
  assert.deepEqual(claimUnreported(request), []);
  fs.writeFileSync(privateFile, JSON.stringify(ended));
  fs.writeFileSync(file(), staleHint);
  const notices = claimUnreported(request);
  assert.deepEqual(notices?.map(item => item.jobId), [id]);
  assert.deepEqual(confirmNoticed({ ...request, claims: notices }), { ok: true });
  assert.ok(json(privateFile).endingNoticedAt);
  fs.writeFileSync(file(), JSON.stringify({ ...json(file()), jobFile: path.join(root, "..", "foreign") }));
  assert.equal(claimUnreported(request), null, "an unsafe crew hint falls back to the capped scan");
  assert.equal(inventory().length, 1);
  assert.equal(scans, 1);
  fs.writeFileSync(meta(), JSON.stringify({ ...json(meta()), complete: false }));
  assert.equal(inventory().length, 1);
  assert.equal(scans, 2);
});

test("v1 entries follow the whole turn and contain only reader fields", t => {
  const { job, cwd, state, crew, file, meta } = fixture(t);
  const created = Date.now(), started = created + 1, ended = created + 2, deadline = created + 60000;
  const request = { model: "model-a", effort: "high", serviceTier: "priority", prompt: "PRIVATE-prompt",
    roundtable: { persona: "PRIVATE-persona" }, env: { TOKEN: "PRIVATE-env" } };
  const base = { ...job, createdAt: new Date(created).toISOString(), request, dispatchNonce: "PRIVATE-dispatch",
    dispatchToolUseId: "toolu-123", dispatchSessionId: "original", ownerId: "PRIVATE-owner", launcherPid: process.pid,
    ownerToken: "PRIVATE-token", summary: "PRIVATE-summary", agentName: "Frege", role: "reviewer", kind: "task",
    title: "  Check\r\n  " + "x".repeat(130), threadId: "thread-1", followUpOf: "task-parent", round: 2,
    runId: "run-test", runStateDir: path.join(path.dirname(state), "another-workspace") };
  const expected = {
    v: 1, jobId: id, sessionId: session, name: "Frege", title: "Check " + "x".repeat(114),
    kind: "task", purpose: "roundtable", backend: "codex", role: "reviewer", model: "model-a", effort: "high", speed: "fast",
    dispatch: { sessionId: "original", toolUseId: "toolu-123", native: true },
    threadId: "thread-1", followUpOf: "task-parent", round: 2, run: { id: "run-test", dir: path.join(base.runStateDir, "runs", "run-test") },
    workspaceRoot: cwd, jobFile: path.join(state, "jobs", id + ".json"), state: "running", status: "queued",
    pid: null, expiresAt: job.leaseExpiresAt + 40000, question: null, createdAt: created, startedAt: null, endedAt: null
  };
  function check(record, changes = {}) {
    const bytes = fs.readFileSync(file(), "utf8");
    assert.doesNotMatch(bytes, /PRIVATE-/);
    assert.deepEqual(JSON.parse(bytes), { ...expected, updatedAt: Date.parse(record.updatedAt), ...changes });
  }
  check(upsertJob(cwd, base).jobs[0]);
  assert.equal(fs.existsSync(meta()), false);
  if (process.platform !== "win32") {
    for (const dir of [crew, path.dirname(meta()), path.dirname(file())]) assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
    assert.equal(fs.statSync(file()).mode & 0o777, 0o600);
  }
  const patch = changes => updateJob(cwd, id, () => changes);
  const queued = patch({ pid: process.pid });
  assert.equal(json(file()).pid, null);
  check(patch({ executionClaim: { pid: queued.pid } }), { pid: process.pid });
  Object.assign(expected, { status: "running", pid: process.pid, startedAt: started });
  check(patch({ status: "running", startedAt: new Date(started).toISOString(), pid: process.pid }));
  for (const kind of ["question", "approval", "action-approval"]) {
    const pendingQuestion = { id: "q-1", kind, text: "PRIVATE-question", options: ["PRIVATE-option"], caller: { nonce: "PRIVATE-caller" },
      askedAt: new Date(started).toISOString(), expiresAt: deadline, binding: { command: "PRIVATE-command" } };
    check(patch({ pendingQuestion }), { state: "waiting", question: { id: "q-1", kind, askedAt: started, expiresAt: deadline } });
    check(answerQuestion(cwd, id, "q-1", "PRIVATE-answer", base.ownerId));
    check(patch({ pendingQuestion }), { state: "waiting", question: { id: "q-1", kind, askedAt: started, expiresAt: deadline } });
    check(patch({ pendingQuestion: { ...pendingQuestion, expiresAt: created - 1 } }));
  }
  for (const [status, state] of Object.entries({ needs_input: "waiting", completed: "done", failed: "failed", blocked: "failed",
    error: "failed", interrupted: "stopped", cancelled: "stopped" })) {
    check(patch({ status, result: { output: "PRIVATE-output" }, report: { summary: "PRIVATE-report" },
      completedAt: new Date(ended).toISOString(), pendingQuestion: { id: "q-2", text: "PRIVATE-unanswered", expiresAt: deadline } }),
    { state, status, endedAt: ended, pid: null, expiresAt: null });
  }
  assert.deepEqual(fs.readdirSync(path.dirname(file())), [id + ".json"]);
});

test("Antigravity, ultrafast, session reviews and sessionless jobs use only recorded metadata", t => {
  const { cwd, job, file, crew } = fixture(t);
  upsertJob(cwd, { ...job, sessionId: undefined, ownerId: "PRIVATE-owner" });
  assert.equal(fs.existsSync(crew), false);
  upsertJob(cwd, { ...job, request: { backend: "antigravity", model: "gemini", effort: "medium", role: "investigator" } });
  const google = json(file());
  assert.equal(google.backend, "antigravity");
  assert.equal(google.speed, "normal");
  assert.equal(google.model, "gemini");
  assert.equal(google.effort, "medium");
  assert.equal(google.role, "investigator");
  assert.equal(google.title, null);
  updateJob(cwd, id, () => ({ request: { serviceTier: "ultrafast" } }));
  assert.equal(json(file()).speed, "ultrafast");
  const review = { id: "review-x", workspaceRoot: cwd, sessionId: session, jobClass: "review", kind: "adversarial-review",
    status: "running", title: "Codex Adversarial Review", pid: process.pid, summary: "PRIVATE-review" };
  writeJobFile(cwd, review.id, review);
  const saved = upsertJob(cwd, review).jobs[0];
  assert.deepEqual(json(file(review.id)), {
    v: 1, jobId: review.id, sessionId: session, name: null, title: review.title, kind: review.kind, purpose: null, backend: "codex",
    role: null, model: null, effort: null, speed: "normal", dispatch: { sessionId: null, toolUseId: null, native: false },
    threadId: null, followUpOf: null, round: 1, run: null, workspaceRoot: cwd, jobFile: resolveJobFile(cwd, review.id),
    state: "running", status: "running", pid: process.pid, expiresAt: null, question: null, createdAt: Date.parse(saved.createdAt),
    startedAt: null, endedAt: null, updatedAt: Date.parse(saved.updatedAt)
  });
});

test("renewals use the file's lease bound and observe transitions published by another process", t => {
  const { job, cwd, file, env } = fixture(t);
  let writes = 0;
  const rename = fs.renameSync;
  t.mock.method(fs, "renameSync", (from, to) => {
    if (to === file()) writes++;
    return rename(from, to);
  });
  const expires = job.leaseExpiresAt;
  upsertJob(cwd, { ...job, status: "running" });
  for (let i = 1; i <= 40; i++) {
    const next = updateJob(cwd, id, () => ({ leaseExpiresAt: expires + 750 * i }));
    assert.ok(json(file()).expiresAt >= next.leaseExpiresAt);
    assert.ok(json(file()).expiresAt <= next.leaseExpiresAt + 40000);
  }
  assert.equal(writes, 1);
  updateJob(cwd, id, () => ({ leaseExpiresAt: expires + 40001 }));
  assert.equal(json(file()).expiresAt, expires + 80001);
  assert.equal(writes, 2);
  const other = patch => {
    const result = run(process.execPath, ["--input-type=module", "-e", `
      import { updateJob } from ${JSON.stringify(stateModule)};
      updateJob(process.cwd(), "${id}", () => (${JSON.stringify(patch)}));
    `], { cwd, env });
    assert.equal(result.status, 0, result.stderr);
  };
  const question = { id: "q", expiresAt: expires };
  other({ pendingQuestion: question });
  assert.equal(json(file()).state, "waiting");
  updateJob(cwd, id, () => ({ pendingQuestion: null }));
  assert.equal(json(file()).state, "running");
  updateJob(cwd, id, () => ({ pendingQuestion: question }));
  other({ pendingQuestion: { ...question, answer: "PRIVATE-other" } });
  assert.equal(json(file()).state, "running");
  updateJob(cwd, id, () => ({ pendingQuestion: question }));
  assert.equal(json(file()).state, "waiting");
  other({ status: "completed" });
  updateJob(cwd, id, () => ({ cursor: 7 }));
  assert.equal(json(file()).state, "done");
  assert.equal(json(file()).expiresAt, null);
});

test("adoption publishes before unlinking, bulk commits touch only changes, pruning removes entries", t => {
  const { job, cwd, file } = fixture(t);
  upsertJob(cwd, { ...job, ownerId: "PRIVATE-original", dispatchSessionId: session });
  const moved = file(id, "new-session"), unlink = fs.unlinkSync;
  let observed = false;
  t.mock.method(fs, "unlinkSync", target => {
    if (target === file()) observed = fs.existsSync(moved);
    return unlink(target);
  });
  assert.equal(adoptJob(cwd, id, "new-session").adopted, true);
  assert.equal(observed, true);
  assert.equal(fs.existsSync(file()), false);
  assert.equal(json(moved).sessionId, "new-session");
  assert.equal(json(moved).dispatch.sessionId, session);
  updateJob(cwd, id, () => ({ status: "cancelled", completedAt: new Date().toISOString() }));
  assert.equal(json(moved).state, "stopped");
  const open = fs.openSync;
  let reads = 0;
  t.mock.method(fs, "openSync", (target, ...args) => {
    if (target === moved) reads++;
    return open(target, ...args);
  });
  updateState(cwd, state => {
    state.jobs.push({ ...job, id: "old", jobClass: "review", status: "completed", updatedAt: "2000-01-01T00:00:00Z" });
    state.jobs[0].summary = "PRIVATE-no-change";
  });
  assert.equal(reads, 0, "bulk changes must not read an untouched crew entry");
  assert.equal(json(file("old")).state, "done");
  const snapshot = loadState(cwd);
  snapshot.jobs.push(...Array.from({ length: 51 }, (_, i) => ({ ...job, id: "new-" + i,
    status: "completed", jobClass: "review", updatedAt: new Date().toISOString() })));
  saveState(cwd, snapshot);
  assert.equal(fs.existsSync(file("old")), false);
  updateState(cwd, state => { state.jobs = []; });
  assert.equal(fs.existsSync(moved), false);
  assert.deepEqual(fs.readdirSync(path.dirname(file())), []);
});

test("a legacy merge publishes the canonical job and a later recovery replaces its ending", t => {
  const { cwd, job, file, state } = fixture(t);
  const migrated = { ...job, id: "task-old-1", status: "interrupted", threadId: "old-thread",
    completedAt: new Date().toISOString(), summary: "PRIVATE-legacy" };
  const legacy = path.join(process.env.CLAUDE_PLUGIN_DATA, "state", path.basename(state));
  fs.mkdirSync(path.join(legacy, "jobs"), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(legacy, "state.json"), JSON.stringify({ jobs: [migrated] }), { mode: 0o600 });
  fs.writeFileSync(path.join(legacy, "jobs", migrated.id + ".json"), JSON.stringify(migrated), { mode: 0o600 });
  assert.equal(listJobs(cwd)[0].id, migrated.id);
  const entry = json(file(migrated.id));
  assert.equal(entry.jobFile, path.join(state, "jobs", migrated.id + ".json"));
  assert.equal(entry.state, "stopped");
  assert.doesNotMatch(JSON.stringify(entry), /PRIVATE-/);
  updateJob(cwd, migrated.id, () => ({ status: "completed", recovered: true }));
  assert.equal(json(file(migrated.id)).state, "done");
});

test("dispatch persists rounds across legacy chains and rolls a rejected journal reservation back", t => {
  const { root, cwd, file, meta, launch, state, env } = fixture(t);
  initGitRepo(cwd);
  installFakeCodex(root);
  const runId = startRun(cwd, session, { goal: "crew test", criteria: [] }, env).runId;
  const dispatch = (args, round, parent) => {
    const result = launch(args);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    const { jobId } = JSON.parse(result.stdout), record = json(resolveJobFile(cwd, jobId));
    assert.equal(record.round, round);
    assert.equal(record.followUpOf, parent?.id);
    const entry = json(file(jobId));
    assert.equal(entry.round, round);
    assert.equal(entry.followUpOf, parent?.id ?? null);
    assert.equal(entry.state, "done");
    assert.deepEqual(entry.run, { id: runId, dir: path.join(state, "runs", runId) });
    assert.doesNotMatch(JSON.stringify(entry), /PRIVATE-|dispatchNonce|ownerId|summary/);
    return record;
  };
  const first = dispatch(["--fresh"], 1);
  const second = dispatch(["--thread", first.threadId], 2, first);
  for (const record of [first, second]) updateJob(cwd, record.id, () => ({ round: undefined }));
  const third = dispatch(["--thread", second.threadId], 3, second);
  updateState(cwd, state => { state.jobs = state.jobs.filter(job => job.id === third.id); });
  dispatch(["--thread", third.threadId], 4, third);
  assert.equal(fs.existsSync(meta()), false, "dispatch alone cannot certify session coverage");

  // The run is valid at admission. Fail the brief write after the queued
  // reservation and linked private record have been published.
  const directory = path.dirname(file()), before = fs.readdirSync(directory).sort();
  const fault = path.join(root, "reject-brief.cjs");
  fs.writeFileSync(fault, `
    const fs = require("node:fs"), rename = fs.renameSync;
    fs.renameSync = (src, dst) => {
      if (dst.endsWith(".brief.md")) throw new Error("fixture rejects journal brief");
      return rename(src, dst);
    };
  `);
  const rejected = launch(["--fresh", "--run", runId], { NODE_OPTIONS: "--require=" + fault });
  assert.equal(rejected.status, 1, rejected.stdout);
  assert.match(rejected.stderr + rejected.stdout, /fixture rejects journal brief/);
  assert.deepEqual(fs.readdirSync(directory).sort(), before);
  assert.deepEqual(listJobs(cwd).map(job => job.id + ".json").sort(), before);
});

test("startup and clear certify only new sessions, resume and compact retry active older jobs across workspaces", async t => {
  const { cwd, root, start, job, file, meta } = fixture(t);
  start("startup", "fresh");
  const fresh = json(meta("fresh"));
  assert.deepEqual(fresh, { v: 1, sessionId: "fresh", complete: true, updatedAt: fresh.updatedAt });
  assert.ok(Number.isSafeInteger(fresh.updatedAt));
  if (process.platform !== "win32") assert.equal(fs.statSync(meta("fresh")).mode & 0o777, 0o600);
  start("clear", "clear");
  assert.equal(json(meta("clear")).complete, true);
  const other = path.join(root, "second");
  fs.mkdirSync(other);
  upsertJob(cwd, { ...job, status: "running" });
  upsertJob(other, { ...job, workspaceRoot: other, id: "other", status: "completed" });
  fs.unlinkSync(file()); fs.unlinkSync(file("other"));
  assert.equal(fs.existsSync(meta()), false);
  start("resume");
  await waitForCondition(() => fs.existsSync(meta()), "detached backfill");
  assert.equal(json(meta()).complete, false);
  assert.equal(json(file()).state, "running");
  assert.equal(json(file("other")).state, "done");
  start("startup");
  assert.equal(json(meta()).complete, false, "do not replace existing coverage on startup");
  const index = path.join(resolveStateDir(cwd), "state.json"), state = json(index);
  // Simulate completion by a writer predating the crew index.
  state.jobs[0].status = "interrupted";
  state.jobs[0].completedAt = new Date().toISOString();
  fs.writeFileSync(index, JSON.stringify(state));
  start("compact");
  await waitForCondition(() => json(meta()).complete, "retry after old worker stopped");
  assert.equal(json(file()).state, "stopped");
  let visits = 0;
  startCrewSession(session, () => { visits++; return false; });
  assert.equal(visits, 0, "a complete session should not run another inventory");
});

test("busy or damaged workspaces cannot claim a complete backfill", t => {
  const { cwd, job, state, file, meta } = fixture(t);
  upsertJob(cwd, { ...job, status: "completed" });
  fs.unlinkSync(file());
  updateState(cwd, () => startCrewSession(session, backfillCrewSession));
  assert.equal(json(meta()).complete, false);
  assert.equal(fs.existsSync(file()), false);
  const index = path.join(state, "state.json"), saved = fs.readFileSync(index);
  fs.writeFileSync(index, "{");
  startCrewSession(session, backfillCrewSession);
  assert.equal(json(meta()).complete, false);
  assert.equal(fs.readFileSync(index, "utf8"), "{");
  fs.writeFileSync(index, saved);
  startCrewSession(session, backfillCrewSession);
  assert.equal(json(meta()).complete, true);
  assert.equal(json(file()).state, "done");
});

test("a resume inventory leaves old empty workspace mtimes alone for maintenance", async t => {
  const { state, cwd } = fixture(t);
  const old = new Date(Date.now() - 2 * DAY);
  fs.mkdirSync(path.join(state, "jobs"), { recursive: true });
  fs.writeFileSync(path.join(state, "state.json"), JSON.stringify({ version: 1, config: { stopReviewGate: false }, jobs: [] }));
  fs.writeFileSync(path.join(state, ".legacy-migration.json"), JSON.stringify({ version: 1, migratedAt: old.toISOString(), sources: {}, pending: [] }));
  for (const name of [...fs.readdirSync(state), ""]) fs.utimesSync(path.join(state, name), old, old);
  const before = fs.statSync(state).mtimeMs;
  assert.ok(backfillCrewSession(session));
  assert.equal(fs.statSync(state).mtimeMs, before);
  assert.equal((await runAutomaticRetention({ cwd, broker: null })).workspacesDeleted, 1);
  assert.equal(fs.existsSync(state), false);
});

test("retention removes pruned jobs, pages past live entries and ages out empty sessions", async t => {
  const { cwd, job, state, file, meta } = fixture(t);
  const now = Date.now(), old = new Date(now - 40 * DAY);
  const ended = { ...job, status: "completed", jobClass: "review", leaseExpiresAt: null, createdAt: old.toISOString(),
    completedAt: old.toISOString(), updatedAt: old.toISOString() };
  writeJobFile(cwd, id, ended);
  upsertJob(cwd, ended);
  assert.equal(fs.existsSync(file()), true);
  const plan = planRetention({ now });
  assert.equal(fs.existsSync(file()), true);
  const report = await applyRetention(plan);
  assert.deepEqual(report.errors, []);
  assert.equal(report.jobsDeleted, 1);
  assert.equal(fs.existsSync(file()), false);

  // Keep 100 index-only reservations. The orphan follows them in cursor order.
  updateState(cwd, state => { state.jobs = Array.from({ length: 100 }, (_, i) => ({ ...job, id: "held-" + i })); });
  const stale = file("zz-gone");
  fs.writeFileSync(stale, JSON.stringify({ ...json(file("held-0")), jobId: "zz-gone", jobFile: path.join(state, "jobs", "zz-gone.json") }));
  startCrewSession("old");
  startCrewSession("young");
  fs.utimesSync(meta("old"), old, old);
  fs.utimesSync(path.dirname(meta("old")), old, old);
  const runPass = () => runAutomaticRetention({ cwd, now, broker: null });
  assert.deepEqual((await runPass()).errors, []);
  assert.equal(fs.existsSync(stale), true);
  assert.equal((await runPass()).reason, "interval");
  assert.equal(fs.existsSync(stale), false);
  assert.equal(fs.existsSync(file("held-0")), true);
  assert.equal(fs.existsSync(path.dirname(meta("old"))), false);
  assert.equal(json(meta("young")).complete, true);
});

test("failed terminal replacement removes the stale entry and withdraws the coverage claim", t => {
  const { job, cwd, file, meta } = fixture(t);
  startCrewSession(session);
  upsertJob(cwd, job);
  assert.equal(json(file()).state, "running");
  const rename = fs.renameSync;
  t.mock.method(fs, "renameSync", (src, dst) => {
    if (dst === file()) throw new Error("PRIVATE-failure");
    return rename(src, dst);
  });
  assert.equal(updateJob(cwd, id, () => ({ status: "failed" })).status, "failed");
  assert.equal(fs.existsSync(file()), false);
  assert.equal(json(meta()).complete, false);
  assert.deepEqual(fs.readdirSync(path.dirname(file())), []);
  fs.renameSync.mock.restore();
  startCrewSession(session, backfillCrewSession);
  assert.equal(json(meta()).complete, true);
  assert.equal(json(file()).state, "failed");
});

for (const damage of ["unwritable", "file", "symlink"]) {
  test("crew root replaced by " + damage + " fixture leaves dispatch, hooks and cleanup intact", async t => {
    const { root, cwd, crew, job, launch, start } = fixture(t);
    initGitRepo(cwd);
    installFakeCodex(root);
    const outside = path.join(root, "outside");
    fs.mkdirSync(outside);
    fs.mkdirSync(path.dirname(crew), { recursive: true });
    if (damage === "file") fs.writeFileSync(crew, "untouched");
    if (damage === "symlink") fs.symlinkSync(outside, crew, "dir");
    if (damage === "unwritable") {
      fs.mkdirSync(crew, { mode: 0o500 });
      t.after(() => fs.chmodSync(crew, 0o700));
    }
    start("startup");
    const result = launch(["--fresh"]);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.equal((result.stderr.match(/Crew index unavailable/g) ?? []).length, 1);
    assert.equal(json(resolveJobFile(cwd, JSON.parse(result.stdout).jobId)).status, "completed");
    upsertJob(cwd, job);
    updateJob(cwd, id, () => ({ status: "running" }));
    assert.equal(updateJob(cwd, id, () => ({ status: "completed" })).status, "completed");
    assert.deepEqual((await runAutomaticRetention({ cwd, broker: null })).errors, []);
    assert.deepEqual(fs.readdirSync(outside), []);
    if (damage === "file") assert.equal(fs.readFileSync(crew, "utf8"), "untouched");
    if (damage === "unwritable") assert.deepEqual(fs.readdirSync(crew), []);
  });
}

test("nested symlinks and unsafe IDs never redirect a publication or cleanup", async t => {
  const { root, crew, cwd, job, file, meta } = fixture(t);
  const outside = path.join(root, "outside"), target = path.join(outside, "target");
  fs.mkdirSync(outside);
  fs.writeFileSync(target, "untouched");
  fs.mkdirSync(crew, { recursive: true });
  fs.symlinkSync(outside, path.join(crew, "linked"), "dir");
  fs.mkdirSync(path.dirname(meta()));
  fs.symlinkSync(outside, path.dirname(file()), "dir");
  fs.symlinkSync(target, meta());
  for (const owner of ["linked", session, "../outside", "..", "."]) {
    startCrewSession(owner, backfillCrewSession);
    upsertJob(cwd, { ...job, sessionId: owner });
  }
  fs.unlinkSync(path.dirname(file()));
  fs.mkdirSync(path.dirname(file()));
  fs.symlinkSync(target, file());
  updateJob(cwd, id, () => ({ sessionId: session, status: "completed" }));
  updateState(cwd, state => { state.jobs = []; });
  assert.deepEqual((await applyRetention(planRetention())).errors, []);
  assert.deepEqual(fs.readdirSync(outside), ["target"]);
  assert.equal(fs.readFileSync(target, "utf8"), "untouched");
});
