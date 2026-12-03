import "./test-environment.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { hostname } from "node:os";
import path from "node:path";
import test from "node:test";
import { initGitRepo, makeTempDir } from "./helpers.mjs";
import { callWorkspaceReadTool, resolveWorkspaceExecRoot, workspaceList } from "../plugins/codex/scripts/lib/workspace-read-tools.mjs";
import {
  WORKSPACE_WRITE_MAX_BYTES,
  WORKSPACE_WRITE_TOOLS,
  WORKSPACE_WRITE_TOOL_NAMES,
  callWorkspaceWriteTool
} from "../plugins/codex/scripts/lib/workspace-write-tools.mjs";

function makeWorkspaceFixture(prefix = "ws-write-") {
  const dir = makeTempDir(prefix);
  const home = path.join(dir, "home");
  const isolated = path.join(dir, "isolated");
  const repo = path.join(dir, "repo");
  const outside = path.join(dir, "outside");
  for (const d of [home, isolated, repo, outside]) fs.mkdirSync(d, { recursive: true });
  const env = { HOME: home, USERPROFILE: home, CODEX_COMPANION_HOME: isolated };
  return { dir, home, isolated, repo, outside, env };
}

function listTempArtifacts(dir) {
  const found = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === ".git") continue;
    const full = path.join(dir, entry.name);
    if (entry.name.includes(".tmp-")) found.push(full);
    if (entry.isDirectory()) found.push(...listTempArtifacts(full));
  }
  return found;
}

test("WORKSPACE_WRITE_TOOLS exports expected MCP tool metadata and names", () => {
  assert.deepEqual(WORKSPACE_WRITE_TOOL_NAMES, ["workspace_edit", "workspace_write"]);
  assert.equal(WORKSPACE_WRITE_TOOLS.length, 2);
  for (const tool of WORKSPACE_WRITE_TOOLS) {
    assert.equal(tool.inputSchema.type, "object");
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert.equal(tool.annotations.readOnlyHint, false);
    assert.equal(tool.annotations.openWorldHint, false);
  }
});

test("workspace_edit applies unique edits with accurate line counts and preserves literal $ sequences", () => {
  const { repo, env } = makeWorkspaceFixture("ws-edit-ok-");
  const file = path.join(repo, "src", "app.mjs");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "const a = 1;\nconst b = 2;\nconst c = 3;\n");

  const res = callWorkspaceWriteTool(
    "workspace_edit",
    { path: "src/app.mjs", target: "const b = 2;", replacement: "const b = '$& $$ 20';\nconst b2 = 21;" },
    repo,
    { env }
  );
  assert.equal(res.result.isError, false);
  assert.deepEqual(res.fileChange, { path: "src/app.mjs", kind: "edit", added: 2, removed: 1 });
  assert.equal(fs.readFileSync(file, "utf8"), "const a = 1;\nconst b = '$& $$ 20';\nconst b2 = 21;\nconst c = 3;\n");
  assert.deepEqual(listTempArtifacts(repo), []);

  // Deleting two lines yields added: 0, removed: 2.
  const del = callWorkspaceWriteTool(
    "workspace_edit",
    { path: "src/app.mjs", target: "const b = '$& $$ 20';\nconst b2 = 21;\n", replacement: "" },
    repo,
    { env }
  );
  assert.equal(del.result.isError, false);
  assert.deepEqual(del.fileChange, { path: "src/app.mjs", kind: "edit", added: 0, removed: 2 });
  assert.equal(fs.readFileSync(file, "utf8"), "const a = 1;\nconst c = 3;\n");
});

