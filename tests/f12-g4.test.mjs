import "./test-environment.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { makeTempDir, run, initGitRepo } from "./helpers.mjs";
import { resolveStateDir, updateJob, updateState, writeJobFile, readJobFile, listJobs, resolveJobFile } from "../plugins/codex/scripts/lib/state.mjs";
import { planRetention, applyRetention, applyRetentionWithBroker, runAutomaticRetention } from "../plugins/codex/scripts/lib/retention.mjs";
import { CodexAppServerClient } from "../plugins/codex/scripts/lib/app-server.mjs";
import { inertIndexlessWorkspace } from "../plugins/codex/scripts/lib/indexless-state.mjs";
import { writeSessionMarker, resolveSessionMarkersRoot } from "../plugins/codex/scripts/lib/session-markers.mjs";
import { createRoom, setStatus } from "../plugins/codex/scripts/lib/forum.mjs";
import { resolveRoster } from "../plugins/codex/scripts/lib/roundtable-personas.mjs";
import { startRun, linkJournalJob, validateRun } from "../plugins/codex/scripts/lib/run-journal.mjs";
import { recordFinishedJob } from "../plugins/codex/scripts/lib/job-runtime.mjs";

const old = "2000-01-01T00:00:00.000Z";
const read = file => JSON.parse(fs.readFileSync(file, "utf8"));
function json(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
}
function fixture(t) {
  const root = makeTempDir("g4-"), cwd = path.join(root, "workspace"), home = path.join(root, "isolated");
  fs.mkdirSync(cwd);
  const saved = { CODEX_COMPANION_HOME: process.env.CODEX_COMPANION_HOME, CLAUDE_PLUGIN_DATA: process.env.CLAUDE_PLUGIN_DATA };
  Object.assign(process.env, { CODEX_COMPANION_HOME: home, CLAUDE_PLUGIN_DATA: path.join(root, "data") });
  t.after(() => { Object.assign(process.env, saved); fs.rmSync(root, { recursive: true, force: true }); });
  const dir = resolveStateDir(cwd);
  return { root, cwd, home, dir, legacy: path.join(process.env.CLAUDE_PLUGIN_DATA, "state", path.basename(dir)),
    file: id => path.join(dir, "jobs", id + ".json"), marker: path.join(dir, ".legacy-migration.json") };
}
const completed = (id, extra = {}) => ({ id, status: "completed", jobClass: "task", threadId: "shared", turnId: "turn",
  updatedAt: old, completedAt: old, result: { turnEnded: true }, ...extra });
function seed(dir, records) {
  for (const job of records) json(path.join(dir, "jobs", job.id + ".json"), job);
  json(path.join(dir, "state.json"), { jobs: records.map(({ result, ...entry }) => entry) });
}
function rollout(f) {
  const id = randomUUID(), file = path.join(f.home, "sessions", "2000", "01", "01", `rollout-old-${id}.jsonl`);
  json(file, { id }); fs.utimesSync(file, new Date(old), new Date(old));
  return id;
}
const plan = () => planRetention({ days: 1 });

test("STATE-1 unvisited legacy jobs protect their rollouts during planning and final RPC validation", async t => {
  const f = fixture(t), references = [rollout(f), rollout(f)], free = rollout(f);
  const before = plan();
  seed(f.legacy, [completed("task-old-a", { threadId: references[0], sourceThreadId: references[1] })]);
  assert.deepEqual(plan().threads.map(item => item.threadId), [free]);
  const deleted = [];
  const applied = await applyRetention(before, { deleteThread: async id => { deleted.push(id); } });
  assert.deepEqual(deleted, [free]); assert.equal(applied.threadsSkipped, 2);
  fs.writeFileSync(path.join(f.legacy, "state.json"), "{");
  assert.equal(plan().threads.length, 0);
});

