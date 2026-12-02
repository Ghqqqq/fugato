import "./test-environment.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { initGitRepo, makeTempDir, run } from "./helpers.mjs";
import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { acpPolicyDenial } from "../plugins/codex/scripts/lib/antigravity.mjs";
import { progressSnapshot, answerableQuestion } from "../plugins/codex/scripts/lib/job-runtime.mjs";

const SCRIPT = fileURLToPath(new URL("../plugins/codex/scripts/codex-companion.mjs", import.meta.url));

test("ACP-2 caller: shell operands resolve from the request Cwd, not the job root", () => {
  const dir = makeTempDir("glue-acp2-");
  const home = path.join(dir, "home"), isolated = path.join(dir, "isolated"), repo = path.join(dir, "repo");
  // Fugato state is protected from reads; a link into it from src must be caught.
  const other = path.join(isolated, "other");
  for (const value of [home, isolated, path.join(repo, "src"), other]) fs.mkdirSync(value, { recursive: true });
  initGitRepo(repo);
  fs.writeFileSync(path.join(other, "README"), "sibling\n");
  fs.symlinkSync(other, path.join(repo, "src", "other-link"), "dir");
  const env = { ...process.env, HOME: home, USERPROFILE: home, CODEX_COMPANION_HOME: isolated };
  const call = rawInput => acpPolicyDenial({ name: "run_command", kind: "execute", rawInput }, repo, env);
  // From src the relative operand follows the link out of the worktree.
  assert.equal(call({ CommandLine: "cat other-link/README", Cwd: path.join(repo, "src") })?.code, "forbidden_command");
  // From the job root the same spelling names a path inside the worktree.
  assert.equal(call({ CommandLine: "cat other-link/README" }), null);
});

test("MISC-17: native branch review passes the verified qualified base ref", () => {
  const dir = makeTempDir("glue-misc17-"), repo = path.join(dir, "repo"), binDir = path.join(dir, "bin");
  fs.mkdirSync(repo); fs.mkdirSync(binDir);
  initGitRepo(repo);
  const git = (...args) => { const result = run("git", args, { cwd: repo }); assert.equal(result.status, 0, result.stderr); return result.stdout.trim(); };
  fs.writeFileSync(path.join(repo, "a.txt"), "one\n"); git("add", "a.txt"); git("commit", "-q", "-m", "one");
  git("checkout", "-q", "-b", "feature");
  fs.writeFileSync(path.join(repo, "a.txt"), "two\n"); git("commit", "-qam", "two");
  installFakeCodex(binDir, "review-ok");
  const result = run(process.execPath, [SCRIPT, "review", "--scope", "branch"], { cwd: repo, env: buildEnv(binDir) });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Reviewed changes against refs\/heads\/main\./);
});

test("progressSnapshot shows only a question answerQuestion would accept", () => {
  const now = Date.now();
  const base = { id: "task-1", status: "running", startedAt: new Date(now - 1000).toISOString(), request: {} };
  const question = { id: "q1", text: "Which?", options: [], expiresAt: now + 60_000 };
  for (const job of [{ ...base, pendingQuestion: question }, { ...base, pendingQuestion: { ...question, expiresAt: now - 1 } },
    { ...base, pendingQuestion: { ...question, answer: "A" } }]) {
    assert.equal(progressSnapshot(job).status === "needs_answer", Boolean(answerableQuestion(job, Date.now())), JSON.stringify(job.pendingQuestion));
  }
});

test("an owner stop recorded before submission sends no turn and confirms the interruption", async () => {
  const { spawn } = await import("node:child_process");
  const { resolveStateDir } = await import("../plugins/codex/scripts/lib/state.mjs");
  const { waitForCondition } = await import("./helpers.mjs");
  const dir = makeTempDir("glue-presubmit-"), repo = path.join(dir, "repo"), binDir = path.join(dir, "bin");
  fs.mkdirSync(repo); fs.mkdirSync(binDir);
  initGitRepo(repo);
  installFakeCodex(binDir, "task-ok", { mutable: true });
  const binary = path.join(binDir, "codex"), starting = path.join(dir, "starting"), release = path.join(dir, "release");
  const source = fs.readFileSync(binary, "utf8");
  const gated = source.replace('case "thread/start": {', `case "thread/start": {
    fs.writeFileSync(${JSON.stringify(starting)}, "ready");
    while (!fs.existsSync(${JSON.stringify(release)})) await new Promise(resolve => setTimeout(resolve, 25));`);
  assert.notEqual(gated, source);
  fs.writeFileSync(binary, gated);
  const env = { ...buildEnv(binDir), CODEX_COMPANION_HOME: path.join(dir, "isolated"), CODEX_COMPANION_SESSION_ID: "glue-session" };
  const owner = spawn(process.execPath, [SCRIPT, "task", "--direct", "--quiet", "--fresh"], { cwd: repo, env, stdio: ["pipe", "pipe", "pipe"] });
  owner.stdin.end("Stop me before the turn starts.");
  const exited = new Promise(resolve => owner.once("exit", code => resolve(code)));
  const jobs = () => {
    const file = path.join(resolveStateDir(repo, env), "state.json");
    return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")).jobs : [];
  };
  const privateJob = id => JSON.parse(fs.readFileSync(path.join(resolveStateDir(repo, env), "jobs", `${id}.json`), "utf8"));
  try {
    await waitForCondition(() => fs.existsSync(starting) && jobs().some(job => job.ownerAttached), "gated thread start with attached owner");
    owner.kill("SIGINT");
    assert.equal(await exited, 130);
    await waitForCondition(() => jobs().some(job => job.ownerAttached === false), "owner detach");
  } finally { fs.writeFileSync(release, "continue"); }
  const id = jobs()[0].id;
  await waitForCondition(() => !["queued", "running"].includes(privateJob(id).status), "job end");
  const job = privateJob(id);
  const state = JSON.parse(fs.readFileSync(path.join(binDir, "fake-codex-state.json"), "utf8"));
  assert.equal(job.status, "interrupted");
  assert.equal(job.turnSubmission, null);
  assert.equal(state.nextTurnId, 1, "no turn/start reached the runtime");
  assert.equal(job.result.interruptionConfirmed, true);
  assert.equal(job.result.turnStatus, "notStarted");
});
