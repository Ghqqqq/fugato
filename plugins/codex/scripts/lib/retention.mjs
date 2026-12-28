import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { isDeepStrictEqual } from "node:util";
import { readBookkeeping } from "./fs.mjs";
import { resolveIsolatedCodexHome } from "./codex-home.mjs";
import { deadOwnerWait, resolveStateRoot, resolveStateDirForRoot, removeJobsFromState, retireEndedSlots, isTerminalStatus, journalFinishPending, legacyStateSources, legacySourceFingerprint, trustedLegacyPath, validMigrationMarker, unresolvedTask, withJournalLock } from "./state.mjs";
import { spawnOwned } from "./process.mjs";
import { inertIndexlessWorkspace, WORKSPACE_KEY_PATTERN } from "./indexless-state.mjs";
import { resolveSessionMarkersRoot, markerJobProtected, pendingMarkerJob, planSessionMarkers, pruneSessionMarkers } from "./session-markers.mjs";
import { pruneCrewIndex, removeCrewJob } from "./crew-index.mjs";
import { planRuns, pruneRuns, showRun, RUN_SESSIONS_DIR } from "./run-journal.mjs";
import { CodexAppServerClient } from "./app-server.mjs";
import { acquireBrokerLock, ensureBrokerSession, retireDeadBroker } from "./broker-lifecycle.mjs";
import { CLAUDE_MEMORY_DIR, planClaudeSnapshots, pruneClaudeSnapshots } from "./claude-memory.mjs";
import { planClaudeImports, resolveClaudeConfigRoot, sweepClaudeImports } from "./claude-session-transfer.mjs";
import { planAgentNames, pruneAgentNames } from "./agent-names.mjs";
import { memberWorkspaceStatus } from "./roundtable-workspaces.mjs";
import { loadStoredRoom } from "./forum.mjs";

const DAY = 86400000;
const INTERVAL = 12 * 60 * 60 * 1000;
const RECONCILE_LIMIT = 5;
const MAINTENANCE_BUDGET_MS = 5000;
const WORKSPACE_SCAN_LIMIT = 256;
const LOST_TURN_GRACE_MS = 30 * 60 * 1000;
const LEASE_MARGIN_MS = 60 * 1000;
const ADMISSION_LOCK_GRACE_MS = 60 * 1000;
const ROOM_LOCK_TIMEOUT_MS = 200;
const GIT_TIMEOUT_MS = 10000;
const CONTEXT = Symbol("retentionContext");
const active = job => ["queued", "running"].includes(job.status);
const safeId = id => typeof id === "string" && /^[A-Za-z0-9_-]+$/.test(id);
const ROOM_ID_PATTERN = /^rt-[a-z0-9]+-[a-z0-9-]+$/;
const LOCK_OWNER_PATTERN = /^owner-(\d+)-[a-f0-9-]+$/;
const ADMISSION_LOCK_PATTERN = /^[^.].*\.lock$/;
const ADMISSION_CANDIDATE_PATTERN = /^([^.].*\.lock)\.(owner-(\d+)-[a-f0-9-]+)$/;
const APPROVAL_JOB_ID_PATTERN = /^[A-Za-z0-9_-]{1,120}$/;
const APPROVAL_FILE_PATTERN = /^[0-9a-f]{64}\.txt$/;
const errorEntry = (scope, error) => ({ ...scope, message: error instanceof Error ? error.message : String(error) });
const RETAIN_ARTIFACT_PATHS = "RETAIN_ARTIFACT_PATHS";
const artifactPathRetention = () => Object.assign(new Error("Noncanonical artifact paths; retaining job."), { code: RETAIN_ARTIFACT_PATHS });
function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code !== "ESRCH"; }
}
function deadPid(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return false; } catch (error) { return error.code === "ESRCH"; }
}
function integer(value) {
  if (!["string", "number"].includes(typeof value) || String(value).trim() === "") return null;
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : null;
}
function retentionPolicy(env, override) {
  const warnings = [];
  let requested = integer(override), source = "--days";
  if (override !== undefined && requested === null) throw new Error("--days must be an integer.");
  if (override === undefined) {
    requested = integer(env.CODEX_COMPANION_RETENTION_DAYS);
    source = "CODEX_COMPANION_RETENTION_DAYS";
    if (env.CODEX_COMPANION_RETENTION_DAYS !== undefined && requested === null) warnings.push("Invalid CODEX_COMPANION_RETENTION_DAYS; using Claude settings or 30 days.");
    if (requested === null) {
      source = "cleanupPeriodDays";
      const settings = path.join(resolveClaudeConfigRoot(env), "settings.json");
      try {
        const value = JSON.parse(fs.readFileSync(settings, "utf8")).cleanupPeriodDays;
        requested = integer(value);
        if (value !== undefined && requested === null) warnings.push("Invalid cleanupPeriodDays; using 30 days.");
      } catch (error) { if (error.code !== "ENOENT") warnings.push(`Cannot read Claude retention settings; using 30 days: ${error.message}`); }
    }
    if (requested === null) { requested = 30; source = "default"; }
  }
  if (requested < 1) warnings.push(`${source} was ${requested}; clamped to 1 day.`);
  return { days: Math.max(1, requested), source, warnings };
}
export function resolveRetentionDays(env = process.env) {
  return retentionPolicy(env).days;
}

function realDirectory(directory) {
  if (!fs.lstatSync(directory).isDirectory() || fs.realpathSync(directory) !== directory) throw new Error(`Unsafe directory (symlink or not a directory): ${directory}`);
}
function regularStat(file) {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile()) throw new Error(`Not a regular file: ${file}`);
    return stat;
  } catch (error) { if (error.code === "ENOENT") return null; throw error; }
}
function readJson(file, cache = null) {
  const before = regularStat(file);
  if (!before) { cache?.delete(file); return null; }
  const cached = cache?.get(file);
  if (cached && cached.stat.ino === before.ino && cached.stat.mtimeMs === before.mtimeMs && cached.stat.size === before.size && cached.stat.ctimeMs === before.ctimeMs) return cached.value;
  cache?.delete(file);
  const value = JSON.parse(fs.readFileSync(file, "utf8"));
  const after = regularStat(file);
  if (!after || before.ino !== after.ino || before.mtimeMs !== after.mtimeMs || before.size !== after.size) throw new Error(`Record changed while reading: ${file}`);
  cache?.set(file, { stat: after, value });
  return value;
}

// Check every recorded activity time, not just completedAt: a renewed lease or
// a later owner must win over an old wrapper outcome. Missing/invalid history
// is not evidence that it is safe to reconcile automatically.
function staleTask(job, now, requireUnresolved = true) {
  if (!job || job.jobClass !== "task" || active(job) || (job.ownerAttached && !deadOwnerWait(job)) || alive(job.pid) || alive(job.launcherPid) || (requireUnresolved && !unresolvedTask(job))) return false;
  // ACP has no exact-turn recovery API. Exclude Google records from both
  // the bounded candidate scan and the child's final check before recovery.
  if ([job.backend, job.request?.backend, job.result?.backend].includes("antigravity")) return false;
  if (!job.threadId || !job.turnId || typeof job.workspaceRoot !== "string" || !path.isAbsolute(job.workspaceRoot)) return false;
  const times = [job.createdAt, job.startedAt, job.updatedAt, job.completedAt].filter(value => value != null).map(value => Date.parse(value));
  if (job.leaseRenewedAt != null) times.push(Number(job.leaseRenewedAt));
  const lease = Number(job.leaseSec ?? 1800) * 1000;
  if (!times.length || times.some(value => !Number.isFinite(value)) || !Number.isFinite(lease) || lease < 0) return false;
  if (now - Math.max(...times) < Math.max(LOST_TURN_GRACE_MS, lease + LEASE_MARGIN_MS)) return false;
  return job.leaseExpiresAt == null || (Number.isFinite(Number(job.leaseExpiresAt)) && now >= Number(job.leaseExpiresAt) + LEASE_MARGIN_MS);
}

// Run in a short-lived child with the requested isolated environment. This
// avoids changing the caller's process.env for the exact recovery machinery.
export async function reconcileAutomaticTask(file, now, deadline) {
  const workspace = path.dirname(path.dirname(file)), env = process.env;
  const read = () => {
    realDirectory(resolveStateRoot(env)); realDirectory(workspace); realDirectory(path.dirname(file));
    if (path.dirname(workspace) !== resolveStateRoot(env) || fs.existsSync(path.join(workspace, ".state-lock"))) return null;
    const job = readJson(file);
    if (!staleTask(job, now) || resolveStateDirForRoot(job.workspaceRoot, env) !== workspace || path.basename(file) !== `${job.id}.json`) return null;
    const index = readJson(path.join(workspace, "state.json"))?.jobs?.find(item => item.id === job.id);
    if (!index || !staleTask({ ...job, ...index, result: job.result }, now)) return null;
    artifactFiles(workspace, job); // Recovery writes artifacts; reject foreign paths.
    return job;
  };
  const job = read();
  if (!job || Date.now() >= deadline) return false;
  const { readAppServerTurn } = await import("./codex.mjs");
  const result = await readAppServerTurn(job.workspaceRoot, job, { env, deadline });
  // Unavailable/in-progress turns remain byte-for-byte unchanged. Do not let
  // failed observations repeatedly reset the age of an unresolved record.
  if (!result?.turnEnded || Date.now() >= deadline) return false;
  const latest = read();
  if (!latest || latest.threadId !== job.threadId || latest.turnId !== job.turnId) return false;
  const { reconcileLostTurn } = await import("../codex-companion.mjs");
  const recovered = await reconcileLostTurn(latest.workspaceRoot, latest, { turnResult: result });
  return recovered.recovery?.status === "recovered";
}

async function recoverInEnvironment(file, now, deadline, env) {
  const source = `import { reconcileAutomaticTask } from ${JSON.stringify(import.meta.url)};
    try { console.log(JSON.stringify(await reconcileAutomaticTask(...JSON.parse(process.argv[1])))); }
    catch { process.exitCode = 1; }`;
  const child = spawnOwned(process.execPath, ["--input-type=module", "-e", source, JSON.stringify([file, now, deadline - 1000])],
    { env, stdio: ["ignore", "pipe", "ignore"] });
  let output = "";
  child.stdout.on("data", chunk => { if (output.length < 100) output += chunk; });
  // The reader closes its owned client first. This final ceiling also bounds
  // synchronous state-lock contention after the RPC has finished.
  const timeout = setTimeout(() => child.kill("SIGKILL"), Math.max(1, deadline - Date.now()));
  try {
    return await new Promise(resolve => {
      child.once("error", () => resolve(false));
      child.once("close", code => resolve(code === 0 && output.trim() === "true"));
    });
  } finally { clearTimeout(timeout); }
}