test("STATE-1 a pending-only workspace protects threads even without private jobs or an index", async t => {
  const f = fixture(t);
  rollout(f);
  const before = plan();
  json(f.marker, { version: 1, sources: {}, pending: [{ id: "task-old-a", stateDir: f.legacy }] });
  assert.deepEqual(plan().threads, []);
  const calls = [];
  await applyRetention(before, { deleteThread: async id => { calls.push(id); } });
  assert.deepEqual(calls, []);
});

test("STATE-1 an unmerged source appearing after planning also protects the destination job", async t => {
  const f = fixture(t), job = completed("task-old-a", { threadId: rollout(f) });
  seed(f.dir, [job]);
  const before = plan(); assert.equal(before.jobs.length, 1);
  seed(f.legacy, [{ ...job, status: "running", pid: process.pid }]);
  assert.equal(plan().jobs.length, 0);
  const calls = [];
  const report = await applyRetention(before, { deleteThread: async id => { calls.push(id); } });
  assert.equal(report.jobsDeleted, 0); assert.deepEqual(calls, []);
  assert.deepEqual(read(f.file(job.id)), job);
});

test("STATE-1 a verified migration stops legacy copies from pinning an old rollout", async t => {
  const f = fixture(t), threadId = rollout(f), job = completed("task-old-a", { threadId });
  seed(f.legacy, [job]); listJobs(f.cwd);
  const preview = plan();
  assert.deepEqual(preview.threads.map(item => item.threadId), [threadId]);
  const deleted = [];
  const report = await applyRetention(preview, { deleteThread: async id => { deleted.push(id); } });
  assert.deepEqual(deleted, [threadId]); assert.equal(report.threadsDeleted, 1);

  // Pending live legacy work pins its thread until it ends and settles, then
  // settling refreshes the source fingerprint so the rollout becomes deletable.
  const g = fixture(t), pendingThread = rollout(g);
  const liveJob = completed("task-old-b", { threadId: pendingThread, status: "running", pid: process.pid });
  seed(g.legacy, [liveJob]); listJobs(g.cwd);
  assert.deepEqual(plan().threads, []);
  const settledJob = completed("task-old-b", { threadId: pendingThread, status: "completed", pid: null, updatedAt: old });
  seed(g.legacy, [settledJob]);
  const realNow = Date.now;
  const clock = t.mock.method(Date, "now", () => realNow() + 2000);
  try { listJobs(g.cwd); } finally { clock.mock.restore(); }
  assert.deepEqual(read(g.marker).pending, []);
  const settledPreview = plan();
  assert.deepEqual(settledPreview.errors, []);
  assert.deepEqual(settledPreview.threads.map(item => item.threadId), [pendingThread]);
  const settledDeleted = [];
  const settledReport = await applyRetention(settledPreview, { deleteThread: async id => { settledDeleted.push(id); } });
  assert.deepEqual(settledDeleted, [pendingThread]); assert.equal(settledReport.threadsDeleted, 1);
});

