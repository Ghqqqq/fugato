import fs from "node:fs";
import path from "node:path";
import { randomBytes, randomUUID, createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { AcpClient } from "./acp-client.mjs";
import { agentMessageActivity, itemActivity, planActivity, snippet } from "./activity.mjs";
import { executableOnPath } from "./process.mjs";
import { resolveIsolatedCodexHome } from "./codex-home.mjs";
import { parseStructuredReport, redactCommandCredentials, redactDenialCredentials, redactReportText } from "./worker-report.mjs";
import { acquireConcurrency } from "./concurrency.mjs";
import { ASK_PARENT, PARENT_BRIDGE_ENV, PARENT_BRIDGE_SERVER, admitTurnSubmission, recordTurnBudgetEnd } from "./job-runtime.mjs";
import { readJobFile, resolveJobFile, tryAcquirePidLock, updateJob } from "./state.mjs";
import { WORKSPACE_EXEC_CWD_ENV, WORKSPACE_READ_TOOLS, WORKSPACE_READ_TOOL_NAMES } from "./workspace-read-tools.mjs";
import { approvalArtifactDir, stageApprovalArtifact, verifyApprovalArtifact } from "./approval-artifacts.mjs";
import { classifyCommand } from "./command-classify.mjs";
import { ACTION_APPROVAL_OPTIONS, actionApprovalOptions } from "./server-requests.mjs";
import { drainGeminiNotes, finalizeUnconsumedGeminiNotes, queueGeminiNote } from "./steering.mjs";
import { WORKSPACE_WRITE_TOOLS, WORKSPACE_WRITE_TOOL_NAMES } from "./workspace-write-tools.mjs";
import { evaluateCommand, evaluatePath } from "./acp-policy.mjs";

const manifest = JSON.parse(fs.readFileSync(new URL("../../.claude-plugin/plugin.json", import.meta.url), "utf8"));
export const ANTIGRAVITY_DEFAULT_MODEL = "gemini-4-neon";
export const ANTIGRAVITY_DEFAULT_EFFORT = "xhigh";
const LOGIN_HELP = "Run `agy acp --login` (or an interactive `agy` session) to sign in, then retry.";
const cancelledOutcome = () => ({ outcome: { outcome: "cancelled" } });
const notStarted = error => Object.assign(error, { turnStatus: "notStarted", turnEnded: true });
const binary = (env = process.env) => env.FUGATO_ANTIGRAVITY_BIN || "agy";
const INSTALL_HELP = "Install Antigravity CLI, check `agy acp --help`, or set FUGATO_ANTIGRAVITY_BIN to its executable path.";
// ACP's default mode asks about edits and commands. Inline display covers up to
// 16 KiB raw UTF-8; larger operations stage exact review artifacts under 2 KiB cards.
const MAX_APPROVAL_BYTES = 16 * 1024;
const MAX_STAGED_CARD_BYTES = 2 * 1024;
const UNSAFE_ARTIFACT_PATH = /[\p{Cf}\u0000-\u001f\u007f-\u009f\u2028\u2029]/u;
const MAX_UNSUPPORTED_BLOCKERS = 8;
const changedOperation = { code: "operation-changed-before-approval", message: "Antigravity's operation changed or its arguments disagree." };

function denyPermission(options) {
  const deny = Array.isArray(options) && options.find(value => value?.kind === "reject_once" && typeof value.optionId === "string");
  return deny ? { outcome: { outcome: "selected", optionId: deny.optionId } } : cancelledOutcome();
}

export function resolveAntigravityExecutable(cwd, env = process.env) {
  const command = binary(env);
  if (process.platform === "win32") {
    const name = /[\\/]/.test(command) ? path.win32.resolve(cwd, command) : command;
    return executableOnPath(name, env);
  }
  if (!command.includes("/")) return executableOnPath(command, env);
  const executable = path.isAbsolute(command) ? command : path.resolve(cwd, command);
  try {
    fs.accessSync(executable, fs.constants.X_OK);
    return fs.statSync(executable).isFile() ? executable : null;
  } catch { return null; }
}

export function ensureAntigravityAvailable(cwd) {
  const executable = resolveAntigravityExecutable(cwd);
  if (!executable) throw notStarted(new Error(`Antigravity executable '${binary()}' was not found or is not executable. ${INSTALL_HELP} ${LOGIN_HELP}`));
  return executable;
}

export function launchExecutable(cwd, options) {
  if (options.executable == null) return ensureAntigravityAvailable(options.requestCwd ?? cwd);
  if (!path.isAbsolute(options.executable)) throw notStarted(new Error("The supplied Antigravity executable must be an absolute path."));
  return options.executable;
}

function report(options, message, phase = null, extra = {}) {
  try { options.onProgress?.({ message, phase, ...extra }); }
  catch { /* Diagnostics cannot disable cancellation or lose a completed turn. */ }
}

function authenticationError(error) {
  if (error.rpcCode === -32000 || /authentication required/i.test(error.message)) {
    error.message = `Antigravity authentication is required. ${LOGIN_HELP}`;
  }
  return error;
}

export async function initialize(client, signal = null) {
  const result = await client.request("initialize", {
    protocolVersion: 1,
    // agy owns its tools. An empty capability set does not restrict its file or
    // terminal access, and must never be represented as a sandbox guarantee.
    clientCapabilities: {},
    clientInfo: { name: "fugato", title: "Fugato", version: manifest.version }
  }, { signal }).catch(error => {
    if (!signal?.aborted) error.message += ` ${INSTALL_HELP} ${LOGIN_HELP}`;
    throw error;
  });
  if (result?.protocolVersion !== 1) throw new Error(`Antigravity negotiated unsupported ACP version ${result?.protocolVersion ?? "unknown"}. Fugato supports ACP v1. ${INSTALL_HELP} ${LOGIN_HELP}`);
  return result;
}

export function supportsOrderedReplay(version) {
  const match = typeof version === "string" && /^(\d+)\.(\d+)\.(\d+)(-[\w.-]+)?(?:\+[\w.-]+)?$/.exec(version);
  if (!match) return false;
  const [, major, minor, patch, prerelease] = match;
  if (Number(major) !== 1) return Number(major) > 1;
  if (Number(minor) !== 5) return Number(minor) > 5;
  return Number(patch) > 15 || (Number(patch) === 15 && !prerelease);
}

const isGemini = model => typeof model === "string" && model.startsWith("gemini-");

export function geminiModelOption(option) {
  const options = (Array.isArray(option?.options) ? option.options : []).flatMap(choice => {
    if (!Array.isArray(choice?.options)) return isGemini(choice?.value) ? [choice] : [];
    const models = choice.options.filter(value => isGemini(value?.value));
    return models.length ? [{ ...choice, options: models }] : [];
  });
  return { ...option, currentValue: isGemini(option?.currentValue) ? option.currentValue : null, options };
}

function configValues(option) {
  return Array.isArray(option?.options) ? option.options.flatMap(value => Array.isArray(value?.options) ? value.options : [value])
    .filter(value => value && typeof value.value === "string") : [];
}
function configOption(configOptions, kind) {
  const options = Array.isArray(configOptions) ? configOptions.filter(option => option?.type === "select") : [];
  return options.find(option => option.category === kind) ?? options.find(option =>
    kind === "model" ? option.id === "model" : ["thought_level", "thinking_level", "thinkingLevel", "reasoning_effort"].includes(option.id));
}
export function configSelection(configOptions, kind) { return configOption(configOptions, kind)?.currentValue ?? null; }

export function sessionConfiguration(sessionId = null) {
  const pending = new Map();
  return {
    sessionId, options: [],
    observe(message) {
      const params = message.params;
      if (message.method !== "session/update" || params?.update?.sessionUpdate !== "config_option_update" ||
          typeof params.sessionId !== "string" || !Array.isArray(params.update.configOptions)) return;
      if (params.sessionId === this.sessionId) this.options = params.update.configOptions;
      else if (this.sessionId === null) {
        // A server may announce configuration before session/new returns its
        // handle. Keep only a bounded set until that handle binds the session.
        pending.set(params.sessionId, params.update.configOptions);
        if (pending.size > 16) pending.delete(pending.keys().next().value);
      }
    },
    accept(response, fresh = false) {
      if (fresh) {
        if (typeof response?.sessionId !== "string" || !response.sessionId) throw new Error("Antigravity did not return a session handle.");
        this.sessionId = response.sessionId;
        this.options = pending.get(this.sessionId) ?? [];
        pending.clear();
      }
      if (Array.isArray(response?.configOptions)) this.options = response.configOptions;
    }
  };
}

export async function setSelection(client, sessionId, configuration, kind, requested, isDefault, signal) {
  const selector = configOption(configuration.options, kind);
  const model = kind === "model";
  if (model && requested && !isGemini(requested)) throw new Error(`Antigravity supports only Gemini models (gemini-*). Cannot select '${requested}'.`);
  const option = model ? geminiModelOption(selector) : selector;
  if (!model && !requested) return;
  if (!option) {
    if (isDefault) return;
    throw new Error("Antigravity does not advertise a thinking level selector; leave this option unset to use its configured default.");
  }
  const values = configValues(option);
  let selected = values.find(value => value.value === requested);
  // Thinking labels may be title-cased while their IDs are opaque.
  if (!selected && !model) selected = values.find(value => String(value.name).toLowerCase() === String(requested).toLowerCase());
  if (!selected && (isDefault || !requested)) {
    if (!model || option.currentValue) return option.currentValue;
    selected = values[0];
    if (!selected) throw new Error("Antigravity did not advertise a Gemini model for this account.");
  }
  if (!selected) throw new Error(`Unsupported Antigravity ${model ? "model" : "thinking level"} '${requested}'. Available values: ${values.map(value => value.value).join(", ") || "none"}.`);
  if (option.currentValue === selected.value) return selected.value;
  await client.request("session/set_config_option", { sessionId, configId: option.id, value: selected.value }, { signal, onResponse: result => {
    if (!Array.isArray(result?.configOptions)) throw new Error("Antigravity did not return its updated session configuration.");
    if (!result.configOptions.some(value => value.id === option.id && value.currentValue === selected.value)) throw new Error("Antigravity did not acknowledge the requested session configuration.");
    configuration.accept(result);
  } });
  return selected.value;
}

export function parentBridgeToolKeys(toolName) {
  if (toolName === "ask_parent") return new Set([...Object.keys(ASK_PARENT.inputSchema.properties), "toolSummary"]);
  if (toolName === "forum_read") return new Set(["resource", "after", "thread", "limit", "toolSummary"]);
  if (toolName === "forum_post") return new Set(["kind", "body", "title", "thread", "reply_to", "label", "refs", "mentions", "toolSummary"]);
  const workspaceTool = [...WORKSPACE_READ_TOOLS, ...WORKSPACE_WRITE_TOOLS].find(tool => tool.name === toolName);
  if (workspaceTool) return new Set([...Object.keys(workspaceTool.inputSchema.properties), "toolSummary"]);
  return null;
}

function isPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === null || proto === Object.prototype;
}