function pruneMissingJobMarkers({ env, jobFiles = null, deadline = Infinity, limit = 100, after = "" }) {
  const report = { markersDeleted: 0, bytesFreed: 0, errors: [], cursor: after, complete: true, wrapped: false };
  const root = resolveSessionMarkersRoot(env);
  function* candidates() {
    try {
      realDirectory(root);
      // Include the separator so session order agrees with full-path cursors.
      const sessions = fs.readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name)
        .sort((a, b) => a + path.sep < b + path.sep ? -1 : a + path.sep > b + path.sep ? 1 : 0);
      // Rotate directories before opening them. Only the cursor directory
      // can straddle the wrap point, so save its prefix for the end.
      const cursorDir = path.dirname(after), prefix = [];
      const offset = Math.max(0, sessions.findIndex(name => {
        const dir = path.join(root, name);
        return dir === cursorDir || dir + path.sep > after;
      }));
      for (let i = 0; i < sessions.length; i++) {
        if (Date.now() >= deadline || scanned >= limit) return;
        const directory = path.join(root, sessions[(offset + i) % sessions.length]);
        try {
          realDirectory(directory);
          for (const name of fs.readdirSync(directory).sort()) {
            if (Date.now() >= deadline || scanned >= limit) return;
            if (!name.endsWith(".json")) continue;
            const file = path.join(directory, name);
            if (directory === cursorDir && file <= after) prefix.push(file);
            else yield file;
          }
        } catch (error) { report.errors.push(errorEntry({ path: directory }, error)); }
        // An empty folder can exhaust the slice. Count crossing the start
        // here too, but never count the deferred cursor-directory prefix.
        if (report.cursor === after || path.dirname(report.cursor) !== directory) {
          report.cursor = directory + path.sep;
          if (directory !== cursorDir && report.cursor <= after) report.wrapped = true;
        }
      }
      yield* prefix;
    } catch (error) { if (error.code !== "ENOENT") report.errors.push(errorEntry({ path: root }, error)); }
  }
  let scanned = 0;
  for (const candidate of candidates()) {
    if (Date.now() >= deadline || scanned >= limit) break;
    scanned++;
    if (candidate <= after) report.wrapped = true;
    report.cursor = candidate;
    try {
      if (!fs.lstatSync(candidate).isFile()) continue;
      const marker = readJson(candidate), file = marker?.jobFile;
      if (!marker || typeof marker !== "object" || Array.isArray(marker) || (marker.v !== undefined && marker.v !== 1) ||
          !safeId(marker.jobId) || typeof file !== "string" || !path.isAbsolute(file) || path.basename(candidate) !== `${marker.jobId}.json`) continue;
      if (jobFiles && !jobFiles.has(file)) continue;
      const jobs = path.dirname(file), workspace = path.dirname(jobs), root = resolveStateRoot(env);
      if (path.dirname(workspace) !== root || path.basename(jobs) !== "jobs" || path.basename(file) !== `${marker.jobId}.json`) continue;
      realDirectory(root); realDirectory(workspace); realDirectory(jobs);
      // A missing/unreadable state directory may be an unavailable mount, not
      // a pruned job. Listing also checks directory readability before unlink.
      fs.readdirSync(workspace); fs.readdirSync(jobs);
      if (fs.existsSync(path.join(workspace, ".state-lock")) || fs.lstatSync(file, { throwIfNoEntry: false })) continue;
      if (pendingMarkerJob(workspace, marker.jobId) || markerJobProtected(candidate, env)) continue;
      const stat = regularStat(candidate);
      if (!stat) continue;
      fs.unlinkSync(candidate);
      report.markersDeleted += 1; report.bytesFreed += stat.size;
    } catch (error) {
      if (error.code !== "ENOENT") report.errors.push(errorEntry({ path: candidate }, error));
    }
  }
  if (Date.now() >= deadline || scanned >= limit) report.complete = false;
  return report;
}

function pruneCrew(env, cutoff, after, deadline) {
  const root = resolveStateRoot(env);
  return pruneCrewIndex({ env, cutoff, after, deadline, removeIfGone(entry, remove) {
    const file = entry.jobFile;
    if (typeof file !== "string" || !path.isAbsolute(file)) return;
    const jobs = path.dirname(file), workspace = path.dirname(jobs);
    if (path.dirname(workspace) !== root || !WORKSPACE_KEY_PATTERN.test(path.basename(workspace)) ||
        file !== path.join(workspace, "jobs", entry.jobId + ".json")) return;
    realDirectory(root); realDirectory(workspace); realDirectory(jobs);
    if (fs.lstatSync(file, { throwIfNoEntry: false }) || fs.existsSync(path.join(workspace, ".state-lock"))) return;
    // A queued reservation can be index-only. Recheck both sources under
    // the existing workspace lock before removing just the derived file.
    withJournalLock(workspace, () => {
      const state = readJson(path.join(workspace, "state.json"));
      if (!Array.isArray(state?.jobs) || state.jobs.some(job => !safeId(job?.id) || job.id === entry.jobId) ||
          pendingMarkerJob(workspace, entry.jobId) || fs.lstatSync(file, { throwIfNoEntry: false })) return;
      remove();
    }, { lockTimeoutMs: 0 });
  } });
}

// Require the exact empty writer layout. In particular, an imported:0 source
// still carries history, and only the broker can retire its own pointer.
function emptyWorkspace(workspace, cutoff, sources, locked = false) {
  const dir = fs.lstatSync(workspace);
  if (!dir.isDirectory() || fs.realpathSync.native(workspace) !== workspace ||
      (!locked && dir.mtimeMs >= cutoff)) return null;
  const names = fs.readdirSync(workspace);
  if (!names.includes(".legacy-migration.json") || names.some(name =>
    !["jobs", "state.json", ".legacy-migration.json"].includes(name) && !(locked && name === ".state-lock"))) return null;
  if (sources.some(({ root, rule }) => trustedLegacyPath(path.join(root, path.basename(workspace)), "directory", rule, true))) return null;
  const identity = { dev: dir.dev, ino: dir.ino, files: {}, bytes: 0 };
  for (const name of names) {
    if (name === ".state-lock") continue;
    const file = path.join(workspace, name), stat = fs.lstatSync(file);
    if (stat.mtimeMs >= cutoff) return null;
    identity.files[name] = [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs];
    if (name === "jobs") {
      if (!stat.isDirectory() || fs.readdirSync(file).length) return null;
      continue;
    }
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 4096) return null;
    const value = readJson(file);
    if (name === "state.json") {
      if (!isDeepStrictEqual(value, { version: 1, config: { stopReviewGate: false }, jobs: [] }) &&
          !isDeepStrictEqual(value, { version: 1, config: {}, jobs: [] })) return null;
    } else if (!validMigrationMarker(workspace, value) || Object.keys(value.sources).length || value.pending.length ||
        Object.keys(value).some(key => !["version", "sources", "pending", "migratedAt"].includes(key)) ||
        (value.migratedAt != null && (typeof value.migratedAt !== "string" || !(Date.parse(value.migratedAt) < cutoff)))) return null;
    identity.bytes += stat.size;
  }
  return identity;
}

async function retireEmptyWorkspace(workspace, cutoff, sources, report, env) {
  const before = emptyWorkspace(workspace, cutoff, sources);
  if (!before) return;
  // Broker publication uses only the external lock. Keep it across both the
  // final layout check and rmdir, without queuing behind a starting broker.
  const release = await acquireBrokerLock(workspace, { env, timeoutMs: 0 });
  if (!release) return;
  try {
    // Acquiring .state-lock changes the parent mtime. Check the original age
    // before locking and compare the directory identity and every child inside.
    const removed = withJournalLock(workspace, () => {
      if (!isDeepStrictEqual(before, emptyWorkspace(workspace, cutoff, sources, true))) return false;
      if (before.files.jobs) fs.rmdirSync(path.join(workspace, "jobs"));
      if (before.files["state.json"]) fs.unlinkSync(path.join(workspace, "state.json"));
      fs.unlinkSync(path.join(workspace, ".legacy-migration.json"));
      return true;
    }, { lockTimeoutMs: 0 });
    if (!removed) return;
    report.bytesFreed += before.bytes;
    // The state lock lives inside the workspace. After release, a new writer's
    // candidate, lock or files all prevent this non-recursive removal.
    const current = fs.lstatSync(workspace);
    if (current.dev !== before.dev || current.ino !== before.ino) return;
    fs.rmdirSync(workspace);
    report.workspacesDeleted++;
  } finally { release(); }
}