test("workspace_edit returns isError with counts and 1-based line numbers on 0 or >1 matches without modifying the file", () => {
  const { repo, env } = makeWorkspaceFixture("ws-edit-ambig-");
  const file = path.join(repo, "multi.txt");
  const initial = "alpha\nneedle one\nbeta\nneedle two\ngamma\nneedle three\n";
  fs.writeFileSync(file, initial);

  // 0 matches
  const zero = callWorkspaceWriteTool(
    "workspace_edit",
    { path: "multi.txt", target: "absent", replacement: "x" },
    repo,
    { env }
  );
  assert.equal(zero.result.isError, true);
  assert.equal(zero.fileChange, undefined);
  assert.match(zero.result.content[0].text, /0 occurrence|0 match/i);
  assert.equal(fs.readFileSync(file, "utf8"), initial);

  // >1 matches by default
  const multi = callWorkspaceWriteTool(
    "workspace_edit",
    { path: "multi.txt", target: "needle", replacement: "pin" },
    repo,
    { env }
  );
  assert.equal(multi.result.isError, true);
  assert.equal(multi.fileChange, undefined);
  assert.match(multi.result.content[0].text, /3 occurrences/i);
  assert.match(multi.result.content[0].text, /2,\s*4,\s*6/);
  assert.equal(fs.readFileSync(file, "utf8"), initial);
  assert.deepEqual(listTempArtifacts(repo), []);
});

test("workspace_edit handles replace_all and expected_occurrences as specified", () => {
  const { repo, env } = makeWorkspaceFixture("ws-edit-all-");
  const file = path.join(repo, "repeat.txt");
  const initial = "foo 1\nkeep\nfoo 2\nfoo 3\n";
  fs.writeFileSync(file, initial);
  const edit = args => callWorkspaceWriteTool("workspace_edit", { path: "repeat.txt", ...args }, repo, { env });

  const wrongCount = edit({ target: "foo", replacement: "bar", replace_all: true, expected_occurrences: 2 });
  assert.equal(wrongCount.result.isError, true);
  assert.equal(wrongCount.fileChange, undefined);
  assert.match(wrongCount.result.content[0].text, /3 occurrences/i);
  assert.match(wrongCount.result.content[0].text, /expected 2/i);
  assert.match(wrongCount.result.content[0].text, /1,\s*3,\s*4/);
  assert.equal(fs.readFileSync(file, "utf8"), initial);

  assert.equal(edit({ target: "missing", replacement: "bar", replace_all: true }).result.isError, true);
  assert.equal(fs.readFileSync(file, "utf8"), initial);

  const exactExpected = edit({ target: "foo", replacement: "baz", expected_occurrences: 3 });
  assert.equal(exactExpected.result.isError, false);
  assert.deepEqual(exactExpected.fileChange, { path: "repeat.txt", kind: "edit", added: 3, removed: 3 });
  assert.equal(fs.readFileSync(file, "utf8"), "baz 1\nkeep\nbaz 2\nbaz 3\n");

  const allRes = edit({ target: "baz", replacement: "qux", replace_all: true });
  assert.equal(allRes.result.isError, false);
  assert.deepEqual(allRes.fileChange, { path: "repeat.txt", kind: "edit", added: 3, removed: 3 });
  assert.equal(fs.readFileSync(file, "utf8"), "qux 1\nkeep\nqux 2\nqux 3\n");
});

