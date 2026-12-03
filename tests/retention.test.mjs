import fs from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import net from "node:net";
import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { makeTempDir, run, requireLocalSockets } from "./helpers.mjs";
import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { listJobs, resolveStateDir, resolveStateRoot, updateState } from "../plugins/codex/scripts/lib/state.mjs";
import { resolveCodexRuntimeIdentity } from "../plugins/codex/scripts/lib/codex-home.mjs";
import { CodexAppServerClient } from "../plugins/codex/scripts/lib/app-server.mjs";
import { readAppServerTurn } from "../plugins/codex/scripts/lib/codex.mjs";
import { resolveSessionMarkersRoot, writeSessionMarker } from "../plugins/codex/scripts/lib/session-markers.mjs";
import { resolveRetentionDays, planRetention, applyRetention, applyRetentionWithBroker, runAutomaticRetention, reconcileAutomaticTask } from "../plugins/codex/scripts/lib/retention.mjs";
import { inertIndexlessWorkspace } from "../plugins/codex/scripts/lib/indexless-state.mjs";
import { claudeSnapshotFile, writeClaudeSnapshot } from "../plugins/codex/scripts/lib/claude-memory.mjs";
import { instructionInventory } from "../plugins/codex/hooks/claude-memory.mjs";
import { snapshotClaudeSession } from "../plugins/codex/scripts/lib/claude-session-transfer.mjs";
import { reserveAgentName } from "../plugins/codex/scripts/lib/agent-names.mjs";
import { recordedThreadJobs } from "../plugins/codex/scripts/lib/job-runtime.mjs";

const DAY = 86400000;
const cli = fileURLToPath(new URL("../plugins/codex/scripts/codex-companion.mjs", import.meta.url));
const hook = fileURLToPath(new URL("../plugins/codex/scripts/session-lifecycle-hook.mjs", import.meta.url));
function fixture(options) {
  const root = makeTempDir("retention-"), cwd = path.join(root, "workspace");
  fs.mkdirSync(cwd);
  installFakeCodex(root, undefined, options);
  const env = { ...buildEnv(root), CODEX_COMPANION_HOME: path.join(root, "isolated"), CLAUDE_CONFIG_DIR: path.join(root, "claude") };
  delete env.CODEX_COMPANION_RETENTION_DAYS;
  // Whole seconds: Node 22's utimes stores float seconds, so a millisecond
  // boundary could land just below the cutoff.
  const now = Math.floor(Date.now() / 1000) * 1000, old = new Date(now - 31 * DAY).toISOString(), recent = new Date(now - DAY).toISOString();
  return { root, cwd, env, now, old, recent, home: env.CODEX_COMPANION_HOME };
}
function withEnv(env, fn) {
  const saved = {};
  for (const [key, value] of Object.entries(env)) {
    saved[key] = Object.prototype.hasOwnProperty.call(process.env, key) ? process.env[key] : undefined;
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try { return fn(); } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}
function json(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
}
function seedJob(f, id, patch = {}, cwd = f.cwd) {
  const workspace = resolveStateDir(cwd, f.env), directory = path.join(workspace, "jobs");
  fs.mkdirSync(directory, { recursive: true });
  const record = { id, status: "completed", completedAt: f.old, updatedAt: f.old, ownerAttached: false, pid: null, threadId: randomUUID(), ...patch,
    logFile: path.join(directory, `${id}.log`), rawOutputFile: path.join(directory, `${id}.output.txt`), resultFile: path.join(directory, `${id}.result.json`) };
  const file = path.join(directory, `${id}.json`);
  json(file, record);
  for (const target of [record.logFile, record.rawOutputFile, record.resultFile]) fs.writeFileSync(target, "fixture artifact");
  const indexFile = path.join(workspace, "state.json");
  const state = fs.existsSync(indexFile) ? JSON.parse(fs.readFileSync(indexFile)) : { version: 1, config: {}, jobs: [] };
  state.jobs.push(record); json(indexFile, state);
  return { ...record, file, workspace, indexFile, files: [file, record.logFile, record.rawOutputFile, record.resultFile] };
}
function useLegacyPaths(f, job) {
  const legacyLog = path.join(f.root, "legacy", "jobs", `${job.id}.log`);
  fs.mkdirSync(path.dirname(legacyLog), { recursive: true });
  fs.writeFileSync(legacyLog, "retained legacy log");
  const index = JSON.parse(fs.readFileSync(job.indexFile));
  index.jobs.find(item => item.id === job.id).logFile = legacyLog;
  json(job.indexFile, index);
  json(job.file, { ...JSON.parse(fs.readFileSync(job.file)), logFile: legacyLog });
  return legacyLog;
}
function rollout(f, threadId = randomUUID(), date = f.old, name = "2026-01-01T00-00-00") {
  const file = path.join(f.home, "sessions", "2026", "01", "01", `rollout-${name}-${threadId}.jsonl`);
  json(file, { type: "session_meta", payload: { id: threadId } });
  fs.utimesSync(file, new Date(date), new Date(date));
  return file;
}
function marker(f, name, date = f.old) {
  const file = path.join(resolveSessionMarkersRoot(f.env), "session", name);
  json(file, {}); fs.utimesSync(file, new Date(date), new Date(date)); return file;
}
function plan(f, extra = {}) { return planRetention({ now: f.now, env: f.env, ...extra }); }
function cliResult(f, ...args) {
  const result = run(process.execPath, [cli, "cleanup", ...args], { cwd: f.cwd, env: f.env });
  assert.equal(result.status, 0, result.stderr + result.stdout); return JSON.parse(result.stdout);
}
async function startMockBroker(f, handler) {
  const socket = path.join(f.root, `broker-${randomUUID().slice(0, 8)}.sock`), connections = new Set(), calls = [];
  const server = net.createServer(connection => {
    connections.add(connection); connection.on("close", () => connections.delete(connection));
    connection.setEncoding("utf8"); let buffer = "";
    connection.on("data", chunk => {
      buffer += chunk;
      while (buffer.includes("\n")) {
        const end = buffer.indexOf("\n"), message = JSON.parse(buffer.slice(0, end)); buffer = buffer.slice(end + 1);
        if (!message.id) continue;
        calls.push(message);
        const reply = message.method === "initialize"
          ? { result: { codexCompanionHome: fs.realpathSync(f.home), codexCompanionRuntime: resolveCodexRuntimeIdentity(f.env) } }
          : handler(message);
        connection.write(`${JSON.stringify({ id: message.id, ...reply })}\n`);
      }
    });
  });
  await new Promise(resolve => server.listen(socket, resolve));
  return {
    endpoint: `unix:${socket}`, calls,
    close: async () => { for (const connection of connections) connection.destroy(); await new Promise(resolve => server.close(resolve)); }
  };
}

test("SessionEnd deletes only its instruction snapshot and retention rechecks the job cutoff", async () => {
  const f = fixture();
  f.env.CODEX_COMPANION_RETENTION_DAYS = "7";
  const put = (sessionId, date = f.now) => {
    writeClaudeSnapshot({ sessionId, cwd: f.cwd, ...instructionInventory([{ path: "/loaded/CLAUDE.md", kind: "user", content: "Synthetic rule" }]) }, f.env);
    const file = claudeSnapshotFile(sessionId, f.env);
    fs.utimesSync(file, new Date(date), new Date(date));
    return file;
  };
  const ended = put("ended"), other = put("other"), stale = put("stale", f.now - 8 * DAY), recent = put("recent", f.now - 6 * DAY), renewed = put("renewed", f.old);
  const unrelated = path.join(path.dirname(ended), "keep.json"), outside = path.join(f.root, "outside.json");
  json(unrelated, { keep: true }); json(outside, { keep: true });
  const link = claudeSnapshotFile("link", f.env); fs.symlinkSync(outside, link);
  const end = run(process.execPath, [hook, "SessionEnd"], { cwd: f.cwd, env: f.env, input: JSON.stringify({ session_id: "ended", cwd: f.cwd }) });
  assert.equal(end.status, 0, end.stderr);
  assert.equal(fs.existsSync(ended), false); assert.ok(fs.existsSync(other));
  const p = plan(f);
  assert.deepEqual(p.snapshots.map(file => file.path).sort(), [stale, renewed].sort());
  put("renewed");
  const result = await applyRetention(p);
  assert.equal(result.snapshotsDeleted, 1); assert.deepEqual(result.errors, []);
  assert.equal(fs.existsSync(stale), false);
  for (const file of [other, recent, renewed, unrelated, link, outside]) assert.ok(fs.existsSync(file));
});

test("automatic retention sweeps only stale owned import copies and leaves fresh copies and symlinks intact", async () => {
  const f = fixture(), projects = path.join(f.env.CLAUDE_CONFIG_DIR, "projects");
  const source = path.join(projects, "repo", "session.jsonl"); json(source, { type: "user" });
  const [old, fresh, unmarked] = [0, 1, 2].map(() => path.dirname(snapshotClaudeSession(f.cwd, source, f.env).snapshotPath));
  fs.unlinkSync(path.join(unmarked, ".duet-import.json"));
  const backup = path.join(projects, ".duet-import-backup"); fs.renameSync(unmarked, backup);
  const date = new Date(f.now - 2 * 3600000);
  for (const dir of [old, backup]) {
    for (const file of fs.readdirSync(dir)) fs.utimesSync(path.join(dir, file), date, date);
    fs.utimesSync(dir, date, date);
  }
  const outside = path.join(f.root, "outside"); fs.mkdirSync(outside); json(path.join(outside, "keep.jsonl"), { keep: true });
  const link = path.join(projects, ".duet-import-ABC123"); fs.symlinkSync(outside, link);
  const unsafe = fs.mkdtempSync(path.join(projects, ".duet-import-")); fs.chmodSync(unsafe, 0o700);
  fs.symlinkSync(path.join(outside, "keep.jsonl"), path.join(unsafe, "copy.jsonl")); fs.utimesSync(unsafe, date, date);
  const foreign = fs.mkdtempSync(path.join(projects, ".duet-import-")); fs.chmodSync(foreign, 0o700);
  json(path.join(foreign, "notes.txt"), { keep: true }); fs.utimesSync(foreign, date, date);
  const p = plan(f);
  assert.deepEqual(p.imports.map(item => item.path), [old]);
  assert.ok(fs.existsSync(old), "planning does not remove copies");
  const result = await runAutomaticRetention({ env: f.env, now: f.now });
  assert.equal(result.importsDeleted, 1); assert.deepEqual(result.errors, []);
  assert.equal(fs.existsSync(old), false);
  for (const dir of [fresh, backup, outside, link, unsafe, foreign]) assert.ok(fs.existsSync(dir));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(outside, "keep.jsonl"))), { keep: true });
});

