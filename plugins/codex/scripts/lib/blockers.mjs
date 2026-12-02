// Known blockers: fixed signatures from the Codex runtime (browser service,
// Computer Use policy) and from Codex's own final answer. Only the matched
// identifiers are retained (bundle id, app display name, tab id, session name);
// surrounding tool output is never copied into a record.

const text = value => String(value ?? "");
const compact = value => text(value).replace(/\s+/g, " ").trim();

export function normalizeCodexErrorInfo(value) {
  if (typeof value === "string") return value;
  return value && typeof value === "object" && !Array.isArray(value) ? Object.keys(value)[0] ?? null : null;
}

// Runtime classifications take precedence over the one legacy text fallback.
export function classifyCodexError(info, message) {
  const kind = normalizeCodexErrorInfo(info);
  switch (kind ?? (/flagged for possible cybersecurity risk/i.test(text(message)) ? "cyberPolicy" : null)) {
    case "cyberPolicy":
      return { code: "provider_refused", message: "The model provider declined this request under its cyber-safety policy. Reword the brief in neutral, defensive terms (describe checks; avoid exploit-style payload text), then dispatch a fresh worker." };
    case "usageLimitExceeded":
    case "sessionBudgetExceeded":
      return { code: "usage_limit", message: "The Codex usage limit or session budget was reached. Wait for it to reset, or change model/plan, then continue." };
    case "contextWindowExceeded":
      return { code: "context_window_exceeded", message: "The thread's context window is full. Start a fresh worker with a shorter brief." };
    case "unauthorized":
      return { code: "auth_required", message: "The Codex runtime is not authorized. Run `fugato setup` and log in to the isolated home." };
    default:
      return null;
  }
}

export function classifyBrowserBlocker(value) {
  const match = /\bTab (\d+) is already part of browser session ([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})(?![0-9a-z-])/i.exec(text(value));
  return match ? { kind: "stale_browser_tab_claim", tabId: match[1], sessionId: match[2] } : null;
}

// Signatures emitted by node_repl's computer-use-policy.js.
const COMPUTER_USE = [
  { code: "computer_use_app_not_approved", message: "Computer Use was not approved to use", pattern: /Computer Use was not approved to use (?:the app )?['"“]?([^'"”\n]{1,120}?)['"”]?(?=[.,;:!\n]|\s*$|\s*(?:\*\*|\)|\]))/g },
  { code: "computer_use_app_blocked_by_policy", message: "Computer Use is blocked from using the app", pattern: /Computer Use is blocked from using the app ['"“]([^'"”\n]{1,120})['"”]/g },
  { code: "computer_use_app_forbidden", message: "Computer Use is not allowed to use the app", pattern: /Computer Use is not allowed to use the app ['"“]([^'"”\n]{1,120})['"”]/g }
];

