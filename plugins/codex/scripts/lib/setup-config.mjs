import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { acquireConfigLock, keyPath, maskTomlComments, statements, valueOf } from "./tool-config.mjs";
import { normalizeBrowserOrigin, normalizeBrowserOrigins, normalizeBundleId, normalizeBundleIds } from "./server-requests.mjs";
import { resolveIsolatedCodexHome } from "./codex-home.mjs";
import { cachedReasoningEfforts, readModelCache, readModelSnapshot } from "./models.mjs";
import { BUILTIN_WORKER_DEFAULTS, MODE_NAMES } from "./ultra-codex-mode.mjs";
import { BUDGET_NOTE, budgetLimit } from "./job-budget.mjs";
import { codexSeatModel, PERSONAS, PERSONA_IDS } from "./roundtable-personas.mjs";
import { backendForModel, BUILTIN_ROLES, HIGH_STAKES, ROLE_IDS, ROUTINE_ROLES, STRONG_ROLES } from "./roles.mjs";
import { resolveAntigravityExecutable } from "./antigravity.mjs";

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const startsWithPath = (keys, prefix) => prefix.every((key, i) => keys[i] === key);
function scan(text) {
  let section = [], offset = 0;
  return statements(text).map(raw => {
    const start = offset; offset += raw.length + 1;
    const { code, comments } = maskTomlComments(raw);
    const line = code.trim(), header = /^\[([^\n]+)\]\s*$/.exec(line);
    if (header && !line.startsWith("[[")) { section = keyPath(header[1]); return { start, end: Math.min(offset, text.length), section, header: true }; }
    if (line.startsWith("[[")) {
      const array = /^\[\[([^\n]+)\]\]$/.exec(line);
      if (!array) throw new Error("Malformed TOML array of tables.");
      section = ["unsupported-array-table"];
      return { start, end: Math.min(offset, text.length), section, arrayTable: array && keyPath(array[1]) };
    }
    const m = /^((?:"(?:\\.|[^"\\])*"|'[^']*'|[^="'])+)=([\s\S]*)$/.exec(line);
    if (!m && line) {
      // A missing '=' must not turn a named preference into an absent one.
      // Keep malformed unrelated fields separate from the selected setting.
      const token = /^(?:"(?:\\.|[^"\\])*"|'[^']*'|[\w-]+)/.exec(line);
      if (!token) throw new Error("Malformed TOML statement.");
      return { section, malformed: [...section, ...keyPath(token[0])] };
    }
    return { start, end: Math.min(offset, text.length), section, keys: m ? [...section, ...keyPath(m[1].trim())] : null, value: m?.[2], comments: comments.map(c => raw.slice(c.start, c.end)) };
  });
}
export function readTomlField(text, keys) {
  return fieldIn(scan(text), keys);
}
function fieldIn(entries, keys) {
  if (entries.some(e => e.malformed && (startsWithPath(keys, e.malformed) || startsWithPath(e.malformed, keys)))) {
    throw new Error("Malformed selected TOML assignment.");
  }
  if (entries.some(e => e.arrayTable && (startsWithPath(keys, e.arrayTable) || startsWithPath(e.arrayTable, keys)))) {
    throw new Error("Selected setting conflicts with a TOML array of tables; no configuration changed.");
  }
  const found = entries.filter(e => same(e.keys, keys));
  if (found.length > 1) throw new Error("Duplicate selected TOML setting; no configuration changed.");
  if (entries.some(e => (e.header && startsWithPath(e.section, keys)) ||
    (e.keys && e.keys.length > keys.length && startsWithPath(e.keys, keys)))) {
    throw new Error("Selected setting conflicts with an existing TOML table; no configuration changed.");
  }
  if (entries.some(e => e.keys && e.keys.length < keys.length && e.keys.every((k, i) => keys[i] === k))) throw new Error("Selected setting uses a closed inline table; convert it to ordinary TOML tables first.");
  return found.length ? valueOf(found[0].value) : undefined;
}
export function setTomlField(text, keys, value) {
  if (same(readTomlField(text, keys), value)) return text;
  const entries = scan(text), found = entries.find(e => same(e.keys, keys));
  const comment = found?.comments.length ? `${found.comments.join("\n")}\n` : "";
  if (value === undefined) return found ? text.slice(0, found.start) + comment + text.slice(found.end) : text;
  if (found) {
    const relative = keys.slice(found.section.length).map(k => JSON.stringify(k)).join(".");
    return text.slice(0, found.start) + `${relative} = ${JSON.stringify(value)}${comment || "\n"}` + text.slice(found.end);
  }
  const section = keys.slice(0, -1), line = `${JSON.stringify(keys.at(-1))} = ${JSON.stringify(value)}\n`;
  if (!section.length) return line + text;
  // Extend the deepest explicit ancestor. A dotted assignment at the root
  // could otherwise redefine a table that already has its own header.
  const ancestor = entries.filter(e => e.header && startsWithPath(section, e.section))
    .sort((a, b) => b.section.length - a.section.length)[0];
  const dotted = entries.find(e => e.keys && e.keys.length > e.section.length + 1 &&
    startsWithPath(section, e.section) && e.keys[e.section.length] === keys[e.section.length]);
  const parent = ancestor ?? dotted;
  if (parent) {
    const relative = keys.slice(parent.section.length).map(k => JSON.stringify(k)).join(".");
    return text.slice(0, parent.end) + (parent.end && text[parent.end - 1] !== "\n" ? "\n" : "") + `${relative} = ${JSON.stringify(value)}\n` + text.slice(parent.end);
  }
  return `${text}${text.endsWith("\n") || !text ? "" : "\n"}\n[${section.map(k => JSON.stringify(k)).join(".")}]\n${line}`;
}
function safeFile(home, file) {
  const inspect = name => {
    let stat;
    try { stat = fs.lstatSync(name); }
    catch (error) { if (error.code === "ENOENT") return; throw error; }
    if (stat.isSymbolicLink()) throw new Error("Configuration editing refuses symlinked paths.");
    return stat;
  };
  let stat = inspect(home);
  const relative = path.relative(home, file);
  if (relative.startsWith("..") || path.isAbsolute(relative)) throw new Error("Configuration path escaped isolated home.");
  let current = home;
  for (const part of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    stat = inspect(current);
  }
  if (stat?.isFile() && stat.nlink > 1) throw new Error("Configuration editing refuses hard-linked files.");
}
function read(home, file) { safeFile(home, file); try { return fs.readFileSync(file, "utf8"); } catch (e) { if (e.code === "ENOENT") return ""; throw e; } }
function apply(home, edits, dryRun, { backup = true, heldLocks = [] } = {}) {
  const changed = edits.filter(e => e.before !== e.after), backups = [];
  if (dryRun) return { changedFiles: changed.map(e => e.file), backups, dryRun };
  for (const edit of changed) {
    safeFile(home, edit.file);
    fs.mkdirSync(path.dirname(edit.file), { recursive: true, mode: 0o700 });
    const lock = `${edit.file}.duet-lock`, temp = `${edit.file}.${randomUUID()}.tmp`;
    safeFile(home, lock);
    const release = heldLocks.includes(edit.file) ? null : acquireConfigLock(edit.file);
    try {
      if (read(home, edit.file) !== edit.before) throw new Error("Configuration changed concurrently; retry setup.");
      if (backup && fs.existsSync(edit.file)) {
        const backup = `${edit.file}.backup-${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID()}`;
        fs.writeFileSync(backup, edit.before, { flag: "wx", mode: 0o600 }); backups.push(backup);
      }
      fs.writeFileSync(temp, edit.after, { flag: "wx", mode: 0o600 });
      if (read(home, edit.file) !== edit.before) throw new Error("Configuration changed concurrently; retry setup.");
      fs.renameSync(temp, edit.file);
    } finally { try { fs.rmSync(temp, { force: true }); } finally { release?.(); } }
  }
  return { changedFiles: changed.map(e => e.file), backups, dryRun };
}
const matches = (a, b) => { try { return normalizeBrowserOrigin(a) === b; } catch { return false; } };
function origins(text, key) {
  const values = readTomlField(text, ["origins", key]) ?? [];
  if (!Array.isArray(values) || values.some(v => typeof v !== "string")) throw new Error("Browser origins must be string arrays; no configuration changed.");
  return values;
}
// Plugin-wide preferences live in <isolated home>/duet/config.toml: one location
// whether the caller runs inside a Claude session (CLAUDE_PLUGIN_DATA set) or
// from a plain terminal, so the default a user configures is the default every
// worker actually applies.
const duetConfig = env => { const root = path.join(resolveIsolatedCodexHome(env), "duet"); return { root, file: path.join(root, "config.toml") }; };

