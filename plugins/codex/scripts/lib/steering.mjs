import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { answerableQuestion } from "./job-runtime.mjs";
import { redactActivity } from "./activity.mjs";
import { redactReportText } from "./worker-report.mjs";
import { resolveJobFile, tryAcquirePidLock } from "./state.mjs";

const ACTIVE = new Set(["queued", "running"]);
const TERMINAL = new Set(["applied", "deferred", "failed", "unknown"]);
const GEMINI_SOURCES = new Set(["chair-steer", "denial-guidance"]);
const GEMINI_DELIVERY_ID = /^[A-Za-z0-9._:-]{1,64}$/;
const MAX_DELIVERIES = 256;
const digest = text => createHash("sha256").update(text).digest("hex");
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const read = file => JSON.parse(fs.readFileSync(file, "utf8"));
const inboxPath = jobFile => jobFile.replace(/\.json$/, ".steering.json");
const now = () => new Date().toISOString();

function persist(file, value) {
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    const fd = fs.openSync(temporary, "wx", 0o600);
    try { fs.writeFileSync(fd, JSON.stringify(value) + "\n"); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
    fs.renameSync(temporary, file);
    // Flush the rename as well as the data before acknowledging a handoff.
    if (process.platform !== "win32") {
      const directory = fs.openSync(path.dirname(file), "r");
      try { fs.fsyncSync(directory); } finally { fs.closeSync(directory); }
    }
  } finally { fs.rmSync(temporary, { force: true }); }
}

async function locked(jobFile, action, { requireJob = true, createDir = false } = {}) {
  const file = inboxPath(jobFile), deadline = Date.now() + 2000;
  if (createDir) fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  let release;
  while (!(release = tryAcquirePidLock(`${file}.lock`))) {
    if (Date.now() >= deadline) throw new Error("Fugato steering inbox is busy.");
    await pause(10);
  }
  try {
    let inbox;
    try { inbox = read(file); }
    catch (error) { if (error.code !== "ENOENT") throw error; inbox = { version: 1, deliveries: [] }; }
    if (inbox.version !== 1 || !Array.isArray(inbox.deliveries)) throw new Error("Invalid Fugato steering inbox.");
    // Compact terminal rows from older inboxes too, without losing receipts.
    let compacted = false;
    for (const row of inbox.deliveries) if (TERMINAL.has(row.status) && typeof row.text === "string") {
      redact(row); compacted = true;
    }
    let job = null;
    if (requireJob) job = read(jobFile);
    else {
      try { job = read(jobFile); }
      catch (error) { if (error.code !== "ENOENT") throw error; }
    }
    const result = action(inbox, job);
    if (result.changed || compacted) persist(file, inbox);
    return result.value;
  } finally { release(); }
}

const receipt = (jobId, row, fallback = false) => ({ jobId, deliveryId: row.deliveryId,
  status: row.status === "submitting" ? "unknown" : row.status, fallback, reason: row.reason ?? null });
function redact(row) {
  if (typeof row.text === "string") { row.textHash = digest(row.text); delete row.text; }
}
function finish(row, status, reason) {
  Object.assign(row, { status, reason, updatedAt: now() });
  redact(row);
}

// An RPC error is proof of rejection only when it came from the runtime, not
// a broker wrapping a lost connection. All other failures forbid replay.
function runtimeRejection(error) {
  return Number.isInteger(error.rpcCode) && !error.code && !error.failureSource
    // The broker can wrap a JSONL parser error in -32000 without transportCode.
    // Its message may quote malformed input containing rejection-like text.
    && !/^Failed to parse codex app-server JSONL:/i.test(error.message);
}
function endedRejection(error) {
  return runtimeRejection(error)
    && /\bno active turn\b|\bturn (?:has |already )?(?:ended|completed|finished)\b|expected[_ ]?turn[_ ]?id.*(?:mismatch|does not match)|(?:mismatch|does not match).*expected[_ ]?turn[_ ]?id/i.test(error.message);
}

function sanitizeGeminiText(text) {
  return redactActivity(text).replace(/\s+/g, " ").trim();
}

function validateGeminiNoteText(text) {
  if (typeof text !== "string" || text.length > 65536 || !sanitizeGeminiText(text)) {
    throw new Error("Gemini note requires non-empty displayable text of at most 65536 characters.");
  }
}

function validateGeminiSource(source) {
  if (!GEMINI_SOURCES.has(source)) {
    throw new Error(`Unsupported Gemini note source: ${String(source)}.`);
  }
}