test("steering sidecars do not block retention and expire with canonical job artifacts", async () => {
  const f = fixture(), expired = seedJob(f, "steered"), orphan = seedJob(f, "orphan-steered"), kept = seedJob(f, "recent", { completedAt: f.recent });
  const state = JSON.parse(fs.readFileSync(expired.indexFile));
  state.jobs = state.jobs.filter(job => job.id !== orphan.id); json(expired.indexFile, state);
  const artifacts = job => {
    const file = job.file.replace(/\.json$/, ".steering.json"), lock = `${file}.lock`;
    json(file, { version: 1, deliveries: [{ deliveryId: "steer", status: "applied", textHash: "fixture" }] });
    fs.mkdirSync(lock); fs.writeFileSync(path.join(lock, "owner-2147483647-stale"), "");
    return [file, lock];
  };
  const removed = [...artifacts(expired), ...artifacts(orphan)], retained = artifacts(kept);
  rollout(f, expired.threadId); rollout(f, orphan.threadId);
  const p = plan(f);
  assert.deepEqual(p.errors, []);
  assert.deepEqual(p.jobs.map(job => job.jobId).sort(), [expired.id, orphan.id].sort());
  assert.equal(p.threads.length, 2);
  const deleted = [], result = await applyRetention(p, { deleteThread: async id => { deleted.push(id); return {}; } });
  assert.deepEqual(result.errors, []);
  assert.equal(result.jobsDeleted, 2);
  assert.deepEqual(deleted.sort(), [expired.threadId, orphan.threadId].sort());
  assert.ok(removed.every(file => !fs.existsSync(file)));
  assert.ok(retained.every(file => fs.existsSync(file)));
});

test("retention precedence, default, integer validation and reported one-day clamp", () => {
  const f = fixture();
  assert.equal(resolveRetentionDays(f.env), 30);
  json(path.join(f.env.CLAUDE_CONFIG_DIR, "settings.json"), { cleanupPeriodDays: 45 });
  assert.equal(resolveRetentionDays(f.env), 45);
  assert.equal(resolveRetentionDays({ ...f.env, CODEX_COMPANION_RETENTION_DAYS: "12" }), 12);
  assert.equal(resolveRetentionDays({ ...f.env, CODEX_COMPANION_RETENTION_DAYS: "1.5" }), 45);
  for (const value of ["0", "-10"]) {
    const p = planRetention({ now: f.now, env: { ...f.env, CODEX_COMPANION_RETENTION_DAYS: value } });
    assert.equal(p.days, 1);
  }
  json(path.join(f.env.CLAUDE_CONFIG_DIR, "settings.json"), { cleanupPeriodDays: 0 });
  assert.equal(resolveRetentionDays(f.env), 1); assert.ok(plan(f).warnings.length);
  assert.equal(plan(f, { days: 2 }).days, 2);
  assert.throws(() => plan(f, { days: "bad" }), /integer/);
  const fallbackEnv = { ...f.env, CLAUDE_CONFIG_DIR: "", HOME: path.join(f.root, "home") };
  json(path.join(fallbackEnv.HOME, ".claude", "settings.json"), { cleanupPeriodDays: 18 });
  assert.equal(resolveRetentionDays(fallbackEnv), 18);
});

test("only expired, detached, dead-PID ended jobs and their four artifacts are removed", async () => {
  const f = fixture(), gone = seedJob(f, "expired"), recent = seedJob(f, "recent", { completedAt: f.recent });
  const running = seedJob(f, "running", { status: "running" });
  const queued = seedJob(f, "queued", { status: "queued" });
  const live = seedJob(f, "live", { pid: process.pid });
  const attached = seedJob(f, "attached", { ownerId: "parent", ownerAttached: true });
  const boundary = seedJob(f, "boundary", { completedAt: new Date(f.now - 30 * DAY).toISOString() });
  const fallback = seedJob(f, "fallback", { completedAt: null, updatedAt: f.old });
  const invalidDate = seedJob(f, "invalid-date", { completedAt: "invalid" });
  const p = plan(f);
  assert.deepEqual(p.jobs.map(job => job.jobId), ["expired", "fallback"]);
  assert.deepEqual(p.retained.map(({ jobId, reason }) => [jobId, reason]), [["running", "active"], ["queued", "active"], ["live", "pid-alive"], ["attached", "owner-attached"]]);
  const expectedBytes = [...gone.files, ...fallback.files].reduce((sum, file) => sum + fs.statSync(file).size, 0);
  const result = await applyRetention(p);
  assert.equal(result.jobsDeleted, 2); assert.equal(result.bytesFreed, expectedBytes); assert.deepEqual(result.errors, []);
  assert.deepEqual(result.retained, p.retained);
  for (const file of [...gone.files, ...fallback.files]) assert.equal(fs.existsSync(file), false);
  for (const record of [recent, running, queued, live, attached, boundary, invalidDate]) for (const file of record.files) assert.ok(fs.existsSync(file));
  assert.deepEqual(JSON.parse(fs.readFileSync(gone.indexFile)).jobs.map(job => job.id).sort(), ["attached", "boundary", "invalid-date", "live", "queued", "recent", "running"]);

  for (const [field, shape] of [["pid", "index"], ["launcherPid", "private"]]) {
    const g = fixture(), record = seedJob(g, `live-${field}-${shape}`);
    const index = JSON.parse(fs.readFileSync(record.indexFile));
    const thread = rollout(g, record.threadId), preview = plan(g);
    assert.equal(preview.jobs.length, 1);
    if (shape === "index") { index.jobs[0][field] = process.pid; json(record.indexFile, index); }
    else json(record.file, { ...JSON.parse(fs.readFileSync(record.file)), [field]: process.pid });
    const protectedPlan = plan(g);
    assert.equal(protectedPlan.jobs.length, 0); assert.equal(protectedPlan.threads.length, 0);
    const applied = await applyRetention(preview, { deleteThread: async () => assert.fail("live processes protect their thread") });
    assert.equal(applied.jobsDeleted, 0); assert.equal(applied.threadsDeleted, 0); assert.deepEqual(applied.errors, []);
    assert.ok(fs.existsSync(thread));
    for (const artifact of record.files) assert.ok(fs.existsSync(artifact));
  }
  const capped = fixture(); seedJob(capped, "expired");
  for (let i = 0; i < 51; i++) seedJob(capped, `recent-${i}`, { completedAt: capped.recent, threadId: null });
  const capResult = await applyRetention(plan(capped));
  assert.equal(capResult.jobsDeleted, 0); assert.ok(capResult.errors.length);
});