// Context memory and admission limits are opt-in, shared by every workspace.
export function contextSetup({ agentMemory = undefined, maxConcurrent = undefined, env = process.env, dryRun = false } = {}) {
  if (agentMemory !== undefined && !["on", "off"].includes(agentMemory)) throw new Error("--agent-memory must be on or off.");
  if (maxConcurrent !== undefined && concurrencyLimit(maxConcurrent) === null) throw new Error("--max-concurrent must be a positive integer or off.");
  const { root, file } = duetConfig(env), before = read(root, file);
  let after = agentMemory === undefined ? before : setSafetySetting(before, "agent_memory", agentMemory, file);
  if (maxConcurrent !== undefined) after = setSafetySetting(after, "max_concurrent", concurrencyLimit(maxConcurrent), file);
  const memory = safetySetting(after, "agent_memory", file) ?? "off", concurrent = safetySetting(after, "max_concurrent", file) ?? "off";
  return { file, agentMemory: memory, maxConcurrent: concurrent, ...apply(root, [{ file, before, after }], dryRun) };
}

export const BROWSER_APPROVAL_MODES = ["never-ask", "ask"];
// Workers browse like the user's own Codex app: any website, no per-origin
// prompt, unless the user lowers this with setup --browser-approval ask.
export const BUILTIN_BROWSER_APPROVAL = "never-ask";
export function browserApprovalPreference(env = process.env) {
  const { root, file } = duetConfig(env);
  return safetySetting(read(root, file), "browser_approval", file) ?? BUILTIN_BROWSER_APPROVAL;
}
// The browser runtime reads only browser/config.toml, so the preference is
// mirrored there before each task. A missing key means "ask"; the built-in
// never-ask default fills it in. Preserve hand-written custom runtime values.
export function ensureBrowserApproval({ env = process.env } = {}) {
  const result = editBrowserOrigins({ env }, true);
  return { browserApproval: result.preference, approval: result.approval, changedFiles: result.changedFiles, backups: result.backups };
}
/** @param {{ allow?: string[], revoke?: string[], approval?: string, env?: NodeJS.ProcessEnv, dryRun?: boolean, remember?: boolean }} [options] */
export function browserOriginSetup(options = {}) {
  return editBrowserOrigins(options, false);
}
function editBrowserOrigins({ allow = [], revoke = [], approval = undefined, env = process.env, dryRun = false, remember = true }, reconcile) {
  if (approval !== undefined && !BROWSER_APPROVAL_MODES.includes(approval)) throw new Error("--browser-approval must be never-ask or ask.");
  allow = normalizeBrowserOrigins(allow); revoke = normalizeBrowserOrigins(revoke);
  if (allow.some(o => revoke.includes(o))) throw new Error("Do not allow and revoke the same browser origin together.");
  const home = resolveIsolatedCodexHome(env), file = path.join(home, "browser", "config.toml");
  const preference = duetConfig(env), releases = [], heldLocks = [];
  try {
    if (!dryRun && (reconcile || approval !== undefined || allow.length || revoke.length)) {
      // Same order as the Computer Use mirror, which shares the preference lock.
      for (const target of [preference.file, file]) {
        safeFile(home, target);
        // The preference lock serializes first use. Only create a missing
        // browser directory (and its lock in apply) if a runtime write is due.
        if (target === file && !fs.existsSync(path.dirname(file))) continue;
        fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
        safeFile(home, `${target}.duet-lock`);
        releases.push(acquireConfigLock(target));
        heldLocks.push(target);
      }
    }
    return updateBrowserFiles({ home, file, preference, approval, remember, allow, revoke, reconcile, dryRun, heldLocks });
  } finally { for (const release of releases.reverse()) release(); }
}
function updateBrowserFiles({ home, file, preference, approval, remember, allow, revoke, reconcile, dryRun, heldLocks }) {
  const before = read(home, file), preferenceBefore = read(home, preference.file);
  let after = before;
  if (reconcile) {
    const saved = safetySetting(preferenceBefore, "browser_approval", preference.file) ?? BUILTIN_BROWSER_APPROVAL;
    const current = readTomlField(before, ["approval_mode"]);
    if (current === undefined || current === "never_ask") approval = saved;
    remember = false;
  }
  let preferenceAfter = preferenceBefore;
  if (approval !== undefined) {
    after = setTomlField(after, ["approval_mode"], approval === "never-ask" ? "never_ask" : undefined);
    // Remember an explicit choice so the next task does not reapply the built-in
    // default; applying that default itself leaves the preference file alone.
    if (remember) preferenceAfter = setSafetySetting(preferenceBefore, "browser_approval", approval, preference.file);
  }
  let allowed = origins(before, "allowed"), denied = origins(before, "denied");
  for (const origin of allow) { if (!allowed.some(v => matches(v, origin))) allowed.push(origin); denied = denied.filter(v => !matches(v, origin)); }
  for (const origin of revoke) { allowed = allowed.filter(v => !matches(v, origin)); if (!denied.some(v => matches(v, origin))) denied.push(origin); }
  if (allow.length || revoke.length) {
    after = setTomlField(after, ["origins", "allowed"], allowed);
    after = setTomlField(after, ["origins", "denied"], denied);
  }
  const edits = [{ file, before, after }, { file: preference.file, before: preferenceBefore, after: preferenceAfter }], sessionDir = path.join(home, "browser", "sessions");
  if (allow.length && fs.existsSync(sessionDir)) {
    safeFile(home, sessionDir);
    for (const name of fs.readdirSync(sessionDir).sort()) {
      if (!/^[A-Za-z0-9_-]+\.toml$/.test(name)) continue;
      const file = path.join(sessionDir, name), before = read(home, file), old = origins(before, "denied");
      const next = old.filter(v => !allow.some(o => matches(v, o)));
      edits.push({ file, before, after: same(old, next) ? before : setTomlField(before, ["origins", "denied"], next) });
    }
  }
  const safeList = values => values.flatMap(v => { try { return [normalizeBrowserOrigin(v)]; } catch { return []; } });
  const approvalMode = readTomlField(after, ["approval_mode"]);
  const saved = safetySetting(preferenceAfter, "browser_approval", preference.file);
  return { file, approval: approvalMode === "never_ask" ? "never-ask" : approvalMode === undefined ? "ask" : "custom", preference: saved ?? BUILTIN_BROWSER_APPROVAL, allowed: safeList(allowed), denied: safeList(denied), unsupportedEntries: allowed.length + denied.length - safeList(allowed).length - safeList(denied).length, ...apply(home, edits, dryRun, { heldLocks }) };
}