const antigravityTurnSubmitted = job => Boolean(
  job && ACTIVE.has(job.status) && !job.cancelRequested && job.threadId && job.turnId && job.turnSubmission
);

export async function queueGeminiNote(cwd, jobId, text, { source = "chair-steer", deliveryId = null, sessionId = null, ownerId = null, handoff = false } = {}) {
  validateGeminiNoteText(text);
  validateGeminiSource(source);
  const id = deliveryId ?? randomUUID();
  if (typeof id !== "string" || !GEMINI_DELIVERY_ID.test(id)) {
    throw new Error("Gemini steering delivery ID must be 1 to 64 characters matching [A-Za-z0-9._:-].");
  }
  const jobFile = resolveJobFile(cwd, jobId);
  return locked(jobFile, (inbox, job) => {
    if (handoff && (job.sessionId !== sessionId || (ownerId && job.ownerId !== ownerId))) {
      throw new Error("Fugato steering job ownership changed.");
    }
    const existing = inbox.deliveries.find(row => row.deliveryId === id);
    if (existing) {
      if ((existing.textHash ?? digest(existing.text)) !== digest(text)) {
        throw new Error("Steering delivery ID already belongs to different text.");
      }
      if (handoff) {
        const fallback = existing.status === "deferred" && !existing.fallbackClaimedAt;
        if (fallback) existing.fallbackClaimedAt = now();
        return { changed: fallback, value: receipt(jobId, existing, fallback) };
      }
      return {
        changed: false,
        value: { id: existing.deliveryId, deliveryId: existing.deliveryId, status: receipt(jobId, existing).status, fallback: false, reason: existing.reason ?? null, source: existing.source ?? source, at: existing.at ?? null }
      };
    }
    let deferReason = null;
    if (inbox.sealedAt) deferReason = "no_active_turn";
    else if (handoff) {
      if (job.request?.permissionPolicy) deferReason = "permission_mapping";
      else if (answerableQuestion(job)) deferReason = "pending_question";
      else if (!antigravityTurnSubmitted(job)) deferReason = "no_active_turn";
    }
    if (deferReason) {
      const at = now();
      if (inbox.deliveries.length < MAX_DELIVERIES) {
        const row = {
          deliveryId: id, text, at, status: "queued", source,
          sessionId: sessionId ?? job?.sessionId ?? null,
          ownerId: ownerId ?? job?.ownerId ?? null
        };
        finish(row, "deferred", deferReason);
        row.fallbackClaimedAt = now();
        inbox.deliveries.push(row);
        return {
          changed: true,
          value: handoff
            ? receipt(jobId, row, true)
            : { id: row.deliveryId, deliveryId: row.deliveryId, status: row.status, fallback: true, source: row.source, at: row.at, reason: row.reason ?? null }
        };
      }
      const deferred = { deliveryId: id, status: "deferred", reason: deferReason };
      return {
        changed: false,
        value: handoff ? receipt(jobId, deferred, true) : { id, ...deferred, fallback: true, source, at }
      };
    }
    if (inbox.deliveries.length >= MAX_DELIVERIES) {
      const full = { deliveryId: id, status: "failed", reason: "inbox_full" };
      return { changed: false, value: handoff ? receipt(jobId, full) : { id, ...full, fallback: false, source, at: now() } };
    }
    const at = now();
    const row = {
      deliveryId: id, text, at, status: "queued", source,
      sessionId: sessionId ?? job?.sessionId ?? null,
      ownerId: ownerId ?? job?.ownerId ?? null
    };
    inbox.deliveries.push(row);
    return {
      changed: true,
      value: handoff
        ? receipt(jobId, row, false)
        : { id: row.deliveryId, deliveryId: row.deliveryId, status: row.status, fallback: false, source: row.source, at: row.at, reason: row.reason ?? null }
    };
  }, { requireJob: handoff, createDir: !handoff });
}

