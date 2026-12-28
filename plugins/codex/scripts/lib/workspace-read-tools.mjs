import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { Worker, parentPort, workerData } from "node:worker_threads";
import { pathWithin } from "./permission-policy.mjs";

export const WORKSPACE_EXEC_CWD_ENV = "CODEX_COMPANION_BRIDGE_EXEC_CWD";
const GIT_TIMEOUT_MS = 10_000;
const LIST_TIMEOUT_MS = 10_000;
const GREP_MAX_BYTES = 256 * 1024;
const GIT_READ_MAX_BYTES = 64 * 1024;
const STDERR_MAX_BYTES = 16 * 1024;
const GREP_LINE_MAX_CHARS = 300;
const REV_PATTERN = /^[A-Za-z0-9._/~^@{}-]{1,100}$/;
const GIT_SAFE_FLAGS = [
  "-c", "core.fsmonitor=false",
  "-c", "core.hooksPath=/dev/null",
  "-c", "core.pager=cat",
  "-c", "diff.external=",
  "-c", "log.showSignature=false",
  "-c", "format.pretty=medium",
  "-c", "diff.submodule=short",
  "-c", "submodule.recurse=false",
  "-c", "color.ui=false",
  "--no-pager"
];
let gitAttrSourceSupported;
const emptyTreeByRoot = new Map();