function noEntries(value) {
  return value == null || (Array.isArray(value) && value.length === 0);
}

export function autoAllowedParentBridgeTool(call, bridge) {
  if (!bridge?.serverName || !call?.tool) return null;
  const tool = call.tool;
  const listed = [
    "ask_parent",
    ...(bridge.roundtable ? ["forum_read", "forum_post"] : []),
    ...(bridge.backend === "antigravity" ? [...WORKSPACE_READ_TOOL_NAMES, ...WORKSPACE_WRITE_TOOL_NAMES] : [])
  ];
  const toolName = typeof tool.name === "string"
    ? listed.find(name => tool.name === `mcp_${bridge.serverName}_${name}`)
    : null;
  if (!toolName || tool.kind !== "other") return null;
  if (!noEntries(tool.locations) || !noEntries(tool.content) || call.diffs?.length) return null;
  if (!isPlainObject(tool.rawInput) || !isDeepStrictEqual(tool.rawInput, tool.args)) return null;
  const allowedKeys = parentBridgeToolKeys(toolName);
  if (!Object.keys(tool.rawInput).every(key => allowedKeys.has(key))) return null;
  return toolName;
}

function parentBridgeServers(cwd, options) {
  const bridge = options.parentBridge;
  if (!bridge) return { serverName: null, backend: null, roundtable: false, servers: [] };
  const threadId = options.resumeThreadId ?? bridge.threadId;
  const jobId = options.jobId ?? bridge.jobId;
  if (!threadId && !jobId) throw new Error("Antigravity parent bridge requires a Fugato job or session handle.");
  const executionCwd = path.resolve(options.executionCwd ?? cwd);
  const serverName = `${PARENT_BRIDGE_SERVER}_${randomBytes(6).toString("hex")}`;
  const env = { [PARENT_BRIDGE_ENV.cwd]: bridge.cwd ?? cwd, CODEX_COMPANION_BRIDGE_BACKEND: "antigravity",
    [WORKSPACE_EXEC_CWD_ENV]: executionCwd,
    ...(jobId ? { [PARENT_BRIDGE_ENV.jobId]: jobId } : { [PARENT_BRIDGE_ENV.threadId]: threadId }),
    CODEX_COMPANION_HOME: resolveIsolatedCodexHome(), ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}) };
  return { serverName, backend: "antigravity", roundtable: Boolean(bridge.roundtable), servers: [{ name: serverName, command: process.execPath,
    args: [fileURLToPath(new URL("../parent-bridge-mcp.mjs", import.meta.url))],
    env: Object.entries(env).map(([name, value]) => ({ name, value: String(value) })) }] };
}

export const GEMINI_WORKSPACE_GUIDANCE =
  "Read files with read_file, and use workspace_list, workspace_grep and workspace_git_read instead of shell commands for directory listing, code search and git inspection. Edit files with workspace_edit (it changes exactly one match unless you set replace_all or expected_occurrences) and create or overwrite files with workspace_write instead of the built-in edit_file and write_file. These workspace tools stay inside the job execution directory and run without approval. The parent reviews permitted built-in edits and shell commands unless a matching job grant covers the command. Write only inside the job execution directory: if the brief asks you to save a report or notes anywhere else, put that content in your final answer instead. Outside the job execution directory, never read or write Claude, Codex, Gemini or Fugato state (~/.claude, ~/.codex, ~/.gemini). If Fugato resumes you after a denial, follow its guidance.";
export const GEMINI_ROUNDTABLE_GUIDANCE =
  "Other members' worktrees are outside your access. Read their work only through forum_read and the references they post.";

// Fugato's fail-closed boundary gate for tool calls agy submits through
// session/request_permission. Passing it is not approval: an allowed built-in
// call still parks for the parent unless the bridge or a job grant allows it.
const normalizedKey = key => String(key).toLowerCase().replace(/[^a-z0-9]/g, "");
const POLICY_PATH_KEYS = new Set(["path", "paths", "absolutepath", "file", "files", "filepath", "filepaths", "filename", "targetfile",
  "directory", "directorypath", "dir", "dirpath", "searchpath", "searchdirectory", "source", "sourcepath", "destination",
  "destinationpath", "targetpath", "from", "to", "uri", "uris", "root", "location", "locations", "outputpath", "inputpath"]);
// ACP tools may qualify a path field (targetPath, cache_file_path, etc.).
const PATH_FIELD_SUFFIX = /(?:^|[^a-z0-9])(?:paths?|files?|filenames?|director(?:y|ies)|dirs?|uris?|locations?)$/i;
const PLURAL_PATH_KEYS = new Set(["paths", "files", "filepaths", "uris", "locations"]);
const PLURAL_PATH_SUFFIX = /(?:^|[^a-z0-9])(?:paths|files|filenames|directories|dirs|uris|locations)$/i;
const EXEC_INPUT_PATH = /^(?:input|source)(?:(?:file|dir)?paths?|files?|filenames?|director(?:y|ies)|dirs?|uris?)?$/;
// Only collected path fields reach this check. A read tool's target file is
// an input, but a declared output or destination is always a write.
const OUTPUT_PATH = /^(?:output|destination|to$)/;
const POLICY_CWD_KEYS = new Set(["cwd", "workingdirectory", "workdir"]);
const POLICY_COMMAND_KEYS = new Set(["commandline", "command", "cmd", "script", "shellcommand"]);
const splitCamel = key => String(key).replace(/([a-z0-9])([A-Z])/g, "$1_$2");
const isPathField = (key, normalized = normalizedKey(key)) => Boolean(key)
  && !POLICY_CWD_KEYS.has(normalized) && !POLICY_COMMAND_KEYS.has(normalized)
  && (POLICY_PATH_KEYS.has(normalized) || PATH_FIELD_SUFFIX.test(splitCamel(key)));
const isPluralPathField = (key, normalized = normalizedKey(key)) =>
  PLURAL_PATH_KEYS.has(normalized) || PLURAL_PATH_SUFFIX.test(splitCamel(key));