async function maintainStaleJobs({ env, now, directory, broker }) {
  const deadline = Date.now() + MAINTENANCE_BUDGET_MS;
  // Reserve two seconds for exact-turn recovery, including child startup.
  const scanDeadline = deadline - 2000;
  const file = path.join(directory, "maintenance.json"), previous = readBookkeeping(file, value =>
    [value.markerCursor, value.crewCursor, value.workspaceCursor, value.retireCursor, value.jobCursor, value.resumeJobId].every(cursor => cursor === undefined || typeof cursor === "string") &&
    [value.markerScanAt, value.markersThrough, value.crewScanAt, value.crewThrough].every(at => at === undefined || Number.isFinite(at))) ?? {};
  const markers = pruneMissingJobMarkers({ env, deadline: Math.min(scanDeadline, Date.now() + 750), after: previous.markerCursor });
  // A marker beyond the current page still needs its readable jobs/ directory
  // to prove the job is gone. Only retire folders that predate a full sweep.
  let markerScanAt = previous.markerScanAt ?? (previous.markerCursor ? 0 : now);
  let markersThrough = previous.markersThrough ?? 0;
  if (markers.complete || markers.wrapped) {
    markersThrough = markers.complete ? now : markerScanAt;
    markerScanAt = now;
  }
  // The crew sweep needs the same evidence as the marker sweep. Its start
  // time covers only workspaces already empty before the first page.
  const crewAfter = previous.crewScanAt === undefined ? "" : previous.crewCursor;
  const crew = pruneCrew(env, now - resolveRetentionDays(env) * DAY, crewAfter, Math.min(scanDeadline, Date.now() + 750));
  let crewScanAt = crewAfter ? previous.crewScanAt : now;
  if (crew.failed) crewScanAt = 0; // Finish paging, but do not certify a sweep with a read or cleanup error.
  const crewThrough = crew.complete && crewScanAt ? crewScanAt : previous.crewThrough ?? 0;
  const report = { jobsReconciled: 0, reconciliationAttempts: 0, workspacesDeleted: 0, markersDeleted: markers.markersDeleted, bytesFreed: markers.bytesFreed, errors: markers.errors };
  const candidates = [];
  const root = resolveStateRoot(env);
  let workspaceCursor = previous.workspaceCursor ?? "", resumeJobId = previous.resumeJobId ?? "", retireCursor = previous.retireCursor ?? "";
  try {
    realDirectory(root);
    const names = fs.readdirSync(root, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && WORKSPACE_KEY_PATTERN.test(entry.name)).map(entry => entry.name).sort();
    // Retirement keeps its own cursor and time slice, so neither the empty
    // folders nor the job scan below can starve the other.
    const start = names.findIndex(name => name > retireCursor);
    const sources = legacyStateSources(env, true);
    const cutoff = Math.min(now - DAY, markersThrough, crewThrough), retireDeadline = Math.min(scanDeadline, Date.now() + 750);
    for (let i = 0; cutoff > 0 && i < Math.min(names.length, WORKSPACE_SCAN_LIMIT) && Date.now() < retireDeadline; i++) {
      retireCursor = names[(Math.max(start, 0) + i) % names.length];
      const workspace = path.join(root, retireCursor);
      try { await retireEmptyWorkspace(workspace, cutoff, sources, report, env); }
      catch (error) {
        if (!["ENOENT", "ENOTEMPTY", "EEXIST", "ERR_CODEX_STATE_BUSY"].includes(error.code) && !(error instanceof SyntaxError)) {
          report.errors.push(errorEntry({ workspace }, error));
        }
      }
    }
    // A missing, locked or empty workspace still advances the scan. Resume
    // within a large workspace if the budget ran out between private records.
    const offset = names.findIndex(name => name > workspaceCursor || (resumeJobId && name === workspaceCursor));
    scan: for (const name of names.slice(Math.max(0, offset))) {
      if (Date.now() >= scanDeadline) break;
      const workspace = path.join(root, name);
      workspaceCursor = name;
      resumeJobId = "";
      try {
        realDirectory(workspace);
        // Broker-only workspaces need no state.json or jobs directory.
        try {
          const session = readJson(path.join(workspace, "broker.json"));
          if (session) await retireDeadBroker(workspace, session, env, scanDeadline);
        } catch { /* An unreadable broker must not prevent job maintenance. */ }
        const state = readJson(path.join(workspace, "state.json"));
        if (!Array.isArray(state?.jobs) || !state.jobs.length) continue;
        if (fs.existsSync(path.join(workspace, ".state-lock")) || readJson(path.join(workspace, ".legacy-migration.json"))?.pending?.length) continue;
        realDirectory(path.join(workspace, "jobs"));
        const jobs = state.jobs.filter(index => safeId(index?.id)).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
        for (const index of jobs) {
          if (name === previous.workspaceCursor && previous.resumeJobId && index.id < previous.resumeJobId) continue;
          if (Date.now() >= scanDeadline || candidates.length >= RECONCILE_LIMIT) { resumeJobId = index.id; break scan; }
          if (!staleTask(index, now, false)) continue;
          const file = path.join(workspace, "jobs", `${index.id}.json`), record = readJson(file);
          if (staleTask(record, now) && staleTask({ ...record, ...index, result: record.result }, now)) candidates.push(file);
        }
      } catch { /* Locked, malformed or incomplete workspaces are not candidates. */ }
    }
  } catch (error) { if (error.code !== "ENOENT") report.errors.push(errorEntry({ scope: "reconciliation" }, error)); }
  let jobCursor = previous.jobCursor ?? "";
  for (const candidate of candidates) {
    if (deadline - Date.now() < 1500) {
      workspaceCursor = path.basename(path.dirname(path.dirname(candidate)));
      resumeJobId = path.basename(candidate, ".json");
      break;
    }
    jobCursor = candidate;
    report.reconciliationAttempts += 1;
    const recoveryEnv = broker?.endpoint ? { ...env, CODEX_COMPANION_APP_SERVER_ENDPOINT: broker.endpoint } : env;
    if (await recoverInEnvironment(candidate, now, deadline, recoveryEnv)) report.jobsReconciled += 1;
  }
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify({ workspaceCursor, resumeJobId, retireCursor, jobCursor,
      markerCursor: markers.cursor, markerScanAt, markersThrough, crewCursor: crew.cursor, crewScanAt, crewThrough }), { mode: 0o600, flag: "wx" });
    fs.renameSync(temporary, file);
  } finally { try { fs.unlinkSync(temporary); } catch { /* renamed */ } }
  return report;
}
function validateJob(job) {
  if (!job || !safeId(job.id) || typeof job.status !== "string" || !job.status ||
      [job.threadId, job.sourceThreadId].some(id => id != null && typeof id !== "string")) throw new Error("Invalid job record.");
}
function expired(job, cutoff, record = job, orphan = false) {
  const timestamp = Date.parse(job.completedAt ?? job.updatedAt);
  // Orphan files can precede index publication during startup. Requiring every
  // recorded start/update time to predate the (at least one day) age cutoff
  // keeps that window protected even when their stale status is still active.
  const oldOrphan = orphan && [job.createdAt, job.startedAt, job.updatedAt].filter(value => value != null)
    .every(value => Number.isFinite(Date.parse(value)) && Date.parse(value) < cutoff);
  return (isTerminalStatus(job.status) || (oldOrphan && active(job))) && !unresolvedTask({ ...job, ...record }) && Number.isFinite(timestamp) && timestamp < cutoff
    && (!job.ownerAttached || deadOwnerWait(job)) && !alive(job.pid);
}
const safeRunId = value => typeof value === "string" && /^[A-Za-z0-9_.:-]{1,128}$/.test(value) && ![".", ".."].includes(value);
function unrecordedFinish(job, env, runCache = null, cache = null) {
  if (!journalFinishPending(job)) return false;
  // Earlier writers may have committed the finish and its report, then
  // stopped before persisting the acknowledgement in the private record.
  try {
    if (!safeRunId(job.runId)) return true;
    const stateDir = job.runStateDir ?? resolveStateDirForRoot(job.workspaceRoot, env);
    const runDirectory = path.join(stateDir, "runs", job.runId);
    const journalFile = path.join(runDirectory, "journal.jsonl");
    const before = regularStat(journalFile);
    const cached = runCache?.get(runDirectory);
    let run;
    if (cached && ((before && cached.stat && cached.stat.ino === before.ino && cached.stat.mtimeMs === before.mtimeMs &&
        cached.stat.size === before.size && cached.stat.ctimeMs === before.ctimeMs) || (!before && cached.stat === null))) {
      run = cached.run;
    } else {
      runCache?.delete(runDirectory);
      try { run = showRun(job.workspaceRoot, job.sessionId, job.runId, env); }
      catch (error) { run = { __unreadable: error }; }
      const after = regularStat(journalFile);
      if ((!before && !after) || (before && after && before.ino === after.ino && before.mtimeMs === after.mtimeMs &&
          before.size === after.size && before.ctimeMs === after.ctimeMs)) {
        runCache?.set(runDirectory, { stat: after, run });
      }
    }
    if (run.__unreadable) return true;
    if (run.directory !== runDirectory) return true;
    const saved = run.jobs.find(item => item.jobId === job.id && item.workspaceRoot === job.workspaceRoot);
    if (saved?.status !== job.status || !saved.report || run.issues.some(issue => issue.jobId === job.id && issue.kind === "missing_artifact")) return true;
    return readJson(path.join(run.directory, saved.report), cache)?.status !== job.status;
  } catch { return true; }
}
function eligibleRecord(index, record, cutoff, env, runCache = null, cache = null) {
  if ([index, record].some(job => alive(job?.pid) || alive(job?.launcherPid))) return false;
  // A missing private record cannot establish that a queued/running launch
  // ended. Keep its remaining evidence unless the index proves quiescence.
  if (!record) return isTerminalStatus(index?.status)
    && !protectionReason(index) && expired(index, cutoff)
    && [index.createdAt, index.startedAt, index.updatedAt].filter(value => value != null)
      .every(value => Number.isFinite(Date.parse(value)) && Date.parse(value) < cutoff);
  const aged = index ? expired(index, cutoff, record) && expired(record, cutoff) : expired(record, cutoff, record, true);
  if (!aged || unrecordedFinish(record, env, runCache, cache)) return false;
  if (index?.runId === record.runId && index?.runStateDir === record.runStateDir && index?.status === record.status) return true;
  return !unrecordedFinish(index, env, runCache, cache);
}
function protectionReason(...jobs) {
  if (jobs.some(job => job && active(job))) return "active";
  if (jobs.some(job => job && !isTerminalStatus(job.status))) return "unknown-status";
  if (jobs.some(job => job?.ownerAttached && !deadOwnerWait(job))) return "owner-attached";
  if (jobs.some(job => alive(job?.pid) || alive(job?.launcherPid))) return "pid-alive";
  if (jobs.some(journalFinishPending)) return "journal-finish-pending";
  if (unresolvedTask(Object.assign({}, ...jobs))) return "unresolved";
  return null;
}
function recordRetention(retained, workspace, jobId, reason) {
  if (!reason) return;
  const existing = retained.find(item => item.workspace === workspace && item.jobId === jobId);
  if (existing) existing.reason = reason;
  else retained.push({ workspace, jobId, reason });
}
function artifactFiles(workspace, job) {
  const directory = path.join(workspace, "jobs");
  const steeringLock = path.join(directory, `${job.id}.steering.json.lock`);
  const files = [path.join(directory, `${job.id}.json`), path.join(directory, `${job.id}.steering.json`), steeringLock];
  // Do not follow legacy/out-of-home paths or permit a corrupt record to name
  // Codex's rollouts, databases, another job's artifacts, or symlinks.
  for (const [key, suffix] of [["logFile", ".log"], ["rawOutputFile", ".output.txt"], ["resultFile", ".result.json"]]) {
    if (!job[key]) continue;
    const expected = path.join(directory, `${job.id}${suffix}`);
    if (job[key] !== expected) throw artifactPathRetention();
    files.push(expected);
  }
  return files.map(file => {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (stat && !(file === steeringLock ? stat.isDirectory() : stat.isFile())) throw artifactPathRetention();
    return { path: file, bytes: stat?.isFile() ? stat.size : 0 };
  });
}
function hasMarkerFingerprint(markerEntry) {
  return Number.isSafeInteger(markerEntry?.count) && Number.isFinite(markerEntry?.mtimeMs) && Array.isArray(markerEntry?.ids);
}
function checkWorkspaceMigration(workspace, legacySources, { cache = null, locked = false, state = null } = {}) {
  const file = path.join(workspace, ".legacy-migration.json");
  const marker = readJson(file);
  if ((marker !== null || regularStat(file)) && (!Array.isArray(marker?.pending) || marker.pending.length ||
      (marker.version !== undefined || marker.sources !== undefined) && !validMigrationMarker(workspace, marker))) {
    throw new Error("Legacy jobs may still be pending migration; references are unknown.");
  }
  let destinationRecords;
  const loadDestination = () => {
    if (destinationRecords !== undefined) return destinationRecords;
    destinationRecords = (state || fs.lstatSync(path.join(workspace, "state.json"), { throwIfNoEntry: false }))
      ? workspaceRecords(workspace, { state, cache, locked })
      : null;
    return destinationRecords;
  };
  for (const { root, rule } of legacySources) {
    const source = path.join(root, path.basename(workspace));
    if (!trustedLegacyPath(source, "directory", rule, true)) continue;
    const markerEntry = marker?.sources?.[source];
    if (!markerEntry || marker?.pending?.some(item => item.stateDir === source)) {
      throw new Error("Workspace has an unmigrated legacy source.");
    }
    const dest = hasMarkerFingerprint(markerEntry) ? null : loadDestination();
    if (!migratedSourceVerified(source, { rule }, markerEntry, dest, cache)) {
      throw new Error("Legacy source contents diverged from its migration marker.");
    }
  }
}