const namedTab = /\btab(?:\s*id)?\s*[:#]?\s*`?(\d+)\b/i;
function cleanupState(line, tabId) {
  let failed = false, succeeded = false;
  for (const clause of line.split(/[.!?;,|]|\b(?:and|but)\b/i)) {
    const target = namedTab.exec(clause)?.[1];
    if (target && target !== tabId) continue;
    const affirmative = clause.replace(/\b(?:could not (?:be )?closed?|cannot (?:be )?closed?|failed to close|not (?:successfully )?closed|unable to close|closed? failed)\b/gi, "");
    if (affirmative !== clause) failed = true;
    if (/\b(?:tab(?:\s+`?\d+`?)?\s+(?:(?:was|is)\s+)?closed|closed (?:the tab|successfully))\b|^\s*closed\s*$/i.test(affirmative)) succeeded = true;
  }
  return failed === succeeded ? null : succeeded;
}

function debuggerBlockers(value) {
  const body = text(value);
  if (!/Debugger (?:unattached|is not attached)/i.test(body)) return [];
  const blockers = [];
  // Table or sentence forms: "| `128187414` | `codex-readme-shots` | Could not close: `Debugger unattached` |",
  // "tab 128187414 (session codex-shots) ... Debugger unattached".
  for (const line of body.split(/\r?\n/)) {
    if (!/Debugger (?:unattached|is not attached)/i.test(line)) continue;
    const tabId = namedTab.exec(line)?.[1]
      ?? /^\s*\|\s*`?(\d+)`?\s*\|/.exec(line)?.[1] ?? null;
    const sessionId = /\bsession(?:\s*name)?\s*[:=]?\s*`?([A-Za-z0-9][A-Za-z0-9_.-]{0,80})`?/i.exec(line)?.[1]
      ?? (tabId ? /`\d{3,}`\s*\|\s*`?([A-Za-z0-9][A-Za-z0-9_.-]{0,80})`?\s*\|/.exec(line)?.[1] ?? null : null);
    const closed = cleanupState(line, tabId);
    blockers.push({ code: "browser_tab_debugger_unattached", tabId, sessionId, closed, message: "Debugger unattached" });
  }
  if (!blockers.length) blockers.push({ code: "browser_tab_debugger_unattached", tabId: null, sessionId: null, closed: null, message: "Debugger unattached" });
  // A line naming the tab supersedes prose that only mentions the error.
  return blockers.some(b => b.tabId) ? blockers.filter(b => b.tabId) : blockers.slice(0, 1);
}

// A final answer that declares itself blocked is a blocker even when no
// runtime signature was captured: "Blocked before native capture.", "**Blocked**",
// "status: blocked", "被阻塞".
export function reportedBlocked(value) {
  const body = text(value).trim();
  if (!body) return null;
  const first = body.split(/\r?\n/).find(line => line.trim()) ?? "";
  if (/^(?:[#>*_\s-]*)(?:blocked|阻塞|被阻塞|已阻塞)\b/i.test(first) || /^(?:[#>*_\s-]*)(?:阻塞|被阻塞|已阻塞)/.test(first) ||
      /\b(?:status\s*[:=]\s*["']?|"status"\s*:\s*")blocked\b/i.test(body)) {
    return { code: "reported_blocked", message: compact(first).replace(/\*\*|__/g, "").replace(/^[#>\s-]+/, "").slice(0, 240) };
  }
  return null;
}

export function classifyKnownBlockers(value) {
  const body = text(value), found = [];
  const browser = classifyBrowserBlocker(body);
  if (browser) found.push({ code: browser.kind, tabId: browser.tabId, sessionId: browser.sessionId, message: `tab ${browser.tabId}; session ${browser.sessionId}` });
  for (const { code, pattern, message } of COMPUTER_USE) {
    for (const match of body.matchAll(pattern)) {
      const app = compact(match[1]).replace(/^`|`$/g, "");
      found.push({ code, app, message: `${message} ${app}` });
    }
  }
  found.push(...debuggerBlockers(body));
  const declared = reportedBlocked(body);
  if (declared) found.push(declared);
  return dedupeBlockers(found);
}

export function dedupeBlockers(blockers) {
  const seen = new Set(), out = [];
  for (const blocker of blockers) {
    if (!blocker || typeof blocker.code !== "string") continue;
    const key = JSON.stringify([blocker.code, blocker.app ?? null, blocker.tabId ?? null, blocker.sessionId ?? null,
      blocker.method ?? null, blocker.kind ?? null, blocker.server ?? null, blocker.origin ?? null, blocker.requestId ?? null]);
    if (seen.has(key)) continue;
    seen.add(key); out.push(blocker);
  }
  return out;
}

// Scan one MCP tool call for the fixed signatures above. Returns
// structured blockers only; arguments and payloads are not retained.
export function toolCallBlockers(item) {
  if (!item || item.type !== "mcpToolCall") return [];
  const explicitRuntimeError = item.runtimeError ?? item.runtime_error
    ?? item.result?.runtimeError ?? item.result?.runtime_error;
  const classifyToolError = item.status === "failed" || item.status === "error"
    || item.result?.isError === true || explicitRuntimeError !== undefined;
  const parts = classifyToolError ? [item.error?.message] : [];
  if (classifyToolError) {
    for (const entry of Array.isArray(item.result?.content) ? item.result.content : []) {
      if (entry && typeof entry.text === "string") parts.push(entry.text);
    }
    if (typeof item.result?.structuredContent?.error === "string") parts.push(item.result.structuredContent.error);
  }
  return classifyKnownBlockers(parts.filter(Boolean).join("\n")).filter(blocker => blocker.code !== "reported_blocked");
}
