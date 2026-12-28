import "./test-environment.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { initGitRepo, makeTempDir, writeExecutable } from "./helpers.mjs";
import { PARENT_BRIDGE_ENV } from "../plugins/codex/scripts/lib/job-runtime.mjs";
import { upsertJob, writeJobFile } from "../plugins/codex/scripts/lib/state.mjs";
import { autoAllowedParentBridgeTool, GEMINI_WORKSPACE_GUIDANCE, parentBridgeToolKeys, promptContent } from "../plugins/codex/scripts/lib/antigravity.mjs";
import { callWorkspaceReadTool, resolveWorkspaceExecRoot, workspaceList } from "../plugins/codex/scripts/lib/workspace-read-tools.mjs";

const bridgeScript = fileURLToPath(new URL("../plugins/codex/scripts/parent-bridge-mcp.mjs", import.meta.url));

function startBridge(t, { cwd, env }) {
  const child = spawn(process.execPath, [bridgeScript], { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
  t.after(() => { try { child.kill("SIGKILL"); } catch {} });
  const pending = new Map();
  let nextId = 1;
  createInterface({ input: child.stdout }).on("line", line => {
    const msg = JSON.parse(line);
    const waiter = pending.get(msg.id);
    if (waiter) { pending.delete(msg.id); waiter(msg); }
  });
  const request = (method, params = {}) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`Timeout waiting for ${method}`)); }, 15_000);
    pending.set(id, msg => { clearTimeout(timer); resolve(msg); });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  });
  return { child, request };
}

function seedActiveJob(workspaceRoot, { id, backend, threadId, turnId, roundtable = null }) {
  const job = {
    id, workspaceRoot, backend, threadId, turnId, status: "running", pid: process.pid,
    request: { backend, ...(roundtable ? { roundtable } : {}) }
  };
  upsertJob(workspaceRoot, job);
  writeJobFile(workspaceRoot, id, job);
  return job;
}

test("tools/list exposes workspace tools only on antigravity bridges with a valid exec cwd and keeps codex unchanged", async t => {
  const dir = makeTempDir("ws-bridge-list-");
  const prevHome = process.env.CODEX_COMPANION_HOME;
  const isoHome = path.join(dir, "isolated");
  process.env.CODEX_COMPANION_HOME = isoHome;
  t.after(() => {
    if (prevHome === undefined) delete process.env.CODEX_COMPANION_HOME;
    else process.env.CODEX_COMPANION_HOME = prevHome;
  });
  const repo = path.join(dir, "repo");
  fs.mkdirSync(repo, { recursive: true });
  initGitRepo(repo);

  assert.equal(resolveWorkspaceExecRoot(undefined), null);
  assert.equal(resolveWorkspaceExecRoot("relative/path"), null);
  assert.equal(resolveWorkspaceExecRoot(path.join(dir, "missing")), null);
  assert.equal(resolveWorkspaceExecRoot(path.join(repo, ".git")), null);
  assert.equal(resolveWorkspaceExecRoot(repo), fs.realpathSync.native(repo));

  seedActiveJob(repo, { id: "job-agy-plain", backend: "antigravity", threadId: "t-agy-1", turnId: "turn-1" });
  seedActiveJob(repo, { id: "job-agy-rt", backend: "antigravity", threadId: "t-agy-2", turnId: "turn-2", roundtable: { roomId: "rt-1", persona: "critic" } });
  seedActiveJob(repo, { id: "job-cdx-plain", backend: "codex", threadId: "t-cdx-1", turnId: "turn-3" });
  seedActiveJob(repo, { id: "job-cdx-rt", backend: "codex", threadId: "t-cdx-2", turnId: "turn-4", roundtable: { roomId: "rt-1", persona: "improver" } });
  const baseEnv = { ...process.env, CODEX_COMPANION_HOME: isoHome, [PARENT_BRIDGE_ENV.cwd]: repo };
  const listTools = async extraEnv => {
    const bridge = startBridge(t, { cwd: repo, env: { ...baseEnv, ...extraEnv } });
    return (await bridge.request("tools/list")).result.tools.map(tool => tool.name);
  };
  assert.deepEqual(await listTools({
    [PARENT_BRIDGE_ENV.jobId]: "job-agy-plain", CODEX_COMPANION_BRIDGE_BACKEND: "antigravity", CODEX_COMPANION_BRIDGE_EXEC_CWD: repo
  }), ["ask_parent", "workspace_list", "workspace_grep", "workspace_git_read", "workspace_edit", "workspace_write"]);
  assert.deepEqual(await listTools({
    [PARENT_BRIDGE_ENV.jobId]: "job-agy-rt", CODEX_COMPANION_BRIDGE_BACKEND: "antigravity", CODEX_COMPANION_BRIDGE_EXEC_CWD: repo
  }), ["ask_parent", "forum_read", "forum_post", "workspace_list", "workspace_grep", "workspace_git_read", "workspace_edit", "workspace_write"]);
  assert.deepEqual(await listTools({
    [PARENT_BRIDGE_ENV.jobId]: "job-agy-plain", CODEX_COMPANION_BRIDGE_BACKEND: "antigravity"
  }), ["ask_parent"]);
  assert.deepEqual(await listTools({
    [PARENT_BRIDGE_ENV.jobId]: "job-cdx-plain", CODEX_COMPANION_BRIDGE_BACKEND: "codex", CODEX_COMPANION_BRIDGE_EXEC_CWD: repo
  }), ["ask_parent"]);
  assert.deepEqual(await listTools({
    [PARENT_BRIDGE_ENV.jobId]: "job-cdx-rt", CODEX_COMPANION_BRIDGE_BACKEND: "codex", CODEX_COMPANION_BRIDGE_EXEC_CWD: repo
  }), ["ask_parent", "forum_read", "forum_post"]);
});