const newPolicyFields = () => ({ paths: [], invalidPaths: [], cwds: [], commands: [], truncated: false });
const READ_KINDS = new Set(["read", "search", "fetch", "think"]);
const WRITE_KINDS = new Set(["edit", "delete", "move"]);
// Case-sensitive on purpose: a verb must end at "_", the name's end or a camelCase boundary.
const READ_NAME = /^(?:read|view|list|search|grep|find|glob|cat|fetch|Read|View|List|Search|Grep|Find|Glob|Cat|Fetch)(?:_|$|[A-Z])/;
function policyPathValue(value) {
  if (/^file:/i.test(value)) return fileURLToPath(new URL(value));
  return value;
}
// evaluatePath expands a leading ~ against the configured HOME; keep it intact.
// Never collapse ".." lexically: evaluatePath resolves each component, so a
// symlink before ".." is followed the way the filesystem follows it.
const resolvePolicyPath = (base, value) => {
  const raw = policyPathValue(value);
  if (raw === "~" || raw.startsWith("~/") || raw.startsWith("~\\")) return raw;
  return path.isAbsolute(raw) ? raw : `${base}${path.sep}${raw}`;
};
function collectPolicyFields(value, out, depth = 0, key = "") {
  if (depth > 6) { out.truncated = true; return; }
  const normalized = normalizedKey(key);
  const pathField = isPathField(key, normalized);
  // An absent value or a boolean flag (emptyFile, isDirectory) names no path.
  if (value == null || typeof value === "boolean") return;
  if (typeof value === "string") {
    if (POLICY_CWD_KEYS.has(normalized)) { if (value) out.cwds.push(value); }
    else if (POLICY_COMMAND_KEYS.has(normalized)) { if (value) out.commands.push(value); }
    else if (pathField) {
      if (value.trim()) out.paths.push({ value, key: normalized });
      else out.invalidPaths.push({ key: normalized, rawKey: key });
    }
    return;
  }
  if (Array.isArray(value)) {
    if (value.length > 256) out.truncated = true;
    if (pathField) {
      if (value.length === 0) return;
      if (!isPluralPathField(key, normalized)) {
        out.invalidPaths.push({ key: normalized, rawKey: key });
        return;
      }
      for (const item of value.slice(0, 256)) {
        if (typeof item === "string" && item.trim()) out.paths.push({ value: item, key: normalized });
        else out.invalidPaths.push({ key: normalized, rawKey: key });
      }
      return;
    }
    for (const item of value.slice(0, 256)) collectPolicyFields(item, out, depth + 1, key);
    return;
  }
  if (typeof value === "object") {
    if (pathField) {
      out.invalidPaths.push({ key: normalized, rawKey: key });
      return;
    }
    const entries = Object.entries(value);
    if (entries.length > 256) out.truncated = true;
    for (const [childKey, child] of entries.slice(0, 256)) collectPolicyFields(child, out, depth + 1, childKey);
    return;
  }
  // A number under a singular path key may be coerced into a file name; a
  // plural key's number is a count (maxFiles).
  if (pathField && !isPluralPathField(key, normalized)) out.invalidPaths.push({ key: normalized, rawKey: key });
}
const policyTarget = value => { const text = redactDenialCredentials(String(value)); return text.length > 200 ? `${text.slice(0, 199)}…` : text; };
// Returns null when the call passes, a denial ({ tool, code, reason, target? }),
// or for writes outside the worktree that touch nothing protected a park
// verdict ({ park: true, code: "outside_workspace", targets }) that the parent
// reviews with an OUTSIDE WORKSPACE warning.
/** @typedef {{ tool: string, code: string, reason: string, target?: string, park?: boolean, targets?: string[], targetsOmitted?: number, allTargets?: string[] }} PolicyVerdict */
/** @param {any} tool @param {string | null | undefined} executionCwd @param {NodeJS.ProcessEnv} [env] @returns {PolicyVerdict | null} */
export function acpPolicyDenial(tool, executionCwd, env = process.env) {
  const name = redactReportText(typeof tool?.name === "string" && tool.name ? tool.name : String(tool?.kind ?? "tool"));
  const deny = (code, reason, target = null) => ({ tool: name, code, reason: redactReportText(reason), ...(target ? { target: policyTarget(target) } : {}) });
  if (!tool || typeof tool !== "object") return null;
  if (!executionCwd) return deny("invalid_execution_cwd", "No job execution directory is known for this request.");
  try {
    const fields = newPolicyFields();
    if (typeof tool.rawInput === "string") fields.commands.push(tool.rawInput);
    else collectPolicyFields(tool.rawInput, fields);
    if (typeof tool.args === "string") fields.commands.push(tool.args);
    else if (!isDeepStrictEqual(tool.args, tool.rawInput)) collectPolicyFields(tool.args, fields);
    for (const location of Array.isArray(tool.locations) ? tool.locations : []) {
      if (typeof location?.path === "string" && location.path.trim()) fields.paths.push({ value: location.path, key: "location" });
      else fields.invalidPaths.push({ key: "location", rawKey: "locations" });
    }
    const diffs = Array.isArray(tool.content) ? tool.content.filter(block => block?.type === "diff") : [];
    for (const block of diffs) {
      if (typeof block.path === "string" && block.path.trim()) fields.paths.push({ value: block.path, key: "destinationpath" });
      else fields.invalidPaths.push({ key: "destinationpath", rawKey: "content" });
    }
    // Every target must be checked; an input too large or deep to inspect fails closed.
    if (fields.truncated || (Array.isArray(tool.locations) && tool.locations.length > 256)) return deny("policy_error", "The request has too many or too deeply nested arguments to check.");
    if (fields.invalidPaths.length) return deny("policy_error", `Path field ${escapeApprovalControls(JSON.stringify(fields.invalidPaths[0].rawKey))} has an invalid or empty value.`);
    const execute = tool.name === "run_command" || tool.kind === "execute";
    const root = path.resolve(executionCwd);
    // A relative path is resolved against the request's own working directory.
    const cwdVerdicts = [];
    let base = root;
    for (const value of [...new Set(fields.cwds)]) {
      const candidate = resolvePolicyPath(root, value);
      const verdict = evaluatePath({ target: candidate, executionCwd: root, access: "read", env });
      if (!verdict.allowed) return deny(verdict.code, verdict.reason, candidate);
      const absolute = candidate.startsWith("~") ? `${env?.HOME || env?.USERPROFILE || process.env.HOME || ""}${candidate.slice(1)}` : candidate;
      cwdVerdicts.push(absolute);
      base = absolute;
    }
    if (execute) {
      // Commands run only inside the job's directory; outside it the text checks
      // cannot see what relative paths refer to.
      for (const candidate of cwdVerdicts) {
        const inside = evaluatePath({ target: `${candidate}${path.sep}.fugato-cwd-probe`, executionCwd: root, access: "write", env });
        if (!inside.allowed) return deny("outside_workspace", "Commands must run inside the job execution directory.", candidate);
      }
      for (const commandLine of [...new Set(fields.commands)]) {
        // Relative operands resolve from the request's own working directory.
        const verdict = evaluateCommand(commandLine, { executionCwd: root, commandCwd: base, env });
        if (!verdict.allowed) return deny(verdict.code, verdict.reason, commandLine);
      }
    }
    const readOnly = !execute && !diffs.length && !WRITE_KINDS.has(tool.kind) && (READ_KINDS.has(tool.kind) || READ_NAME.test(String(tool.name ?? "")));
    const paths = new Map();
    for (const { value, key } of fields.paths) {
      const input = execute ? EXEC_INPUT_PATH.test(key) : readOnly;
      const access = input && !OUTPUT_PATH.test(key) ? "read" : "write";
      if (paths.get(value) !== "write") paths.set(value, access);
    }
    const outside = [], allTargets = [];
    for (const [value, access] of paths) {
      const target = resolvePolicyPath(base, value);
      const verdict = evaluatePath({ target, executionCwd: root, access, env, includeCanonicalTarget: access === "write" });
      if (verdict.canonicalTarget) allTargets.push(verdict.canonicalTarget);
      if (verdict.allowed) continue;
      // Every other path is still checked: one protected path denies the call.
      if (verdict.code === "outside_workspace" && access === "write") outside.push(policyTarget(verdict.canonicalTarget));
      else return deny(verdict.code, verdict.reason, target);
    }
    if (outside.length) return { tool: name, code: "outside_workspace", park: true, targets: outside.slice(0, 3), targetsOmitted: Math.max(0, outside.length - 3), allTargets,
      reason: "Writes outside the job execution directory need the parent's approval." };
    return null;
  } catch (error) {
    return deny("policy_error", `Boundary check failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

// agy's built-in edit_file replaces every occurrence of Target. Warn on the card;
// never auto-allow, and never reject a typo outright (that would end the turn).
const MAX_EDIT_SCAN_BYTES = 4 * 1024 * 1024;
export function editAmbiguityWarning(tool, executionCwd) {
  if (!tool || tool.name !== "edit_file" || !executionCwd) return null;
  const input = isPlainObject(tool.rawInput) ? tool.rawInput : {};
  const target = typeof input.Target === "string" ? input.Target : typeof input.TargetContent === "string" ? input.TargetContent : null;
  const file = [input.Path, input.TargetFile, input.AbsolutePath, tool.locations?.[0]?.path].find(value => typeof value === "string" && value);
  if (!target || !file) return null;
  let root, absolute;
  try {
    root = fs.realpathSync.native(path.resolve(executionCwd));
    absolute = fs.realpathSync.native(path.resolve(root, policyPathValue(file)));
  } catch { return null; }
  const relative = path.relative(root, absolute);
  if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return null;
  let content;
  try {
    const stat = fs.statSync(absolute);
    if (!stat.isFile() || stat.size > MAX_EDIT_SCAN_BYTES) return null;
    content = fs.readFileSync(absolute, "utf8");
  } catch { return null; }
  let count = 0;
  for (let from = content.indexOf(target); from !== -1; from = content.indexOf(target, from + target.length)) count += 1;
  const shown = JSON.stringify(relative.length > 160 ? `…${relative.slice(-159)}` : relative);
  if (count > 1) return `AMBIGUOUS: edit_file replaces all ${count} occurrences of Target in ${shown}; prefer workspace_edit.`;
  if (count === 0) return `NO MATCH: Target was not found in ${shown}; check the text or prefer workspace_edit.`;
  return null;
}

export function promptContent(options) {
  const prompt = options.prompt?.trim() || options.defaultPrompt?.trim();
  if (!prompt) throw new Error("A prompt is required for an Antigravity run.");
  const content = [];
  // ACP v1 has no portable developer-role or outputSchema field. Forward
  // Fugato's instructions as explicit task context; its existing report parser
  // validates the final response instead of claiming server-enforced output.
  const instructions = [options.developerInstructions, options.parentBridge ? GEMINI_WORKSPACE_GUIDANCE : null,
    options.parentBridge?.roundtable ? GEMINI_ROUNDTABLE_GUIDANCE : null].filter(Boolean).join("\n\n");
  if (instructions) content.push({ type: "text", text: `[Fugato task instructions]\n${instructions}` });
  content.push({ type: "text", text: prompt });
  if (options.outputSchema) content.push({ type: "text", text: `Return the final answer as one JSON object matching this schema. Do not surround the object with prose or Markdown fences.\n${JSON.stringify(options.outputSchema)}` });
  return content;
}

// agy ends the whole turn after any rejected permission, usually before the
// worker writes anything. When every denial in a turn is one the worker can
// work around, Fugato resumes the same session once per stop with the reasons.
const MAX_DENIAL_RESUMES = 2;
const MAX_RESUME_LINES = 32;
const RESUMABLE_POLICY_CODES = new Set(["protected_home", "outside_workspace", "git_metadata_write", "forbidden_command", "unresolvable_path", "invalid_path"]);
const POLICY_GUIDANCE = {
  protected_home: "That path is inside a protected Claude, Codex, Gemini or Fugato state directory, which workers can never read or write. In a roundtable, read other members' work only through forum_read and the references they post.",
  outside_workspace: "Run commands and write files only inside the job execution directory; return any other content in your final answer.",
  git_metadata_write: "Do not write Git metadata; leave commits, branches and hooks to the parent.",
  forbidden_command: "That command is reserved for the parent (build/verify scripts, git push, publishing, credential reads). Do not retry it or a variant; list it in your final report as a step for the parent.",
  unresolvable_path: "Use an existing path inside the job execution directory.",
  invalid_path: "Use an existing path inside the job execution directory."
};
/** @param {any} blocker */
export function resumableDenial(blocker) {
  if (blocker?.kind === "acp-policy") return RESUMABLE_POLICY_CODES.has(blocker.code);
  return blocker?.kind === "acp-permission" && blocker.code === "approval_denied" && typeof blocker.guidance === "string" && Boolean(blocker.guidance);
}
/** @param {any[]} denials @param {string} executionCwd @param {any} options @param {string[]} [notes] */
function denialResumeContent(denials, executionCwd, options, notes = []) {
  const shown = denials.slice(0, MAX_RESUME_LINES);
  const lines = shown.map(value => `- ${escapeApprovalControls(JSON.stringify(String(value.tool ?? "tool")))} (${value.code})${value.target ? ` for ${escapeApprovalControls(JSON.stringify(value.target))}` : ""}: ${value.code !== "approval_denied" ? value.guidance
    : value.delivered ? `the parent said (already delivered to you during the turn; do not repeat anything you already did for it): ${value.guidance}` : `the parent said: ${value.guidance}`}`);
  if (denials.length > shown.length) lines.push(`- ${denials.length - shown.length} more denied calls with the same kinds of reasons.`);
  const text = ["[Fugato] Your turn stopped because these tool calls were denied:", ...lines,
    `Do not retry them or work around the boundary. Continue the original task without them, keep every write inside ${executionCwd}, and finish with your final report. If the task cannot be finished without them, say so in that report.`,
    ...(notes.length ? ["Messages from the parent:", ...notes.map(note => `- ${note}`)] : [])].join("\n");
  const content = [{ type: "text", text }];
  if (options.outputSchema) content.push({ type: "text", text: `Return the final answer as one JSON object matching the schema given earlier. Do not surround the object with prose or Markdown fences.\n${JSON.stringify(options.outputSchema)}` });
  return content;
}

function escapeApprovalControls(json) {
  // JSON quotes C0 controls. Also quote format controls (including bidi),
  // C1 controls and Unicode line separators so each field stays on one line.
  return json.replace(/[\p{Cf}\u007f-\u009f\u2028\u2029]/gu, char =>
    char.split("").map(unit => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`).join(""));
}

