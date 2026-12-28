import { leaseSnapshot, leaseExpiryReport, OWNER_GRACE_MS } from "./job-runtime.mjs";
import fs from "node:fs";

import { getSessionRuntimeStatus } from "./codex.mjs";
import { formatActivity, snippet } from "./activity.mjs";
import { summarizeUsage } from "./run-journal.mjs";
import { deadOwnerWait, getConfig, importLegacyJob, listJobs, readJobFile, lookupJobFile, unresolvedTask, updateJob, visibleJobs, withoutPrivateActivity } from "./state.mjs";
import { SESSION_ID_ENV } from "./tracked-jobs.mjs";
import { resolveWorkspaceRoot } from "./workspace.mjs";

export const DEFAULT_MAX_STATUS_JOBS = 8;
export const DEFAULT_MAX_PROGRESS_LINES = 4;
export const DEFAULT_MAX_ACTIVITY_EVENTS = 8;

export function sortJobsNewestFirst(jobs, { byDispatch = false } = {}) {
  const timestamp = job => String((byDispatch ? job.createdAt ?? job.startedAt : null) ?? job.updatedAt ?? "");
  return [...jobs].sort((left, right) => timestamp(right).localeCompare(timestamp(left)) ||
    (byDispatch ? right.id.localeCompare(left.id) : 0));
}

function getCurrentSessionId(options = {}) {
  return options.env?.[SESSION_ID_ENV] ?? process.env[SESSION_ID_ENV] ?? null;
}

function filterJobsForCurrentSession(jobs, options = {}) {
  const sessionId = getCurrentSessionId(options);
  if (!sessionId) {
    return jobs;
  }
  return jobs.filter((job) => (job.sessionId === undefined ? job.ownerId : job.sessionId) === sessionId);
}

function getJobTypeLabel(job) {
  if (typeof job.kindLabel === "string" && job.kindLabel) {
    return job.kindLabel;
  }
  if (job.kind === "adversarial-review") {
    return "adversarial-review";
  }
  if (job.jobClass === "review") {
    return "review";
  }
  if (job.jobClass === "task") {
    return "rescue";
  }
  if (job.kind === "review") {
    return "review";
  }
  if (job.kind === "task") {
    return "rescue";
  }
  return "job";
}

function stripLogPrefix(line) {
  return line.replace(/^\[[^\]]+\]\s*/, "").trim();
}

function isProgressBlockTitle(line) {
  return (
    ["Final output", "Assistant message", "Reasoning summary", "Review output"].includes(line) ||
    /^Subagent .+ message$/.test(line) ||
    /^Subagent .+ reasoning summary$/.test(line)
  );
}

export function readJobProgressPreview(logFile, maxLines = DEFAULT_MAX_PROGRESS_LINES) {
  if (!logFile || !fs.existsSync(logFile)) {
    return [];
  }

  const lines = fs
    .readFileSync(logFile, "utf8")
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter(Boolean)
    .filter((line) => line.startsWith("["))
    .map(stripLogPrefix)
    .filter((line) => line && !isProgressBlockTitle(line));

  return lines.slice(-maxLines);
}