export const WORKSPACE_READ_TOOLS = [
  {
    name: "workspace_list",
    description: "List files and directories inside the job execution directory without a shell. Skips .git and does not follow symlinks.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", minLength: 1, maxLength: 4096 },
        depth: { type: "integer", minimum: 1, maximum: 5 },
        limit: { type: "integer", minimum: 1, maximum: 2000 }
      },
      additionalProperties: false
    },
    annotations: { title: "List workspace files", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  },
  {
    name: "workspace_grep",
    description: "Search workspace text files with git grep without a shell. Skips binary files and caps output at 256 KiB.",
    inputSchema: {
      type: "object",
      required: ["pattern"],
      properties: {
        pattern: { type: "string", minLength: 1, maxLength: 500 },
        path: { type: "string", minLength: 1, maxLength: 4096 },
        glob: { type: "string", minLength: 1, maxLength: 200 },
        ignore_case: { type: "boolean" },
        fixed: { type: "boolean" },
        max_results: { type: "integer", minimum: 1, maximum: 500 }
      },
      additionalProperties: false
    },
    annotations: { title: "Search workspace files", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  },
  {
    name: "workspace_git_read",
    description: "Run read-only git status, log, diff or show inside the job execution directory without a shell. Output is capped at 64 KiB.",
    inputSchema: {
      type: "object",
      required: ["op"],
      properties: {
        op: { type: "string", enum: ["status", "log", "diff", "show"] },
        path: { type: "string", minLength: 1, maxLength: 4096 },
        rev: { type: "string", minLength: 1, maxLength: 100 },
        base: { type: "string", minLength: 1, maxLength: 100 },
        staged: { type: "boolean" },
        max_count: { type: "integer", minimum: 1, maximum: 50 }
      },
      additionalProperties: false
    },
    annotations: { title: "Read workspace git state", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  }
];

export const WORKSPACE_READ_TOOL_NAMES = Object.freeze(WORKSPACE_READ_TOOLS.map(tool => tool.name));

export class WorkspaceToolError extends Error {
  constructor(message) {
    super(message);
    this.name = "WorkspaceToolError";
  }
}

// The bridge binds one execution directory at startup and passes its canonical
// name to subsequent calls. Never bind that name to a different directory.
const boundRoots = new Map();

export function directoryIdentity(directory) {
  const stat = fs.lstatSync(directory, { bigint: true });
  if (!stat.isDirectory()) throw new WorkspaceToolError("Workspace directory changed or became a symlink.");
  return { directory, dev: stat.dev, ino: stat.ino };
}

export function verifyDirectoryIdentity({ directory, dev, ino }) {
  const stat = fs.lstatSync(directory, { bigint: true, throwIfNoEntry: false });
  if (!stat?.isDirectory() || stat.dev !== dev || stat.ino !== ino) {
    throw new WorkspaceToolError("Workspace directory identity changed during the operation.");
  }
}

export function verifyWorkspaceDirectories(parents) {
  parents.forEach(verifyDirectoryIdentity);
  const real = fs.realpathSync.native(parents.at(-1).directory);
  if (!pathWithin(parents[0].directory, real)) throw new WorkspaceToolError("Workspace directory resolves outside the bound root.");
}

export function resolveWorkspaceExecRoot(rawExecCwd) {
  if (typeof rawExecCwd !== "string" || !rawExecCwd || rawExecCwd.includes("\0") || !path.isAbsolute(rawExecCwd)) {
    return null;
  }
  try {
    const real = fs.realpathSync.native(rawExecCwd);
    if (real.split(path.sep).some(isGitSegment)) return null;
    const previous = boundRoots.get(rawExecCwd) ?? boundRoots.get(real);
    if (previous) {
      if (previous.directory !== real) return null;
      verifyDirectoryIdentity(previous);
    }
    const identity = previous ?? directoryIdentity(real);
    boundRoots.set(rawExecCwd, identity);
    boundRoots.set(real, identity);
    return real;
  } catch {
    return null;
  }
}

export function boundWorkspaceDirectory(executionRoot) {
  const root = resolveWorkspaceExecRoot(executionRoot);
  if (!root) throw new WorkspaceToolError("Workspace execution directory is unavailable or its identity changed.");
  return boundRoots.get(root);
}

function validateInputPath(inputPath) {
  if (typeof inputPath !== "string" || !inputPath || inputPath.length > 4096 || inputPath.includes("\0")) {
    throw new WorkspaceToolError("path must be a non-empty string without NUL bytes.");
  }
  if (inputPath.split(/[\\/]/).includes("..")) {
    throw new WorkspaceToolError("path must not contain '..' traversal segments.");
  }
  if (inputPath.split(/[\\/]/).some(isGitSegment)) {
    throw new WorkspaceToolError("path must not reference '.git' metadata.");
  }
}

function isGitSegment(name) {
  return name.toLowerCase() === ".git";
}

// Retain the requested names below the root, including historical Git paths.
// Canonicalize only the absolute root prefix, to allow native case aliases.
function lexicalComponents(root, inputPath) {
  validateInputPath(inputPath);
  let prefix = path.resolve(root, inputPath);
  const components = [];
  while (prefix !== root) {
    if (prefix.toLowerCase() === root.toLowerCase() && fs.realpathSync.native(prefix) === root) {
      verifyDirectoryIdentity({ ...directoryIdentity(root), directory: prefix });
      break;
    }
    const parent = path.dirname(prefix);
    if (parent === prefix) throw new WorkspaceToolError("path is outside the workspace execution directory.");
    components.unshift(path.basename(prefix));
    prefix = parent;
  }
  return components;
}

export function resolveWorkspacePath(workspaceRoot, inputPath = ".") {
  validateInputPath(inputPath);
  const candidate = path.resolve(workspaceRoot, inputPath);
  let real;
  try {
    real = fs.realpathSync.native(candidate);
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") {
      if (!pathWithin(workspaceRoot, candidate)) {
        throw new WorkspaceToolError("path is outside the workspace execution directory.");
      }
      throw new WorkspaceToolError(`path does not exist inside the workspace: ${inputPath}`);
    }
    throw new WorkspaceToolError(`path cannot be resolved: ${error?.message ?? String(error)}`);
  }
  if (!pathWithin(workspaceRoot, real)) {
    const reason = path.isAbsolute(inputPath) && !pathWithin(workspaceRoot, candidate)
      ? "absolute path is outside the workspace execution directory."
      : "path resolves outside the workspace execution directory (for example via a symlink).";
    throw new WorkspaceToolError(reason);
  }
  const relative = path.relative(workspaceRoot, real);
  if (relative.split(path.sep).some(isGitSegment)) throw new WorkspaceToolError("path resolves inside .git metadata.");
  return { real, relative: relative ? relative.split(path.sep).join("/") : "" };
}