test("STATE-1 imported-zero markers revalidate source count, IDs and unreadable contents", async t => {
  const f = fixture(t), threadId = rollout(f), destination = completed("task-old-a", { threadId });
  seed(f.dir, [destination]); seed(f.legacy, []);
  json(f.marker, { version: 1, sources: { [f.legacy]: { imported: 0 } }, pending: [] });
  const activeLegacy = { ...completed("task-live", { threadId, status: "running", pid: process.pid }) };
  seed(f.legacy, [activeLegacy]);
  const changed = plan();
  assert.equal(changed.jobs.length, 0); assert.deepEqual(changed.threads, []);
  assert.ok(changed.errors.some(error => error.workspace === f.dir));
  fs.writeFileSync(path.join(f.legacy, "state.json"), "{");
  const unreadable = plan();
  assert.equal(unreadable.jobs.length, 0); assert.deepEqual(unreadable.threads, []); assert.ok(unreadable.errors.length);
  assert.ok(fs.existsSync(f.file(destination.id)));

  // Real fingerprinted imported:0 markers and same-mtime legacy edits also fail closed.
  const g = fixture(t), gThread = rollout(g), dest = completed("task-old-c", { threadId: gThread });
  seed(g.dir, [dest]); seed(g.legacy, []); listJobs(g.cwd);
  assert.equal(read(g.marker).sources[g.legacy].imported, 0);
  assert.equal(plan().jobs.length, 1);
  seed(g.legacy, [completed("task-late", { threadId: gThread })]);
  const diverged = plan();
  assert.equal(diverged.jobs.length, 0); assert.deepEqual(diverged.threads, []);
  assert.ok(diverged.errors.some(error => error.workspace === g.dir));

  const h = fixture(t), hThread = rollout(h), hJob = completed("task-old-d", { threadId: hThread });
  seed(h.legacy, [hJob]); listJobs(h.cwd);
  const legacyJobFile = path.join(h.legacy, "jobs", hJob.id + ".json");
  const stat = fs.statSync(legacyJobFile);
  json(legacyJobFile, { ...hJob, summary: "tampered-same-mtime" });
  fs.utimesSync(legacyJobFile, stat.atime, stat.mtime);
  const tampered = plan();
  assert.equal(tampered.jobs.length, 0); assert.deepEqual(tampered.threads, []);
  assert.ok(tampered.errors.some(error => error.workspace === h.dir));
});

test("STATE-2 inferred needs_input and blocked reports survive until an observed turn end", async t => {
  const f = fixture(t);
  const jobs = ["needs_input", "blocked"].flatMap(status => [false, true].map(turnEnded =>
    completed(status + "-" + turnEnded, { status, result: { inferredCompletion: true, turnEnded } })));
  jobs.push(completed("no-handle", { status: "blocked", turnId: null, result: { inferredCompletion: true, turnEnded: false } }));
  seed(f.dir, jobs);
  const report = await applyRetention(plan());
  assert.deepEqual(report.errors, []);
  assert.deepEqual(jobs.filter(job => fs.existsSync(f.file(job.id))).map(job => job.id), ["needs_input-false", "blocked-false", "no-handle"]);
});