test("all workspaces protect live or unresolved orphans and expire dead orphan and missing records", async () => {
  const f = fixture(), expired = seedJob(f, "expired");
  const elsewhere = path.join(f.root, "deleted-checkout");
  const retained = seedJob(f, "retained", { completedAt: f.recent }, elsewhere);
  const active = seedJob(f, "active", { status: "queued" }, elsewhere);
  const oldRollout = rollout(f, expired.threadId), kept = rollout(f, retained.threadId), activeRollout = rollout(f, active.threadId);
  const orphan = seedJob(f, "orphan", { status: "running", pid: 2147483647 });
  const protectedOrphans = [
    seedJob(f, "orphan-live", { status: "running", pid: process.pid }),
    seedJob(f, "orphan-unresolved", { jobClass: "task", status: "failed", result: { failureSource: "transport", turnEnded: false } }),
    seedJob(f, "orphan-published", { status: "running" })
  ];
  const missing = seedJob(f, "missing", { status: "running", pid: process.pid, ownerAttached: true, updatedAt: f.recent });
  const missingEnded = seedJob(f, "missing-ended");
  for (const record of [missing, missingEnded]) fs.unlinkSync(record.file);
  const orphanIds = new Set([orphan.id, ...protectedOrphans.map(job => job.id)]);
  const index = JSON.parse(fs.readFileSync(orphan.indexFile)); index.jobs = index.jobs.filter(job => !orphanIds.has(job.id)); json(orphan.indexFile, index);
  protectedOrphans.forEach(job => rollout(f, job.threadId));
  const orphanRollout = rollout(f, orphan.threadId), unreferenced = randomUUID(), unreferencedFile = rollout(f, unreferenced);
  const recentFile = rollout(f, randomUUID(), f.recent);
  const p = plan(f), calls = [];
  assert.deepEqual(p.threads.map(thread => thread.threadId).sort(), [expired.threadId, orphan.threadId, protectedOrphans.at(-1).threadId, unreferenced].sort());
  const publishedIndex = JSON.parse(fs.readFileSync(orphan.indexFile));
  publishedIndex.jobs.push(JSON.parse(fs.readFileSync(protectedOrphans.at(-1).file))); json(orphan.indexFile, publishedIndex);
  const result = await applyRetention(p, { deleteThread: async threadId => { calls.push(threadId); return {}; } });
  assert.equal(result.threadsDeleted, 3); assert.equal(result.threadsSkipped, 1); assert.equal(result.jobsDeleted, 3);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(calls.sort(), [expired.threadId, orphan.threadId, unreferenced].sort());
  assert.ok(orphan.files.every(file => !fs.existsSync(file)));
  assert.ok(missingEnded.files.every(file => !fs.existsSync(file)));
  assert.ok(!JSON.parse(fs.readFileSync(missing.indexFile)).jobs.some(job => job.id === missingEnded.id));
  for (const job of protectedOrphans) assert.ok(job.files.every(file => fs.existsSync(file)));
  for (const file of [oldRollout, kept, activeRollout, orphanRollout, unreferencedFile, recentFile]) assert.ok(fs.existsSync(file), "retention itself never unlinks rollouts");

  const lost = fixture();
  const protectedMissing = [{ status: "queued" }, { pid: process.pid }, { updatedAt: lost.recent }].map((patch, i) => seedJob(lost, `missing-${i}`, patch));
  const reactivated = seedJob(lost, "reactivated");
  for (const job of [...protectedMissing, reactivated]) fs.unlinkSync(job.file);
  const preview = plan(lost);
  assert.deepEqual(preview.jobs.map(job => job.jobId), [reactivated.id]);
  const latest = JSON.parse(fs.readFileSync(reactivated.indexFile));
  latest.jobs.find(job => job.id === reactivated.id).status = "running";
  json(reactivated.indexFile, latest);
  assert.equal((await applyRetention(preview)).jobsDeleted, 0);
  for (const job of [...protectedMissing, reactivated]) assert.ok(job.files.slice(1).every(file => fs.existsSync(file)));

  // Retire only an entirely expired agent-name namespace, respecting live locks and corrupt records.
  const names = fixture(), hash = value => createHash("sha256").update(value).digest("hex");
  const root = path.join(path.dirname(resolveStateRoot(names.env)), "agent-names");
  const sessions = ["expired", "live", "resumable", "renewed", "published", "writer"];
  const reserve = (sessionId, extra = {}) => withEnv(names.env, () => reserveAgentName([], { cwd: names.cwd, sessionId, preferredName: "Ada", ...extra }));
  for (const session of sessions) {
    assert.equal(reserve(session, { reserveForSpawn: true }), "Ada");
    assert.equal(reserve(session, { claimOwner: "fixture-owner" }), "Ada");
  }
  seedJob(names, "expired-session", { sessionId: "expired" });
  const missingLive = seedJob(names, "live-session", { sessionId: "live", status: "running" }); fs.unlinkSync(missingLive.file);
  seedJob(names, "resumable-session", { sessionId: "resumable", agentName: "Ada", workspaceRoot: names.cwd, threadId: "retained-thread", completedAt: names.recent });
  const staleTemp = path.join(root, hash("live"), `${hash("ada")}.claim.${randomUUID()}.tmp`);
  const liveTemp = path.join(root, hash("writer"), `${hash("ada")}.claim.${process.pid}.${randomUUID()}.tmp`);
  for (const file of [staleTemp, liveTemp]) fs.writeFileSync(file, "fixture-owner");
  const ageNames = session => {
    const dir = path.join(root, hash(session));
    for (const file of fs.readdirSync(dir)) fs.utimesSync(path.join(dir, file), new Date(names.old), new Date(names.old));
    fs.utimesSync(dir, new Date(names.old), new Date(names.old));
  };
  sessions.forEach(ageNames);
  const retirement = plan(names);
  assert.deepEqual(retirement.agentNameSessions.map(item => path.basename(item.path)).sort(), ["expired", "renewed", "published"].map(hash).sort());
  assert.deepEqual(retirement.agentNameTemporaries.map(item => item.path), [staleTemp]);
  assert.equal(reserve("renewed", { claimOwner: "fixture-owner" }), "Ada");
  seedJob(names, "new-publication", { sessionId: "published", completedAt: names.recent });
  const retired = await applyRetention(retirement);
  assert.equal(retired.agentNameSessionsDeleted, 1); assert.equal(retired.agentNameTemporariesDeleted, 1);
  assert.deepEqual(retired.errors, []);
  assert.equal(fs.existsSync(path.join(root, hash("expired"))), false);
  assert.equal(fs.existsSync(staleTemp), false); assert.ok(fs.existsSync(liveTemp));
  assert.equal(reserve("resumable", { threadId: "retained-thread" }), "Ada");
  assert.notEqual(reserve("resumable"), "Ada", "fresh dispatch cannot take a retained follow-up name");

  ageNames("renewed");
  const pendingRetirement = plan(names), workspace = resolveStateDir(names.cwd, names.env);
  const stateLock = path.join(workspace, ".state-lock"); fs.mkdirSync(stateLock);
  assert.equal((await applyRetention(pendingRetirement)).agentNameSessionsDeleted, 0);
  fs.rmdirSync(stateLock);
  const unreadable = path.join(workspace, "jobs", "corrupt.json"); fs.writeFileSync(unreadable, "{");
  assert.equal((await applyRetention(pendingRetirement)).agentNameSessionsDeleted, 0);
  fs.unlinkSync(unreadable);
  assert.equal((await applyRetention(pendingRetirement)).agentNameSessionsDeleted, 1);

  const alias = fixture(), old = seedJob(alias, "old", { threadId: null });
  const survivors = Array.from({ length: 50 }, (_, i) => seedJob(alias, `survivor-${i}`, { threadId: null, completedAt: alias.recent, updatedAt: alias.recent }));
  const outside = path.join(alias.root, "outside.txt"); fs.writeFileSync(outside, "keep");
  const aliasedIndex = JSON.parse(fs.readFileSync(old.indexFile));
  Object.assign(aliasedIndex.jobs.find(job => job.id === old.id), { logFile: survivors[0].file, rawOutputFile: outside, resultFile: survivors[1].resultFile });
  json(old.indexFile, aliasedIndex);
  withEnv(alias.env, () => updateState(alias.cwd, () => {}));
  assert.ok(old.files.every(file => !fs.existsSync(file)));
  for (const job of survivors) assert.ok(job.files.every(file => fs.existsSync(file)));
  assert.equal(fs.readFileSync(outside, "utf8"), "keep");
});