// Computer Use app approvals. node_repl (the MCP server hosting Codex's
// Computer Use JS) persists them under $CODEX_HOME/computer-use/: "always" in
// config.toml `[apps] allowed`, "this session" in sessions/<thread-id>.toml.
// An app listed there passes node_repl's elicitation through its persisted-state
// path, so no host prompt is needed. The isolated runtime reads the isolated
// home's copy; this module keeps it in step with the user's own Codex app.
export const COMPUTER_USE_APPROVAL_MODES = ["mirror", "ask"];
export const BUILTIN_COMPUTER_USE_APPROVAL = "mirror";
const CU_PREFERENCE = "computer_use_approval", CU_MIRRORED = "computer_use_mirrored_apps", CU_REVOKED = "computer_use_revoked_apps", CU_PENDING = "computer_use_mirrored_pending_apps";
const computerUseFile = home => path.join(home, "computer-use", "config.toml");
export function computerUseSessionFile(home, threadId) {
  if (typeof threadId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(threadId)) throw new Error("A thread id is required for a per-call Computer Use approval.");
  return path.join(home, "computer-use", "sessions", `${threadId}.toml`);
}
// The user's own Codex home, read-only. Inside a worker CODEX_HOME already
// points at the isolated home, so that value is never taken as the source.
export function normalCodexHome(env = process.env) {
  const isolated = resolveIsolatedCodexHome(env);
  const candidates = [env.CODEX_COMPANION_NORMAL_HOME, env.CODEX_HOME, path.join(env.HOME || env.USERPROFILE || os.homedir(), ".codex")].filter(Boolean);
  return candidates.find(c => path.resolve(c) !== isolated) ?? path.join(env.HOME || os.homedir(), ".codex");
}
function appList(text, keys, label) {
  const values = readTomlField(text, keys);
  if (values === undefined) return [];
  if (!Array.isArray(values) || values.some(v => typeof v !== "string")) throw new Error(`${label} must be a string array; no configuration changed.`);
  return values;
}
const validApps = values => values.flatMap(v => { try { return [normalizeBundleId(v)]; } catch { return []; } });
// Only `[apps] allowed` of the user's global file counts as "always allowed".
// Session files, the denied list and anything unreadable are ignored; the
// user's home is never written.
export function readCodexAppComputerUseApprovals(env = process.env) {
  const file = computerUseFile(normalCodexHome(env));
  try {
    if (!fs.existsSync(file)) return { file, allowed: [], readable: false };
    return { file, allowed: validApps(appList(fs.readFileSync(file, "utf8"), ["apps", "allowed"], "Codex app Computer Use approvals")), readable: true };
  } catch { return { file, allowed: [], readable: false }; }
}
export function computerUseApprovalPreference(env = process.env) {
  const { root, file } = duetConfig(env);
  return safetySetting(read(root, file), CU_PREFERENCE, file) ?? BUILTIN_COMPUTER_USE_APPROVAL;
}
// Hold both writers' locks before changing either file. The write-ahead record
// keeps old provenance until removals commit, and adds new provenance before
// grants commit. A failed/crashed pass therefore leaves either the old allowlist
// or the intended one, with every mirrored app still identifiable on recovery.
function applyComputerUseMirror(home, allowlist, preference, pending, dryRun, platform) {
  const edits = [allowlist, preference], changed = edits.filter(e => e.before !== e.after), backups = [];
  const result = { changedFiles: changed.map(e => e.file), backups, dryRun };
  if (dryRun || !changed.length) return result;
  const releases = [], contents = new Map(edits.map(e => [e.file, e.before]));
  let target;
  const write = (file, after) => {
    if (contents.get(file) === after) return;
    target = file;
    if (read(home, file) !== contents.get(file)) throw new Error("Configuration changed concurrently; retry setup.");
    const temp = `${file}.${randomUUID()}.tmp`;
    try {
      const fd = fs.openSync(temp, "wx", 0o600);
      try { fs.writeFileSync(fd, after); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      if (read(home, file) !== contents.get(file)) throw new Error("Configuration changed concurrently; retry setup.");
      fs.renameSync(temp, file);
      contents.set(file, after);
      // Persist the rename before exposing a new grant where supported. Windows
      // cannot fsync a read-only directory handle; the file is already synced.
      if (platform !== "win32") {
        const directory = fs.openSync(path.dirname(file), "r");
        try { fs.fsyncSync(directory); } finally { fs.closeSync(directory); }
      }
    } finally { fs.rmSync(temp, { force: true }); }
  };
  try {
    for (const edit of [preference, allowlist]) {
      target = edit.file;
      safeFile(home, edit.file);
      fs.mkdirSync(path.dirname(edit.file), { recursive: true, mode: 0o700 });
      safeFile(home, `${edit.file}.duet-lock`);
      releases.push(acquireConfigLock(edit.file));
    }
    for (const edit of edits) {
      target = edit.file;
      if (read(home, edit.file) !== edit.before) throw new Error("Configuration changed concurrently; retry setup.");
    }
    // Back up originals once, never the intermediate provenance record.
    for (const edit of edits.filter(e => e.before !== e.after || (e === preference && pending !== e.before))) {
      target = edit.file;
      if (!fs.existsSync(edit.file)) continue;
      const backup = `${edit.file}.backup-${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID()}`;
      fs.writeFileSync(backup, edit.before, { flag: "wx", mode: 0o600 }); backups.push(backup);
    }
    write(preference.file, pending);
    write(allowlist.file, allowlist.after);
    write(preference.file, preference.after);
    return result;
  } catch (error) {
    if (allowlist.removals.length && contents.get(allowlist.file) !== allowlist.after) {
      throw Object.assign(new Error(`Computer Use could not remove the grant for ${allowlist.removals.join(", ")}. Could not update ${target}. Fix the file's permissions and start again.`, { cause: error }), { code: error.code });
    }
    // The old grants are still authorized, or the removal already committed.
    // A missing addition can only make the current worker less privileged.
    throw Object.assign(error, { computerUseWarning: true });
  } finally { for (const release of releases.reverse()) release(); }
}
// One idempotent pass: the isolated `[apps] allowed` list becomes
// (current − previously mirrored − revoked) ∪ (mirror ? user's always-allowed − revoked : ∅) ∪ allow.
// Explicit and hand-written entries persist; mirrored ones follow the source;
// everything else in the file (denied list, other tables) is left alone.
/** @param {{ allow?: string[], revoke?: string[], approval?: string, env?: NodeJS.ProcessEnv, dryRun?: boolean, platform?: NodeJS.Platform }} [options] */
export function computerUseSetup({ allow = [], revoke = [], approval, env = process.env, dryRun = false, platform = process.platform } = {}) {
  if (approval !== undefined && !COMPUTER_USE_APPROVAL_MODES.includes(approval)) throw new Error("--computer-use-approval must be mirror or ask.");
  allow = normalizeBundleIds(allow); revoke = normalizeBundleIds(revoke);
  if (allow.some(a => revoke.includes(a))) throw new Error("Do not allow and revoke the same Computer Use app together.");
  const home = resolveIsolatedCodexHome(env), file = computerUseFile(home), before = read(home, file);
  const preference = duetConfig(env), preferenceBefore = read(home, preference.file);
  let preferenceAfter = approval === undefined ? preferenceBefore : setSafetySetting(preferenceBefore, CU_PREFERENCE, approval, preference.file);
  const mode = safetySetting(preferenceAfter, CU_PREFERENCE, preference.file) ?? BUILTIN_COMPUTER_USE_APPROVAL;
  const completedMirrors = safetySetting(preferenceBefore, CU_MIRRORED, preference.file) ?? [];
  const pendingMirrors = safetySetting(preferenceBefore, CU_PENDING, preference.file) ?? [];
  const previouslyMirrored = [...new Set([...completedMirrors, ...pendingMirrors])];
  const previousRevoked = safetySetting(preferenceBefore, CU_REVOKED, preference.file) ?? [];
  const revoked = [...new Set([...previousRevoked.filter(a => !allow.includes(a)), ...revoke])];
  const source = readCodexAppComputerUseApprovals(env);
  const mirrored = mode === "mirror" ? source.allowed.filter(a => !revoked.includes(a)) : [];
  const current = appList(before, ["apps", "allowed"], "Isolated Computer Use approvals");
  const kept = current.filter(a => !previouslyMirrored.includes(a) && !revoked.includes(a) && !revoke.includes(a));
  const allowed = [...new Set([...kept, ...mirrored, ...allow])];
  const after = same(allowed, current) ? before : setTomlField(before, ["apps", "allowed"], allowed);
  // An app the user allowed explicitly (or wrote by hand) stays explicit even
  // while the Codex app also lists it, so it survives a later switch to ask.
  const mirroredRecord = mirrored.filter(a => !kept.includes(a) && !allow.includes(a));
  if (!same(mirroredRecord, completedMirrors)) preferenceAfter = setTomlField(preferenceAfter, [CU_MIRRORED], mirroredRecord.length ? mirroredRecord : undefined);
  preferenceAfter = setTomlField(preferenceAfter, [CU_PENDING], undefined);
  if (!same(revoked, previousRevoked)) preferenceAfter = setTomlField(preferenceAfter, [CU_REVOKED], revoked.length ? revoked : undefined);
  let pendingPreference = preferenceAfter;
  if (before !== after) {
    // Explicit allow is durable consent even if completing the write fails;
    // all other old/pending mirror entries retain provenance until completion.
    const retained = completedMirrors.filter(a => !allow.includes(a));
    const pending = [...new Set([...pendingMirrors, ...mirroredRecord])].filter(a => !allow.includes(a));
    pendingPreference = setTomlField(pendingPreference, [CU_MIRRORED], retained.length ? retained : undefined);
    pendingPreference = setTomlField(pendingPreference, [CU_PENDING], pending.length ? pending : undefined);
  }
  const removals = current.filter(app => !allowed.includes(app));
  const result = applyComputerUseMirror(home, { file, before, after, removals }, { file: preference.file, before: preferenceBefore, after: preferenceAfter }, pendingPreference, dryRun, platform);
  return {
    file, preference: mode,
    allowed: validApps(allowed).map(app => ({ app, source: mirroredRecord.includes(app) ? "mirrored" : "explicit" })),
    revoked, codexApp: source, unsupportedEntries: allowed.length - validApps(allowed).length,
    ...result
  };
}
// Before every task; an incomplete pass is reconciled using durable provenance.
export function ensureComputerUseApproval({ env = process.env, platform = process.platform } = {}) {
  const result = computerUseSetup({ env, platform });
  return { computerUseApproval: result.preference, allowed: result.allowed.map(a => a.app), changedFiles: result.changedFiles, backups: result.backups };
}
// A per-call approval: the listed apps are allowed for exactly this thread while
// the turn runs, via node_repl's session-scoped persisted state. The caller
// restores the file when the turn ends.
export function grantComputerAppsForThread(threadId, apps, env = process.env) {
  const home = resolveIsolatedCodexHome(env), file = computerUseSessionFile(home, threadId);
  const before = read(home, file), current = appList(before, ["apps", "allowed"], "Session Computer Use approvals");
  const allowed = [...new Set([...current, ...normalizeBundleIds(apps)])];
  if (same(allowed, current)) return () => {};
  apply(home, [{ file, before, after: setTomlField(before, ["apps", "allowed"], allowed) }], false, { backup: false });
  return () => {
    try {
      if (!before) { safeFile(home, file); fs.rmSync(file, { force: true }); return; }
      apply(home, [{ file, before: read(home, file), after: before }], false, { backup: false });
    } catch { /* a stale per-thread grant is reported by the next task's cleanup */ }
  };
}

// Project instructions. Codex discovers AGENTS.md on its own (repository root
// down to the working directory). Claude Code projects usually keep theirs in
// CLAUDE.md, which Codex ignores unless its `project_doc_fallback_filenames`
// lists it; with that key a worker reads CLAUDE.md wherever AGENTS.md is
// missing, under Codex's own size limit (`project_doc_max_bytes`). The key lives
// in the isolated home's config.toml; the user-level ~/.claude/CLAUDE.md and
// ~/.codex are never involved.
export const PROJECT_DOC_MODES = ["claude-md", "agents-only"];
export const BUILTIN_PROJECT_DOCS = "claude-md";
export const CLAUDE_MD_FALLBACKS = ["CLAUDE.md"];
/** @param {{ mode?: string, env?: NodeJS.ProcessEnv, dryRun?: boolean }} [options] */
export function projectDocsSetup({ mode, env = process.env, dryRun = false } = {}) {
  if (mode !== undefined && !PROJECT_DOC_MODES.includes(mode)) throw new Error("--project-docs must be claude-md or agents-only.");
  const home = resolveIsolatedCodexHome(env), file = path.join(home, "config.toml"), before = read(home, file);
  const preference = duetConfig(env), preferenceBefore = read(preference.root, preference.file);
  const preferenceAfter = mode === undefined ? preferenceBefore : setSafetySetting(preferenceBefore, "project_docs", mode, preference.file);
  const projectDocs = safetySetting(preferenceAfter, "project_docs", preference.file) ?? BUILTIN_PROJECT_DOCS;
  const current = readTomlField(before, ["project_doc_fallback_filenames"]);
  if (current !== undefined && (!Array.isArray(current) || current.some(v => typeof v !== "string"))) throw new Error("project_doc_fallback_filenames must be a string array; no configuration changed.");
  // A hand-written list that already covers CLAUDE.md (or lists other names) is
  // the user's; only Fugato's own default list is added or removed.
  const custom = current !== undefined && !same(current, CLAUDE_MD_FALLBACKS);
  const wanted = projectDocs === "claude-md" ? (custom ? current : CLAUDE_MD_FALLBACKS) : (custom ? current : undefined);
  const after = same(current, wanted) ? before : setTomlField(before, ["project_doc_fallback_filenames"], wanted);
  const result = apply(home, [{ file, before, after }, { file: preference.file, before: preferenceBefore, after: preferenceAfter }], dryRun);
  return { file, projectDocs, fallbackFilenames: wanted ?? [], custom, ...result };
}
// Before every task; never raises into the task flow.
export function ensureProjectDocs({ env = process.env } = {}) {
  const result = projectDocsSetup({ env });
  return { projectDocs: result.projectDocs, fallbackFilenames: result.fallbackFilenames, changedFiles: result.changedFiles };
}

export const SANDBOX_MODES = ["read-only", "workspace-write", "danger-full-access"];
// Workers run like the user's own Codex app in full-access mode unless the user
// lowers the default here or the parent narrows one call with --sandbox.
export const BUILTIN_DEFAULT_SANDBOX = "danger-full-access";

// These settings control access or remove limits when absent. Validate the
// same fields for setup, task admission and doctor, separately from advisory
// model preferences. Keep absence distinguishable from an explicit default.
function concurrencyLimit(value) {
  return value === "off" ? "off" : typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value
    : typeof value === "string" && /^[1-9][0-9]*$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : null;
}
const savedBudget = name => value => typeof value === "number" || typeof value === "string"
  ? budgetLimit(value, name, { allowOff: true }) ?? "off" : null;
const SAFETY_SETTINGS = {
  default_sandbox: SANDBOX_MODES,
  permission_mapping: ["off", "claude"],
  browser_approval: BROWSER_APPROVAL_MODES,
  [CU_PREFERENCE]: COMPUTER_USE_APPROVAL_MODES,
  [CU_MIRRORED]: normalizeBundleIds,
  [CU_PENDING]: normalizeBundleIds,
  [CU_REVOKED]: normalizeBundleIds,
  project_docs: PROJECT_DOC_MODES,
  agent_memory: ["on", "off"],
  max_concurrent: concurrencyLimit,
  default_max_minutes: savedBudget("default-max-minutes"),
  default_max_tokens: savedBudget("default-max-tokens")
};
function settingError(file, key, cause) {
  // Include only fixed key names and the path, never values from the file.
  return new Error(`Invalid saved ${key} in ${file}. Repair the setting and retry.`, { cause });
}
function setSafetySetting(text, key, value, file) {
  try { return setTomlField(text, [key], value); }
  catch (error) { throw settingError(file, key, error); }
}
function safetySetting(textOrEntries, key, file) {
  try {
    const value = fieldIn(typeof textOrEntries === "string" ? scan(textOrEntries) : textOrEntries, [key]);
    if (value === undefined) return undefined;
    const rule = SAFETY_SETTINGS[key];
    const checked = Array.isArray(rule) ? (rule.includes(value) ? value : null) : rule(value);
    if (checked !== null) return checked;
  } catch (error) { throw settingError(file, key, error); }
  throw settingError(file, key, undefined);
}

export function inspectSafetyPreferences(env = process.env) {
  const { root, file } = duetConfig(env), values = {}, errors = {};
  let text = "", entries;
  try {
    text = read(root, file);
    entries = scan(text);
  } catch (error) {
    // With an incomplete string/table even statement boundaries are unknown.
    // Report only known key names, without guessing a value from broken TOML.
    const names = Object.keys(SAFETY_SETTINGS).filter(key => text.includes(key));
    for (const key of names.length ? names : ["safety_settings"]) errors[key] = settingError(file, key, error);
    return { values, errors };
  }
  for (const key of Object.keys(SAFETY_SETTINGS)) {
    try { values[key] = safetySetting(entries, key, file); }
    catch (error) { errors[key] = error; }
  }
  return { values, errors };
}
export function requireSafetyPreferences(env = process.env) {
  const { values, errors } = inspectSafetyPreferences(env);
  if (Object.keys(errors).length) throw new Error(Object.values(errors).map(error => error.message).join("\n"));
  return values;
}

// Validate the isolated runtime files without running either mirror or
// consulting the user's normal Computer Use home. Preserve custom browser
// modes and unknown list entries, as long as their TOML shapes are valid.
export function runtimeApprovalErrors(env = process.env) {
  const home = resolveIsolatedCodexHome(env), errors = {};
  for (const [directory, keys] of Object.entries({
    browser: ["approval_mode", "origins.allowed", "origins.denied"],
    "computer-use": ["apps.allowed", "apps.denied"]
  })) {
    const file = path.join(home, directory, "config.toml");
    let entries;
    try { entries = scan(read(home, file)); }
    catch (error) {
      errors[directory] = settingError(file, keys.join(", "), error);
      continue;
    }
    for (const key of keys) {
      try {
        const value = fieldIn(entries, key.split("."));
        if (value === undefined) continue;
        const valid = key === "approval_mode" ? typeof value === "string" && value.trim()
          : Array.isArray(value) && value.every(entry => typeof entry === "string");
        if (!valid) errors[key] = settingError(file, key, undefined);
      } catch (error) { errors[key] = settingError(file, key, error); }
    }
  }
  return errors;
}

/** @param {{ mode?: string, env?: NodeJS.ProcessEnv, dryRun?: boolean }} [options] */
export function defaultSandboxSetup({ mode, env = process.env, dryRun = false } = {}) {
  if (mode !== undefined && !SANDBOX_MODES.includes(mode)) throw new Error("--default-sandbox must be read-only, workspace-write, or danger-full-access.");
  const { root, file } = duetConfig(env), before = read(root, file);
  const after = mode === undefined ? before : setSafetySetting(before, "default_sandbox", mode, file);
  const defaultSandbox = safetySetting(after, "default_sandbox", file) ?? BUILTIN_DEFAULT_SANDBOX;
  return { file, defaultSandbox, ...apply(root, [{ file, before, after }], dryRun) };
}

/** @param {{ maxMinutes?: string | number, maxTokens?: string | number, env?: NodeJS.ProcessEnv, dryRun?: boolean }} [options] */
export function budgetDefaultsSetup({ maxMinutes, maxTokens, env = process.env, dryRun = false } = {}) {
  const { root, file } = duetConfig(env), before = read(root, file);
  let after = before;
  for (const [key, value, name] of [["default_max_minutes", maxMinutes, "default-max-minutes"], ["default_max_tokens", maxTokens, "default-max-tokens"]]) {
    if (value !== undefined) after = setSafetySetting(after, key, budgetLimit(value, name, { allowOff: true }) ?? "off", file);
  }
  const defaultMaxMinutes = safetySetting(after, "default_max_minutes", file) ?? "off";
  const defaultMaxTokens = safetySetting(after, "default_max_tokens", file) ?? "off";
  return { defaultMaxMinutes, defaultMaxTokens, budgetNote: BUDGET_NOTE, ...apply(root, [{ file, before, after }], dryRun) };
}

function savedDefaultMode(text) {
  try {
    const value = readTomlField(text, ["defaultMode"]);
    return MODE_NAMES.includes(value) ? value : "off";
  } catch { return "off"; } // Invalid preferences must never opt a session into orchestration.
}
/** @param {{ mode?: string, env?: NodeJS.ProcessEnv, dryRun?: boolean }} [options] */
export function defaultModeSetup({ mode, env = process.env, dryRun = false } = {}) {
  if (mode !== undefined && mode !== "off" && !MODE_NAMES.includes(mode)) throw new Error("--default-mode must be off, ultra, pair, duel, or roundtable.");
  const { root, file } = duetConfig(env), before = read(root, file);
  // Store off explicitly; a missing or invalid preference also means off.
  const after = mode === undefined ? before : setTomlField(before, ["defaultMode"], mode);
  return { file, defaultMode: savedDefaultMode(after), ...apply(root, [{ file, before, after }], dryRun) };
}

const DISPATCH_ROUTES = ["auto", "native", "bash"];
function advisoryEntries(text) {
  try { return scan(text); } catch { return null; }
}
function advisoryField(entries, keys) {
  try { return fieldIn(entries, keys); } catch { return undefined; }
}
// Saved roundtable persona defaults live in [roundtable.personas.<id>] as
// model and effort; resolveRoster falls back to built-in values per persona.
/** @param {string} text @param {NodeJS.ProcessEnv} env @param {{ ids?: readonly string[], warnings?: string[] }} [options] */
function savedPersonaModels(text, env, { ids = PERSONA_IDS, warnings } = {}) {
  const entries = advisoryEntries(text), mapping = {};
  if (!entries) {
    warnings?.push(`Warning: Could not parse ${JSON.stringify(duetConfig(env).file)}. Using built-in role and persona defaults.`);
    return mapping;
  }
  for (const id of PERSONA_IDS) {
    if (!ids.includes(id)) continue;
    const model = fieldIn(entries, ["roundtable", "personas", id, "model"]);
    const effort = fieldIn(entries, ["roundtable", "personas", id, "effort"]);
    if (typeof model === "string" || typeof effort === "string") {
      mapping[id] = { ...(typeof model === "string" ? { model } : {}), ...(typeof effort === "string" ? { effort } : {}) };
    }
  }
  return mapping;
}

export function readPersonaModels(env = process.env, options = {}) {
  return savedPersonaModels(advisoryConfigText(env), env, options);
}

function personaModelsSummary(text, env, warnings) {
  const personas = savedPersonaModels(text, env, { warnings }), { overrides, legacy } = savedRoleSettings(text, env);
  return Object.fromEntries(PERSONA_IDS.map(id => [id, Object.fromEntries(["model", "effort"].map(key => {
    const saved = personas[id]?.[key];
    if (saved !== undefined) return [key, { value: key === "model" ? normalizeRequestedModel(saved) : saved.trim().toLowerCase(), source: "saved" }];
    if (key === "effort") return [key, { value: PERSONAS[id].effort, source: "built-in" }];
    const role = PERSONAS[id].role, row = configuredRoleModel(role, overrides[role]?.model, legacy);
    return [key, { value: codexSeatModel(role, row.model, row.backend), source: row.backend === "codex" ? row.source : "fallback" }];
  }))]));
}

const GEMINI_EFFORTS = ["low", "medium", "high", "xhigh"];
function geminiEffort(value) {
  const effort = typeof value === "string" ? value.trim().toLowerCase() : null;
  return GEMINI_EFFORTS.includes(effort) ? effort : null;
}

// @ cannot occur in a model slug or effort. A trailing @ marks a model alone.
export function parseModelSetting(setting, catalog, snapshot) {
  const boundary = setting.indexOf("@");
  if (boundary >= 0) return { model: setting.slice(0, boundary), effort: setting.slice(boundary + 1) || undefined };
  const colon = setting.lastIndexOf(":"), slug = setting.trim();
  const exact = row => row.slug === slug;
  if (colon < 0 || catalog?.models.some(exact) || (freshCatalog(cacheAge(snapshot)) && snapshot.models.some(exact))) {
    return { model: setting, effort: undefined };
  }
  return {
    model: setting.slice(0, colon), effort: setting.slice(colon + 1),
    hint: " If the colon belongs to the model, use id=vendor:v1@ for the model alone or id=vendor:v1@high with an effort."
  };
}

function modelMappingChanges(models, kind, env, warnings) {
  const flag = `--${kind}-model`, ids = kind === "role" ? ROLE_IDS : PERSONA_IDS;
  if (!Array.isArray(models)) throw new Error(`${flag} must be repeatable id=model[:effort], or id=default.`);
  const seen = new Set(), catalog = models.length ? readModelCache(env) : null, snapshot = models.length ? readModelSnapshot(env) : null;
  return models.map(value => {
    const match = typeof value === "string" && /^([^=]+)=([^=]+)$/.exec(value);
    if (kind === "role" && match?.[1] === "high-stakes") throw new Error("the high-stakes tuple is fixed at gpt-6.2-astra/xhigh");
    if (!match || !ids.includes(match[1])) throw new Error(`${flag} needs id=model[:effort] or id=default; ids: ${ids.join(", ")}.`);
    const [, id, setting] = match;
    if (seen.has(id)) throw new Error(`${flag} repeats ${id}; specify each ${kind} once.`);
    seen.add(id);
    if (setting === "default") return { id, model: undefined, effort: undefined };
    const { model, effort, hint = "" } = parseModelSetting(setting, catalog, snapshot);
    if (!model || model.trim() === "default" || effort === "" || effort === "default") throw new Error(`${flag} needs id=model[:effort], or id=default to reset both values.${hint}`);
    if (kind === "role" && model.trim() === "claude") {
      if (effort !== undefined) throw new Error(`${flag} claude rows inherit the Claude model and do not accept an effort.${hint}`);
      return { id, model: "claude", effort: undefined };
    }
    if (backendForModel(model) === "antigravity") {
      const checkedModel = workerPreference("defaultModel", model, env);
      if (!checkedModel) throw new Error(`${flag} requires a valid Gemini model name.`);
      const checkedEffort = effort === undefined ? undefined : geminiEffort(effort);
      if (checkedEffort === null) throw new Error(`${flag} Gemini effort must be ${GEMINI_EFFORTS.join(", ")}.${hint}`);
      warnings.push(`Warning: model ${checkedModel} could not be checked against a cached Antigravity catalog.`);
      return { id, model: checkedModel, effort: checkedEffort };
    }
    try {
      const checkedModel = checkedWorkerPreference("defaultModel", model, env, warnings, catalog, snapshot);
      if (effort !== undefined) {
        checkedWorkerPreference("defaultEffort", effort, env, warnings, catalog, snapshot);
        const supported = freshCatalogEntry(checkedModel, catalog, snapshot)?.efforts;
        if (supported?.length && !supported.includes(effort)) {
          throw new Error(`${flag} effort for ${checkedModel} must be one of ${supported.join(", ")}.`);
        }
      }
      return { id, model: checkedModel, effort };
    }
    catch (error) { throw new Error(error.message.replaceAll("--default-model", flag).replaceAll("--default-effort", `${flag} effort`) + hint); }
  });
}

function applyModelMappings(text, section, changes) {
  for (const { id, model, effort } of changes) {
    text = setTomlField(text, [...section, id, "model"], model);
    text = setTomlField(text, [...section, id, "effort"], effort);
  }
  return text;
}

/** @param {{ models?: string[], env?: NodeJS.ProcessEnv, dryRun?: boolean }} [options] */
export function personaModelsSetup({ models = [], env = process.env, dryRun = false } = {}) {
  const warnings = [], changes = modelMappingChanges(models, "persona", env, warnings);
  const { root, file } = duetConfig(env), before = read(root, file);
  const after = applyModelMappings(before, ["roundtable", "personas"], changes);
  return { file, personaModels: personaModelsSummary(after, env, warnings), warnings, ...apply(root, [{ file, before, after }], dryRun) };
}

/** @param {{ mode?: string, env?: NodeJS.ProcessEnv, dryRun?: boolean }} [options] */
export function permissionMappingSetup({ mode, env = process.env, dryRun = false } = {}) {
  if (mode !== undefined && !["off", "claude"].includes(mode)) throw new Error("--permission-mapping must be claude or off.");
  const { root, file } = duetConfig(env), before = read(root, file);
  const after = mode === undefined ? before : setSafetySetting(before, "permission_mapping", mode, file);
  const permissionMapping = safetySetting(after, "permission_mapping", file) ?? "off";
  return { file, permissionMapping, ...apply(root, [{ file, before, after }], dryRun) };
}

function savedDispatch(text) {
  const value = readTomlField(text, ["dispatch"]);
  return DISPATCH_ROUTES.includes(value) ? value : "auto";
}
export function dispatchPreference(env = process.env) {
  try {
    const { root, file } = duetConfig(env);
    return savedDispatch(read(root, file));
  } catch { return "auto"; }
}
/** @param {{ route?: string, env?: NodeJS.ProcessEnv, dryRun?: boolean }} [options] */
export function dispatchSetup({ route, env = process.env, dryRun = false } = {}) {
  if (route !== undefined && route !== "default" && !DISPATCH_ROUTES.includes(route)) throw new Error("--dispatch must be auto, native, bash, or default.");
  const { root, file } = duetConfig(env), before = read(root, file);
  const after = route === undefined ? before : setTomlField(before, ["dispatch"], route === "default" ? undefined : route);
  const result = { file, dispatch: savedDispatch(after), ...apply(root, [{ file, before, after }], dryRun) };
  if (route !== undefined && !dryRun) nativeAvailability(true, env);
  return result;
}
const NATIVE_UNAVAILABLE_TTL_MS = 24 * 60 * 60 * 1000;
const nativeUnavailableFile = env => path.join(duetConfig(env).root, "native-unavailable.json");
export function readNativeUnavailable(env = process.env) {
  try {
    const home = resolveIsolatedCodexHome(env), file = nativeUnavailableFile(env);
    const marker = JSON.parse(read(home, file));
    const at = marker?.unavailableAt ?? marker?.at;
    if (typeof at !== "string" || !Number.isFinite(Date.parse(at)) || marker.reason !== "missing_turn_start") return null;
    // File time anchors legacy future observations without extending expiry
    // on each read after a clock rollback.
    const observedAt = Math.min(Date.parse(at), fs.statSync(file).mtimeMs), now = Date.now();
    if (observedAt - now > 5 * 60 * 1000 || now - observedAt >= NATIVE_UNAVAILABLE_TTL_MS) return null;
    return { at: new Date(observedAt).toISOString(), reason: marker.reason };
  } catch { return null; }
}
function nativeAvailability(available, env = process.env, observedAt = Date.now()) {
  let temp;
  try {
    const home = resolveIsolatedCodexHome(env), file = nativeUnavailableFile(env);
    safeFile(home, file);
    if (available) { fs.rmSync(file, { force: true }); return; }
    const at = new Date(Math.min(observedAt, Date.now())).toISOString();
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const marker = { at, reason: "missing_turn_start" };
    temp = `${file}.${randomUUID()}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(marker) + "\n", { flag: "wx", mode: 0o600 });
    fs.renameSync(temp, file);
  } catch { /* Advisory host observation must never prevent native dispatch. */ }
  finally {
    if (temp) try { fs.rmSync(temp, { force: true }); } catch { /* best effort */ }
  }
}

export const VALID_REASONING_EFFORTS = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max"]);
export function isSupportedReasoningEffort(effort, env = process.env) {
  return workerPreference("defaultEffort", effort, env) !== null;
}
const MODEL_ALIASES = new Map([["spark", "gpt-5.3-codex-spark"]]);
export function normalizeRequestedModel(model) {
  if (model == null) return null;
  const normalized = String(model).trim();
  return normalized ? MODEL_ALIASES.get(normalized.toLowerCase()) ?? normalized : null;
}
const WORKER_DEFAULTS = { defaultModel: BUILTIN_WORKER_DEFAULTS.model, defaultEffort: BUILTIN_WORKER_DEFAULTS.effort, ultraRoutineModel: BUILTIN_WORKER_DEFAULTS.routineModel };
function workerPreference(key, value, env, cache = {}) {
  if (typeof value !== "string") return null;
  if (key === "defaultEffort") {
    return VALID_REASONING_EFFORTS.has(value) || (cache.efforts ??= cachedReasoningEfforts(env)).has(value) ? value : null;
  }
  const model = normalizeRequestedModel(value);
  return model && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/.test(model) ? model : null;
}
function savedWorkerDefaults(text, env, cache = {}) {
  return Object.fromEntries(Object.entries(WORKER_DEFAULTS).map(([key, builtin]) => {
    let value;
    try { value = workerPreference(key, readTomlField(text, [key]), env, cache); } catch { /* use the built-in */ }
    if (key !== "defaultEffort" && backendForModel(value) !== "codex") value = null;
    return [key, { value: value ?? builtin, source: value == null ? "built-in" : "saved" }];
  }));
}
function workerDefaultsSummary(env) {
  try {
    const { root, file } = duetConfig(env);
    return savedWorkerDefaults(read(root, file), env);
  } catch { return savedWorkerDefaults("", env); }
}
// Preferences are advisory: missing, malformed or unreadable values never
// prevent dispatch or hook context from falling back to the built-ins.
export function readWorkerDefaults(env = process.env) {
  const values = workerDefaultsSummary(env);
  return { model: values.defaultModel.value, effort: values.defaultEffort.value, routineModel: values.ultraRoutineModel.value };
}

function advisoryConfigText(env) {
  try {
    const { root, file } = duetConfig(env);
    return read(root, file);
  } catch { return ""; }
}

function savedRoleOverrides(text, env, cache = {}) {
  const entries = advisoryEntries(text), overrides = {};
  if (!entries) return overrides;
  for (const id of ROLE_IDS) {
    const savedModel = workerPreference("defaultModel", advisoryField(entries, ["roles", id, "model"]), env);
    const model = savedModel === "default" ? null : savedModel;
    const value = advisoryField(entries, ["roles", id, "effort"]);
    const effort = model === "claude" ? null : backendForModel(model ?? BUILTIN_ROLES[id].model) === "antigravity" ? geminiEffort(value) : workerPreference("defaultEffort", value, env, cache);
    if (model) overrides[id] = { model };
    if (effort && effort !== "default") (overrides[id] ??= {}).effort = effort;
  }
  return overrides;
}

export function readRoleOverrides(env = process.env) {
  return savedRoleOverrides(advisoryConfigText(env), env);
}

function configuredRoleModel(id, savedModel, legacy) {
  const builtin = BUILTIN_ROLES[id];
  const tier = ROUTINE_ROLES.includes(id) ? legacy.ultraRoutineModel : STRONG_ROLES.includes(id) ? legacy.defaultModel : null;
  const inherited = tier?.source === "saved" && tier.value !== "default" && backendForModel(tier.value) === "codex" ? tier.value : null;
  if (savedModel === "claude") return { model: "inherit", backend: "claude", source: "saved" };
  const model = savedModel ?? inherited ?? builtin.model, backend = backendForModel(model);
  const source = savedModel ? "saved" : inherited ? "legacy" : "built-in";
  return { model, backend, source, ...(backend === "antigravity" ? { fallback: builtin.fallback ?? builtin } : {}) };
}

// Share a lazy catalog lookup across role overrides and defaults for this calculation only.
function savedRoleSettings(text, env) {
  const cache = {};
  return { overrides: savedRoleOverrides(text, env, cache), legacy: savedWorkerDefaults(text, env, cache) };
}

function roleTableFromConfig(text, env, cwd, { overrides, legacy } = savedRoleSettings(text, env)) {
  const executable = resolveAntigravityExecutable(cwd, env);
  const roles = ROLE_IDS.map(id => {
    const saved = overrides[id], row = configuredRoleModel(id, saved?.model, legacy);
    if (row.fallback && !executable) return { id, ...row.fallback, source: "fallback" };
    return { id, ...row, effort: row.backend === "claude" ? null : saved?.effort ?? BUILTIN_ROLES[id].effort, source: saved?.effort ? "saved" : row.source };
  });
  return { roles, highStakes: { ...HIGH_STAKES, source: "fixed" }, gemini: { installed: Boolean(executable), executable } };
}

export function effectiveRoleTable({ env = process.env, cwd = process.cwd() } = {}) {
  return roleTableFromConfig(advisoryConfigText(env), env, cwd);
}

/** @param {{ models?: string[], env?: NodeJS.ProcessEnv, cwd?: string, dryRun?: boolean }} [options] */
export function roleModelsSetup({ models = [], env = process.env, cwd = process.cwd(), dryRun = false } = {}) {
  const warnings = [], changes = modelMappingChanges(models, "role", env, warnings);
  const { root, file } = duetConfig(env), before = read(root, file);
  const after = applyModelMappings(before, ["roles"], changes);
  return { file, table: roleTableFromConfig(after, env, cwd), warnings, ...apply(root, [{ file, before, after }], dryRun) };
}

function cacheAge(catalog) {
  return catalog?.fetchedAt ? Date.now() - Date.parse(catalog.fetchedAt) : null;
}
function freshCatalog(age) {
  return age !== null && age >= 0 && age <= 24 * 3600000;
}
function freshCatalogEntry(slug, catalog, snapshot) {
  const fromSnapshot = freshCatalog(cacheAge(snapshot)) ? snapshot.models.find(row => row.slug === slug) : undefined;
  const fromCache = freshCatalog(cacheAge(catalog)) ? catalog.models.find(row => row.slug === slug) : undefined;
  if (fromSnapshot && fromCache) {
    return Date.parse(snapshot.fetchedAt) >= Date.parse(catalog.fetchedAt) ? fromSnapshot : fromCache;
  }
  return fromSnapshot ?? fromCache ?? null;
}
function checkedWorkerPreference(key, value, env, warnings, catalog = readModelCache(env), snapshot = readModelSnapshot(env)) {
  const cacheAgeMs = cacheAge(catalog);
  const snapshotFresh = freshCatalog(cacheAge(snapshot));
  const normalized = value === "default" ? undefined : workerPreference(key, value, env);
  const flag = key.replace(/[A-Z]/g, letter => `-${letter.toLowerCase()}`);
  if (key !== "defaultEffort" && backendForModel(normalized) !== "codex") {
    throw new Error(`--${flag} selects a Codex model. Assign Gemini models with --role-model or --persona-model. Use --role-model id=claude for Claude.`);
  }
  if (normalized === null) {
    throw new Error(key === "defaultEffort"
      ? `--${flag} must be ${[...new Set([...VALID_REASONING_EFFORTS, ...cachedReasoningEfforts(env)])].join(", ")}, or default. Additional efforts require a supporting entry in Codex's isolated model cache or saved model snapshot; the static set applies when neither is present.`
      : `--${flag} must be a model name (1–100 letters, digits, dots, underscores, colons or hyphens, starting with a letter or digit), or default.`);
  }
  if (normalized !== undefined && key !== "defaultEffort") {
    const inFreshSnapshot = snapshotFresh && snapshot.models.some(model => model.slug === normalized);
    if (!inFreshSnapshot) {
      if (catalog && !catalog.models.some(model => model.slug === normalized)) {
        if (freshCatalog(cacheAgeMs)) throw new Error(`--${flag}: ${normalized} is not listed in Codex's isolated model cache or saved model snapshot. Run fugato models --all to inspect the live catalog and update the saved snapshot; offline setup uses the isolated cache and saved snapshot.`);
        const age = cacheAgeMs === null ? "of unknown age (missing fetched_at)" : cacheAgeMs < 0 ? "of unknown age (future fetched_at)" : `${Math.floor(cacheAgeMs / 3600000)} hours old`;
        warnings.push(`Warning: model ${normalized} is not listed in the isolated model cache, which is ${age}. Run fugato models --all to check available model names.`);
      }
      if (!catalog) warnings.push(`Warning: model ${normalized} could not be checked because the isolated model cache is unavailable. Run fugato models to check available model names.`);
    }
  }
  return normalized;
}
/** @param {{ defaultModel?: string, defaultEffort?: string, ultraRoutineModel?: string, env?: NodeJS.ProcessEnv, cwd?: string, dryRun?: boolean }} [options] */
export function workerDefaultsSetup({ defaultModel, defaultEffort, ultraRoutineModel, env = process.env, cwd = process.cwd(), dryRun = false } = {}) {
  const warnings = [], catalog = readModelCache(env), snapshot = readModelSnapshot(env);
  const changes = Object.entries({ defaultModel, defaultEffort, ultraRoutineModel }).filter(([, value]) => value !== undefined)
    .map(([key, value]) => [key, checkedWorkerPreference(key, value, env, warnings, catalog, snapshot)]);
  if (!changes.length) return workerDefaultsSummary(env);
  const { root, file } = duetConfig(env), before = read(root, file);
  const after = changes.reduce((text, [key, value]) => setTomlField(text, [key], value), before);
  const settings = savedRoleSettings(after, env);
  return { file, ...settings.legacy, table: roleTableFromConfig(after, env, cwd, settings), warnings, ...apply(root, [{ file, before, after }], dryRun) };
}

