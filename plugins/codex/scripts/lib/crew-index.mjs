import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { resolveIsolatedCodexHome } from "./codex-home.mjs";

const segment = value => typeof value === "string" && /^[A-Za-z0-9._-]{1,128}$/.test(value) && value !== "." && value !== "..";
const jobId = value => typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const string = value => typeof value === "string" ? value : null;
function time(value) {
  const ms = typeof value === "string" ? Date.parse(value) : value;
  return Number.isSafeInteger(ms) ? ms : null;
}

// Keep this an allowlist. In particular, an owner token is never a session ID,
// and neither the job summary nor a question's text belongs in the public view.
export function crewEntry(job, stateDir, now) {
  if (!segment(job.sessionId) || !jobId(job.id) || !string(job.workspaceRoot) || !path.isAbsolute(job.workspaceRoot)) return null;
  const active = job.status === "running" || job.status === "queued";
  // A task launcher's provisional child PID can precede the worker's claim.
  // Foreground reviews already have their wrapper when admission queues them.
  const pid = job.status === "queued" && job.jobClass !== "review" ? job.executionClaim?.pid : job.pid;
  const pending = job.pendingQuestion, deadline = time(pending?.expiresAt);
  const question = active && string(pending?.id) && pending.answer === undefined && (deadline === null || now < deadline)
    ? { id: pending.id, kind: ["approval", "action-approval"].includes(pending.kind) ? pending.kind : "question",
        askedAt: time(pending.askedAt), expiresAt: deadline } : null;
  const state = active ? question ? "waiting" : "running"
    : job.status === "needs_input" ? "waiting"
    : job.status === "completed" ? "done"
    : ["cancelled", "interrupted"].includes(job.status) ? "stopped" : "failed";
  const lease = active ? time(job.leaseExpiresAt) : null;
  const leaseSec = Number.isFinite(job.leaseSec) && job.leaseSec >= 0 ? job.leaseSec : 180;
  const request = job.request, tier = request?.serviceTier ?? job.serviceTier;
  const runDir = job.runStateDir ?? stateDir;
  const title = string(job.title)?.replace(/\s+/gu, " ").trim();
  const createdAt = time(job.createdAt) ?? 0;
  return {
    v: 1, jobId: job.id, sessionId: job.sessionId, name: string(job.agentName),
    title: title ? Array.from(title).slice(0, 120).join("") : null,
    kind: string(job.kind) ?? string(job.jobClass) ?? "task",
    purpose: request?.roundtable ? "roundtable" : string(job.purpose),
    backend: (request?.backend ?? job.backend) === "antigravity" ? "antigravity" : "codex",
    role: string(job.role ?? request?.role), model: string(request?.model ?? job.model), effort: string(request?.effort ?? job.effort),
    speed: tier === "ultrafast" ? "ultrafast" : tier === "priority" || tier === "fast" ? "fast" : "normal",
    dispatch: { sessionId: string(job.dispatchSessionId), toolUseId: string(job.dispatchToolUseId), native: Boolean(job.dispatchNonce) },
    threadId: string(job.threadId), followUpOf: string(job.followUpOf),
    round: Number.isSafeInteger(job.round) && job.round > 0 ? job.round : 1,
    run: segment(job.runId) && string(runDir) && path.isAbsolute(runDir)
      ? { id: job.runId, dir: path.join(runDir, "runs", job.runId) } : null,
    workspaceRoot: job.workspaceRoot, jobFile: path.join(stateDir, "jobs", job.id + ".json"),
    state, status: string(job.status) ?? "error",
    pid: active && Number.isSafeInteger(pid) && pid > 0 ? pid : null,
    expiresAt: lease === null ? null : lease + Math.floor(leaseSec * 250) + 10000,
    question, createdAt, startedAt: time(job.startedAt), endedAt: time(job.completedAt), updatedAt: time(job.updatedAt) ?? createdAt
  };
}

let warned = false;
export function crewWarning() {
  if (warned) return;
  warned = true;
  try { fs.writeSync(2, "[fugato] Crew index unavailable. Execution continues.\n"); } catch { /* optional */ }
}

