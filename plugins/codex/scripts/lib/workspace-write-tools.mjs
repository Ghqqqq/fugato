import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { createHash, randomBytes } from "node:crypto";
import { hostname } from "node:os";
import { evaluatePath } from "./acp-policy.mjs";
import { pathWithin } from "./permission-policy.mjs";
import { boundWorkspaceDirectory, directoryIdentity, verifyDirectoryIdentity, verifyWorkspaceDirectories } from "./workspace-read-tools.mjs";

export const WORKSPACE_WRITE_MAX_BYTES = 256 * 1024;
const MAX_REPORTED_MATCH_LINES = 10;
const MAX_EXPECTED_OCCURRENCES = 10000;
const MAX_MYERS_EDIT_DISTANCE = 4096;
const LOCK_HOST = createHash("sha256").update(hostname()).digest("hex").slice(0, 16);
const EMPTY_LOCK_GRACE_MS = 15_000;
const CASE_INSENSITIVE_FS = process.platform === "darwin" || process.platform === "win32";

export const WORKSPACE_WRITE_TOOLS = [
  {
    name: "workspace_edit",
    description: "Edit an existing UTF-8 text file inside the job execution directory without a shell. Defaults to requiring a single unique match of target; returns an error with match count and line numbers instead of modifying the file on 0 or multiple matches. Set replace_all=true to replace all occurrences or expected_occurrences to assert an exact count. Refuses symlinks, .git paths, absolute or '..' paths, and results over 256 KiB.",
    inputSchema: {
      type: "object",
      required: ["path", "target", "replacement"],
      properties: {
        path: { type: "string", minLength: 1, maxLength: 4096 },
        target: { type: "string", minLength: 1, maxLength: WORKSPACE_WRITE_MAX_BYTES },
        replacement: { type: "string", maxLength: WORKSPACE_WRITE_MAX_BYTES },
        replace_all: { type: "boolean" },
        expected_occurrences: { type: "integer", minimum: 1, maximum: MAX_EXPECTED_OCCURRENCES }
      },
      additionalProperties: false
    },
    annotations: { title: "Edit workspace file", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
  },
  {
    name: "workspace_write",
    description: "Create, overwrite, or append to a UTF-8 text file inside the job execution directory without a shell. Defaults to mode='create' (fails if the file already exists). Uses atomic hard-link publication, with an exclusive descriptor fallback on filesystems without hard links. Only that fallback can expose partially written content to concurrent readers, and it never replaces another writer's file. Creates missing parent directories only inside the execution directory. Refuses symlinks, .git paths, absolute or '..' paths, and results over 256 KiB.",
    inputSchema: {
      type: "object",
      required: ["path", "content"],
      properties: {
        path: { type: "string", minLength: 1, maxLength: 4096 },
        content: { type: "string", maxLength: WORKSPACE_WRITE_MAX_BYTES },
        mode: { type: "string", enum: ["create", "overwrite", "append"] }
      },
      additionalProperties: false
    },
    annotations: { title: "Write workspace file", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
  }
];

export const WORKSPACE_WRITE_TOOL_NAMES = Object.freeze(WORKSPACE_WRITE_TOOLS.map(tool => tool.name));

export class WorkspaceWriteToolError extends Error {
  constructor(message) {
    super(message);
    this.name = "WorkspaceWriteToolError";
  }
}

function safeLstat(filePath) {
  try {
    return fs.lstatSync(filePath, { bigint: true });
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return null;
    throw error;
  }
}

function isGitSegment(segment) {
  return CASE_INSENSITIVE_FS ? segment.toLowerCase() === ".git" : segment === ".git";
}

function assertPlainArgs(args, allowedKeys, toolName) {
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    throw new WorkspaceWriteToolError(`Invalid ${toolName} arguments: expected an object.`);
  }
  for (const key of Object.keys(args)) {
    if (!allowedKeys.includes(key)) {
      throw new WorkspaceWriteToolError(`Invalid ${toolName} argument: unexpected key '${key}'.`);
    }
  }
}

function resolveConfinedWriteTarget(inputPath, executionRoot, env = process.env) {
  const binding = boundWorkspaceDirectory(executionRoot);
  const root = binding.directory;
  const parents = [binding];
  if (typeof inputPath !== "string" || !inputPath || inputPath.length > 4096 || inputPath.includes("\0")) {
    throw new WorkspaceWriteToolError("path must be a non-empty string up to 4096 characters without NUL bytes.");
  }
  if (path.isAbsolute(inputPath) || inputPath.startsWith("/") || inputPath.startsWith("\\") || /^[A-Za-z]:/.test(inputPath)) {
    throw new WorkspaceWriteToolError("Absolute paths are refused; provide a workspace-relative path.");
  }
  if (inputPath === "~" || inputPath.startsWith("~/") || inputPath.startsWith("~\\")) {
    throw new WorkspaceWriteToolError("Home-relative '~' paths are refused; provide a workspace-relative path.");
  }
  if (inputPath.endsWith("/") || inputPath.endsWith("\\")) {
    throw new WorkspaceWriteToolError("path must refer to a file, not a directory.");
  }
  const rawSegments = inputPath.split(/[\\/]/);
  if (rawSegments.includes("..")) {
    throw new WorkspaceWriteToolError("path must not contain '..' traversal segments.");
  }
  if (rawSegments.some(isGitSegment)) {
    throw new WorkspaceWriteToolError("path must not reference '.git' metadata.");
  }
  const relSegments = rawSegments.filter(seg => seg !== "" && seg !== ".");
  if (!relSegments.length) {
    throw new WorkspaceWriteToolError("path must refer to a file inside the workspace.");
  }

  const relative = relSegments.join("/");
  const candidate = path.join(root, ...relSegments);
  if (!pathWithin(root, candidate)) {
    throw new WorkspaceWriteToolError("path escapes the workspace execution directory.");
  }

  // Enforce the shared ACP fail-closed write policy.
  const policy = evaluatePath({ target: candidate, executionCwd: root, access: "write", env });
  if (!policy.allowed) {
    throw new WorkspaceWriteToolError(`Write denied (${policy.code}): ${policy.reason}`);
  }

  // Refuse symlinks on every existing parent inside root as well as the target itself.
  let current = root;
  let existingTargetStat = null;
  for (let i = 0; i < relSegments.length; i++) {
    current = path.join(current, relSegments[i]);
    const stat = safeLstat(current);
    if (!stat) break;
    if (stat.isSymbolicLink()) {
      throw new WorkspaceWriteToolError(`Symlinks are refused for workspace writes: ${relSegments.slice(0, i + 1).join("/")}`);
    }
    const isLast = i === relSegments.length - 1;
    if (!isLast && !stat.isDirectory()) {
      throw new WorkspaceWriteToolError(`Parent path is not a directory: ${relSegments.slice(0, i + 1).join("/")}`);
    }
    if (!isLast) parents.push({ directory: current, dev: stat.dev, ino: stat.ino });
    if (isLast) {
      if (stat.isDirectory()) {
        throw new WorkspaceWriteToolError(`Target path is a directory, not a file: ${relative}`);
      }
      if (!stat.isFile()) {
        throw new WorkspaceWriteToolError(`Target path is not a regular file: ${relative}`);
      }
      existingTargetStat = stat;
    }
  }

  verifyWorkspaceDirectories(parents);
  return { candidate, relative, relSegments, existingTargetStat, parents };
}

function ensureParentsInsideRoot({ relSegments, parents }) {
  for (let i = parents.length - 1; i < relSegments.length - 1; i++) {
    verifyWorkspaceDirectories(parents);
    const directory = path.join(parents.at(-1).directory, relSegments[i]);
    try {
      fs.mkdirSync(directory);
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
    parents.push(directoryIdentity(directory));
    verifyWorkspaceDirectories(parents);
  }
}

function sameFileVersion(left, right) {
  return left?.isFile() && right?.isFile() && left.dev === right.dev && left.ino === right.ino &&
    left.size === right.size && left.ctimeNs === right.ctimeNs && left.mtimeNs === right.mtimeNs;
}

function readOriginal({ candidate, existingTargetStat, parents }) {
  verifyWorkspaceDirectories(parents);
  const fd = fs.openSync(candidate, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  try {
    if (!sameFileVersion(existingTargetStat, fs.fstatSync(fd, { bigint: true }))) {
      throw new WorkspaceWriteToolError("File changed before it could be read. Retry the operation.");
    }
    return fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
    verifyWorkspaceDirectories(parents);
  }
}

function splitLines(text) {
  if (text === "") return [];
  const normalized = text.endsWith("\n") ? text.slice(0, -1) : text;
  return normalized.split("\n");
}

function diffLineCounts(oldText, newText) {
  const oldLines = splitLines(oldText);
  const newLines = splitLines(newText);
  let prefix = 0;
  const minLen = Math.min(oldLines.length, newLines.length);
  while (prefix < minLen && oldLines[prefix] === newLines[prefix]) prefix++;
  let oldEnd = oldLines.length;
  let newEnd = newLines.length;
  while (oldEnd > prefix && newEnd > prefix && oldLines[oldEnd - 1] === newLines[newEnd - 1]) {
    oldEnd--;
    newEnd--;
  }
  const n = oldEnd - prefix;
  const m = newEnd - prefix;
  if (n === 0) return { added: m, removed: 0 };
  if (m === 0) return { added: 0, removed: n };
  const maxD = Math.min(n + m, MAX_MYERS_EDIT_DISTANCE);
  const offset = maxD + 1;
  const v = new Int32Array(2 * maxD + 3);
  for (let d = 0; d <= maxD; d++) {
    for (let k = -d; k <= d; k += 2) {
      let x;
      if (k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1])) {
        x = v[offset + k + 1];
      } else {
        x = v[offset + k - 1] + 1;
      }
      let y = x - k;
      while (x < n && y < m && oldLines[prefix + x] === newLines[prefix + y]) {
        x++;
        y++;
      }
      v[offset + k] = x;
      if (x === n && y === m) {
        return { added: (d + m - n) / 2, removed: (d - m + n) / 2 };
      }
    }
  }
  return { added: m, removed: n };
}

function findMatchOffsets(content, target) {
  const offsets = [];
  let from = 0;
  while (from <= content.length) {
    const index = content.indexOf(target, from);
    if (index === -1) break;
    offsets.push(index);
    from = index + target.length;
  }
  return offsets;
}

function lineNumberAt(content, offset) {
  let line = 1;
  for (let i = 0; i < offset; i++) {
    if (content.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

function formatLineNumbers(content, offsets) {
  const sample = offsets.slice(0, MAX_REPORTED_MATCH_LINES).map(offset => lineNumberAt(content, offset));
  const extra = offsets.length - sample.length;
  const label = sample.length === 1 ? "line" : "lines";
  return `${label} ${sample.join(", ")}${extra > 0 ? ` (+${extra} more)` : ""}`;
}

function assertContentWithinCap(content) {
  const bytes = Buffer.byteLength(content, "utf8");
  if (bytes > WORKSPACE_WRITE_MAX_BYTES) {
    throw new WorkspaceWriteToolError(
      `Resulting content (${bytes} bytes) exceeds the ${WORKSPACE_WRITE_MAX_BYTES}-byte (256 KiB) limit.`
    );
  }
  return bytes;
}

function removeOwnedEntry(entryPath, identity, publicationDirectory, enclosingDirectory = null) {
  if (!identity) return;
  const current = safeLstat(entryPath);
  if (!current || current.dev !== identity.dev || current.ino !== identity.ino) return;
  if (enclosingDirectory) verifyDirectoryIdentity(enclosingDirectory);
  // Parent verification may already have failed. Only touch this exact inode
  // through the physical parent in which we created or observed it.
  const parent = fs.realpathSync.native(path.dirname(entryPath));
  if ((enclosingDirectory ? path.dirname(parent) : parent) !== publicationDirectory || current.isSymbolicLink()) {
    throw new WorkspaceWriteToolError("Workspace cleanup path changed.");
  }
  if (current.isDirectory()) fs.rmdirSync(entryPath);
  else fs.unlinkSync(entryPath);
}

function writeLockBusy() {
  return new WorkspaceWriteToolError("Workspace file is locked for writing. Retry the operation.");
}

function lockOwnerIsGone(pid) {
  try { process.kill(pid, 0); }
  catch (error) { return error.code === "ESRCH"; }
  return false;
}

// Like the state lock, publish a nonempty directory by rename. Its unique
// staged file is also the owner marker. Another reaper cannot unlink a new
// owner's marker, and rmdir cannot remove a populated lock.
function reclaimWriteLock(lockPath, physicalParent, verifyParents) {
  const stat = safeLstat(lockPath);
  if (!stat) return;
  if (!stat.isDirectory()) throw writeLockBusy();
  const lock = { directory: lockPath, dev: stat.dev, ino: stat.ino };
  verifyParents();
  verifyDirectoryIdentity(lock);
  const handle = fs.opendirSync(lockPath, { bufferSize: 2 });
  let entry;
  try {
    entry = handle.readSync();
    if (entry && handle.readSync()) throw writeLockBusy();
  } finally {
    handle.closeSync();
  }
  verifyDirectoryIdentity(lock);
  if (entry) {
    const match = /^owner-([1-9]\d{0,9})-([0-9a-f]{16})-[0-9a-f]{12}$/.exec(entry.name);
    if (!match || match[2] !== LOCK_HOST || !entry.isFile() || !lockOwnerIsGone(Number(match[1]))) throw writeLockBusy();
    const marker = path.join(lockPath, entry.name);
    const markerStat = safeLstat(marker);
    if (!markerStat?.isFile()) throw writeLockBusy();
    verifyParents();
    verifyDirectoryIdentity(lock);
    removeOwnedEntry(marker, markerStat, physicalParent, lock);
  } else if (Date.now() - Number(stat.mtimeMs) < EMPTY_LOCK_GRACE_MS) {
    // Earlier bridge versions acquired an empty directory before publishing.
    throw writeLockBusy();
  }
  verifyParents();
  removeOwnedEntry(lockPath, stat, physicalParent);
}

function publishByLink(stagedPath, candidate) {
  try {
    fs.linkSync(stagedPath, candidate);
    return true;
  } catch (error) {
    if (error.code === "EEXIST") throw new WorkspaceWriteToolError("File already exists. Retry with the current file.");
    if (["EPERM", "ENOTSUP", "EOPNOTSUPP", "EXDEV", "ENOSYS"].includes(error.code)) return false;
    throw error;
  }
}

function atomicWriteFile({ candidate, parents, existingTargetStat }, content) {
  const dir = path.dirname(candidate);
  const base = path.basename(candidate);
  const nonce = randomBytes(6).toString("hex");
  const tempName = `owner-${process.pid}-${LOCK_HOST}-${nonce}`;
  const lockPath = path.join(dir, `.${base}.fugato-write-lock`);
  const verifyParents = () => verifyWorkspaceDirectories(parents);
  verifyParents();
  const physicalParent = fs.realpathSync.native(dir);
  if (!pathWithin(parents[0].directory, physicalParent)) throw new WorkspaceWriteToolError("Workspace publication path changed.");
  let stageDir = path.join(dir, `.fugato-stage-${process.pid}-${nonce}`);
  let stagedPath = path.join(stageDir, tempName);
  let fd, stageIdentity, tempIdentity, partialDestination;
  const errors = [];
  function closeFile() {
    const openFd = fd;
    fd = undefined;
    fs.closeSync(openFd);
  }
  function cleanup(action) {
    try { action(); }
    catch (error) {
      if (!errors.some(previous => previous.message === error.message)) errors.push(error);
    }
  }
  try {
    const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0);
    const mode = existingTargetStat ? Number(existingTargetStat.mode & 0o777n) : 0o666;
    verifyParents();
    fs.mkdirSync(stageDir, { mode: 0o700 });
    stageIdentity = directoryIdentity(stageDir);
    verifyParents();
    fd = fs.openSync(stagedPath, flags, mode);
    tempIdentity = fs.fstatSync(fd, { bigint: true });
    verifyParents();
    verifyDirectoryIdentity(stageIdentity);
    fs.writeFileSync(fd, content);
    if (existingTargetStat && process.platform !== "win32") fs.fchmodSync(fd, mode);
    const staged = fs.fstatSync(fd, { bigint: true });
    closeFile();

    verifyParents();
    verifyDirectoryIdentity(stageIdentity);
    if (!sameFileVersion(staged, safeLstat(stagedPath))) throw new WorkspaceWriteToolError("Staged file changed before publication.");
    if (existingTargetStat || !publishByLink(stagedPath, candidate)) {
      reclaimWriteLock(lockPath, physicalParent, verifyParents);
      verifyParents();
      try {
        fs.renameSync(stageDir, lockPath);
      } catch (error) {
        if (["ENOTEMPTY", "EEXIST", "EPERM", "EACCES"].includes(error.code) && safeLstat(lockPath)) throw writeLockBusy();
        throw error;
      }
      stageDir = lockPath;
      stageIdentity.directory = lockPath;
      stagedPath = path.join(lockPath, tempName);
      verifyParents();
      verifyDirectoryIdentity(stageIdentity);
      if (!sameFileVersion(staged, safeLstat(stagedPath))) throw new WorkspaceWriteToolError("Staged file changed before publication.");
      if (existingTargetStat) {
        if (!sameFileVersion(existingTargetStat, safeLstat(candidate))) {
          throw new WorkspaceWriteToolError("File changed before publication. Retry the operation.");
        }
        fs.renameSync(stagedPath, candidate);
        tempIdentity = null;
      } else {
        // Without hard links, claim the destination name exclusively and
        // write through that same descriptor. This fallback can expose
        // partial content to concurrent readers, but it never replaces a
        // competing writer's file.
        try { fd = fs.openSync(candidate, flags, mode); }
        catch (error) {
          if (error.code === "EEXIST") throw new WorkspaceWriteToolError("File already exists. Retry with the current file.");
          throw error;
        }
        partialDestination = fs.fstatSync(fd, { bigint: true });
        verifyParents();
        if (!sameFileVersion(partialDestination, safeLstat(candidate))) throw new WorkspaceWriteToolError("Destination claim changed during creation.");
        fs.writeFileSync(fd, content);
        fs.fsyncSync(fd);
        const completed = fs.fstatSync(fd, { bigint: true });
        closeFile();
        if (!sameFileVersion(completed, safeLstat(candidate))) throw new WorkspaceWriteToolError("Destination changed during creation.");
        partialDestination = null;
      }
    }
    verifyParents();
  } catch (error) {
    errors.push(error);
  } finally {
    if (fd !== undefined) cleanup(closeFile);
    cleanup(verifyParents);
    cleanup(() => removeOwnedEntry(candidate, partialDestination, physicalParent));
    cleanup(() => removeOwnedEntry(stagedPath, tempIdentity, physicalParent, stageIdentity));
    cleanup(() => removeOwnedEntry(stageDir, stageIdentity, physicalParent));
    cleanup(verifyParents);
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length) throw new AggregateError(errors, errors.map(error => error.message).join("\n"));
}

function checkEditLength(value, label) {
  if (value.length <= WORKSPACE_WRITE_MAX_BYTES) return;
  let characters = 0;
  for (const _ of value) {
    if (++characters > WORKSPACE_WRITE_MAX_BYTES) {
      throw new WorkspaceWriteToolError(`${label} exceeds the ${WORKSPACE_WRITE_MAX_BYTES}-character limit.`);
    }
  }
}

export function workspaceEdit(args, executionRoot, { env = process.env } = {}) {
  assertPlainArgs(args, ["path", "target", "replacement", "replace_all", "expected_occurrences"], "workspace_edit");
  if (typeof args.target !== "string" || args.target.length === 0) {
    throw new WorkspaceWriteToolError("target must be a non-empty string.");
  }
  if (typeof args.replacement !== "string") {
    throw new WorkspaceWriteToolError("replacement must be a string.");
  }
  checkEditLength(args.target, "target");
  checkEditLength(args.replacement, "replacement");
  if (args.replace_all !== undefined && typeof args.replace_all !== "boolean") {
    throw new WorkspaceWriteToolError("replace_all must be a boolean.");
  }
  if (args.expected_occurrences !== undefined &&
      (!Number.isSafeInteger(args.expected_occurrences) || args.expected_occurrences < 1 || args.expected_occurrences > MAX_EXPECTED_OCCURRENCES)) {
    throw new WorkspaceWriteToolError(`expected_occurrences must be an integer from 1 to ${MAX_EXPECTED_OCCURRENCES}.`);
  }

  const target = resolveConfinedWriteTarget(args.path, executionRoot, env);
  const { relative, existingTargetStat } = target;
  if (!existingTargetStat) {
    throw new WorkspaceWriteToolError(`File does not exist inside workspace: ${relative}`);
  }
  const originalBytes = readOriginal(target);
  let original;
  try {
    original = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(originalBytes);
  } catch {
    throw new WorkspaceWriteToolError("workspace_edit requires an existing file with valid UTF-8.");
  }
  const offsets = findMatchOffsets(original, args.target);
  const count = offsets.length;
  const replaceAll = args.replace_all === true;
  const expected = args.expected_occurrences;

  if (count === 0) {
    const expectation = expected !== undefined ? ` (expected ${expected})` : "";
    throw new WorkspaceWriteToolError(
      `workspace_edit failed: target matched 0 occurrences in ${relative}${expectation}. File left unchanged.`
    );
  }
  if (expected !== undefined && count !== expected) {
    throw new WorkspaceWriteToolError(
      `workspace_edit failed: target matched ${count} occurrence${count === 1 ? "" : "s"} in ${relative} (expected ${expected}; matches at ${formatLineNumbers(original, offsets)}). File left unchanged.`
    );
  }
  if (expected === undefined && !replaceAll && count > 1) {
    throw new WorkspaceWriteToolError(
      `workspace_edit failed: target matched ${count} occurrences in ${relative} (expected 1; matches at ${formatLineNumbers(original, offsets)}). Provide more surrounding context, set replace_all=true, or specify expected_occurrences. File left unchanged.`
    );
  }

  // Use split/join so special `$` sequences in replacement are always literal.
  if (original.length + count * (args.replacement.length - args.target.length) > WORKSPACE_WRITE_MAX_BYTES) {
    throw new WorkspaceWriteToolError("Resulting content would exceed the 256 KiB limit.");
  }
  const updated = original.split(args.target).join(args.replacement);
  assertContentWithinCap(updated);

  atomicWriteFile(target, updated);
  const { added, removed } = diffLineCounts(original, updated);
  return {
    text: `Edited ${relative} (${count} replacement${count === 1 ? "" : "s"}, +${added} -${removed} lines).`,
    fileChange: { path: relative, kind: "edit", added, removed }
  };
}

export function workspaceWrite(args, executionRoot, { env = process.env } = {}) {
  assertPlainArgs(args, ["path", "content", "mode"], "workspace_write");
  if (typeof args.content !== "string") {
    throw new WorkspaceWriteToolError("content must be a string.");
  }
  const mode = args.mode ?? "create";
  if (!["create", "overwrite", "append"].includes(mode)) {
    throw new WorkspaceWriteToolError("mode must be one of: create, overwrite, append.");
  }

  assertContentWithinCap(args.content);
  const target = resolveConfinedWriteTarget(args.path, executionRoot, env);
  const { relative, existingTargetStat } = target;
  if (mode === "create" && existingTargetStat) {
    throw new WorkspaceWriteToolError(
      `File already exists: ${relative}. Use mode='overwrite' or workspace_edit to modify it.`
    );
  }

  let previous = "";
  let nextContent = args.content;
  if (existingTargetStat) {
    if (mode === "append" && existingTargetStat.size + BigInt(Buffer.byteLength(args.content)) > WORKSPACE_WRITE_MAX_BYTES) {
      throw new WorkspaceWriteToolError("Appending would exceed the 256 KiB limit.");
    }
    const original = readOriginal(target);
    previous = original.toString("utf8"); // Used only for display line counts.
    if (mode === "append") nextContent = Buffer.concat([original, Buffer.from(args.content)]);
  }

  const bytes = assertContentWithinCap(nextContent);
  ensureParentsInsideRoot(target);
  atomicWriteFile(target, nextContent);

  const { added, removed } = existingTargetStat
    ? diffLineCounts(previous, nextContent.toString())
    : { added: splitLines(args.content).length, removed: 0 };
  const verb = mode === "create" ? "Created" : mode === "overwrite" ? "Overwrote" : "Appended to";
  return {
    text: `${verb} ${relative} (+${added} -${removed} lines, ${bytes} bytes).`,
    fileChange: { path: relative, kind: mode, added, removed }
  };
}

export function callWorkspaceWriteTool(name, args, executionRoot, { env = process.env } = {}) {
  try {
    let outcome;
    if (name === "workspace_edit") {
      outcome = workspaceEdit(args, executionRoot, { env });
    } else if (name === "workspace_write") {
      outcome = workspaceWrite(args, executionRoot, { env });
    } else {
      throw new WorkspaceWriteToolError(`Unknown workspace write tool: ${name}`);
    }
    return {
      result: { content: [{ type: "text", text: outcome.text }], isError: false },
      fileChange: outcome.fileChange
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      result: { content: [{ type: "text", text: message }], isError: true }
    };
  }
}