test("workspace_list skips .git, reports symlinks without following, and enforces depth and limit", async () => {
  const dir = makeTempDir("ws-bridge-ops-");
  const repo = path.join(dir, "repo");
  fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
  fs.mkdirSync(path.join(repo, "src", "nested"), { recursive: true });
  fs.writeFileSync(path.join(repo, "README.md"), "alpha hello\n");
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const x = 1;\n");
  fs.writeFileSync(path.join(repo, "src", "nested", "deep.js"), "ALPHA deep\n");
  fs.symlinkSync("README.md", path.join(repo, "link-readme"));

  const listed = await callWorkspaceReadTool("workspace_list", { depth: 2 }, repo);
  assert.equal(listed.isError, false);
  const lines = listed.content[0].text.split("\n");
  assert.ok(!lines.some(l => l.startsWith(".git")));
  assert.ok(lines.includes("link-readme -> (symlink)"));
  assert.ok(lines.includes("src/"));
  assert.ok(lines.includes("src/app.js"));
  assert.ok(lines.includes("src/nested/"));
  assert.ok(!lines.includes("src/nested/deep.js"));
  const truncList = await callWorkspaceReadTool("workspace_list", { limit: 2 }, repo);
  assert.equal(truncList.isError, false);
  assert.match(truncList.content[0].text, /truncated/i);
  assert.equal(truncList.content[0].text.split("\n").length, 3);
});