test("STATE-4 age cleanup preserves an unrecorded journal finish until an idempotent retry", async t => {
  const f = fixture(t), session = "chair";
  const { runId } = startRun(f.cwd, session, { goal: "Keep evidence", criteria: [] });
  const job = completed("task-old-a", { workspaceRoot: f.cwd, sessionId: session, resultFile: f.file("task-old-a").replace(/\.json$/, ".result.json") });
  Object.assign(job, linkJournalJob(job, "Fixture brief"));
  assert.equal(job.runId, runId);
  seed(f.dir, [job]); json(job.resultFile, { summary: "Only result" });
  const rename = fs.renameSync;
  const failed = t.mock.method(fs, "renameSync", function(src, dst) {
    if (dst.includes(path.sep + "runs" + path.sep) && dst.endsWith(".report.json")) throw new Error("fixture journal unavailable");
    return rename(src, dst);
  });
  recordFinishedJob(job);
  failed.mock.restore();
  assert.ok(validateRun(f.cwd, session, runId).issues.some(issue => issue.kind === "unrecorded_finish"));
  assert.equal((await applyRetention(plan())).jobsDeleted, 0);
  assert.ok(fs.existsSync(job.resultFile));
  recordFinishedJob(job); recordFinishedJob(job);
  assert.equal(read(f.file(job.id)).journalFinishedStatus, "completed");
  const rows = fs.readFileSync(path.join(f.dir, "runs", runId, "journal.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
  assert.equal(rows.filter(row => row.type === "job_finished").length, 1);
});

test("STATE-4 count pruning preserves the last journal evidence and an attached terminal reader", t => {
  const f = fixture(t);
  const special = [completed("journal", { runId: "run-1" }), completed("attached", { ownerAttached: true })];
  const newer = Array.from({ length: 50 }, (_, i) => completed("new-" + i, { updatedAt: "2001-01-01" }));
  seed(f.dir, [...newer, ...special]);
  updateState(f.cwd, () => {});
  for (const job of special) assert.ok(fs.existsSync(f.file(job.id)));
  assert.equal(listJobs(f.cwd).length, 52);
});

test("STATE-5 migration publishes exactly the private records selected with their results", t => {
  const f = fixture(t), older = completed("task-old-a");
  seed(f.legacy, [...Array.from({ length: 50 }, (_, i) => completed("task-new-" + i, { updatedAt: "2001-01-01" })), older]);
  const ids = listJobs(f.cwd).map(job => job.id);
  assert.equal(ids.length, 50); assert.ok(!ids.includes(older.id));
  assert.deepEqual(fs.readdirSync(path.dirname(f.file(older.id))).sort(), ids.map(id => id + ".json").sort());
});

test("STATE-5 migration retries an interrupted index publication using the surviving private record", t => {
  const f = fixture(t), job = completed("task-old-a");
  seed(f.legacy, [job]);
  const rename = fs.renameSync;
  const fault = t.mock.method(fs, "renameSync", (src, dst) => {
    if (dst === path.join(f.dir, "state.json")) throw new Error("fixture index unavailable");
    return rename(src, dst);
  });
  assert.throws(() => listJobs(f.cwd), /fixture index unavailable/);
  fault.mock.restore();
  assert.ok(fs.existsSync(f.file(job.id)));
  assert.deepEqual(listJobs(f.cwd).map(row => row.id), [job.id]);
});

test("STATE-6 a thread-specific RPC rejection leaves other broker deletions available", async t => {
  const f = fixture(t), ids = [rollout(f), rollout(f), rollout(f)].sort(), calls = [];
  t.mock.method(CodexAppServerClient, "connect", async () => ({
    close: async () => {}, request: async (method, { threadId }) => {
      assert.equal(method, "thread/delete"); calls.push(threadId);
      if (threadId === ids[0]) throw Object.assign(new Error("thread not found"), { rpcCode: -32000 });
      return {};
    }
  }));
  const applied = await applyRetentionWithBroker(plan(), { broker: { endpoint: "fixture" } });
  assert.deepEqual(calls, ids); assert.equal(applied.threadsDeleted, 2);
  assert.deepEqual(applied.errors.map(error => error.threadId), [ids[0]]);
});

test("STATE-6 method-wide refusal skips subsequent RPCs and their inventory scans", async t => {
  const f = fixture(t), sessions = path.join(f.home, "sessions");
  for (let i = 0; i < 3; i++) rollout(f);
  const before = plan(), readdir = fs.readdirSync;
  let scans = 0, requests = 0;
  t.mock.method(fs, "readdirSync", (dir, ...args) => {
    if (dir === sessions) scans++;
    return readdir(dir, ...args);
  });
  t.mock.method(CodexAppServerClient, "connect", async () => ({
    close: async () => {}, request: async () => {
      requests++; throw Object.assign(new Error("method not found"), { rpcCode: -32601 });
    }
  }));
  const applied = await applyRetentionWithBroker(before, { broker: { endpoint: "fixture" } });
  assert.equal(applied.threadsSkipped, 3); assert.equal(requests, 1); assert.equal(scans, 1);
});

test("STATE-7 a mismatched private ID or mutation cannot republish a different job", t => {
  const f = fixture(t), a = completed("a"), b = completed("b");
  seed(f.dir, [a, b]); json(f.file("a"), b);
  const baseline = fs.readFileSync(path.join(f.dir, "state.json"), "utf8");
  assert.throws(() => updateJob(f.cwd, "a", () => ({ phase: "changed" })), /ID/);
  assert.equal(fs.readFileSync(path.join(f.dir, "state.json"), "utf8"), baseline);
  assert.deepEqual(read(f.file("a")), b);
  const { id, ...legacy } = a;
  json(f.file("a"), legacy);
  assert.equal(updateJob(f.cwd, "a", () => ({ phase: "updated" })).id, id);
  assert.throws(() => updateJob(f.cwd, "a", () => ({ id: "b" })), /ID/);
});

test("STATE-7 count pruning and publication reads protect mismatched private IDs", t => {
  const f = fixture(t), victim = completed("victim"), foreign = completed("foreign");
  const newer = Array.from({ length: 50 }, (_, i) => completed("new-" + i, { updatedAt: "2001-01-01" }));
  seed(f.dir, [...newer, victim, foreign]); json(f.file(victim.id), foreign);
  const victimLog = f.file(victim.id).replace(/\.json$/, ".log");
  fs.writeFileSync(victimLog, "keep log");
  assert.throws(() => readJobFile(f.file(victim.id)), /ID/);
  updateState(f.cwd, () => {});
  const state = read(path.join(f.dir, "state.json"));
  assert.ok(state.jobs.some(job => job.id === victim.id));
  assert.equal(new Set(state.jobs.map(job => job.id)).size, state.jobs.length);
  assert.deepEqual(read(f.file(victim.id)), foreign);
  // Explicit removal through commitState must also refuse to unlink a foreign private file.
  updateState(f.cwd, next => { next.jobs = next.jobs.filter(job => job.id !== victim.id); });
  assert.deepEqual(read(f.file(victim.id)), foreign);
  assert.ok(fs.existsSync(victimLog));
});

test("STATE-8 private publication rejects linked jobs and workspace directories", t => {
  const f = fixture(t), outside = path.join(f.root, "elsewhere");
  fs.mkdirSync(f.dir, { recursive: true }); fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(f.dir, "jobs"), "dir");
  assert.throws(() => writeJobFile(f.cwd, "a", { id: "a" }), /directory/i);
  assert.deepEqual(fs.readdirSync(outside), []);
  fs.unlinkSync(path.join(f.dir, "jobs")); fs.rmdirSync(f.dir); fs.symlinkSync(outside, f.dir, "dir");
  assert.throws(() => resolveJobFile(f.cwd, "a"), /directory/i);
  assert.deepEqual(fs.readdirSync(outside), []);
});

test("STATE-9 damaged retention and maintenance metadata survives a successful restart", async t => {
  const f = fixture(t), directory = path.join(f.home, "duet");
  fs.mkdirSync(directory, { recursive: true });
  for (const file of ["retention.json", "maintenance.json"]) fs.writeFileSync(path.join(directory, file), "{broken");
  const first = await runAutomaticRetention({ broker: null });
  assert.deepEqual(first.errors, []);
  const next = await runAutomaticRetention({ broker: null });
  assert.equal(next.reason, "interval");
  for (const file of ["retention.json", "maintenance.json"]) {
    const diagnostic = fs.readdirSync(directory).filter(name => name.startsWith(file + ".unreadable-"));
    assert.equal(diagnostic.length, 1); assert.equal(fs.readFileSync(path.join(directory, diagnostic[0]), "utf8"), "{broken");
    assert.ok(read(path.join(directory, file)));
  }
});

test("STATE-9 a malformed migration entry is backed up and pending live work is rediscovered", t => {
  const f = fixture(t), job = completed("task-old-a", { status: "running", pid: process.pid });
  seed(f.legacy, [job]);
  const corrupt = { version: 1, pending: [null], sources: { [f.legacy]: { imported: 0 } } };
  json(f.marker, corrupt);
  assert.equal(listJobs(f.cwd)[0].id, job.id);
  assert.equal(read(f.marker).pending[0].stateDir, f.legacy);
  const backup = fs.readdirSync(f.dir).find(name => name.startsWith(".legacy-migration.json.unreadable-"));
  assert.deepEqual(read(path.join(f.dir, backup)), corrupt);
});

test("STATE-10 old markers survive an active job and a reactivation between plan and apply", async t => {
  const f = fixture(t), job = completed("a", { sessionId: "owner", workspaceRoot: f.cwd, status: "running" });
  seed(f.dir, [job]); writeSessionMarker(job);
  const marker = path.join(resolveSessionMarkersRoot(), "owner", "a.json");
  fs.utimesSync(marker, new Date(old), new Date(old));
  assert.deepEqual(plan().markers, []);
  seed(f.dir, [completed("a")]); const preview = plan();
  assert.deepEqual(preview.markers.map(item => item.path), [marker]);
  seed(f.dir, [job]);
  assert.equal((await applyRetention(preview)).markersDeleted, 0); assert.ok(fs.existsSync(marker));
});

test("STATE-10 an adopted in-place legacy job publishes its readable job file", t => {
  const f = fixture(t), job = completed("task-old-a", { status: "running", pid: process.pid, sessionId: "new-owner", workspaceRoot: f.cwd });
  seed(f.legacy, [job]); listJobs(f.cwd);
  writeSessionMarker(job);
  const marker = read(path.join(resolveSessionMarkersRoot(), job.sessionId, job.id + ".json"));
  assert.equal(marker.jobFile, path.join(f.legacy, "jobs", job.id + ".json")); assert.deepEqual(read(marker.jobFile), job);
});

test("STATE-10 marker cleanup consults an index-only active job and retains malformed payloads", async t => {
  const f = fixture(t), markerRoot = resolveSessionMarkersRoot(), marker = path.join(markerRoot, "owner", "a.json");
  const job = completed("a", { status: "running", sessionId: "owner", workspaceRoot: f.cwd });
  fs.mkdirSync(path.join(f.dir, "jobs"), { recursive: true });
  json(path.join(f.dir, "state.json"), { version: 1, jobs: [{ ...job, result: undefined }] });
  json(marker, { v: 1, jobId: job.id, jobFile: f.file(job.id) });
  fs.utimesSync(marker, new Date(old), new Date(old));
  const malformed = path.join(markerRoot, "owner", "malformed.json");
  const arrayPayload = path.join(markerRoot, "owner", "array.json");
  const futureVersion = path.join(markerRoot, "owner", "future.json");
  const prunedOrphan = path.join(markerRoot, "owner", "pruned.json");
  const emptyObject = path.join(markerRoot, "owner", "empty.json"), emptyArray = path.join(markerRoot, "owner", "empty-array.json");
  json(malformed, { jobId: "../escape" }); json(arrayPayload, [{ jobId: "a" }]);
  json(emptyObject, {}); json(emptyArray, []);
  json(futureVersion, { v: 2, jobId: "future", jobFile: f.file("future") });
  json(prunedOrphan, { v: 1, jobId: "pruned", jobFile: f.file("pruned") });
  for (const file of [malformed, arrayPayload, emptyObject, emptyArray, futureVersion, prunedOrphan]) fs.utimesSync(file, new Date(old), new Date(old));
  // Content-free payloads name no job and age out; claimed-but-invalid and future-version payloads stay.
  assert.deepEqual(plan().markers.map(item => item.path).sort(), [emptyArray, emptyObject, prunedOrphan].sort());
  const auto = await runAutomaticRetention({ env: process.env, now: Date.now() });
  assert.equal(auto.markersDeleted, 3);
  for (const gone of [prunedOrphan, emptyObject, emptyArray]) assert.equal(fs.existsSync(gone), false);
  for (const keep of [marker, malformed, arrayPayload, futureVersion]) assert.ok(fs.existsSync(keep));

  // A corrupt or missing state index must also protect markers with missing job files.
  const corruptOrphan = path.join(markerRoot, "owner", "corrupt.json");
  json(corruptOrphan, { v: 1, jobId: "corrupt", jobFile: f.file("corrupt") });
  fs.utimesSync(corruptOrphan, new Date(old), new Date(old));
  fs.writeFileSync(path.join(f.dir, "state.json"), "{broken");
  assert.deepEqual(plan().markers, []);
  fs.unlinkSync(path.join(f.dir, "state.json"));
  assert.deepEqual(plan().markers, []);
});

test("STATE-11 only validated terminal steering receipts permit indexless exemption", t => {
  const f = fixture(t), inbox = f.file("a").replace(/\.json$/, ".steering.json");
  json(f.file("a"), completed("a"));
  const inspect = () => inertIndexlessWorkspace(f.dir, { cutoffMs: Date.now() + 60000 }).reason;
  const receipt = status => ({ version: 1, deliveries: [{ deliveryId: "test", status }] });
  json(inbox, receipt("applied")); assert.equal(inspect(), null);
  for (const status of ["queued", "submitting", "unrecognized"]) { json(inbox, receipt(status)); assert.ok(inspect()); }
  json(inbox, { version: 2, deliveries: [] }); assert.ok(inspect());
  json(inbox, receipt("applied")); fs.mkdirSync(inbox + ".lock"); assert.ok(inspect());
});

test("retention item 5 indexless workspaces with only unknown entries make inventory incomplete", t => {
  const f = fixture(t), threadId = rollout(f), jobs = path.join(f.dir, "jobs");
  fs.mkdirSync(jobs, { recursive: true }); fs.writeFileSync(path.join(jobs, "unrecognized.bin"), "foreign");
  fs.utimesSync(path.join(jobs, "unrecognized.bin"), new Date(old), new Date(old)); fs.utimesSync(jobs, new Date(old), new Date(old)); fs.utimesSync(f.dir, new Date(old), new Date(old));
  const preview = plan();
  assert.ok(preview.workspacesRetained.some(item => item.workspace === f.dir && item.reason === "unknown-content"));
  assert.equal(preview.inertWorkspaces.some(item => item.workspace === f.dir), false);
  assert.deepEqual(preview.threads, []);

  // An indexless workspace-key directory with only an unrecognized root file (no jobs/) is also incomplete.
  const g = fixture(t), gThread = rollout(g);
  fs.mkdirSync(g.dir, { recursive: true }); fs.writeFileSync(path.join(g.dir, "unrecognized.bin"), "foreign");
  fs.utimesSync(path.join(g.dir, "unrecognized.bin"), new Date(old), new Date(old)); fs.utimesSync(g.dir, new Date(old), new Date(old));
  const rootOnly = plan();
  assert.ok(rootOnly.workspacesRetained.some(item => item.workspace === g.dir && item.reason === "unknown-content"));
  assert.deepEqual(rootOnly.threads, []);

  // A cleanly initialized empty workspace (empty jobs/ + fresh migration marker) does not block threads.
  const h = fixture(t), hThread = rollout(h);
  listJobs(h.cwd);
  const cleanEmpty = plan();
  assert.deepEqual(cleanEmpty.workspacesRetained, []);
  assert.deepEqual(cleanEmpty.threads.map(item => item.threadId), [hThread]);
  assert.ok(threadId && gThread);
});

test("retention item 6 parses each linked run journal once per pass and revalidates on apply", async t => {
  const f = fixture(t), session = "chair", { runId } = startRun(f.cwd, session, { goal: "Cache run", criteria: [] });
  const jobs = ["one", "two", "three", "four", "five"].map((id, i) => {
    const job = completed(id, { workspaceRoot: f.cwd, sessionId: i === 0 ? "adopted-owner" : session, runId, resultFile: f.file(id).replace(/\.json$/, ".result.json") });
    Object.assign(job, linkJournalJob(job, `Brief ${id}`));
    return job;
  });
  seed(f.dir, jobs);
  const journal = path.join(f.dir, "runs", runId, "journal.jsonl"), open = fs.openSync;
  let reads = 0;
  const openSpy = t.mock.method(fs, "openSync", function(file, ...args) {
    if (file === journal) reads++;
    return open.call(this, file, ...args);
  });
  plan();
  // One parse from unrecordedFinish for all 5 jobs + two reads in planRuns (listAt + missingRun).
  assert.equal(reads, 3);
  openSpy.mock.restore();

  // applyRetention must re-read the journal fresh rather than trusting planRetention's cache.
  const g = fixture(t), gSession = "chair", { runId: gRunId } = startRun(g.cwd, gSession, { goal: "Fresh apply", criteria: [] });
  const gJob = completed("task-finish", { workspaceRoot: g.cwd, sessionId: gSession, runId: gRunId, resultFile: g.file("task-finish").replace(/\.json$/, ".result.json") });
  Object.assign(gJob, linkJournalJob(gJob, "Brief"));
  seed(g.dir, [gJob]); json(gJob.resultFile, { summary: "Done" });
  recordFinishedJob(gJob);
  // Remove journalFinishedStatus to force unrecordedFinish to inspect the journal.
  const unack = { ...read(g.file(gJob.id)), journalFinishedStatus: undefined };
  seed(g.dir, [unack]);
  const preview = plan();
  assert.equal(preview.jobs.length, 1);
  fs.writeFileSync(path.join(g.dir, "runs", gRunId, "journal.jsonl"), "{corrupt\n");
  const applied = await applyRetention(preview);
  assert.equal(applied.jobsDeleted, 0);
  assert.ok(fs.existsSync(g.file(gJob.id)));
});

test("STATE-12 submission and ownership changes flush the private file before rename and its directory after", t => {
  const f = fixture(t), job = completed("a", { turnSubmission: null });
  seed(f.dir, [job]); listJobs(f.cwd);
  const file = f.file("a"), directory = path.dirname(file), events = [];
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
    events.length = 0; updateJob(f.cwd, "a", () => patch);
    const inode = fs.statSync(file).ino, expected = [["flush", inode], ["publish", inode]];
    if (process.platform !== "win32") expected.push(["flush", fs.statSync(directory).ino]);
    assert.deepEqual(events.slice(0, expected.length), expected);
  }
});