test("legacy paths protect their job and thread, including paths changed after planning", async () => {
  for (const afterPlanning of [false, true]) {
    const f = fixture(), legacy = seedJob(f, "legacy"), normal = seedJob(f, "normal");
    rollout(f, legacy.threadId); rollout(f, normal.threadId);
    if (!afterPlanning) useLegacyPaths(f, legacy);
    const preview = plan(f);
    if (afterPlanning) useLegacyPaths(f, legacy);
    const calls = [], applied = await applyRetention(preview, { deleteThread: async id => { calls.push(id); return {}; } });
    assert.equal(applied.jobsDeleted, 1); assert.equal(applied.threadsDeleted, 1);
    assert.deepEqual(calls, [normal.threadId]); assert.deepEqual(applied.errors, []);
    assert.equal(applied.retained[0].reason, "legacy-paths");
    assert.ok(legacy.files.every(file => fs.existsSync(file)));
    assert.ok(normal.files.every(file => !fs.existsSync(file)));
  }
});

test("unsupported or failed thread/delete skips threads without touching rollouts or indexes", async t => {
  for (const unsupported of [async () => ({ unsupported: true }), async () => { throw new Error("Unsupported method: thread/delete"); }]) {
    const f = fixture(), file = rollout(f);
    const sqlite = path.join(f.home, "state_5.sqlite"), history = path.join(f.home, "thread_history_1.sqlite");
    fs.writeFileSync(sqlite, "unchanged"); fs.writeFileSync(history, "unchanged");
    const result = await applyRetention(plan(f), { deleteThread: unsupported });
    assert.equal(result.threadsDeleted, 0); assert.equal(result.threadsSkipped, 1); assert.equal(result.bytesFreed, 0); assert.equal(result.errors.length, 1);
    assert.ok(fs.existsSync(file)); assert.equal(fs.readFileSync(sqlite, "utf8"), "unchanged"); assert.equal(fs.readFileSync(history, "utf8"), "unchanged");
  }

  // A thread-specific -32000 rejection leaves sibling broker deletions available.
  const g = fixture(), ids = [randomUUID(), randomUUID(), randomUUID()].sort(), calls = [];
  for (const id of ids) rollout(g, id);
  let connectMock = t.mock.method(CodexAppServerClient, "connect", async () => ({
    close: async () => {},
    request: async (method, { threadId }) => {
      assert.equal(method, "thread/delete"); calls.push(threadId);
      if (threadId === ids[0]) throw Object.assign(new Error("thread not found"), { rpcCode: -32000 });
      return {};
    }
  }));
  try {
    const applied = await applyRetentionWithBroker(plan(g), { cwd: g.cwd, env: g.env, broker: { endpoint: "fixture" } });
    assert.deepEqual(calls, ids); assert.equal(applied.threadsDeleted, 2);
    assert.deepEqual(applied.errors.map(error => error.threadId), [ids[0]]);
  } finally { connectMock.mock.restore(); }

  // A -32601 method-wide refusal short-circuits subsequent thread/delete RPCs for the pass.
  const h = fixture();
  for (let i = 0; i < 3; i++) rollout(h);
  let requests = 0;
  connectMock = t.mock.method(CodexAppServerClient, "connect", async () => ({
    close: async () => {},
    request: async () => { requests++; throw Object.assign(new Error("method not found"), { rpcCode: -32601 }); }
  }));
  try {
    const applied = await applyRetentionWithBroker(plan(h), { cwd: h.cwd, env: h.env, broker: { endpoint: "fixture" } });
    assert.equal(applied.threadsSkipped, 3); assert.equal(requests, 1);
  } finally { connectMock.mock.restore(); }
});

test("apply rechecks owner attachment, private records, mtimes and new cross-workspace references", async t => {
  const f = fixture(), job = seedJob(f, "changed"), file = rollout(f, job.threadId), markerFile = marker(f, "freshened.json");
  const secondId = randomUUID(), freshenedRollout = rollout(f, secondId), thirdId = randomUUID(); rollout(f, thirdId);
  const p = plan(f);
  json(job.file, { ...JSON.parse(fs.readFileSync(job.file)), ownerAttached: true });
  fs.utimesSync(markerFile, new Date(f.recent), new Date(f.recent));
  fs.utimesSync(freshenedRollout, new Date(f.recent), new Date(f.recent));
  seedJob(f, "new-reference", { threadId: thirdId, completedAt: f.recent }, path.join(f.root, "other"));
  const result = await applyRetention(p, { deleteThread: async () => assert.fail("stale plans must be revalidated") });
  assert.equal(result.jobsDeleted, 0); assert.equal(result.markersDeleted, 0); assert.equal(result.threadsSkipped, 3);
  assert.deepEqual(result.retained, [{ workspace: job.workspace, jobId: job.id, reason: "owner-attached" }]);
  for (const target of [...job.files, file, markerFile, freshenedRollout]) assert.ok(fs.existsSync(target));

  // Same-size/same-mtime inode replacement and symlink swaps must still be rejected.
  const g = fixture(), unchanged = seedJob(g, "unchanged"), replaced = seedJob(g, "replaced");
  const preview = plan(g), stat = fs.statSync(replaced.file), replacement = `${replaced.file}.tmp`;
  fs.writeFileSync(replacement, fs.readFileSync(replaced.file, "utf8").replace('"ownerAttached":false', '"ownerAttached":true '));
  fs.utimesSync(replacement, stat.atime, stat.mtime);
  fs.renameSync(replacement, replaced.file);
  assert.equal(fs.statSync(replaced.file).size, stat.size);
  const applied = await applyRetention(preview);
  assert.equal(applied.jobsDeleted, 1); assert.deepEqual(applied.errors, []);
  assert.ok(fs.existsSync(replaced.file)); assert.equal(fs.existsSync(unchanged.file), false);
  const h = fixture(), linked = seedJob(h, "linked"), linkPlan = plan(h), outside = path.join(h.root, "outside.json");
  fs.renameSync(linked.file, outside); fs.symlinkSync(outside, linked.file);
  const refused = await applyRetention(linkPlan);
  assert.equal(refused.jobsDeleted, 0); assert.equal(refused.errors.length, 1);
  assert.ok(fs.existsSync(outside)); assert.ok(fs.lstatSync(linked.file).isSymbolicLink());

  const race = fixture(), threadId = randomUUID(), raceFile = rollout(race, threadId), racePlan = plan(race);
  const calls = [];
  let connections = 0, closed = 0;
  const connection = t.mock.method(CodexAppServerClient, "connect", async () => {
    connections++;
    await Promise.resolve();
    seedJob(race, "new-followup", { status: "queued", threadId, launcherPid: process.pid });
    return { request: async (...args) => { calls.push(args); return {}; }, close: async () => { closed++; } };
  });
  try {
    const raced = await applyRetentionWithBroker(racePlan, { cwd: race.cwd, env: race.env, broker: { endpoint: "fixture-broker" } });
    assert.equal(connections, 1); assert.equal(closed, 1); assert.deepEqual(calls, []);
    assert.equal(raced.threadsDeleted, 0); assert.equal(raced.threadsSkipped, 1); assert.deepEqual(raced.errors, []);
    assert.ok(fs.existsSync(raceFile));
  } finally { connection.mock.restore(); }
});