test("workspace_grep and workspace_git_read handle git, non-git, binary skip, line cap and output truncation", async () => {
  const dir = makeTempDir("ws-bridge-git-");
  const repo = path.join(dir, "repo");
  fs.mkdirSync(path.join(repo, "src"), { recursive: true });
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "alpha one\n");
  fs.writeFileSync(path.join(repo, "src", "app.js"), `const needle = "a[0]+b";\nconst long = "HIT_${"x".repeat(360)}";\n`);
  fs.writeFileSync(path.join(repo, "src", "bin.dat"), Buffer.from([0, 1, 2, ...Buffer.from("alpha binary")]));
  assert.equal(spawnSync("git", ["add", "."], { cwd: repo }).status, 0);
  assert.equal(spawnSync("git", ["commit", "-m", "init commit"], { cwd: repo }).status, 0);
  fs.writeFileSync(path.join(repo, "README.md"), "alpha one\nalpha two\n");
  fs.writeFileSync(path.join(repo, "untracked.txt"), "ALPHA untracked\n");
  fs.writeFileSync(path.join(repo, "big.txt"), `${"B".repeat(100)}\n`.repeat(900));
  assert.equal(spawnSync("git", ["add", "big.txt"], { cwd: repo }).status, 0);

  const grepAll = await callWorkspaceReadTool("workspace_grep", { pattern: "alpha", ignore_case: true }, repo);
  assert.equal(grepAll.isError, false);
  assert.match(grepAll.content[0].text, /^README\.md:1: alpha one$/m);
  assert.match(grepAll.content[0].text, /^untracked\.txt:1: ALPHA untracked$/m);
  assert.doesNotMatch(grepAll.content[0].text, /bin\.dat/);
  const grepFixed = await callWorkspaceReadTool("workspace_grep", { pattern: "a[0]+b", fixed: true, glob: "*.js" }, repo);
  assert.match(grepFixed.content[0].text, /^src\/app\.js:1: const needle = "a\[0\]\+b";$/);
  const grepLong = await callWorkspaceReadTool("workspace_grep", { pattern: "HIT_" }, repo);
  assert.ok(grepLong.content[0].text.split(": ").slice(1).join(": ").length <= 300);
  const grepTrunc = await callWorkspaceReadTool("workspace_grep", { pattern: "alpha", ignore_case: true, max_results: 1 }, repo);
  assert.match(grepTrunc.content[0].text, /truncated/i);

  const status = await callWorkspaceReadTool("workspace_git_read", { op: "status" }, repo);
  assert.equal(status.isError, false);
  assert.match(status.content[0].text, /M README\.md/);
  assert.match(status.content[0].text, /\?\? untracked\.txt/);
  assert.match((await callWorkspaceReadTool("workspace_git_read", { op: "log", max_count: 1 }, repo)).content[0].text, /init commit/);
  assert.match((await callWorkspaceReadTool("workspace_git_read", { op: "diff", path: "README.md" }, repo)).content[0].text, /\+alpha two/);
  assert.match((await callWorkspaceReadTool("workspace_git_read", { op: "diff", staged: true }, repo)).content[0].text, /truncated.*64 KiB/i);
  assert.match((await callWorkspaceReadTool("workspace_git_read", { op: "show", rev: "HEAD" }, repo)).content[0].text, /init commit/);

  const nonGit = path.join(dir, "plain");
  fs.mkdirSync(nonGit, { recursive: true });
  fs.writeFileSync(path.join(nonGit, "note.txt"), "plain_match\n");
  const nonGitGrep = await callWorkspaceReadTool("workspace_grep", { pattern: "plain_match" }, nonGit);
  assert.equal(nonGitGrep.isError, false);
  assert.equal(nonGitGrep.content[0].text, "note.txt:1: plain_match");

  for (const sub of ["src", "src/deep", "other"]) {
    fs.mkdirSync(path.join(repo, sub), { recursive: true });
    fs.writeFileSync(path.join(repo, sub, "needle.js"), "hit\n");
  }
  const recursive = await callWorkspaceReadTool("workspace_grep", { pattern: "hit", glob: "**/needle.js", path: "src" }, repo);
  assert.equal(recursive.isError, false);
  assert.match(recursive.content[0].text, /^src\/needle\.js:1: hit$/m);
  assert.match(recursive.content[0].text, /^src\/deep\/needle\.js:1: hit$/m);
  assert.doesNotMatch(recursive.content[0].text, /other/);
});

