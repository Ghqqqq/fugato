import { redactActivity, snippet } from "./activity.mjs";
import fs from "node:fs";
import { budgetReason } from "./job-budget.mjs";
import { resolveJobFile } from "./state.mjs";
import { classifyBrowserBlocker, classifyCodexError, classifyKnownBlockers, dedupeBlockers } from "./blockers.mjs";

export { classifyBrowserBlocker };

const shorten = (text, max = 240) => snippet(text, max);
// Targets are diagnostic excerpts. Strip URL userinfo while keeping scheme and
// host, then keep the prefix up to the first credential and omit its tail,
// including quoted, space-separated or escaped values.
const URL_USERINFO = /(?<![a-z0-9+.-])([a-z][a-z0-9+.-]{0,31}:\/\/)([^\s/?#'"`]+)@([^\s/?#'"`,;<>|&()@]+)/gi;
const AUTH_CREDENTIAL = /\bauthorization["']?\s*[:=]\s*|\b(?:bearer|basic)\s+/i;
const SECRET_ASSIGNMENT = /(?:^|[^a-z0-9])(?:token|(?:api|access)[-_]?key|(?:access|refresh)[-_]?token|password|passwd|(?:client[-_]?)?secret)["']?\s*[:=]\s*|--(?:token|api[-_]?key|password|secret)\s+/i;
export function redactDenialCredentials(text) {
  const withoutUserinfo = text.replace(URL_USERINFO, "$1[REDACTED]@$3");
  const auth = AUTH_CREDENTIAL.exec(withoutUserinfo), assignment = SECRET_ASSIGNMENT.exec(withoutUserinfo);
  const first = assignment && (!auth || assignment.index < auth.index) ? assignment : auth;
  return first ? withoutUserinfo.slice(0, first.index + first[0].length) + "[REDACTED]" : withoutUserinfo;
}

// Runtime evidence comes from the job result. Older stored reports may only
// have its bounded projection, in which case retain any earlier omission count.
export function denialReportFields(source, limit, guidanceLimit) {
  const actions = [];
  let omitted = Number.isSafeInteger(source.deniedActionsOmitted) && source.deniedActionsOmitted > 0 ? source.deniedActionsOmitted : 0;
  for (const entry of Array.isArray(source.deniedActions) ? source.deniedActions : []) {
    if (typeof entry?.guidance !== "string") continue;
    const guidance = shorten(entry.guidance, guidanceLimit);
    if (!guidance) continue;
    if (actions.length >= limit) { omitted++; continue; }
    actions.push({ code: shorten(entry.code ?? "approval_denied", 64) || "approval_denied", guidance,
      ...(typeof entry.tool === "string" ? { tool: shorten(entry.tool, 64) } : {}),
      ...(typeof entry.target === "string" ? { target: shorten(redactDenialCredentials(entry.target), 200) } : {}) });
  }
  return {
    ...(actions.length ? { deniedActions: actions } : {}),
    ...(omitted ? { deniedActionsOmitted: omitted } : {}),
    ...(Number.isSafeInteger(source.denialResumes) && source.denialResumes > 0 ? { denialResumes: source.denialResumes } : {})
  };
}
const MAX_UNCONSUMED_STEERS = 3;
const GEMINI_STEER_ID = /^[A-Za-z0-9._:-]{1,64}$/;
const unconsumedSteersNotice = count => `${count} mid-turn steering ${count === 1 ? "message was" : "messages were"} not delivered before the Gemini turn ended; resend with SendMessage if still needed.`;
function storedJobSteeringFallback(meta) {
  if (typeof meta?.resultFile !== "string" || !meta.resultFile.endsWith(".result.json")) return null;
  try {
    const job = JSON.parse(fs.readFileSync(meta.resultFile.replace(/\.result\.json$/, ".json"), "utf8"));
    return job && typeof job === "object" && (!meta.jobId || job.id === meta.jobId) ? job : null;
  } catch { return null; }
}
const lines = text => String(text ?? "").split(/\r?\n/).map(s => s.trim()).filter(Boolean);
const unfinishedOpening = /^(?:I(?:'ll| will|’ll)|I(?: am|'m|’m) (?:working|starting|going|waiting)|Let me|Next I|Working on|Still (?:working|running)|Starting|In progress|我将|我会|正在)/i;
const reportFence = /^[ \t]*```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*```[ \t]*\r?$/gm;

function reportProse(value) {
  const raw = String(value ?? "").trim();
  return raw.replace(reportFence, (fence, json, offset) => {
    if (offset + fence.length === raw.length) return fence;
    try { return isReportObject(JSON.parse(json)) ? "" : fence; }
    catch { return fence; }
  }).trim() || raw;
}

// Outcome statuses: completed; blocked (a known runtime refusal or a final
// answer that declares itself blocked); needs_input (a question or unfinished
// work); failed (non-zero exit).
export function classifyWorkerOutcome(text, exitCode = 0) {
  if (exitCode !== 0) return "failed";
  const body = reportProse(text);
  if (classifyKnownBlockers(body).length) return "blocked";
  if (!body) return "needs_input";
  if (/\b(?:status\s*[:=]\s*["']?|"status"\s*:\s*")(?:needs_input|incomplete|in_progress|running|pending)\b/i.test(body)) return "needs_input";
  if (/^(?:needs_input|incomplete)\b/i.test(body)) return "needs_input";
  const delivered = /\b(?:implemented|fixed|changed|verified|passed|completed|found|tested|results?)\b|已(?:完成|修复|实现|验证)/i.test(body);
  const asks = /[?？]\s*$/.test(body) || /\b(?:please (?:provide|confirm|choose|specify)|need (?:your|more) (?:input|confirmation|information)|awaiting (?:input|approval))\b|请(?:提供|确认|选择)/i.test(body);
  const startsRequest = /^(?:which|what|where|when|why|how|who|can you|could you|would you|should I|please (?:provide|confirm|choose|specify)|I need (?:your|more)|请(?:提供|确认|选择))\b/i.test(body);
  const unfinished = unfinishedOpening.test(body) || /\b(?:not yet (?:finished|complete|implemented)|work remains|awaiting input)\b/i.test(body);
  return unfinished || (asks && (startsRequest || !delivered)) ? "needs_input" : "completed";
}

export const WORKER_REPORT_STATUSES = ["completed", "needs_input", "blocked"];
const isReportObject = value => value && typeof value === "object" && !Array.isArray(value)
  && WORKER_REPORT_STATUSES.includes(value.status) && typeof value.summary === "string";
const stringList = (value, max) => Array.isArray(value) ? value.filter(v => typeof v === "string" && v.trim()).map(v => v.trim()).slice(0, max) : [];
const stringOrNull = value => typeof value === "string" && value.trim() ? value.trim() : null;
// The worker-report schema (schemas/worker-report.schema.json) makes the final
// message a JSON object. A trailing ```json block is accepted too, so a turn
// that ran without the schema (interrupted, resumed elsewhere) still parses.
// Returns null when the text is not a report; callers then fall back to the
// heuristics above.
export function parseStructuredReport(rawOutput) {
  const text = String(rawOutput ?? "").trim();
  if (!text) return null;
  let value;
  try { value = JSON.parse(text); }
  catch {
    const last = [...text.matchAll(reportFence)].at(-1);
    if (!last || last.index + last[0].length !== text.length) return null;
    try { value = JSON.parse(last[1]); } catch { return null; }
  }
  if (!isReportObject(value)) return null;
  const verification = stringList(value.verification, Infinity);
  const keyFindings = stringList(value.key_findings, Infinity);
  const assumptions = stringList(value.assumptions, Infinity);
  return {
    status: value.status,
    summary: value.summary.trim(),
    keyFindings: keyFindings.slice(0, 500),
    ...(keyFindings.length > 500 ? { keyFindingsOmitted: keyFindings.length - 500 } : {}),
    assumptions: assumptions.slice(0, 500),
    ...(assumptions.length > 500 ? { assumptionsOmitted: assumptions.length - 500 } : {}),
    verification: verification.slice(0, 500),
    ...(verification.length > 500 ? { verificationOmitted: verification.length - 500 } : {}),
    // Persist every declared blocker; only display projections are budgeted.
    blockers: (Array.isArray(value.blockers) ? value.blockers : []).filter(b => b && typeof b === "object" && typeof b.code === "string" && b.code.trim())
      .map(b => ({ code: b.code.trim().slice(0, 64), message: stringOrNull(b.message), app: stringOrNull(b.app), tabId: stringOrNull(b.tab_id ?? b.tabId), sessionId: stringOrNull(b.session_id ?? b.sessionId) })),
    question: stringOrNull(value.question)
  };
}

export function taskArtifactPaths(workspaceRoot, jobId) {
  const base = resolveJobFile(workspaceRoot, jobId).replace(/\.json$/, "");
  return { rawOutputFile: `${base}.output.txt`, resultFile: `${base}.result.json` };
}

// Structured blocker: { code, app? | tabId?, sessionId?, closed?, message? }; null fields are dropped.
const blockerEntry = blocker => Object.fromEntries(Object.entries({ ...blocker, ...(typeof blocker.message === "string" ? { message: shorten(blocker.message) } : {}) }).filter(([, v]) => v !== null && v !== undefined));
export const REPORT_LINE_BUDGET = 60;
/** @type {[string, string | null, number][]} */
const BUDGET_LISTS = [["touchedFiles", "touchedFilesOmitted", 1], ["keyFindings", null, 1], ["verification", null, 1], ["claimedVerification", null, 1], ["preExistingChanges", "preExistingChangesOmitted", 1], ["assumptions", null, 0], ["unconsumedSteers", "unconsumedSteersOmitted", 0], ["deniedActions", "deniedActionsOmitted", 1], ["blockers", "blockersOmitted", 1]];
const reportLines = report => `${JSON.stringify(report, null, 2)}\n`.split("\n").length;
// Trim lists (longest first, blockers last) until the pretty-printed report
// fits the budget; omitted counters account for every dropped entry.
function fitBudget(report) {
  for (let guard = 0; reportLines(report) > REPORT_LINE_BUDGET && guard < 200; guard += 1) {
    const candidates = BUDGET_LISTS.filter(([key, , min]) => Array.isArray(report[key]) && report[key].length > min);
    if (!candidates.length) break;
    const [key, omitted] = candidates.reduce((best, entry) => report[entry[0]].length > report[best[0]].length ? entry : best, candidates[0]);
    report[key] = report[key].slice(0, -1);
    if (omitted) report[omitted] = (report[omitted] ?? 0) + 1;
    if (key === "unconsumedSteers" && !report[key].length) delete report[key];
  }
  return report;
}

// Declared blockers and essential questions outrank a successful declaration.
// Only an unfinished-work opening contradicts a structured "completed";
// other summary content does not override the declared fields.
function declaredStatus(structured) {
  if (structured.blockers.length) return "blocked";
  if (structured.question) return "needs_input";
  if (structured.status !== "completed") return structured.status;
  return unfinishedOpening.test(structured.summary.trim()) ? "needs_input" : "completed";
}

export function buildWorkerReport(payload, meta = {}) {
  const structured = payload.structured && WORKER_REPORT_STATUSES.includes(payload.structured.status) ? payload.structured : null;
  // Structured summaries describe the work; captured errors and blockers supply
  // runtime evidence. Schema-less final answers retain prose classification.
  const prose = structured ? "" : reportProse(payload.rawOutput);
  const text = `${prose}\n${payload.error ?? ""}`;
  const browserBlocker = classifyBrowserBlocker(text);
  const runtimeBlocker = payload.interruptionReason === "codex_runtime_restarted"
    ? { code: "codex_runtime_restarted", message: "The Codex runtime exited mid-turn (for example, during an app update). The thread and saved work persist; only the running turn was interrupted. Continue this worker when the runtime is available." }
    : payload.status !== 0 ? classifyCodexError(payload.codexErrorInfo, payload.error) : null;
  const storedSteering = !Array.isArray(payload.unconsumedSteers) && !payload.notice ? storedJobSteeringFallback(meta) : null;
  const finalizeBlocker = storedSteering?.steeringFinalizeError
    ? { code: "steering_finalize_failed", message: `Could not finalize Gemini steering inbox at turn end (${storedSteering.steeringFinalizeError}); inspect steering state before resending.` }
    : null;
  // Classified turn failures also block a non-zero turn. Other captured refusals
  // and final-answer signatures retain their existing zero-exit precedence.
  const known = dedupeBlockers([...(runtimeBlocker ? [runtimeBlocker] : []), ...(finalizeBlocker ? [finalizeBlocker] : []), ...(payload.blockers ?? []), ...classifyKnownBlockers(text)]);
  const status = runtimeBlocker ? "blocked" : payload.status !== 0 ? "failed" : known.length ? "blocked" : structured ? declaredStatus(structured) : classifyWorkerOutcome(prose, payload.status);
  // Blockers Codex declared itself; a declared "blocked" without any entry still
  // names the summary so the parent sees why.
  const declared = structured?.status === "blocked" && !structured.blockers.length && !known.length
    ? [{ code: "reported_blocked", message: structured.summary || "Codex reported blocked without details." }] : structured?.blockers ?? [];
  const findings = structured ? structured.keyFindings : lines(prose);
  const touched = payload.touchedFiles ?? [];
  const commands = payload.commandExecutions ?? [];
  const preExisting = payload.preExistingChanges ?? [];
  const origins = payload.approvedBrowserOrigins ?? [];
  // Budgets keep a fully populated report within about 60 lines, including the
  // run settings (model/effort/serviceTier) below.
  const apps = payload.approvedComputerApps ?? [];
  const touchedLimit = known.length ? 4 : 9;
  const findingsLimit = payload.startupTimings || known.length ? 1 : origins.length > 3 ? 1 : origins.length ? 2 : 5;
  const questionLine = structured?.question ?? findings.find(line => /[?？]\s*$/.test(line)) ?? (structured ? structured.summary : findings[0]) ?? "No final answer was captured.";
  const allBlockers = dedupeBlockers([...known, ...declared]);
  const blockers = allBlockers.length ? allBlockers.slice(0, 3).map(blockerEntry)
    : status === "needs_input" ? [{ code: "needs_input", message: shorten(questionLine) }]
    : payload.error ? [{ code: "error", message: shorten(payload.error) }] : [];
  const assumptionIndex = structured ? -1 : findings.findIndex(line => /^(?:#+\s*)?(?:\*\*)?assumptions?\b/i.test(line));
  const assumptions = structured ? structured.assumptions.slice(0, 3).map(s => shorten(s)) : assumptionIndex < 0 ? [] : findings.slice(assumptionIndex, assumptionIndex + 2).map(s => shorten(s));
  const omittedBlockers = Math.max(0, allBlockers.length - blockers.length);
  const unconsumedSource = Array.isArray(payload.unconsumedSteers) ? payload.unconsumedSteers
    : Array.isArray(storedSteering?.unconsumedSteers) ? storedSteering.unconsumedSteers : [];
  const rawUnconsumedSteers = unconsumedSource
    .filter(entry => entry && typeof entry === "object" && typeof entry.id === "string" && typeof entry.text === "string")
    .map(entry => ({ id: shorten(entry.id, 64), text: shorten(entry.text), ...(entry.status === "unknown" ? { status: "unknown" } : {}) }))
    .filter(entry => GEMINI_STEER_ID.test(entry.id) && entry.text.length > 0);
  const unconsumedSteers = rawUnconsumedSteers.slice(0, MAX_UNCONSUMED_STEERS);
  const unconsumedSteersOmitted = Math.max(0, rawUnconsumedSteers.length - unconsumedSteers.length);
  const uncertainCount = rawUnconsumedSteers.filter(entry => entry.status === "unknown").length;
  const steerNotice = uncertainCount ? `${uncertainCount} Gemini steering deliveries have unknown outcomes. Check the worker's result before resending. ${rawUnconsumedSteers.length - uncertainCount} other messages were undelivered.`
    : rawUnconsumedSteers.length ? unconsumedSteersNotice(rawUnconsumedSteers.length) : null;
  const baseNotice = typeof payload.notice === "string" && payload.notice.trim() ? payload.notice
    : typeof storedSteering?.notice === "string" && storedSteering.notice.trim() ? storedSteering.notice : null;
  const notice = [baseNotice ? shorten(baseNotice, 600) : null, steerNotice]
    .filter(Boolean).join(" ") || null;
  return fitBudget({
    ...(budgetReason(payload.interruptionReason) ? { reason: budgetReason(payload.interruptionReason) } : {}),
    status: status === "completed" && blockers.length ? "blocked" : status,
    // Present when Codex filled the worker-report schema; absent when the final
    // message was prose and status/findings were inferred from it.
    ...(structured ? { reportFormat: "structured", declaredStatus: structured.status } : {}),
    jobId: meta.jobId ?? null,
    ...(payload.backend === "antigravity" ? { backend: "antigravity", provider: "Google Antigravity" } : {}),
    threadId: payload.threadId ?? null,
    turnId: payload.turnId ?? null,
    exitCode: runtimeBlocker ? 2 : payload.status,
    ...(runtimeBlocker && payload.error ? { error: redactActivity(payload.error) } : {}),
    sandbox: payload.sandbox ?? "unknown",
    approvalPolicy: payload.approvalPolicy ?? "unknown",
    // Run settings, so the parent can confirm e.g. that --fast took effect.
    model: payload.model ?? meta.request?.model ?? null,
    effort: payload.effort ?? meta.request?.effort ?? null,
    serviceTier: payload.serviceTier ?? meta.request?.serviceTier ?? null,
    ...(payload.startupTimings ? { startupTimings: Object.entries(payload.startupTimings).map(([phase, value]) => `${phase}: ${value == null ? "unobserved" : typeof value === "number" ? `${value}ms` : `elapsed=${value.elapsedMs ?? "unknown"}ms${value.durationMs !== undefined ? ` duration=${value.durationMs}ms` : ""}`}`).join("; ") } : {}),
    ...(payload.startupWarning ? { startupWarning: payload.startupWarning } : {}),
    ...(payload.interruptionReason ? { interruptionReason: payload.interruptionReason, interruptionConfirmed: payload.interruptionConfirmed } : {}),
    approvedBrowserOrigins: origins.slice(0, 3),
    ...(origins.length > 3 ? { approvedBrowserOriginsOmitted: origins.length - 3 } : {}),
    ...(apps.length ? { approvedComputerApps: apps.slice(0, 3), ...(apps.length > 3 ? { approvedComputerAppsOmitted: apps.length - 3 } : {}) } : {}),
    rawOutputFile: meta.rawOutputFile ?? null,
    resultFile: meta.resultFile ?? null,
    touchedFiles: touched.slice(0, touchedLimit).map(s => shorten(s)),
    touchedFilesOmitted: Math.max(0, touched.length - touchedLimit),
    preExistingChanges: preExisting.slice(0, 3).map(s => shorten(s)),
    preExistingChangesOmitted: Math.max(0, preExisting.length - 3),
    fileTrackingStatus: payload.fileTracking?.status ?? "partial",
    fileTrackingBasis: payload.fileTracking?.basis ?? "Reported file-change events only; no workspace snapshot.",
    verification: commands.slice(origins.length ? -2 : -3).map(c => shorten(`${c.command ?? "command"}: exit ${c.exitCode ?? "unknown"}, ${c.status ?? "unknown"}`)),
    verificationBasis: "Captured command events; parent has not independently verified.",
    ...(structured?.verification.length ? { claimedVerification: structured.verification.slice(0, 3).map(s => shorten(s)) } : {}),
    keyFindings: findings.slice(0, structured ? 5 : findingsLimit).map(s => shorten(s)),
    findingsBasis: payload.backend === "antigravity" ? "Reported by the Antigravity worker; parent has not independently verified."
      : structured ? "Declared by Codex in its structured report, not independently verified; the summary is in the raw output file." : "Codex-reported, not independently verified; full output includes any omitted assumptions and details.",
    assumptions,
    ...(unconsumedSteers.length ? { unconsumedSteers } : {}),
    ...(unconsumedSteersOmitted ? { unconsumedSteersOmitted } : {}),
    ...denialReportFields(payload, 3, 240),
    ...(notice ? { notice } : {}),
    ...(browserBlocker ? { browserBlocker } : {}),
    blockers,
    ...(omittedBlockers > 0 ? { blockersOmitted: omittedBlockers } : {}),
    ...(status === "needs_input" ? { question: shorten(structured?.question ?? (structured ? payload.rawOutput : prose), 600) || "No final answer was captured; inspect the stored turn." } : {})
  });
}

export function persistTaskArtifacts(workspaceRoot, jobId, payload) {
  const paths = taskArtifactPaths(workspaceRoot, jobId);
  fs.writeFileSync(paths.rawOutputFile, payload.rawOutput ?? "", { mode: 0o600 });
  fs.writeFileSync(paths.resultFile, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  return paths;
}