test("unreadable state or a busy workspace lock skips the workspace and all thread deletion", async () => {
  for (const fault of ["bad-index", "bad-private", "locked", "symlink", "pending-legacy"]) {
    const f = fixture(), job = seedJob(f, "protected"); rollout(f, job.threadId);
    if (fault === "pending-legacy") json(path.join(job.workspace, ".legacy-migration.json"), { pending: [{ id: "live-legacy" }] });
    if (fault === "bad-index") fs.writeFileSync(job.indexFile, "{broken");
    if (fault === "bad-private") fs.writeFileSync(job.file, "{broken");
    if (fault === "locked") { fs.mkdirSync(path.join(job.workspace, ".state-lock")); fs.writeFileSync(path.join(job.workspace, ".state-lock", `owner-${process.pid}-${randomUUID()}`), ""); }
    if (fault === "symlink") { const moved = path.join(f.root, "state-outside"); fs.renameSync(job.workspace, moved); fs.symlinkSync(moved, job.workspace); }
    const p = plan(f); assert.equal(p.jobs.length, 0, fault); assert.equal(p.threads.length, 0, fault); assert.ok(p.errors.length, fault);
    const result = await applyRetention(p, { deleteThread: async () => assert.fail("unsafe scan") });
    assert.equal(result.jobsDeleted, 0); for (const file of job.files) assert.ok(fs.existsSync(file));
  }
  const f = fixture(), job = seedJob(f, "locked"); rollout(f, job.threadId); const p = plan(f);
  const lock = path.join(job.workspace, ".state-lock"); fs.mkdirSync(lock); fs.writeFileSync(path.join(lock, `owner-${process.pid}-${randomUUID()}`), "");
  const result = await applyRetention(p, { deleteThread: async () => assert.fail("locked reference") });
  assert.equal(result.jobsDeleted, 0); assert.equal(result.threadsSkipped, 1);
  assert.ok(job.files.every(file => fs.existsSync(file)));

  // An unreadable index in another workspace also blocks thread planning and application.
  const x = fixture(), normal = seedJob(x, "normal"); rollout(x, normal.threadId);
  const beforeOther = plan(x); assert.equal(beforeOther.threads.length, 1);
  const other = seedJob(x, "other", {}, path.join(x.root, "other-workspace"));
  const read = fs.readFileSync;
  fs.readFileSync = function(file, ...args) {
    if (file === other.indexFile) throw Object.assign(new Error("fixture state is unreadable"), { code: "EACCES" });
    return read.call(this, file, ...args);
  };
  try {
    const blocked = plan(x);
    assert.deepEqual(blocked.jobs.map(item => item.jobId), [normal.id]);
    assert.deepEqual(blocked.threads, []); assert.equal(blocked.errors[0].workspace, other.workspace);
    const applied = await applyRetention(beforeOther, { deleteThread: async () => assert.fail("unknown references must block deletion") });
    assert.equal(applied.jobsDeleted, 1); assert.equal(applied.threadsSkipped, 1); assert.equal(applied.threadsDeleted, 0);
  } finally { fs.readFileSync = read; }
});

test("artifact removal errors are reported with actual partial counts and do not escape", async () => {
  const f = fixture(), job = seedJob(f, "partial"), p = plan(f), unlink = fs.unlinkSync;
  fs.unlinkSync = function(file, ...args) {
    if (file === job.logFile) throw Object.assign(new Error("fixture unlink denied"), { code: "EACCES" });
    return unlink.call(this, file, ...args);
  };
  let result;
  try { result = await applyRetention(p); } finally { fs.unlinkSync = unlink; }
  assert.equal(result.jobsDeleted, 1); assert.match(result.errors[0].message, /unlink denied/);
  assert.equal(result.bytesFreed, p.jobs[0].bytes - [job.logFile, job.rawOutputFile, job.resultFile].reduce((sum, file) => sum + fs.statSync(file).size, 0));
  assert.equal(fs.existsSync(job.file), false); assert.ok(fs.existsSync(job.logFile));
});

test("automatic cleanup persists its report, serializes overlapping runs and waits 12 hours", async t => {
  const f = fixture(), id = randomUUID(); rollout(f, id);
  let release; const pending = new Promise(resolve => { release = resolve; });
  const first = runAutomaticRetention({ env: f.env, now: f.now, deleteThread: async () => { await pending; return {}; } });
  const concurrent = await runAutomaticRetention({ env: f.env, now: f.now, deleteThread: async () => assert.fail("concurrent") });
  assert.equal(concurrent.reason, "locked"); release();
  assert.equal((await first).threadsDeleted, 1);
  const file = path.join(f.home, "duet", "retention.json"), saved = JSON.parse(fs.readFileSync(file));
  assert.equal(saved.lastRunAt, new Date(f.now).toISOString()); assert.equal(saved.lastReport.threadsDeleted, 1);
  assert.equal((await runAutomaticRetention({ env: f.env, now: f.now + 12 * 3600000 - 1, deleteThread: async () => assert.fail("too early") })).reason, "interval");
  assert.equal((await runAutomaticRetention({ env: f.env, now: f.now + 12 * 3600000, deleteThread: async () => ({}) })).threadsDeleted, 1);

  // Reconciliation runs while throttled across workspaces via broker without submitting work, capped at 5 per pass.
  const g = fixture(), other = path.join(g.root, "other"); fs.mkdirSync(other);
  const stopped = { jobClass: "task", status: "interrupted", createdAt: g.recent, updatedAt: g.recent, completedAt: g.recent,
    leaseSec: 1800, leaseRenewedAt: Date.parse(g.recent), leaseExpiresAt: Date.parse(g.recent) + 1800000,
    turnId: "old-turn", result: { status: 1, turnEnded: false, interruptionConfirmed: false } };
  const put = (jobId, patch = {}, cwd = g.cwd) => seedJob(g, jobId, { ...stopped, workspaceRoot: cwd, request: { cwd }, ...patch }, cwd);
  const stale = Array.from({ length: 6 }, (_, i) => put(`stale-${i}`, {}, i === 5 ? other : g.cwd));
  fs.rmdirSync(other);
  const protectedJobs = [put("young", { updatedAt: new Date(g.now - 5 * 60000).toISOString() }), put("alive", { pid: process.pid }), put("active", { status: "running" })];
  const originals = protectedJobs.map(job => fs.readFileSync(job.file, "utf8"));
  if (!await requireLocalSockets(t)) return;
  const threads = new Map(stale.map(job => [job.threadId, { id: job.threadId, cwd: job.workspaceRoot,
    turns: [{ id: job.turnId, status: "interrupted", items: [], completedAt: Date.parse(g.recent) / 1000 }] }]));
  const broker = await startMockBroker(g, message => message.method === "thread/read"
    ? { result: { thread: threads.get(message.params?.threadId) ?? null } }
    : { result: {} });
  try {
    json(path.join(g.home, "duet", "retention.json"), { lastRunAt: new Date(g.now).toISOString(), lastReport: {} });
    const pass = await runAutomaticRetention({ cwd: g.cwd, env: g.env, now: g.now, broker: { endpoint: broker.endpoint } });
    assert.equal(pass.reason, "interval"); assert.equal(pass.reconciliationAttempts, 5); assert.equal(pass.jobsReconciled, 5);
    const next = await runAutomaticRetention({ cwd: g.cwd, env: g.env, now: g.now, broker: { endpoint: broker.endpoint } });
    assert.equal(next.jobsReconciled, 1);
    for (const job of stale) {
      const recovered = JSON.parse(fs.readFileSync(job.file));
      assert.equal(recovered.recovered, true); assert.equal(recovered.result.interruptionConfirmed, true);
      assert.equal(recovered.recovery.turnId, job.turnId);
    }
    assert.deepEqual(protectedJobs.map(job => fs.readFileSync(job.file, "utf8")), originals);
    assert.equal(broker.calls.filter(call => call.method === "thread/read").length, 6);
    assert.equal(broker.calls.some(call => call.method === "turn/start"), false);
  } finally { await broker.close(); }

  // Expired deadline stops reconciliation immediately without altering the job record.
  const boundedJob = put("bounded");
  const beforeBounded = fs.readFileSync(boundedJob.file, "utf8");
  assert.equal(await withEnv(g.env, () => reconcileAutomaticTask(boundedJob.file, g.now, Date.now() - 1)), false);
  assert.equal(fs.readFileSync(boundedJob.file, "utf8"), beforeBounded);

  // Reaching an explicit deadline aborts and closes even an uninitialized client.
  let fireTimeout, closed = 0, aborted = false;
  const realSetTimeout = globalThis.setTimeout, realClearTimeout = globalThis.clearTimeout;
  const timeoutMock = t.mock.method(globalThis, "setTimeout", (fn, ms, ...args) => {
    if (!fireTimeout) { fireTimeout = fn; return { fake: true }; }
    return realSetTimeout(fn, ms, ...args);
  });
  const clearMock = t.mock.method(globalThis, "clearTimeout", handle => { if (!handle?.fake) realClearTimeout(handle); });
  const connectMock = t.mock.method(CodexAppServerClient, "connect", (_cwd, opts) => new Promise((_resolve, reject) => {
    const candidate = { close: async () => { closed++; reject(new Error("closed at deadline")); } };
    opts.onClient?.(candidate);
    opts.signal?.addEventListener("abort", () => { aborted = true; });
    fireTimeout();
  }));
  try {
    await assert.rejects(() => readAppServerTurn(g.cwd, { threadId: "thr_hung", turnId: "turn_hung" }, { env: g.env, deadline: Date.now() + 60000 }), /closed at deadline/);
    assert.equal(aborted, true);
    assert.ok(closed >= 1);
  } finally { timeoutMock.mock.restore(); clearMock.mock.restore(); connectMock.mock.restore(); }
});

