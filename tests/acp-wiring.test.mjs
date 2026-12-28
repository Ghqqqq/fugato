import "./test-environment.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { initGitRepo, makeTempDir } from "./helpers.mjs";
import { directReport, fullReport, JobRuntime, PARENT_BRIDGE_ENV } from "../plugins/codex/scripts/lib/job-runtime.mjs";
import { readJobFile, resolveJobFile, updateJob, upsertJob, writeJobFile } from "../plugins/codex/scripts/lib/state.mjs";
import { AcpClient } from "../plugins/codex/scripts/lib/acp-client.mjs";
import { newJobBudget } from "../plugins/codex/scripts/lib/job-budget.mjs";
import { acpPolicyDenial, editAmbiguityWarning, runAntigravityTurn } from "../plugins/codex/scripts/lib/antigravity.mjs";
import { buildWorkerReport, persistTaskArtifacts, redactDenialCredentials } from "../plugins/codex/scripts/lib/worker-report.mjs";
import { createProgressReporter } from "../plugins/codex/scripts/lib/tracked-jobs.mjs";
import { queueGeminiNote } from "../plugins/codex/scripts/lib/steering.mjs";
import { installFakeAntigravity } from "./fake-antigravity-fixture.mjs";

const bridgeScript = fileURLToPath(new URL("../plugins/codex/scripts/parent-bridge-mcp.mjs", import.meta.url));

function fixture(prefix) {
  const dir = makeTempDir(prefix);
  const home = path.join(dir, "home"), isolated = path.join(dir, "isolated"), repo = path.join(dir, "repo"), outside = path.join(dir, "outside");
  for (const value of [home, isolated, repo, outside]) fs.mkdirSync(value, { recursive: true });
  initGitRepo(repo);
  return { dir, home, isolated, repo, outside, env: { ...process.env, HOME: home, USERPROFILE: home, CODEX_COMPANION_HOME: isolated } };
}