test("workspace_write supports create, overwrite, and append, and rejects create on existing files", () => {
  const { repo, env } = makeWorkspaceFixture("ws-write-modes-");
  const write = args => callWorkspaceWriteTool("workspace_write", args, repo, { env });
  const notes = path.join(repo, "nested", "dir", "notes.txt");

  const created = write({ path: "nested/dir/notes.txt", content: "line 1\nline 2\n" });
  assert.equal(created.result.isError, false);
  assert.deepEqual(created.fileChange, { path: "nested/dir/notes.txt", kind: "create", added: 2, removed: 0 });
  assert.equal(fs.readFileSync(notes, "utf8"), "line 1\nline 2\n");

  const duplicate = write({ path: "nested/dir/notes.txt", content: "clobber\n", mode: "create" });
  assert.equal(duplicate.result.isError, true);
  assert.equal(duplicate.fileChange, undefined);
  assert.match(duplicate.result.content[0].text, /already exists/i);
  assert.equal(fs.readFileSync(notes, "utf8"), "line 1\nline 2\n");

  const appended = write({ path: "nested/dir/notes.txt", content: "line 3\nline 4\n", mode: "append" });
  assert.equal(appended.result.isError, false);
  assert.deepEqual(appended.fileChange, { path: "nested/dir/notes.txt", kind: "append", added: 2, removed: 0 });
  assert.equal(fs.readFileSync(notes, "utf8"), "line 1\nline 2\nline 3\nline 4\n");

  const overwritten = write({ path: "nested/dir/notes.txt", content: "line 1\nreplaced\n", mode: "overwrite" });
  assert.equal(overwritten.result.isError, false);
  assert.deepEqual(overwritten.fileChange, { path: "nested/dir/notes.txt", kind: "overwrite", added: 1, removed: 3 });
  assert.equal(fs.readFileSync(notes, "utf8"), "line 1\nreplaced\n");

  const appendNew = write({ path: "fresh/log.txt", content: "first\n", mode: "append" });
  assert.equal(appendNew.result.isError, false);
  assert.deepEqual(appendNew.fileChange, { path: "fresh/log.txt", kind: "append", added: 1, removed: 0 });
  assert.deepEqual(listTempArtifacts(repo), []);
});

test("256 KiB size cap holds across create, overwrite, append, and workspace_edit", () => {
  const { repo, env } = makeWorkspaceFixture("ws-write-cap-");

  // Exact 256 KiB succeeds.
  const exact = "a".repeat(WORKSPACE_WRITE_MAX_BYTES);
  const ok = callWorkspaceWriteTool("workspace_write", { path: "exact.txt", content: exact, mode: "create" }, repo, { env });
  assert.equal(ok.result.isError, false);
  assert.equal(Buffer.byteLength(fs.readFileSync(path.join(repo, "exact.txt"), "utf8"), "utf8"), WORKSPACE_WRITE_MAX_BYTES);

  // 256 KiB + 1 byte on create fails and creates no file or parent directory.
  const tooBig = "a".repeat(WORKSPACE_WRITE_MAX_BYTES + 1);
  const bigCreate = callWorkspaceWriteTool("workspace_write", { path: "never-created/big.txt", content: tooBig, mode: "create" }, repo, { env });
  assert.equal(bigCreate.result.isError, true);
  assert.equal(fs.existsSync(path.join(repo, "never-created")), false);

  // Appending 1 byte to an exact 256 KiB file fails and preserves existing file.
  const bigAppend = callWorkspaceWriteTool("workspace_write", { path: "exact.txt", content: "x", mode: "append" }, repo, { env });
  assert.equal(bigAppend.result.isError, true);
  assert.equal(fs.statSync(path.join(repo, "exact.txt")).size, WORKSPACE_WRITE_MAX_BYTES);

  // Editing a file so the result exceeds 256 KiB fails and preserves existing file.
  const bigEdit = callWorkspaceWriteTool("workspace_edit", { path: "exact.txt", target: "a", replacement: "aa", replace_all: true }, repo, { env });
  assert.equal(bigEdit.result.isError, true);
  assert.equal(fs.statSync(path.join(repo, "exact.txt")).size, WORKSPACE_WRITE_MAX_BYTES);

  // Overwrite over 256 KiB fails.
  const bigOverwrite = callWorkspaceWriteTool("workspace_write", { path: "exact.txt", content: tooBig, mode: "overwrite" }, repo, { env });
  assert.equal(bigOverwrite.result.isError, true);
  assert.deepEqual(listTempArtifacts(repo), []);

  // Edit validates target/replacement byte caps and expected_occurrences <= 10000 before file lookup.
  const cap = WORKSPACE_WRITE_MAX_BYTES;
  const missingEdit = args => callWorkspaceWriteTool("workspace_edit", { path: "missing", target: "x", replacement: "", ...args }, repo, { env }).result;
  for (const [args, message] of [
    [{ target: "x".repeat(cap + 1) }, /target.*limit/i],
    [{ replacement: "x".repeat(cap + 1) }, /replacement.*limit/i],
    [{ expected_occurrences: 10001 }, /expected_occurrences.*10000/]
  ]) {
    const result = missingEdit(args);
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, message);
  }
  assert.match(missingEdit({ target: "🍊".repeat(cap), expected_occurrences: 10000 }).content[0].text, /does not exist/i);
});

