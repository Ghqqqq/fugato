import { redactActivity, snippet } from "./activity.mjs";
import fs from "node:fs";
import { budgetReason } from "./job-budget.mjs";
import { resolveJobFile } from "./state.mjs";
import { classifyBrowserBlocker, classifyCodexError, classifyKnownBlockers, dedupeBlockers } from "./blockers.mjs";

export { classifyBrowserBlocker };

const shorten = (text, max = 240) => snippet(redactReportText(text), max);
const URL_USERINFO = /(?<![a-z0-9+.-])([a-z][a-z0-9+.-]{0,31}:\/\/)([^\s/?#'"`]+)@([^\s/?#'"`,;<>|&()@]+)/gi;
const PREFIXED_VALUE = /(?<![\w$<]|\$\{|process\.env\.)(?:npm_(?!config_|package_|lifecycle_|execpath\b|node_execpath\b)|gh[pousr]_|github_pat_|sk-|xox(?=[\w-]{2})|AKIA|eyJ)[\w+/=-]+(?:\.[\w+/=-]+)*/g;
const AUTH_CREDENTIAL = /\bauthorization(?:\\?["'])?\s*[:=]\s*|\b(?:bearer|basic)\s+/;
const SECRET_ASSIGNMENT = /(?<![a-z0-9])(?:token|(?:api|access)[-_]?key|(?:access|refresh)[-_]?token|password|passwd|(?:client[-_]?)?secret)(?:\\?["'])?\s*[:=]\s*/;
const NPM_CREDENTIAL = /(?<![a-z0-9])_(?:auth(?:token)?|password)(?:\\?["'])?(?:\s*[:=]\s*|\s+)/;
const SECRET_FLAG = /--(?:token|(?:access|refresh)[-_]?token|(?:api|access)[-_]?key|password|secret)(?:=|\s+)/;
const CREDENTIALS = new RegExp([AUTH_CREDENTIAL, SECRET_ASSIGNMENT, NPM_CREDENTIAL, SECRET_FLAG].map(re => re.source).join("|"), "gi");
const AUTH_SCHEME = /([a-z][a-z-]{1,31})[ \t]+/iy;
const PLACEHOLDER = /^(?:\[REDACTED\]|\$\w+|\$\{\w+\}|<[\w.-]+>|process\.env\.\w+)$/;
const BARE_VALUE = /(?:[^\s'"`\\,;|&()]|\\[^\r\n"'])+/y;

// Read once from the end of a matched key. Preserve both JSON delimiters
// and shell quotes, including JSON embedded in another string (\"...\").
function credentialValue(text, index, command) {
  const escaped = text[index] === "\\";
  const quote = text[index + Number(escaped)];
  if (quote === '"' || quote === "'") {
    const start = index + (escaped ? 2 : 1);
    let end = start;
    while (end < text.length && text[end] !== "\n") {
      if (escaped ? text[end] === "\\" && text[end + 1] === quote : text[end] === quote) {
        return { start, end, next: end + (escaped ? 2 : 1), quoted: true };
      }
      if (escaped && text.startsWith("\\\\\\", end)) end += 4; // Embedded escaped quote or backslash
      else end += text[end] === "\\" && end + 1 < text.length ? 2 : 1;
    }
    return { start, end, next: end, quoted: true };
  }
  BARE_VALUE.lastIndex = index;
  const next = BARE_VALUE.exec(text) ? BARE_VALUE.lastIndex : index;
  let end = next;
  if (!command) {
    const variable = text.slice(index, end).includes("${");
    while (end > index && /[.!?:}\]]/.test(text[end - 1])) {
      if (text.endsWith("[REDACTED]", end) || (variable && text[end - 1] === "}")) break;
      end--;
    }
  }
  return { start: index, end, next, quoted: false };
}

// -u belongs to curl only until the next unquoted shell separator. Scan
// forwards even when thousands of curl mentions have no user argument.
const CURL_TOKEN = /(?<![^\s/\\('"|;&`])curl(?:\.exe)?(?=\s)|(?<=\s)(?:-u[ \t]*|--user(?:=|[ \t]+))|\\.|["';|&\n]/g;
function redactCurlUsers(text, mode) {
  if (!text.includes("curl")) return text;
  let active = false, quote = "", from = 0, result = "";
  CURL_TOKEN.lastIndex = 0;
  for (let match; (match = CURL_TOKEN.exec(text));) {
    const token = match[0];
    if (token.startsWith("curl")) { active = true; quote = ""; continue; }
    if (!active) continue;
    if (token === '"' || token === "'") {
      if (!quote || quote === token) quote = quote ? "" : token;
    } else if (!quote && /[;|&\n]/.test(token)) active = false;
    else if (!quote && token.startsWith("-")) {
      if (mode === "target") return text.slice(0, CURL_TOKEN.lastIndex) + "[REDACTED]";
      let { start, end, next, quoted } = credentialValue(text, CURL_TOKEN.lastIndex, mode === "command");
      CURL_TOKEN.lastIndex = next;
      const colon = text.slice(start, next).indexOf(":");
      if (colon < 0) continue;
      start += colon + 1;
      // Both -u "user:pass word" and -u user:"pass word" are valid.
      if (!quoted && start === next) {
        ({ start, end, next } = credentialValue(text, next, mode === "command"));
        CURL_TOKEN.lastIndex = next;
      }
      if (start >= end || PLACEHOLDER.test(text.slice(start, end))) continue;
      result += text.slice(from, start) + "[REDACTED]";
      from = end;
    }
  }
  return result + text.slice(from);
}

function looksLikeCredential(value) {
  return value.length >= 12 && /[a-z]/i.test(value) && (/[0-9+/=]/.test(value)
    || (/^[a-z]+$/i.test(value) && /[a-z]/.test(value) && /[A-Z]/.test(value) && value.length % 4 === 0));
}

// Denial targets are short diagnostic excerpts. Elsewhere preserve the
// surrounding text. Explicit command arguments may contain short secrets,
// while prose frequently describes a flag or type without supplying a value.
function redactCredentials(value, mode) {
  const target = mode === "target";
  const text = redactCurlUsers(redactActivity(value).replace(URL_USERINFO, "$1[REDACTED]@$3"), mode);
  let result = "", from = 0;
  CREDENTIALS.lastIndex = 0;
  for (let match; (match = CREDENTIALS.exec(text));) {
    const header = /^authorization/i.test(match[0]);
    AUTH_SCHEME.lastIndex = CREDENTIALS.lastIndex;
    const scheme = header && !target && AUTH_SCHEME.exec(text);
    if (scheme && !looksLikeCredential(scheme[1])) CREDENTIALS.lastIndex = AUTH_SCHEME.lastIndex;
    if (!target && /\s$/.test(match[0]) && text.startsWith("--", CREDENTIALS.lastIndex)) continue;
    const { start, end, next, quoted } = credentialValue(text, CREDENTIALS.lastIndex, mode === "command");
    let first = start;
    AUTH_SCHEME.lastIndex = start;
    if (header && quoted && AUTH_SCHEME.exec(text)) first = AUTH_SCHEME.lastIndex;
    const token = text.slice(first, end);
    // A bare Basic scheme needs a token-like value to distinguish "basic checks".
    if (/^basic/i.test(match[0]) && !quoted && !/[0-9_+/=-]|[a-z][A-Z]|[A-Z][a-z]/.test(token)) continue;
    if (target) {
      result = text.slice(0, CREDENTIALS.lastIndex) + "[REDACTED]";
      from = text.length;
      break;
    }
    CREDENTIALS.lastIndex = next;
    if (!token || PLACEHOLDER.test(token) || (mode === "prose" && !quoted && !looksLikeCredential(token))) continue;
    result += text.slice(from, first) + "[REDACTED]";
    from = end;
  }
  return (result + text.slice(from)).replace(PREFIXED_VALUE, "[REDACTED]");
}

export const redactDenialCredentials = text => redactCredentials(text, "target");
export const redactReportText = text => redactCredentials(text, "prose");
export const redactCommandCredentials = text => redactCredentials(text, "command");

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
      ...(typeof entry.target === "string" ? { target: snippet(redactDenialCredentials(entry.target), 200) } : {}) });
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

export function redactQuestion(question) {
  if (typeof question === "string") return redactReportText(question);
  const safe = { ...question };
  for (const key of ["text", "answer", "guidance"]) {
    if (typeof safe[key] === "string") safe[key] = redactReportText(safe[key]);
  }
  if (Array.isArray(safe.options)) safe.options = safe.options.map(redactReportText);
  return safe;
}

export function redactBlocker(blocker) {
  if (typeof blocker === "string") return redactReportText(blocker);
  const safe = { ...blocker };
  for (const key of ["message", "tool", "guidance", "app", "server", "origin"]) {
    if (typeof safe[key] === "string") safe[key] = redactReportText(safe[key]);
  }
  if (typeof safe.target === "string") safe.target = redactDenialCredentials(safe.target);
  const pending = safe.code === "thread_busy" && safe.answerCommand && safe.question?.kind === "action-approval";
  if (safe.question && !pending) safe.question = redactQuestion(safe.question);
  return safe;
}
// Structured blocker: { code, app? | tabId?, sessionId?, closed?, message? }; null fields are dropped.
function blockerEntry(blocker) {
  const safe = redactBlocker(blocker);
  if (typeof safe.message === "string") safe.message = snippet(safe.message, 240);
  return Object.fromEntries(Object.entries(safe).filter(([, v]) => v !== null && v !== undefined));
}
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
// A structured summary can describe starting a service or working on Linux.
// Reserve the override for a plan, an explicit non-start or a wait for input.
const planOnly = /^(?:(?:I(?:['’]ll| will| (?:am going|plan) to)|Let me)\s+(?:first\s+)?(?:start|begin|inspect|check|review|investigate|implement|fix|run|look|read|analy[sz]e|update|make|test|verify|work)\b|我(?:将|会)(?:先|开始))/i;
const notStarted = /^(?:I (?:have not|haven['’]t)|Work has not) (?:yet )?(?:started|begun)\b/i;
const waitingForInput = /^(?:(?:I(?: am|['’]m) )?(?:waiting for|awaiting) (?:your |user |the user['’]s )?(?:answer|reply|response|input|approval|confirmation|decision|instructions?)\b|(?:我)?正在等待(?:你|您|用户))/i;
function declaredStatus(structured) {
  if (structured.blockers.length) return "blocked";
  if (structured.question) return "needs_input";
  if (structured.status !== "completed") return structured.status;
  const summary = structured.summary.trim();
  return planOnly.test(summary) || notStarted.test(summary) || waitingForInput.test(summary) ? "needs_input" : "completed";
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
  const findings = structured ? structured.keyFindings : lines(redactReportText(prose));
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
    ...(runtimeBlocker && payload.error ? { error: redactReportText(payload.error) } : {}),
    sandbox: payload.sandbox ?? "unknown",
    approvalPolicy: payload.approvalPolicy ?? "unknown",
    // Run settings, so the parent can confirm e.g. that --fast took effect.
    model: payload.model ?? meta.request?.model ?? null,
    effort: payload.effort ?? meta.request?.effort ?? null,
    serviceTier: payload.serviceTier ?? meta.request?.serviceTier ?? null,
    ...(payload.startupTimings ? { startupTimings: Object.entries(payload.startupTimings).map(([phase, value]) => `${phase}: ${value == null ? "unobserved" : typeof value === "number" ? `${value}ms` : `elapsed=${value.elapsedMs ?? "unknown"}ms${value.durationMs !== undefined ? ` duration=${value.durationMs}ms` : ""}`}`).join("; ") } : {}),
    ...(payload.startupWarning ? { startupWarning: redactReportText(payload.startupWarning) } : {}),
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
    verification: commands.slice(origins.length ? -2 : -3).map(c => snippet(`${redactCommandCredentials(c.command ?? "command")}: exit ${c.exitCode ?? "unknown"}, ${c.status ?? "unknown"}`, 240)),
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
