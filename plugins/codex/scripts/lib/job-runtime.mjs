import { fileURLToPath } from "node:url";
import { snippet, activityReader, redactActivity, recordApprovalResolution } from "./activity.mjs";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { listJobs, updateJob, readJobFile, resolveJobFile, resolveStateRoot, resolveStateDirForRoot, unresolvedTask } from "./state.mjs";
import { inertIndexlessWorkspace } from "./indexless-state.mjs";
import { APPROVAL_OPTIONS, ACTION_APPROVAL_OPTIONS, parseApprovalAnswer, parseActionApprovalAnswer } from "./server-requests.mjs";
import { finishJournalJob } from "./run-journal.mjs";
import { buildWorkerReport, denialReportFields, redactBlocker, redactCommandCredentials, redactQuestion, redactReportText } from "./worker-report.mjs";
import { jobBackend } from "./backends.mjs";
import { dedupeBlockers } from "./blockers.mjs";
import { reportJobs, reportWorkerTarget } from "./worker-resolve.mjs";
import { resolveWorkspaceRoot } from "./workspace.mjs";
import { reserveAgentName } from "./agent-names.mjs";
import { advanceBudget, budgetEnabled, budgetReason, questionExpired } from "./job-budget.mjs";

export const ACTIVE = new Set(["queued", "running"]);
const INERT_INDEXLESS_MIN_AGE_MS = 24 * 60 * 60 * 1000;
// Thread IDs are global to the isolated runtime, unlike workspace job indexes.
// Read matching records and check for unindexed owners across workspaces.
export function recordedThreadJobs(threadId, backend = null) {
  const inventory = { jobs: [], complete: true }, root = resolveStateRoot();
  const matchesBackend = job => {
    try { return backend === null || jobBackend(job) === backend; }
    catch { inventory.complete = false; return false; }
  };
  let directories;
  try { directories = fs.readdirSync(root, { withFileTypes: true }); }
  catch { inventory.complete = false; return inventory; }
  for (const entry of directories) {
    if (!entry.isDirectory()) continue;
    const directory = path.join(root, entry.name);
    const indexed = new Map();
    let indexMissing = false;
    try {
      const index = JSON.parse(fs.readFileSync(path.join(directory, "state.json"), "utf8"));
      if (!Array.isArray(index?.jobs)) throw new Error("Invalid job index");
      for (const job of index.jobs) {
        if (!job || typeof job.id !== "string" || !/^[\w-]+$/.test(job.id) || typeof job.workspaceRoot !== "string" || !job.workspaceRoot) {
          inventory.complete = false;
          continue;
        }
        if (indexed.has(job.id)) inventory.complete = false;
        indexed.set(job.id, job);
      }
    } catch (error) {
      if (error.code === "ENOENT") indexMissing = true;
      else inventory.complete = false;
    }
    let files = [];
    try {
      files = fs.readdirSync(path.join(directory, "jobs")).filter(name => /^[\w-]+\.json$/.test(name));
    } catch (error) { if (error.code !== "ENOENT") inventory.complete = false; }
    // Broker/journal-only workspaces need no index. Other private records require
    // one unless the whole tree is proven old and inert, even when the records
    // belong to another thread.
    let inert = false;
    if (indexMissing && files.length) {
      try { inert = !inertIndexlessWorkspace(directory, { minAgeMs: INERT_INDEXLESS_MIN_AGE_MS }).reason; } catch { /* Fail closed. */ }
      if (!inert) inventory.complete = false;
    }
    const present = new Set(files.map(name => name.slice(0, -5)));
    for (const job of indexed.values()) {
      if (job.threadId === threadId && !present.has(job.id) && matchesBackend(job)) inventory.complete = false;
    }
    for (const name of files) {
      const job = indexed.get(name.slice(0, -5));
      if (job && job.threadId !== threadId) continue;
      try {
        const stored = readJobFile(path.join(directory, "jobs", name));
        if (!job) {
          if (inert && (typeof stored?.id !== "string" || !/^[\w-]+$/.test(stored.id))) continue;
          if (!stored || typeof stored !== "object" || Array.isArray(stored) ||
              (stored.threadId != null && (typeof stored.threadId !== "string" || !stored.threadId))) {
            inventory.complete = false;
            continue;
          }
          if (stored.threadId !== threadId) continue;
        }
        // The backend is part of the turn's identity. A different provider's
        // records cannot own this turn. Conflicting copies still defer recovery.
        if (backend && stored && typeof stored === "object") {
          const matches = matchesBackend(stored);
          if (job && matchesBackend(job) !== matches) inventory.complete = false;
          if (!matches) continue;
        }
        if (!stored || stored.id !== name.slice(0, -5) || typeof stored.workspaceRoot !== "string" || !stored.workspaceRoot ||
            typeof stored.status !== "string" || !stored.status ||
            (stored.threadId != null && (typeof stored.threadId !== "string" || !stored.threadId)) ||
            (stored.turnId != null && (typeof stored.turnId !== "string" || !stored.turnId))) {
          inventory.complete = false;
          continue;
        }
        // updateJob publishes the private record before the index. A target
        // mismatch during that interval defers handle-less recovery until retry.
        if (job && (job.workspaceRoot !== stored.workspaceRoot || job.threadId !== stored.threadId || job.turnId !== stored.turnId)) inventory.complete = false;
        if (stored.threadId !== threadId) continue;
        if (resolveStateDirForRoot(stored.workspaceRoot) !== directory) { inventory.complete = false; continue; }
        if (!job) {
          // Pruning publishes the index before unlinking old private records.
          // A resolved orphan still owns its turn, but cannot hide another start.
          if (ACTIVE.has(stored.status) || unresolvedTask(stored)) inventory.complete = false;
          else if (!stored.turnId) continue;
        }
        inventory.jobs.push(stored);
      } catch (error) { if ((!job || matchesBackend(job)) && (!inert || !(error instanceof SyntaxError))) inventory.complete = false; }
    }
    if (inert) {
      try { if (inertIndexlessWorkspace(directory, { minAgeMs: INERT_INDEXLESS_MIN_AGE_MS }).reason) inventory.complete = false; }
      catch { inventory.complete = false; }
    }
  }
  return inventory;
}

// Codex timestamps turn starts in seconds. A dead wrapper's request may still
// be accepted later, so its exit cannot close the possible start window.
export function turnInJobStartWindow(job, startedAt) {
  const since = Math.floor(Date.parse(job.startedAt ?? job.createdAt) / 1000);
  if (!Number.isFinite(since) || !Number.isFinite(startedAt)) return null;
  return startedAt >= since;
}

export function uniqueTurnAttribution(job, turn, inventory = recordedThreadJobs(job.threadId, "codex"), admittingJobId = null) {
  if (!inventory.complete || turnInJobStartWindow(job, turn.startedAt) !== true) return false;
  return !inventory.jobs.some(candidate => {
    if (candidate.id === job.id && candidate.workspaceRoot === job.workspaceRoot) return false;
    const turnId = candidate.turnId ?? (candidate.recovered ? candidate.recovery?.turnId : null);
    if (turnId) return turnId === turn.id;
    // The caller may be recovering its predecessor before attempting admission;
    // that particular invocation has not submitted any turn yet.
    if (candidate.id === admittingJobId && candidate.workspaceRoot === job.workspaceRoot) return false;
    if ([candidate.recovery?.turnStatus, candidate.result?.turnStatus].includes("notStarted") || candidate.result?.blockers?.some(blocker =>
      ["thread_busy", "thread_settings_unknown"].includes(blocker.code))) return false;
    return turnInJobStartWindow(candidate, turn.startedAt) !== false;
  });
}
// Reports stored by earlier releases lack the run settings; fill them from the
// recorded request so task/wait/result --report always show them.
function withRunSettings(report, request) {
  if (request?.backend === "antigravity") Object.assign(report, { backend: "antigravity", provider: "Google Antigravity" });
  for (const key of ["model", "effort", "serviceTier"]) report[key] ??= request?.[key] ?? null;
  if (request?.forked) {
    for (const key of ["forked", "forkSourceSha256", "forkImportId", "forkLabel", "threadId"]) report[key] = request[key];
  }
  return report;
}

export function storedWorkerReport(current, job = current) {
  const report = { ...(current.report ?? buildWorkerReport({ threadId: current.threadId ?? null,
    approvedBrowserOrigins: current.approvedBrowserOrigins ?? [], approvedComputerApps: current.approvedComputerApps ?? [],
    ...(current.result?.codex ? { status: current.status === "completed" ? 0 : 1, rawOutput: current.result.codex.stdout } : {}),
    ...(current.result ?? { status: 1, error: current.errorMessage ?? "No stored result." }) },
  { jobId: job.id, rawOutputFile: job.rawOutputFile, resultFile: job.resultFile })) };
  // A launch can be stopped before a worker exists to write its report.
  // Its nonzero process result alone cannot distinguish a stop from failure.
  if (!current.report && current.jobClass === "task") {
    if (["cancelled", "interrupted"].includes(current.status)) report.status = current.status;
    if (current.recovered) Object.assign(report, { recovered: true, recoveredAt: current.recoveredAt,
      recovery: current.recovery, turnResolution: current.turnResolution, turnEnded: current.result?.turnEnded });
  }
  if (current.jobClass === "review") {
    report.status = current.status;
    // Review prose is not a worker status declaration or an input request.
    delete report.question;
    if (current.status === "completed") report.blockers = [];
    if (current.result?.errorCode === "review_output_invalid") {
      report.blockers = [{ code: "review_output_invalid", message: current.result.validationError }];
    }
    if (current.result?.errorCode === "review_wrapper_exited") {
      report.blockers = current.result.blockers?.length
        ? current.result.blockers
        : [{ code: "review_wrapper_exited", message: current.result.error ?? current.errorMessage ?? "Review wrapper exited before its turn outcome was recorded." }];
      if (current.recovery && !report.recovery) report.recovery = current.recovery;
      if (current.turnResolution !== undefined && report.turnResolution === undefined) report.turnResolution = current.turnResolution;
      if (current.result.turnEnded !== undefined && report.turnEnded === undefined) report.turnEnded = current.result.turnEnded;
    }
  }
  return Object.assign(withRunSettings(report, current.request), leaseExpiryReport(current),
    current.agentName ? { agentName: current.agentName } : {});
}