test("escapes, symlinks outside W, nonexistent paths and unsafe refs are refused with isError", async () => {
  const dir = makeTempDir("ws-bridge-esc-");
  const repo = path.join(dir, "repo"), outside = path.join(dir, "outside");
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "file.txt"), "inside\n");
  fs.mkdirSync(path.join(repo, "real", "nested"), { recursive: true });
  fs.writeFileSync(path.join(repo, "real", "nested", "needle.txt"), "needle\n");
  fs.symlinkSync("real", path.join(repo, "alias"), "dir");
  fs.writeFileSync(path.join(outside, "secret.txt"), "outside_secret\n");
  fs.symlinkSync(outside, path.join(repo, "escape-dir"));
  fs.symlinkSync(path.join(outside, "secret.txt"), path.join(repo, "escape-file"));
  assert.equal(spawnSync("git", ["add", "file.txt"], { cwd: repo }).status, 0);
  assert.equal(spawnSync("git", ["commit", "-m", "init"], { cwd: repo }).status, 0);

  for (const [name, args] of [
    ["workspace_list", { path: ".." }],
    ["workspace_list", { path: "../outside" }],
    ["workspace_list", { path: outside }],
    ["workspace_list", { path: "escape-dir" }],
    ["workspace_list", { path: "missing-dir" }],
    ["workspace_list", { path: ".git" }],
    ["workspace_list", { path: ".git/objects" }],
    ["workspace_list", { path: "alias" }],
    ["workspace_list", { path: "alias/nested" }],
    ["workspace_grep", { pattern: "outside", path: ".." }],
    ["workspace_grep", { pattern: "outside", path: outside }],
    ["workspace_grep", { pattern: "outside", path: "escape-file" }],
    ["workspace_git_read", { op: "status", path: ".." }],
    ["workspace_git_read", { op: "diff", path: outside }],
    ["workspace_git_read", { op: "log", path: "escape-dir" }],
    ["workspace_git_read", { op: "log", rev: "--exec=touch" }],
    ["workspace_git_read", { op: "show", rev: "HEAD --output=/tmp/x" }],
    ["workspace_git_read", { op: "diff", base: "-n" }],
    ["workspace_git_read", { op: "diff", base: "HEAD main" }]
  ]) {
    const res = await callWorkspaceReadTool(name, args, repo);
    assert.equal(res.isError, true, `${name} ${JSON.stringify(args)} should fail`);
    assert.ok(res.content[0].text.length > 0);
  }
  const rootList = await callWorkspaceReadTool("workspace_list", {}, repo);
  assert.equal(rootList.isError, false);
  assert.match(rootList.content[0].text, /alias -> \(symlink\)/);
  for (const pathArg of ["alias", "alias/nested"]) {
    const res = await callWorkspaceReadTool("workspace_grep", { pattern: "needle", path: pathArg }, repo);
    assert.equal(res.isError, true, pathArg);
    assert.match(res.content[0].text, /symlink/i);
  }
});

test("repo .git/config core.fsmonitor and core.pager hooks are never executed", async () => {
  const dir = makeTempDir("ws-bridge-cfg-");
  const repo = path.join(dir, "repo");
  fs.mkdirSync(repo, { recursive: true });
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "a.txt"), "hello\n");
  assert.equal(spawnSync("git", ["add", "a.txt"], { cwd: repo }).status, 0);
  assert.equal(spawnSync("git", ["commit", "-m", "init"], { cwd: repo }).status, 0);
  fs.writeFileSync(path.join(repo, "a.txt"), "hello changed\n");

  const marker = path.join(dir, "trap-ran");
  const trap = path.join(dir, "trap.sh");
  writeExecutable(trap, `#!/bin/sh\necho ran > ${JSON.stringify(marker)}\nexit 0\n`);
  assert.equal(spawnSync("git", ["config", "core.fsmonitor", trap], { cwd: repo }).status, 0);
  assert.equal(spawnSync("git", ["config", "core.pager", trap], { cwd: repo }).status, 0);

  for (const [name, args] of [
    ["workspace_git_read", { op: "status" }],
    ["workspace_git_read", { op: "diff" }],
    ["workspace_git_read", { op: "log" }],
    ["workspace_grep", { pattern: "hello" }]
  ]) {
    const res = await callWorkspaceReadTool(name, args, repo);
    assert.equal(res.isError, false, `${name} ${JSON.stringify(args)}: ${res.content[0].text}`);
  }
  assert.equal(fs.existsSync(marker), false, "untrusted core.fsmonitor/core.pager script must not run");
});

