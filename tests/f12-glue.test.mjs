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
