import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { readJobFile, slotTurnEnded, withConcurrencySlots } from "./state.mjs";
import { contextSetup } from "./setup-config.mjs";
import { acpProcessGone, isAntigravityJob } from "./acp-process.mjs";
import { supervisesQueueLease } from "./job-runtime.mjs";

const alive = pid => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code !== "ESRCH"; }
};
const readJob = file => { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; } };
// One maximum lease, starting at the first observation of BOTH a dead wrapper
// and an unavailable record. Never age out a readable unresolved turn.
const MISSING_RECORD_GRACE_MS = 86400 * 1000;

// Lock order: concurrency reservation -> broker spawn -> thread admission.
// The short counter transaction never acquires a broker/thread/job-state lock.
// Reviews never submit their reservation: only their live wrapper owns it.

export function tryAcquireConcurrency({ limit, jobFile = null, env = process.env, backend = null, acpProcessGone: probeAcpGone = acpProcessGone }) {
  if (limit === "off") return { submitted() {}, release() {} };
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("Invalid concurrency limit.");
  const probeDeadAcp = (candidates, probed) => {
    let anyGone = false;
    for (const { token, job } of candidates) {
      if (probed.has(token)) continue;
      const gone = Boolean(probeAcpGone(job));
      probed.set(token, gone);
      if (gone) anyGone = true;
    }
    return anyGone;
  };
  const transaction = (action, probed = new Map(), unprobed = null) => withConcurrencySlots(env, (slots, save) => {
    let changed = false;
    const initialCount = slots.length;
    slots = slots.filter(slot => {
      const ownerAlive = alive(slot.pid);
      let job;
      if (slot.submitted && !ownerAlive) {
        try { job = readJobFile(slot.jobFile); }
        catch { /* Missing, unreadable or mismatched private record. */ }
      }
      if (!ownerAlive && slot.submitted && (!job || typeof job !== "object" || Array.isArray(job))) {
        const now = Date.now();
        if (!Number.isFinite(slot.missingSince) || slot.missingSince > now) {
          slot.missingSince = now;
          changed = true;
        }
        return now - slot.missingSince < MISSING_RECORD_GRACE_MS;
      }
      if (slot.missingSince !== undefined) { delete slot.missingSince; changed = true; }
      // Live wrappers release in finally. Probe orphaned ACP groups outside the lock.
      if (!slot.submitted || ownerAlive) return ownerAlive;
      if (slotTurnEnded(job)) return false;
      if (isAntigravityJob(job)) {
        if (probed.has(slot.token)) return !probed.get(slot.token);
        unprobed?.push({ token: slot.token, job });
        return true;
      }
      return true;
    });
    const pruned = slots.length !== initialCount;
    const result = action(slots);
    if (changed || pruned || result) save(slots);
    return result;
  }, { create: true });
  const token = randomUUID();
  const admit = slots => {
    if (slots.length >= limit) return false;
    slots.push({ token, pid: process.pid, jobFile, submitted: false, ...(backend === "antigravity" ? { backend } : {}) });
    return true;
  };
  const probed = new Map(), unprobed = [];
  let acquired = transaction(admit, probed, unprobed);
  if (!acquired && unprobed.length && probeDeadAcp(unprobed, probed)) acquired = transaction(admit, probed);
  if (!acquired) return null;
  return {
    submitted() {
      if (jobFile && readJob(jobFile)?.jobClass === "review") return;
      transaction(slots => {
        const slot = slots.find(slot => slot.token === token);
        if (!slot) throw new Error("Concurrency reservation disappeared.");
        if (slot.submitted) return false;
        slot.submitted = true;
        return true;
      });
    },
    release() {
      transaction(slots => {
        const index = slots.findIndex(slot => slot.token === token);
        if (index < 0) return false;
        slots.splice(index, 1);
        return true;
      });
    }
  };
}

export async function acquireConcurrency({ jobFile = null, signal = null, onQueued = null, onAdmitted = null, env = process.env, acpProcessGone: probeAcpGone = acpProcessGone } = {}) {
  let queued = false;
  for (;;) {
    const limit = contextSetup({ env }).maxConcurrent;
    if (limit === "off" && !queued) return tryAcquireConcurrency({ limit, env });
    const job = jobFile ? readJob(jobFile) : null;
    const expired = job?.leaseExpiresAt && job.leaseExpiresAt <= Date.now();
    if (signal?.aborted || job?.cancelRequested || (expired && !supervisesQueueLease(signal, jobFile))) {
      throw Object.assign(new Error("Concurrency queue interrupted or owner lease expired."), { turnStatus: "notStarted" });
    }
    // On wake the queue timer can run first. Wait for the supervising watchdog
    // to adjust the deadline or abort before allowing admission.
    const reservation = !expired && tryAcquireConcurrency({ limit, jobFile, env, backend: isAntigravityJob(job) ? "antigravity" : null, acpProcessGone: probeAcpGone });
    if (reservation) { if (queued) onAdmitted?.(); return reservation; }
    if (!queued) { queued = true; onQueued?.(); }
    if (signal?.aborted) continue;
    await new Promise(resolve => {
      const done = () => { clearTimeout(timer); signal?.removeEventListener("abort", done); resolve(undefined); };
      const timer = setTimeout(done, 100);
      signal?.addEventListener("abort", done, { once: true });
    });
  }
}