const stat = file => fs.lstatSync(file, { throwIfNoEntry: false });

// Check each parent before creating or opening anything below it. The home
// resolver canonicalizes existing ancestors, including a configured home alias.
function directory(home, parts, create) {
  if (create && !stat(home)) fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const duet = path.join(home, "duet");
  let current = home;
  for (const part of ["duet", "crew", ...parts]) {
    current = path.join(current, part);
    let info = stat(current);
    if (!info) {
      if (!create) return null;
      try { fs.mkdirSync(current, { mode: 0o700 }); }
      catch (error) { if (error.code !== "EEXIST") throw error; }
      info = fs.lstatSync(current);
    }
    if (!info.isDirectory()) throw new Error("Unsafe crew directory.");
    if (create && current !== duet && process.platform !== "win32") {
      if (!(info.mode & 0o200)) throw new Error("Read-only crew directory.");
      if ((info.mode & 0o777) !== 0o700) fs.chmodSync(current, 0o700);
    }
  }
  return current;
}

function read(file, info = stat(file)) {
  if (!info) return null;
  if (!info.isFile()) throw new Error("Unsafe crew file.");
  // A corrupted index must not turn a lease renewal into an unbounded read.
  if (info.size > 65536) { crewWarning(); return null; }
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const bytes = Buffer.allocUnsafe(info.size);
    const length = fs.readSync(fd, bytes, 0, bytes.length, 0);
    return JSON.parse(bytes.toString("utf8", 0, length));
  } catch (error) {
    if (error instanceof SyntaxError) { crewWarning(); return null; }
    throw error;
  } finally { fs.closeSync(fd); }
}

function replace(file, entry) {
  const temporary = path.join(path.dirname(file), "." + randomUUID() + ".tmp");
  try {
    fs.writeFileSync(temporary, JSON.stringify(entry) + "\n", { flag: "wx", mode: 0o600 });
    fs.renameSync(temporary, file);
  } catch (error) {
    try { fs.unlinkSync(temporary); } catch { /* best effort */ }
    throw error;
  }
}

export function removeCrewJob(job, env = process.env) {
  if (!segment(job?.sessionId) || !jobId(job.id)) return;
  try {
    const jobs = directory(resolveIsolatedCodexHome(env), [job.sessionId, "jobs"], false);
    if (!jobs) return;
    const file = path.join(jobs, job.id + ".json");
    if (stat(file)?.isFile()) fs.unlinkSync(file);
  } catch { crewWarning(); }
}

// A previously certified session needs another inventory after a failed
// publication. Dispatch itself must never create a coverage file.
function invalidateCoverage(sessionId) {
  try {
    const session = directory(resolveIsolatedCodexHome(), [sessionId], false);
    if (!session) return;
    const file = path.join(session, "session.json"), current = read(file);
    if (current?.v !== 1 || current.sessionId !== sessionId || current.complete !== true) return;
    try { replace(file, { v: 1, sessionId, complete: false, updatedAt: Date.now() }); }
    catch { fs.unlinkSync(file); }
  } catch { /* The publication failure has already been reported. */ }
}