test("retention removes deleted-job markers and bounded maintenance removes only safe orphan markers", async () => {
  const f = fixture(), expired = seedJob(f, "expired"), retained = seedJob(f, "retained", { completedAt: f.recent });
  const mark = (session, id, file) => {
    const target = path.join(resolveSessionMarkersRoot(f.env), session, `${id}.json`);
    json(target, { v: 1, jobId: id, jobFile: file }); return target;
  };
  const expiredMarkers = [mark("first", expired.id, expired.file), mark("second", expired.id, expired.file)];
  const existing = mark("first", retained.id, retained.file);
  const preview = plan(f);
  assert.deepEqual(preview.markers.map(item => item.path).sort(), expiredMarkers.sort());
  const applied = await applyRetention(preview);
  assert.equal(applied.jobsDeleted, 1); assert.equal(applied.markersDeleted, 2);
  for (const file of expiredMarkers) assert.equal(fs.existsSync(file), false);
  assert.ok(fs.existsSync(existing));

  const orphan = mark("first", "pruned", path.join(retained.workspace, "jobs", "pruned.json"));
  const linked = path.join(path.dirname(retained.workspace), "linked"); fs.symlinkSync(retained.workspace, linked);
  const unsafe = mark("first", "unsafe", path.join(linked, "jobs", "unsafe.json"));
  const foreign = mark("first", "foreign", path.join(f.root, "jobs", "foreign.json"));
  json(path.join(f.home, "duet", "retention.json"), { lastRunAt: new Date(f.now).toISOString(), lastReport: {} });
  const result = await runAutomaticRetention({ env: f.env, now: f.now });
  assert.equal(result.reason, "interval"); assert.equal(result.markersDeleted, 1);
  assert.equal(fs.existsSync(orphan), false);
  for (const file of [existing, unsafe, foreign]) assert.ok(fs.existsSync(file));

  // Paginates 100 markers per pass and wraps around via maintenance.json cursor.
  const h = fixture(), root = resolveSessionMarkersRoot(h.env), held = [];
  const anchor = seedJob(h, "anchor", { completedAt: h.recent });
  for (let i = 0; i < 101; i++) {
    const id = `retained-${String(i).padStart(3, "0")}`, jobFile = path.join(anchor.workspace, "jobs", `${id}.json`);
    json(jobFile, { id, status: "completed", completedAt: h.recent });
    const file = path.join(root, "a", `${id}.json`);
    json(file, { v: 1, jobId: id, jobFile }); held.push(file);
  }
  const starved = path.join(root, "a-old", "orphan.json");
  json(starved, { v: 1, jobId: "orphan", jobFile: path.join(resolveStateDir(h.cwd, h.env), "jobs", "orphan.json") });
  json(path.join(h.home, "duet", "retention.json"), { lastRunAt: new Date(h.now).toISOString(), lastReport: {} });
  const maintenance = path.join(h.home, "duet", "maintenance.json");
  json(maintenance, { markerCursor: held[0] });
  const first = await runAutomaticRetention({ env: h.env, now: h.now });
  assert.equal(first.markersDeleted, 0); assert.ok(fs.existsSync(starved));
  assert.equal(JSON.parse(fs.readFileSync(maintenance)).markerCursor, held.at(-1));
  const second = await runAutomaticRetention({ env: h.env, now: h.now });
  assert.equal(second.markersDeleted, 1); assert.equal(fs.existsSync(starved), false);
  assert.equal(JSON.parse(fs.readFileSync(maintenance)).markerCursor, held[98]);

  // Old markers survive an active job and a reactivation between plan and apply.
  const r = fixture(), activeJob = seedJob(r, "reactivate", { sessionId: "owner", workspaceRoot: r.cwd, status: "running" });
  withEnv(r.env, () => writeSessionMarker(activeJob));
  const activeMarker = path.join(resolveSessionMarkersRoot(r.env), "owner", `${activeJob.id}.json`);
  fs.utimesSync(activeMarker, new Date(r.old), new Date(r.old));
  assert.deepEqual(plan(r).markers, []);
  const doneRec = { ...JSON.parse(fs.readFileSync(activeJob.file, "utf8")), status: "completed", completedAt: r.old, updatedAt: r.old };
  json(activeJob.file, doneRec); json(activeJob.indexFile, { version: 1, config: {}, jobs: [doneRec] });
  const reactivatePreview = plan(r);
  assert.deepEqual(reactivatePreview.markers.map(item => item.path), [activeMarker]);
  const liveRec = { ...doneRec, status: "running" };
  json(activeJob.file, liveRec); json(activeJob.indexFile, { version: 1, config: {}, jobs: [liveRec] });
  assert.equal((await applyRetention(reactivatePreview)).markersDeleted, 0);
  assert.ok(fs.existsSync(activeMarker));
});

test("cleanup dry-run is read-only, apply uses its candidates and ignores automatic throttling", async () => {
  const f = fixture(), old = seedJob(f, "old"), recent = seedJob(f, "recent", { completedAt: f.recent }); marker(f, "old.json");
  json(path.join(f.home, "duet", "retention.json"), { lastRunAt: new Date(f.now).toISOString(), lastReport: {} });
  const before = fs.readFileSync(old.indexFile, "utf8"), p = cliResult(f, "--dry-run", "--json");
  assert.equal(p.jobs.length, 1); assert.equal(p.markers.length, 1); assert.equal(p.threads.length, 0);
  assert.equal(fs.readFileSync(old.indexFile, "utf8"), before); assert.ok(old.files.every(file => fs.existsSync(file)));
  assert.equal(fs.existsSync(path.join(old.workspace, "broker.json")), false);
  const result = cliResult(f, "--json");
  assert.equal(result.jobsDeleted, p.jobs.length); assert.equal(result.markersDeleted, p.markers.length);
  assert.ok(recent.files.every(file => fs.existsSync(file))); assert.ok(old.files.every(file => !fs.existsSync(file)));

  const g = fixture(), stateRoot = path.dirname(resolveStateDir(g.cwd, g.env));
  const age = directory => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) age(file);
      else if (!entry.isSymbolicLink()) fs.utimesSync(file, new Date(g.old), new Date(g.old));
    }
    fs.utimesSync(directory, new Date(g.old), new Date(g.old));
  };
  const leftover = (name, record = { id: "old", status: "completed" }) => {
    const cwd = path.join(g.root, name); fs.mkdirSync(cwd);
    const directory = resolveStateDir(cwd, g.env);
    json(path.join(directory, "jobs", "old.json"), record);
    fs.writeFileSync(path.join(directory, "jobs", "broken.json"), "{broken");
    age(directory);
    return directory;
  };
  const safe = leftover("safe"), deadLock = leftover("dead-lock"), changed = leftover("changed");
  const activeTree = leftover("active", { id: "old", status: "running" });
  const foreignArtifact = leftover("foreign-artifact"), pendingWrite = leftover("pending-write");
  fs.mkdirSync(path.join(deadLock, ".state-lock")); fs.writeFileSync(path.join(deadLock, ".state-lock", "owner-2147483647-00000000-0000-0000-0000-000000000000"), ""); age(deadLock);
  fs.writeFileSync(path.join(foreignArtifact, "jobs", "data.db"), "foreign data"); age(foreignArtifact);
  fs.writeFileSync(path.join(pendingWrite, "jobs", `.old.json.${process.pid}.${randomUUID()}.tmp`), "temporary"); age(pendingWrite);
  const preview = plan(g);
  assert.deepEqual(preview.inertWorkspaces.map(item => item.workspace).sort(), [safe, deadLock, changed].sort());
  assert.ok(preview.workspacesRetained.some(item => item.workspace === activeTree));
  assert.ok(preview.workspacesRetained.some(item => item.workspace === foreignArtifact && item.reason === "unknown-content"));
  assert.ok(preview.workspacesRetained.some(item => item.workspace === pendingWrite && item.reason === "pending-write"));
  json(path.join(changed, "jobs", "old.json"), { id: "old", status: "running" });
  const applied = await applyRetention(preview);
  assert.equal(applied.inertWorkspaces.length, 2); assert.deepEqual(applied.errors, []);
  assert.ok(applied.workspacesRetained.some(item => item.workspace === changed));

  // Inventory exemption uses a fixed 24-hour age, independent of retention days.
  const h = fixture(), workspace = resolveStateDir(h.cwd, h.env), thread = randomUUID();
  json(path.join(workspace, "jobs", "victim.json"), { turnId: "unique" });
  json(path.join(workspace, ".legacy-migration.json"), { pending: [] }); age(workspace);
  rollout(h, thread);
  const inventory = () => withEnv(h.env, () => recordedThreadJobs("unique"));
  assert.equal(inventory().complete, true);
  const deleted = [], inertReport = await applyRetention(plan(h), { deleteThread: async id => { deleted.push(id); return {}; } });
  assert.equal(inertReport.threadsDeleted, 1); assert.deepEqual(deleted, [thread]);
  fs.utimesSync(path.join(workspace, "jobs", "victim.json"), new Date(), new Date());
  assert.equal(inventory().complete, false);
  fs.utimesSync(path.join(workspace, "jobs", "victim.json"), new Date(h.now - 2 * DAY), new Date(h.now - 2 * DAY));
  assert.equal(inventory().complete, true); assert.equal(plan(h).inertWorkspaces.length, 0);
});