test("MISC-11 SessionEnd retries a busy workspace lock before its deadline", t => {
  const f = fixture(t), id = "a", sessionCwd = path.join(f.root, "chair");
  fs.mkdirSync(sessionCwd);
  seed(f.dir, [completed(id, { status: "running", workspaceRoot: f.cwd, sessionId: "owner" })]);
  const hook = new URL("../plugins/codex/scripts/session-lifecycle-hook.mjs", import.meta.url).href;
  const code = `import fs from "node:fs";
    const lock = ${JSON.stringify(path.join(f.dir, ".state-lock"))}, rename = fs.renameSync;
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
    process.argv[2] = "SessionEnd"; await import(${JSON.stringify(hook)});`;
  const result = run(process.execPath, ["--input-type=module", "-e", code], {
    cwd: sessionCwd, input: JSON.stringify({ cwd: sessionCwd, session_id: "owner" })
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(read(f.file(id)).cancelRequested?.reason, "session_end");
});

test("MODES-12 retention removes clean member worktrees after the chair checkout disappears", async t => {
  const f = fixture(t);
  initGitRepo(f.cwd);
  const git = (...args) => { const result = run("git", args, { cwd: f.cwd }); assert.equal(result.status, 0, result.stderr); };
  git("commit", "--allow-empty", "-m", "base");
  const chair = path.join(f.root, "chair"); git("worktree", "add", "--detach", chair, "HEAD");
  const room = createRoom({ sessionId: "chair", workspaceRoot: chair, goal: "Fixture", members: resolveRoster({ roles: ["critic", "improver"] }) });
  setStatus(room.roomId, "closed", { ...process.env, CODEX_COMPANION_SESSION_ID: "chair" });
  const file = path.join(f.home, "duet", "roundtables", room.roomId, "room.json");
  json(file, { ...read(file), closedAt: old }); git("worktree", "remove", chair);
  const applied = await applyRetention(plan());
  assert.deepEqual(applied.errors, []); assert.equal(applied.roomsDeleted, 1);
  const registered = run("git", ["worktree", "list", "--porcelain"], { cwd: f.cwd });
  assert.equal(registered.status, 0); assert.ok(!registered.stdout.includes(room.roomId));
});