export function inputCommand(input) {
  return [input?.CommandLine, input?.command, input].find(value => typeof value === "string" && value.trim());
}

function argumentStringRefs(input) {
  const refs = new Map();
  if (typeof input === "string") {
    refs.set(input, "Arguments");
  } else if (isPlainObject(input)) {
    for (const [key, value] of Object.entries(input)) {
      if (typeof value === "string" && !refs.has(value)) {
        const ref = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) ? `Arguments.${key}` : `Arguments[${JSON.stringify(key)}]`;
        refs.set(value, ref);
      }
    }
  }
  return refs;
}

function displayOperationDetails(content, input) {
  if (!Array.isArray(content)) return content;
  const refs = argumentStringRefs(input);
  if (!refs.size) return content;
  return content.map(block => {
    if (!isPlainObject(block) || block.type !== "diff") return block;
    let changed = false;
    const next = { ...block };
    for (const field of ["oldText", "newText"]) {
      if (typeof block[field] === "string" && refs.has(block[field])) {
        next[field] = { sameAs: refs.get(block[field]) };
        changed = true;
      }
    }
    return changed ? next : block;
  });
}

function compactApprovalField(label, value, maxBytes = 256) {
  const encoded = escapeApprovalControls(JSON.stringify(value));
  if (Buffer.byteLength(encoded, "utf8") <= maxBytes) return `${label}: ${encoded}`;
  const text = String(value);
  let clipped = text.slice(0, Math.max(1, Math.floor(maxBytes / 2)));
  if (/[\uD800-\uDBFF]$/.test(clipped)) clipped = clipped.slice(0, -1);
  while (clipped.length > 1 && Buffer.byteLength(escapeApprovalControls(JSON.stringify(`${clipped}…`)), "utf8") > maxBytes) {
    clipped = clipped.slice(0, Math.floor(clipped.length / 2));
    if (/[\uD800-\uDBFF]$/.test(clipped)) clipped = clipped.slice(0, -1);
  }
  return `${label}: ${escapeApprovalControls(JSON.stringify(`${clipped}…`))}`;
}

function compactApprovalLocations(paths, maxBytes = 512) {
  if (!paths.length) return null;
  const full = escapeApprovalControls(JSON.stringify(paths));
  if (Buffer.byteLength(full, "utf8") <= maxBytes) return `Locations: ${full}`;
  const kept = [];
  for (const entry of paths) {
    const remaining = paths.length - kept.length - 1;
    const candidate = escapeApprovalControls(JSON.stringify([...kept, entry])) + (remaining > 0 ? ` (+${remaining} more)` : "");
    if (Buffer.byteLength(candidate, "utf8") > maxBytes) break;
    kept.push(entry);
  }
  if (!kept.length) return `Locations: (${paths.length} path${paths.length === 1 ? "" : "s"}; see exact operation file)`;
  const omitted = paths.length - kept.length;
  return `Locations: ${escapeApprovalControls(JSON.stringify(kept))}${omitted > 0 ? ` (+${omitted} more)` : ""}`;
}

function buildStagedApprovalCard(tool, artifact) {
  if (UNSAFE_ARTIFACT_PATH.test(artifact.path)) return null;
  const locations = [...new Set([
    ...(Array.isArray(tool.locations) ? tool.locations : []),
    ...toolDiffs(tool)
  ].map(entry => entry?.path).filter(value => typeof value === "string" && value))];
  const lines = [
    "Antigravity requests permission (staged; exceeds 16 KiB inline limit).",
    compactApprovalField("Tool call ID", tool.toolCallId, 160),
    ...(tool.name != null ? [compactApprovalField("Name", tool.name, 160)] : []),
    ...(tool.kind != null ? [compactApprovalField("Kind", tool.kind, 160)] : []),
    ...(locations.length ? [compactApprovalLocations(locations, 512)] : []),
    `Size: ${artifact.bytes} bytes`,
    `SHA-256: ${artifact.sha256}`,
    `Exact operation: ${artifact.path}`,
    "Read the exact operation file in full before answering.",
    "Allow this operation once?"
  ];
  const card = lines.join("\n");
  return Buffer.byteLength(card, "utf8") < MAX_STAGED_CARD_BYTES ? card : null;
}

export function permissionReview(tool, staging = null) {
  if (typeof tool?.toolCallId !== "string" || !tool.toolCallId.trim()) return null;
  const input = tool.rawInput;
  const fields = [["Tool call ID", tool.toolCallId], ["Name", tool.name], ["Kind", tool.kind],
    ["Agent description", tool.title], ["Locations", tool.locations], ["Arguments", input], ["Operation details", tool.content]]
    .filter(([, value]) => value != null);
  const tooLarge = { code: "operation-too-large-to-display-exactly", message: "Antigravity's operation exceeds the approval display limit." };
  try {
    if (!isDeepStrictEqual(input, tool.args)) return changedOperation;
    // Permission requires executable text in the input. A title is descriptive.
    if ((tool.kind === "execute" || tool.name === "run_command") && !inputCommand(input)) {
      return { code: "missing-command-line", message: "Antigravity requested execution without a command line." };
    }
    const hasInput = typeof input === "string" ? Boolean(input.trim()) : input != null &&
      (typeof input !== "object" || Object.keys(input).length > 0);
    const hasDiff = toolDiffs(tool).some(diff => typeof diff.oldText === "string" || typeof diff.newText === "string");
    if (!hasInput && !hasDiff) return null;
    const displayFields = fields.map(([label, value]) =>
      label === "Operation details" ? [label, displayOperationDetails(value, input)] : [label, value]);
    const lines = ["Antigravity requests permission."];
    for (const [label, value] of displayFields) {
      lines.push(`${label}: ${escapeApprovalControls(JSON.stringify(value))}`);
    }
    lines.push("Allow this operation once?");
    const question = lines.join("\n");
    if (Buffer.byteLength(question, "utf8") <= MAX_APPROVAL_BYTES) return { question, fields: structuredClone(fields) };
    if (staging?.stage === false) return { fields: structuredClone(fields) };
    if (!staging?.workspaceRoot || !staging?.jobId) return tooLarge;
    let artifact;
    try {
      const dir = approvalArtifactDir(staging.workspaceRoot, staging.jobId, staging.env);
      if (UNSAFE_ARTIFACT_PATH.test(dir)) return tooLarge;
      artifact = stageApprovalArtifact(staging.workspaceRoot, staging.jobId, question, staging.env);
    } catch { return tooLarge; }
    const card = buildStagedApprovalCard(tool, artifact);
    if (card) return { question: card, fields: structuredClone(fields), artifact };
  } catch (error) {
    // A deeply nested JSON value can exceed the serializer's stack limit.
    if (!(error instanceof RangeError)) throw error;
  }
  return tooLarge;
}

const RUN_COMMAND_GRANT_KEYS = new Set([
  "CommandLine", "command", "Cwd", "cwd", "WaitMsBeforeAsync", "NotificationTimeoutSeconds", "toolSummary"
]);

export function runCommandPrefix(call, executionCwd) {
  if (!call?.tool || !executionCwd) return null;
  const tool = call.tool;
  if (typeof tool.toolCallId !== "string" || !tool.toolCallId.trim()) return null;
  if (tool.name !== "run_command") return null;
  if (tool.kind != null && tool.kind !== "execute") return null;
  if (call.diffs?.length || toolDiffs(tool).length) return null;
  const input = tool.rawInput;
  if (!isPlainObject(input) || !isDeepStrictEqual(input, tool.args)) return null;
  if (!Object.keys(input).every(key => RUN_COMMAND_GRANT_KEYS.has(key))) return null;
  const commandLine = typeof input.CommandLine === "string" ? input.CommandLine
    : input.CommandLine === undefined && typeof input.command === "string" ? input.command : null;
  if (!commandLine) return null;
  if (typeof input.CommandLine === "string" && input.command !== undefined && input.command !== input.CommandLine) return null;
  if (input.Cwd !== undefined && input.cwd !== undefined && input.Cwd !== input.cwd) return null;
  let realExecCwd;
  try { realExecCwd = fs.realpathSync(path.resolve(executionCwd)); }
  catch { return null; }
  const rawCwd = input.Cwd ?? input.cwd;
  if (rawCwd !== undefined) {
    if (typeof rawCwd !== "string" || !rawCwd.trim()) return null;
    let realRawCwd;
    try { realRawCwd = fs.realpathSync(path.resolve(realExecCwd, rawCwd)); }
    catch { return null; }
    if (realRawCwd !== realExecCwd) return null;
  }
  const classified = classifyCommand(commandLine, { cwd: realExecCwd });
  return classified.eligible ? classified.prefix : null;
}