export function recordFinishedJob(job) {
  if (!job?.runId || ACTIVE.has(job.status) || job.journalFinishedStatus === job.status) return;
  try {
    const report = job.report ?? buildWorkerReport(job.result ?? { status: 1, error: job.errorMessage ?? "No stored result." }, { jobId: job.id, rawOutputFile: job.rawOutputFile, resultFile: job.resultFile });
    if (finishJournalJob(job, fullReport({ ...report, status: job.status, ...leaseExpiryReport(job) }, job))) {
      // The journal lock has been released before acquiring the job-state lock.
      updateJob(job.workspaceRoot, job.id, current => current.status === job.status && current.recovered === job.recovered && current.completedAt === job.completedAt
        ? { journalFinishedStatus: job.status } : null);
    }
  } catch { /* terminal journaling never changes the job outcome */ }
}
export function seconds(value, fallback, name, maximum = 86400) {
  if (value === undefined) return fallback;
  if (!/^\d+$/.test(String(value)) || Number(value) < 1 || Number(value) > maximum) throw new Error(`${name} must be an integer from 1 to ${maximum}.`);
  return Number(value);
}
export const ownerId = jobId => `${jobId}-${randomUUID()}`;
// An attached owner `wait` renews about once per second, so leaseRenewedAt doubles
// as its heartbeat. After the owner detaches abnormally (signal, parent shell
// gone, closed stdout) or its heartbeat stops, the worker interrupts the turn once
// this grace period passes without a re-attach. The grace covers a Claude Bash
// timeout kill followed by an immediate re-run of wait; a user stop never re-attaches.
// Grace applies only to a silent owner (heartbeat stopped without a detach mark,
// e.g. SIGKILL). The attached owner renews at least once a second, so 5 s is
// several missed beats. An owner that could mark its exit (signal, parent gone,
// closed pipe) is treated like a killed native subagent: stop immediately.
export const OWNER_GRACE_MS = (() => {
  const raw = process.env.CODEX_COMPANION_OWNER_GRACE_SEC;
  return /^\d+$/.test(raw ?? "") && Number(raw) >= 1 && Number(raw) <= 600 ? Number(raw) * 1000 : 5000;
})();
export const PAUSE_THRESHOLD_MS = 2000;
export function pauseAdjustment(job, gapMs, now) {
  // A question callback or another process may have accounted for this wake
  // while the watchdog was waiting for its turn to run.
  if (Number.isFinite(job.lastPauseAt)) gapMs = Math.min(gapMs, now - job.lastPauseAt);
  if (!Number.isFinite(gapMs) || gapMs <= PAUSE_THRESHOLD_MS || !ACTIVE.has(job.status) || job.cancelRequested) return null;
  const patch = { lastPauseMs: gapMs, lastPauseAt: now };
  // The owner may already have renewed after wake. Never put its heartbeat in
  // the future or grant more than one full lease from this tick.
  if (Number.isFinite(job.leaseRenewedAt)) patch.leaseRenewedAt = Math.min(job.leaseRenewedAt + gapMs, now);
  if (Number.isFinite(job.leaseExpiresAt)) patch.leaseExpiresAt = Math.min(job.leaseExpiresAt + gapMs, now + (job.leaseSec ?? 180) * 1000);
  // A suspended host does not consume a running-time budget either.
  if (Number.isFinite(job.budget?.runningSince)) patch.budget = { ...job.budget, runningSince: Math.min(job.budget.runningSince + gapMs, now) };
  else if (budgetEnabled(job.budget) && !job.budget.exceeded && job.budget.turnEndedAt == null &&
      job.status === "running" && job.turnId && questionExpired(job.pendingQuestion, now)) {
    patch.budget = { ...job.budget, runningSince: Math.min(job.pendingQuestion.expiresAt + gapMs, now) };
  }
  return patch;
}

// Budget writes also run in the MCP bridge and the cancel CLI. Those processes
// have no worker timer. On systems whose monotonic clock stops in suspend,
// the change in its offset from wall time measures the intervening sleep.
const clockOffset = now => now - Number(process.hrtime.bigint() / 1000000n);
export function updateBudgetJob(cwd, id, mutate, options = {}, observedAt = null) {
  const runtime = [...budgetRuntimes].find(entry => entry.id === id && entry.cwd === cwd);
  return updateJob(cwd, id, job => {
    const now = observedAt ?? Date.now();
    if (!budgetEnabled(job.budget) || job.budget.turnEndedAt != null) return mutate(job, now);
    const offset = clockOffset(now);
    const gap = runtime ? now - runtime.lastTickAt : offset - job.budget.clockOffsetMs;
    const pause = pauseAdjustment(job, gap, now);
    const patch = mutate(pause ? { ...job, ...pause } : job, now);
    if (!patch) return null;
    const result = { ...pause, ...patch };
    if (result.budget || pause) result.budget = { ...(result.budget ?? job.budget), clockOffsetMs: offset };
    return result;
  }, options);
}
export function renewLease(cwd, id, owner) {
  return updateJob(cwd, id, job => {
    const now = Date.now(); // Check expiry after acquiring the state lock.
    return owner && ACTIVE.has(job.status) && job.ownerId === owner && !job.cancelRequested && (!job.leaseExpiresAt || job.leaseExpiresAt > now)
      ? { leaseRenewedAt: now, leaseExpiresAt: now + (job.leaseSec ?? 180) * 1000 } : null;
  });
}
// reason: null (attach) | "returned" (clean exit: timeout/terminal/question) |
// "signal" | "parent_exit" | "stdout_closed" (the owner was stopped: interrupt now).
export function markOwnerAttachment(cwd, id, owner, reason = null) {
  const result = updateJob(cwd, id, job => {
    if (!owner || job.ownerId !== owner) return null;
    const now = Date.now();
    if (reason !== null) return job.ownerAttached || ACTIVE.has(job.status) ? { ownerAttached: false, ownerDetachedAt: now, ownerDetachReason: reason } : null;
    if (!ACTIVE.has(job.status) || (job.leaseExpiresAt && job.leaseExpiresAt <= now)) return null;
    return { ownerAttached: true, ownerAttachedAt: now, ownerDetachedAt: null, ownerDetachReason: null, leaseRenewedAt: now, leaseExpiresAt: now + (job.leaseSec ?? 180) * 1000 };
  });
  recordFinishedJob(result);
  return result;
}
export function ownerLost(job, now = Date.now()) {
  if (!ACTIVE.has(job.status)) return false;
  if (job.ownerAttached) return Boolean(job.leaseRenewedAt) && now - job.leaseRenewedAt >= OWNER_GRACE_MS;
  return Boolean(job.ownerDetachedAt) && job.ownerDetachReason !== null && job.ownerDetachReason !== "returned";
}
const quote = value => `'${String(value).replace(/'/g, `'"'"'`)}'`;
const companionCommand = args => `node ${quote(fileURLToPath(new URL("../codex-companion.mjs", import.meta.url)))} ${args}`;
const resumableTask = job => job.jobClass === "task" && Boolean(job.threadId);
export function continuationReport(job) {
  const continuationCommand = resumableTask(job) && job.id ? companionCommand(`task --continue ${quote(job.id)} --cwd ${quote(job.request?.cwd ?? job.workspaceRoot)} ${job.direct ? "--direct" : "--follow --report --json"}`) : null;
  return { continuationCommand,
    continuationNote: continuationCommand ? job.request?.backend === "antigravity"
      ? "Starts a new turn on this Antigravity session with its recorded backend, model and thinking settings. Requires server session/load support. Wait for any pending interruption to finish before continuing."
      : "Starts one new turn on the same Codex thread with this job's recorded sandbox, write, model and browser-origin settings; append extra instructions as the prompt. It has not been run. Wait for any pending interruption to finish first." : "No resumable task thread was recorded; no continuation command is available." };
}
// The details view retains the full report and the old direct-mode commands,
// summary and expanded lists. JSON/feed callers keep their existing payloads.
export function fullReport(payload, job = {}, outcomes = commandOutcomes(job.result?.commandExecutions)) {
  const reason = budgetReason(payload.interruptionReason ?? job.result?.interruptionReason ?? job.cancelRequested?.reason);
  const report = { ...payload,
    ...(job.request?.role ? { role: job.request.role } : {}),
    ...(job.request?.highStakes ? { highStakes: true } : {}),
    ...(job.request?.backend === "antigravity" ? { backend: "antigravity", provider: "Google Antigravity", ...(job.result?.acpUsage ? { acpUsage: job.result.acpUsage } : {}) } : {}),
    ...(reason ? { reason: { ...reason, ...(job.budget ? {
      maximum: reason.limit === "max_minutes" ? job.budget.maxMinutes * 60000 : job.budget.maxTokens,
      consumed: reason.limit === "max_minutes" ? job.budget.consumedMs : job.budget.consumedTokens,
      unit: reason.limit === "max_minutes" ? "milliseconds" : "tokens"
    } : {}) } } : {}),
    ...(!reason && job.budget?.exceeded && payload.status === "completed" ? {
      budgetNote: `Completed turn exceeded the ${job.budget.exceeded === "max_minutes" ? "running-time" : "token"} budget (${job.budget.exceeded}) during final accounting.`
    } : {}),
    ...((payload.usage ?? job.result?.usage) ? { usage: payload.usage ?? job.result.usage } : {}),
    ...(job.backgroundTerminals ? { backgroundTerminals: job.backgroundTerminals } : {}),
    ...(job.request?.claudeMd ? { claudeMd: job.request.claudeMd } : {}),
    ...(job.request?.forkSlice ? { forkSlice: job.request.forkSlice } : {}),
    ...(job.request?.settingsInheritance ? { settingsInheritance: job.request.settingsInheritance } : {}),
    ...(payload.activityCount === undefined && (job.activityTotals || job.activity) ? { activityCount: job.activityTotals?.events ?? job.activity.length } : {}),
    ...(job.agentName ? { agentName: job.agentName } : {}) };
  if (report.changedFilesShared || job.result?.changedFilesShared) Object.assign(report, {
    changedFilesShared: true,
    changedFilesNote: report.changedFilesNote ?? job.result?.changedFilesNote,
    changedFilesSharedWith: report.changedFilesSharedWith ?? job.result?.changedFilesSharedWith ?? []
  });
  // Older stored reports may predate status normalization. Project their
  // decision without rewriting the record or overriding failure states.
  const structured = job.result?.structured;
  if (!resumableTask(job)) {
    if (report.continuationCommand !== undefined) Object.assign(report, continuationReport(job));
    if (report.next !== undefined && !ACTIVE.has(report.status) && report.status !== "needs_answer") report.next = null;
  }
  if (structured) report.declaredStatus = structured.status;
  if (["completed", "needs_input", "blocked"].includes(report.status)) {
    if (structured?.blockers?.length || (report.status === "completed" && report.blockers?.length)) report.status = "blocked";
    else if (report.status === "completed" && structured?.question) {
      report.status = "needs_input";
      report.question = structured.question;
    }
  }
  if (ACTIVE.has(report.status) || report.status === "needs_answer") {
    const target = `${quote(job.id)} --cwd ${quote(job.request?.cwd ?? job.workspaceRoot)} --owner ${quote(job.ownerId)}`;
    const question = report.status === "needs_answer" ? report.question : null;
    report.waitCommand = companionCommand(`wait ${target} --direct${question ? ` --after-question ${quote(question.id)}` : ""}`);
    if (question) {
      report.answerCommand = companionCommand(`answer ${target} --question ${quote(question.id)} --json`);
      report.answerAndWaitCommand = companionCommand(`answer ${target} --question ${quote(question.id)} --direct`);
    }
  } else if (report.blockers?.some(blocker => blocker.code === "thread_busy")) {
    const blocker = report.blockers.find(blocker => blocker.code === "thread_busy");
    report.next = blocker.answerCommand ?? blocker.recoveryCommand ?? null;
    delete report.continuationCommand;
    delete report.continuationNote;
  } else if (report.status !== "completed" && report.status !== "ownership_moved") {
    Object.assign(report, continuationReport({ ...job, direct: true }));
  }
  // A terminal report carries Codex's final summary, so the caller does not
  // have to read rawOutputFile for the answer itself.
  if (!ACTIVE.has(report.status) && report.status !== "needs_answer" && report.status !== "ownership_moved") {
    const storedEntries = [...(job.result?.blockers ?? []), ...(structured?.blockers ?? [])];
    const storedBlockers = dedupeBlockers(storedEntries).map(blocker => {
      const message = storedEntries.reduce((longest, candidate) => candidate?.code === blocker.code &&
        typeof candidate.message === "string" && candidate.message.length > (longest?.length ?? 0) &&
        dedupeBlockers([blocker, candidate]).length === 1 ? candidate.message : longest, blocker.message);
      return { ...blocker, ...(message !== undefined ? { message } : {}) };
    });
    if (storedBlockers.length) {
      const inferred = dedupeBlockers([...storedBlockers, ...(report.blockers ?? [])]).filter(blocker => !storedBlockers.includes(blocker));
      // Recovery handles in the report may be newer than the captured result.
      const expanded = storedBlockers.map(blocker => {
        const current = report.blockers?.find(candidate => dedupeBlockers([blocker, candidate]).length === 1);
        return { ...current, ...blocker, ...Object.fromEntries(["cancelCommand", "recoveryCommand", "answerCommand"]
          .filter(key => current?.[key] !== undefined).map(key => [key, current[key]])) };
      });
      report.blockers = [...inferred, ...expanded];
      report.blockersOmitted = 0;
    }
    for (const [target, values] of [
      ["touchedFiles", job.result?.touchedFiles],
      ["preExistingChanges", job.result?.preExistingChanges],
      ["verification", job.result?.commandExecutions]
    ]) {
      if (!Array.isArray(values)) continue;
      report[target] = values.slice(0, DETAILS_LIST_LIMIT).map(value =>
        (target === "verification" ? capturedCheckText(value) : redactReportText(value)).slice(0, 2000));
      report[`${target}Omitted`] = Math.max(0, values.length - DETAILS_LIST_LIMIT);
    }
    if (job.result?.structured) {
      for (const target of ["keyFindings", "assumptions"]) {
        const values = job.result.structured[target] ?? [];
        report[target] = values.slice(0, DETAILS_LIST_LIMIT).map(value => redactReportText(value).slice(0, 2000));
        report[`${target}Omitted`] = Math.max(0, values.length - DETAILS_LIST_LIMIT) + (job.result.structured[`${target}Omitted`] ?? 0);
      }
      const claimed = job.result.structured.verification ?? [];
      report.claimedVerification = claimed.slice(0, DETAILS_LIST_LIMIT).map(value => redactReportText(value).slice(0, 2000));
      report.claimedVerificationOmitted = Math.max(0, claimed.length - DETAILS_LIST_LIMIT) + (job.result.structured.verificationOmitted ?? 0);
    }
    const text = redactReportText(job.result?.structured?.summary ?? job.result?.rawOutput ?? job.result?.codex?.stdout ?? "").trim();
    if (text) {
      report.summary = truncate(text, DIRECT_SUMMARY_LIMIT);
      if (text.length > DIRECT_SUMMARY_LIMIT) report.summaryTruncated = true;
    }
  }
  const denialSource = Array.isArray(job.result?.deniedActions) ? job.result : payload;
  if (Array.isArray(denialSource.deniedActions)) {
    delete report.deniedActions;
    delete report.deniedActionsOmitted;
    Object.assign(report, denialReportFields(denialSource, DETAILS_LIST_LIMIT, 1000));
  }
  if (Number.isSafeInteger(job.result?.denialResumes) && job.result.denialResumes > 0) report.denialResumes = job.result.denialResumes;
  if (outcomes) report.checks = { ...report.checks, ...outcomes.counts };
  else if (report.checks?.total === undefined && Number.isSafeInteger(report.verificationOmitted)) {
    report.checks = { ...report.checks, total: (report.verification?.length ?? 0) + report.verificationOmitted };
  }
  // Legacy payloads may contain unsanitized evidence even without a stored
  // result. Preserve the exact operation and choices only while an approval is pending.
  const pendingApproval = report.status === "needs_answer" && report.question?.kind === "action-approval";
  for (const key of ["summary", "headline", "message", "notice", "error", "changedFilesNote", "startupWarning"]) {
    if (typeof report[key] === "string") report[key] = redactReportText(report[key]);
  }
  if (Array.isArray(report.blockers)) report.blockers = report.blockers.map(redactBlocker);
  if (!pendingApproval) {
    if (typeof report.questionMessage === "string") report.questionMessage = redactReportText(report.questionMessage);
    if (report.question) report.question = redactQuestion(report.question);
  }
  if (Array.isArray(report.questionHistory)) report.questionHistory = report.questionHistory.map(redactQuestion);
  if (Array.isArray(report.unconsumedSteers)) report.unconsumedSteers = report.unconsumedSteers.map(row =>
    typeof row?.text === "string" ? { ...row, text: redactReportText(row.text) } : row);
  for (const key of ["touchedFiles", "preExistingChanges", "assumptions", "keyFindings", "claimedVerification", "verification"]) {
    if (Array.isArray(report[key]) && report[key] === payload[key]) report[key] = report[key].map(key === "verification" ? redactCheck : redactReportText);
  }
  return report;
}
const DIRECT_SUMMARY_LIMIT = 8000;
const DETAILS_LIST_LIMIT = 500;
const DIRECT_CHECK_LIMIT = 64;
// Keep the UTF-16 limit without cutting an astral character in half.
function truncate(text, limit) {
  const end = text.charCodeAt(limit - 1), next = text.charCodeAt(limit);
  return text.slice(0, end >= 0xd800 && end <= 0xdbff && next >= 0xdc00 && next <= 0xdfff ? limit - 1 : limit);
}

