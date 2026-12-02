import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { resolveIsolatedCodexHome } from "./codex-home.mjs";
import { resolveJobFile, resolveStateRoot, trustedLegacyWorkspace, validMigrationMarker, unresolvedTask } from "./state.mjs";

export function resolveSessionMarkersRoot(env = process.env) {
  return path.join(resolveIsolatedCodexHome(env), "duet", "sessions");
}

const safeSegment = value => typeof value === "string" && /^[A-Za-z0-9._-]{1,128}$/.test(value) && value !== "." && value !== "..";
function privateDirectory(directory) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(directory).isDirectory()) throw new Error("Marker directory must not be a symlink.");
  fs.chmodSync(directory, 0o700);
}
function requireCanonicalRoot(root, env = process.env) {
  if (fs.realpathSync(root) !== path.join(fs.realpathSync(resolveIsolatedCodexHome(env)), "duet", "sessions")) {
    throw new Error("Session marker root must stay inside the isolated home without symlinks.");
  }
}

// Pane discovery only: no prompt beyond the existing shortened summary, no
// dependency on the pane being installed or running.
export function writeSessionMarker(job) {
  if (!safeSegment(job.sessionId) || !safeSegment(job.id)) return;
  let temporary;
  try {
    const root = resolveSessionMarkersRoot(), directory = path.join(root, job.sessionId);
    privateDirectory(path.dirname(root));
    privateDirectory(root);
    requireCanonicalRoot(root);
    privateDirectory(directory);
    const marker = {
      v: 1,
      jobId: job.id,
      jobFile: resolveJobFile(job.workspaceRoot, job.id),
      logFile: job.logFile ? path.resolve(job.logFile) : null,
      title: job.title,
      summary: job.summary,
      ...(job.agentName ? { name: job.agentName } : {}),
      workspaceRoot: path.resolve(job.workspaceRoot),
      createdAt: job.createdAt
    };
    temporary = path.join(directory, `.${job.id}.${randomUUID()}.tmp`);
    fs.writeFileSync(temporary, `${JSON.stringify(marker)}\n`, { flag: "wx", mode: 0o600 });
    fs.renameSync(temporary, path.join(directory, `${job.id}.json`));
  } catch (error) {
    try { process.stderr.write(`Session marker not written: ${String(error.message).replace(/[\r\n]+/g, " ")}\n`); } catch { /* best effort */ }
  } finally {
    if (temporary) { try { fs.unlinkSync(temporary); } catch { /* renamed or unavailable */ } }
  }
}

// An older marker can still point at the destination while its worker is
// being served in place. A missing destination file alone cannot retire it.
export function pendingMarkerJob(workspace, jobId) {
  const file = path.join(workspace, ".legacy-migration.json"), stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return false;
  if (!stat.isFile()) return true;
  let migration;
  try { migration = JSON.parse(fs.readFileSync(file, "utf8")); }
  catch { return true; }
  return !validMigrationMarker(workspace, migration) || migration.pending.some(item => item.id === jobId);
}

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code !== "ESRCH"; }
}

const TERMINAL_STATUSES = new Set(["completed", "failed", "cancelled", "interrupted", "blocked", "needs_input", "error"]);

function indexedMarkerJobProtected(workspace, jobId, privateJob = null) {
  const file = path.join(workspace, "state.json"), stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return privateJob === null;
  if (!stat.isFile()) return true;
  let state;
  try { state = JSON.parse(fs.readFileSync(file, "utf8")); }
  catch { return true; }
  if (!state || typeof state !== "object" || Array.isArray(state) || !Array.isArray(state.jobs)) return true;
  if (state.jobs.some(job => !job || typeof job !== "object" || Array.isArray(job) || !safeSegment(job.id))) return true;
  const matches = state.jobs.filter(job => job.id === jobId);
  if (matches.length > 1) return true;
  if (!matches.length) return false;
  const job = matches[0];
  return typeof job.status !== "string" || !TERMINAL_STATUSES.has(job.status) ||
    Boolean(job.ownerAttached) || processAlive(job.pid) || processAlive(job.launcherPid) ||
    unresolvedTask(privateJob ? { ...job, ...privateJob } : job);
}