function formatElapsedDuration(startValue, endValue = null) {
  const start = Date.parse(startValue ?? "");
  if (!Number.isFinite(start)) {
    return null;
  }

  const end = endValue ? Date.parse(endValue) : Date.now();
  if (!Number.isFinite(end) || end < start) {
    return null;
  }

  const totalSeconds = Math.max(0, Math.round((end - start) / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  if (hours > 0) {
    return `${hours}h ${minutes}m`;
  }
  if (minutes > 0) {
    return `${minutes}m ${seconds}s`;
  }
  return `${seconds}s`;
}

function looksLikeVerificationCommand(line) {
  return /\b(test|tests|lint|build|typecheck|type-check|check|verify|validate|pytest|jest|vitest|cargo test|npm test|pnpm test|yarn test|go test|mvn test|gradle test|tsc|eslint|ruff)\b/i.test(
    line
  );
}

function inferLegacyJobPhase(job, progressPreview = []) {
  switch (job.status) {
    case "queued":
      return "queued";
    case "cancelled":
      return "cancelled";
    case "failed":
      return "failed";
    case "completed":
      return "done";
    default:
      break;
  }

  for (let index = progressPreview.length - 1; index >= 0; index -= 1) {
    const line = progressPreview[index].toLowerCase();
    if (line.startsWith("starting codex") || line.startsWith("thread ready") || line.startsWith("turn started")) {
      return "starting";
    }
    if (line.startsWith("reviewer started") || line.includes("review mode")) {
      return "reviewing";
    }
    if (line.startsWith("searching:") || line.startsWith("calling ") || line.startsWith("running tool:")) {
      return "investigating";
    }
    if (line.startsWith("starting collaboration tool:")) {
      return "investigating";
    }
    if (line.startsWith("running command:")) {
      return looksLikeVerificationCommand(line)
        ? "verifying"
        : job.jobClass === "review"
          ? "reviewing"
          : "investigating";
    }
    if (line.startsWith("command completed:")) {
      return looksLikeVerificationCommand(line) ? "verifying" : "running";
    }
    if (line.startsWith("applying ") || line.startsWith("file changes ")) {
      return "editing";
    }
    if (line.startsWith("turn completed")) {
      return "finalizing";
    }
    if (line.startsWith("codex error:") || line.startsWith("failed:")) {
      return "failed";
    }
  }

  return job.jobClass === "review" ? "reviewing" : "running";
}

export function enrichJob(job, options = {}) {
  const maxProgressLines = options.maxProgressLines ?? DEFAULT_MAX_PROGRESS_LINES;
  const { activity, ...visible } = withoutPrivateActivity(job);
  const activityPreview = (activity ?? []).slice(-(options.maxActivityEvents ?? DEFAULT_MAX_ACTIVITY_EVENTS))
    .map(event => snippet(formatActivity(event, { root: job.workspaceRoot }) +
      (event.type === "commandExecution" && event.exitCode === 0 ? " · exit 0" : ""), 300));
  const enriched = {
    ...visible,
    model: job.model ?? job.result?.model ?? job.request?.model ?? null,
    effort: job.effort ?? job.result?.effort ?? job.request?.effort ?? null,
    sandbox: job.sandbox ?? job.request?.sandbox ?? null,
    kindLabel: getJobTypeLabel(job),
    ...leaseSnapshot(job), ...leaseExpiryReport(job),
    progressPreview: activityPreview.length ? activityPreview :
      job.status === "queued" || job.status === "running" || job.status === "failed"
        ? readJobProgressPreview(job.logFile, maxProgressLines)
        : [],
    elapsed: formatElapsedDuration(job.startedAt ?? job.createdAt, job.completedAt ?? null),
    duration:
      job.status === "completed" || job.status === "failed" || job.status === "cancelled"
        ? formatElapsedDuration(job.startedAt ?? job.createdAt, job.completedAt ?? job.updatedAt)
        : null
  };

  return {
    ...enriched,
    phase: enriched.phase ?? inferLegacyJobPhase(enriched, enriched.progressPreview)
  };
}

export function readStoredJob(workspaceRoot, jobId) {
  // A malformed lookup reference is absent, never a job-file path.
  if (typeof jobId !== "string" || !/^[A-Za-z0-9_-]+$/.test(jobId)) return null;
  let jobFile = lookupJobFile(workspaceRoot, jobId);
  // Unknown here: it may have been written under an earlier release's state
  // location (for example before the plugin was renamed). Merge it in once.
  if (!fs.existsSync(jobFile) && importLegacyJob(workspaceRoot, jobId)) jobFile = lookupJobFile(workspaceRoot, jobId);
  if (!fs.existsSync(jobFile)) {
    return null;
  }
  return readJobFile(jobFile);
}

export function summarizeJobUsage(workspaceRoot, jobs) {
  return summarizeUsage(jobs.map(job => {
    if (job.usage !== undefined && (job.usage !== null || ["queued", "running"].includes(job.status))) return job;
    try { return readStoredJob(workspaceRoot, job.id) ?? job; }
    catch { return null; }
  }));
}

const referenceMatches = (job, reference) => job.id === reference || job.threadId === reference || job.id.startsWith(reference);

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code !== "ESRCH"; }
}

function hasLiveReviewOwner(job, now = Date.now()) {
  const hasWaitPid = Number.isInteger(job.ownerWaitPid) && job.ownerWaitPid > 0;
  if (hasWaitPid && processAlive(job.ownerWaitPid)) return true;
  if (job.ownerAttached) {
    if (hasWaitPid) return false;
    if (Number.isFinite(job.leaseRenewedAt) && now - job.leaseRenewedAt >= OWNER_GRACE_MS) return false;
    return true;
  }
  return false;
}

export function isDeadReviewWrapper(job, now = Date.now()) {
  if (!job || job.jobClass !== "review" || !["queued", "running"].includes(job.status) || job.recovered) return false;
  const pids = [job.pid, job.launcherPid, job.executionClaim?.pid].filter(pid => Number.isInteger(pid) && pid > 0);
  if (!pids.length) return false;
  if (pids.some(processAlive)) return false;
  return !hasLiveReviewOwner(job, now);
}