function resolveWorkspacePathWithoutSymlinks(workspaceRoot, inputPath = ".") {
  const components = lexicalComponents(workspaceRoot, inputPath);
  let current = workspaceRoot;
  for (const component of components) {
    current = path.join(current, component);
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!stat) throw new WorkspaceToolError(`path does not exist inside the workspace: ${inputPath}`);
    if (stat.isSymbolicLink()) {
      throw new WorkspaceToolError(`Symlinks are refused for workspace reads: ${components.join("/")}`);
    }
    if (!stat.isDirectory() && current !== path.join(workspaceRoot, ...components)) {
      throw new WorkspaceToolError(`path component is not a directory: ${component}`);
    }
  }
  const relative = components.join("/");
  return { real: current, relative };
}

function assertPlainArgs(args, allowedKeys, toolName) {
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    throw new WorkspaceToolError(`Invalid ${toolName} arguments: expected an object.`);
  }
  for (const key of Object.keys(args)) {
    if (!allowedKeys.includes(key)) {
      throw new WorkspaceToolError(`Invalid ${toolName} argument: unexpected key '${key}'.`);
    }
  }
}

function validateInt(value, fallback, min, max, label) {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new WorkspaceToolError(`${label} must be an integer from ${min} to ${max}.`);
  }
  return value;
}

function validateRev(value, label) {
  if (typeof value !== "string" || !REV_PATTERN.test(value) || value.startsWith("-")) {
    throw new WorkspaceToolError(`Invalid ${label}: must be 1-100 safe ref characters and must not start with '-'.`);
  }
  return value;
}

function validateGlob(value) {
  if (typeof value !== "string" || !value || value.length > 200 || value.includes("\0")) {
    throw new WorkspaceToolError("glob must be a non-empty string up to 200 characters without NUL bytes.");
  }
  if (/^[:/\\-]/.test(value) || value.split(/[\\/]/).includes("..")) {
    throw new WorkspaceToolError("glob must be a relative pattern without '..' or pathspec magic.");
  }
  const normalized = value.startsWith("**/") ? value.slice(3) : value;
  if (!normalized || /^[:/\\-]/.test(normalized)) {
    throw new WorkspaceToolError("glob must specify a file pattern.");
  }
  return value;
}

function sanitizedGitEnv(baseEnv = process.env, attrSource = null) {
  /** @type {Record<string, string | undefined>} */
  const env = {
    ...baseEnv, GIT_OPTIONAL_LOCKS: "0", GIT_PAGER: "cat", PAGER: "cat",
    GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "", GIT_TERMINAL_PROMPT: "0", GIT_NO_REPLACE_OBJECTS: "1"
  };
  // Config discovery and the read must use the same repository and pathspec rules.
  for (const key of ["GIT_CONFIG", "GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_LITERAL_PATHSPECS",
    "GIT_GLOB_PATHSPECS", "GIT_NOGLOB_PATHSPECS", "GIT_ICASE_PATHSPECS"]) delete env[key];
  delete env.GIT_EXTERNAL_DIFF;
  delete env.GIT_DIFF_OPTS;
  if (attrSource) env.GIT_ATTR_SOURCE = attrSource;
  else delete env.GIT_ATTR_SOURCE;
  return env;
}