test("symlinks, .git paths, absolute paths, and '..' escapes are refused for both tools", () => {
  const { repo, outside, env } = makeWorkspaceFixture("ws-write-refuse-");
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "real.txt"), "hello\n");
  fs.mkdirSync(path.join(repo, "realdir"), { recursive: true });
  fs.writeFileSync(path.join(repo, "realdir", "inner.txt"), "inner\n");
  fs.writeFileSync(path.join(outside, "ext.txt"), "external\n");

  // Symlinks: pointing outside, pointing inside, dangling, and symlink parent dir.
  fs.symlinkSync(path.join(outside, "ext.txt"), path.join(repo, "sym-out"));
  fs.symlinkSync(path.join(repo, "real.txt"), path.join(repo, "sym-in"));
  fs.symlinkSync(path.join(outside, "missing.txt"), path.join(repo, "sym-dangling"));
  fs.symlinkSync(outside, path.join(repo, "sym-dir-out"));
  fs.symlinkSync(path.join(repo, "realdir"), path.join(repo, "sym-dir-in"));

  const forbiddenPaths = [
    "sym-out",
    "sym-in",
    "sym-dangling",
    "sym-dir-out/new.txt",
    "sym-dir-in/inner.txt",
    "sym-dir-in/new.txt",
    ".git",
    ".git/config",
    ".git/hooks/pre-commit",
    "sub/.git/config",
    path.join(repo, "real.txt"),
    path.join(outside, "ext.txt"),
    "../outside/ext.txt",
    "realdir/../real.txt",
    "~/.gemini/x"
  ];

  for (const badPath of forbiddenPaths) {
    const w = callWorkspaceWriteTool("workspace_write", { path: badPath, content: "nope\n", mode: "overwrite" }, repo, { env });
    assert.equal(w.result.isError, true, `workspace_write should refuse ${badPath}`);
    assert.equal(w.fileChange, undefined);

    const e = callWorkspaceWriteTool("workspace_edit", { path: badPath, target: "hello", replacement: "bad" }, repo, { env });
    assert.equal(e.result.isError, true, `workspace_edit should refuse ${badPath}`);
    assert.equal(e.fileChange, undefined);
  }

  assert.equal(fs.readFileSync(path.join(repo, "real.txt"), "utf8"), "hello\n");
  assert.equal(fs.readFileSync(path.join(outside, "ext.txt"), "utf8"), "external\n");
  assert.equal(fs.existsSync(path.join(outside, "new.txt")), false);
  assert.deepEqual(listTempArtifacts(repo), []);
});