test("prewarm runs retention against a ready broker and leaves rollout intact on unsupported RPC", async t => {
  if (!await requireLocalSockets(t)) return;
  const f = fixture(), job = seedJob(f, "old"), file = rollout(f, job.threadId); marker(f, "old.json");
  const broker = await startMockBroker(f, message => ({ error: { code: -32601, message: `Unsupported method: ${message.method}` } }));
  json(path.join(job.workspace, "broker.json"), { endpoint: broker.endpoint, pid: process.pid, runtimeIdentity: resolveCodexRuntimeIdentity(f.env) });
  try {
    const exit = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [hook, "prewarm", f.cwd], { cwd: f.cwd, env: f.env, stdio: ["ignore", "pipe", "pipe"] });
      let stderr = ""; child.stderr.on("data", chunk => { stderr += chunk; });
      child.on("error", reject); child.on("close", status => resolve({ status, stderr }));
    });
    assert.equal(exit.status, 0, exit.stderr);
  } finally { await broker.close(); }
  const report = JSON.parse(fs.readFileSync(path.join(f.home, "duet", "retention.json"))).lastReport;
  assert.equal(report.jobsDeleted, 1); assert.equal(report.markersDeleted, 1); assert.equal(report.threadsSkipped, 1);
  assert.equal(report.errors.length, 1); assert.ok(fs.existsSync(file));
  assert.equal(fs.existsSync(path.join(f.root, "fake-codex-state.json")), false, "prewarm reuses the ready broker without spawning Codex");
});

test("broker deletion uses thread/delete and never falls back to a private runtime", async t => {
  if (!await requireLocalSockets(t)) return;
  const f = fixture(), id = randomUUID(), file = rollout(f, id);
  const broker = await startMockBroker(f, () => ({ result: {} }));
  try {
    const report = await applyRetentionWithBroker(plan(f), { cwd: f.cwd, env: f.env, broker: { endpoint: broker.endpoint } });
    assert.equal(report.threadsDeleted, 1, JSON.stringify(report.errors));
    assert.deepEqual(broker.calls.find(call => call.method === "thread/delete").params, { threadId: id });
    assert.ok(fs.existsSync(file));
  } finally { await broker.close(); }
  const disconnected = await applyRetentionWithBroker(plan(f), { cwd: f.cwd, env: f.env, broker: { endpoint: broker.endpoint } });
  assert.equal(disconnected.threadsSkipped, 1); assert.match(disconnected.errors[0].message, /private startup refused/);
  assert.equal(fs.existsSync(path.join(f.root, "fake-codex-state.json")), false);
});

function legacyFixture(t) {
  const f = fixture();
  f.env.CLAUDE_PLUGIN_DATA = path.join(f.root, "data");
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }));
  const dir = resolveStateDir(f.cwd, f.env);
  const legacy = path.join(f.env.CLAUDE_PLUGIN_DATA, "state", path.basename(dir));
  const completed = (id, extra = {}) => ({
    id, status: "completed", jobClass: "task", threadId: "shared", turnId: "turn",
    updatedAt: f.old, completedAt: f.old, result: { turnEnded: true }, ...extra
  });
  const seed = (targetDir, records) => {
    for (const job of records) json(path.join(targetDir, "jobs", `${job.id}.json`), job);
    json(path.join(targetDir, "state.json"), { jobs: records.map(({ result, ...entry }) => entry) });
  };
  const addRollout = () => { const id = randomUUID(); rollout(f, id); return id; };
  return { ...f, dir, legacy, marker: path.join(dir, ".legacy-migration.json"),
    file: id => path.join(dir, "jobs", `${id}.json`), completed, seed, addRollout };
}

test("unvisited, pending-only and post-plan legacy sources protect destination jobs and rollouts", async t => {
  const f = legacyFixture(t), references = [f.addRollout(), f.addRollout()], free = f.addRollout();
  const before = plan(f);
  f.seed(f.legacy, [f.completed("task-old-a", { threadId: references[0], sourceThreadId: references[1] })]);
  assert.deepEqual(plan(f).threads.map(item => item.threadId), [free]);
  const deleted = [];
  const applied = await applyRetention(before, { deleteThread: async id => { deleted.push(id); } });
  assert.deepEqual(deleted, [free]); assert.equal(applied.threadsSkipped, 2);
  fs.writeFileSync(path.join(f.legacy, "state.json"), "{");
  assert.equal(plan(f).threads.length, 0);

  const g = legacyFixture(t);
  g.addRollout();
  const gBefore = plan(g);
  json(g.marker, { version: 1, sources: {}, pending: [{ id: "task-old-a", stateDir: g.legacy }] });
  assert.deepEqual(plan(g).threads, []);
  const gCalls = [];
  await applyRetention(gBefore, { deleteThread: async id => { gCalls.push(id); } });
  assert.deepEqual(gCalls, []);

  const h = legacyFixture(t), job = f.completed("task-old-a", { threadId: h.addRollout() });
  h.seed(h.dir, [job]);
  const hBefore = plan(h); assert.equal(hBefore.jobs.length, 1);
  h.seed(h.legacy, [{ ...job, status: "running", pid: process.pid }]);
  assert.equal(plan(h).jobs.length, 0);
  const hCalls = [];
  const report = await applyRetention(hBefore, { deleteThread: async id => { hCalls.push(id); } });
  assert.equal(report.jobsDeleted, 0); assert.deepEqual(hCalls, []);
  assert.deepEqual(JSON.parse(fs.readFileSync(h.file(job.id), "utf8")), job);
});

test("settling pending live legacy work refreshes its source fingerprint so old rollouts expire", async t => {
  const g = legacyFixture(t), pendingThread = g.addRollout();
  g.seed(g.legacy, [g.completed("task-old-b", { threadId: pendingThread, status: "running", pid: process.pid })]);
  withEnv(g.env, () => listJobs(g.cwd));
  assert.deepEqual(plan(g).threads, []);
  g.seed(g.legacy, [g.completed("task-old-b", { threadId: pendingThread, status: "completed", pid: null, updatedAt: g.old })]);
  const realNow = Date.now;
  const clock = t.mock.method(Date, "now", () => realNow() + 2000);
  try { withEnv(g.env, () => listJobs(g.cwd)); } finally { clock.mock.restore(); }
  assert.deepEqual(JSON.parse(fs.readFileSync(g.marker, "utf8")).pending, []);
  const settledPreview = plan(g);
  assert.deepEqual(settledPreview.errors, []);
  assert.deepEqual(settledPreview.threads.map(item => item.threadId), [pendingThread]);
  const settledDeleted = [];
  const settledReport = await applyRetention(settledPreview, { deleteThread: async id => { settledDeleted.push(id); } });
  assert.deepEqual(settledDeleted, [pendingThread]); assert.equal(settledReport.threadsDeleted, 1);
});