export async function drainGeminiNotes(cwd, jobId, { turnId = null, reserveForReply = false } = {}) {
  if (!cwd || !jobId) return [];
  const jobFile = resolveJobFile(cwd, jobId);
  if (!fs.existsSync(inboxPath(jobFile))) return [];
  return locked(jobFile, (inbox, job) => {
    if (inbox.sealedAt || !job || job.id !== jobId
        || (job.request?.backend ?? job.backend) !== "antigravity"
        || !ACTIVE.has(job.status) || job.cancelRequested
        || (turnId && job.turnId !== turnId)) {
      return { changed: false, value: [] };
    }
    const drained = [];
    const appliedAt = now();
    for (const row of inbox.deliveries) {
      if (row.status !== "queued" || typeof row.text !== "string" || !sanitizeGeminiText(row.text)) continue;
      drained.push({
        id: row.deliveryId,
        text: redactReportText(row.text),
        source: GEMINI_SOURCES.has(row.source) ? row.source : "chair-steer",
        at: row.at ?? appliedAt
      });
      if (reserveForReply) Object.assign(row, { status: "submitting", updatedAt: appliedAt });
      else {
        finish(row, "applied", null);
        row.appliedAt = appliedAt;
      }
    }
    return { changed: drained.length > 0, value: drained };
  }, { requireJob: false });
}

export async function acknowledgeGeminiReply(cwd, jobId, notes) {
  const ids = new Set(notes.map(note => note.id));
  await locked(resolveJobFile(cwd, jobId), inbox => {
    let changed = false;
    for (const row of inbox.deliveries) {
      if (row.status !== "submitting" || !ids.has(row.deliveryId)) continue;
      finish(row, "applied", null);
      row.appliedAt = row.updatedAt;
      changed = true;
    }
    return { changed };
  }, { requireJob: false });
}

export async function finalizeUnconsumedGeminiNotes(cwd, jobId) {
  if (!cwd || !jobId) return [];
  const jobFile = resolveJobFile(cwd, jobId);
  return locked(jobFile, inbox => {
    const unconsumed = [];
    const endedAt = now();
    let changed = false;
    if (!inbox.sealedAt) {
      inbox.sealedAt = endedAt;
      changed = true;
    }
    for (const row of inbox.deliveries) {
      const uncertain = row.status === "submitting";
      if ((!uncertain && row.status !== "queued") || typeof row.text !== "string") continue;
      // Denial guidance already travels with its blocker or deniedActions entry.
      if ((uncertain || row.source !== "denial-guidance") && sanitizeGeminiText(row.text)) {
        unconsumed.push({ id: row.deliveryId, text: redactReportText(row.text), ...(uncertain ? { status: "unknown" } : {}) });
      }
      if (uncertain) {
        finish(row, "unknown", "acknowledgement_missing");
        changed = true;
        continue;
      }
      finish(row, "deferred", "turn_ended");
      row.fallbackClaimedAt = endedAt;
      changed = true;
    }
    return { changed, value: unconsumed };
  }, { requireJob: false, createDir: true });
}

export async function handoffSteering(cwd, jobId, { deliveryId, text, sessionId, ownerId }) {
  if (typeof deliveryId !== "string" || !deliveryId.trim() || deliveryId.length > 512) throw new Error("steer requires a delivery ID of at most 512 characters.");
  if (typeof text !== "string" || !text.trim() || text.length > 65536) throw new Error("steer requires non-empty stdin of at most 65536 characters.");
  if (!sessionId) throw new Error("steer requires the owning Claude session.");
  const jobFile = resolveJobFile(cwd, jobId);
  const targetJob = read(jobFile);
  if ((targetJob.request?.backend ?? targetJob.backend) === "antigravity") {
    return queueGeminiNote(cwd, jobId, text, { source: "chair-steer", deliveryId, sessionId, ownerId, handoff: true });
  }
  const refused = await locked(jobFile, (inbox, job) => {
    if (job.sessionId !== sessionId || (ownerId && job.ownerId !== ownerId)) throw new Error("Fugato steering job ownership changed.");
    const existing = inbox.deliveries.find(row => row.deliveryId === deliveryId);
    if (existing) {
      if ((existing.textHash ?? digest(existing.text)) !== digest(text)) throw new Error("Steering delivery ID already belongs to different text.");
      return { changed: false };
    }
    if (inbox.deliveries.length >= MAX_DELIVERIES) return { changed: false,
      value: receipt(jobId, { deliveryId, status: "failed", reason: "inbox_full" }) };
    const row = { deliveryId, text, at: now(), status: "queued", sessionId, ownerId: job.ownerId };
    if (job.request?.permissionPolicy) finish(row, "deferred", "permission_mapping");
    else if (answerableQuestion(job)) finish(row, "deferred", "pending_question");
    else if (!ACTIVE.has(job.status) || !job.threadId || !job.turnId) finish(row, "deferred", "no_active_turn");
    inbox.deliveries.push(row);
    return { changed: true };
  });
  if (refused) return refused;
  // The sender holds the original host delivery until this bounded outcome.
  // If the worker never claimed it, withdrawing it under the same lock proves
  // that forwarding to the ordinary host queue cannot duplicate a steer.
  const deadline = Date.now() + 6000;
  for (;;) {
    const result = await locked(jobFile, (inbox, job) => {
      const row = inbox.deliveries.find(row => row.deliveryId === deliveryId);
      let changed = false;
      if (row.status === "queued" && (!ACTIVE.has(job.status) || answerableQuestion(job) || Date.now() >= deadline)) {
        finish(row, "deferred", answerableQuestion(job) ? "pending_question" : "not_submitted"); changed = true;
      } else if (row.status === "submitting" && Date.now() >= deadline) {
        finish(row, "unknown", "acknowledgement_missing"); changed = true;
      }
      if (["queued", "submitting"].includes(row.status)) return { changed, value: null };
      const fallback = row.status === "deferred" && !row.fallbackClaimedAt;
      if (fallback) { row.fallbackClaimedAt = now(); changed = true; }
      return { changed, value: receipt(jobId, row, fallback) };
    });
    if (result) return result;
    await pause(50);
  }
}