function deadReviewWrapperPatch(latest) {
  const now = new Date().toISOString();
  const reason = latest.result?.interruptionReason ?? latest.cancelRequested?.reason ?? null;
  const status = reason ? (reason === "cancelled_by_user" ? "cancelled" : "interrupted") : "failed";
  const notStarted = latest.turnSubmission === null && !latest.turnId;
  const turnResolution = notStarted ? "notStarted" : "unknown";
  const handles = [latest.threadId && `thread ${latest.threadId}`, latest.turnId && `turn ${latest.turnId}`].filter(Boolean).join(", ");
  const detail = notStarted
    ? "Review wrapper exited before submitting its turn."
    : `Review wrapper exited before its turn outcome was recorded${handles ? ` (${handles})` : ""}. Turn outcome is unknown; inspect the handles or start a fresh review.`;
  const blocker = {
    code: "review_wrapper_exited",
    message: detail,
    ...(latest.threadId ? { threadId: latest.threadId } : {}),
    ...(latest.turnId ? { turnId: latest.turnId } : {}),
    ...(latest.logFile ? { logFile: latest.logFile } : {})
  };
  const recovery = {
    status: "recovered",
    source: "review-wrapper-liveness",
    threadId: latest.threadId ?? null,
    turnId: latest.turnId ?? null,
    turnStatus: turnResolution,
    detail,
    ...(latest.logFile ? { logFile: latest.logFile } : {}),
    ...(latest.rawOutputFile ? { rawOutputFile: latest.rawOutputFile } : {}),
    ...(latest.resultFile ? { resultFile: latest.resultFile } : {})
  };
  const result = {
    status: 1,
    threadId: latest.threadId ?? null,
    turnId: latest.turnId ?? null,
    turnEnded: notStarted,
    turnResolution,
    errorCode: "review_wrapper_exited",
    error: detail,
    rawOutput: detail,
    blockers: [blocker],
    recovered: true,
    recoveredAt: now,
    recovery,
    ...(reason ? { workerStatus: status, interruptionReason: reason, interruptionConfirmed: notStarted } : {}),
    ...(latest.rawOutputFile ? { rawOutputFile: latest.rawOutputFile } : {}),
    ...(latest.resultFile ? { resultFile: latest.resultFile } : {})
  };
  const report = {
    status,
    jobId: latest.id,
    threadId: latest.threadId ?? null,
    turnId: latest.turnId ?? null,
    exitCode: 1,
    summary: detail,
    errorCode: "review_wrapper_exited",
    error: detail,
    turnEnded: notStarted,
    turnResolution,
    recovered: true,
    recoveredAt: now,
    recovery,
    blockers: [blocker],
    ...(reason ? { interruptionReason: reason, interruptionConfirmed: notStarted } : {}),
    ...(latest.logFile ? { logFile: latest.logFile } : {}),
    rawOutputFile: latest.rawOutputFile ?? null,
    resultFile: latest.resultFile ?? null
  };
  try {
    if (latest.rawOutputFile && !fs.existsSync(latest.rawOutputFile)) {
      fs.writeFileSync(latest.rawOutputFile, `${detail}\n`, { flag: "wx", mode: 0o600 });
    }
    if (latest.resultFile && !fs.existsSync(latest.resultFile)) {
      fs.writeFileSync(latest.resultFile, `${JSON.stringify(result, null, 2)}\n`, { flag: "wx", mode: 0o600 });
    }
  } catch { /* Preserve terminal publication if artifact paths are absent or unavailable. */ }
  return {
    status,
    phase: status,
    pid: null,
    completedAt: latest.completedAt ?? now,
    recovered: true,
    recoveredAt: now,
    turnEnded: notStarted,
    turnResolution,
    errorCode: "review_wrapper_exited",
    errorMessage: detail,
    summary: detail,
    blockers: [blocker],
    recovery,
    result,
    report
  };
}

export function reconcileDeadReviewWrapper(workspaceRoot, job, stored = undefined) {
  const candidate = stored ? { ...job, ...stored } : job;
  if (!isDeadReviewWrapper(candidate)) return null;
  let reconciled = false;
  const updated = updateJob(workspaceRoot, job.id, latest => {
    if (!isDeadReviewWrapper(latest)) return null;
    reconciled = true;
    return deadReviewWrapperPatch(latest);
  });
  return reconciled ? updated : null;
}