function supportsGitAttrSource() {
  if (gitAttrSourceSupported !== undefined) return gitAttrSourceSupported;
  try {
    const result = spawnSync("git", ["--version"], {
      env: sanitizedGitEnv(process.env),
      shell: false,
      windowsHide: true,
      encoding: "utf8",
      timeout: GIT_TIMEOUT_MS
    });
    const match = /^git version (\d+)\.(\d+)(?:\.(\d+))?/.exec(result.stdout.trim());
    gitAttrSourceSupported = Boolean(match && (Number(match[1]) > 2 || (Number(match[1]) === 2 && Number(match[2]) >= 40)));
  } catch {
    gitAttrSourceSupported = false;
  }
  return gitAttrSourceSupported;
}

async function emptyTreeForRoot(cwd, env) {
  if (!supportsGitAttrSource()) return null;
  const key = boundWorkspaceDirectory(cwd).directory;
  if (emptyTreeByRoot.has(key)) return emptyTreeByRoot.get(key);
  const format = await runGitBounded(cwd, [...GIT_SAFE_FLAGS, "rev-parse", "--show-object-format=storage"], {
    maxBytes: 64,
    env
  });
  if (format.code !== 0 || format.capped || format.timedOut) {
    emptyTreeByRoot.set(key, null);
    return null;
  }
  const algorithm = format.stdout.trim() === "sha256" ? "sha256" : "sha1";
  const emptyTree = createHash(algorithm).update("tree 0\0").digest("hex");
  emptyTreeByRoot.set(key, emptyTree);
  return emptyTree;
}

async function runGitBounded(cwd, args, { maxBytes, timeoutMs = GIT_TIMEOUT_MS, env = process.env, attrSource = false }) {
  const selectedAttrSource = attrSource ? await emptyTreeForRoot(cwd, env) : null;
  return new Promise((resolve, reject) => {
    const binding = boundWorkspaceDirectory(cwd);
    const child = spawn("git", args, {
      cwd: binding.directory,
      env: sanitizedGitEnv(env, selectedAttrSource),
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"]
    });
    const stdoutChunks = [], stderrChunks = [];
    let stdoutBytes = 0, stderrBytes = 0, capped = false, timedOut = false, settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill("SIGKILL"); } catch { /* process already exited */ }
    }, timeoutMs);
    timer.unref?.();
    child.stdout.on("data", chunk => {
      if (capped) return;
      if (stdoutBytes + chunk.length > maxBytes) {
        const remaining = maxBytes - stdoutBytes;
        if (remaining > 0) stdoutChunks.push(chunk.subarray(0, remaining));
        stdoutBytes = maxBytes;
        capped = true;
        // Drain the rest without buffering. Only the final exit status can
        // distinguish a successful truncated read from partial error output.
        return;
      }
      stdoutChunks.push(chunk);
      stdoutBytes += chunk.length;
    });
    child.stderr.on("data", chunk => {
      if (stderrBytes >= STDERR_MAX_BYTES) return;
      const slice = chunk.length > STDERR_MAX_BYTES - stderrBytes ? chunk.subarray(0, STDERR_MAX_BYTES - stderrBytes) : chunk;
      stderrChunks.push(slice);
      stderrBytes += slice.length;
    });
    child.once("error", error => finish(reject, error));
    child.once("close", (code, signal) => {
      try { verifyWorkspaceDirectories([binding]); }
      catch (error) { finish(reject, error); return; }
      let stdout = Buffer.concat(stdoutChunks).toString("utf8");
      if (capped) stdout = stdout.replace(/\ufffd+$/, "");
      const stderr = Buffer.concat(stderrChunks).toString("utf8").trim();
      finish(resolve, { code, signal, stdout, stderr, capped, timedOut });
    });
  });
}

async function isInsideGitWorkTree(workspaceRoot) {
  const res = await runGitBounded(workspaceRoot, [...GIT_SAFE_FLAGS, "rev-parse", "--is-inside-work-tree"], { maxBytes: 1024 });
  return res.code === 0 && !res.capped && !res.timedOut && res.stdout.trim() === "true";
}