function workspaceRecords(workspace, { state = null, locked = false, cache = null, legacyRule = null } = {}) {
  realDirectory(workspace);
  const lock = path.join(workspace, ".state-lock");
  if (!locked && fs.existsSync(lock)) throw new Error("Workspace state is locked; skipping.");
  const migration = readJson(path.join(workspace, ".legacy-migration.json"));
  if (migration?.pending?.length) throw new Error("Legacy jobs are still pending migration; references are unknown.");
  const indexFile = path.join(workspace, "state.json");
  const before = regularStat(indexFile);
  if (before && legacyRule && !trustedLegacyPath(indexFile, "file", legacyRule)) throw new Error("Unsafe legacy index.");
  const index = state ?? readJson(indexFile);
  if ((before || index !== null) && !Array.isArray(index?.jobs)) throw new Error("Invalid job-state index.");
  const indexed = index?.jobs ?? [], records = new Map();
  for (const job of indexed) {
    validateJob(job);
    if (records.has(job.id)) throw new Error("Duplicate job id in index.");
    records.set(job.id, { index: job, record: null });
  }
  const jobsDir = path.join(workspace, "jobs");
  try {
    realDirectory(jobsDir);
    if (legacyRule && !trustedLegacyPath(jobsDir, "directory", legacyRule)) throw new Error("Unsafe legacy jobs directory.");
    for (const entry of fs.readdirSync(jobsDir, { withFileTypes: true })) {
      if (!entry.name.endsWith(".json") || entry.name.endsWith(".result.json") || entry.name.endsWith(".steering.json")) continue;
      const file = path.join(jobsDir, entry.name);
      if (legacyRule && !trustedLegacyPath(file, "file", legacyRule)) throw new Error("Unsafe legacy job record.");
      let record = readJson(file, cache);
      if (legacyRule && record && record.id === undefined) record = { ...record, id: entry.name.slice(0, -5) };
      validateJob(record);
      if (entry.name !== `${record.id}.json`) throw new Error("Job file id does not match its name.");
      records.set(record.id, { index: records.get(record.id)?.index ?? null, record });
    }
  } catch (error) { if (error.code !== "ENOENT") throw error; }
  if (!legacyRule && index === null && records.size) throw new Error("Missing job-state index.");
  const after = regularStat(indexFile);
  if (before?.ino !== after?.ino || before?.mtimeMs !== after?.mtimeMs || before?.size !== after?.size || (!locked && fs.existsSync(lock))) throw new Error("Workspace changed while reading; skipping.");
  return records;
}

function sourceRecordMatchesDestination(source, destination) {
  if (!destination) return false;
  if (active(source) || alive(source.pid) || alive(source.launcherPid)) return false;
  if (source.threadId != null && destination.threadId !== source.threadId) return false;
  if (source.sourceThreadId != null && destination.sourceThreadId !== source.sourceThreadId) return false;
  const sourceUpdated = Date.parse(source.updatedAt ?? source.completedAt ?? "");
  const destinationUpdated = Date.parse(destination.updatedAt ?? destination.completedAt ?? "");
  return Number.isFinite(sourceUpdated) && Number.isFinite(destinationUpdated) && sourceUpdated <= destinationUpdated;
}

function migratedSourceVerified(sourceWorkspace, sourceEntry, markerEntry, destinationRecords, cache, sourceRecords = null) {
  const records = sourceRecords ?? workspaceRecords(sourceWorkspace, { legacyRule: sourceEntry.rule, cache });
  for (const { index, record } of records.values()) {
    for (const source of [index, record]) {
      if (source && active(source) && alive(source.pid)) return false;
    }
  }
  if (hasMarkerFingerprint(markerEntry)) {
    const fingerprint = legacySourceFingerprint(sourceWorkspace, records);
    if (fingerprint.count !== markerEntry.count || fingerprint.mtimeMs !== markerEntry.mtimeMs ||
        fingerprint.ids.length !== markerEntry.ids.length ||
        !fingerprint.ids.every((id, index) => id === markerEntry.ids[index])) return false;
    if (markerEntry.digest !== undefined && fingerprint.digest !== markerEntry.digest) return false;
    return true;
  }
  // Markers written before source fingerprints were added can still be
  // retired safely when an empty source stayed empty for an imported:0 marker,
  // or when every source record is represented by a destination record at least
  // as new. A missing, live, or newer source record remains protected.
  if (!records.size) return markerEntry.imported === 0;
  if (!destinationRecords) return false;
  for (const { index, record } of records.values()) {
    const destEntry = destinationRecords.get(record?.id ?? index?.id);
    if (record && !destEntry?.record) return false;
    const destination = destEntry?.record ?? destEntry?.index;
    for (const source of [index, record]) if (source && !sourceRecordMatchesDestination(source, destination)) return false;
  }
  return true;
}

// Every surviving job may be a follow-up address, even after it finishes.
// Do not infer session quiescence from a partial, locked or corrupt inventory.
// This only reads: dispatch/adoption already take workspace -> names locks.
function reservationSessions(env, removed = []) {
  const sessions = new Set(), root = resolveStateRoot(env);
  const omitted = new Set(removed.map(job => path.join(job.workspace, job.jobId)));
  try {
    realDirectory(root);
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if ([RUN_SESSIONS_DIR, CLAUDE_MEMORY_DIR].includes(entry.name)) continue;
      if (entry.isSymbolicLink()) return null;
      if (!entry.isDirectory()) continue;
      const workspace = path.join(root, entry.name);
      for (const [id, { index, record }] of workspaceRecords(workspace)) {
        if (omitted.has(path.join(workspace, id))) continue;
        for (const job of [index, record]) {
          if (!job) continue;
          const session = job.sessionId === undefined ? job.ownerId : job.sessionId;
          if (session == null) continue;
          if (typeof session !== "string") return null;
          if (session) sessions.add(session);
        }
      }
    }
  } catch { return null; }
  return sessions;
}