// The command or first path a denied call named, for the worker's resume prompt.
function denialTarget(tool) {
  if (!tool || typeof tool !== "object") return null;
  const command = inputCommand(tool.rawInput);
  if (command) return policyTarget(command);
  const fields = newPolicyFields();
  collectPolicyFields(tool.rawInput, fields);
  const first = fields.paths[0]?.value ?? (Array.isArray(tool.locations) ? tool.locations.find(location => typeof location?.path === "string" && location.path)?.path : null)
    ?? (Array.isArray(tool.content) ? tool.content.find(block => block?.type === "diff" && typeof block.path === "string" && block.path)?.path : null);
  return first ? policyTarget(first) : null;
}

// Denial blocker -> delivery ID of its queued guidance note.
const guidanceNotes = new WeakMap();

function normalizeApprovalResult(value) {
  if (value === "once") return { decision: "once" };
  if (value && typeof value === "object" && ["once", "job_grant", "deny"].includes(value.decision)) {
    const guidance = value.decision === "deny" && typeof value.guidance === "string" && value.guidance.trim()
      ? redactReportText(value.guidance.trim()) : undefined;
    return { decision: value.decision, ...(guidance ? { guidance } : {}) };
  }
  return { decision: "deny" };
}

async function permissionDecision(options, params, binding, turnSignal, requestSignal, blockers, call, bridge, workspaceRoot = null, executionCwd = workspaceRoot, jobGrants = null, onDenied = () => {}) {
  const choices = Array.isArray(params.options) ? params.options : [];
  const allow = choices.find(value => value?.kind === "allow_once" && typeof value.optionId === "string");
  const controller = new AbortController();
  const abort = () => controller.abort();
  for (const signal of [turnSignal, requestSignal]) signal?.addEventListener("abort", abort, { once: true });
  let onCancelled;
  try {
    if (turnSignal.aborted || requestSignal.aborted) {
      if (call) call.permission = "denied";
      return cancelledOutcome();
    }
    const autoAllowedTool = call && binding.turnId && allow ? autoAllowedParentBridgeTool(call, bridge) : null;
    if (autoAllowedTool) {
      if (call.permission !== "denied") call.permission = "approved";
      const message = `parent bridge tool auto-allowed: ${autoAllowedTool}`;
      report(options, message, "working", {
        activity: [{ type: "permissionAutoAllowed", lifecycle: "completed", status: "approved", tool: autoAllowedTool, text: message }]
      });
      return { outcome: { outcome: "selected", optionId: allow.optionId } };
    }
    let policy = call && binding.turnId ? acpPolicyDenial(call.tool, executionCwd, options.env ?? process.env) : null;
    let outsideWarning = null;
    if (policy?.park) {
      const quoted = value => escapeApprovalControls(JSON.stringify(String(value)));
      const listed = policy.targets.map(quoted).join(", ");
      outsideWarning = `OUTSIDE WORKSPACE: ${quoted(policy.tool)} writes outside the job directory ${quoted(executionCwd)}: ${listed}${policy.targetsOmitted ? ` and ${policy.targetsOmitted} more` : ""}. Allow only if the brief requires that location.`;
    }
    const denyByPolicy = () => {
      call.permission = "denied";
      const message = `Fugato boundary policy denied ${escapeApprovalControls(JSON.stringify(String(policy.tool)))} (${policy.code})${policy.target ? ` for ${escapeApprovalControls(JSON.stringify(policy.target))}` : ""}: ${policy.reason}`;
      const guidance = POLICY_GUIDANCE[policy.code] ?? null;
      blockers.push({ code: policy.code, message, method: "session/request_permission", kind: "acp-policy", tool: policy.tool,
        ...(policy.target ? { target: policy.target } : {}), ...(guidance ? { guidance } : {}) });
      onDenied();
      report(options, `Fugato boundary policy denied ${escapeApprovalControls(JSON.stringify(policy.tool))} (${policy.code}).`, "working", {
        activity: [{ type: "permissionAutoDenied", lifecycle: "completed", status: "denied", tool: policy.tool, code: policy.code,
          ...(policy.target ? { target: policy.target } : {}), text: message }]
      });
      return denyPermission(choices);
    };
    if (policy && !policy.park) return denyByPolicy();
    const grantPrefix = call && binding.turnId && allow && !policy ? runCommandPrefix(call, executionCwd) : null;
    if (grantPrefix && jobGrants?.has(grantPrefix)) {
      if (call.permission !== "denied") call.permission = "approved";
      const message = `job grant auto-allowed: ${grantPrefix}`;
      report(options, message, "working", {
        activity: [{ type: "permissionAutoAllowed", lifecycle: "completed", status: "approved", tool: "run_command", prefix: grantPrefix, text: message }]
      });
      return { outcome: { outcome: "selected", optionId: allow.optionId } };
    }
    let answer = { decision: "deny" };
    const staging = workspaceRoot && options.jobId ? { workspaceRoot, jobId: options.jobId, env: options.env } : null;
    let review = call && binding.turnId && allow ? permissionReview(call.tool, staging) : null;
    const editWarning = review?.question ? editAmbiguityWarning(call.tool, executionCwd) : null;
    // Keep an inline card within the inline limit; a staged card is always small.
    if (editWarning && Buffer.byteLength(`${editWarning}\n${review.question}`, "utf8") <= MAX_APPROVAL_BYTES) review = { ...review, question: `${editWarning}\n${review.question}` };
    if (outsideWarning) {
      // The parent must see the warning; without room for it the write stays denied.
      if (!review?.question || !options.onApprovalRequest || Buffer.byteLength(`${outsideWarning}\n${review.question}`, "utf8") > MAX_APPROVAL_BYTES) {
        policy = { tool: policy.tool, code: "outside_workspace", reason: "Writes outside the job execution directory are denied.", target: policy.targets[0] };
        return denyByPolicy();
      }
      review = { ...review, question: `${outsideWarning}\n${review.question}` };
    }
    if (review?.question && options.onApprovalRequest) {
      const request = { kind: "acp-permission", question: review.question,
        options: grantPrefix ? actionApprovalOptions(grantPrefix) : ACTION_APPROVAL_OPTIONS,
        binding: { ...binding }, signal: controller.signal, toolCall: call.tool };
      const rawAnswer = await Promise.race([
        Promise.resolve().then(() => options.onApprovalRequest(request)).catch(() => ({ decision: "deny" })),
        new Promise(resolve => { onCancelled = () => resolve({ decision: "deny" }); controller.signal.addEventListener("abort", onCancelled, { once: true }); })
      ]);
      answer = normalizeApprovalResult(rawAnswer);
      // Bind the answer to the displayed values and any staged artifact.
      if (!controller.signal.aborted && (!isDeepStrictEqual(permissionReview(call.tool, { stage: false })?.fields, review.fields)
          || (review.artifact && !verifyApprovalArtifact(review.artifact)))) {
        review = changedOperation;
        answer = { decision: "deny" };
      }
    }
    if (controller.signal.aborted) {
      if (call) call.permission = "denied";
      return cancelledOutcome();
    }
    if ((answer.decision === "once" || (answer.decision === "job_grant" && grantPrefix)) && allow) {
      // Recheck protected boundaries and bind outside-write approval to every
      // canonical write destination, including paths omitted from the card.
      const recheck = acpPolicyDenial(call.tool, executionCwd, options.env ?? process.env);
      if ((recheck && !recheck.park) || !isDeepStrictEqual(recheck?.allTargets, policy?.allTargets)) {
        const parked = recheck ?? policy;
        policy = recheck && !recheck.park ? recheck : { tool: parked.tool, code: "outside_workspace",
          reason: "The write destination changed before approval.", target: parked.targets?.[0] };
        return denyByPolicy();
      }
      if (answer.decision === "job_grant") jobGrants?.add(grantPrefix);
      if (call.permission !== "denied") call.permission = "approved";
      return { outcome: { outcome: "selected", optionId: allow.optionId } };
    }
    if (call) call.permission = "denied";
    const guidance = !review?.code && answer.guidance ? answer.guidance : null;
    const deniedTool = typeof call?.tool?.name === "string" && call.tool.name ? redactReportText(call.tool.name) : null;
    const deniedTarget = denialTarget(call?.tool);
    blockers.push({ code: review?.code ?? "approval_denied", message: review?.message ?? "Antigravity tool permission was denied or could not be forwarded.",
      method: "session/request_permission", kind: "acp-permission", ...(deniedTool ? { tool: deniedTool } : {}),
      ...(deniedTarget ? { target: deniedTarget } : {}), ...(guidance ? { guidance } : {}) });
    const denial = blockers[blockers.length - 1];
    onDenied();
    // Phase A: if agy continues after reject_once, the guidance reaches the worker
    // at its next parent-bridge tool result; if agy ends the turn, the blocker keeps it.
    const guidanceJob = options.jobId ?? options.parentBridge?.jobId ?? null;
    if (guidance && guidanceJob) {
      const tool = deniedTool ?? "that tool";
      const deliveryId = `denial-${randomUUID()}`;
      await queueGeminiNote(options.parentBridge?.cwd ?? workspaceRoot, guidanceJob, `The parent denied ${tool}. ${guidance}`, { source: "denial-guidance", deliveryId })
        .then(receipt => { if (receipt.status === "queued") guidanceNotes.set(denial, deliveryId); })
        .catch(() => { /* The blocker still carries the guidance. */ });
    }
    return denyPermission(choices);
  } finally {
    for (const signal of [turnSignal, requestSignal]) signal?.removeEventListener("abort", abort);
    if (onCancelled) controller.signal.removeEventListener("abort", onCancelled);
    controller.abort();
  }
}