function repairActiveJob(workspaceRoot, job, stored) {
  const repairOwner = deadOwnerWait(stored) ? stored : stored && deadOwnerWait(job) ? job : null;
  if (repairOwner || (["queued", "running"].includes(job.status) && stored?.status && !["queued", "running"].includes(stored.status))) {
    // Recheck under the publication lock and use only the public index fields.
    updateJob(workspaceRoot, job.id, () => null, { repairOwner });
    return listJobs(workspaceRoot).find(row => row.id === job.id) ?? job;
  }
  if (stored !== undefined && reconcileDeadReviewWrapper(workspaceRoot, job, stored)) {
    return listJobs(workspaceRoot).find(row => row.id === job.id) ?? job;
  }
  return job;
}

function statusTurnEnded(job, stored) {
  const current = stored ?? job;
  const status = current.status ?? job.status;
  if (["queued", "running"].includes(status)) return false;
  if (current.turnSubmission === null && !current.turnId) return true;
  const ended = current.result?.turnEnded ?? current.turnEnded ?? job.turnEnded;
  if (typeof ended === "boolean") return ended;
  // Older terminal reports predate turnEnded. Preserve their disposition,
  // including the transport-failure exception used for exact-turn recovery.
  if (["completed", "needs_input", "blocked"].includes(status)) return true;
  if (status === "failed") return Boolean(current.recovered || (current.result && !current.pid && !unresolvedTask(current)));
  return ["cancelled", "interrupted"].includes(status) && current.interruptionConfirmed === true;
}

// The job list, extended from legacy state locations when a requested
// reference is not known to the current one.
function listJobsFor(workspaceRoot, reference) {
  const jobs = listJobs(workspaceRoot);
  if (!reference || jobs.some(job => referenceMatches(job, reference)) || !importLegacyJob(workspaceRoot, reference)) return jobs;
  return listJobs(workspaceRoot);
}

function matchJobReference(jobs, reference, predicate = () => true) {
  const filtered = jobs.filter(predicate);
  if (!reference) {
    return filtered[0] ?? null;
  }

  const exact = filtered.find((job) => job.id === reference);
  if (exact) {
    return exact;
  }
  const threadMatches = filtered.filter(job => job.threadId === reference);
  if (threadMatches.length) {
    return threadMatches.sort((a, b) => String(b.createdAt ?? b.startedAt ?? b.updatedAt).localeCompare(String(a.createdAt ?? a.startedAt ?? a.updatedAt)))[0];
  }

  const prefixMatches = filtered.filter((job) => job.id.startsWith(reference));
  if (prefixMatches.length === 1) {
    return prefixMatches[0];
  }
  if (prefixMatches.length > 1) {
    throw new Error(`Job reference "${reference}" is ambiguous. Use a longer job id.`);
  }

  throw new Error(`No job found for "${reference}". Run /fugato:status to list known jobs.`);
}

export function buildStatusSnapshot(cwd, options = {}) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const config = getConfig(workspaceRoot);
  const turnEnds = new Map();
  const storedRecords = new Map();
  const recordForJob = job => {
    let record;
    try { record = readStoredJob(workspaceRoot, job.id); storedRecords.set(job.id, record); }
    catch { storedRecords.set(job.id, undefined); /* Keep listing the index entry if a private record is unreadable. */ }
    turnEnds.set(job.id, statusTurnEnded(job, record));
    return record ?? job;
  };
  // Tasks need their private record to be observable. Keep legacy index-only
  // review listings; retention removes dangling entries under the state lock.
  const workspaceJobs = listJobs(workspaceRoot).filter(job =>
    job.jobClass !== "task" || !["queued", "running"].includes(job.status) || fs.existsSync(lookupJobFile(workspaceRoot, job.id)));
  const scopedJobs = options.all ? workspaceJobs : filterJobsForCurrentSession(workspaceJobs, options);
  const repaired = scopedJobs.map(job => {
    if (!["queued", "running"].includes(job.status) && !deadOwnerWait(job)) return job;
    recordForJob(job);
    return repairActiveJob(workspaceRoot, job, storedRecords.get(job.id));
  });
  const jobs = sortJobsNewestFirst(visibleJobs(repaired, recordForJob));
  const maxJobs = options.maxJobs ?? DEFAULT_MAX_STATUS_JOBS;
  const maxProgressLines = options.maxProgressLines ?? DEFAULT_MAX_PROGRESS_LINES;
  const statusJob = (job) => {
    const turnEnded = turnEnds.get(job.id) ?? statusTurnEnded(job, recordForJob(job));
    const enriched = enrichJob({ ...job, turnEnded }, { maxProgressLines });
    if (options.all) {
      const sessionId = (job.sessionId === undefined ? job.ownerId : job.sessionId) || "unknown";
      enriched.sessionLabel = sessionId.length > 13 ? `${sessionId.slice(0, 8)}…${sessionId.slice(-4)}` : sessionId;
    }
    return enriched;
  };

  const running = jobs
    .filter((job) => job.status === "queued" || job.status === "running")
    .map(statusJob);

  const latestFinishedRaw = jobs.find((job) => job.status !== "queued" && job.status !== "running") ?? null;
  const latestFinished = latestFinishedRaw ? statusJob(latestFinishedRaw) : null;

  const recent = jobs.filter((job, index) => options.all || index < maxJobs || unresolvedTask(recordForJob(job)))
    .filter((job) => job.status !== "queued" && job.status !== "running" && job.id !== latestFinished?.id)
    .map(statusJob);

  return {
    workspaceRoot,
    config,
    sessionRuntime: getSessionRuntimeStatus(options.env, workspaceRoot),
    running,
    latestFinished,
    recent,
    usageTotals: summarizeJobUsage(workspaceRoot, [...running, ...(latestFinished ? [latestFinished] : []), ...recent]),
    historyOmitted: scopedJobs.length - running.length - Number(Boolean(latestFinished)) - recent.length,
    needsReview: Boolean(config.stopReviewGate)
  };
}