test("fingerprinted imported-zero markers fail closed on divergence, corruption and same-mtime tamper", t => {
  const g = legacyFixture(t), gThread = g.addRollout(), dest = g.completed("task-old-c", { threadId: gThread });
  g.seed(g.dir, [dest]); g.seed(g.legacy, []);
  withEnv(g.env, () => listJobs(g.cwd));
  assert.equal(JSON.parse(fs.readFileSync(g.marker, "utf8")).sources[g.legacy].imported, 0);
  assert.equal(plan(g).jobs.length, 1);
  g.seed(g.legacy, [g.completed("task-late", { threadId: gThread })]);
  const diverged = plan(g);
  assert.equal(diverged.jobs.length, 0); assert.deepEqual(diverged.threads, []);
  assert.ok(diverged.errors.some(error => error.workspace === g.dir));
  fs.writeFileSync(path.join(g.legacy, "state.json"), "{");
  const unreadable = plan(g);
  assert.equal(unreadable.jobs.length, 0); assert.deepEqual(unreadable.threads, []); assert.ok(unreadable.errors.length);
  assert.ok(fs.existsSync(g.file(dest.id)));

  const h = legacyFixture(t), hThread = h.addRollout(), hJob = h.completed("task-old-d", { threadId: hThread });
  h.seed(h.legacy, [hJob]);
  withEnv(h.env, () => listJobs(h.cwd));
  const legacyJobFile = path.join(h.legacy, "jobs", `${hJob.id}.json`);
  const stat = fs.statSync(legacyJobFile);
  json(legacyJobFile, { ...hJob, summary: "tampered-same-mtime" });
  fs.utimesSync(legacyJobFile, stat.atime, stat.mtime);
  const tampered = plan(h);
  assert.equal(tampered.jobs.length, 0); assert.deepEqual(tampered.threads, []);
  assert.ok(tampered.errors.some(error => error.workspace === h.dir));
});

test("inferred needs_input and blocked reports survive retention until an observed turn end", async t => {
  const f = legacyFixture(t);
  const jobs = ["needs_input", "blocked"].flatMap(status => [false, true].map(turnEnded =>
    f.completed(`${status}-${turnEnded}`, { status, result: { inferredCompletion: true, turnEnded } })));
  jobs.push(f.completed("no-handle", { status: "blocked", turnId: null, result: { inferredCompletion: true, turnEnded: false } }));
  f.seed(f.dir, jobs);
  const report = await applyRetention(plan(f));
  assert.deepEqual(report.errors, []);
  assert.deepEqual(jobs.filter(job => fs.existsSync(f.file(job.id))).map(job => job.id), ["needs_input-false", "blocked-false", "no-handle"]);
});

test("damaged retention and maintenance metadata survives a successful restart", async t => {
  const f = legacyFixture(t), directory = path.join(f.home, "duet");
  fs.mkdirSync(directory, { recursive: true });
  for (const file of ["retention.json", "maintenance.json"]) fs.writeFileSync(path.join(directory, file), "{broken");
  const first = await runAutomaticRetention({ env: f.env, now: f.now, broker: null });
  assert.deepEqual(first.errors, []);
  const next = await runAutomaticRetention({ env: f.env, now: f.now, broker: null });
  assert.equal(next.reason, "interval");
  for (const file of ["retention.json", "maintenance.json"]) {
    const diagnostic = fs.readdirSync(directory).filter(name => name.startsWith(`${file}.unreadable-`));
    assert.equal(diagnostic.length, 1);
    assert.equal(fs.readFileSync(path.join(directory, diagnostic[0]), "utf8"), "{broken");
    assert.ok(JSON.parse(fs.readFileSync(path.join(directory, file), "utf8")));
  }
});

test("marker cleanup consults an index-only active job and retains malformed or future payloads", async t => {
  const f = legacyFixture(t), markerRoot = resolveSessionMarkersRoot(f.env), activeMarker = path.join(markerRoot, "owner", "a.json");
  const job = f.completed("a", { status: "running", sessionId: "owner", workspaceRoot: f.cwd });
  fs.mkdirSync(path.join(f.dir, "jobs"), { recursive: true });
  json(path.join(f.dir, "state.json"), { version: 1, jobs: [{ ...job, result: undefined }] });
  json(activeMarker, { v: 1, jobId: job.id, jobFile: f.file(job.id) });
  const malformed = path.join(markerRoot, "owner", "malformed.json");
  const futureVersion = path.join(markerRoot, "owner", "future.json");
  const prunedOrphan = path.join(markerRoot, "owner", "pruned.json");
  json(malformed, { jobId: "../escape" });
  json(futureVersion, { v: 2, jobId: "future", jobFile: f.file("future") });
  json(prunedOrphan, { v: 1, jobId: "pruned", jobFile: f.file("pruned") });
  for (const file of [activeMarker, malformed, futureVersion, prunedOrphan]) fs.utimesSync(file, new Date(f.old), new Date(f.old));
  assert.deepEqual(plan(f).markers.map(item => item.path), [prunedOrphan]);
  const auto = await runAutomaticRetention({ env: f.env, now: f.now });
  assert.equal(auto.markersDeleted, 1);
  assert.equal(fs.existsSync(prunedOrphan), false);
  for (const keep of [activeMarker, malformed, futureVersion]) assert.ok(fs.existsSync(keep));

  const corruptOrphan = path.join(markerRoot, "owner", "corrupt.json");
  json(corruptOrphan, { v: 1, jobId: "corrupt", jobFile: f.file("corrupt") });
  fs.utimesSync(corruptOrphan, new Date(f.old), new Date(f.old));
  fs.writeFileSync(path.join(f.dir, "state.json"), "{broken");
  assert.deepEqual(plan(f).markers, []);
  fs.unlinkSync(path.join(f.dir, "state.json"));
  assert.deepEqual(plan(f).markers, []);
});

test("only validated terminal steering receipts permit indexless exemption", t => {
  const f = legacyFixture(t), inbox = f.file("a").replace(/\.json$/, ".steering.json");
  json(f.file("a"), f.completed("a"));
  const inspect = () => inertIndexlessWorkspace(f.dir, { cutoffMs: Date.now() + 60000 }).reason;
  const receipt = status => ({ version: 1, deliveries: [{ deliveryId: "test", status }] });
  json(inbox, receipt("applied")); assert.equal(inspect(), null);
  for (const status of ["queued", "submitting", "unrecognized"]) { json(inbox, receipt(status)); assert.ok(inspect()); }
  json(inbox, { version: 2, deliveries: [] }); assert.ok(inspect());
  json(inbox, receipt("applied")); fs.mkdirSync(`${inbox}.lock`); assert.ok(inspect());
});

test("indexless workspaces with unknown entries make inventory incomplete while clean empty workspaces do not", t => {
  const f = legacyFixture(t), jobs = path.join(f.dir, "jobs");
  f.addRollout();
  fs.mkdirSync(jobs, { recursive: true }); fs.writeFileSync(path.join(jobs, "unrecognized.bin"), "foreign");
  for (const target of [path.join(jobs, "unrecognized.bin"), jobs, f.dir]) fs.utimesSync(target, new Date(f.old), new Date(f.old));
  const preview = plan(f);
  assert.ok(preview.workspacesRetained.some(item => item.workspace === f.dir && item.reason === "unknown-content"));
  assert.equal(preview.inertWorkspaces.some(item => item.workspace === f.dir), false);
  assert.deepEqual(preview.threads, []);

  const h = legacyFixture(t), hThread = h.addRollout();
  withEnv(h.env, () => listJobs(h.cwd));
  const cleanEmpty = plan(h);
  assert.deepEqual(cleanEmpty.workspacesRetained, []);
  assert.deepEqual(cleanEmpty.threads.map(item => item.threadId), [hThread]);
});