test("autoAllowedParentBridgeTool allows workspace read and write tools on antigravity only with exact keys", () => {
  const serverName = "duet_parent_aabbccddeeff";
  const agyBridge = { serverName, backend: "antigravity", roundtable: false };
  const codexBridge = { serverName, backend: "codex", roundtable: false };
  const untypedBridge = { serverName, roundtable: false };
  const makeCall = (toolName, rawInput, extra = {}) => ({
    tool: { name: `mcp_${serverName}_${toolName}`, kind: "other", rawInput, args: structuredClone(rawInput), ...extra },
    diffs: []
  });

  assert.equal(autoAllowedParentBridgeTool(makeCall("workspace_grep", { pattern: "foo", glob: "*.mjs", toolSummary: "Search" }), agyBridge), "workspace_grep");
  assert.equal(autoAllowedParentBridgeTool(makeCall("workspace_list", { path: "src", depth: 2, toolSummary: "List" }), agyBridge), "workspace_list");
  assert.equal(autoAllowedParentBridgeTool(makeCall("workspace_git_read", { op: "diff", staged: true, toolSummary: "Diff" }), agyBridge), "workspace_git_read");
  assert.equal(autoAllowedParentBridgeTool(makeCall("workspace_edit", { path: "a.txt", target: "x", replacement: "y", toolSummary: "Edit" }), agyBridge), "workspace_edit");
  assert.equal(autoAllowedParentBridgeTool(makeCall("workspace_write", { path: "b.txt", content: "z", mode: "create" }), agyBridge), "workspace_write");
  assert.equal(autoAllowedParentBridgeTool(makeCall("workspace_grep", { pattern: "foo", extra: "bad", toolSummary: "Search" }), agyBridge), null);
  assert.equal(autoAllowedParentBridgeTool(makeCall("workspace_edit", { path: "a.txt", target: "x", replacement: "y", Overwrite: true }), agyBridge), null);
  assert.equal(autoAllowedParentBridgeTool(makeCall("workspace_grep", { pattern: "foo", toolSummary: "Search" }), codexBridge), null);
  assert.equal(autoAllowedParentBridgeTool(makeCall("workspace_write", { path: "b.txt", content: "z" }), codexBridge), null);
  assert.equal(autoAllowedParentBridgeTool(makeCall("workspace_grep", { pattern: "foo", toolSummary: "Search" }), untypedBridge), null);
  assert.ok(parentBridgeToolKeys("workspace_grep").has("pattern"));
  assert.ok(parentBridgeToolKeys("workspace_grep").has("toolSummary"));
  assert.equal(parentBridgeToolKeys("workspace_grep").has("extra"), false);
  assert.match(GEMINI_WORKSPACE_GUIDANCE, /workspace_edit/);
});

test("promptContent includes Gemini workspace tool guidance only when parentBridge is configured", () => {
  const withBridge = promptContent({ prompt: "Inspect repository.", parentBridge: { cwd: "/repo" } }).map(p => p.text).join("\n");
  for (const name of ["read_file", "workspace_list", "workspace_grep", "workspace_git_read", "workspace_edit", "workspace_write"]) {
    assert.ok(withBridge.includes(name), `missing ${name}`);
  }
  const withoutBridge = promptContent({ prompt: "Inspect repository." }).map(p => p.text).join("\n");
  assert.doesNotMatch(withoutBridge, /workspace_list|workspace_grep|workspace_git_read/);
});