const MAX_ACTION_APPROVAL_BYTES = 16 * 1024;
const duetTarget = value => /^[\w.-]+$/.test(value) ? value : quote(value);
export function envelopeBytes({ summary, ...envelope }) {
  if (envelope.question?.kind === "action-approval" && typeof envelope.question.text === "string"
      && Buffer.byteLength(envelope.question.text) <= MAX_ACTION_APPROVAL_BYTES) {
    envelope.question = { ...envelope.question, text: "" };
  }
  return Buffer.byteLength(JSON.stringify(envelope));
}
const brief = value => truncate(redactReportText(value).replace(/\s+/g, " ").trim(), 240);
const capturedCheckText = c => `${redactCommandCredentials(c.command ?? "command")}: exit ${c.exitCode ?? "unknown"}, ${c.status ?? "unknown"}`;
const capturedCheckFailed = c => (typeof c.exitCode === "number" && c.exitCode !== 0) || c.status === "failed";
function commandOutcomes(commands) {
  if (!commands) return null;
  // Match before redaction or clipping. Missing commands or cwd cannot establish
  // a rerun. Reinsert repeated keys to preserve the final execution order.
  const latest = new Map();
  let failed = 0, passedLater = 0;
  for (const [index, command] of commands.entries()) {
    const key = command.command && command.cwd ? JSON.stringify([command.cwd, command.command]) : index;
    const failures = latest.get(key)?.failures ?? 0;
    const failure = Number(capturedCheckFailed(command));
    failed += failure;
    latest.delete(key);
    latest.set(key, { command, index, failures: failures + failure });
  }
  for (const { command, failures } of latest.values()) {
    if (command.exitCode === 0 && (command.status == null || command.status === "completed")) passedLater += failures;
  }
  return { latest, counts: { total: commands.length, ...(failed ? { failed } : {}), ...(passedLater ? { passedLater } : {}) } };
}
const checkSuffix = /: exit (-?\d+|unknown), (\S+)$/;
function redactCheck(value) {
  const suffix = checkSuffix.exec(value);
  return suffix ? redactCommandCredentials(value.slice(0, suffix.index)) + suffix[0] : redactCommandCredentials(value);
}
const checkCommand = /(?:^|[\s/'";&|])(?:(?:npm|pnpm|yarn)\s+(?:run\s+)?(?:test|lint|build|type-?check)\b|node\s+--test\b|(?:pytest|tsc|eslint|jest|vitest)\b|go\s+test\b|cargo\s+(?:test|build)\b|make\s+(?:test|lint|build|type-?check)\b)/i;
function checkPriority(text) {
  const suffix = checkSuffix.exec(text);
  const failed = suffix && capturedCheckFailed({ exitCode: suffix[1] === "unknown" ? null : Number(suffix[1]), status: suffix[2] });
  return (failed ? 2 : 0) + (checkCommand.test(suffix ? text.slice(0, suffix.index) : text) ? 1 : 0);
}
function briefCheck(value) {
  const text = redactActivity(value).replace(/\s+/g, " ").trim();
  const suffix = checkSuffix.exec(text)?.[0] ?? "";
  return text.length > 240 && suffix ? `${truncate(text, 239 - suffix.length)}…${suffix}` : truncate(text, 240);
}
const blockerIdentifiers = ["app", "tabId", "sessionId", "predecessorJobId", "predecessorStatus", "method", "kind", "server", "origin"];
const compactQuestion = question => ({ id: question.id ?? null, kind: question.kind ?? "question", text: question.kind === "action-approval" ? question.text : redactActivity(question.text),
  // fullReport has already redacted finished approvals. Live choices are
  // protocol values: the worker compares the parent's reply byte for byte.
  options: question.kind === "action-approval" ? [...(question.options ?? [])] : (question.options ?? []).map(redactReportText),
  ...(question.optionsOmitted ? { optionsOmitted: question.optionsOmitted } : {}),
  expiresInSec: Number.isFinite(question.expiresAt) ? Math.max(0, Math.ceil((question.expiresAt - Date.now()) / 1000)) : question.expiresInSec ?? null });

function nestedQuestion(blocker) {
  const { question, predecessorJobId } = blocker;
  if (question.kind !== "action-approval") return { question: compactQuestion(question) };
  const ref = { question: { id: question.id ?? null, kind: question.kind } };
  if (!predecessorJobId) return ref;
  const answerCommand = blocker.answerCommand
    ?? (question.id ? `fugato answer ${duetTarget(predecessorJobId)} --question ${quote(question.id)}` : null);
  return { ...ref, details: `fugato result ${quote(predecessorJobId)} --details`,
    ...(answerCommand ? { answerCommand } : {}) };
}

// Budget serialized UTF-8, not JS character counts: escaping and multibyte text
// both count. Details always retains the unabridged report behind this view.
function fitDirectEnvelope(report, checkPriorities) {
  const lists = [
    [report, "keyFindings"], [report, "assumptions"], [report, "deniedActions"],
    [report.checks, "ran"], [report.checks, "claimed"], [report, "changedFiles"],
    ...(report.question?.kind === "action-approval" ? [] : [[report.question, "options"]]), ...(report.blockers ?? []).map(blocker => [blocker.question, "options"]),
    [report, "blockers", 1]
  ];
  while (envelopeBytes(report) > 2000) {
    const candidates = lists.filter(([object, key, min = 0]) => object?.[key]?.length > min);
    if (!candidates.length) break;
    const [object, key] = candidates.sort(([a, ak], [b, bk]) => Buffer.byteLength(JSON.stringify(b[bk])) - Buffer.byteLength(JSON.stringify(a[ak])))[0];
    if (object === report.checks && key === "ran") {
      // Lowest priority first; ties drop the earliest command. Splicing keeps
      // surviving checks chronological without changing other lists' order.
      const index = checkPriorities.reduce((lowest, priority, i) => priority < checkPriorities[lowest] ? i : lowest, 0);
      object[key].splice(index, 1);
      checkPriorities.splice(index, 1);
    } else object[key].pop();
    if (key === "changedFiles") report.changedFilesOmitted = (report.changedFilesOmitted ?? 0) + 1;
    else if (key === "blockers") report.blockersOmitted = (report.blockersOmitted ?? 0) + 1;
    else if (key === "deniedActions") {
      report.deniedActionsOmitted = (report.deniedActionsOmitted ?? 0) + 1;
      if (!report.deniedActions.length) delete report.deniedActions;
    }
    else if (key === "options") object.optionsOmitted = (object.optionsOmitted ?? 0) + 1;
    else if (object === report.checks) report.checks.omitted += 1;
    else if (!object[key].length) delete object[key];
  }
  while (envelopeBytes(report) > 2000) {
    const strings = [
      ...(report.blockers ?? []).map(blocker => [blocker, "message"]),
      ...[report.question, ...(report.blockers ?? []).map(blocker => blocker.question)].filter(question => question && question.kind !== "action-approval")
        .flatMap(question => [[question, "text"], ...question.options.map((_, i) => [question.options, i])])
    ].filter(([object, key]) => object[key].length > 8);
    if (!strings.length) break; // Valid job handles and fixed fields fit on their own.
    const [object, key] = strings.sort(([a, ak], [b, bk]) => Buffer.byteLength(JSON.stringify(b[bk])) - Buffer.byteLength(JSON.stringify(a[ak])))[0];
    object[key] = Array.from(object[key]).slice(0, Math.floor(Array.from(object[key]).length / 2)).join("") + "…";
  }
  if (report.changedFilesOmitted === 0) delete report.changedFilesOmitted;
  return report;
}

export function directReport(payload, job = {}, env = process.env) {
  const outcomes = commandOutcomes(job.result?.commandExecutions);
  const full = fullReport(payload, job, outcomes);
  if (full.budgetNote) full.summary = `${full.budgetNote}\n${full.summary ?? full.headline ?? ""}`;
  // Stored results can predate the merged compact projection.
  const blockers = dedupeBlockers([...(payload.blockers ?? []).map(redactBlocker), ...(full.blockers ?? [])]);
  full.blockers = blockers.slice(0, 3);
  const blockersOmitted = Math.max(blockers.length, (payload.blockers?.length ?? 0) + (payload.blockersOmitted ?? 0)) - full.blockers.length;
  if (full.reason?.code === "budget_exceeded") full.blockers = [...(full.blockers ?? []), {
    code: "budget_exceeded", message: `Stopped at the ${full.reason.limit === "max_minutes" ? "running-time" : "token"} budget (${full.reason.limit}).`
  }];
  const worker = job.agentName ?? full.agentName ?? null;
  const jobId = full.jobId ?? job.id ?? null;
  let target = jobId;
  if (worker && jobId) {
    try { target = reportWorkerTarget(job, reportJobs(job, env), worker, jobId, env); }
    catch { /* Unavailable or invalid records must use the exact job ID. */ }
  }
  const workspace = job.workspaceRoot ?? job.request?.cwd;
  const cwdOption = workspace && resolveWorkspaceRoot(workspace) !== resolveWorkspaceRoot(process.cwd()) ? ` --cwd ${quote(workspace)}` : "";
  const command = target ? `${duetTarget(target)}${cwdOption}` : null;
  const summary = redactActivity(full.summary ?? full.headline ?? full.message ?? full.error ?? "");
  /** @type {Record<string, any> & { summary: string }} */
  const report = {
    status: full.status,
    worker,
    jobId,
    ...(full.backend === "antigravity" ? { backend: "antigravity", provider: "Google Antigravity" } : {}),
    summary: truncate(summary, DIRECT_SUMMARY_LIMIT),
    ...(full.summaryTruncated || summary.length > DIRECT_SUMMARY_LIMIT ? { summaryTruncated: true } : {})
  };
  if (full.blockers?.length) report.blockers = full.blockers.map(blocker => ({ code: truncate(blocker.code, 64), message: brief(blocker.message ?? ""),
    ...Object.fromEntries(blockerIdentifiers.filter(key => typeof blocker[key] === "string" && blocker[key])
      .map(key => [key, truncate(redactActivity(blocker[key]), 240)])),
    ...(typeof blocker.closed === "boolean" ? { closed: blocker.closed } : {}),
    ...(blocker.code === "thread_busy" && blocker.question ? nestedQuestion(blocker) : {}),
    ...(blocker.code === "thread_busy" && blocker.cancelCommand ? { cancelCommand: blocker.cancelCommand } : {}),
    ...(blocker.code === "thread_busy" && blocker.recoveryCommand ? { recoveryCommand: blocker.recoveryCommand } : {}) }));
  if (blockersOmitted > 0) report.blockersOmitted = blockersOmitted;
  if (full.question) {
    const question = typeof full.question === "string" ? { text: full.question } : full.question;
    report.question = compactQuestion(question);
  }
  if (full.touchedFiles?.length || full.touchedFilesOmitted) {
    report.changedFiles = (full.touchedFiles ?? []).map(brief);
    report.changedFilesOmitted = full.touchedFilesOmitted ?? 0;
  }
  if (full.changedFilesShared) Object.assign(report, { changedFilesShared: true, changedFilesNote: full.changedFilesNote });
  // Rank all captured commands before applying either text or list budgets;
  // the details view's independent caps must not hide a late failed check.
  const selectedChecks = outcomes ? Array.from(outcomes.latest.values(), ({ command, index, failures }) => ({
    command, index, priority: (failures ? 2 : 0) + (checkCommand.test(command.command) ? 1 : 0)
  })) : (full.verification ?? []).map((text, index) => ({ text, index, priority: checkPriority(text) }));
  // Leave room for both the latest verification and an outstanding failure
  // even when one category alone would fill the whole sample.
  if (outcomes) {
    const check = selectedChecks.findLast(entry => checkCommand.test(entry.command.command) && !capturedCheckFailed(entry.command));
    const failure = selectedChecks.findLast(entry => capturedCheckFailed(entry.command));
    if (check) check.priority = 4;
    if (failure) failure.priority = 5;
  }
  if (selectedChecks.length > DIRECT_CHECK_LIMIT) {
    // Select once, before briefing or envelope fitting. This bounds repeated
    // JSON work regardless of how many command events the turn captured.
    selectedChecks.sort((a, b) => b.priority - a.priority || b.index - a.index);
    selectedChecks.length = DIRECT_CHECK_LIMIT;
    selectedChecks.sort((a, b) => a.index - b.index);
  }
  const checkPriorities = selectedChecks.map(check => check.priority);
  const total = full.checks?.total;
  const count = total ?? full.verification?.length ?? 0;
  if (total !== undefined || count || full.claimedVerification?.length || full.checks?.failed) {
    report.checks = { ran: selectedChecks.map(check => briefCheck(check.command ? capturedCheckText(check.command) : check.text)),
      claimed: (full.claimedVerification ?? []).map(brief),
      ...(total !== undefined ? { total } : {}),
      ...(full.checks?.failed ? { failed: full.checks.failed } : {}),
      ...(full.checks?.passedLater ? { passedLater: full.checks.passedLater } : {}),
      omitted: count - selectedChecks.length + (full.claimedVerificationOmitted ?? 0) };
  }
  if (full.assumptions?.length) report.assumptions = full.assumptions.slice(0, 12).map(brief);
  if (full.keyFindings?.length) report.keyFindings = full.keyFindings.slice(0, 12).map(brief);
  Object.assign(report, denialReportFields(full, 3, 240));
  const rawUnconsumed = Array.isArray(full.unconsumedSteers) ? full.unconsumedSteers
    : Array.isArray(job.result?.unconsumedSteers) ? job.result.unconsumedSteers
    : Array.isArray(job.unconsumedSteers) ? job.unconsumedSteers : [];
  const validUnconsumed = rawUnconsumed
    .filter(entry => entry && typeof entry === "object" && typeof entry.id === "string" && typeof entry.text === "string")
    .map(entry => ({ id: truncate(brief(entry.id), 64), text: brief(entry.text), ...(entry.status === "unknown" ? { status: "unknown" } : {}) }))
    .filter(entry => /^[A-Za-z0-9._:-]{1,64}$/.test(entry.id) && entry.text.length > 0);
  const priorUnconsumedOmitted = Number.isSafeInteger(full.unconsumedSteersOmitted) && full.unconsumedSteersOmitted > 0
    ? full.unconsumedSteersOmitted : 0;
  const totalUnconsumed = validUnconsumed.length + priorUnconsumedOmitted;
  const unconsumedSteers = validUnconsumed.slice(0, 3);
  const unconsumedSteersOmitted = Math.max(0, totalUnconsumed - unconsumedSteers.length);
  if (unconsumedSteers.length) report.unconsumedSteers = unconsumedSteers;
  if (unconsumedSteersOmitted) report.unconsumedSteersOmitted = unconsumedSteersOmitted;
  const rawNotice = typeof full.notice === "string" && full.notice.trim() ? full.notice
    : typeof job.notice === "string" && job.notice.trim() ? job.notice : null;
  const noticeText = rawNotice
    ? truncate(redactReportText(rawNotice).replace(/\s+/g, " ").trim(), 600)
    : totalUnconsumed
      ? `${totalUnconsumed} mid-turn steering ${totalUnconsumed === 1 ? "message was" : "messages were"} not delivered before the Gemini turn ended; resend with SendMessage if still needed.`
      : null;
  if (noticeText) report.notice = noticeText;
  if (full.usage) {
    report.usage = full.usage;
    const model = job.result?.model ?? job.request?.model;
    if (report.backend === "antigravity" && typeof model === "string") report.model = truncate(redactActivity(model), 200);
  }
  const busy = full.blockers?.find(blocker => blocker.code === "thread_busy");
  const runtimeBlocker = full.status === "blocked" && full.blockers?.find(blocker =>
    ["context_window_exceeded", "provider_refused", "auth_required"].includes(blocker.code));
  const busyAnswer = report.blockers?.find(blocker => blocker.code === "thread_busy")?.answerCommand ?? busy?.answerCommand;
  const nextCommand = target => busy ? busyAnswer ?? report.blockers.find(blocker => blocker.code === "thread_busy")?.recoveryCommand ?? null
    // Setup needs no thread, and a fresh task suits any task job, resumable or not.
    : runtimeBlocker && (runtimeBlocker.code === "auth_required" || job.jobClass === "task") ? runtimeBlocker.code === "auth_required" ? "fugato setup" : `fugato task --fresh${cwdOption}`
    : !target || ["completed", "ownership_moved"].includes(full.status) ? null
    : full.status === "needs_answer" ? full.question?.id ? `fugato answer ${target} --question ${quote(full.question.id)}` : null
    : ACTIVE.has(full.status) ? `fugato wait ${target}`
    : resumableTask(job) ? `fugato task --to ${target}` : null;
  report.next = nextCommand(command);
  report.details = jobId ? `fugato result ${quote(jobId)}${cwdOption} --details` : null;
  if (envelopeBytes(report) > 2000) {
    // Blocker commands act on the predecessor, not the refused job. Use its
    // recorded ID without parsing shell text; full details keep the originals.
    report.blockers?.forEach((blocker, index) => {
      const predecessor = full.blockers[index].predecessorJobId;
      if (typeof predecessor !== "string" || !predecessor) return;
      for (const [key, action] of [["cancelCommand", "cancel"], ["recoveryCommand", "status"]]) {
        if (blocker[key]) blocker[key] = `fugato ${action} ${duetTarget(predecessor)} --json`;
      }
    });
    report.next = nextCommand(command);
  }
  // Shrink or drop unconsumedSteers (preserving unconsumedSteersOmitted count)
  // before fitDirectEnvelope trims changedFiles, checks or blocker messages.
  while (envelopeBytes(report) > 2000 && report.unconsumedSteers?.length > 0) {
    if (report.unconsumedSteers.length > 1) {
      report.unconsumedSteers.pop();
      report.unconsumedSteersOmitted = (report.unconsumedSteersOmitted ?? 0) + 1;
    } else if (report.unconsumedSteers[0].text.length > 24) {
      report.unconsumedSteers[0].text = `${truncate(report.unconsumedSteers[0].text, Math.floor(report.unconsumedSteers[0].text.length / 2))}…`;
    } else {
      delete report.unconsumedSteers;
      report.unconsumedSteersOmitted = (report.unconsumedSteersOmitted ?? 0) + 1;
    }
  }
  while (envelopeBytes(report) > 2000 && report.notice?.length > 48) {
    report.notice = `${truncate(report.notice, Math.floor(report.notice.length / 2))}…`;
  }
  fitDirectEnvelope(report, checkPriorities);
  // Long workspace paths can exceed the fixed-field budget even after text
  // fitting. Exact IDs resolve across stored workspaces without a cwd hint.
  if (cwdOption && jobId && envelopeBytes(report) > 2000) {
    const exact = duetTarget(jobId);
    report.next = nextCommand(exact);
    if (envelopeBytes(report) > 2000) report.details = `fugato result ${quote(jobId)} --details`;
  }
  if (envelopeBytes(report) > 2000) {
    // Legacy blockers may have no target metadata. Omit an oversized command
    // from this compact view rather than truncate it into an invalid command.
    const commands = (report.blockers ?? []).flatMap(blocker => ["cancelCommand", "recoveryCommand"]
      .filter(key => blocker[key]).map(key => [blocker, key]))
      .sort(([a, ak], [b, bk]) => Buffer.byteLength(b[bk]) - Buffer.byteLength(a[ak]));
    for (const [blocker, key] of commands) {
      delete blocker[key];
      report.next = nextCommand(cwdOption && jobId ? duetTarget(jobId) : command);
      if (envelopeBytes(report) <= 2000) break;
    }
  }
  // Identifier fields are bounded independently; trim unusually large values
  // only after optional prose and recovery-command copies have been fitted.
  while (envelopeBytes(report) > 2000) {
    const identifiers = (report.blockers ?? []).flatMap(blocker => blockerIdentifiers
      .filter(key => typeof blocker[key] === "string" && blocker[key].length > 64).map(key => [blocker, key]));
    if (!identifiers.length) break;
    const [blocker, key] = identifiers.sort(([a, ak], [b, bk]) => Buffer.byteLength(b[bk]) - Buffer.byteLength(a[ak]))[0];
    blocker[key] = truncate(blocker[key], Math.max(64, Math.floor(blocker[key].length / 2)));
  }
  while (envelopeBytes(report) > 2000 && report.notice?.length > 16) {
    report.notice = `${truncate(report.notice, Math.floor(report.notice.length / 2))}…`;
  }
  if (envelopeBytes(report) > 2000 && report.notice) delete report.notice;
  // A fresh task must keep its workspace. Omit a command that still cannot fit.
  if (envelopeBytes(report) > 2000) report.next = null;
  return report;
}
export function ownershipNotice(job, owner) {
  if (!owner || job.ownerId === owner || !job.retiredOwnerIds?.includes(owner)) return null;
  return { status: "ownership_moved", jobStatus: job.status, jobId: job.id, ownerId: job.ownerId,
    ...(job.agentName ? { agentName: job.agentName } : {}),
    threadId: job.threadId ?? null, turnId: job.turnId ?? null,
    message: "Ownership moved to a replacement worker. Stop polling; do not reuse its ownerId or adopt again." };
}
export function adoptJob(cwd, id, sessionId) {
  let status;
  const job = updateJob(cwd, id, current => {
    const now = Date.now();
    const expired = (current.result?.interruptionReason ?? current.report?.interruptionReason ?? current.interruptionReason) === "lease_expired";
    if (!ACTIVE.has(current.status)) { status = expired ? "lease_expired" : "job_ended"; return null; }
    if (current.leaseExpiresAt <= now || current.cancelRequested?.reason === "lease_expired") { status = "lease_expired"; return null; }
    if (current.cancelRequested || current.phase === "interrupting") { status = "interrupting"; return null; }
    if (current.jobClass !== "task" || !Number.isFinite(current.leaseExpiresAt)) { status = "not_adoptable"; return null; }
    const destinationSession = sessionId || (current.sessionId === undefined ? current.ownerId : current.sessionId) || null;
    const agentName = current.agentName ? reserveAgentName([], { cwd, sessionId: destinationSession, preferredName: current.agentName, threadId: current.threadId }) : undefined;
    const nextOwner = ownerId(id);
    status = "adopted";
    return { ownerId: nextOwner, agentName, retiredOwnerIds: [...new Set([...(current.retiredOwnerIds ?? []), current.ownerId].filter(Boolean))],
      // A replacement launched in another Claude session takes over cleanup.
      // Without a caller session, preserve the original (including legacy) scope.
      sessionId: destinationSession,
      leaseRenewedAt: now, leaseExpiresAt: now + (current.leaseSec ?? 180) * 1000,
      ownerAttached: false, ownerDetachedAt: null, ownerDetachReason: null,
      activityCursors: { ...current.activityCursors, [activityReader(nextOwner)]: current.activityCursors?.[activityReader(current.ownerId)] ?? 0 }
    };
  });
  return { ...progressSnapshot(job), status, jobStatus: job.status, adopted: status === "adopted", leaseExpiresAt: job.leaseExpiresAt ?? null,
    ...(status === "adopted" ? { waitCommand: companionCommand(`wait ${quote(job.id)} --owner ${quote(job.ownerId)} --cwd ${quote(job.request?.cwd ?? cwd)} ${job.direct ? "--direct" : "--report"}`) }
      : { ...continuationReport(job), ...(status === "lease_expired" ? { interruptionReason: "lease_expired", interruptionConfirmed: job.result?.interruptionConfirmed ?? job.interruptionConfirmed ?? null } : {}) }) };
}
export function leaseSnapshot(job, now = Date.now()) {
  if (!ACTIVE.has(job.status) || !job.leaseExpiresAt) return {};
  const lastRenewal = job.leaseRenewedAt ?? job.leaseExpiresAt - (job.leaseSec ?? 180) * 1000;
  // Native Agent stops have no companion callback. Infer staleness after the
  // maximum 60-second wait plus handoff time, or half a short lease. Direct
  // owners can sleep between waits much longer, so use half their full lease.
  const halfLeaseMs = (job.leaseSec ?? 180) * 500;
  const staleAfterMs = job.direct === true ? halfLeaseMs : Math.min(65000, halfLeaseMs);
  const orphaned = now - lastRenewal >= staleAfterMs;
  return { orphaned, leaseRemainingSec: Math.max(0, Math.ceil((job.leaseExpiresAt - now) / 1000)), leaseRenewedAt: lastRenewal,
    ...(orphaned && job.id ? { adoptCommand: companionCommand(`adopt ${quote(job.id)} --cwd ${quote(job.request?.cwd ?? job.workspaceRoot)} --json`) } : {}) };
}
export function leaseExpiryReport(job) {
  if ((job.result?.interruptionReason ?? job.report?.interruptionReason ?? job.interruptionReason) !== "lease_expired") return {};
  return { interruptionReason: "lease_expired", ...continuationReport(job) };
}
const questionOptions = question => question.kind === "action-approval" ? [...(question.options ?? [])]
  : (question.options ?? []).map(option => snippet(option, 160));
export function questionMessage(question) {
  const options = questionOptions(question);
  return `Question ${question.id}: ${question.kind === "action-approval" ? question.text : snippet(question.text, 1000)} | Options: ${options.length ? options.map(option => JSON.stringify(option)).join("; ") : "(none)"}`;
}
function cancellationPatch(job, reason, now) {
  return { cancelRequested: { reason, at: new Date().toISOString() },
    ...(budgetEnabled(job.budget) ? { budget: advanceBudget(job, now, { running: false }) } : {}) };
}
export function requestCancel(cwd, id, reason = "cancelled_by_user", { expect = null, ...options } = {}) {
  let applied = false;
  const result = updateBudgetJob(cwd, id, (job, now) => {
    if (!(ACTIVE.has(job.status) || unresolvedTask(job)) || (expect && !expect(job))) return null;
    applied = true;
    if (job.cancelRequested) return null;
    return cancellationPatch(job, reason, now);
  }, options);
  // Conditional callers must distinguish an unchanged record from cancellation.
  return expect && !applied ? null : result;
}
export function answerQuestion(cwd, id, questionId, answer, owner) {
  if (typeof answer !== "string" || !answer.trim() || answer.length > 8000) throw new Error("Answer stdin must contain 1–8000 characters.");
  return updateJob(cwd, id, job => {
    if (ownershipNotice(job, owner)) return null;
    if (owner !== undefined && (!owner || job.ownerId !== owner)) throw new Error("Answer requires the current --owner; no answer was sent.");
    if (!ACTIVE.has(job.status) || !answerableQuestion(job) || job.pendingQuestion.id !== questionId) throw new Error("Question is no longer pending; no answer was sent.");
    if (job.cancelRequested || (job.leaseExpiresAt && job.leaseExpiresAt <= Date.now())) throw new Error("Owner lease expired or job is stopping; no answer was sent.");
    return { pendingQuestion: { ...job.pendingQuestion, answer: answer.trim() } };
  });
}
export function answerableQuestion(job, now = Date.now()) {
  const question = job.pendingQuestion;
  return question && question.answer === undefined && !(now >= question.expiresAt) ? question : null;
}
export const ASK_PARENT = {
  type: "function", name: "ask_parent",
  description: "Ask the parent Claude agent one blocking mid-task question. Use only when an answer materially changes authorized work. Never include secrets or page content. The parent can answer within this same turn; on timeout proceed on a conservative assumption and report it.",
  inputSchema: { type: "object", properties: { question: { type: "string", maxLength: 1000 }, options: { type: "array", maxItems: 6, items: { type: "string", maxLength: 160 } } }, required: ["question"], additionalProperties: false }
};
const textReply = text => ({ success: true, contentItems: [{ type: "inputText", text }] });
export const PARENT_BRIDGE_SERVER = "duet_parent";
// The bridge retains its thread from either a thread handle or the starting job.
// The shared broker keeps threads and MCP servers loaded across runs; calls find
// the recorded turn owner across workspaces, never a newer queued reservation.
export const PARENT_BRIDGE_ENV = { cwd: "CODEX_COMPANION_BRIDGE_CWD", threadId: "CODEX_COMPANION_BRIDGE_THREAD", jobId: "CODEX_COMPANION_BRIDGE_JOB" };
export function activeJobForThread(cwd, threadId) {
  if (!threadId) return null;
  const candidates = listJobs(cwd).filter(job => job.threadId === threadId && ACTIVE.has(job.status));
  candidates.sort((a, b) => String(b.createdAt ?? "").localeCompare(String(a.createdAt ?? "")));
  return candidates[0]?.id ?? null;
}
/**
 * Block one Codex question on the job file until the owner answers, the
 * question times out, or the job is stopped. Shared by the in-process dynamic
 * tool (compatibility fallback) and the stdio MCP bridge process, so the
 * owner-facing wait/answer flow is identical for both.
 */
// kind "question" is Codex's own ask_parent call; kind "approval" is a Computer
// Use request the runtime forwards, with the fixed choices from APPROVAL_CHOICES.
const questionCaller = { pid: process.pid, nonce: randomUUID() };
const sameQuestionCaller = (left, right) => left?.pid === right?.pid && left?.nonce === right?.nonce;
function questionCallerGone(previous, caller) {
  if (!Number.isInteger(previous?.pid) || !previous.nonce) return false;
  // A new process can reuse a dead bridge's PID, but never its start nonce.
  if (previous.pid === caller.pid) return previous.nonce !== caller.nonce;
  try { process.kill(previous.pid, 0); return false; }
  catch (error) { return error.code === "ESRCH"; }
}
// Opt-in jobs serialize all question kinds across the worker and MCP bridge.
// Tickets keep the existing slot's ownership/answer-transfer rules unchanged.
function questionPoll(signal) {
  return new Promise(resolve => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve(undefined);
    };
    const timer = setTimeout(done, 100);
    if (signal?.aborted) done();
    else signal?.addEventListener("abort", done, { once: true });
  });
}
export async function askParentQuestion(cwd, id, question, context = {}) {
  const job = readJobFile(resolveJobFile(cwd, id));
  const timeoutSec = job.questionTimeoutSec ?? 900;
  const deadline = (context.receivedAt ?? Date.now()) + (context.receivedAt === undefined ? timeoutSec : Math.min(86400 - 120, timeoutSec)) * 1000;
  const cancelled = () => context.cancelSignal?.aborted || context.cancelled?.();
  const slotContext = { ...context, deadline, cancelled };
  if (job.request?.permissionPolicy?.mapping !== "claude" && job.request?.backend !== "antigravity") return askParentQuestionSlot(cwd, id, question, slotContext);
  const caller = context.caller ?? questionCaller, ticketId = randomUUID();
  const turnId = context.turnId ?? job.turnId;
  let admitted = false;
  try {
    while (!context.signal?.aborted && !context.stopped?.() && !cancelled() && Date.now() < deadline) {
      let ready = false, ended = false, full = false;
      updateJob(cwd, id, current => {
        if (!ACTIVE.has(current.status) || current.cancelRequested || current.turnId !== turnId || context.ownsTurn?.(current) === false) { ended = true; return null; }
        const queue = (current.questionQueue ?? []).filter(entry => entry.expiresAt > Date.now() && entry.turnId === turnId && !questionCallerGone(entry.caller, caller));
        if (!queue.some(entry => entry.id === ticketId)) {
          if (admitted) { ended = true; return {}; }
          if (queue.length >= 32) { full = true; return {}; }
          queue.push({ id: ticketId, caller, turnId, expiresAt: deadline }); admitted = true;
        }
        const pending = current.pendingQuestion;
        const transfer = pending?.answer !== undefined && questionCallerGone(pending.caller, caller) &&
          (question.kind ?? "question") === "question" && question.callId && pending.callId === question.callId &&
          pending.kind === "question" && pending.turnId === turnId && pending.text === question.question &&
          JSON.stringify(pending.options) === JSON.stringify(question.options ?? []);
        ready = queue[0]?.id === ticketId && (!pending || transfer || (pending.expiresAt <= Date.now() && (pending.answer === undefined || questionCallerGone(pending.caller, caller))));
        return queue.length === current.questionQueue?.length && queue.every((entry, index) => entry.id === current.questionQueue[index].id) ? null : { questionQueue: queue };
      });
      if (ended) return { text: "Task stopped or permission context changed.", resolution: "interrupted" };
      if (full) return { text: "Parent question queue is full; no approval granted.", resolution: "busy" };
      if (ready) return await askParentQuestionSlot(cwd, id, question, { ...slotContext, caller, turnId });
      await questionPoll(context.cancelSignal ?? context.signal);
    }
    return { text: "No parent answer; no approval granted.", resolution: context.signal?.aborted || context.stopped?.() ? "interrupted" : cancelled() ? "cancelled" : "timeout" };
  } finally {
    if (admitted) updateJob(cwd, id, current => ({ questionQueue: (current.questionQueue ?? []).filter(entry => entry.id !== ticketId) }));
  }
}