// Filters are named by configuration, so there is no single -c switch for
// all of them. Read only key names (including included config), fail closed
// on incomplete output and override each helper in the actual Git command.
async function gitReadFlags(cwd) {
  const res = await runGitBounded(cwd, [...GIT_SAFE_FLAGS, "config", "--includes", "--null",
    "--name-only", "--get-regexp", "^filter\\..*\\.(clean|smudge|process|required)$"], { maxBytes: GIT_READ_MAX_BYTES });
  if (res.capped || res.timedOut || (res.code !== 0 && res.code !== 1)) {
    throw new WorkspaceToolError("Could not safely inspect Git filter configuration.");
  }
  const flags = [...GIT_SAFE_FLAGS];
  for (const key of new Set(res.stdout.split("\0").filter(Boolean))) {
    if (!/^filter\.[^=\x00-\x1f\ufffd]+\.(clean|smudge|process|required)$/.test(key)) {
      throw new WorkspaceToolError("Unsupported Git filter configuration key.");
    }
    flags.push("-c", key + (key.endsWith(".required") ? "=false" : "="));
  }
  return flags;
}

export function workspaceList(args, workspaceRoot) {
  assertPlainArgs(args, ["path", "depth", "limit"], "workspace_list");
  const depth = validateInt(args.depth, 2, 1, 5, "depth");
  const limit = validateInt(args.limit, 500, 1, 2000, "limit");
  const components = lexicalComponents(workspaceRoot, args.path ?? ".");
  const chain = [boundWorkspaceDirectory(workspaceRoot)];
  let start = workspaceRoot;
  for (const segment of components) {
    start = path.join(start, segment);
    chain.push(directoryIdentity(start));
  }
  const entries = [];
  let truncated = false;
  function walk(dir, relPrefix, currentDepth) {
    verifyWorkspaceDirectories(chain);
    let handle;
    try { handle = fs.opendirSync(dir, { bufferSize: 32 }); }
    catch (error) {
      if (currentDepth > 1 && ["EACCES", "EPERM"].includes(error.code)) {
        verifyWorkspaceDirectories(chain);
        return;
      }
      throw error;
    }
    try {
      verifyWorkspaceDirectories(chain);
      const children = [];
      const remaining = limit - entries.length;
      let entry;
      while (children.length <= remaining && (entry = handle.readSync())) {
        if (!isGitSegment(entry.name)) children.push(entry);
      }
      children.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      for (const entry of children) {
        if (entries.length === limit) { truncated = true; break; }
        const full = path.join(dir, entry.name);
        const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
        if (entry.isSymbolicLink()) {
          entries.push(`${rel} -> (symlink)`);
        } else if (entry.isDirectory()) {
          entries.push(`${rel}/`);
          if (currentDepth < depth) {
            chain.push(directoryIdentity(full));
            walk(full, rel, currentDepth + 1);
            chain.pop();
            if (truncated) break;
          }
        } else {
          entries.push(rel);
        }
      }
    } finally {
      handle.closeSync();
      verifyWorkspaceDirectories(chain);
    }
  }
  walk(start, components.join("/"), 1);
  if (truncated) entries.push(`[truncated: limit of ${limit} entries reached]`);
  return entries.join("\n");
}

// Even a single filesystem call can block on a slow mount. Keep the timer
// outside the traversal so the bridge can still answer other requests.
function listWithDeadline(args, root) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), {
      workerData: { task: "workspace_list", args, root, identity: boundRoots.get(root) }
    });
    const timer = setTimeout(() => {
      reject(new WorkspaceToolError("workspace_list timed out after 10s."));
      void worker.terminate();
    }, LIST_TIMEOUT_MS);
    worker.once("message", message => {
      if (message.error) reject(new WorkspaceToolError(message.error));
      else resolve(message.text);
    });
    worker.once("error", reject);
    worker.once("exit", () => {
      clearTimeout(timer);
      reject(new WorkspaceToolError("Workspace listing worker exited before returning a result."));
    });
  });
}