export function buildSingleJobSnapshot(cwd, reference, options = {}) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const jobs = sortJobsNewestFirst(listJobsFor(workspaceRoot, reference));
  const selected = matchJobReference(jobs, reference);
  if (!selected) {
    throw new Error(`No job found for "${reference}". Run /fugato:status to inspect known jobs.`);
  }

  let stored = readStoredJob(workspaceRoot, selected.id);
  const indexed = repairActiveJob(workspaceRoot, selected, stored);
  if (indexed !== selected) stored = readStoredJob(workspaceRoot, selected.id);
  return {
    workspaceRoot,
    job: enrichJob({ ...indexed, turnEnded: statusTurnEnded(indexed, stored), activity: stored?.activity }, { maxProgressLines: options.maxProgressLines })
  };
}

export function resolveResultJob(cwd, reference) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const jobs = reference ? sortJobsNewestFirst(listJobsFor(workspaceRoot, reference)) : filterJobsForCurrentSession(listJobs(workspaceRoot));
  const repair = job => ["queued", "running"].includes(job.status)
    ? repairActiveJob(workspaceRoot, job, readStoredJob(workspaceRoot, job.id)) : job;
  const selected = reference ? repair(matchJobReference(jobs, reference))
    : sortJobsNewestFirst(jobs.map(repair)).find(job => !["queued", "running"].includes(job.status));

  if (selected) {
    if (["queued", "running"].includes(selected.status)) throw new Error(`Job ${selected.id} is still ${selected.status}. Check /fugato:status and try again once it finishes.`);
    return { workspaceRoot, job: selected };
  }

  const active = matchJobReference(sortJobsNewestFirst(jobs), reference, (job) => job.status === "queued" || job.status === "running");
  if (active) {
    throw new Error(`Job ${active.id} is still ${active.status}. Check /fugato:status and try again once it finishes.`);
  }

  if (reference) {
    throw new Error(`No finished job found for "${reference}". Run /fugato:status to inspect active jobs.`);
  }

  throw new Error("No finished Codex jobs in this session. Run /fugato:status --all to see jobs from other sessions in this workspace.");
}

export function resolveCancelableJob(cwd, reference, options = {}) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const jobs = sortJobsNewestFirst(listJobsFor(workspaceRoot, reference));
  const activeJobs = jobs.filter((job) => job.status === "queued" || job.status === "running");

  if (reference) {
    const selected = matchJobReference(activeJobs, reference);
    if (!selected) {
      throw new Error(`No active job found for "${reference}".`);
    }
    return { workspaceRoot, job: selected };
  }

  const sessionScopedActiveJobs = filterJobsForCurrentSession(activeJobs, options);

  if (sessionScopedActiveJobs.length === 1) {
    return { workspaceRoot, job: sessionScopedActiveJobs[0] };
  }
  if (sessionScopedActiveJobs.length > 1) {
    throw new Error("Multiple Codex jobs are active. Pass a job id to /fugato:cancel.");
  }

  if (getCurrentSessionId(options)) {
    throw new Error("No active Codex jobs to cancel for this session.");
  }

  throw new Error("No active Codex jobs to cancel.");
}