async function askParentQuestionSlot(cwd, id, { question, options = [], kind = "question", callId = null, binding = null }, { signal = null, cancelSignal = null, onProgress = null, stopped = () => false, cancelled, caller = questionCaller, turnId = null, deadline, ownsTurn = null }) {
  let questionId = `${kind}-${randomUUID()}`;
  let askedAt = new Date(Date.now()).toISOString();
  // Tool call IDs come from the dynamic request or MCP _meta.callId. Approval
  // requests have no ask_parent item. Never guess a missing ID from question
  // order, text, or the MCP transport's independent request ID.
  callId = kind === "question" ? callId : null;
  const historyPatch = (current, resolution, answer = undefined) => {
    const entry = {
      id: questionId, callId, kind, text: question, options, askedAt, ...(binding ? { binding: { ...binding, jobId: id } } : {}),
      answeredAt: answer === undefined ? null : new Date(Date.now()).toISOString(),
      answer: answer === undefined ? null : answer.slice(0, 2000), resolution
    };
    return {
      questionHistory: [...(current.questionHistory ?? []).slice(-19), kind === "action-approval" ? redactQuestion(entry) : entry],
      ...recordApprovalResolution(current, entry)
    };
  };
  let admission;
  const admittedJob = updateBudgetJob(cwd, id, (current, now) => {
    if (ownsTurn?.(current) === false) { admission = "interrupted"; return null; }
    let patch = {};
    const previous = current.pendingQuestion;
    const callerGone = previous && questionCallerGone(previous.caller, caller);
    // Transfer an undelivered answer only to an exact call on the same turn.
    // Claim under the lock; concurrent retries cannot both consume the answer.
    if (ACTIVE.has(current.status) && !current.cancelRequested && previous?.answer !== undefined && callerGone &&
        kind === "question" && callId && previous.callId === callId && previous.kind === kind &&
        turnId && previous.turnId === turnId && current.turnId === turnId && previous.text === question &&
        JSON.stringify(previous.options) === JSON.stringify(options)) {
      questionId = previous.id;
      askedAt = previous.askedAt;
      return { pendingQuestion: { ...previous, caller }, phase: "needs_answer" };
    }
    // A live caller still owns its accepted answer after expiry. A dead caller
    // that was not retried must not block every subsequent question forever.
    if (previous && now >= previous.expiresAt && (previous.answer === undefined || callerGone)) {
      const resolution = previous.answer === undefined ? "expired" : "orphaned";
      const archived = {
        id: previous.id, callId: previous.callId ?? null, kind: previous.kind ?? "question",
        text: previous.text, options: previous.options, askedAt: previous.askedAt,
        answeredAt: null, answer: previous.answer?.slice(0, 2000) ?? null, resolution
      };
      patch = { pendingQuestion: null, phase: current.cancelRequested ? "interrupting" : "running",
        ...(budgetEnabled(current.budget) ? { budget: advanceBudget(current, now) } : {}),
        lastQuestion: { id: previous.id, resolution },
        questionHistory: [...(current.questionHistory ?? []).slice(-19), archived.kind === "action-approval" ? redactQuestion(archived) : archived],
        ...recordApprovalResolution(current, archived) };
      current = { ...current, ...patch };
    }
    if (!ACTIVE.has(current.status) || current.cancelRequested || (turnId && current.turnId !== turnId)) admission = "interrupted";
    else if (current.pendingQuestion) admission = "busy";
    else {
      const pending = { id: questionId, callId, kind, text: question, options, askedAt, caller, turnId: current.turnId ?? null,
        ...(binding ? { binding: { ...binding, jobId: id } } : {}),
        expiresAt: deadline };
      return { ...patch, pendingQuestion: pending, phase: "needs_answer",
        ...(budgetEnabled(current.budget) ? { budget: advanceBudget(current, now, { running: false }) } : {}) };
    }
    return { ...patch, ...historyPatch(current, admission) };
  });
  if (admission === "interrupted") {
    return { text: "The owner cancelled this task. Stop work and report interrupted.", resolution: "interrupted" };
  }
  if (admission === "busy") {
    return { text: "Another parent question is pending. Proceed on a conservative assumption and report it.", resolution: "busy" };
  }
  const pending = admittedJob.pendingQuestion;
  const ownsQuestion = current => current.pendingQuestion?.id === questionId && sameQuestionCaller(current.pendingQuestion.caller, caller);
  onProgress?.({ message: `Parent question pending: ${questionId}.`, phase: "needs_answer" });
  let text = "No answer arrived before the timeout. Proceed on a conservative assumption within the authorized scope and report the assumption. If essential input is missing, finish with needs_input.";
  let resolution = "timeout";
  const aborted = () => signal?.aborted || stopped();
  try {
    while (!aborted() && !cancelled() && Date.now() < pending.expiresAt) {
      const current = readJobFile(resolveJobFile(cwd, id));
      if (!ACTIVE.has(current.status) || current.cancelRequested) break;
      if (!ownsQuestion(current)) break;
      if (current.pendingQuestion.answer !== undefined) { text = current.pendingQuestion.answer; resolution = "answered"; break; }
      await questionPoll(cancelSignal ?? signal);
    }
    const current = readJobFile(resolveJobFile(cwd, id));
    if (aborted() || !ACTIVE.has(current.status) || current.cancelRequested) { resolution = "interrupted"; text = "The owner cancelled this task. Stop work and report interrupted."; }
    else if (cancelled()) { resolution = "cancelled"; text = kind === "question" ? "Parent question is no longer pending." : "Approval request is no longer pending; no approval granted."; }
    else if (ownsQuestion(current) && current.pendingQuestion.answer !== undefined) { text = current.pendingQuestion.answer; resolution = "answered"; }
    return { text, resolution };
  } finally {
    updateBudgetJob(cwd, id, (current, now) => {
      if (!ownsQuestion(current)) {
        // Admission may already have archived this abandoned question. Never
        // clear a successor's slot, restore its phase or duplicate its history.
        return current.pendingQuestion?.id === questionId || current.questionHistory?.some(entry => entry.id === questionId) ? {} : historyPatch(current, resolution);
      }
      return { ...historyPatch(current, resolution, current.pendingQuestion.answer), lastQuestion: { id: questionId, resolution },
        pendingQuestion: null, phase: resolution === "interrupted" || current.cancelRequested ? "interrupting" : "running",
        ...(budgetEnabled(current.budget) ? { budget: advanceBudget(current, now, { running: resolution !== "interrupted" && ACTIVE.has(current.status) }) } : {}) };
    });
    onProgress?.(`Parent question ${resolution}: ${questionId}.`);
  }
}
export function isParentQuestion(message, policy) {
  const p = message.params;
  return message.method === "item/tool/call" && p?.tool === "ask_parent" && (p.namespace == null || p.namespace === "") &&
    p.threadId === policy.threadId && p.turnId === policy.turnId && Boolean(policy.turnId) &&
    typeof p.callId === "string" && p.arguments && typeof p.arguments.question === "string" &&
    p.arguments.question.trim().length > 0 && p.arguments.question.length <= 1000 &&
    Object.keys(p.arguments).every(k => ["question", "options"].includes(k)) &&
    (p.arguments.options === undefined || Array.isArray(p.arguments.options) && p.arguments.options.length <= 6 && p.arguments.options.every(o => typeof o === "string" && o.length <= 160));
}