test("existing file permissions are preserved across edits and writes and no temp files remain", () => {
  const { repo, env } = makeWorkspaceFixture("ws-write-mode-");
  const scriptPath = path.join(repo, "run.sh");
  const secretPath = path.join(repo, "secret.txt");
  fs.writeFileSync(scriptPath, "#!/bin/sh\necho v1\n", { mode: 0o755 });
  fs.writeFileSync(secretPath, "token=a\n", { mode: 0o600 });
  if (process.platform !== "win32") {
    fs.chmodSync(scriptPath, 0o755);
    fs.chmodSync(secretPath, 0o600);
  }

  const edited = callWorkspaceWriteTool("workspace_edit", { path: "run.sh", target: "v1", replacement: "v2" }, repo, { env });
  assert.equal(edited.result.isError, false);
  const appended = callWorkspaceWriteTool("workspace_write", { path: "run.sh", content: "echo done\n", mode: "append" }, repo, { env });
  assert.equal(appended.result.isError, false);
  const overwritten = callWorkspaceWriteTool("workspace_write", { path: "secret.txt", content: "token=b\n", mode: "overwrite" }, repo, { env });
  assert.equal(overwritten.result.isError, false);

  if (process.platform !== "win32") {
    assert.equal(fs.statSync(scriptPath).mode & 0o777, 0o755);
    assert.equal(fs.statSync(secretPath).mode & 0o777, 0o600);
  }
  assert.deepEqual(listTempArtifacts(repo), []);

  // Invalid tool / bad args / bad executionRoot return isError and never throw.
  assert.equal(callWorkspaceWriteTool("unknown_tool", {}, repo, { env }).result.isError, true);
  assert.equal(callWorkspaceWriteTool("workspace_edit", { path: "run.sh", target: "v2", replacement: "v3", extra: 1 }, repo, { env }).result.isError, true);
  assert.equal(callWorkspaceWriteTool("workspace_write", { path: "a.txt", content: "x" }, path.join(repo, "missing"), { env }).result.isError, true);
});

function writeFixture(t) {
  const root = fs.realpathSync.native(makeTempDir("ws-write-edge-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const write = (args, tool = "workspace_write") => callWorkspaceWriteTool(tool, args, root);
  return { root, write };
}

function okWrite(result) {
  assert.equal(result.isError, false, result.content[0].text);
  return result.content[0].text;
}

test("create preserves a competing publication at the destination", t => {
  const { root, write } = writeFixture(t);
  const target = path.join(root, "notes");
  for (const method of ["linkSync", "renameSync"]) {
    const publish = fs[method];
    t.mock.method(fs, method, function (from, to) {
      if (to === target) fs.writeFileSync(target, "first writer", { flag: "wx" });
      return publish(from, to);
    });
  }
  const result = write({ path: "notes", content: "second writer" }).result;
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /already exists/i);
  assert.equal(fs.readFileSync(target, "utf8"), "first writer");
  assert.deepEqual(fs.readdirSync(root), ["notes"]);
});

test("overlapping append publishers retain every successful append", t => {
  const { root, write } = writeFixture(t);
  fs.writeFileSync(path.join(root, "notes"), "start\n");
  const append = content => write({ path: "notes", mode: "append", content }).result;
  const rename = fs.renameSync;
  let peer;
  t.mock.method(fs, "renameSync", function (from, to) {
    if (to === path.join(root, "notes") && peer === undefined) {
      peer = null;
      peer = append("second\n");
    }
    return rename(from, to);
  });
  okWrite(append("first\n"));
  const file = path.join(root, "notes");
  if (peer.isError) {
    assert.match(peer.content[0].text, /retry/i);
    okWrite(append("second\n"));
  }
  assert.match(fs.readFileSync(file, "utf8"), /second\n/);
  assert.match(fs.readFileSync(file, "utf8"), /first\n/);
  assert.deepEqual(fs.readdirSync(root), ["notes"]);
});

test("append refuses a snapshot changed by a regular file writer", t => {
  const { root, write } = writeFixture(t);
  const target = path.join(root, "notes");
  fs.writeFileSync(target, "initial\n");
  const open = fs.openSync;
  t.mock.method(fs, "openSync", function (file, flags, ...args) {
    if (file !== target && typeof flags === "number" && (flags & fs.constants.O_EXCL)) {
      fs.appendFileSync(target, "peer\n");
    }
    return open(file, flags, ...args);
  });
  const result = write({ path: "notes", mode: "append", content: "attempt\n" }).result;
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /changed.*retry/i);
  assert.equal(fs.readFileSync(target, "utf8"), "initial\npeer\n");
});