export function markerJobProtected(target, env) {
  if (!target.endsWith(".json")) return false;
  const marker = JSON.parse(fs.readFileSync(target, "utf8"));
  if (marker === null || typeof marker !== "object") return true;
  // A payload that names no job ({} or []) cannot belong to a live job, so it
  // ages out like any stale marker. One that claims a job but fails the checks
  // below is retained for diagnosis.
  if (Array.isArray(marker) ? marker.length === 0 : !["v", "jobId", "jobFile"].some(key => Object.hasOwn(marker, key))) return false;
  if (Array.isArray(marker)) return true;
  if (marker.v !== undefined && marker.v !== 1) return true;
  const file = marker.jobFile;
  if (!safeSegment(marker.jobId) || typeof file !== "string" || !path.isAbsolute(file) ||
      path.basename(target) !== `${marker.jobId}.json` || path.basename(file) !== path.basename(target)) return true;
  const jobs = path.dirname(file), workspace = path.dirname(jobs);
  if (path.basename(jobs) !== "jobs" ||
      (path.dirname(workspace) !== resolveStateRoot(env) && !trustedLegacyWorkspace(workspace, env))) return true;
  if (!fs.lstatSync(jobs, { throwIfNoEntry: false })?.isDirectory() || fs.realpathSync(jobs) !== jobs ||
      fs.existsSync(path.join(workspace, ".state-lock"))) return true;
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return pendingMarkerJob(workspace, marker.jobId) || indexedMarkerJobProtected(workspace, marker.jobId);
  if (!stat.isFile()) return true;
  const job = JSON.parse(fs.readFileSync(file, "utf8"));
  if (!job || typeof job !== "object" || Array.isArray(job)) return true;
  if (typeof job.status !== "string" || !TERMINAL_STATUSES.has(job.status) ||
      (job.id !== undefined && job.id !== marker.jobId) ||
      Boolean(job.ownerAttached) || processAlive(job.pid) || processAlive(job.launcherPid) || unresolvedTask(job)) return true;
  return indexedMarkerJobProtected(workspace, marker.jobId, job);
}

// Both the dry run and pruning inspect only regular files beneath real marker
// directories. Never recursively remove a session: a concurrent writer wins.
export function planSessionMarkers(cutoff, { env = process.env } = {}) {
  const markers = [], errors = [];
  try {
    const root = resolveSessionMarkersRoot(env);
    requireCanonicalRoot(root, env);
    if (!fs.lstatSync(root).isDirectory()) throw new Error("Invalid session marker root.");
    for (const session of fs.readdirSync(root, { withFileTypes: true })) {
      if (!session.isDirectory()) continue;
      const directory = path.join(root, session.name);
      try {
        for (const file of fs.readdirSync(directory, { withFileTypes: true })) {
          if (!file.isFile() || !(file.name.endsWith(".json") || /^\..*\.tmp$/.test(file.name))) continue;
          const target = path.join(directory, file.name);
          try {
            const stat = fs.lstatSync(target);
            if (stat.isFile() && stat.mtimeMs < cutoff && !markerJobProtected(target, env)) markers.push({ path: target, bytes: stat.size });
          } catch (error) { if (error.code !== "ENOENT") errors.push({ path: target, message: error.message }); }
        }
      } catch (error) { errors.push({ path: directory, message: error.message }); }
    }
  } catch (error) { if (error.code !== "ENOENT") errors.push({ message: error.message }); }
  return { markers, errors };
}

export function pruneSessionMarkers(maxAgeMs, { now = Date.now(), env = process.env, files = null } = {}) {
  const result = { markersDeleted: 0, bytesFreed: 0, errors: [] };
  if (!Number.isFinite(maxAgeMs) || maxAgeMs < 0) return result;
  const cutoff = Number(now) - maxAgeMs;
  const planned = planSessionMarkers(cutoff, { env });
  result.errors.push(...planned.errors);
  const selected = files && new Set(files.map(file => file.path));
  for (const marker of planned.markers) {
    if (selected && !selected.has(marker.path)) continue;
    try {
      const directory = path.dirname(marker.path);
      requireCanonicalRoot(resolveSessionMarkersRoot(env), env);
      if (!fs.lstatSync(directory).isDirectory()) continue;
      const stat = fs.lstatSync(marker.path);
      if (!stat.isFile() || stat.mtimeMs >= cutoff || markerJobProtected(marker.path, env)) continue;
      fs.unlinkSync(marker.path);
      result.markersDeleted += 1;
      result.bytesFreed += stat.size;
      try { fs.rmdirSync(directory); }
      catch (error) { if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error.code)) throw error; }
    } catch (error) { if (error.code !== "ENOENT") result.errors.push({ path: marker.path, message: error.message }); }
  }
  return result;
}