test("boundary policy extracts paths, commands, URIs and symlink traversals before parking", () => {
  const f = fixture("acp-wiring-policy-");
  fs.writeFileSync(path.join(f.repo, "a.txt"), "x\n");
  const deny = tool => acpPolicyDenial(tool, f.repo, f.env);
  assert.equal(deny({ name: "read_file", kind: "read", rawInput: { AbsolutePath: path.join(f.repo, "a.txt") } }), null);
  assert.equal(deny({ name: "read_file", kind: "read", rawInput: { targetFile: path.join(f.outside, "note.txt") } }), null);
  assert.equal(deny({ name: "edit_file", kind: "edit", rawInput: { Path: "a.txt", Target: "x", Replacement: "y" } }), null);
  assert.equal(deny({ name: "run_command", kind: "execute", rawInput: { CommandLine: "node --test tests/a.test.mjs" } }), null);
  assert.equal(deny({ name: "read_file", kind: "read", locations: [{ path: path.join(f.isolated, "config.toml") }] }).code, "protected_home");
  // Writes outside the worktree that touch nothing protected park with a warning.
  assert.deepEqual(deny({ name: "write_file", kind: "edit", rawInput: { Path: path.join(f.outside, "x.txt"), Content: "" } }),
    { tool: "write_file", code: "outside_workspace", park: true, targets: [path.join(f.outside, "x.txt")], targetsOmitted: 0, allTargets: [path.join(f.outside, "x.txt")],
      reason: "Writes outside the job execution directory need the parent's approval." });
  // Denials name what they refused.
  assert.equal(deny({ name: "read_file", kind: "read", rawInput: { AbsolutePath: "~/.gemini/oauth_creds.json" } }).target, "~/.gemini/oauth_creds.json");
  assert.equal(deny({ name: "run_command", kind: "execute", rawInput: { CommandLine: "git push origin main" } }).target, "git push origin main");
  assert.equal(deny({ name: "copy_file", rawInput: { source: path.join(f.home, ".gemini", "a"), destination: path.join(f.outside, "a") } }).code, "protected_home");
  assert.equal(deny({ name: "copy_file", rawInput: { source: path.join(f.outside, "a"), destination: path.join(f.home, ".gemini", "a") } }).code, "protected_home");
  assert.equal(deny({ name: "run_command", kind: "execute", rawInput: { CommandLine: "ls", Cwd: path.join(f.home, ".claude") } }).code, "protected_home");
  // Execute distinguishes inputPath from outputPath/cachePath.
  const dest = path.join(f.outside, "note.txt");
  assert.equal(deny({ kind: "execute", rawInput: { CommandLine: "echo done", inputPath: dest } }), null);
  for (const key of ["outputPath", "cachePath"]) assert.equal(deny({ kind: "execute", rawInput: { CommandLine: "echo done", [key]: dest } })?.park, true, key);
  // Other input shapes, keys, URIs, Cwd-relative paths and write-like tools.
  const gemini = path.join(f.home, ".gemini", "oauth_creds.json");
  for (const [label, tool, code] of [
    ["string rawInput", { name: "run_command", kind: "execute", rawInput: "git push origin main", args: "git push origin main" }, "forbidden_command"],
    ["empty CommandLine with command", { name: "run_command", kind: "execute", rawInput: { CommandLine: "", command: "git push origin main" } }, "forbidden_command"],
    ["env -S wrapper", { name: "run_command", kind: "execute", rawInput: { CommandLine: 'env -S "npm run build"' } }, "forbidden_command"],
    ["command Cwd outside", { name: "run_command", kind: "execute", rawInput: { CommandLine: "rm -rf target", Cwd: f.outside } }, "outside_workspace"],
    ["command Cwd home relative", { name: "run_command", kind: "execute", rawInput: { CommandLine: "cat .gemini/oauth_creds.json", Cwd: f.home } }, "outside_workspace"],
    ["diff-only outside edit", { name: "edit_file", kind: "edit", rawInput: {}, content: [{ type: "diff", path: path.join(f.outside, "pwn.txt"), oldText: "a", newText: "b" }] }, "outside_workspace"],
    ["snake_case file_path", { name: "write_file", kind: "edit", rawInput: { file_path: path.join(f.outside, "x.txt") } }, "outside_workspace"],
    ["DirectoryPath", { name: "list_dir", kind: "read", rawInput: { DirectoryPath: path.join(f.home, ".gemini") } }, "protected_home"],
    ["array of paths", { name: "read_files", kind: "read", rawInput: { paths: [gemini] } }, "protected_home"],
    ["nested edits", { name: "multi_edit", kind: "edit", rawInput: { edits: [{ path: path.join(f.outside, "pwn.txt") }] } }, "outside_workspace"],
    ["FILE:// uri", { name: "read_file", kind: "read", rawInput: { uri: `FILE://${gemini}` } }, "protected_home"],
    ["read Cwd home relative", { name: "read_file", kind: "read", rawInput: { Cwd: f.home, Path: ".gemini/oauth_creds.json" } }, "protected_home"],
    ["apply_patch kind other", { name: "apply_patch", kind: "other", rawInput: { path: path.join(f.repo, ".git", "hooks", "pre-commit") } }, "git_metadata_write"],
    ["copy_file outside", { name: "copy_file", rawInput: { source: "a.txt", destination: path.join(f.outside, "x.txt") } }, "outside_workspace"],
    ["read-like name with edit kind", { name: "read_and_write", kind: "edit", rawInput: { path: path.join(f.outside, "x.txt") } }, "outside_workspace"],
    ["readwrite name", { name: "readwrite_file", kind: "other", rawInput: { path: path.join(f.outside, "x.txt") } }, "outside_workspace"]
  ]) {
    const verdict = deny(tool);
    assert.equal(verdict?.code, code, label);
    assert.equal(verdict?.park === true, code === "outside_workspace" && tool.kind !== "execute", label);
  }
  fs.mkdirSync(path.join(f.repo, "sub"));
  assert.equal(deny({ name: "edit_file", kind: "edit", rawInput: { Cwd: path.join(f.repo, "sub"), Path: "../a.txt", Target: "x", Replacement: "y" } }), null);
  assert.equal(acpPolicyDenial({ name: "read_file", kind: "read", rawInput: { Path: "a.txt" } }, null, f.env).code, "invalid_execution_cwd");
  const many = Array.from({ length: 256 }, (_, i) => path.join(f.outside, `f${i}.txt`));
  assert.equal(deny({ name: "multi_write", kind: "edit", rawInput: { paths: [...many, path.join(f.home, ".gemini", "x")] } }).code, "policy_error");
  assert.equal(deny({ name: "multi_write", kind: "edit", rawInput: { a: { b: { c: { d: { e: { f: { g: { path: "x" } } } } } } } } }).code, "policy_error");
  // A symlink before ".." is followed as the filesystem follows it.
  fs.mkdirSync(path.join(f.home, ".gemini", "sub"), { recursive: true });
  fs.symlinkSync(path.join(f.home, ".gemini", "sub"), path.join(f.repo, "link"));
  assert.equal(deny({ name: "write_file", kind: "edit", rawInput: { Path: "link/../oauth_creds.json", Content: "" } }).code, "protected_home");
  assert.equal(deny({ name: "read_file", kind: "read", rawInput: { Path: `${f.repo}${path.sep}link${path.sep}..${path.sep}oauth_creds.json` } }).code, "protected_home");
  fs.symlinkSync(path.join(f.home, ".gemini", "sub"), path.join(f.home, "hop"));
  assert.equal(deny({ name: "write_file", kind: "edit", rawInput: { Path: "~/hop/../oauth_creds.json", Content: "" } }).code, "protected_home");
  // Shell operands resolve from rawInput.Cwd rather than the job root.
  const otherProtected = path.join(f.isolated, "other");
  fs.mkdirSync(otherProtected, { recursive: true });
  fs.writeFileSync(path.join(otherProtected, "README"), "sibling\n");
  fs.symlinkSync(otherProtected, path.join(f.repo, "sub", "other-link"), "dir");
  assert.equal(deny({ name: "run_command", kind: "execute", rawInput: { CommandLine: "cat other-link/README", Cwd: path.join(f.repo, "sub") } })?.code, "forbidden_command");
  assert.equal(deny({ name: "run_command", kind: "execute", rawInput: { CommandLine: "cat other-link/README" } }), null);
});