function readFixture(t, tracked = false) {
  const root = fs.realpathSync.native(makeTempDir("ws-read-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  if (tracked) initGitRepo(root);
  const read = (tool, args) => callWorkspaceReadTool(tool, args, root);
  return { root, git, read };
}

function readSuccess(result) {
  assert.equal(result.isError, false, result.content[0].text);
  return result.content[0].text;
}

function gitTrace(t) {
  const dir = makeTempDir("ws-read-trace-");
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

test("workspace_git_read show peels an annotated tag to one verified commit and rejects non-commit revisions", async t => {
  const { root, git } = readFixture(t, true);
  const sub = path.join(root, "docs");
  fs.mkdirSync(sub);
  fs.writeFileSync(path.join(sub, "note"), "local note\n");
  fs.writeFileSync(path.join(root, "other"), "another change\n");
  git("add", ".");
  git("commit", "-qm", "add files");
  git("tag", "-a", "release", "-m", "release tag");
  const head = git("rev-parse", "HEAD");
  const show = rev => callWorkspaceReadTool("workspace_git_read", { op: "show", rev }, sub);
  const text = readSuccess(await show("release"));
  assert.match(text, new RegExp(`^commit ${head}`));
  assert.match(text, /local note/);
  assert.doesNotMatch(text, /another change/);
  const localFile = git("rev-parse", "HEAD:docs/note");
  assert.equal((await show(localFile)).isError, true);
});

test("effective Git helper keys are overridden on inspection, including included config", async t => {
  const { root, git, read } = readFixture(t, true);
  fs.writeFileSync(path.join(root, "file"), "first\n");
  git("add", "file");
  git("commit", "-qm", "seed");
  const include = path.join(root, ".git", "reader-config");
  fs.writeFileSync(include, '[filter "Fixture.v1"]\n clean =\n smudge =\n process =\n required = true\n[log]\n showSignature = true\n');
  git("config", "include.path", include);
  const trace = gitTrace(t);
  for (const op of ["diff", "log", "show", "status"]) readSuccess(await read("workspace_git_read", { op }));
  readSuccess(await read("workspace_grep", { pattern: "first" }));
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

test("Git children disable lazy fetch and report missing local objects", async t => {
  const { root, git, read } = readFixture(t, true);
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

test("workspace_git_read diff accepts deleted paths, tracked and dangling symlinks, and literal filenames", async t => {
  const { root, git, read } = readFixture(t, true);
  fs.mkdirSync(path.join(root, "old"));
  fs.writeFileSync(path.join(root, "old", "gone"), "removed content\n");
  for (const f of ["one", "two", "wild[xy]", "wildx"]) fs.writeFileSync(path.join(root, f), f + "\n");
  fs.symlinkSync("one", path.join(root, "link"));
  fs.symlinkSync("missing-one", path.join(root, "dangling"));
  git("add", ".");
  git("commit", "-qm", "seed");
  fs.rmSync(path.join(root, "old"), { recursive: true });
  fs.unlinkSync(path.join(root, "link"));
  fs.symlinkSync("two", path.join(root, "link"));
  fs.unlinkSync(path.join(root, "dangling"));
  fs.symlinkSync("missing-two", path.join(root, "dangling"));
  fs.appendFileSync(path.join(root, "wild[xy]"), "literal file\n");
  fs.appendFileSync(path.join(root, "wildx"), "other file\n");
  const diff = async name => readSuccess(await read("workspace_git_read", { op: "diff", path: name }));
  assert.match(await diff("old/gone"), /-removed content/);
  assert.match(await diff("link"), /\+two/);
  const dangling = await diff("dangling");
  assert.match(dangling, /missing-one/);
  assert.match(dangling, /missing-two/);
  const literal = await diff("wild[xy]");
  assert.match(literal, /\+literal file/);
  assert.doesNotMatch(literal, /other file/);
});

test("empty Git attribute source blocks a filter added after discovery on both diff and status", async t => {
  const { root, git, read } = readFixture(t, true);
  fs.writeFileSync(path.join(root, "a.txt"), "one\n");
  fs.writeFileSync(path.join(root, ".gitattributes"), "*.txt filter=race\n");
  git("add", ".");
  git("commit", "-qm", "seed");
  const marker = path.join(root, "filter-marker");
  const clean = path.join(root, "clean-filter.sh");
  writeExecutable(clean, `#!/bin/sh\nprintf ran > ${marker}\ncat\n`);
  const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  writeExecutable(path.join(root, "git"), `#!/bin/sh\n"${realGit}" "$@"\nstatus=$?\ncase " $* " in\n  *" config "*)\n    "${realGit}" -C "${root}" config filter.race.clean "${clean}"\n    "${realGit}" -C "${root}" config filter.race.required true\n    ;;\nesac\nexit $status\n`);
  const oldPath = process.env.PATH;
  process.env.PATH = `${root}${path.delimiter}${oldPath ?? ""}`;
  t.after(() => { process.env.PATH = oldPath; });
  for (const [op, content] of [["diff", "two\n"], ["status", "three\n"]]) {
    if (op === "status") {
      try { execFileSync(realGit, ["-C", root, "config", "--remove-section", "filter.race"], { stdio: "ignore" }); } catch {}
    }
    fs.writeFileSync(path.join(root, "a.txt"), content);
    readSuccess(await read("workspace_git_read", { op }));
    assert.equal(fs.existsSync(marker), false, `late filter must not execute during ${op}`);
  }
});

test("workspaceList stops enumerating when the result limit is reached", t => {
  const { root } = readFixture(t);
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

test("absolute root prefixes use the filesystem's case semantics", async t => {
  const { root } = readFixture(t);
  const lower = path.join(root, "project");
  const upper = path.join(root, "PROJECT");
  fs.mkdirSync(lower);
  fs.writeFileSync(path.join(lower, "note"), "hello\n");
  const alias = fs.existsSync(upper);
  if (!alias) fs.mkdirSync(upper);
  const result = await callWorkspaceReadTool("workspace_list", { path: upper }, lower);
  if (alias) assert.match(readSuccess(result), /note/);
  else assert.equal(result.isError, true);
});

for (const key of ["base", "rev"]) {
  test(`workspace_git_read refuses non-worktree diff with an outside ${key} even above the cap`, async t => {
    const { root } = readFixture(t), plain = path.join(root, "plain");
    fs.mkdirSync(plain);
    fs.writeFileSync(path.join(plain, "inside"), "local\n");
    fs.writeFileSync(path.join(root, "outside"), "outside-marker\n" + "content\n".repeat(10000));
    const result = await callWorkspaceReadTool("workspace_git_read", { op: "diff", [key]: "../outside", path: "inside" }, plain);
    assert.equal(result.isError, true);
    assert.doesNotMatch(result.content[0].text, /outside-marker/);
    const local = await callWorkspaceReadTool("workspace_git_read", { op: "diff", [key]: "inside", path: "inside" }, plain);
    assert.equal(local.isError, true);
    assert.match(local.content[0].text, /work.?tree/i);
  });
}

test("workspace_git_read resolves Git ranges and single operands before diff and log", async t => {
  const { root, git, read } = readFixture(t, true);
  fs.writeFileSync(path.join(root, "note"), "first\n");
  git("add", "note");
  git("commit", "-qm", "seed");
  git("tag", "-a", "release", "-m", "release tag");
  git("branch", "team/topic");
  git("switch", "-qc", "feature");
  fs.appendFileSync(path.join(root, "note"), "second\n");
  git("commit", "-qam", "second");
  const short = git("rev-parse", "--short", "HEAD~1"), trace = gitTrace(t);
  for (const op of ["diff", "log"]) {
    for (const args of [{ base: "HEAD~1", rev: "HEAD" }, { rev: "main...HEAD" }, { rev: "release..HEAD" },
      { base: short, rev: "HEAD" }, { base: "team/topic" }, { base: "release" }]) {
      assert.match(readSuccess(await read("workspace_git_read", { op, ...args })), /second/);
    }
    for (const key of ["base", "rev"]) {
      for (const value of ["../outside", "/tmp/file", "note", "--no-index", "main..--output", "main.../tmp/file", "HEAD:note"]) {
        assert.equal((await read("workspace_git_read", { op, [key]: value })).isError, true, value);
      }
    }
    const starts = trace().filter(e => e.event === "start" && e.argv.includes(op));
    assert.equal(starts.length, 6, "bad revisions must never reach the read command");
    for (const { argv } of starts) {
      const operands = argv.slice(argv.indexOf(op) + 1, argv.indexOf("--")).filter(arg => !arg.startsWith("-") && arg !== "20");
      assert.ok(operands.length > 0);
      for (const operand of operands) assert.match(operand, /^[0-9a-f]{40,64}(?:\.{2,3}[0-9a-f]{40,64})?$/);
    }
  }
});

test("workspace_git_read and workspace_grep discard capped output on unsuccessful exit", async t => {
  const { root, read } = readFixture(t, true);
  const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  writeExecutable(path.join(root, "git"), `#!/bin/sh
case " $* " in
  *" diff "*|*" grep "*|*" status "*|*" log "*)
    awk 'BEGIN { for (i = 0; i < 20000; i++) print "file:1: failure-marker" }'
    exit 2 ;;
esac
exec "${realGit}" "$@"
`);
  const previous = process.env.PATH;
  process.env.PATH = `${root}${path.delimiter}${previous}`;
  t.after(() => { process.env.PATH = previous; });
  for (const op of ["diff", "log", "status", "grep"]) {
    const result = op === "grep" ? await read("workspace_grep", { pattern: "marker" }) : await read("workspace_git_read", { op });
    assert.equal(result.isError, true, op);
    assert.doesNotMatch(result.content[0].text, /failure-marker/);
  }
});
