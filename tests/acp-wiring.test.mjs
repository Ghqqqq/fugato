import "./test-environment.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { initGitRepo, makeTempDir } from "./helpers.mjs";
import { PARENT_BRIDGE_ENV } from "../plugins/codex/scripts/lib/job-runtime.mjs";
import { readJobFile, resolveJobFile, upsertJob, writeJobFile } from "../plugins/codex/scripts/lib/state.mjs";
import { acpPolicyDenial, autoAllowedParentBridgeTool, editAmbiguityWarning, GEMINI_WORKSPACE_GUIDANCE, runAntigravityTurn } from "../plugins/codex/scripts/lib/antigravity.mjs";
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

test("parent bridge auto-allows workspace_edit/workspace_write on Antigravity only, with exact keys", () => {
  const serverName = "duet_parent_aabbccddeeff";
  const call = (toolName, rawInput) => ({ tool: { name: `mcp_${serverName}_${toolName}`, kind: "other", rawInput, args: structuredClone(rawInput) }, diffs: [] });
  const agy = { serverName, backend: "antigravity", roundtable: false };
  assert.equal(autoAllowedParentBridgeTool(call("workspace_edit", { path: "a.txt", target: "x", replacement: "y", toolSummary: "Edit" }), agy), "workspace_edit");
  assert.equal(autoAllowedParentBridgeTool(call("workspace_write", { path: "b.txt", content: "z", mode: "create" }), agy), "workspace_write");
  assert.equal(autoAllowedParentBridgeTool(call("workspace_edit", { path: "a.txt", target: "x", replacement: "y", Overwrite: true }), agy), null);
  assert.equal(autoAllowedParentBridgeTool(call("workspace_write", { path: "b.txt", content: "z" }), { ...agy, backend: "codex" }), null);
  assert.match(GEMINI_WORKSPACE_GUIDANCE, /workspace_edit/);
});