function inspectWorkspaces(env, cutoff, { retainAll = false, cache = null, runCache = null } = {}) {
  const jobs = [], referenced = new Set(), errors = [], retained = [];
  const inertWorkspaces = [], workspacesRetained = [];
  let incomplete = false;
  let legacySources;
  try { legacySources = legacyStateSources(env, true); }
  catch (error) {
    errors.push(errorEntry({ scope: "legacy-state" }, error));
    return { jobs, referenced, errors, retained, inertWorkspaces, workspacesRetained, incomplete: true };
  }
  // Older sessions may still publish jobs even after the first import. Scan
  // the legacy originals read-only, including workspaces never opened here.
  for (const { root, rule } of legacySources) {
    try {
      for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
        const workspace = path.join(root, entry.name);
        if (!entry.isDirectory() || !trustedLegacyPath(workspace, "directory", rule, true)) continue;
        const sourceRecords = workspaceRecords(workspace, { legacyRule: rule, cache });
        const destination = path.join(resolveStateRoot(env), entry.name);
        let verified = false;
        try {
          realDirectory(destination);
          const markerFile = path.join(destination, ".legacy-migration.json"), marker = readJson(markerFile);
          const markerStat = regularStat(markerFile);
          if (markerStat && validMigrationMarker(destination, marker) && marker.sources[workspace] &&
              !marker.pending.some(item => item.stateDir === workspace) &&
              fs.lstatSync(path.join(destination, "state.json"), { throwIfNoEntry: false })) {
            const destinationRecords = workspaceRecords(destination, { cache });
            verified = migratedSourceVerified(workspace, { rule }, marker.sources[workspace], destinationRecords, cache, sourceRecords);
          }
        } catch { /* A source that cannot be verified remains a reference. */ }
        if (!verified) {
          for (const { index, record } of sourceRecords.values()) {
            for (const job of [index, record]) for (const id of [job?.threadId, job?.sourceThreadId]) if (id) referenced.add(id);
          }
        }
      }
    } catch (error) { errors.push(errorEntry({ scope: "legacy-state", path: root }, error)); }
  }
  try {
    const root = resolveStateRoot(env);
    realDirectory(root);
    for (const entry of fs.readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if ([RUN_SESSIONS_DIR, CLAUDE_MEMORY_DIR].includes(entry.name)) continue;
      const workspace = path.join(root, entry.name);
      if (!entry.isDirectory()) {
        if (entry.isSymbolicLink()) errors.push({ workspace, message: "Symlinked workspace; references are unknown." });
        continue;
      }
      try {
        checkWorkspaceMigration(workspace, legacySources, { cache });
        if (!fs.lstatSync(path.join(workspace, "state.json"), { throwIfNoEntry: false })) {
          try {
            const rootEntries = fs.readdirSync(workspace);
            if (!rootEntries.length) continue;
            const jobsDir = path.join(workspace, "jobs");
            const jobsStat = fs.lstatSync(jobsDir, { throwIfNoEntry: false });
            const hasLock = Boolean(fs.lstatSync(path.join(workspace, ".state-lock"), { throwIfNoEntry: false }));
            const isWorkspaceKey = WORKSPACE_KEY_PATTERN.test(path.basename(workspace));
            // A directory that does not match a workspace key and carries no
            // job-state markers belongs to another tool.
            if (!isWorkspaceKey && !jobsStat && !hasLock && !rootEntries.includes(".legacy-migration.json")) continue;
            let jobEntries = [];
            if (jobsStat) {
              realDirectory(jobsDir);
              jobEntries = fs.readdirSync(jobsDir);
            }
            const knownNonJob = new Set(["broker.json", "approvals", "runs"]);
            // A cleanly initialized workspace with no job files yet (empty jobs/,
            // already-validated migration marker, and non-symlinked auxiliary state)
            // has no unindexed job references. Any file inside jobs/, lock, symlink,
            // or unknown root entry must pass full indexless provenance inspection.
            const onlyCleanEmptyState = !hasLock && !jobEntries.length && rootEntries.every(name => {
              if (name !== "jobs" && name !== ".legacy-migration.json" && !knownNonJob.has(name)) return false;
              const stat = fs.lstatSync(path.join(workspace, name), { throwIfNoEntry: false });
              return Boolean(stat && !stat.isSymbolicLink());
            });
            if (onlyCleanEmptyState) {
              if (fs.lstatSync(path.join(workspace, ".state-lock"), { throwIfNoEntry: false }) ||
                  fs.lstatSync(path.join(workspace, "state.json"), { throwIfNoEntry: false })) {
                incomplete = true;
                workspacesRetained.push({ workspace, reason: "changed-during-read" });
              }
              continue;
            }
            const inspected = inertIndexlessWorkspace(workspace, { cutoffMs: cutoff });
            if (inspected.reason) { incomplete = true; workspacesRetained.push({ workspace, reason: inspected.reason }); }
            else inertWorkspaces.push({ workspace, bytes: inspected.bytes });
          } catch (error) {
            incomplete = true;
            workspacesRetained.push({ workspace, reason: "unreadable-or-unsafe" });
            throw error;
          }
          continue;
        }
        const records = workspaceRecords(workspace, { cache });
        const candidates = [], protectedRecords = [];
        for (const { index, record } of records.values()) {
          const job = record ?? index;
          let candidate = !retainAll && eligibleRecord(index, record, cutoff, env, runCache, cache);
          let reason = candidate ? null : protectionReason(index, record);
          let bytes = 0;
          if (candidate) {
            try {
              if (index && record) artifactFiles(workspace, record);
              bytes = artifactFiles(workspace, index ?? record).reduce((sum, file) => sum + file.bytes, 0);
            }
            catch (error) {
              if (error.code === RETAIN_ARTIFACT_PATHS) reason = "legacy-paths";
              else errors.push(errorEntry({ workspace, jobId: job.id }, error));
              candidate = false;
            }
          }
          if (candidate) candidates.push({ workspace, jobId: job.id, threadId: record?.threadId ?? index?.threadId ?? null, bytes });
          else {
            protectedRecords.push(index, record);
            recordRetention(retained, workspace, job.id, reason);
          }
        }
        jobs.push(...candidates);
        for (const job of protectedRecords) for (const id of [job?.threadId, job?.sourceThreadId]) if (id) referenced.add(id);
      } catch (error) { errors.push(errorEntry({ workspace }, error)); }
    }
  } catch (error) { if (error.code !== "ENOENT") errors.push(errorEntry({ scope: "state" }, error)); }
  return { jobs, referenced, errors, retained, inertWorkspaces, workspacesRetained, incomplete };
}
function inspectThreads(env, cutoff, referenced) {
  const grouped = new Map(), errors = [];
  const root = path.join(resolveIsolatedCodexHome(env), "sessions");
  function visit(directory, depth) {
    realDirectory(directory);
    for (const entry of fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const target = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) throw new Error(`Symlinked rollout path: ${target}`);
      if (depth < 3 && entry.isDirectory() && (depth === 0 ? /^\d{4}$/ : /^\d{2}$/).test(entry.name)) visit(target, depth + 1);
      if (depth !== 3 || !entry.isFile()) continue;
      const match = /^rollout-.+-([a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12})\.jsonl$/i.exec(entry.name);
      if (!match) continue;
      const stat = regularStat(target);
      if (!stat) throw new Error("Rollout changed during scan.");
      const threadId = match[1], files = grouped.get(threadId) ?? [];
      files.push({ path: target, bytes: stat.size, mtime: stat.mtimeMs });
      grouped.set(threadId, files);
    }
  }
  try {
    if (fs.existsSync(root)) visit(root, 0);
    else if (fs.lstatSync(root, { throwIfNoEntry: false })) throw new Error("Unsafe rollout root.");
  } catch (error) { errors.push(errorEntry({ scope: "threads" }, error)); }
  const threads = [];
  if (!errors.length) for (const [threadId, files] of grouped) {
    if (referenced.has(threadId) || files.some(file => file.mtime >= cutoff)) continue;
    threads.push({ threadId, path: files[0].path, bytes: files.reduce((sum, file) => sum + file.bytes, 0) });
  }
  return { threads, errors };
}