// The runtime owns the job record; the turn capture owns the live connection.
// Associate them by signal so cleanup can be recorded even if capture throws.
const runtimeJobs = new WeakMap();
const budgetRuntimes = new Set();
const BUDGET_TICK_MS = 5000;
/** Returns whether this runtime owns the queue wait and should arbitrate lease expiry. */
export function supervisesQueueLease(signal, jobFile) {
  return Boolean(jobFile && runtimeJobs.get(signal)?.jobFile === jobFile);
}
// Refresh the watchdog (including budgets) before the locked admission below.
export function runtimeStopRequested(signal) {
  const runtime = runtimeJobs.get(signal);
  try { runtime?.pollStop?.(); } catch { /* the tick records its own failures */ }
  return Boolean(signal?.aborted || runtime?.reason);
}
// The durable submission is the point of admission. A competing stop or
// owner detach must be checked on that same record, even after a clean poll.
export function admitTurnSubmission(cwd, { jobId = null, signal = null }, threadId, transport, handles = {}, resume = false) {
  if (runtimeStopRequested(signal)) return false;
  if (!jobId) return true;
  const runtime = runtimeJobs.get(signal);
  let admitted = false;
  const saved = updateBudgetJob(cwd, jobId, (job, now) => {
    if (!ACTIVE.has(job.status) || job.cancelRequested || signal?.aborted ||
        (job.pid && job.pid !== process.pid) || (job.executionClaim && job.executionClaim.pid !== process.pid)) return null;
    if (resume ? !job.turnSubmission || job.threadId !== threadId || job.turnId !== handles.turnId
      : job.turnSubmission || job.turnId || (job.threadId && job.threadId !== threadId)) return null;
    const reason = runtime?.parentExited(job) ? "parent_exit"
      : job.leaseExpiresAt && now >= job.leaseExpiresAt ? "lease_expired"
      : ownerLost(job, now) ? job.ownerAttached ? "owner_lost" : "owner_stopped" : null;
    if (reason) return cancellationPatch(job, reason, now);
    admitted = true;
    const at = new Date().toISOString();
    return { threadId, ...handles,
      // ACP has its turn handle at submission. Codex starts the clock when
      // turn/start acknowledges the handle. Denial resumes share that budget.
      ...(!resume && handles.turnId && budgetEnabled(job.budget)
        ? { budget: advanceBudget({ ...job, ...handles, threadId }, now) } : {}),
      turnSubmission: resume
      ? { ...job.turnSubmission, resumedAt: at, denialResumes: (job.turnSubmission.denialResumes ?? 0) + 1 }
      : { at, transport, threadId } };
  });
  // Aborting can itself publish progress. Never call it inside updateJob.
  if (saved.cancelRequested) runtime?.stop(saved.cancelRequested.reason);
  return admitted;
}
/** Freezes running-time accounting once the exact root turn has durably ended. */
export function recordTurnBudgetEnd(signal, threadId, turnId) {
  runtimeJobs.get(signal)?.recordTurnBudgetEnd(threadId, turnId);
}
// Called only after Codex validates and subtracts the thread's pre-turn usage.
export function recordTurnTokenUsage(threadId, turnId, usage) {
  for (const runtime of budgetRuntimes) runtime.checkBudget(usage.totalTokens, { threadId, turnId });
}
export function recordBackgroundTerminals(signal, backgroundTerminals) {
  const runtime = runtimeJobs.get(signal);
  if (runtime) updateJob(runtime.cwd, runtime.id, () => ({ backgroundTerminals }));
}