test("the original root identity is required even before the first write or list", async t => {
  const { root } = writeFixture(t);
  const dir = path.join(root, "project");
  fs.mkdirSync(dir);
  const binding = resolveWorkspaceExecRoot(dir);
  fs.renameSync(dir, path.join(root, "original"));
  fs.mkdirSync(dir);
  const { result } = callWorkspaceWriteTool("workspace_write", { path: "note", content: "x" }, binding);
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /identity changed/i);
  assert.deepEqual(fs.readdirSync(dir), []);
  assert.equal((await callWorkspaceReadTool("workspace_list", {}, binding)).isError, true);
  assert.equal((await callWorkspaceReadTool("workspace_grep", { pattern: "x" }, binding)).isError, true);
  const gitRead = await callWorkspaceReadTool("workspace_git_read", { op: "status" }, binding);
  assert.match(gitRead.content[0].text, /identity changed/i);
});

test("write and list refuse a parent whose identity check changes mid-operation", t => {
  const { root, write } = writeFixture(t), sub = path.join(root, "sub");
  fs.mkdirSync(sub);
  let changed = false;
  const lstat = fs.lstatSync, open = fs.openSync, opendir = fs.opendirSync;
  t.mock.method(fs, "lstatSync", (file, ...opts) => {
    const stat = lstat(file, ...opts);
    if (file === sub && changed) stat.ino += typeof stat.ino === "bigint" ? 1n : 1;
    return stat;
  });
  t.mock.method(fs, "openSync", (file, flags, ...args) => {
    const fd = open(file, flags, ...args);
    if (typeof flags === "number" && (flags & fs.constants.O_EXCL)) changed = true;
    return fd;
  });
  const result = write({ path: "sub/notes", content: "note" }).result;
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /identity changed/i);
  assert.equal(fs.existsSync(path.join(sub, "notes")), false);

  changed = false;
  t.mock.method(fs, "opendirSync", (dir, ...opts) => {
    const handle = opendir(dir, ...opts);
    if (dir === sub) changed = true;
    return handle;
  });
  assert.throws(() => workspaceList({ path: "sub" }, root), /identity changed/i);
});

test("append preserves arbitrary original bytes, edit requires valid UTF-8 and preserves BOM", t => {
  const { root, write } = writeFixture(t);
  const file = path.join(root, "note");
  const bytes = Buffer.from([0x61, 0x80, 0x0a]);
  fs.writeFileSync(file, bytes);
  okWrite(write({ path: "note", mode: "append", content: "!" }).result);
  const expected = Buffer.concat([bytes, Buffer.from("!")]);
  assert.deepEqual(fs.readFileSync(file), expected);
  const edit = () => write({ path: "note", target: "a", replacement: "b" }, "workspace_edit").result;
  assert.equal(edit().isError, true);
  assert.deepEqual(fs.readFileSync(file), expected);
  fs.writeFileSync(file, "\uFEFFa");
  okWrite(edit());
  assert.equal(fs.readFileSync(file, "utf8"), "\uFEFFb");
});

test("write cleanup removes its lock and staged file after verification fails and preserves the first error", t => {
  const { root, write } = writeFixture(t);
  const sub = path.join(root, "sub");
  const file = path.join(sub, "notes");
  fs.mkdirSync(sub);
  fs.writeFileSync(file, "original");
  let verifyFails = false;
  const rename = fs.renameSync;
  t.mock.method(fs, "renameSync", (from, to) => {
    if (to === file) {
      verifyFails = true;
      throw new Error("publication interrupted");
    }
    return rename(from, to);
  });
  const lstat = fs.lstatSync;
  t.mock.method(fs, "lstatSync", (name, options) => {
    const stat = lstat(name, options);
    if (name === sub && verifyFails) stat.ino += options?.bigint ? 1n : 1;
    return stat;
  });
  const result = write({ path: "sub/notes", mode: "overwrite", content: "new" }).result;
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /^publication interrupted[\s\S]*identity changed/i);
  assert.deepEqual(fs.readdirSync(sub), ["notes"]);
  assert.equal(fs.readFileSync(file, "utf8"), "original");
});