function recordRoomRetention(retained, roomId, roomDir, reason) {
  if (!reason) return;
  const existing = retained.find(item => item.roomId === roomId && item.path === roomDir);
  if (existing) existing.reason = reason;
  else retained.push({ roomId, path: roomDir, reason });
}
function hasLiveLock(lockDir) {
  const stat = fs.lstatSync(lockDir, { throwIfNoEntry: false });
  if (!stat) return false;
  if (!stat.isDirectory()) throw new Error(`Roundtable lock must not be a symlink: ${lockDir}`);
  for (const name of fs.readdirSync(lockDir)) {
    const match = LOCK_OWNER_PATTERN.exec(name);
    if (!match || !deadPid(Number(match[1])) || regularStat(path.join(lockDir, name))?.size !== 0) return true;
  }
  return false;
}
function treeBytes(directory) {
  let bytes = 0;
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const target = path.join(directory, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) bytes += treeBytes(target);
    else if (entry.isFile()) bytes += fs.lstatSync(target).size;
  }
  return bytes;
}
function worktreeRetentionReason(member, status) {
  const details = [];
  if (status.commits?.length) details.push(`${status.commits.length} commit(s) beyond base`);
  if (status.dirtyFiles > 0) details.push(`${status.dirtyFiles} dirty/untracked/ignored file(s)`);
  if (!details.length) details.push(status.hasChanges === true ? "changes beyond base" : `unknown status${status.reason ? ` (${status.reason})` : ""}`);
  return `member ${member.name} worktree ${status.path} has ${details.join(" and ")}`;
}
function checkRoomEntries(roomDir) {
  for (const entry of fs.readdirSync(roomDir, { withFileTypes: true })) {
    if (entry.isFile() && ["room.json", "events.jsonl"].includes(entry.name)) continue;
    if (entry.isDirectory() && ["worktrees", ".state-lock"].includes(entry.name)) continue;
    throw new Error(`Unexpected entry in roundtable room: ${path.join(roomDir, entry.name)}`);
  }
}
function inspectRoom(roomDir, roomId, cutoff, env, { locked = false } = {}) {
  realDirectory(roomDir);
  if (!locked && hasLiveLock(path.join(roomDir, ".state-lock"))) return { status: "locked", reason: "room is locked" };
  checkRoomEntries(roomDir);
  const { room } = loadStoredRoom(roomDir, roomId);
  if (room.status === "closed" && (typeof room.closedAt !== "string" || !Number.isFinite(Date.parse(room.closedAt)))) {
    throw new Error("Invalid roundtable closedAt timestamp.");
  }
  if (room.status !== "closed" || Date.parse(room.closedAt) >= cutoff) return { status: "keep", room, reason: null };
  const worktreesDir = path.join(roomDir, "worktrees");
  if (fs.lstatSync(worktreesDir, { throwIfNoEntry: false })) {
    realDirectory(worktreesDir);
    const owned = new Set(room.members.filter(member => member.workspace && !member.workspace.shared).map(member => member.persona));
    for (const entry of fs.readdirSync(worktreesDir, { withFileTypes: true })) {
      const entryPath = path.join(worktreesDir, entry.name);
      if (entry.isSymbolicLink() || !entry.isDirectory()) {
        const member = room.members.find(item => item.persona === entry.name);
        if (member) return { status: "retain", room, reason: `member ${member.name} worktree ${entryPath} is unsafe (symlink or not a directory)` };
        throw new Error(`Unsafe entry in roundtable worktrees: ${entryPath}`);
      }
      if (!owned.has(entry.name)) throw new Error(`Unexpected worktree directory in roundtable room: ${entryPath}`);
    }
  }
  const cleanWorktrees = [];
  for (const member of room.members) {
    const status = memberWorkspaceStatus(room, member, env);
    if (status.shared || status.missing) continue;
    if (status.hasChanges !== false) return { status: "retain", room, reason: worktreeRetentionReason(member, status) };
    cleanWorktrees.push({ member, path: status.path });
  }
  let bytes = 0;
  for (const entry of fs.readdirSync(roomDir, { withFileTypes: true })) {
    if (entry.name === ".state-lock") continue;
    const target = path.join(roomDir, entry.name);
    if (entry.isDirectory()) bytes += treeBytes(target);
    else if (entry.isFile()) bytes += fs.lstatSync(target).size;
  }
  return { status: "eligible", room, bytes, cleanWorktrees };
}
function planRooms(cutoff, { env = process.env } = {}) {
  const rooms = [], roomsRetained = [], errors = [];
  const root = path.join(resolveIsolatedCodexHome(env), "duet", "roundtables");
  try {
    if (!fs.lstatSync(root, { throwIfNoEntry: false })) return { rooms, roomsRetained, errors };
    realDirectory(root);
    for (const entry of fs.readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const roomDir = path.join(root, entry.name);
      try {
        if (entry.isSymbolicLink() || !entry.isDirectory()) throw new Error(`Unsafe roundtable room directory (symlink or not a directory): ${roomDir}`);
        if (entry.name.length > 128 || !ROOM_ID_PATTERN.test(entry.name)) throw new Error(`Invalid roundtable room directory name: ${entry.name}`);
        const inspected = inspectRoom(roomDir, entry.name, cutoff, env);
        if (inspected.status === "eligible") rooms.push({ roomId: entry.name, path: roomDir, closedAt: inspected.room.closedAt, bytes: inspected.bytes });
        else if (inspected.status === "retain") recordRoomRetention(roomsRetained, entry.name, roomDir, inspected.reason);
        else if (inspected.status === "locked") {
          recordRoomRetention(roomsRetained, entry.name, roomDir, inspected.reason);
          errors.push(errorEntry({ scope: "roundtables", roomId: entry.name, path: roomDir }, new Error("Roundtable room is locked; skipping.")));
        }
      } catch (error) {
        recordRoomRetention(roomsRetained, entry.name, roomDir, error.message);
        errors.push(errorEntry({ scope: "roundtables", roomId: entry.name, path: roomDir }, error));
      }
    }
  } catch (error) {
    if (error.code !== "ENOENT") errors.push(errorEntry({ scope: "roundtables", path: root }, error));
  }
  return { rooms, roomsRetained, errors };
}
function removeCleanWorktree(worktreePath, env) {
  // No --force: Git refuses dirty, untracked or locked worktrees.
  const result = spawnSync("git", ["worktree", "remove", "--", worktreePath], {
    cwd: worktreePath, env: { ...env, GIT_OPTIONAL_LOCKS: "0" },
    encoding: "utf8", shell: false, windowsHide: true,
    maxBuffer: 8 * 1024 * 1024, timeout: GIT_TIMEOUT_MS, killSignal: "SIGKILL"
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`git worktree remove failed: ${(result.stderr || result.stdout || "").trim() || `exit ${result.status}`}`);
}
function pruneRooms(candidates, cutoff, { env = process.env } = {}) {
  const report = { roomsDeleted: 0, bytesFreed: 0, roomsRetained: [], errors: [] };
  if (!candidates.length) return report;
  const root = path.join(resolveIsolatedCodexHome(env), "duet", "roundtables");
  for (const candidate of candidates) {
    const roomId = candidate.roomId, roomDir = candidate.path;
    try {
      realDirectory(root);
      if (typeof roomId !== "string" || roomId.length > 128 || !ROOM_ID_PATTERN.test(roomId) || path.dirname(roomDir) !== root || path.basename(roomDir) !== roomId) {
        throw new Error("Roundtable room is outside the roundtables root.");
      }
      if (!fs.lstatSync(roomDir, { throwIfNoEntry: false })) continue;
      realDirectory(roomDir);
      if (hasLiveLock(path.join(roomDir, ".state-lock"))) throw new Error("Roundtable room is locked; skipping.");
      const removed = withJournalLock(roomDir, () => {
        const inspected = inspectRoom(roomDir, roomId, cutoff, env, { locked: true });
        if (inspected.status === "keep") {
          if (inspected.room.status !== "closed") recordRoomRetention(report.roomsRetained, roomId, roomDir, `room status changed to ${inspected.room.status}`);
          return;
        }
        if (inspected.status === "retain") {
          recordRoomRetention(report.roomsRetained, roomId, roomDir, inspected.reason);
          return;
        }
        for (const worktree of inspected.cleanWorktrees) {
          try { removeCleanWorktree(worktree.path, env); }
          catch (error) {
            const reason = `member ${worktree.member.name} worktree ${worktree.path} removal failed (${error.message})`;
            recordRoomRetention(report.roomsRetained, roomId, roomDir, reason);
            report.errors.push(errorEntry({ scope: "roundtables", roomId, path: roomDir }, new Error(reason)));
            return;
          }
        }
        const worktreesDir = path.join(roomDir, "worktrees");
        if (fs.lstatSync(worktreesDir, { throwIfNoEntry: false })) fs.rmdirSync(worktreesDir);
        // Git may have taken time. Refuse newly appeared files before
        // unlinking anything, then let a concurrent writer win the final rmdir.
        checkRoomEntries(roomDir);
        fs.unlinkSync(path.join(roomDir, "events.jsonl"));
        fs.unlinkSync(path.join(roomDir, "room.json"));
        return inspected;
      }, { lockTimeoutMs: ROOM_LOCK_TIMEOUT_MS });
      if (removed) {
        fs.rmdirSync(roomDir);
        report.roomsDeleted += 1;
        report.bytesFreed += removed.bytes;
      }
    } catch (error) {
      if (error.code === "ENOENT" && !fs.existsSync(roomDir)) continue;
      recordRoomRetention(report.roomsRetained, roomId, roomDir, error.message);
      report.errors.push(errorEntry({ scope: "roundtables", roomId, path: roomDir }, error));
    }
  }
  return report;
}
function inspectAdmissionEntry(target, name, graceCutoff) {
  const isLock = ADMISSION_LOCK_PATTERN.test(name);
  const candidateMatch = isLock ? null : ADMISSION_CANDIDATE_PATTERN.exec(name);
  if (!isLock && !candidateMatch) return null;
  const stat = fs.lstatSync(target, { throwIfNoEntry: false });
  if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) return null;
  if (fs.realpathSync(target) !== target) return null;
  if (candidateMatch && !deadPid(Number(candidateMatch[3]))) return null;
  const entries = fs.readdirSync(target, { withFileTypes: true });
  const markers = [];
  let bytes = 0;
  for (const entry of entries) {
    const match = LOCK_OWNER_PATTERN.exec(entry.name);
    if (!match || !deadPid(Number(match[1]))) return null;
    const file = path.join(target, entry.name);
    const fileStat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!fileStat || fileStat.isSymbolicLink() || !fileStat.isFile() || fileStat.mtimeMs >= graceCutoff) return null;
    bytes += fileStat.size;
    markers.push({ path: file, bytes: fileStat.size });
  }
  if (!entries.length && stat.mtimeMs >= graceCutoff) return null;
  return { path: target, kind: isLock ? "lock" : "candidate", bytes, markers };
}
function planAdmissionLocks(now, { env = process.env } = {}) {
  const admissionLocks = [], errors = [];
  const root = path.join(resolveIsolatedCodexHome(env), "duet", "antigravity-session-admission");
  const graceCutoff = now - ADMISSION_LOCK_GRACE_MS;
  try {
    if (!fs.lstatSync(root, { throwIfNoEntry: false })) return { admissionLocks, errors };
    realDirectory(root);
    for (const entry of fs.readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const target = path.join(root, entry.name);
      try {
        const inspected = inspectAdmissionEntry(target, entry.name, graceCutoff);
        if (inspected) admissionLocks.push({ path: inspected.path, kind: inspected.kind, bytes: inspected.bytes });
      } catch (error) {
        if (error.code !== "ENOENT") errors.push(errorEntry({ scope: "antigravity-session-admission", path: target }, error));
      }
    }
  } catch (error) {
    if (error.code !== "ENOENT") errors.push(errorEntry({ scope: "antigravity-session-admission", path: root }, error));
  }
  return { admissionLocks, errors };
}
function pruneAdmissionLocks(candidates, now, { env = process.env } = {}) {
  const report = { admissionLocksDeleted: 0, bytesFreed: 0, errors: [] };
  if (!candidates.length) return report;
  const root = path.join(resolveIsolatedCodexHome(env), "duet", "antigravity-session-admission");
  const graceCutoff = now - ADMISSION_LOCK_GRACE_MS;
  for (const candidate of candidates) {
    const target = candidate.path, name = path.basename(target);
    try {
      realDirectory(root);
      if (path.dirname(target) !== root) throw new Error("Admission lock is outside antigravity-session-admission.");
      const inspected = inspectAdmissionEntry(target, name, graceCutoff);
      if (!inspected) continue;
      let freed = 0;
      for (const marker of inspected.markers) {
        try {
          const stat = fs.lstatSync(marker.path);
          if (!stat.isFile() || stat.mtimeMs >= graceCutoff) continue;
          fs.unlinkSync(marker.path);
          freed += stat.size;
        } catch (error) { if (error.code !== "ENOENT") throw error; }
      }
      try {
        fs.rmdirSync(target);
        report.admissionLocksDeleted += 1;
        report.bytesFreed += freed;
      } catch (error) {
        report.bytesFreed += freed;
        if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error.code)) throw error;
      }
    } catch (error) {
      if (error.code !== "ENOENT") report.errors.push(errorEntry({ scope: "antigravity-session-admission", path: target }, error));
    }
  }
  return report;
}
function workspaceJobIds(workspace, { cache = null } = {}) {
  realDirectory(workspace);
  if (fs.existsSync(path.join(workspace, ".state-lock"))) return null;
  const migration = readJson(path.join(workspace, ".legacy-migration.json"));
  if (migration?.pending?.length) return null;
  if (fs.lstatSync(path.join(workspace, "state.json"), { throwIfNoEntry: false })) {
    return new Set(workspaceRecords(workspace, { cache }).keys());
  }
  const ids = new Set();
  const jobsDir = path.join(workspace, "jobs");
  try {
    realDirectory(jobsDir);
    for (const entry of fs.readdirSync(jobsDir, { withFileTypes: true })) {
      if (!entry.name.endsWith(".json") || entry.name.endsWith(".result.json") || entry.name.endsWith(".steering.json")) continue;
      const id = entry.name.slice(0, -5);
      if (safeId(id)) ids.add(id);
    }
  } catch (error) { if (error.code !== "ENOENT") return null; }
  return ids;
}
function inspectApprovalJobDir(jobDir, cutoff, deletedByPass) {
  realDirectory(jobDir);
  const dirStat = fs.lstatSync(jobDir);
  const files = [];
  let bytes = 0, newest = null;
  for (const entry of fs.readdirSync(jobDir, { withFileTypes: true })) {
    const file = path.join(jobDir, entry.name);
    if (!APPROVAL_FILE_PATTERN.test(entry.name)) throw new Error(`Unexpected entry in approval artifacts directory: ${file}`);
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink() || !stat.isFile()) throw new Error(`Unsafe entry in approval artifacts directory: ${file}`);
    bytes += stat.size;
    newest = newest === null ? stat.mtimeMs : Math.max(newest, stat.mtimeMs);
    files.push({ path: file, bytes: stat.size, mtimeMs: stat.mtimeMs });
  }
  if (!deletedByPass && (newest ?? dirStat.mtimeMs) >= cutoff) return null;
  return { files, bytes };
}
function planApprovalDirs(cutoff, plannedJobs, { env = process.env, cache = null } = {}) {
  const approvalDirs = [], errors = [], plannedByWorkspace = new Map();
  for (const job of plannedJobs) {
    const set = plannedByWorkspace.get(job.workspace) ?? new Set();
    set.add(job.jobId); plannedByWorkspace.set(job.workspace, set);
  }
  const root = resolveStateRoot(env);
  try {
    if (!fs.lstatSync(root, { throwIfNoEntry: false })) return { approvalDirs, errors };
    realDirectory(root);
    for (const entry of fs.readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if ([RUN_SESSIONS_DIR, CLAUDE_MEMORY_DIR].includes(entry.name) || entry.isSymbolicLink() || !entry.isDirectory()) continue;
      const workspace = path.join(root, entry.name), approvalsDir = path.join(workspace, "approvals");
      if (!fs.lstatSync(approvalsDir, { throwIfNoEntry: false })) continue;
      let existingIds;
      try { existingIds = workspaceJobIds(workspace, { cache }); } catch { continue; }
      if (!existingIds) continue;
      const deletedIds = plannedByWorkspace.get(workspace) ?? new Set();
      try {
        realDirectory(approvalsDir);
        for (const item of fs.readdirSync(approvalsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
          const jobDir = path.join(approvalsDir, item.name);
          try {
            if (item.isSymbolicLink() || !item.isDirectory() || !APPROVAL_JOB_ID_PATTERN.test(item.name)) {
              throw new Error(`Unsafe or unexpected approval artifacts entry: ${jobDir}`);
            }
            const deletedByPass = deletedIds.has(item.name);
            if (!deletedByPass && existingIds.has(item.name)) continue;
            const inspected = inspectApprovalJobDir(jobDir, cutoff, deletedByPass);
            if (inspected) approvalDirs.push({ workspace, jobId: item.name, path: jobDir, reason: deletedByPass ? "deleted-job" : "orphan", bytes: inspected.bytes });
          } catch (error) {
            if (error.code !== "ENOENT") errors.push(errorEntry({ scope: "approvals", workspace, jobId: item.name, path: jobDir }, error));
          }
        }
      } catch (error) {
        if (error.code !== "ENOENT") errors.push(errorEntry({ scope: "approvals", workspace, path: approvalsDir }, error));
      }
    }
  } catch (error) {
    if (error.code !== "ENOENT") errors.push(errorEntry({ scope: "approvals", path: root }, error));
  }
  return { approvalDirs, errors };
}
function pruneApprovalDirs(candidates, cutoff, deletedJobKeys, { env = process.env, cache = null } = {}) {
  const report = { approvalDirsDeleted: 0, bytesFreed: 0, errors: [] };
  if (!candidates.length) return report;
  const root = resolveStateRoot(env);
  for (const candidate of candidates) {
    const { workspace, jobId, path: jobDir } = candidate, approvalsDir = path.join(workspace, "approvals");
    try {
      realDirectory(root);
      if (path.dirname(workspace) !== root || !APPROVAL_JOB_ID_PATTERN.test(jobId) || path.dirname(jobDir) !== approvalsDir || path.basename(jobDir) !== jobId) {
        throw new Error("Approval artifacts directory is outside its workspace state dir.");
      }
      if (!fs.lstatSync(jobDir, { throwIfNoEntry: false })) continue;
      realDirectory(workspace); realDirectory(approvalsDir);
      const existingIds = workspaceJobIds(workspace, { cache });
      if (!existingIds) throw new Error("Workspace state is locked or pending migration; retaining approval artifacts.");
      if (existingIds.has(jobId)) continue;
      const key = `${workspace}\0${jobId}`;
      if (candidate.reason === "deleted-job" && !deletedJobKeys.has(key)) continue;
      const inspected = inspectApprovalJobDir(jobDir, cutoff, deletedJobKeys.has(key));
      if (!inspected) continue;
      let freed = 0;
      for (const file of inspected.files) {
        try {
          const stat = fs.lstatSync(file.path);
          if (stat.isSymbolicLink() || !stat.isFile()) throw new Error(`Unsafe entry in approval artifacts directory: ${file.path}`);
          fs.unlinkSync(file.path); freed += stat.size;
        } catch (error) { if (error.code !== "ENOENT") throw error; }
      }
      try { fs.rmdirSync(jobDir); report.approvalDirsDeleted += 1; report.bytesFreed += freed; }
      catch (error) { report.bytesFreed += freed; if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error.code)) throw error; }
      try { fs.rmdirSync(approvalsDir); }
      catch (error) { if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error.code)) throw error; }
    } catch (error) {
      if (error.code !== "ENOENT") report.errors.push(errorEntry({ scope: "approvals", workspace, jobId, path: jobDir }, error));
    }
  }
  return report;
}