if (parentPort && workerData?.task === "workspace_list") {
  try {
    const { root, args, identity } = workerData;
    if (identity) boundRoots.set(root, identity);
    parentPort.postMessage({ text: workspaceList(args, root) });
  } catch (error) {
    parentPort.postMessage({ error: error.message });
  }
}

export async function workspaceGrep(args, workspaceRoot) {
  assertPlainArgs(args, ["pattern", "path", "glob", "ignore_case", "fixed", "max_results"], "workspace_grep");
  if (typeof args.pattern !== "string" || args.pattern.length < 1 || args.pattern.length > 500 || args.pattern.includes("\0")) {
    throw new WorkspaceToolError("pattern must be a string of 1-500 characters without NUL bytes.");
  }
  if (args.ignore_case !== undefined && typeof args.ignore_case !== "boolean") {
    throw new WorkspaceToolError("ignore_case must be a boolean.");
  }
  if (args.fixed !== undefined && typeof args.fixed !== "boolean") {
    throw new WorkspaceToolError("fixed must be a boolean.");
  }
  const maxResults = validateInt(args.max_results, 200, 1, 500, "max_results");
  workspaceRoot = boundWorkspaceDirectory(workspaceRoot).directory;
  const { real, relative } = resolveWorkspacePathWithoutSymlinks(workspaceRoot, args.path ?? ".");
  let pathspec;
  if (args.glob !== undefined) {
    if (!fs.statSync(real).isDirectory()) throw new WorkspaceToolError("glob requires path to be a directory.");
    const glob = validateGlob(args.glob);
    // An unqualified wildcard historically matches files at any depth.
    const pattern = !glob.includes("/") && /[*?\[]/.test(glob) ? `**/${glob}` : glob;
    const prefix = relative.replace(/[\\*?\[]/g, "\\$&");
    pathspec = `:(glob)${prefix ? prefix + "/" : ""}${pattern}`;
  } else {
    pathspec = relative ? `:(literal)${relative}` : ".";
  }
  const inWorkTree = await isInsideGitWorkTree(workspaceRoot);
  const gitArgs = [
    ...await gitReadFlags(workspaceRoot), "grep", "--no-textconv",
    inWorkTree ? "--untracked" : "--no-index",
    "-n", "-I", "--no-color",
    ...(args.ignore_case ? ["-i"] : []),
    args.fixed ? "-F" : "-E",
    "-e", args.pattern, "--", pathspec
  ];
  const res = await runGitBounded(workspaceRoot, gitArgs, { maxBytes: GREP_MAX_BYTES, attrSource: true });
  if (res.timedOut) throw new WorkspaceToolError("workspace_grep timed out after 10s.");
  if (res.code === 1 && !res.stdout) return "No matches.";
  if (res.code !== 0) throw new WorkspaceToolError(res.stderr || `git grep failed with exit code ${res.code}.`);
  const rawLines = res.stdout.split("\n");
  if (res.capped && rawLines.length > 1) rawLines.pop();
  const matches = [];
  let hitMaxResults = false;
  for (const line of rawLines) {
    if (!line) continue;
    if (matches.length >= maxResults) { hitMaxResults = true; break; }
    const m = /^(.+?):(\d+):(.*)$/.exec(line);
    if (m) {
      const rel = m[1].replace(/^\.\//, "");
      const body = m[3].replace(/\r$/, "");
      const cut = body.length > GREP_LINE_MAX_CHARS ? `${body.slice(0, GREP_LINE_MAX_CHARS - 1)}…` : body;
      matches.push(`${rel}:${m[2]}: ${cut}`);
    } else {
      const cut = line.length > GREP_LINE_MAX_CHARS ? `${line.slice(0, GREP_LINE_MAX_CHARS - 1)}…` : line;
      matches.push(cut);
    }
  }
  if (hitMaxResults && res.capped) matches.push(`[truncated: showing first ${maxResults} matches; output exceeded 256 KiB cap]`);
  else if (hitMaxResults) matches.push(`[truncated: showing first ${maxResults} matches]`);
  else if (res.capped) matches.push("[truncated: output exceeded 256 KiB cap]");
  return matches.length ? matches.join("\n") : "No matches.";
}

function gitPath(workspaceRoot, inputPath) {
  const segments = lexicalComponents(workspaceRoot, inputPath);
  const candidate = path.join(workspaceRoot, ...segments);
  let current = workspaceRoot;
  for (const segment of segments) {
    current = path.join(current, segment);
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!stat) break; // Git can inspect a deleted leaf or directory.
    if (stat.isSymbolicLink()) {
      if (current !== candidate) {
        throw new WorkspaceToolError("Symlink path components are refused.");
      }
      // A Git pathspec names the link in the index. Retain its spelling
      // after checking that a live link stays within the permitted tree.
      try {
        resolveWorkspacePath(workspaceRoot, inputPath);
      } catch (error) {
        let target;
        try { target = fs.realpathSync.native(current); }
        catch (targetError) {
          if (targetError?.code !== "ENOENT" && targetError?.code !== "ENOTDIR") throw error;
          // A dangling final symlink is itself a valid Git pathspec. Its
          // parent components were already checked lexically and by lstat.
          continue;
        }
        if (!pathWithin(workspaceRoot, target)) throw error;
        throw error;
      }
    }
  }
  return segments.join("/") || ".";
}

// Never forward user-supplied revision text to a porcelain command. In
// particular, a pair of blob IDs could bypass the directory pathspec.
async function resolveGitRevision(cwd, flags, revision, type = "commit") {
  if (/^[-/]|(?:^|\/)\.{1,2}(?:\/|$)|\.\./.test(revision)) {
    throw new WorkspaceToolError("Expected a local Git revision, not a path or option.");
  }
  const verified = await runGitBounded(cwd, [...flags, "rev-parse", "--verify", "--end-of-options",
    `${revision}^{${type}}`], { maxBytes: 128 });
  const oid = verified.stdout.trim();
  if (verified.timedOut) throw new WorkspaceToolError("Git revision verification timed out.");
  if (verified.code !== 0 || verified.capped || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(oid)) {
    throw new WorkspaceToolError(`The requested revision does not resolve to a locally available ${type}.`);
  }
  return oid;
}

async function resolveGitRange(cwd, flags, value, type) {
  const parts = value.split(/(\.{2,3})/);
  if (parts.length === 1) return resolveGitRevision(cwd, flags, value, type);
  const [left, dots, right] = parts;
  if (parts.length !== 3 || (!left && !right) || right.startsWith("/")) {
    throw new WorkspaceToolError("Invalid Git revision range.");
  }
  // Keep commits for merge-base calculation, including annotated tags.
  const from = await resolveGitRevision(cwd, flags, left || "HEAD");
  const to = await resolveGitRevision(cwd, flags, right || "HEAD");
  return from + dots + to;
}

export async function workspaceGitRead(args, workspaceRoot) {
  assertPlainArgs(args, ["op", "path", "rev", "base", "staged", "max_count"], "workspace_git_read");
  if (!["status", "log", "diff", "show"].includes(args.op)) {
    throw new WorkspaceToolError("op must be one of: status, log, diff, show.");
  }
  const rev = args.rev !== undefined ? validateRev(args.rev, "rev") : undefined;
  const base = args.base !== undefined ? validateRev(args.base, "base") : undefined;
  if (args.staged !== undefined && typeof args.staged !== "boolean") {
    throw new WorkspaceToolError("staged must be a boolean.");
  }
  const maxCount = args.max_count !== undefined ? validateInt(args.max_count, 20, 1, 50, "max_count") : undefined;
  workspaceRoot = boundWorkspaceDirectory(workspaceRoot).directory;
  const safePath = args.path !== undefined ? gitPath(workspaceRoot, args.path) : ".";
  const flags = [...await gitReadFlags(workspaceRoot), "--literal-pathspecs"];

  let subArgs;
  if (args.op === "status") {
    if (rev !== undefined || base !== undefined || args.staged === true || maxCount !== undefined) {
      throw new WorkspaceToolError("status accepts only the optional path argument.");
    }
    subArgs = ["status", "--short", "--branch", "--ignore-submodules=dirty", "--", safePath];
  } else if (args.op === "log") {
    if (args.staged === true) throw new WorkspaceToolError("staged is only supported for diff.");
    const range = base
      ? await resolveGitRevision(workspaceRoot, flags, base) + ".." + await resolveGitRevision(workspaceRoot, flags, rev ?? "HEAD")
      : rev && await resolveGitRange(workspaceRoot, flags, rev, "commit");
    subArgs = ["log", "--no-ext-diff", "--no-textconv", "--no-color", "-n", String(maxCount ?? 20), ...(range ? [range] : []), "--", safePath];
  } else if (args.op === "diff") {
    if (maxCount !== undefined) throw new WorkspaceToolError("max_count is only supported for log.");
    if (args.staged && rev !== undefined) throw new WorkspaceToolError("staged diff cannot be combined with rev; use base instead.");
    // Outside a worktree Git can implicitly interpret revisions as two
    // filesystem paths (--no-index), even with an explicit "--".
    if (!await isInsideGitWorkTree(workspaceRoot)) throw new WorkspaceToolError("git diff requires a verified Git worktree.");
    const revisions = [];
    for (const value of [base, rev]) {
      if (value) revisions.push(await resolveGitRange(workspaceRoot, flags, value, "tree"));
    }
    subArgs = ["diff", "--ignore-submodules=dirty", "--no-ext-diff", "--no-textconv", "--no-color", ...(args.staged ? ["--cached"] : []), ...revisions, "--", safePath];
  } else {
    if (base !== undefined || args.staged === true || maxCount !== undefined) {
      throw new WorkspaceToolError("show accepts only optional rev and path arguments.");
    }
    const commit = await resolveGitRevision(workspaceRoot, flags, rev ?? "HEAD");
    subArgs = ["show", "--no-ext-diff", "--no-textconv", "--no-color", commit, "--", safePath];
  }

  const res = await runGitBounded(workspaceRoot, [...flags, ...subArgs], {
    maxBytes: GIT_READ_MAX_BYTES,
    attrSource: args.op === "status" || args.op === "diff" || args.op === "show"
  });
  if (res.timedOut) throw new WorkspaceToolError(`git ${args.op} timed out after 10s.`);
  if (res.code !== 0) {
    if (/unable to read|could not (?:read|fetch)|bad object|missing (?:blob|tree|object)|invalid object|promisor remote|unable to find/i.test(res.stderr)) {
      throw new WorkspaceToolError(`Git object unavailable locally: ${res.stderr}`);
    }
    throw new WorkspaceToolError(res.stderr || `git ${args.op} failed with exit code ${res.code}.`);
  }
  return res.capped ? `${res.stdout}\n[truncated: output exceeded 64 KiB cap]` : res.stdout;
}

export async function callWorkspaceReadTool(name, args, workspaceRoot) {
  try {
    let text;
    if (name === "workspace_list") text = await listWithDeadline(args, workspaceRoot);
    else if (name === "workspace_grep") text = await workspaceGrep(args, workspaceRoot);
    else if (name === "workspace_git_read") text = await workspaceGitRead(args, workspaceRoot);
    else throw new WorkspaceToolError(`Unknown workspace tool: ${name}`);
    return { content: [{ type: "text", text }], isError: false };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { content: [{ type: "text", text: message }], isError: true };
  }
}