test("an append reclaims a crashed writer's lock", t => {
  const { root, write } = writeFixture(t);
  const target = path.join(root, "notes");
  fs.writeFileSync(target, "original\n");
  const lockDir = path.join(root, ".notes.fugato-write-lock");
  const lockHost = createHash("sha256").update(hostname()).digest("hex").slice(0, 16);
  fs.mkdirSync(lockDir);
  fs.writeFileSync(path.join(lockDir, `owner-2147483647-${lockHost}-0123456789ab`), "");
  okWrite(write({ path: "notes", mode: "append", content: "recovered\n" }).result);
  assert.equal(fs.readFileSync(target, "utf8"), "original\nrecovered\n");
  assert.deepEqual(fs.readdirSync(root), ["notes"]);
});

test("fresh empty locks and unrelated lock entries are preserved, abandoned empty locks are reclaimed", t => {
  const { root, write } = writeFixture(t);
  const lock = path.join(root, ".notes.fugato-write-lock");
  fs.writeFileSync(path.join(root, "notes"), "one");
  const append = () => write({ path: "notes", mode: "append", content: " two" }).result;
  fs.mkdirSync(lock);
  assert.match(append().content[0].text, /locked for writing/i);
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(lock, old, old);
  okWrite(append());
  fs.mkdirSync(lock);
  const other = path.join(lock, "unrelated");
  fs.writeFileSync(other, "keep");
  fs.utimesSync(lock, old, old);
  assert.match(append().content[0].text, /locked for writing/i);
  assert.equal(fs.readFileSync(other, "utf8"), "keep");
});

test("create falls back to exclusive no-follow publication on unsupported hard links and cleans up on interruption", t => {
  const { root, write } = writeFixture(t);
  let code, racing = false, failTarget = null, destinationFd;
  t.mock.method(fs, "linkSync", (_from, to) => {
    if (racing) fs.writeFileSync(to, "first", { flag: "wx" });
    throw Object.assign(new Error("link unavailable"), { code });
  });
  const open = fs.openSync, writeFile = fs.writeFileSync, opens = [];
  t.mock.method(fs, "openSync", (name, flags, mode) => {
    const fd = open(name, flags, mode);
    if (path.dirname(name) === root && typeof flags === "number") opens.push({ name, flags });
    if (name === failTarget) destinationFd = fd;
    return fd;
  });
  t.mock.method(fs, "writeFileSync", (target, ...args) => {
    if (destinationFd !== undefined && target === destinationFd) {
      writeFile(target, ...args);
      throw new Error("interrupted fallback");
    }
    return writeFile(target, ...args);
  });
  for (code of ["EPERM", "ENOTSUP", "EXDEV"]) {
    const target = path.join(root, code);
    okWrite(write({ path: code, content: "完整\n" }).result);
    assert.equal(fs.readFileSync(target, "utf8"), "完整\n");
    const required = fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0);
    assert.ok(opens.some(({ name, flags }) => name === target && (flags & required) === required));
  }
  racing = true;
  const raced = write({ path: "race", content: "second" }).result;
  assert.equal(raced.isError, true);
  assert.match(raced.content[0].text, /already exists/i);
  assert.equal(fs.readFileSync(path.join(root, "race"), "utf8"), "first");

  racing = false;
  code = "ENOTSUP";
  failTarget = path.join(root, "interrupted");
  assert.match(write({ path: "interrupted", content: "complete" }).result.content[0].text, /interrupted fallback/);
  assert.deepEqual(fs.readdirSync(root).sort(), ["ENOTSUP", "EPERM", "EXDEV", "race"]);
});