export function planRetention({ now = Date.now(), days, env = process.env } = {}) {
  const policy = retentionPolicy(env, days), cutoffMs = Number(new Date(now)) - policy.days * DAY;
  if (!Number.isFinite(cutoffMs) || !Number.isFinite(new Date(cutoffMs).getTime())) throw new Error("Invalid retention date or period.");
  resolveIsolatedCodexHome(env); // Enforce the test-home and normal-home guards before scanning.
  // Keep parsed private records only for this plan/apply cycle. Every reuse
  // still checks the file identity, timestamps and size, including under lock.
  const cache = new Map(), runCache = new Map();
  const state = inspectWorkspaces(env, cutoffMs, { cache, runCache });
  const markers = planSessionMarkers(cutoffMs, { env });
  if (state.jobs.length) {
    const jobFiles = new Set(state.jobs.map(job => path.join(job.workspace, "jobs", `${job.jobId}.json`)));
    const selected = new Set(markers.markers.map(marker => marker.path));
    const linked = planSessionMarkers(Infinity, { env });
    markers.errors.push(...linked.errors);
    for (const marker of linked.markers) {
      if (selected.has(marker.path)) continue;
      try {
        const record = readJson(marker.path);
        if (safeId(record?.jobId) && path.basename(marker.path) === `${record.jobId}.json` &&
            jobFiles.has(record.jobFile) && path.basename(record.jobFile) === `${record.jobId}.json`) markers.markers.push(marker);
      } catch { /* An unreadable marker is never selected through its payload. */ }
    }
  }
  const runs = planRuns(cutoffMs, { env });
  const snapshots = planClaudeSnapshots(cutoffMs, { env });
  const imports = planClaudeImports({ now, env });
  const names = planAgentNames(cutoffMs, { env, inspectSessions: () => reservationSessions(env, state.jobs) });
  const at = Number(new Date(now));
  const rooms = planRooms(cutoffMs, { env });
  const admissionLocks = planAdmissionLocks(at, { env });
  const approvals = planApprovalDirs(cutoffMs, state.jobs, { env, cache });
  const threads = state.errors.length || state.incomplete ? { threads: [], errors: [] } : inspectThreads(env, cutoffMs, state.referenced);
  const plan = { cutoff: new Date(cutoffMs).toISOString(), ...policy, jobs: state.jobs, inertWorkspaces: state.inertWorkspaces, workspacesRetained: state.workspacesRetained, runs: runs.runs, runSessions: runs.runSessions, markers: markers.markers, snapshots: snapshots.snapshots, imports: imports.imports, agentNameSessions: names.agentNameSessions, agentNameTemporaries: names.agentNameTemporaries, rooms: rooms.rooms, roomsRetained: rooms.roomsRetained, admissionLocks: admissionLocks.admissionLocks, approvalDirs: approvals.approvalDirs, threads: threads.threads, retained: state.retained, errors: [...state.errors, ...markers.errors, ...runs.errors, ...snapshots.errors, ...imports.errors, ...names.errors, ...rooms.errors, ...admissionLocks.errors, ...approvals.errors, ...threads.errors] };
  Object.defineProperty(plan, CONTEXT, { value: { env: { ...env }, now: at, cache } });
  return plan;
}