export function observeTool(tools, update) {
  const call = tools.get(update.toolCallId) ?? { tool: {}, diffs: [], permission: null };
  const tool = { ...call.tool, ...update };
  // agy sends args as a copy of rawInput. Either field in this frame takes
  // precedence over both cached copies. Keep conflicting copies for review.
  if (Object.hasOwn(update, "rawInput") || Object.hasOwn(update, "args")) {
    tool.rawInput = Object.hasOwn(update, "rawInput") ? update.rawInput : update.args;
    tool.args = Object.hasOwn(update, "args") ? update.args : update.rawInput;
  }
  const diffs = toolDiffs(update);
  if (diffs.length) call.diffs = diffs;
  else if (call.diffs.length && ["rawInput", "args", "locations"].some(field => !isDeepStrictEqual(tool[field], call.tool[field]))) {
    call.diffs = [];
    // A partial update can also inherit the previous proposal's diff blocks.
    if (Array.isArray(tool.content)) tool.content = tool.content.filter(block => block?.type !== "diff");
  }
  call.tool = tool;
  tools.set(update.toolCallId, call);
  return call;
}

export function commandResult(tool) {
  const raw = tool.rawOutput;
  const output = typeof raw === "string" ? raw : raw?.stdout ?? raw?.text ?? null;
  const exitCode = raw?.exitCode ?? raw?.exit_code ?? null;
  const command = inputCommand(tool.rawInput) ?? (tool.kind === "execute" && typeof tool.title === "string" && tool.title.trim() ? tool.title : null);
  const cwd = tool.rawInput?.Cwd ?? tool.rawInput?.cwd;
  return { id: tool.toolCallId, type: "commandExecution", command,
    ...(typeof cwd === "string" && cwd.length <= 4096 && cwd.trim() && !cwd.includes("\0") ? { cwd } : {}),
    title: typeof tool.title === "string" ? tool.title : null,
    status: tool.status === "completed" ? "completed" : tool.status === "failed" ? "failed" : "inProgress",
    exitCode: Number.isInteger(exitCode) ? exitCode : null, aggregatedOutput: output, durationMs: null };
}

export function failedPermissionCheck(tool) {
  if (tool.status !== "failed") return false;
  const content = Array.isArray(tool.content) ? tool.content.map(block => block?.content?.text) : [];
  return [tool.rawOutput, ...content].some(text => typeof text === "string" &&
    /^(?:permission check failed\b[\s\S]*?:\s*)?user denied permission to run command\b/i.test(text));
}

export function promptUsage(raw) {
  const fields = { inputTokens: raw?.inputTokens, cachedInputTokens: raw?.cachedReadTokens,
    outputTokens: raw?.outputTokens, reasoningOutputTokens: raw?.thoughtTokens, totalTokens: raw?.totalTokens };
  const validCount = count => Number.isSafeInteger(count) && count >= 0;
  if (validCount(fields.inputTokens)) {
    for (const cached of [raw.cachedReadTokens, raw.cachedWriteTokens]) {
      if (validCount(cached)) fields.inputTokens += cached;
    }
  }
  const counts = Object.entries(fields).filter(([, count]) => validCount(count));
  return counts.length ? Object.fromEntries(counts) : null;
}

function addUsage(total, next) {
  if (!next) return total;
  if (!total) return next;
  const sum = { ...total };
  for (const [key, count] of Object.entries(next)) sum[key] = (sum[key] ?? 0) + count;
  return sum;
}

function acquireSessionAdmission(threadId) {
  const directory = path.join(resolveIsolatedCodexHome(), "duet", "antigravity-session-admission");
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const release = tryAcquirePidLock(path.join(directory, `${createHash("sha256").update(threadId).digest("hex")}.lock`));
  if (!release) throw notStarted(new Error(`Antigravity session ${threadId} already has a Fugato run in progress.`));
  return release;
}

const fileChangeKinds = new Set(["edit", "delete", "move"]);
function toolDiffs(tool) {
  return Array.isArray(tool.content) ? tool.content.filter(value => value?.type === "diff" && typeof value.path === "string" && value.path) : [];
}
export function changedPaths(tool, diffs = toolDiffs(tool)) {
  // Locations can include read dependencies. A diff identifies the changed
  // paths directly. Without one, only a file-changing kind attests to edits.
  const locations = fileChangeKinds.has(tool.kind) && Array.isArray(tool.locations) ? tool.locations : [];
  return [...new Set((diffs.length ? diffs : locations).map(value => value?.path).filter(value => typeof value === "string" && value))];
}

export function toolActivityItem(tool, diffs) {
  const status = tool.status === "in_progress" || tool.status === "pending" ? "inProgress" : tool.status;
  if (tool.kind === "execute") {
    const command = commandResult(tool);
    if (command.command !== null) return { ...command, command: redactCommandCredentials(command.command) };
  }
  if (fileChangeKinds.has(tool.kind) || diffs.length) {
    return { type: "fileChange", id: tool.toolCallId, status, changes: changedPaths(tool, diffs).map(file => {
      const diff = diffs.find(value => value.path === file);
      return { path: redactReportText(file), kind: tool.kind === "delete" ? "delete" : diff?.oldText === null ? "add" : tool.kind === "edit" || diff ? "update" : "unknown",
        ...(diff?.oldText === null && typeof diff.newText === "string" ? { content: diff.newText } : {}) };
    }) };
  }
  return { type: "dynamicToolCall", id: tool.toolCallId, status, tool: redactReportText(String(tool.name ?? tool.title ?? tool.kind ?? "Antigravity tool")) };
}

export async function listAntigravityModels(cwd, options = {}) {
  const executable = launchExecutable(cwd, options);
  const configuration = sessionConfiguration();
  const client = new AcpClient(executable, path.resolve(cwd), { onNotification: message => configuration.observe(message) });
  try {
    await initialize(client);
    await client.request("session/new", { cwd: path.resolve(cwd), mcpServers: [] }, { onResponse: response => configuration.accept(response, true) });
    const model = configOption(configuration.options, "model"), thinking = configOption(configuration.options, "thought_level");
    const supported = geminiModelOption(model);
    const models = configValues(supported);
    if (!models.length) throw new Error("Antigravity did not advertise a Gemini model for this account.");
    return { provider: "antigravity", data: models.map(option => ({ id: option.value, model: option.value,
      displayName: option.name ?? option.value, description: option.description ?? "", isDefault: option.value === model.currentValue,
      // Only the selected model's effort options have been observed. Changing
      // models can change this list, so avoid advertising invented support.
      supportedReasoningEfforts: option.value === model.currentValue ? configValues(thinking).map(value => ({ reasoningEffort: value.value, description: value.name ?? value.value })) : [],
      defaultReasoningEffort: option.value === model.currentValue ? thinking?.currentValue ?? null : null })),
      configOptions: configuration.options.map(option => option === model ? supported : option) };
  } catch (error) { throw authenticationError(error); }
  finally { await client.close(); }
}