test("boundary policy denies protected homes, forbidden commands and out-of-worktree writes before parking", () => {
  const f = fixture("acp-wiring-policy-");
  fs.writeFileSync(path.join(f.repo, "a.txt"), "x\n");
  const deny = tool => acpPolicyDenial(tool, f.repo, f.env);
  assert.equal(deny({ name: "read_file", kind: "read", rawInput: { AbsolutePath: path.join(f.repo, "a.txt") } }), null);
  assert.equal(deny({ name: "edit_file", kind: "edit", rawInput: { Path: "a.txt", Target: "x", Replacement: "y" } }), null);
  assert.equal(deny({ name: "run_command", kind: "execute", rawInput: { CommandLine: "node --test tests/a.test.mjs" } }), null);
  assert.equal(deny({ name: "read_file", kind: "read", rawInput: { AbsolutePath: "~/.gemini/oauth_creds.json" } }).code, "protected_home");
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
  assert.equal(deny({ name: "write_file", kind: "edit", rawInput: { Path: ".git/hooks/pre-commit", Content: "" } }).code, "git_metadata_write");
  for (const CommandLine of ["npm run build", "npm run verify", "git push origin main", "npm publish", "cat ~/.codex/auth.json"]) {
    assert.equal(deny({ name: "run_command", kind: "execute", rawInput: { CommandLine } }).code, "forbidden_command", CommandLine);
  }
  assert.equal(deny({ name: "run_command", kind: "execute", rawInput: { CommandLine: "ls", Cwd: path.join(f.home, ".claude") } }).code, "protected_home");
  // Review repros: other input shapes, keys, URIs, Cwd-relative paths and write-like tools.
  const gemini = path.join(f.home, ".gemini", "oauth_creds.json");
  for (const [label, tool, code] of [
    ["string rawInput", { name: "run_command", kind: "execute", rawInput: "git push origin main", args: "git push origin main" }, "forbidden_command"],
    ["empty CommandLine with command", { name: "run_command", kind: "execute", rawInput: { CommandLine: "", command: "git push origin main" } }, "forbidden_command"],
    ["env -S wrapper", { name: "run_command", kind: "execute", rawInput: { CommandLine: "env -S \"npm run build\"" } }, "forbidden_command"],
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
    // Only a write outside the worktree parks; command directories never do.
    assert.equal(verdict?.park === true, code === "outside_workspace" && tool.kind !== "execute", label);
  }
  fs.mkdirSync(path.join(f.repo, "sub"));
  assert.equal(deny({ name: "edit_file", kind: "edit", rawInput: { Cwd: path.join(f.repo, "sub"), Path: "../a.txt", Target: "x", Replacement: "y" } }), null);
  assert.equal(acpPolicyDenial({ name: "read_file", kind: "read", rawInput: { Path: "a.txt" } }, null, f.env).code, "invalid_execution_cwd");
  // Inputs too large or deep to inspect fail closed instead of checking a prefix.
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

test("denial resumes stop after the limit and leave every denial as a blocker", async t => {
  const f = agyFixture(t, "policy-deny-loop");
  const result = await f.run();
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

test("a guided parent denial resumes with the guidance; a plain denial still blocks", async t => {
  const f = agyFixture(t, "guided-deny-silent");
  const result = await f.run({ onApprovalRequest: () => ({ decision: "deny", guidance: "edit with workspace_edit instead" }) });
  assert.equal(f.prompts().length, 2);
  assert.match(f.promptText(1), /"edit_file" \(approval_denied\) for ".*calc\.py": the parent said: edit with workspace_edit instead/);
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

test("a resume stops for a cancel raised by its own progress event, and the cap is clamped", async t => {
  const f = agyFixture(t, "policy-deny-loop");
  const controller = new AbortController();
  const result = await f.run({ signal: controller.signal, onProgress: event => { if (/Fugato resumed/.test(event.message ?? "")) controller.abort(); } });
  assert.equal(f.prompts().length, 2);
  assert.ok(f.requests().some(value => value.method === "session/cancel"));
  assert.equal(result.turnStatus, "interrupted");
  assert.equal(result.deniedActions, undefined);
  await t.test("maxDenialResumes above the cap", async t => {
    const g = agyFixture(t, "policy-deny-loop");
    const capped = await g.run({ maxDenialResumes: 5 });
    assert.equal(g.prompts().length, 3);
    assert.equal(capped.denialResumes, 2);
  });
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

test("an approved outside write is denied if its destination turns protected while the card is open", async t => {
  const f = agyFixture(t, "outside-write-park");
  const home = fs.mkdtempSync(path.join(process.env.CODEX_COMPANION_TEST_ROOT, "home-"));
  fs.mkdirSync(path.join(home, ".gemini"));
  const outside = path.join(path.dirname(f.directory), "outside-note.md");
  t.after(() => { fs.rmSync(outside, { force: true }); fs.rmSync(home, { recursive: true, force: true }); });
  const result = await f.run({ env: { ...process.env, HOME: home }, onApprovalRequest: () => {
    fs.symlinkSync(path.join(home, ".gemini", "note.md"), outside);
    return "once";
  } });
  assert.equal(f.answers()[0], "deny");
  assert.equal(fs.existsSync(path.join(home, ".gemini", "note.md")), false);
  assert.ok(result.deniedActions?.some(value => value.code === "protected_home") || result.blockers.some(value => value.code === "protected_home"));
});

function activeGeminiJob(f) {
  const job = { id: "job-denial", workspaceRoot: f.directory, status: "running", request: { backend: "antigravity" } };
  upsertJob(f.directory, job);
  writeJobFile(f.directory, job.id, job);
  return job.id;
}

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

test("Gemini progress logs contain no streamed message or denial target", async t => {
  const f = agyFixture(t, "credential-denial"), logFile = path.join(f.directory, "progress.log");
  const result = await f.run({ maxDenialResumes: 0, onProgress: createProgressReporter({ logFile }) });
  const log = fs.readFileSync(logFile, "utf8");
  assert.match(result.finalMessage, /Model-text-marker/);
  assert.match(log, /forbidden_command/);
  assert.doesNotMatch(log, /Model-text-marker|Still working|log-target-marker|secret-marker/);
  assert.equal(log.match(/Antigravity response received/g)?.length, 1);
});

test("outside write approval binds the full canonical destination across directory alias changes", async t => {
  const f = agyFixture(t, "outside-write-park");
  const dir = fs.mkdtempSync(path.join(path.dirname(f.directory), "alias-dest-"));
  const alias = path.join(path.dirname(f.directory), "outside-note.md");
  const prefix = path.join(dir, "p".repeat(180));
  const a = path.join(prefix, "a"), b = path.join(prefix, "b");
  for (const target of [a, b]) fs.mkdirSync(target, { recursive: true });
  const link = path.join(dir, "current");
  fs.symlinkSync(a, link, "dir");
  fs.symlinkSync(path.join(link, "new", "note.md"), alias);
  t.after(() => { fs.unlinkSync(alias); fs.rmSync(dir, { recursive: true, force: true }); });
  let reviewed;
  const result = await f.run({ maxDenialResumes: 0, onApprovalRequest: request => {
    reviewed = request.question;
    fs.unlinkSync(link); fs.symlinkSync(b, link, "dir");
    return "once";
  } });
  assert.match(reviewed, /^OUTSIDE WORKSPACE/);
  const canonical = path.join(fs.realpathSync(a), "new", "note.md");
  assert.ok(reviewed.split("\n")[0].includes(JSON.stringify(canonical.slice(0, 199) + "…")));
  assert.deepEqual(f.answers(), ["deny"]);
  assert.equal(result.blockers[0].code, "outside_workspace");
  const movedInside = await f.run({ maxDenialResumes: 0, onApprovalRequest: () => {
    fs.unlinkSync(link); fs.symlinkSync(f.directory, link, "dir");
    return "once";
  } });
  assert.deepEqual(f.answers(), ["deny", "deny"]);
  assert.equal(movedInside.blockers[0].code, "outside_workspace");
});

test("outside-write detection recognizes targetPath and unclassified path fields on writers", () => {
  const f = fixture("acp-writer-field-");
  const dest = path.join(f.outside, "note.txt");
  assert.equal(acpPolicyDenial({ name: "read_file", kind: "read", rawInput: { targetFile: dest } }, f.repo, f.env), null);
  for (const key of ["targetPath", "cache_file_path"]) {
    const verdict = acpPolicyDenial({ name: "custom_writer", kind: "other", rawInput: { [key]: dest } }, f.repo, f.env);
    assert.equal(verdict?.park, true, key);
    assert.equal(verdict.code, "outside_workspace");
  }
});

test("execute requests distinguish input paths from output and unclassified paths", () => {
  const f = fixture("acp-execute-path-");
  const dest = path.join(f.outside, "note.txt");
  const verdict = key => acpPolicyDenial({ kind: "execute", rawInput: { CommandLine: "echo done", [key]: dest } }, f.repo, f.env);
  assert.equal(verdict("inputPath"), null);
  for (const key of ["outputPath", "cachePath"]) assert.equal(verdict(key)?.park, true, key);
});

test("denial targets redact URL userinfo while keeping scheme and host across activity, blockers, resumes and stored results", async t => {
  assert.equal(redactDenialCredentials("https://user:dummy-userinfo-marker@example.com/repo"), "https://[REDACTED]@example.com/repo");
  assert.equal(redactDenialCredentials("git push https://dummy-userinfo-marker@example.com:8443/org/repo.git"), "git push https://[REDACTED]@example.com:8443/org/repo.git");
  assert.equal(redactDenialCredentials("git push https://token:p@ss-marker@example.com/repo?token=tail-marker"), "git push https://[REDACTED]@example.com/repo?token=[REDACTED]");
  assert.equal(redactDenialCredentials("https://example.com/@scope/pkg?email=a@b.com#ref@1"), "https://example.com/@scope/pkg?email=a@b.com#ref@1");

  const secret = "dummy-url-secret-marker";
  const command = `git push https://user:${secret}@example.com/repo main`;
  const toolCall = { toolCallId: "url-deny-1", name: "run_command", kind: "execute", title: command, rawInput: { CommandLine: command }, args: { CommandLine: command } };
  const permissionReq = {
    method: "session/request_permission",
    beforeUpdates: [{ sessionUpdate: "tool_call", ...toolCall, status: "pending" }],
    params: { toolCall: { sessionUpdate: "tool_call", ...toolCall, status: "pending" },
      options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }] }
  };
  const runUrlFixture = (turnUpdates, runOptions = {}) => {
    const dir = fs.mkdtempSync(path.join(process.env.CODEX_COMPANION_TEST_ROOT, "agy-url-redact-"));
    const installed = installFakeAntigravity(dir, { serverRequests: [permissionReq], turnUpdates });
    const prev = process.env.FUGATO_ANTIGRAVITY_BIN;
    process.env.FUGATO_ANTIGRAVITY_BIN = installed.binary;
    t.after(() => {
      if (prev === undefined) delete process.env.FUGATO_ANTIGRAVITY_BIN;
      else process.env.FUGATO_ANTIGRAVITY_BIN = prev;
      fs.rmSync(dir, { recursive: true, force: true });
    });
    return {
      dir, installed,
      run: () => runAntigravityTurn(dir, { prompt: "Push branch.", sandbox: "danger-full-access", ...runOptions })
    };
  };

  // Activity + soft denial result + persisted result artifact.
  const activity = [];
  const recoveredRun = runUrlFixture([{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done without pushing." } }],
    { onProgress: event => activity.push(...(event.activity ?? [])) });
  const recovered = await recoveredRun.run();
  assert.equal(recovered.deniedActions[0].code, "forbidden_command");
  assert.equal(recovered.deniedActions[0].target, "git push https://[REDACTED]@example.com/repo main");
  const report = buildWorkerReport({ ...recovered, rawOutput: recovered.finalMessage }, { jobId: "job-url-redact" });
  const persisted = persistTaskArtifacts(recoveredRun.dir, "job-url-redact", { ...recovered, report });
  const storedJson = fs.readFileSync(persisted.resultFile, "utf8");
  assert.match(storedJson, /https:\/\/\[REDACTED\]@example\.com\/repo/);
  assert.doesNotMatch(JSON.stringify([activity, recovered, report, storedJson]), new RegExp(secret));
  assert.ok(activity.some(ev => ev.type === "permissionAutoDenied" && ev.target === "git push https://[REDACTED]@example.com/repo main"));

  // Blocker path (no resume).
  const blockedRun = runUrlFixture([], { maxDenialResumes: 0 });
  const blocked = await blockedRun.run();
  assert.equal(blocked.blockers[0].code, "forbidden_command");
  assert.equal(blocked.blockers[0].target, "git push https://[REDACTED]@example.com/repo main");
  assert.doesNotMatch(JSON.stringify(blocked.blockers), new RegExp(secret));

  // Resume prompt path (silent first prompt triggers denial resume).
  const controller = new AbortController();
  const resumeRun = runUrlFixture([], {
    signal: controller.signal,
    onProgress: event => { if (/Fugato resumed/.test(event.message ?? "")) controller.abort(); }
  });
  await resumeRun.run();
  const prompts = resumeRun.installed.requests().filter(value => value.method === "session/prompt");
  assert.equal(prompts.length, 2);
  const resumeText = prompts[1].params.prompt.map(block => block.text).join("\n");
  assert.match(resumeText, /https:\/\/\[REDACTED\]@example\.com\/repo/);
  assert.doesNotMatch(resumeText, new RegExp(secret));
});

test("invalid or empty destination path fields fail closed as policy_error without reaching approval", async t => {
  const f = fixture("acp-invalid-dest-");
  fs.writeFileSync(path.join(f.repo, "a.txt"), "ok\n");
  const dest = path.join(f.outside, "note.txt");
  const malformedValues = [
    ["number", 123],
    ["empty string", ""],
    ["whitespace string", "   "],
    ["array on singular field", ["a.txt"]],
    ["outside array on singular field", [dest]],
    ["empty object", {}],
    ["object with path", { path: "a.txt" }],
    ["object with arbitrary key", { raw: dest }]
  ];
  for (const field of ["targetPath", "cache_file_path"]) {
    for (const [label, value] of malformedValues) {
      const verdict = acpPolicyDenial({ name: "custom_writer", kind: "other", rawInput: { [field]: value } }, f.repo, f.env);
      assert.equal(verdict?.code, "policy_error", `${field} (${label})`);
      assert.equal(verdict?.park, undefined, `${field} (${label}) must not park`);
    }
    // Absent values, boolean flags and empty lists name no path and are not malformed destinations.
    for (const [label, value] of [["null", null], ["boolean", false], ["empty array", []]]) {
      const verdict = acpPolicyDenial({ name: "custom_writer", kind: "other", rawInput: { [field]: value } }, f.repo, f.env);
      assert.notEqual(verdict?.code, "policy_error", `${field} (${label})`);
    }
    const outsideVerdict = acpPolicyDenial({ name: "custom_writer", kind: "other", rawInput: { [field]: dest } }, f.repo, f.env);
    assert.equal(outsideVerdict?.park, true, `${field} valid outside path still parks`);
    assert.equal(outsideVerdict?.code, "outside_workspace");
  }
  for (const field of ["outputPath", "cachePath"]) {
    for (const [label, value] of [["number", 123], ["empty string", ""], ["object", {}]]) {
      const verdict = acpPolicyDenial({ kind: "execute", rawInput: { CommandLine: "echo done", [field]: value } }, f.repo, f.env);
      assert.equal(verdict?.code, "policy_error", `execute ${field} (${label})`);
      assert.equal(verdict?.park, undefined);
    }
  }
  // Plural path fields keep accepting valid string arrays and fail closed on empty/non-string values.
  assert.equal(acpPolicyDenial({ name: "multi_write", kind: "edit", rawInput: { paths: ["a.txt"] } }, f.repo, f.env), null);
  assert.equal(acpPolicyDenial({ name: "multi_write", kind: "edit", rawInput: { paths: [dest] } }, f.repo, f.env)?.park, true);
  // Flag and count fields beside a real target stay usable (emptyFile, maxFiles, empty filters).
  assert.equal(acpPolicyDenial({ name: "write_to_file", kind: "edit", rawInput: { TargetFile: "a.txt", EmptyFile: false, MaxFiles: 5, TargetDirectories: [] } }, f.repo, f.env), null);
  for (const bad of [[123], ["a.txt", ""], {}]) {
    assert.equal(acpPolicyDenial({ name: "multi_write", kind: "edit", rawInput: { paths: bad } }, f.repo, f.env)?.code, "policy_error", JSON.stringify(bad));
  }
  // End-to-end: a writer with targetPath: 123 is denied locally and never wakes onApprovalRequest.
  const dir = fs.mkdtempSync(path.join(process.env.CODEX_COMPANION_TEST_ROOT, "agy-invalid-dest-"));
  const badCall = { toolCallId: "bad-dest", name: "custom_writer", kind: "other", rawInput: { targetPath: 123 }, args: { targetPath: 123 } };
  const installed = installFakeAntigravity(dir, {
    serverRequests: [{ method: "session/request_permission", params: { toolCall: { sessionUpdate: "tool_call", ...badCall, status: "pending" },
      options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }] } }],
    turnUpdates: []
  });
  const prev = process.env.FUGATO_ANTIGRAVITY_BIN;
  process.env.FUGATO_ANTIGRAVITY_BIN = installed.binary;
  t.after(() => {
    if (prev === undefined) delete process.env.FUGATO_ANTIGRAVITY_BIN;
    else process.env.FUGATO_ANTIGRAVITY_BIN = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  let asked = false;
  const result = await runAntigravityTurn(dir, { prompt: "Write file.", sandbox: "danger-full-access", onApprovalRequest: () => { asked = true; return "once"; } });
  assert.equal(asked, false);
  assert.deepEqual(installed.state().serverResponses.map(r => r.result.outcome.optionId), ["deny"]);
  assert.deepEqual(result.blockers.map(b => b.code), ["policy_error"]);
});