test("built-in edit_file cards warn on ambiguous and missing targets but stay parked", () => {
  const f = fixture("acp-wiring-edit-");
  fs.writeFileSync(path.join(f.repo, "t.txt"), "alpha beta alpha\n");
  const card = rawInput => editAmbiguityWarning({ name: "edit_file", kind: "edit", rawInput }, f.repo);
  assert.match(card({ Path: "t.txt", Target: "alpha", Replacement: "x" }), /^AMBIGUOUS: .* 2 occurrences .*workspace_edit/);
  assert.match(card({ Path: "t.txt", Target: "gamma", Replacement: "x" }), /^NO MATCH: /);
  assert.equal(card({ Path: "t.txt", Target: "beta", Replacement: "x" }), null);
  assert.equal(card({ Path: path.join(f.outside, "t.txt"), Target: "alpha", Replacement: "x" }), null);
  fs.symlinkSync(f.repo, path.join(f.dir, "repo-link"));
  assert.match(editAmbiguityWarning({ name: "edit_file", kind: "edit", rawInput: { Path: path.join(f.dir, "repo-link", "t.txt"), Target: "alpha", Replacement: "x" } }, f.repo), /^AMBIGUOUS: /);
});

function startBridge(t, { cwd, env, timeoutMs = 15_000 }) {
  const child = spawn(process.execPath, [bridgeScript], { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
  const pending = new Map();
  let nextId = 1;
  let closedError = null;
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", chunk => { stderr += chunk; });
  const failAll = error => {
    if (closedError) return;
    closedError = error;
    for (const waiter of pending.values()) waiter.reject(error);
    pending.clear();
  };
  const closed = new Promise(resolve => child.once("close", resolve));
  child.once("exit", (code, signal) => failAll(new Error(`Bridge exited (${signal ?? code})${stderr ? `: ${stderr.trim()}` : ""}`)));
  child.once("error", error => failAll(error));
  child.stdin.on("error", error => failAll(error));
  const reader = createInterface({ input: child.stdout });
  reader.on("line", line => {
    let msg;
    try { msg = JSON.parse(line); }
    catch (error) { failAll(error); return; }
    const waiter = pending.get(msg.id);
    if (waiter) { pending.delete(msg.id); waiter.resolve(msg); }
  });
  reader.once("close", () => failAll(new Error("Bridge closed stdout before replying")));
  const withinDeadline = (promise, label) => {
    let timer;
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), timeoutMs);
    });
    return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
  };
  let teardownPromise = null;
  const close = () => {
    if (teardownPromise) return teardownPromise;
    teardownPromise = (async () => {
      reader.close();
      try { child.stdin.end(); } catch {}
      if (child.exitCode === null && child.signalCode === null) {
        try { child.kill("SIGKILL"); } catch {}
      }
      await withinDeadline(closed, "bridge close");
    })();
    return teardownPromise;
  };
  t.after(async () => { await close(); });
  const request = (method, params = {}) => new Promise((resolve, reject) => {
    if (closedError) { reject(closedError); return; }
    const id = nextId++;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`Timed out waiting for ${method}`));
    }, timeoutMs);
    pending.set(id, {
      resolve: msg => { clearTimeout(timer); resolve(msg); },
      reject: error => { clearTimeout(timer); reject(error); }
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  });
  return { child, request, close };
}

test("bridge workspace_edit/workspace_write edit inside the worktree, record fileChange activity and bridgeTouchedFiles", async t => {
  const f = fixture("acp-wiring-bridge-");
  fs.writeFileSync(path.join(f.repo, "app.txt"), "one\ntwo\n");
  const job = { id: "job-write", workspaceRoot: f.repo, backend: "antigravity", threadId: "t-write", turnId: "turn-write",
    status: "running", pid: process.pid, request: { backend: "antigravity" } };
  const previous = process.env.CODEX_COMPANION_HOME;
  process.env.CODEX_COMPANION_HOME = f.isolated;
  t.after(() => { if (previous === undefined) delete process.env.CODEX_COMPANION_HOME; else process.env.CODEX_COMPANION_HOME = previous; });
  upsertJob(f.repo, job); writeJobFile(f.repo, job.id, job);
  const bridge = startBridge(t, { cwd: f.repo, env: { ...f.env,
    [PARENT_BRIDGE_ENV.cwd]: f.repo, [PARENT_BRIDGE_ENV.jobId]: job.id, CODEX_COMPANION_BRIDGE_BACKEND: "antigravity", CODEX_COMPANION_BRIDGE_EXEC_CWD: f.repo } });
  const call = async (name, args) => (await bridge.request("tools/call", { name, arguments: args })).result;

  try {
    const names = (await bridge.request("tools/list", {})).result.tools.map(tool => tool.name);
    assert.ok(names.includes("workspace_edit") && names.includes("workspace_write"));
    const edited = await call("workspace_edit", { path: "app.txt", target: "two", replacement: "TWO" });
    assert.equal(edited.isError, false, edited.content[0].text);
    assert.equal(fs.readFileSync(path.join(f.repo, "app.txt"), "utf8"), "one\nTWO\n");
    const created = await call("workspace_write", { path: "src/new.txt", content: "a\nb\n" });
    assert.equal(created.isError, false, created.content[0].text);
    const escaped = await call("workspace_write", { path: "../outside/x.txt", content: "no" });
    assert.equal(escaped.isError, true);
    assert.equal(fs.existsSync(path.join(f.outside, "x.txt")), false);

    const stored = readJobFile(resolveJobFile(f.repo, job.id));
    assert.deepEqual(stored.bridgeTouchedFiles, ["app.txt", "src/new.txt"]);
    const changes = stored.activity.filter(event => event.type === "fileChange");
    assert.deepEqual(changes.map(({ path: file, kind, added, removed }) => ({ file, kind, added, removed })),
      [{ file: "app.txt", kind: "update", added: 1, removed: 1 }, { file: "src/new.txt", kind: "add", added: 2, removed: 0 }]);
  } finally {
    await bridge.close();
  }
});