// Only the caller's workspace lock serializes publishers. Other processes can
// answer a question, renew the lease or finish a turn between any two calls.
export function publishCrewJob(stateDir, job, previous, { onlyChanges = false, workspaceDir = null } = {}) {
  try {
    if (!segment(job.sessionId)) return false;
    const now = Date.now(), entry = crewEntry(job, stateDir, now);
    if (!entry) throw new Error("Incomplete crew record.");
    if (onlyChanges && previous && isDeepStrictEqual(entry, crewEntry(previous, stateDir, now))) return true;
    // Heartbeats already resolved the canonical <home>/duet/state/<workspace>.
    // The actual job directory may be legacy, so never derive home from it.
    const home = workspaceDir ? path.resolve(workspaceDir, "../../..") : resolveIsolatedCodexHome();
    const jobs = directory(home, [job.sessionId, "jobs"], true);
    const file = path.join(jobs, job.id + ".json");
    const stored = read(file);
    const covered = entry.expiresAt === null ? stored?.expiresAt === null
      : Number.isSafeInteger(stored?.expiresAt) && time(job.leaseExpiresAt) <= stored.expiresAt && stored.expiresAt <= entry.expiresAt;
    if (covered && Number.isSafeInteger(stored.updatedAt) &&
        isDeepStrictEqual({ ...stored, updatedAt: entry.updatedAt, expiresAt: entry.expiresAt }, entry)) {
      // Coalesce active heartbeats as before. An inventory or a terminal
      // update also needs to reestablish freshness for subsequent lookups.
      if (previous && ["queued", "running"].includes(job.status)) return true;
      const record = stat(entry.jobFile);
      if (!record || record.mtimeMs <= fs.lstatSync(file).mtimeMs) return true;
    }
    replace(file, entry);
    return true;
  } catch {
    crewWarning();
    removeCrewJob(job);
    invalidateCoverage(job.sessionId);
    return false;
  } finally {
    if (previous && previous.sessionId !== job.sessionId) removeCrewJob(previous);
  }
}

// Only SessionStart creates coverage metadata. A failed or incomplete inventory
// must be retried on a later resume even if some entries were published.
export function startCrewSession(sessionId, inventory = null, { refresh = false } = {}) {
  if (!segment(sessionId)) return;
  try {
    const home = resolveIsolatedCodexHome(), session = directory(home, [sessionId], true);
    const file = path.join(session, "session.json");
    if (!inventory && stat(file)) return;
    const current = read(file);
    if (current?.v === 1 && current.sessionId === sessionId && current.complete === true) {
      if (!refresh && crewSessionWorkspaces(sessionId) !== null) return;
      replace(file, { v: 1, sessionId, complete: false, updatedAt: Date.now() });
    }
    let complete = true;
    try {
      if (inventory) complete = inventory(sessionId) && indexedWorkspaces(home, sessionId, Infinity, true) !== null;
    } catch { complete = false; crewWarning(); }
    replace(file, { v: 1, sessionId, complete, updatedAt: Date.now() });
  } catch { crewWarning(); }
}

// Pre-index writers still publish task markers. Check both inventories on
// every use, including while detached SessionStart is still pending.
function indexedWorkspaces(home, sessionId, deadline, allowEmpty = false) {
  const root = path.join(home, "duet", "state"), jobs = directory(home, [sessionId, "jobs"], false);
  if (!jobs && !allowEmpty) return null;
  const workspaces = new Set(), files = new Map();
  if (jobs) {
    if (!stat(root)?.isDirectory()) return null;
    const entries = fs.opendirSync(jobs);
    try {
      let count = 0;
      for (let item; (item = entries.readSync());) {
        if (++count > 2000 || Date.now() >= deadline || !item.isFile() ||
            !item.name.endsWith(".json") || !jobId(item.name.slice(0, -5))) return null;
        const file = path.join(jobs, item.name), info = fs.lstatSync(file), entry = read(file, info);
        if (entry?.v !== 1 || entry.sessionId !== sessionId || entry.jobId !== item.name.slice(0, -5) ||
            typeof entry.jobFile !== "string") return null;
        const dir = path.dirname(path.dirname(entry.jobFile));
        if (path.dirname(dir) !== root || entry.jobFile !== path.join(dir, "jobs", item.name) ||
            !stat(dir)?.isDirectory() || !stat(path.dirname(entry.jobFile))?.isDirectory()) return null;
        const record = stat(entry.jobFile);
        // Index-only reservations are valid. A newer private file may have
        // been written by a process that knows nothing about this index.
        if (record && (!record.isFile() || record.mtimeMs > info.mtimeMs)) return null;
        files.set(item.name, entry.jobFile);
        workspaces.add(dir);
      }
    } finally { entries.closeSync(); }
  }
  const markers = path.join(home, "duet", "sessions"), folder = path.join(markers, sessionId);
  for (const dir of [markers, folder]) {
    const info = stat(dir);
    if (!info) return [...workspaces];
    if (!info.isDirectory()) return null;
  }
  const entries = fs.opendirSync(folder);
  try {
    for (let item; (item = entries.readSync());) {
      if (Date.now() >= deadline || !item.isFile() || !files.has(item.name)) return null;
      const marker = read(path.join(folder, item.name));
      if (marker?.jobId !== item.name.slice(0, -5) || marker.jobFile !== files.get(item.name)) return null;
    }
  } finally { entries.closeSync(); }
  return [...workspaces];
}