export async function runAntigravityTurn(cwd, options = {}) {
  const steeringJobId = options.jobId ?? options.parentBridge?.jobId ?? null;
  const steeringCwd = options.parentBridge?.cwd ?? cwd;
  let unconsumedSteers = [];
  let steeringFinalizeError = null;
  let steeringFinalized = false;
  const finalizeSteering = async () => {
    if (steeringFinalized || !steeringJobId) return;
    steeringFinalized = true;
    try {
      unconsumedSteers = await finalizeUnconsumedGeminiNotes(steeringCwd, steeringJobId);
    } catch (error) {
      steeringFinalizeError = error instanceof Error ? error.message : String(error);
    }
  };
  let turnReturned = false;
  try {
  const executionCwd = path.resolve(options.executionCwd ?? cwd);
  const content = promptContent(options);
  if (options.sandbox && options.sandbox !== "danger-full-access") throw notStarted(new Error("Antigravity ACP does not implement Fugato's Codex sandbox modes. Select danger-full-access explicitly; Antigravity's own permission rules still apply."));
  if (options.signal?.aborted) throw notStarted(new Error("Antigravity task interrupted before startup."));
  const executable = launchExecutable(cwd, options);
  const reservation = await acquireConcurrency({ jobFile: options.jobId ? resolveJobFile(cwd, options.jobId) : null, signal: options.signal,
    onQueued: () => { if (options.jobId) updateJob(cwd, options.jobId, () => ({ status: "queued", phase: "queued (concurrency limit)" })); report(options, "Queued (concurrency limit).", "queued (concurrency limit)"); },
    onAdmitted: () => { if (options.jobId) updateJob(cwd, options.jobId, () => ({ status: "running", phase: "starting" })); } });
  let client, releaseAdmission, parentBridge = null, submitted = false, cleanupConfirmed = false;
  let threadId = options.resumeThreadId ?? null, turnId = null;
  const configuration = sessionConfiguration(threadId);
  let capture = false, finalMessage = "", messageId = null, toolSinceChunk = false, thought = "", acpUsage = null;
  let model, effort, usage;
  let turnEnded = false, stopReason = null, failure = null, promptPromise = null, cancellationTimer = null;
  let cancelRequested = false, cancelSent = false, resolveCancelTimeout;
  const cancellationTimeout = new Promise(resolve => { resolveCancelTimeout = resolve; });
  const turnAbort = new AbortController(), tools = new Map(), blockers = /** @type {any[]} */ ([]), jobGrants = new Set();
  // Agent messages seen so far, and that count when the latest denial landed.
  let messageCount = 0, messageCountAtDenial = -1, denialResumes = 0, endedOnDenial = false;
  /** @type {{ id: string, text: string }[]} */
  let unsentNotes = [];
  let unsupportedBlockers = 0;
  const activityStarts = new Map(), activityLifecycles = new Map(), activityDescriptors = new Map();
  // Named messages can resume until the turn ends. Keep pending messages
  // in last-chunk order so a resumed final report follows intervening prose.
  const messages = new Map();
  const publishMessage = text => {
    if (!text) return;
    // Redact the fields individually so a credential cannot turn a structured
    // message into a JSON fragment that exposes otherwise hidden fields.
    const structured = text.trimStart().startsWith("{") && parseStructuredReport(text);
    const display = structured ? JSON.stringify({ status: structured.status, summary: redactReportText(structured.summary),
      ...(structured.question ? { question: redactReportText(structured.question) } : {}) }) : redactReportText(text);
    const activity = agentMessageActivity(display, "antigravity");
    report(options, "Antigravity message captured.", "working", { activity });
  };
  const publishAnonymous = () => {
    if (typeof messageId === "symbol" && messages.size === 1) {
      publishMessage(messages.get(messageId));
      messages.delete(messageId);
    }
  };
  const persist = patch => { if (options.jobId) updateJob(cwd, options.jobId, () => patch); };
  const abort = () => {
    cancelRequested = true;
    turnAbort.abort();
    if (!submitted || turnEnded || !threadId || !client) return;
    cancelSent = true;
    try {
      client.cancelPermissionRequests(threadId);
      client.notify("session/cancel", { sessionId: threadId });
    } catch { /* Cleanup still runs if the pipe closed. */ }
    if (!cancellationTimer) cancellationTimer = setTimeout(() => resolveCancelTimeout({ cancelledWithoutAck: true }), options.cancelTimeoutMs ?? 2000);
  };
  try {
    if (threadId) {
      releaseAdmission = acquireSessionAdmission(threadId);
    }
    client = new AcpClient(executable, executionCwd, {
      timeoutMs: options.connectTimeoutMs ?? 30000,
      onRequest: (message, signal) => {
        if (message.method === "session/request_permission") {
          const params = message.params ?? {}, partial = params.toolCall;
          if (!capture) return denyPermission(params.options);
          // ACP permits ToolCallUpdate here, including only toolCallId. Merge
          // with this session's observed call so approval shows its real scope.
          const call = params.sessionId === threadId && typeof partial?.toolCallId === "string" ? observeTool(tools, partial) : null;
          let denied = false;
          return permissionDecision(options, params, { threadId, turnId }, turnAbort.signal, signal, blockers, call, parentBridge, cwd, executionCwd, jobGrants, () => { denied = true; })
            .then(result => {
              // Only a request that recorded its own denial moves the marker,
              // when its reply is sent; approvals and cancellations never do.
              if (denied) messageCountAtDenial = messageCount;
              return result;
            });
        }
        if (unsupportedBlockers < MAX_UNSUPPORTED_BLOCKERS) {
          const method = `unrecognized:${createHash("sha256").update(message.method).digest("hex").slice(0, 16)}`;
          blockers.push({ code: "approval_unsupported", message: "Antigravity requested an unsupported client method.", method });
          unsupportedBlockers++;
        }
        throw Object.assign(new Error("Method not found"), { rpcCode: -32601 });
      },
      onNotification: message => {
        configuration.observe(message);
        if (message.method !== "session/update" || message.params?.sessionId !== threadId) return;
        const update = message.params.update;
        if (!update || typeof update.sessionUpdate !== "string") return;
        if (!capture) return; // agy 1.5.15+ finishes history replay before the load reply.
        switch (update.sessionUpdate) {
          case "agent_message_chunk": {
            if (update.content?.type !== "text" || typeof update.content.text !== "string" || !update.content.text) break;
            messageCount++;
            const id = update.messageId ?? (toolSinceChunk || messageId == null ? Symbol() : messageId);
            if (!messages.has(id)) report(options, "Antigravity response received.", "working");
            if (id !== messageId) publishAnonymous();
            messageId = id;
            toolSinceChunk = false;
            finalMessage = (messages.get(id) ?? "") + update.content.text;
            messages.delete(id);
            messages.set(id, finalMessage);
            break;
          }
          case "agent_thought_chunk":
            if (update.content?.type === "text" && typeof update.content.text === "string") thought += update.content.text;
            break;
          case "tool_call":
          case "tool_call_update":
            if (typeof update.toolCallId !== "string") break;
            {
            const { tool, diffs } = observeTool(tools, update);
            const lifecycle = ["completed", "failed", "cancelled"].includes(tool.status) ? "completed" : "started";
            if (activityLifecycles.get(tool.toolCallId) === lifecycle || activityLifecycles.get(tool.toolCallId) === "completed") break;
            activityLifecycles.set(tool.toolCallId, lifecycle);
            toolSinceChunk = true;
            publishAnonymous();
            let item = toolActivityItem(tool, diffs);
            const descriptor = activityDescriptors.get(tool.toolCallId);
            // Keep a metadata-only start paired with its completion even if
            // later updates add a command. The full result retains that data.
            if (descriptor?.type === "dynamicToolCall") item = { ...descriptor, status: item.status };
            activityDescriptors.set(tool.toolCallId, item);
            const activity = itemActivity(item, lifecycle, activityStarts, tool.toolCallId);
            const redactTitle = tool.kind === "execute" ? redactCommandCredentials : redactReportText;
            report(options, "Antigravity tool activity recorded.", "working", {
              item: { type: item.type, summary: "Antigravity tool", lifecycle, callId: tool.toolCallId, title: snippet(redactTitle(String(tool.title ?? tool.name ?? tool.kind ?? "Tool")), 160) }, activity
            });
            }
            break;
          case "plan": report(options, "Antigravity plan updated.", "planning", { activity: planActivity((Array.isArray(update.entries) ? update.entries : [])
            .map(entry => ({ step: redactReportText(entry.content), status: entry.status === "in_progress" ? "inProgress" : entry.status }))) }); break;
          case "usage_update": acpUsage = { used: update.used, size: update.size, ...(update.cost ? { cost: update.cost } : {}) }; break;
        }
      }
    });
    persist({ acpProcessPid: client.pid, acpProcessGroup: true, acpProcessExited: false });
    options.signal?.addEventListener("abort", abort, { once: true });
    const initialized = await initialize(client, options.signal);
    parentBridge = parentBridgeServers(cwd, options);
    const params = { cwd: executionCwd, mcpServers: parentBridge.servers };
    if (threadId) {
      if (initialized.agentCapabilities?.loadSession !== true) throw new Error("This Antigravity runtime does not support loading sessions; start a new task instead of continuing this one.");
      const version = initialized.agentInfo?.version;
      if (!supportsOrderedReplay(version)) throw new Error(`Antigravity continuation requires agy 1.5.15 or newer to finish history replay before a new turn. The server reported version ${version ?? "unknown"}.`);
      await client.request("session/load", { ...params, sessionId: threadId }, { signal: options.signal, onResponse: response => configuration.accept(response) });
    } else {
      await client.request("session/new", params, { signal: options.signal, onResponse: response => {
        configuration.accept(response, true);
        threadId = configuration.sessionId;
      } });
      // A fresh run must guard its session too: an explicit continuation can
      // arrive as soon as its first live handle is published.
      releaseAdmission = acquireSessionAdmission(threadId);
    }
    const selectedModel = await setSelection(client, threadId, configuration, "model", options.model, options.modelDefault, options.signal);
    await setSelection(client, threadId, configuration, "thought_level", options.effort, options.effortDefault, options.signal);
    model = configSelection(configuration.options, "model");
    effort = configSelection(configuration.options, "thought_level");
    if (!isGemini(model) || selectedModel !== model) throw new Error("Antigravity did not confirm the selected Gemini model before prompt submission.");
    turnId = `acp-${randomUUID()}`;
    if (!admitTurnSubmission(cwd, options, threadId, "acp-stdio", { turnId, selectedModel: model, selectedEffort: effort })) {
      throw new Error("Antigravity task interrupted before prompt submission.");
    }
    reservation.submitted();
    submitted = true;
    const maxResumes = Number.isInteger(options.maxDenialResumes) ? Math.min(MAX_DENIAL_RESUMES, Math.max(0, options.maxDenialResumes)) : MAX_DENIAL_RESUMES;
    let prompt = content, resumeCount = 0;
    for (;;) {
      const promptStart = blockers.length;
      finalMessage = "";
      capture = true;
      promptPromise = client.request("session/prompt", { sessionId: threadId, prompt }, {
        timeoutMs: 0, onResponseFrame: () => { capture = false; }
      });
      // Both outcomes are wrapped immediately so a cancellation timeout cannot
      // leave a later transport rejection unhandled.
      const settled = promptPromise.then(result => ({ result }), error => ({ error }));
      const resumeNotes = unsentNotes;
      if (resumeCount) {
        // Count and announce a resume only once its prompt is submitted; a stop
        // from the progress callback then cancels that prompt normally.
        unsentNotes = [];
        denialResumes++;
        report(options, `Fugato resumed Antigravity after ${resumeCount} denied tool ${resumeCount === 1 ? "call" : "calls"} (${denialResumes}/${maxResumes}).`, "working");
      } else report(options, `Antigravity session ready (${threadId}).`, "starting", { threadId, turnId });
      const outcome = await Promise.race([settled, cancellationTimeout]);
      if (outcome.cancelledWithoutAck) {
        failure = new Error("Antigravity did not acknowledge cancellation; its owned process was stopped.");
        break;
      }
      if (outcome.error) {
        failure = authenticationError(outcome.error);
        turnEnded = outcome.error.code === "ACP_RPC_ERROR";
        if (resumeCount) {
          // Rejected prompts did not consume their steers. Transport loss
          // retains the existing uncertain-delivery accounting.
          unsentNotes = resumeNotes;
          if (!turnEnded) denialResumes--;
        }
        break;
      }
      stopReason = outcome.result?.stopReason;
      usage = addUsage(usage, promptUsage(outcome.result?.usage));
      if (!["end_turn", "max_tokens", "max_turn_requests", "refusal", "cancelled"].includes(stopReason)) {
        failure = new Error(`Antigravity returned an invalid stop reason: ${String(stopReason)}.`);
        break;
      }
      turnEnded = true;
      if (stopReason === "refusal") blockers.push({ code: "agent_refusal", message: "Antigravity refused to continue the task." });
      if (["max_tokens", "max_turn_requests"].includes(stopReason)) blockers.push({ code: "agent_limit", message: `Antigravity stopped because of ${stopReason}.` });
      const fresh = blockers.slice(promptStart);
      // agy stops a turn after a rejected call, usually without a word. Only a
      // turn that produced no agent message after its last denial is resumed.
      endedOnDenial = stopReason === "end_turn" && fresh.length > 0 && fresh.every(resumableDenial) && messageCount === messageCountAtDenial;
      if (!endedOnDenial || denialResumes >= maxResumes || cancelRequested || options.signal?.aborted) break;
      let drained = [], drainedOk = false;
      try {
        drained = await drainGeminiNotes(steeringCwd, steeringJobId, { turnId });
        drainedOk = true;
      } catch { /* Undrained notes are reported as unconsumed at turn end. */ }
      const notes = drained.filter(note => note.source !== "denial-guidance");
      // Chair steers drained here are reported as unconsumed unless the resume is sent.
      unsentNotes = notes.map(note => ({ id: note.id, text: note.text }));
      // Start the resumed answer as a new message; earlier prose stays activity.
      // Publishing can run a progress callback, so it precedes the stop check.
      for (const text of messages.values()) publishMessage(text);
      messages.clear();
      messageId = null;
      toolSinceChunk = false;
      // Guidance whose note a successful drain no longer found already reached the worker.
      const queuedGuidance = new Set(drained.filter(note => note.source === "denial-guidance").map(note => note.id));
      const reasons = fresh.map(value => ({ tool: value.tool, code: value.code, target: value.target, guidance: value.guidance,
        delivered: drainedOk && guidanceNotes.has(value) && !queuedGuidance.has(guidanceNotes.get(value)) }));
      prompt = denialResumeContent(reasons, executionCwd, options, notes.map(note => note.text));
      if (!admitTurnSubmission(steeringCwd, { jobId: steeringJobId, signal: options.signal }, threadId, "acp-stdio", { turnId }, true)) {
        cancelRequested = true;
        break;
      }
      resumeCount = fresh.length;
      turnEnded = false;
      stopReason = null;
    }
  } catch (error) {
    failure = authenticationError(error);
    if (!submitted) throw notStarted(failure);
  } finally {
    // A denial may lead to another prompt on the same turn. Only the last
    // accepted response ends accounting, before progress and ACP teardown.
    if (turnEnded) {
      try { recordTurnBudgetEnd(options.signal, threadId, turnId); }
      catch { /* The companion retries final accounting after cleanup. */ }
    }
    capture = false; turnAbort.abort();
    for (const text of messages.values()) publishMessage(text);
    clearTimeout(cancellationTimer);
    options.signal?.removeEventListener("abort", abort);
    try {
      if (client) {
        const { exited, treeConfirmed, error: closeError } = await client.close();
        const treeUnconfirmed = treeConfirmed === false || closeError?.code === "ACP_TREE_UNCONFIRMED";
        cleanupConfirmed = exited && !treeUnconfirmed;
        if (cleanupConfirmed) persist({ acpProcessExited: true });
        else if (submitted && treeUnconfirmed) {
          persist({ acpTreeCleanupUnconfirmed: true });
          blockers.push({
            code: "acp_tree_unconfirmed",
            message: closeError?.message || "Could not confirm Antigravity ACP process tree cleanup."
          });
        }
      }
    } finally {
      releaseAdmission?.();
      // Unlike the shared Codex broker, each ACP process belongs to this run.
      // Confirmed process cleanup releases its slot even without a cancel ACK.
      if (!submitted || cleanupConfirmed) reservation.release();
    }
  }
  const fileChanges = [], commandExecutions = [];
  // Proposed diffs can accompany pending or denied operations. Only completed
  // tool events confirm edits; workspace snapshots detect any partial writes
  // from failed operations independently.
  for (const { tool, diffs, permission } of tools.values()) {
    if (tool.status === "completed" && (fileChangeKinds.has(tool.kind) || diffs.length)) {
      const otherContent = Array.isArray(tool.content) ? tool.content.filter(block => block?.type !== "diff") : [];
      fileChanges.push(diffs.length ? { ...tool, content: [...diffs, ...otherContent] } : tool);
    }
    if (tool.kind !== "execute" || permission === "denied") continue;
    if (permission !== "approved" && failedPermissionCheck(tool)) {
      blockers.push({ code: "approval_denied", message: "Antigravity denied permission to run the command.", method: "session/request_permission", kind: "acp-permission" });
    } else commandExecutions.push(commandResult(tool));
  }
  let bridgeTouchedFiles = [];
  if (steeringJobId) {
    try {
      const stored = readJobFile(resolveJobFile(steeringCwd, steeringJobId));
      if (Array.isArray(stored.bridgeTouchedFiles)) bridgeTouchedFiles = stored.bridgeTouchedFiles.filter(value => typeof value === "string" && value).map(value => path.resolve(executionCwd, value));
    } catch { /* A missing job record has no bridge edits to merge. */ }
  }
  const touchedFiles = [...new Set([...fileChanges.flatMap(tool => changedPaths(tool)), ...bridgeTouchedFiles])];
  await finalizeSteering();
  if (unsentNotes.length) unconsumedSteers = [...unsentNotes, ...unconsumedSteers];
  let steeringNotice = null;
  if (steeringFinalizeError) {
    steeringNotice = `Could not finalize Gemini steering inbox at turn end (${steeringFinalizeError}); queued steering messages may be unconsumed—inspect steering state before resending.`;
    blockers.push({ code: "steering_finalize_failed", message: steeringNotice });
  }
  // A guided or policy denial the worker recovered from is soft: when the turn
  // ended cleanly with a message after the last denial and every blocker is
  // such a denial, report deniedActions instead.
  const softDenials = blockers.filter(resumableDenial);
  // A resumed prompt that ends silently has not recovered either.
  const recovered = messageCount > messageCountAtDenial;
  const deniedActions = stopReason === "end_turn" && !failure && !cancelRequested && !endedOnDenial && recovered && softDenials.length && softDenials.length === blockers.length
    ? blockers.splice(0).map(value => ({ code: value.code, guidance: value.guidance,
      ...(typeof value.tool === "string" ? { tool: value.tool } : {}), ...(typeof value.target === "string" ? { target: value.target } : {}) })) : [];
  const firstGuidance = deniedActions[0]?.guidance ? JSON.stringify(deniedActions[0].guidance.length > 160 ? `${deniedActions[0].guidance.slice(0, 159)}…` : deniedActions[0].guidance) : "";
  const resumedText = denialResumes ? ` Fugato resumed the worker ${denialResumes === 1 ? "once" : `${denialResumes} times`} with the reasons;` : "";
  const denialNotice = deniedActions.length
    ? `${deniedActions.length} denied ${deniedActions.length === 1 ? "action" : "actions"} came with guidance (${firstGuidance}${deniedActions.length > 1 ? ", …" : ""});${resumedText} the worker continued and ended its turn normally.` : null;
  const notice = [steeringNotice, denialNotice].filter(Boolean).join(" ") || null;
  const status = failure || ["cancelled", "max_tokens", "max_turn_requests"].includes(stopReason) ? 1 : 0;
  const turnStatus = stopReason === "cancelled" || cancelRequested ? "interrupted" : status ? "failed" : "completed";
  turnReturned = true;
  return { provider: "antigravity", status, threadId, turnId, finalMessage, reasoningSummary: thought ? [thought] : [],
    turn: { id: turnId, status: turnStatus, error: failure ? { message: failure.message } : null },
    turnStatus, turnEnded, stopReason, turnInterruptAttempted: cancelSent,
    ...(denialResumes ? { denialResumes } : {}),
    // Between prompts the preceding denial has already ended and there is
    // no outstanding request that needs a cancellation acknowledgement.
    interruptionConfirmed: stopReason === "cancelled" || (cancelRequested && !cancelSent && endedOnDenial && turnEnded),
    acpProcessExited: cleanupConfirmed,
    ...(blockers.some(blocker => blocker.code === "acp_tree_unconfirmed") ? { acpTreeCleanupUnconfirmed: true } : {}),
    sandbox: "danger-full-access", approvalPolicy: options.onApprovalRequest ? "antigravity-rules+parent-once" : "antigravity-rules+deny",
    model, effort, ...(usage ? { usage } : {}),
    ...(unconsumedSteers.length ? { unconsumedSteers } : {}),
    ...(notice ? { notice } : {}),
    ...(deniedActions.length ? { deniedActions } : {}),
    fileChanges, touchedFiles, commandExecutions,
    blockers, error: failure ? { message: failure.message } : null, stderr: client?.stderr ?? "", acpUsage };
  } finally {
    if (!turnReturned && steeringJobId) {
      await finalizeSteering();
      if (options.jobId && (unconsumedSteers.length || steeringFinalizeError)) {
        try {
          const errorNotice = steeringFinalizeError
            ? `Could not finalize Gemini steering inbox at turn end (${steeringFinalizeError}); queued steering messages may be unconsumed—inspect steering state before resending.`
            : null;
          updateJob(cwd, options.jobId, current => ({
            ...(unconsumedSteers.length ? { unconsumedSteers } : {}),
            ...(steeringFinalizeError ? {
              steeringFinalizeError,
              notice: [current.notice, errorNotice].filter(Boolean).join(" ")
            } : {})
          }));
        } catch { /* Job file may not exist in standalone unit tests. */ }
      }
    }
  }
}