export async function applyRetention(plan, { deleteThread, deletionFailure } = {}) {
  const report = { jobsDeleted: 0, runsDeleted: 0, runSessionsDeleted: 0, markersDeleted: 0, snapshotsDeleted: 0, importsDeleted: 0, agentNameSessionsDeleted: 0, agentNameTemporariesDeleted: 0, roomsDeleted: 0, admissionLocksDeleted: 0, approvalDirsDeleted: 0, threadsDeleted: 0, threadsSkipped: 0, bytesFreed: 0, inertWorkspaces: [], workspacesRetained: (plan?.workspacesRetained ?? []).map(item => ({ ...item })), roomsRetained: (plan?.roomsRetained ?? []).map(item => ({ ...item })), retained: (plan?.retained ?? []).map(item => ({ ...item })), errors: [...(plan?.errors ?? [])], days: plan?.days, warnings: [...(plan?.warnings ?? [])] };
  const cache = plan?.[CONTEXT]?.cache ?? new Map();
  const runCache = new Map();
  try {
    const env = plan[CONTEXT]?.env ?? process.env, cutoff = Date.parse(plan.cutoff);
    if (!Number.isFinite(cutoff)) throw new Error("Invalid retention cutoff.");
    const root = resolveStateRoot(env);
    for (const candidate of plan.inertWorkspaces ?? []) {
      const workspace = candidate.workspace;
      try {
        realDirectory(root);
        if (path.dirname(workspace) !== root) throw new Error("Workspace is outside the state root.");
        const inspected = inertIndexlessWorkspace(workspace, { cutoffMs: cutoff });
        if (inspected.reason) report.workspacesRetained.push({ workspace, reason: inspected.reason });
        else report.inertWorkspaces.push({ workspace, bytes: inspected.bytes });
      } catch (error) {
        report.workspacesRetained.push({ workspace, reason: "unreadable-or-unsafe" });
        report.errors.push(errorEntry({ workspace }, error));
      }
    }
    const workspaces = new Map(), removedJobFiles = new Set(), deletedJobKeys = new Set();
    for (const candidate of plan.jobs) {
      const selected = workspaces.get(candidate.workspace) ?? new Set();
      selected.add(candidate.jobId); workspaces.set(candidate.workspace, selected);
    }
    for (const [workspace, ids] of workspaces) {
      let files = [], selectedIds = [], counted = false;
      try {
        realDirectory(root);
        if (path.dirname(workspace) !== root) throw new Error("Workspace is outside the state root.");
        realDirectory(workspace);
        const removed = removeJobsFromState(workspace, state => {
          checkWorkspaceMigration(workspace, legacyStateSources(env, true), { cache, locked: true, state });
          const records = workspaceRecords(workspace, { state, locked: true, cache }), selected = [];
          for (const id of ids) {
            const item = records.get(id);
            if (!item) continue;
            if (!eligibleRecord(item.index, item.record, cutoff, env, runCache, cache)) {
              recordRetention(report.retained, workspace, id, protectionReason(item.index, item.record));
              continue;
            }
            try {
              if (item.index && item.record) artifactFiles(workspace, item.record);
              const artifacts = artifactFiles(workspace, item.index ?? item.record);
              files.push(...artifacts);
              if (item.index) selected.push(id);
              else {
                // Still unindexed after rechecking under the publication lock:
                // remove the expired orphan without ever admitting it as a job.
                retireEndedSlots(path.join(workspace, "jobs", `${id}.json`), item.record, env);
                for (const file of artifacts) {
                  try {
                    if (file.path.endsWith(".steering.json.lock")) fs.rmSync(file.path, { recursive: true, force: true });
                    else fs.unlinkSync(file.path);
                  } catch (error) { if (error.code !== "ENOENT") throw error; }
                }
                removeCrewJob(item.record, env);
                report.jobsDeleted += 1;
                deletedJobKeys.add(`${workspace}\0${id}`);
              }
            } catch (error) {
              if (error.code !== RETAIN_ARTIFACT_PATHS) throw error;
              recordRetention(report.retained, workspace, id, "legacy-paths");
            }
          }
          selectedIds = selected;
          return selected;
        }, { env });
        report.jobsDeleted += removed.length;
        for (const job of removed) deletedJobKeys.add(`${workspace}\0${job.id}`);
        counted = true;
      } catch (error) {
        report.errors.push(errorEntry({ workspace }, error));
        // commitState writes the index before unlinking artifacts. Report jobs
        // actually dropped even if an artifact unlink subsequently failed.
        if (!counted && selectedIds.length) try {
          const current = readJson(path.join(workspace, "state.json"));
          if (Array.isArray(current?.jobs)) {
            const dropped = selectedIds.filter(id => !current.jobs.some(job => job.id === id));
            report.jobsDeleted += dropped.length;
            for (const id of dropped) deletedJobKeys.add(`${workspace}\0${id}`);
          }
        } catch { /* original failure is already reported */ }
      }
      // Also account for partial artifact removal if commitState hit an I/O error.
      for (const file of files) if (!fs.existsSync(file.path)) {
        report.bytesFreed += file.bytes;
        removedJobFiles.add(file.path);
      }
    }
    if (!plan[CONTEXT]?.crewMaintained) pruneCrew(env, cutoff);
    const names = pruneAgentNames(plan, cutoff, { env, inspectSessions: () => reservationSessions(env) });
    report.agentNameSessionsDeleted = names.agentNameSessionsDeleted;
    report.agentNameTemporariesDeleted = names.agentNameTemporariesDeleted;
    report.bytesFreed += names.bytesFreed;
    report.errors.push(...names.errors);
    const runs = pruneRuns(plan.runs ?? [], cutoff, { env, runSessions: plan.runSessions ?? [] });
    report.runsDeleted = runs.runsDeleted;
    report.runSessionsDeleted = runs.runSessionsDeleted;
    report.bytesFreed += runs.bytesFreed;
    report.errors.push(...runs.errors);
    const markers = pruneSessionMarkers(0, { now: cutoff, env, files: plan.markers });
    report.markersDeleted = markers.markersDeleted;
    report.bytesFreed += markers.bytesFreed;
    report.errors.push(...markers.errors);
    if (removedJobFiles.size) {
      const linked = pruneMissingJobMarkers({ env, jobFiles: removedJobFiles, limit: Infinity });
      report.markersDeleted += linked.markersDeleted;
      report.bytesFreed += linked.bytesFreed;
      report.errors.push(...linked.errors);
    }
    const snapshots = pruneClaudeSnapshots(plan.snapshots ?? [], cutoff, { env });
    report.snapshotsDeleted = snapshots.snapshotsDeleted;
    report.bytesFreed += snapshots.bytesFreed;
    report.errors.push(...snapshots.errors);
    const at = plan[CONTEXT]?.now ?? Date.now();
    const imports = sweepClaudeImports({ now: at, env, files: plan.imports ?? [] });
    report.importsDeleted = imports.importsDeleted;
    report.bytesFreed += imports.bytesFreed;
    report.errors.push(...imports.errors);
    const rooms = pruneRooms(plan.rooms ?? [], cutoff, { env });
    report.roomsDeleted = rooms.roomsDeleted;
    report.bytesFreed += rooms.bytesFreed;
    for (const item of rooms.roomsRetained) recordRoomRetention(report.roomsRetained, item.roomId, item.path, item.reason);
    report.errors.push(...rooms.errors);
    const admissionLocks = pruneAdmissionLocks(plan.admissionLocks ?? [], at, { env });
    report.admissionLocksDeleted = admissionLocks.admissionLocksDeleted;
    report.bytesFreed += admissionLocks.bytesFreed;
    report.errors.push(...admissionLocks.errors);
    const approvals = pruneApprovalDirs(plan.approvalDirs ?? [], cutoff, deletedJobKeys, { env, cache });
    report.approvalDirsDeleted = approvals.approvalDirsDeleted;
    report.bytesFreed += approvals.bytesFreed;
    report.errors.push(...approvals.errors);
    for (const thread of plan.threads) {
      try {
        const unavailable = deletionFailure?.();
        if (unavailable) throw unavailable;
        if (!deleteThread) throw new Error("No broker thread/delete connection is available.");
        // Even expired jobs that failed to be removed now protect their threads.
        // Recheck references and rollout mtimes immediately before each RPC.
        const state = inspectWorkspaces(env, cutoff, { retainAll: true, cache, runCache });
        if (state.errors.length || state.incomplete) throw new Error("Cannot safely recheck all workspace references.");
        const current = inspectThreads(env, cutoff, state.referenced);
        if (current.errors.length) throw new Error("Cannot safely recheck rollout activity.");
        const candidate = current.threads.find(item => item.threadId === thread.threadId);
        if (!candidate) { report.threadsSkipped += 1; continue; }
        const response = await deleteThread(thread.threadId);
        if (response === false || response?.unsupported || response?.skipped || response?.error || response?.supported === false) throw new Error(response?.error?.message || "thread/delete is unsupported or skipped.");
        report.threadsDeleted += 1;
        report.bytesFreed += candidate.bytes;
      } catch (error) { report.threadsSkipped += 1; report.errors.push(errorEntry({ threadId: thread.threadId }, error)); }
    }
  } catch (error) {
    report.errors.push(errorEntry({ scope: "retention" }, error));
    report.threadsSkipped = (plan?.threads?.length ?? 0) - report.threadsDeleted;
  } finally {
    cache.clear();
    runCache.clear();
  }
  return report;
}

// The hook passes its already-started broker. Reject the client's private-spawn
// fallback before initialize(), so retention never creates an extra runtime.
export async function applyRetentionWithBroker(plan, { cwd = process.cwd(), env = process.env, broker } = {}) {
  let client = null, failure = null;
  try {
    // Finish asynchronous connection setup before applyRetention's final
    // synchronous reference/rollout check and the deletion request.
    if (plan.threads?.length) {
      try {
        const session = broker === undefined ? await ensureBrokerSession(cwd, { env }) : broker;
        if (!session?.endpoint) throw new Error("Retention broker is unavailable.");
        const timeout = setTimeout(() => client?.close().catch(() => {}), 10000);
        try {
          client = await CodexAppServerClient.connect(cwd, {
            env, brokerEndpoint: session.endpoint, reuseExistingBroker: true,
            onClient(candidate) {
              if (candidate.transport !== "broker") throw new Error("Retention requires the existing broker; private startup refused.");
              client = candidate;
            }
          });
        } finally { clearTimeout(timeout); }
      } catch (error) { failure = error; }
    }
    return await applyRetention(plan, { deletionFailure: () => failure, deleteThread: async threadId => {
      try {
        const timeout = setTimeout(() => client.close().catch(() => {}), 10000);
        try {
          const response = await client.request("thread/delete", { threadId });
          if (response?.unsupported || response?.supported === false) failure = new Error("Broker does not support thread/delete.");
          return response;
        }
        finally { clearTimeout(timeout); }
      } catch (error) {
        if (client.closed || client.exitResolved || error.failureSource === "transport" || error.rpcCode === -32601) failure = error;
        throw error;
      }
    } });
  } finally { await client?.close().catch(() => {}); }
}

function acquireAutomaticLock(directory) {
  const lock = path.join(directory, ".retention-lock");
  const owner = `owner-${process.pid}-${randomUUID()}`, candidate = path.join(directory, `.${owner}`);
  fs.mkdirSync(candidate, { mode: 0o700 });
  try {
    fs.writeFileSync(path.join(candidate, owner), "", { flag: "wx", mode: 0o600 });
    try { fs.renameSync(candidate, lock); }
    catch (error) {
      if (!["EEXIST", "ENOTEMPTY", "EPERM", "EACCES"].includes(error.code)) throw error;
      realDirectory(lock);
      for (const name of fs.readdirSync(lock)) {
        const match = /^owner-(\d+)-[a-f0-9-]+$/.exec(name);
        if (!match || alive(Number(match[1]))) return null;
        try { fs.unlinkSync(path.join(lock, name)); } catch (error) { if (error.code !== "ENOENT") throw error; }
      }
      // Non-recursive removal cannot remove a competing process's new owner.
      try { fs.rmdirSync(lock); } catch (error) { if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error.code)) throw error; }
      return null;
    }
    return () => {
      fs.unlinkSync(path.join(lock, owner));
      try { fs.rmdirSync(lock); } catch (error) { if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error.code)) throw error; }
    };
  } finally {
    try { fs.unlinkSync(path.join(candidate, owner)); } catch { /* published */ }
    try { fs.rmdirSync(candidate); } catch { /* published */ }
  }
}

export async function runAutomaticRetention({ cwd = process.cwd(), now = Date.now(), env = process.env, broker, deleteThread } = {}) {
  let release;
  const failed = error => ({ jobsDeleted: 0, runsDeleted: 0, runSessionsDeleted: 0, markersDeleted: 0, snapshotsDeleted: 0, importsDeleted: 0, roomsDeleted: 0, admissionLocksDeleted: 0, approvalDirsDeleted: 0, threadsDeleted: 0, threadsSkipped: 0, bytesFreed: 0, roomsRetained: [], retained: [], errors: [errorEntry({ scope: "automatic-retention" }, error)] });
  try {
    const directory = path.join(resolveIsolatedCodexHome(env), "duet");
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    realDirectory(directory);
    release = acquireAutomaticLock(directory);
    if (!release) return { skipped: true, reason: "locked" };
    const token = randomUUID();
    const file = path.join(directory, "retention.json"), previous = readBookkeeping(file, value => Number.isFinite(Date.parse(value.lastRunAt)));
    const at = Number(new Date(now)), lastRun = Date.parse(previous?.lastRunAt);
    // Every detached prewarm gets a bounded maintenance pass, independently of
    // the 12-hour age-deletion throttle. The same lock serializes both paths.
    const maintenance = await maintainStaleJobs({ env, now: at, directory, broker });
    if (Number.isFinite(lastRun) && at - lastRun < INTERVAL) return { skipped: true, reason: "interval", lastRunAt: previous.lastRunAt, ...maintenance };
    const plan = planRetention({ now: at, env });
    plan[CONTEXT].crewMaintained = true;
    function save(lastReport) {
      const temporary = path.join(directory, `.retention-${token}.tmp`);
      try {
        fs.writeFileSync(temporary, `${JSON.stringify({ lastRunAt: new Date(at).toISOString(), lastReport }, null, 2)}\n`, { flag: "wx", mode: 0o600 });
        fs.renameSync(temporary, file);
      } finally { try { fs.unlinkSync(temporary); } catch { /* already renamed */ } }
    }
    save(null); // Reserve this interval even if the detached process is interrupted.
    const report = deleteThread ? await applyRetention(plan, { deleteThread }) : await applyRetentionWithBroker(plan, { cwd, env, broker });
    report.jobsReconciled = maintenance.jobsReconciled;
    report.workspacesDeleted = maintenance.workspacesDeleted;
    report.reconciliationAttempts = maintenance.reconciliationAttempts;
    report.markersDeleted += maintenance.markersDeleted;
    report.bytesFreed += maintenance.bytesFreed;
    report.errors.push(...maintenance.errors);
    save(report);
    return report;
  } catch (error) { return failed(error); }
  finally {
    try { release?.(); } catch { /* best effort */ }
  }
}
