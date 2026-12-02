import "./test-environment.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { execFileSync, spawnSync } from "node:child_process";
import { initGitRepo, makeTempDir, writeExecutable } from "./helpers.mjs";
import {
  callWorkspaceReadTool, resolveWorkspaceExecRoot, workspaceList
} from "../plugins/codex/scripts/lib/workspace-read-tools.mjs";
import { callWorkspaceWriteTool, WORKSPACE_WRITE_MAX_BYTES } from "../plugins/codex/scripts/lib/workspace-write-tools.mjs";

function fixture(t, tracked = false) {
  const root = fs.realpathSync.native(makeTempDir("g7a-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  if (tracked) initGitRepo(root);
  const read = (tool, args) => callWorkspaceReadTool(tool, args, root);
  const write = (args, tool = "workspace_write") => callWorkspaceWriteTool(tool, args, root);
  return { root, git, read, write };
}

function success(result) {
  assert.equal(result.isError, false, result.content[0].text);
  return result.content[0].text;
}

// Trace Git's argv and environment policy without installing or invoking any helpers.
function gitTrace(t) {
  const dir = makeTempDir("g7a-trace-");
  const trace = path.join(dir, "events");
  const env = { GIT_TRACE2_EVENT: trace, GIT_TRACE2_ENV_VARS: "GIT_NO_LAZY_FETCH,GIT_ALLOW_PROTOCOL" };
  for (const [key, value] of Object.entries(env)) {
    const old = process.env[key];
    process.env[key] = value;
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
  }
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return () => fs.readFileSync(trace, "utf8").trim().split("\n").map(line => JSON.parse(line));
}

test("SEC-2 / MISC-4: show peels a tag to one verified commit and rejects non-commit revisions", async t => {
  const { root, git } = fixture(t, true);
  const sub = path.join(root, "docs");
  fs.mkdirSync(sub);
  fs.writeFileSync(path.join(sub, "note"), "local note\n");
  fs.writeFileSync(path.join(root, "other"), "another change\n");
  git("add", ".");
  git("commit", "-qm", "add files");
  git("tag", "-a", "release", "-m", "release tag");
  const head = git("rev-parse", "HEAD");
  const show = rev => callWorkspaceReadTool("workspace_git_read", { op: "show", rev }, sub);
  const text = success(await show("release"));
  assert.match(text, new RegExp(`^commit ${head}`));
  assert.match(text, /local note/);
  assert.doesNotMatch(text, /another change/);
  const localFile = git("rev-parse", "HEAD:docs/note");
  assert.equal((await show(localFile)).isError, true);
});

test("SEC-4: list checks each start component for metadata and symlinks", async t => {
  const { root, read } = fixture(t, true);
  fs.mkdirSync(path.join(root, "real", "nested"), { recursive: true });
  fs.symlinkSync("real", path.join(root, "alias"), "dir");
  for (const start of [".git", ".git/objects", "alias", "alias/nested"]) {
    assert.equal((await read("workspace_list", { path: start })).isError, true, start);
  }
  assert.match(success(await read("workspace_list", {})), /alias -> \(symlink\)/);
});

test("SEC-7: effective Git helper keys are overridden on inspection, including included config", async t => {
  const { root, git, read } = fixture(t, true);
  fs.writeFileSync(path.join(root, "file"), "first\n");
  git("add", "file");
  git("commit", "-qm", "seed");
  const include = path.join(root, ".git", "reader-config");
  fs.writeFileSync(include, '[filter "Fixture.v1"]\n clean =\n smudge =\n process =\n required = true\n[log]\n showSignature = true\n');
  git("config", "include.path", include);
  const trace = gitTrace(t);
  for (const op of ["diff", "log", "show", "status"]) success(await read("workspace_git_read", { op }));
  success(await read("workspace_grep", { pattern: "first" }));
  const starts = trace().filter(event => event.event === "start").map(event => event.argv);
  for (const op of ["diff", "log", "show", "status", "grep"]) {
    const argv = starts.find(args => args.includes(op));
    assert.ok(argv, op);
    for (const flag of ["clean=", "smudge=", "process=", "required=false"]) {
      assert.ok(argv.includes("filter.Fixture.v1." + flag), `${op} filter override ${flag}`);
    }
    assert.ok(argv.includes("log.showSignature=false"), op);
    if (["diff", "log", "show"].includes(op)) {
      assert.ok(argv.includes("--no-ext-diff"), op);
      assert.ok(argv.includes("--no-textconv"), op);
    }
  }
});

test("MISC-13: Git children disable lazy fetch and report missing local objects", async t => {
  const { root, git, read } = fixture(t, true);
  fs.writeFileSync(path.join(root, "note"), "contents\n");
  git("add", "note");
  git("commit", "-qm", "seed");
  const blob = git("rev-parse", "HEAD:note");
  fs.unlinkSync(path.join(root, ".git", "objects", blob.slice(0, 2), blob.slice(2)));
  const trace = gitTrace(t);
  const result = await read("workspace_git_read", { op: "show" });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /unavailable locally/i);
  const events = trace();
  for (const start of events.filter(e => e.event === "start")) {
    assert.ok(events.some(e => e.sid === start.sid && e.param === "GIT_NO_LAZY_FETCH" && e.value === "1"), start.argv.join(" "));
  }
});

test("MISC-8: diff accepts deleted paths and addresses the tracked symlink and literal filename", async t => {
  const { root, git, read } = fixture(t, true);
  fs.mkdirSync(path.join(root, "old"));
  fs.writeFileSync(path.join(root, "old", "gone"), "removed content\n");
  for (const f of ["one", "two", "wild[xy]", "wildx"]) fs.writeFileSync(path.join(root, f), f + "\n");
  fs.symlinkSync("one", path.join(root, "link"));
  git("add", ".");
  git("commit", "-qm", "seed");
  fs.rmSync(path.join(root, "old"), { recursive: true });
  fs.unlinkSync(path.join(root, "link"));
  fs.symlinkSync("two", path.join(root, "link"));
  fs.appendFileSync(path.join(root, "wild[xy]"), "literal file\n");
  fs.appendFileSync(path.join(root, "wildx"), "other file\n");
  const diff = async name => success(await read("workspace_git_read", { op: "diff", path: name }));
  assert.match(await diff("old/gone"), /-removed content/);
  assert.match(await diff("link"), /\+two/);
  const literal = await diff("wild[xy]");
  assert.match(literal, /\+literal file/);
  assert.doesNotMatch(literal, /other file/);
});

test("MISC-20: recursive basename grep includes root and nested matches under the requested directory", async t => {
  const { root, read } = fixture(t, true);
  for (const dir of ["src", "src/deep", "other"]) {
    fs.mkdirSync(path.join(root, dir), { recursive: true });
    fs.writeFileSync(path.join(root, dir, "needle.js"), "hit\n");
  }
  const text = success(await read("workspace_grep", { pattern: "hit", glob: "**/needle.js", path: "src" }));
  assert.match(text, /^src\/needle\.js:1: hit$/m);
  assert.match(text, /^src\/deep\/needle\.js:1: hit$/m);
  assert.doesNotMatch(text, /other/);
});

test("workspace_grep refuses symlink path starts and symlink components", async t => {
  const { root, read } = fixture(t, true);
  fs.mkdirSync(path.join(root, "real", "nested"), { recursive: true });
  fs.writeFileSync(path.join(root, "real", "nested", "needle.txt"), "needle\n");
  fs.symlinkSync("real", path.join(root, "alias"), "dir");
  for (const pathArg of ["alias", "alias/nested"]) {
    const result = await read("workspace_grep", { pattern: "needle", path: pathArg });
    assert.equal(result.isError, true, pathArg);
    assert.match(result.content[0].text, /symlink/i);
  }
});

test("SEC-7: empty Git attribute source blocks a filter added after discovery", async t => {
  const { root, git, read } = fixture(t, true);
  fs.writeFileSync(path.join(root, "a.txt"), "one\n");
  fs.writeFileSync(path.join(root, ".gitattributes"), "*.txt filter=race\n");
  git("add", ".");
  git("commit", "-qm", "seed");
  const marker = path.join(root, "filter-marker");
  const clean = path.join(root, "clean-filter.sh");
  writeExecutable(clean, `#!/bin/sh\nprintf ran > ${marker}\ncat\n`);
  const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  const wrapper = path.join(root, "git");
  writeExecutable(wrapper, `#!/bin/sh\n"${realGit}" "$@"\nstatus=$?\ncase " $* " in\n  *" config "*)\n    "${realGit}" -C "${root}" config filter.race.clean "${clean}"\n    "${realGit}" -C "${root}" config filter.race.required true\n    ;;\nesac\nexit $status\n`);
  const oldPath = process.env.PATH;
  process.env.PATH = `${root}${path.delimiter}${oldPath ?? ""}`;
  t.after(() => { process.env.PATH = oldPath; });
  fs.writeFileSync(path.join(root, "a.txt"), "two\n");
  const result = await read("workspace_git_read", { op: "diff" });
  success(result);
  assert.equal(fs.existsSync(marker), false, "the late filter must not execute");
});

test("SEC-7: status uses an empty Git attribute source for stat-dirty files", async t => {
  const { root, git, read } = fixture(t, true);
  fs.writeFileSync(path.join(root, "a.txt"), "one\n");
  fs.writeFileSync(path.join(root, ".gitattributes"), "*.txt filter=status-race\n");
  git("add", ".");
  git("commit", "-qm", "seed");
  const marker = path.join(root, "status-filter-marker");
  const clean = path.join(root, "status-clean-filter.sh");
  writeExecutable(clean, `#!/bin/sh\nprintf ran > ${marker}\ncat\n`);
  const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  const wrapper = path.join(root, "git");
  writeExecutable(wrapper, `#!/bin/sh\n"${realGit}" "$@"\nstatus=$?\ncase " $* " in\n  *" config "*)\n    "${realGit}" -C "${root}" config filter.status-race.clean "${clean}"\n    "${realGit}" -C "${root}" config filter.status-race.required true\n    ;;\nesac\nexit $status\n`);
  const oldPath = process.env.PATH;
  process.env.PATH = `${root}${path.delimiter}${oldPath ?? ""}`;
  t.after(() => { process.env.PATH = oldPath; });
  fs.writeFileSync(path.join(root, "a.txt"), "two\n");
  success(await read("workspace_git_read", { op: "status" }));
  assert.equal(fs.existsSync(marker), false, "the late status filter must not execute");
});

test("MISC-8: git read accepts a dangling final symlink as a literal pathspec", async t => {
  const { root, git, read } = fixture(t, true);
  fs.symlinkSync("missing-one", path.join(root, "dangling"));
  git("add", "dangling");
  git("commit", "-qm", "seed");
  fs.unlinkSync(path.join(root, "dangling"));
  fs.symlinkSync("missing-two", path.join(root, "dangling"));
  const result = await read("workspace_git_read", { op: "diff", path: "dangling" });
  const text = success(result);
  assert.match(text, /missing-one/);
  assert.match(text, /missing-two/);
});

test("SEC-12 / MISC-2: create preserves a competing publication at the destination", t => {
  const { root, write } = fixture(t);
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

test("SEC-12 / MISC-2: overlapping append publishers retain every successful append", t => {
  const { root, write } = fixture(t);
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
  success(append("first\n"));
  const file = path.join(root, "notes");
  if (peer.isError) {
    assert.match(peer.content[0].text, /retry/i);
    success(append("second\n"));
  }
  assert.match(fs.readFileSync(file, "utf8"), /second\n/);
  assert.match(fs.readFileSync(file, "utf8"), /first\n/);
  assert.deepEqual(fs.readdirSync(root), ["notes"]);
});

test("SEC-12 / MISC-2: append refuses a snapshot changed by a regular file writer", t => {
  const { root, write } = fixture(t);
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

test("SEC-5 / MISC-1: the original root identity is required even before the first write or list", async t => {
  const { root } = fixture(t);
  const dir = path.join(root, "project");
  fs.mkdirSync(dir);
  const binding = resolveWorkspaceExecRoot(dir);
  // An ordinary re-created directory has a different identity at the same name.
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

test("SEC-5 / MISC-1: write and list refuse a parent whose identity check changes mid-operation", t => {
  const { root, write } = fixture(t);
  const sub = path.join(root, "sub");
  fs.mkdirSync(sub);
  let changed = false;
  const lstat = fs.lstatSync;
  t.mock.method(fs, "lstatSync", function (file, ...options) {
    const stat = lstat(file, ...options);
    if (file === sub && changed) stat.ino += typeof stat.ino === "bigint" ? 1n : 1;
    return stat;
  });
  const open = fs.openSync;
  t.mock.method(fs, "openSync", function (file, flags, ...args) {
    const fd = open(file, flags, ...args);
    if (typeof flags === "number" && (flags & fs.constants.O_EXCL)) changed = true;
    return fd;
  });
  const result = write({ path: "sub/notes", content: "note" }).result;
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /identity changed/i);
  assert.equal(fs.existsSync(path.join(sub, "notes")), false);

  changed = false;
  const opendir = fs.opendirSync;
  t.mock.method(fs, "opendirSync", function (dir, ...options) {
    const handle = opendir(dir, ...options);
    if (dir === sub) changed = true;
    return handle;
  });
  assert.throws(() => workspaceList({ path: "sub" }, root), /identity changed/i);
});

test("SEC-13: list stops enumerating when the result limit is reached", t => {
  const { root } = fixture(t);
  for (let i = 0; i < 80; i++) fs.writeFileSync(path.join(root, String(i)), "");
  let reads = 0;
  const opendir = fs.opendirSync;
  t.mock.method(fs, "opendirSync", function (...args) {
    const handle = opendir(...args);
    const read = handle.readSync.bind(handle);
    handle.readSync = () => { reads++; return read(); };
    return handle;
  });
  assert.match(workspaceList({ limit: 1 }, root), /truncated/i);
  assert.equal(reads, 2);
});

test("SEC-13: the bridge enforces the listing deadline independently of traversal", async t => {
  const { read } = fixture(t);
  const timer = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (callback, delay, ...args) => timer(callback, delay === 10000 ? 0 : delay, ...args));
  const result = await read("workspace_list", {});
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /timed out/i);
});

test("SEC-19: edit validates both string caps and the occurrence limit before file lookup", t => {
  const { write } = fixture(t);
  const cap = WORKSPACE_WRITE_MAX_BYTES;
  const edit = args => write({ path: "missing", target: "x", replacement: "", ...args }, "workspace_edit").result;
  for (const [args, message] of [
    [{ target: "x".repeat(cap + 1) }, /target.*limit/i],
    [{ replacement: "x".repeat(cap + 1) }, /replacement.*limit/i],
    [{ expected_occurrences: 10001 }, /expected_occurrences.*10000/]
  ]) {
    const result = edit(args);
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, message);
  }
  assert.match(edit({ target: "🍊".repeat(cap), expected_occurrences: 10000 }).content[0].text, /does not exist/i);
});

test("MISC-7: append preserves arbitrary original bytes, edit requires valid UTF-8 and preserves BOM", t => {
  const { root, write } = fixture(t);
  const file = path.join(root, "note");
  const bytes = Buffer.from([0x61, 0x80, 0x0a]);
  fs.writeFileSync(file, bytes);
  success(write({ path: "note", mode: "append", content: "!" }).result);
  const expected = Buffer.concat([bytes, Buffer.from("!")]);
  assert.deepEqual(fs.readFileSync(file), expected);
  const edit = () => write({ path: "note", target: "a", replacement: "b" }, "workspace_edit").result;
  assert.equal(edit().isError, true);
  assert.deepEqual(fs.readFileSync(file), expected);
  fs.writeFileSync(file, "\uFEFFa");
  success(edit());
  assert.equal(fs.readFileSync(file, "utf8"), "\uFEFFb");
});

test("MISC-16: absolute root prefixes use the filesystem's case semantics", async t => {
  const { root } = fixture(t);
  const lower = path.join(root, "project");
  const upper = path.join(root, "PROJECT");
  fs.mkdirSync(lower);
  fs.writeFileSync(path.join(lower, "note"), "hello\n");
  const alias = fs.existsSync(upper);
  if (!alias) fs.mkdirSync(upper);
  const result = await callWorkspaceReadTool("workspace_list", { path: upper }, lower);
  if (alias) assert.match(success(result), /note/);
  else assert.equal(result.isError, true);
});

test("write cleanup removes its lock and staged file after verification fails and preserves the first error", t => {
  const { root, write } = fixture(t);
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
  const { root, write } = fixture(t);
  const target = path.join(root, "notes");
  fs.writeFileSync(target, "original\n");
  const module = new URL("../plugins/codex/scripts/lib/workspace-write-tools.mjs", import.meta.url).href;
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import fs from "node:fs";
    const { workspaceWrite } = await import(process.argv[1]);
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      if (to === process.argv[3]) process.exit(42);
      return rename(from, to);
    };
    workspaceWrite({ path: "notes", mode: "append", content: "interrupted\\n" }, process.argv[2]);
  `, module, root, target], { encoding: "utf8", timeout: 15000 });
  assert.equal(child.status, 42, child.stderr);
  assert.equal(fs.statSync(path.join(root, ".notes.fugato-write-lock")).isDirectory(), true);
  success(write({ path: "notes", mode: "append", content: "recovered\n" }).result);
  assert.equal(fs.readFileSync(target, "utf8"), "original\nrecovered\n");
  assert.deepEqual(fs.readdirSync(root), ["notes"]);
});

test("fresh empty locks and unrelated lock entries are preserved, abandoned empty locks are reclaimed", t => {
  const { root, write } = fixture(t);
  const lock = path.join(root, ".notes.fugato-write-lock");
  fs.writeFileSync(path.join(root, "notes"), "one");
  const append = () => write({ path: "notes", mode: "append", content: " two" }).result;
  fs.mkdirSync(lock);
  assert.match(append().content[0].text, /locked for writing/i);
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(lock, old, old);
  success(append());
  fs.mkdirSync(lock);
  const other = path.join(lock, "unrelated");
  fs.writeFileSync(other, "keep");
  fs.utimesSync(lock, old, old);
  assert.match(append().content[0].text, /locked for writing/i);
  assert.equal(fs.readFileSync(other, "utf8"), "keep");
});

test("create falls back to exclusive no-follow publication on unsupported hard links", t => {
  const { root, write } = fixture(t);
  let code, racing = false;
  t.mock.method(fs, "linkSync", (_from, to) => {
    if (racing) fs.writeFileSync(to, "first", { flag: "wx" });
    throw Object.assign(new Error("link unavailable"), { code });
  });
  const open = fs.openSync;
  const opens = [];
  t.mock.method(fs, "openSync", (name, flags, mode) => {
    if (path.dirname(name) === root && typeof flags === "number") opens.push({ name, flags });
    return open(name, flags, mode);
  });
  for (code of ["EPERM", "ENOTSUP", "EXDEV"]) {
    const target = path.join(root, code);
    success(write({ path: code, content: "完整\n" }).result);
    assert.equal(fs.readFileSync(target, "utf8"), "完整\n");
    const required = fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0);
    assert.ok(opens.some(({ name, flags }) => name === target && (flags & required) === required));
  }
  racing = true;
  const result = write({ path: "race", content: "second" }).result;
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /already exists/i);
  assert.equal(fs.readFileSync(path.join(root, "race"), "utf8"), "first");
  assert.deepEqual(fs.readdirSync(root).sort(), ["ENOTSUP", "EPERM", "EXDEV", "race"]);
});

test("an interrupted fallback removes its placeholder and staged file", t => {
  const { root, write } = fixture(t);
  const file = path.join(root, "note");
  t.mock.method(fs, "linkSync", () => { throw Object.assign(new Error("link unavailable"), { code: "ENOTSUP" }); });
  const open = fs.openSync;
  let destinationFd;
  t.mock.method(fs, "openSync", (name, flags, mode) => {
    const fd = open(name, flags, mode);
    if (name === file) destinationFd = fd;
    return fd;
  });
  const writeFile = fs.writeFileSync;
  t.mock.method(fs, "writeFileSync", (target, ...args) => {
    if (target === destinationFd) {
      writeFile(target, ...args);
      throw new Error("interrupted fallback");
    }
    return writeFile(target, ...args);
  });
  const create = () => write({ path: "note", content: "complete" }).result;
  assert.match(create().content[0].text, /interrupted fallback/);
  assert.deepEqual(fs.readdirSync(root), []);
});