export class JobRuntime {
  constructor(cwd, id, { foreground = false, parentPid = null, onProgress = null } = {}) {
    this.cwd = cwd; this.id = id; this.onProgress = onProgress;
    const startPpid = foreground ? parentPid ?? process.ppid : null;
    this.abort = new AbortController(); this.reason = null;
    runtimeJobs.set(this.abort.signal, this);
    this.jobFile = resolveJobFile(cwd, id);
    const initial = readJobFile(this.jobFile);
    this.budgetActive = budgetEnabled(initial.budget);
    this.budgetCheckedAt = 0;
    this.turnEndedAt = initial.budget?.turnEndedAt ?? null;
    if (this.budgetActive && this.turnEndedAt == null) budgetRuntimes.add(this);
    this.handlers = new Map();
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
      const handler = () => this.stop(`signal_${signal.toLowerCase()}`);
      this.handlers.set(signal, handler); process.on(signal, handler);
    }
    const foregroundOwner = initial.ownerId;
    const originalOwner = current => foreground && current.ownerId === foregroundOwner && !current.retiredOwnerIds?.length;
    this.parentExited = current => originalOwner(current) && process.ppid !== startPpid;
    this.lastTickAt = Date.now();
    const tick = () => {
      if (this.reason) return;
      const now = Date.now(), paused = now - this.lastTickAt > PAUSE_THRESHOLD_MS;
      try {
        // Shift the current record under its lock before checking a wake tick.
        // Cancellation still wins, and normal checks resume on the next tick.
        const job = this.observeClock(now);
        const sameOwner = current => current.ownerId === job.ownerId && current.ownerAttachedAt === job.ownerAttachedAt;
        if (job.cancelRequested) this.stop(job.cancelRequested.reason);
        else if (this.parentExited(job)) this.stop("parent_exit", {
          expect: current => !current.cancelRequested && originalOwner(current)
        });
        // Evaluate every tick from this record; only persistence is throttled.
        else if (this.budgetActive && this.turnEndedAt == null && job.budget?.turnEndedAt == null && this.checkBudget(undefined, null, job, now)) return;
        else if (!paused && job.leaseExpiresAt && now >= job.leaseExpiresAt) this.stop("lease_expired", {
          expect: current => !current.cancelRequested && sameOwner(current) && Boolean(current.leaseExpiresAt) && Date.now() >= current.leaseExpiresAt
        });
        // owner_stopped: the owner marked its exit (user stopped the agent/wait).
        // owner_lost: the heartbeat went silent (killed outright or crashed).
        else if (!paused && !originalOwner(job) && ownerLost(job, now)) this.stop(job.ownerAttached ? "owner_lost" : "owner_stopped", {
          expect: current => !current.cancelRequested && sameOwner(current) && current.ownerAttached === job.ownerAttached && ownerLost(current)
        });
        else if (originalOwner(job) && !this.reason) renewLease(cwd, id, foregroundOwner);
      } catch { this.stop("owner_state_unavailable"); }
    };
    this.pollStop = tick;
    tick(); this.timer = setInterval(tick, 250);
  }
  observeClock(now) {
    const gap = now - this.lastTickAt;
    const job = gap > PAUSE_THRESHOLD_MS ? updateJob(this.cwd, this.id, current => {
      const pause = pauseAdjustment(current, gap, now);
      if (pause && budgetEnabled(current.budget)) pause.budget = { ...(pause.budget ?? current.budget), clockOffsetMs: clockOffset(now) };
      return pause;
    }) : readJobFile(resolveJobFile(this.cwd, this.id));
    this.lastTickAt = now;
    return job;
  }
  recordTurnBudgetEnd(threadId, turnId) {
    if (!this.budgetActive || this.turnEndedAt != null || !threadId || !turnId) return;
    const now = Date.now();
    const updated = updateBudgetJob(this.cwd, this.id, job => {
      if (job.threadId !== threadId || job.turnId !== turnId || job.budget?.turnEndedAt != null) return null;
      const budget = advanceBudget(job, now, { running: false, tokens: this.budgetTokens });
      return { budget: { ...budget, turnEndedAt: now } };
    }, {}, now);
    if (updated.budget?.turnEndedAt != null) {
      this.turnEndedAt = updated.budget.turnEndedAt;
      budgetRuntimes.delete(this);
    }
  }
  checkBudget(tokens = undefined, expected = null, current = null, now = Date.now()) {
    if (!this.budgetActive || this.turnEndedAt != null) return false;
    try {
      current ??= this.observeClock(now);
      if (current.budget?.turnEndedAt != null) {
        this.turnEndedAt = current.budget.turnEndedAt;
        budgetRuntimes.delete(this);
        return false;
      }
      const matches = job => !expected || (job.threadId === expected.threadId && job.turnId === expected.turnId);
      if (!matches(current)) return Boolean(this.reason);
      if (!this.budgetCheckedAt) this.budgetCheckedAt = now;
      if (tokens !== undefined) this.budgetTokens = Math.max(this.budgetTokens ?? 0, tokens);
      const budget = advanceBudget(current, now, { tokens: this.budgetTokens });
      const transition = (budget.runningSince == null) !== (current.budget.runningSince == null) || budget.exceeded !== current.budget.exceeded;
      let job = current;
      if (transition || now - this.budgetCheckedAt >= BUDGET_TICK_MS &&
          (budget.consumedMs !== current.budget.consumedMs || budget.consumedTokens !== current.budget.consumedTokens)) {
        job = updateBudgetJob(this.cwd, this.id, (latest, at) => matches(latest) && latest.budget?.turnEndedAt == null
          ? { budget: advanceBudget(latest, at, { tokens: this.budgetTokens }) } : null);
        this.budgetCheckedAt = now;
      }
      if (job.budget?.turnEndedAt != null) {
        this.turnEndedAt = job.budget.turnEndedAt;
        budgetRuntimes.delete(this);
        return false;
      }
      if (job.cancelRequested) this.stop(job.cancelRequested.reason);
      else if (job.budget?.exceeded) this.stop(`budget_exceeded:${job.budget.exceeded}`, {
        expect: current => !current.cancelRequested && current.budget?.turnEndedAt == null && current.budget?.exceeded === job.budget.exceeded
      });
    } catch { this.stop("owner_state_unavailable"); }
    return Boolean(this.reason);
  }
  stop(reason, { expect = null } = {}) {
    if (this.abort.signal.aborted) return;
    if (!this.reason && expect) {
      try {
        const stopped = requestCancel(this.cwd, this.id, reason, { expect });
        if (stopped) reason = stopped.cancelRequested.reason;
        else {
          const competing = readJobFile(resolveJobFile(this.cwd, this.id)).cancelRequested;
          if (!competing) return;
          reason = competing.reason;
        }
      } catch (error) {
        if (!budgetReason(reason)) throw error;
        // Exceedance is already durable. A failed cancellation write must not
        // replace its cause, but an existing cancellation still wins.
        try { reason = readJobFile(resolveJobFile(this.cwd, this.id)).cancelRequested?.reason ?? reason; }
        catch { /* Keep the durable budget cause if the store is unavailable. */ }
      }
    }
    try {
      // A recorded reason can precede abort (including a reentrant stop).
      if (this.reason) return;
      this.reason = reason;
      try { if (!expect) this.reason = requestCancel(this.cwd, this.id, reason)?.cancelRequested?.reason ?? reason; }
      catch { /* Still interrupt if the job store is unavailable. */ }
      this.onProgress?.({ message: `Interrupt requested: ${this.reason}.`, phase: "interrupting" });
    } catch { /* Progress is diagnostic; its failure must not disable cancellation. */ }
    finally { this.abort.abort(this.reason); }
  }
  async question(message) {
    const { text, resolution } = await askParentQuestion(this.cwd, this.id, { ...message.params.arguments, callId: message.params.callId }, { signal: this.abort.signal, onProgress: this.onProgress });
    if (resolution === "interrupted") this.stop(readJobFile(resolveJobFile(this.cwd, this.id)).cancelRequested?.reason ?? this.reason ?? "cancelled_by_user");
    return textReply(text);
  }
  // Only an explicit answer grants anything. Mapped jobs queue every kind;
  // legacy Computer Use requests retain the single-slot fail-closed behavior.
  async approval(request) {
    if (request.kind === "acp-permission") {
      const matches = job => job.request?.backend === "antigravity" && job.threadId === request.binding?.threadId && job.turnId === request.binding?.turnId;
      if (request.signal?.aborted || !matches(readJobFile(resolveJobFile(this.cwd, this.id)))) return { decision: "deny" };
      const options = Array.isArray(request.options) && request.options.length ? request.options : ACTION_APPROVAL_OPTIONS;
      const { text, resolution } = await askParentQuestion(this.cwd, this.id,
        { question: request.question, options, kind: "action-approval", binding: request.binding },
        { signal: this.abort.signal, cancelled: () => request.signal?.aborted, onProgress: this.onProgress, turnId: request.binding.turnId });
      const current = readJobFile(resolveJobFile(this.cwd, this.id));
      const active = resolution === "answered" && !request.signal?.aborted && !this.abort.signal.aborted &&
        !current.cancelRequested && ACTIVE.has(current.status) && matches(current);
      if (!active) return { decision: "deny" };
      const parsed = parseActionApprovalAnswer(text, options);
      if (!parsed.valid) return { decision: "deny" };
      return parsed.guidance ? { decision: parsed.decision, guidance: parsed.guidance } : { decision: parsed.decision };
    }
    if (request.kind === "action-approval") {
      const job = readJobFile(resolveJobFile(this.cwd, this.id));
      if (request.signal?.aborted || job.threadId !== request.binding.threadId || job.turnId !== request.binding.turnId || !job.request?.permissionPolicy?.forwardActions) return "deny";
      const { text, resolution } = await askParentQuestion(this.cwd, this.id,
        { question: request.question, options: ACTION_APPROVAL_OPTIONS, kind: "action-approval", binding: request.binding },
        { signal: this.abort.signal, cancelled: () => request.signal?.aborted, onProgress: this.onProgress, turnId: request.binding.turnId });
      // Fixed labels only: numbers, prose, session grants and ambiguity deny.
      const current = readJobFile(resolveJobFile(this.cwd, this.id));
      return resolution === "answered" && text === "Allow once" && !request.signal?.aborted && !this.abort.signal.aborted && !current.cancelRequested && ACTIVE.has(current.status) &&
        current.threadId === request.binding.threadId && current.turnId === request.binding.turnId ? "once" : "deny";
    }
    const question = `Codex asks to control ${request.app}${request.toolName ? ` (Computer Use tool ${request.toolName})` : " via Computer Use"}. Allow? Nothing outside the isolated Codex home is changed by any choice.`;
    const { text, resolution } = await askParentQuestion(this.cwd, this.id, { question, options: APPROVAL_OPTIONS, kind: "approval" }, { signal: this.abort.signal, onProgress: this.onProgress });
    if (resolution === "interrupted") this.stop(readJobFile(resolveJobFile(this.cwd, this.id)).cancelRequested?.reason ?? this.reason ?? "cancelled_by_user");
    return resolution === "answered" ? parseApprovalAnswer(text) : "deny";
  }
  close() {
    if (this.budgetActive && this.turnEndedAt == null) try {
      updateBudgetJob(this.cwd, this.id, (current, now) => current.budget?.turnEndedAt != null ? null
        : { budget: advanceBudget(current, now, { running: false, tokens: this.budgetTokens }) });
    } catch { /* Preserve the last durable consumption if the store is unavailable. */ }
    budgetRuntimes.delete(this);
    runtimeJobs.delete(this.abort.signal); clearInterval(this.timer); for (const [signal, handler] of this.handlers) process.off(signal, handler);
  }
}