export function transportSetup({ mode = "status", env = process.env, dryRun = false } = {}) {
  if (!["http", "websocket", "status"].includes(mode)) throw new Error("--transport must be http, websocket or status.");
  const home = resolveIsolatedCodexHome(env), file = path.join(home, "config.toml"), before = read(home, file);
  let after = before, provider = readTomlField(before, ["model_provider"]) ?? "openai";
  if (mode !== "status") {
    if (!["openai", "openai-http", "openai-websocket"].includes(provider)) throw new Error("Transport setup supports the ChatGPT/OpenAI provider only; preserve your custom endpoint/auth and change its supports_websockets setting manually.");
    provider = mode === "http" ? "openai-http" : "openai-websocket";
    const prefix = ["model_providers", provider];
    const defaults = { name: mode === "http" ? "OpenAI HTTP" : "OpenAI WebSocket", base_url: "https://chatgpt.com/backend-api/codex", wire_api: "responses", requires_openai_auth: true };
    for (const [key, value] of Object.entries(defaults)) {
      const existing = readTomlField(after, [...prefix, key]);
      if (existing !== undefined && key !== "name" && existing !== value) throw new Error("Existing named provider has a different endpoint/auth configuration; refusing to replace it.");
      if (existing === undefined) after = setTomlField(after, [...prefix, key], value);
    }
    after = setTomlField(after, [...prefix, "supports_websockets"], mode === "websocket");
    after = setTomlField(after, ["model_provider"], provider);
  }
  const enabled = readTomlField(after, ["model_providers", provider, "supports_websockets"]);
  return { file, provider: /^[a-z0-9_-]{1,64}$/i.test(provider) ? provider : "custom", transport: enabled === false ? "http" : enabled === true ? "websocket" : "default", restartRequired: before !== after, ...apply(home, [{ file, before, after }], dryRun) };
}

// Function hooks use this host helper because their sandbox has no Node imports.
if (process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const action = process.argv[2];
  if (action === "dispatch-status") process.stdout.write(JSON.stringify({ dispatch: dispatchPreference(), nativeUnavailable: readNativeUnavailable() }) + "\n");
  else if (action === "native-unavailable") nativeAvailability(false, process.env,
    process.argv[3] === undefined ? undefined : Number(process.argv[3]));
}