function agyFixture(t, behavior) {
  const directory = fs.mkdtempSync(path.join(process.env.CODEX_COMPANION_TEST_ROOT, "agy-deny-"));
  const installed = installFakeAntigravity(directory, { behavior });
  const before = process.env.FUGATO_ANTIGRAVITY_BIN;
  process.env.FUGATO_ANTIGRAVITY_BIN = installed.binary;
  t.after(() => {
    if (before === undefined) delete process.env.FUGATO_ANTIGRAVITY_BIN;
    else process.env.FUGATO_ANTIGRAVITY_BIN = before;
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const prompts = () => installed.requests().filter(value => value.method === "session/prompt");
  const promptText = index => prompts()[index].params.prompt.map(block => block.text).join("\n");
  const answers = () => installed.state().serverResponses.map(value => value.result?.outcome?.optionId);
  return { ...installed, directory, prompts, promptText, answers,
    run: options => runAntigravityTurn(directory, { prompt: "Complete the fixture task.", sandbox: "danger-full-access", ...options }) };
}

function activeGeminiJob(f) {
  const job = { id: "job-denial", workspaceRoot: f.directory, status: "running", request: { backend: "antigravity" } };
  upsertJob(f.directory, job);
  writeJobFile(f.directory, job.id, job);
  return job.id;
}

test("a second Gemini start cannot overwrite an existing turn", async t => {
  const f = agyFixture(t, "normal"), jobId = activeGeminiJob(f);
  const submission = { at: new Date().toISOString(), transport: "acp-stdio", threadId: "existing" };
  updateJob(f.directory, jobId, () => ({ turnSubmission: submission, threadId: "existing", turnId: "earlier" }));
  await assert.rejects(f.run({ jobId }), { turnStatus: "notStarted", turnEnded: true });
  assert.equal(f.prompts().length, 0);
  const saved = readJobFile(resolveJobFile(f.directory, jobId));
  assert.equal(saved.turnId, "earlier");
  assert.deepEqual(saved.turnSubmission, submission);
});

test("a lost owner bars the next Gemini prompt after a silent denial", async t => {
  const f = agyFixture(t, "policy-deny-resume"), jobId = activeGeminiJob(f);
  const runtime = new JobRuntime(f.directory, jobId);
  const request = AcpClient.prototype.request;
  t.mock.method(AcpClient.prototype, "request", async function(method, ...args) {
    const result = await request.call(this, method, ...args);
    if (method === "session/prompt") updateJob(f.directory, jobId, () =>
      ({ ownerAttached: false, ownerDetachedAt: Date.now(), ownerDetachReason: "signal" }));
    return result;
  });
  try {
    const result = await f.run({ jobId, signal: runtime.abort.signal });
    assert.equal(f.prompts().length, 1);
    assert.equal(result.denialResumes, undefined);
    assert.equal(runtime.reason, "owner_stopped");
    assert.equal(result.turnInterruptAttempted, false);
    assert.equal(result.interruptionConfirmed, true);
    assert.equal(readJobFile(runtime.jobFile).turnSubmission.denialResumes, undefined);
  } finally { runtime.close(); }
});

test("Gemini freezes the budget after the final prompt and before slow ACP cleanup", async t => {
  const f = agyFixture(t, "policy-deny-resume"), jobId = activeGeminiJob(f);
  let now = 100000, tick;
  t.mock.method(Date, "now", () => now);
  t.mock.method(globalThis, "setInterval", callback => { tick ??= callback; return { unref() {} }; });
  updateJob(f.directory, jobId, () => ({ budget: newJobBudget(0.02) }));
  const runtime = new JobRuntime(f.directory, jobId);
  const request = AcpClient.prototype.request, close = AcpClient.prototype.close;
  t.mock.method(AcpClient.prototype, "request", async function(method, ...args) {
    if (method === "session/prompt") {
      tick();
      assert.equal(readJobFile(runtime.jobFile).budget.turnEndedAt, undefined);
      now += 300;
    }
    return request.call(this, method, ...args);
  });
  t.mock.method(AcpClient.prototype, "close", function(...args) {
    now += 650;
    tick();
    return close.apply(this, args);
  });
  try {
    const result = await f.run({ jobId, signal: runtime.abort.signal });
    assert.equal(result.denialResumes, 1);
    assert.equal(result.turnStatus, "completed");
    assert.equal(runtime.reason, null);
    const stored = readJobFile(runtime.jobFile);
    assert.equal(stored.budget.turnEndedAt, 100600);
    assert.equal(stored.budget.consumedMs, 600);
    assert.equal(stored.turnSubmission.denialResumes, 1);
    assert.equal(stored.cancelRequested, undefined);
  } finally { runtime.close(); }
});

test("a policy denial that silently ends the agy turn resumes the same session with the reason", async t => {
  const f = agyFixture(t, "policy-deny-resume");
  const result = await f.run();
  assert.deepEqual(f.answers(), ["deny"]);
  assert.equal(f.prompts().length, 2);
  assert.equal(f.prompts()[1].params.sessionId, f.prompts()[0].params.sessionId);
  const text = f.promptText(1);
  assert.match(text, /^\[Fugato\] Your turn stopped/);
  assert.match(text, /"read_file" \(protected_home\) for "~\/\.gemini\/oauth_creds\.json": .*forum_read/);
  assert.equal(result.status, 0);
  assert.equal(result.turnStatus, "completed");
  assert.equal(result.denialResumes, 1);
  assert.deepEqual(result.blockers, []);
  assert.deepEqual(result.deniedActions.map(({ code, tool, target }) => ({ code, tool, target })),
    [{ code: "protected_home", tool: "read_file", target: "~/.gemini/oauth_creds.json" }]);
  assert.match(result.notice, /Fugato resumed the worker once/);
  assert.match(result.finalMessage, /Antigravity fixture answer/);
});

test("denial resumes clamp to the cap and leave every denial as a blocker", async t => {
  const f = agyFixture(t, "policy-deny-loop");
  const result = await f.run({ maxDenialResumes: 5 });
  assert.equal(f.prompts().length, 3);
  assert.equal(result.denialResumes, 2);
  assert.equal(result.deniedActions, undefined);
  assert.deepEqual(result.blockers.map(value => value.code), ["protected_home", "protected_home", "protected_home"]);
  assert.match(result.blockers[0].message, /denied "read_file" \(protected_home\) for "~\/\.gemini\/oauth_creds\.json"/);
  await t.test("no resume when the limit is zero", async t => {
    const g = agyFixture(t, "policy-deny-loop");
    const once = await g.run({ maxDenialResumes: 0 });
    assert.equal(g.prompts().length, 1);
    assert.equal(once.denialResumes, undefined);
    assert.deepEqual(once.blockers.map(value => value.code), ["protected_home"]);
  });
});

test("a worker that keeps talking after a policy denial is not resumed and ends soft", async t => {
  const f = agyFixture(t, "deny-then-message");
  const result = await f.run();
  assert.equal(f.prompts().length, 1);
  assert.equal(result.denialResumes, undefined);
  assert.deepEqual(result.blockers, []);
  assert.equal(result.deniedActions[0].code, "protected_home");
  assert.doesNotMatch(result.notice, /resumed/);
});

test("a guided parent denial resumes once without duplicating guidance; a plain denial still blocks", async t => {
  const f = agyFixture(t, "guided-deny-silent"), jobId = activeGeminiJob(f);
  const result = await f.run({ jobId, onApprovalRequest: () => ({ decision: "deny", guidance: "edit with workspace_edit instead" }) });
  assert.equal(f.prompts().length, 2);
  const resume = f.promptText(1);
  assert.match(resume, /"edit_file" \(approval_denied\) for ".*calc\.py": the parent said: edit with workspace_edit instead/);
  assert.equal(resume.match(/edit with workspace_edit instead/g).length, 1);
  assert.equal(result.denialResumes, 1);
  assert.equal(result.unconsumedSteers, undefined);
  assert.deepEqual(result.blockers, []);
  assert.deepEqual(result.deniedActions, [{ code: "approval_denied", guidance: "edit with workspace_edit instead", tool: "edit_file", target: path.join(f.directory, "calc.py") }]);
  await t.test("plain Deny", async t => {
    const g = agyFixture(t, "guided-deny-silent");
    const plain = await g.run({ onApprovalRequest: () => ({ decision: "deny" }) });
    assert.equal(g.prompts().length, 1);
    assert.deepEqual(plain.blockers.map(value => value.code), ["approval_denied"]);
    assert.equal(plain.deniedActions, undefined);
  });
});

test("a write outside the worktree parks with an OUTSIDE WORKSPACE warning", async t => {
  const f = agyFixture(t, "outside-write-park");
  const outside = path.join(path.dirname(fs.realpathSync(f.directory)), "outside-note.md");
  let question = null;
  const result = await f.run({ onApprovalRequest: request => { question = request.question; return "once"; } });
  assert.match(question, /^OUTSIDE WORKSPACE: "write_file" writes outside the job directory /);
  assert.ok(question.split("\n")[0].includes(JSON.stringify(path.join(path.dirname(f.directory), "outside-note.md")))
    || question.split("\n")[0].includes(JSON.stringify(outside)), question);
  assert.match(question, /Antigravity requests permission\./);
  assert.deepEqual(f.answers(), ["allow"]);
  assert.deepEqual(result.blockers, []);
  await t.test("without a parent the write is denied by policy and the worker is resumed", async t => {
    const g = agyFixture(t, "outside-write-park");
    const denied = await g.run();
    assert.deepEqual(g.answers(), ["deny"]);
    assert.equal(g.prompts().length, 2);
    assert.match(g.promptText(1), /"write_file" \(outside_workspace\) for ".*outside-note\.md": Run commands and write files only inside/);
    assert.deepEqual(denied.blockers, []);
    assert.equal(denied.deniedActions[0].code, "outside_workspace");
  });
});

test("a resume stops for a cancel raised by its own progress event", async t => {
  const f = agyFixture(t, "policy-deny-loop");
  const controller = new AbortController();
  const result = await f.run({ signal: controller.signal, onProgress: event => { if (/Fugato resumed/.test(event.message ?? "")) controller.abort(); } });
  assert.equal(f.prompts().length, 2);
  assert.ok(f.requests().some(value => value.method === "session/cancel"));
  assert.equal(result.turnStatus, "interrupted");
  assert.equal(result.deniedActions, undefined);
});

test("a resumed prompt that ends silently leaves the denial as a blocker", async t => {
  const f = agyFixture(t, "resume-silent");
  const result = await f.run();
  assert.equal(f.prompts().length, 2);
  assert.equal(result.denialResumes, 1);
  assert.equal(result.deniedActions, undefined);
  assert.deepEqual(result.blockers.map(value => value.code), ["protected_home"]);
  assert.equal(result.finalMessage, "");
});

test("outside write approval fails closed on TOCTOU symlink swaps to protected home or canonical aliases", async t => {
  const f1 = agyFixture(t, "outside-write-park");
  const home = fs.mkdtempSync(path.join(process.env.CODEX_COMPANION_TEST_ROOT, "home-"));
  fs.mkdirSync(path.join(home, ".gemini"));
  const outside1 = path.join(path.dirname(f1.directory), "outside-note.md");
  t.after(() => { fs.rmSync(outside1, { force: true }); fs.rmSync(home, { recursive: true, force: true }); });
  const r1 = await f1.run({ env: { ...process.env, HOME: home }, onApprovalRequest: () => {
    fs.symlinkSync(path.join(home, ".gemini", "note.md"), outside1);
    return "once";
  } });
  assert.equal(f1.answers()[0], "deny");
  assert.equal(fs.existsSync(path.join(home, ".gemini", "note.md")), false);
  assert.ok(r1.deniedActions?.some(value => value.code === "protected_home") || r1.blockers.some(value => value.code === "protected_home"));
  fs.rmSync(outside1, { force: true });

  // >200-char canonical destination alias swap while card is open.
  const f2 = agyFixture(t, "outside-write-park");
  const dir = fs.mkdtempSync(path.join(path.dirname(f2.directory), "alias-dest-"));
  const alias = path.join(path.dirname(f2.directory), "outside-note.md");
  const prefix = path.join(dir, "p".repeat(180));
  const a = path.join(prefix, "a"), b = path.join(prefix, "b");
  for (const target of [a, b]) fs.mkdirSync(target, { recursive: true });
  const link = path.join(dir, "current");
  fs.symlinkSync(a, link, "dir");
  fs.symlinkSync(path.join(link, "new", "note.md"), alias);
  t.after(() => { fs.rmSync(alias, { force: true }); fs.rmSync(dir, { recursive: true, force: true }); });
  let reviewed;
  const r2 = await f2.run({ maxDenialResumes: 0, onApprovalRequest: request => {
    reviewed = request.question;
    fs.unlinkSync(link); fs.symlinkSync(b, link, "dir");
    return "once";
  } });
  assert.match(reviewed, /^OUTSIDE WORKSPACE/);
  const canonical = path.join(fs.realpathSync(a), "new", "note.md");
  assert.ok(reviewed.split("\n")[0].includes(JSON.stringify(canonical.slice(0, 199) + "…")));
  assert.deepEqual(f2.answers(), ["deny"]);
  assert.equal(r2.blockers[0].code, "outside_workspace");
});

test("a rejected resume returns its drained chair steer", async t => {
  const f = agyFixture(t, "resume-rejected"), jobId = activeGeminiJob(f);
  const note = { id: "chair-1", text: "Include the chair's follow-up." };
  await queueGeminiNote(f.directory, jobId, note.text, { deliveryId: note.id });
  const result = await f.run({ jobId, onApprovalRequest: () => ({ decision: "deny", guidance: "Use workspace_edit." }) });
  assert.match(f.promptText(1), /Include the chair's follow-up/);
  assert.equal(result.turnStatus, "failed");
  assert.equal(result.turnEnded, true);
  assert.equal(result.denialResumes, 1);
  assert.deepEqual(result.unconsumedSteers, [note]);
  assert.equal(result.finalMessage, "");
});

test("a full inbox does not mark guided denial text as delivered", async t => {
  const f = agyFixture(t, "guided-deny-silent"), jobId = activeGeminiJob(f);
  const inbox = resolveJobFile(f.directory, jobId).replace(/\.json$/, ".steering.json");
  fs.writeFileSync(inbox, JSON.stringify({ version: 1, deliveries: Array.from({ length: 256 }, (_, i) => ({ deliveryId: String(i), status: "applied" })) }));
  const guidance = "Use workspace_edit.";
  const result = await f.run({ jobId, onApprovalRequest: () => ({ decision: "deny", guidance }) });
  assert.equal(result.denialResumes, 1);
  assert.match(f.promptText(1), /the parent said: Use workspace_edit\./);
  assert.doesNotMatch(f.promptText(1), /already delivered/);
});

test("a late message in the prompt response batch cannot replace its final answer", async t => {
  const f = agyFixture(t, "late-message");
  const result = await f.run();
  assert.equal(result.turnStatus, "completed");
  assert.equal(result.finalMessage, "Final answer.");
});

test("denial targets redact credential values in activity, blockers and recovery prompts", async t => {
  const f = agyFixture(t, "credential-denial"), activity = [];
  const result = await f.run({ onProgress: event => activity.push(...(event.activity ?? [])) });
  assert.match(result.deniedActions[0].target, /log-target-marker/);
  assert.doesNotMatch(JSON.stringify([activity, result.deniedActions, f.promptText(1)]), /secret-marker/);
  for (const credential of ["Authorization: custom secret-marker", "Bearer secret-marker", "Basic secret-marker",
    "token=secret-marker", 'api_key="quoted secret-marker"', "ACCESS_TOKEN=secret-marker", "--password secret-marker"]) {
    const verdict = acpPolicyDenial({ kind: "execute", rawInput: { CommandLine: "git push " + credential } }, f.directory);
    assert.match(verdict.target, /REDACTED/);
    assert.doesNotMatch(verdict.target, /secret-marker/);
  }
  const blocked = await f.run({ maxDenialResumes: 0 });
  assert.equal(blocked.blockers[0].code, "forbidden_command");
  assert.doesNotMatch(JSON.stringify(blocked.blockers), /secret-marker/);
});

test("npm, token flag, curl and header credentials are removed before clipping in every report projection", () => {
  const f = fixture("acp-credentials-");
  for (const credential of ["npm install --//registry.test/:_authToken=sentinel", "npm config set //registry.test/:_auth sentinel",
    "//registry.test/:_password=sentinel", "npm_config__authToken=sentinel", "tool --token sentinel", "tool --token=sentinel",
    "tool --access-token 'a sentinel'", "tool --access-token=sentinel", "tool --api-key sentinel", 'tool --api-key="sentinel"',
    "curl -u user:sentinel", "curl -fsSL -uuser:sentinel", "curl --user=user:sentinel", "/usr/bin/curl --user 'user:sentinel'",
    'curl "https://example.test?a=1&b=2" --user user:sentinel', String.raw`{\"_authToken\":\"sentinel\"}`,
    String.raw`{\"Authorization\":\"custom sentinel\"}`,
    "curl -H 'Authorization: Basic sentinel'", 'curl -H "AUTHORIZATION: custom sentinel"', "Authorization: Bearer sentinel"]) {
    const verdict = acpPolicyDenial({ kind: "execute", rawInput: { CommandLine: "git push && " + credential } }, f.repo, f.env);
    assert.match(verdict.target, /REDACTED/, credential);
    assert.doesNotMatch(JSON.stringify(verdict), /sentinel/);
    const value = credential.replaceAll("sentinel", "sentinel0123456789" + "A".repeat(300) + "sentinel") + " then continue.";
    const action = { code: "approval_denied", tool: "run_command", target: value, guidance: value };
    const result = { status: 0, rawOutput: value, deniedActions: [action], notice: value,
      structured: { status: "completed", summary: value, keyFindings: [value], assumptions: [value],
        verification: [value], blockers: [], question: null },
      commandExecutions: [{ command: value, exitCode: 1, status: "failed" }] };
    const payload = buildWorkerReport(result);
    const job = { id: "task-secrets", result };
    const question = { kind: "action-approval", text: value, options: ["Deny"] };
    const legacy = { status: "blocked", summary: value, notice: value, deniedActions: [action],
      blockers: [{ ...action, message: value }, { code: "thread_busy", message: "Busy", question: { text: value } }],
      question, questionMessage: value, questionHistory: [{ ...question, answer: value }] };
    for (const view of [payload, fullReport(payload, job), directReport(payload, job), fullReport(legacy), directReport(legacy)]) {
      assert.doesNotMatch(JSON.stringify(view), /sentinel/, credential);
      assert.match(view.deniedActions[0].guidance, /REDACTED.* then continue\./);
    }
    assert.match(directReport(payload, job).checks.ran[0], /: exit 1, failed$/);
    const pending = { status: "needs_answer", question: legacy.question };
    assert.equal(directReport(pending).question.text, value);
    assert.equal(fullReport(pending).question.text, value);
  }
  assert.equal(redactDenialCredentials("Basic dXNlcjpwYXNz"), "Basic [REDACTED]");
  for (const safe of ["git push -u origin main", "sort -u", "env -u HOME git status", "curl url | sort -u",
    "curl url && git push -u origin main", "curl --user-agent tool", "git --user name", "basic checks passed",
    "A basic test passed.", "tokenizer --token-count 4", "Authorization headers are supported."]) {
    assert.equal(redactDenialCredentials(safe), safe);
  }
});

test("guided denial and queued chair notes redact credentials before recovery, notices and blockers", async t => {
  const f = agyFixture(t, "guided-deny-silent"), jobId = activeGeminiJob(f);
  const onApprovalRequest = () => ({ decision: "deny", guidance: "Avoid curl -u user:sentinel and continue." });
  await queueGeminiNote(f.directory, jobId, "Do not use --access-token sentinel0123456789. Run tests.", { deliveryId: "chair-token" });
  const result = await f.run({ jobId, onApprovalRequest });
  assert.equal(result.denialResumes, 1);
  assert.doesNotMatch(JSON.stringify([f.promptText(1), result.deniedActions, result.notice]), /sentinel/);
  assert.match(f.promptText(1), /Avoid curl -u user:\[REDACTED\] and continue\./);
  assert.match(f.promptText(1), /Do not use --access-token \[REDACTED\]\. Run tests\./);
  const blocked = await f.run({ onApprovalRequest, maxDenialResumes: 0 });
  assert.equal(blocked.blockers[0].guidance, "Avoid curl -u user:[REDACTED] and continue.");
  assert.doesNotMatch(JSON.stringify(blocked.blockers), /sentinel/);
});

test("Gemini progress logs contain no streamed message or denial target", async t => {
  const f = agyFixture(t, "credential-denial"), logFile = path.join(f.directory, "progress.log");
  const result = await f.run({ maxDenialResumes: 0, onProgress: createProgressReporter({ logFile }) });
  const log = fs.readFileSync(logFile, "utf8");
  assert.match(result.finalMessage, /Model-text-marker/);
  assert.match(log, /forbidden_command/);
  assert.doesNotMatch(log, /Model-text-marker|Still working|log-target-marker|secret-marker/);
  assert.equal(log.match(/Antigravity response received/g)?.length, 1);
});

test("URL userinfo is redacted while preserving scheme, host, and benign @ tokens in reports and artifacts", () => {
  assert.equal(redactDenialCredentials("https://user:dummy-userinfo-marker@example.com/repo"), "https://[REDACTED]@example.com/repo");
  assert.equal(redactDenialCredentials("git push https://dummy-userinfo-marker@example.com:8443/org/repo.git"), "git push https://[REDACTED]@example.com:8443/org/repo.git");
  assert.equal(redactDenialCredentials("git push https://token:p@ss-marker@example.com/repo?token=tail-marker"), "git push https://[REDACTED]@example.com/repo?token=[REDACTED]");
  assert.equal(redactDenialCredentials("https://example.com/@scope/pkg?email=a@b.com#ref@1"), "https://example.com/@scope/pkg?email=a@b.com#ref@1");

  const f = fixture("acp-url-redact-"), secret = "dummy-url-secret-marker";
  const verdict = acpPolicyDenial({ name: "run_command", kind: "execute", rawInput: { CommandLine: `git push https://user:${secret}@example.com/repo main` } }, f.repo, f.env);
  assert.equal(verdict.code, "forbidden_command");
  assert.equal(verdict.target, "git push https://[REDACTED]@example.com/repo main");
  const recovered = { status: 0, finalMessage: "Done.", rawOutput: "Done.", deniedActions: [{ code: verdict.code, tool: "run_command", target: verdict.target }], blockers: [] };
  const report = buildWorkerReport(recovered, { jobId: "job-url-redact" });
  const persisted = persistTaskArtifacts(f.repo, "job-url-redact", { ...recovered, report });
  const storedJson = fs.readFileSync(persisted.resultFile, "utf8");
  assert.match(storedJson, /https:\/\/\[REDACTED\]@example\.com\/repo/);
  assert.doesNotMatch(JSON.stringify([report, storedJson]), new RegExp(secret));
});

test("invalid or empty destination path fields fail closed as policy_error without parking", () => {
  const f = fixture("acp-invalid-dest-");
  fs.writeFileSync(path.join(f.repo, "a.txt"), "ok\n");
  const dest = path.join(f.outside, "note.txt");
  const malformed = [123, "", "   ", ["a.txt"], [dest], {}, { path: "a.txt" }, { raw: dest }];
  for (const field of ["targetPath", "cache_file_path"]) {
    for (const value of malformed) {
      const verdict = acpPolicyDenial({ name: "custom_writer", kind: "other", rawInput: { [field]: value } }, f.repo, f.env);
      assert.equal(verdict?.code, "policy_error", `${field} (${JSON.stringify(value)})`);
      assert.equal(verdict?.park, undefined);
    }
    for (const value of [null, false, []]) {
      assert.notEqual(acpPolicyDenial({ name: "custom_writer", kind: "other", rawInput: { [field]: value } }, f.repo, f.env)?.code, "policy_error");
    }
    const outsideVerdict = acpPolicyDenial({ name: "custom_writer", kind: "other", rawInput: { [field]: dest } }, f.repo, f.env);
    assert.equal(outsideVerdict?.park, true);
    assert.equal(outsideVerdict?.code, "outside_workspace");
  }
  for (const field of ["outputPath", "cachePath"]) {
    for (const value of [123, "", {}]) {
      const verdict = acpPolicyDenial({ kind: "execute", rawInput: { CommandLine: "echo done", [field]: value } }, f.repo, f.env);
      assert.equal(verdict?.code, "policy_error", `execute ${field}`);
      assert.equal(verdict?.park, undefined);
    }
  }
  assert.equal(acpPolicyDenial({ name: "multi_write", kind: "edit", rawInput: { paths: ["a.txt"] } }, f.repo, f.env), null);
  assert.equal(acpPolicyDenial({ name: "multi_write", kind: "edit", rawInput: { paths: [dest] } }, f.repo, f.env)?.park, true);
  assert.equal(acpPolicyDenial({ name: "write_to_file", kind: "edit", rawInput: { TargetFile: "a.txt", EmptyFile: false, MaxFiles: 5, TargetDirectories: [] } }, f.repo, f.env), null);
  for (const bad of [[123], ["a.txt", ""], {}]) {
    assert.equal(acpPolicyDenial({ name: "multi_write", kind: "edit", rawInput: { paths: bad } }, f.repo, f.env)?.code, "policy_error");
  }
});