// Only the worker owning the app-server connection calls this. The write-ahead
// submitting state survives a crash and is never submitted again on restart.
export function startSteeringDrain(cwd, jobId, { threadId, turnId, request, onError = () => {} }) {
  const jobFile = resolveJobFile(cwd, jobId);
  let stopped = false, pending = null, idle = null, skipped = 0;
  const drain = async () => {
    while (!stopped) {
      // persist() publishes by rename. Only cache the generation observed
      // BEFORE a locked empty read, so a concurrent publish wakes the next poll.
      const info = fs.statSync(inboxPath(jobFile), { bigint: true, throwIfNoEntry: false });
      if (!info) { idle = null; return; }
      const generation = `${info.dev}:${info.ino}:${info.ctimeNs}:${info.mtimeNs}:${info.size}`;
      // Recheck once a second even on filesystems with coarse timestamps
      // and recycled inode numbers, well inside the sender's six-second wait.
      if (idle === generation && ++skipped < 10) return;
      skipped = 0;
      const row = await locked(jobFile, (inbox, job) => {
        const row = inbox.deliveries.find(row => row.status === "queued");
        if (!row || stopped) return { changed: false, value: null };
        if (job.sessionId !== row.sessionId || job.ownerId !== row.ownerId) finish(row, "failed", "ownership_changed");
        else if (job.request?.permissionPolicy) finish(row, "deferred", "permission_mapping");
        else if (answerableQuestion(job)) finish(row, "deferred", "pending_question");
        else if (!ACTIVE.has(job.status) || job.threadId !== threadId || job.turnId !== turnId) finish(row, "deferred", "no_active_turn");
        else Object.assign(row, { status: "submitting", threadId, turnId, submittedAt: now() });
        return { changed: true, value: { ...row } };
      });
      if (!row) { idle = generation; return; }
      idle = null;
      if (row.status !== "submitting") continue;
      let status, reason;
      try {
        const result = await request({ threadId, expectedTurnId: turnId,
          input: [{ type: "text", text: row.text, text_elements: [] }] });
        status = result?.turnId === turnId ? "applied" : "unknown";
        reason = status === "applied" ? null : "unexpected_acknowledgement";
      } catch (error) {
        status = endedRejection(error) ? "deferred" : runtimeRejection(error) ? "failed" : "unknown";
        reason = status === "deferred" ? "turn_rejected" : status === "failed" ? "steer_rejected" : "acknowledgement_missing";
      }
      await locked(jobFile, inbox => {
        const current = inbox.deliveries.find(value => value.deliveryId === row.deliveryId);
        // A late positive ack can clarify unknown, but must never authorize a
        // late fallback after the sender already consumed an unknown outcome.
        if (current.status !== "submitting" && !(current.status === "unknown" && status === "applied")) return { changed: false };
        finish(current, status, reason);
        return { changed: true };
      });
    }
  };
  const tick = () => {
    if (pending || stopped) return;
    pending = drain().catch(onError).finally(() => { pending = null; });
  };
  const timer = setInterval(tick, 100);
  tick();
  return async () => {
    stopped = true; clearInterval(timer);
    await pending;
    if (!fs.existsSync(inboxPath(jobFile))) return;
    await locked(jobFile, inbox => {
      let changed = false;
      for (const row of inbox.deliveries) if (row.status === "queued") {
        finish(row, "deferred", "not_submitted"); changed = true;
      }
      return { changed };
    }).catch(onError);
  };
}