// Ending hooks may narrow their search to these workspaces. Never return a
// partial list or use the published status, owner or PID as job evidence.
export function crewSessionWorkspaces(sessionId, env, deadline = Infinity) {
  if (!segment(sessionId)) return null;
  try {
    const home = resolveIsolatedCodexHome(env), session = directory(home, [sessionId], false);
    if (!session) return null;
    const metadata = path.join(session, "session.json"), coverage = read(metadata);
    if (coverage?.v !== 1 || coverage.sessionId !== sessionId || coverage.complete !== true ||
        !Number.isSafeInteger(coverage.updatedAt)) return null;
    const workspaces = indexedWorkspaces(home, sessionId, deadline);
    return isDeepStrictEqual(read(metadata), coverage) ? workspaces : null;
  } catch { return null; }
}

// Never recursively remove a session. A new job, a temporary file or an
// unrecognized child keeps the directory in place.
function pruneEmptySession(session, jobs, cutoff) {
  const metadata = path.join(session, "session.json"), info = stat(metadata);
  if (stat(session).mtimeMs >= cutoff || (jobs && stat(jobs).mtimeMs >= cutoff) ||
      (info && (!info.isFile() || info.mtimeMs >= cutoff))) return;
  if (fs.readdirSync(session).some(name => !["session.json", "jobs"].includes(name))) return;
  if (jobs) fs.rmdirSync(jobs);
  if (info) fs.unlinkSync(metadata);
  fs.rmdirSync(session);
}

// A nonempty cursor continues this sweep. Return to the beginning only
// after reaching the end, so retirement can date a whole traversal.
export function pruneCrewIndex({ env, cutoff, removeIfGone, after = "", deadline = Infinity, limit = 100 }) {
  let cursor = after, scanned = 0, failed = false;
  try {
    const home = resolveIsolatedCodexHome(env), root = directory(home, [], false);
    if (!root) return { cursor: "", complete: true, failed };
    const sessions = fs.readdirSync(root, { withFileTypes: true })
      .filter(item => item.isDirectory() && segment(item.name)).map(item => item.name + "/").sort();
    for (const prefix of sessions) {
      if (prefix === after || (prefix < after && !after.startsWith(prefix))) continue;
      if (scanned >= limit || Date.now() >= deadline) return { cursor, complete: false, failed };
      const sessionId = prefix.slice(0, -1);
      try {
        const session = directory(home, [sessionId], false);
        if (!session) continue;
        const jobs = directory(home, [sessionId, "jobs"], false);
        const names = jobs ? fs.readdirSync(jobs).sort() : [];
        if (!names.length) {
          scanned++;
          cursor = prefix;
          pruneEmptySession(session, jobs, cutoff);
        }
        for (const name of names) {
          const key = prefix + name;
          if (key <= after) continue;
          if (scanned >= limit || Date.now() >= deadline) return { cursor, complete: false, failed };
          scanned++;
          cursor = key;
          if (!name.endsWith(".json") || !jobId(name.slice(0, -5))) continue;
          try {
            const file = path.join(jobs, name), entry = read(file);
            if (entry?.v !== 1 || entry.sessionId !== sessionId || entry.jobId !== name.slice(0, -5)) continue;
            removeIfGone(entry, () => {
              if (directory(home, [sessionId, "jobs"], false) && isDeepStrictEqual(read(file), entry)) fs.unlinkSync(file);
            });
          } catch (error) {
            if (error.code !== "ENOENT") { failed = true; crewWarning(); }
          }
        }
      } catch (error) {
        if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error.code)) { failed = true; crewWarning(); }
      }
    }
  } catch { failed = true; crewWarning(); }
  return { cursor: "", complete: true, failed };
}