// Deliberately omit shell arguments, tool arguments, model text and outputs.
// Only command family/classification is safe without knowing their contents.
export function safeItem(item, lifecycle) {
  if (!item || !["commandExecution", "fileChange", "mcpToolCall", "dynamicToolCall", "collabAgentToolCall", "webSearch", "plan"].includes(item.type)) return null;
  let summary = item.type;
  if (item.type === "commandExecution") {
    const first = String(item.command ?? "").trim().split(/\s+/)[0].split("/").at(-1);
    summary = ["node", "npm", "pnpm", "yarn", "git", "python", "python3", "pytest", "cargo", "go", "rg", "ls", "cat", "sed", "make", "tsc"].includes(first) ? `${first} command` : "shell command";
    if (/\b(test|pytest|jest|vitest|check|lint|build)\b/.test(item.command ?? "")) summary = "running tests/checks";
  } else if (item.type === "fileChange") {
    summary = "file changes";
  } else if (["mcpToolCall", "dynamicToolCall"].includes(item.type)) {
    const name = item.tool ?? item.name;
    summary = typeof name === "string" && /^[a-zA-Z_][\w./-]{0,80}$/.test(name) ? `tool ${name}` : "tool call";
  } else if (item.type === "plan") summary = "plan updated";
  return { type: item.type, summary: snippet(summary, 96), lifecycle,
    ...(item.type === "fileChange" ? { paths: (item.changes ?? []).map(c => snippet(c.path, 180)).slice(0, 6) } : {}),
    ...(Number.isInteger(item.exitCode) ? { exitCode: item.exitCode } : {}) };
}
export function progressSnapshot(job) {
  // Display the same question that answerQuestion would accept.
  const pending = answerableQuestion(job);
  const elapsedMs = Math.max(0, (job.completedAt ? Date.parse(job.completedAt) : Date.now()) - Date.parse(job.startedAt ?? job.createdAt));
  const seconds = Math.floor(elapsedMs / 1000), elapsed = `${Math.floor(seconds / 60)}m${seconds % 60}s`;
  const phase = pending ? "needs_answer" : job.phase === "needs_answer" ? "running" : job.phase ?? job.status;
  return { status: pending ? "needs_answer" : job.status, jobId: job.id, threadId: job.threadId ?? null, turnId: job.turnId ?? null,
    ...(job.request?.backend === "antigravity" || job.backend === "antigravity" ? { backend: "antigravity", provider: "Google Antigravity" } : {}),
    ...(job.agentName ? { agentName: job.agentName } : {}),
    ownerId: job.ownerId ?? null, sessionId: job.sessionId ?? null, ownerAttached: Boolean(job.ownerAttached), ...leaseSnapshot(job),
    headline: `${pending ? "waiting for parent" : job.currentItem?.summary ?? phase} · ${elapsed}`.slice(0, 60), phase, elapsed, elapsedMs,
    startupTimings: { mcpReady: null, ...job.startupTimings }, startupWarning: job.startupWarning ?? null,
    currentItem: job.currentItem ?? null, completedItems: job.completedItems ?? [],
    ...(pending ? { questionMessage: questionMessage(pending), question: { id: pending.id, kind: pending.kind ?? "question", text: pending.kind === "action-approval" ? pending.text : snippet(pending.text, 1000), options: questionOptions(pending), expiresAt: pending.expiresAt } } : {}) };
}
