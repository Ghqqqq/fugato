import "./test-environment.mjs";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { evaluateCommand } from "../plugins/codex/scripts/lib/acp-policy.mjs";
import { stageApprovalArtifact, verifyApprovalArtifact } from "../plugins/codex/scripts/lib/approval-artifacts.mjs";
import { scanClaudeInstructions } from "../plugins/codex/scripts/lib/claude-memory.mjs";
import { sliceClaudeTranscript } from "../plugins/codex/scripts/lib/claude-session-transfer.mjs";
import { collectReviewContext, resolveReviewTarget } from "../plugins/codex/scripts/lib/git.mjs";
import { actionApprovalRequest } from "../plugins/codex/scripts/lib/server-requests.mjs";
import { setConfig, upsertJob } from "../plugins/codex/scripts/lib/state.mjs";
import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { initGitRepo, makeTempDir, run } from "./helpers.mjs";

function git(cwd, ...args) {
  const result = run("git", args, { cwd });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

function reviewRepo() {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "file.txt"), "base\n");
  git(cwd, "add", "file.txt");
  git(cwd, "commit", "-qm", "base");
  return cwd;
}

const stopHook = fileURLToPath(new URL("../plugins/codex/scripts/stop-review-gate-hook.mjs", import.meta.url));
const stop = (cwd, env, input) => run(process.execPath, [stopHook], { cwd, env, input: JSON.stringify({ cwd, ...input }) });

function seatFixture() {
  const isolated = makeTempDir();
  const executionCwd = path.join(isolated, "room", "own seat");
  const commandCwd = path.join(executionCwd, "src");
  const other = path.join(isolated, "room", "other");
  fs.mkdirSync(commandCwd, { recursive: true });
  fs.mkdirSync(other, { recursive: true });
  return { executionCwd, commandCwd, other, env: { ...process.env, CODEX_COMPANION_HOME: isolated } };
}

test("ACP-2 / SEC-3 resolves shell operands and redirections from the command directory", () => {
  const options = seatFixture();
  fs.symlinkSync(options.other, path.join(options.commandCwd, "other-link"), "dir");
  // From the job root this spelling stays inside the worktree. From src it follows the link.
  for (const command of ["cat other-link/README", "cat <other-link/README", "printf ok >other-link/log"]) {
    assert.equal(evaluateCommand(command, options).code, "forbidden_command", command);
    assert.deepEqual(evaluateCommand(command, { ...options, commandCwd: options.executionCwd }), { allowed: true });
  }
  assert.equal(evaluateCommand("cat ../other/README", { ...options, commandCwd: options.executionCwd }).code, "forbidden_command");
  assert.deepEqual(evaluateCommand("cat ../README", options), { allowed: true });
  assert.deepEqual(evaluateCommand("cat *.txt", options), { allowed: true });
});

test("ACP-2 preserves a quoted or escaped space in an own-seat absolute operand", () => {
  const options = seatFixture();
  const file = path.join(options.executionCwd, "README file");
  for (const word of [JSON.stringify(file), file.replaceAll(" ", "\\ ")]) {
    for (const command of [`cat ${word}`, `sh -c 'cat ${word}'`, `echo $(cat ${word})`, `xargs cat ${word}`]) {
      assert.deepEqual(evaluateCommand(command, options), { allowed: true }, command);
    }
  }
});

test("SEC-20 reports a policy error only when nested executable text exceeds the budget", () => {
  const options = seatFixture();
  const nested = (text, depth) => "echo $(".repeat(depth) + text + ")".repeat(depth);
  assert.deepEqual(evaluateCommand(nested("echo ok", 3), options), { allowed: true });
  for (const cmd of ["echo $(echo ok)", "sh -c 'echo ok'", "env -S 'echo ok'", "eval 'echo ok'", "xargs echo"]) {
    assert.equal(evaluateCommand(nested(cmd, 3), options).code, "policy_error", cmd);
  }
});

test("MISC-10 preserves porcelain columns, patch whitespace and single-line filename listings", () => {
  const cwd = reviewRepo();
  const working = { mode: "working-tree" };
  fs.writeFileSync(path.join(cwd, "file.txt"), "base\n\t\n");
  const inline = collectReviewContext(cwd, working).content;
  assert.ok(inline.includes('## Git Status\n\n M "file.txt"\n'));
  assert.ok(inline.includes("+\t\n"));
  const filename = "first\nsecond";
  fs.writeFileSync(path.join(cwd, filename), "new\n");
  const changed = context => context.content.split("## Changed Files\n\n")[1].split("\n\n")[0].split("\n");
  assert.deepEqual(changed(collectReviewContext(cwd, working, { includeDiff: false })).filter(Boolean).sort(),
    [JSON.stringify(filename), '"file.txt"'].sort());
  git(cwd, "add", ".");
  git(cwd, "commit", "-qm", "changes");
  assert.deepEqual(changed(collectReviewContext(cwd, resolveReviewTarget(cwd, { base: "HEAD~1" }), { includeDiff: false })).filter(Boolean).sort(),
    [JSON.stringify(filename), '"file.txt"'].sort());
});

test("MISC-9 explicit review targets work even when the staged index listing overflows", t => {
  const cwd = reviewRepo();
  const original = childProcess.spawnSync;
  t.mock.method(childProcess, "spawnSync", (command, args, options) => {
    if (command === "git" && args.includes("--stage")) {
      return { status: null, error: Object.assign(new Error("index exceeds buffer"), { code: "ENOBUFS" }) };
    }
    return original(command, args, options);
  });
  syncBuiltinESMExports();
  try {
    assert.equal(resolveReviewTarget(cwd, { base: "HEAD" }).baseRef, "HEAD");
    assert.equal(resolveReviewTarget(cwd, { scope: "working-tree" }).mode, "working-tree");
    assert.equal(resolveReviewTarget(cwd, { scope: "branch" }).mode, "branch");
    assert.throws(() => resolveReviewTarget(cwd), /ls-files|index exceeds buffer/);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test("MISC-17 default-branch comparisons use the verified ref when a tag shares its name", () => {
  const cwd = reviewRepo();
  const base = git(cwd, "rev-parse", "HEAD").trim();
  git(cwd, "checkout", "-qb", "feature");
  fs.writeFileSync(path.join(cwd, "file.txt"), "feature\n");
  git(cwd, "commit", "-qam", "feature");
  git(cwd, "tag", "main");
  for (const originHead of [false, true]) {
    if (originHead) {
      git(cwd, "update-ref", "refs/remotes/origin/main", base);
      git(cwd, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    }
    for (const scope of ["auto", "branch"]) {
      const target = resolveReviewTarget(cwd, { scope });
      const context = collectReviewContext(cwd, target, { includeDiff: false });
      assert.equal(context.comparison.mergeBase, base);
      assert.ok(context.collectionGuidance.includes(`${base}..HEAD`));
      assert.equal(target.baseRef, "main");
      assert.equal(target.qualifiedBaseRef, "refs/heads/main");
      assert.deepEqual(context.changedFiles, ["file.txt"]);
    }
  }
});

test("MISC-14 combines successful Stop-hook notes in one nonblocking systemMessage", () => {
  const cwd = reviewRepo();
  setConfig(cwd, "stopReviewGate", true);
  upsertJob(cwd, { id: "pending-reader", jobClass: "task", sandbox: "read-only", status: "running" });
  const result = stop(cwd, process.env, { stop_hook_active: true });
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.deepEqual(Object.keys(payload), ["systemMessage"]);
  assert.match(payload.systemMessage, /already ran/);
  assert.match(payload.systemMessage, /pending-reader/);
});

test("DOCS-25 a bare ALLOW answer produces the malformed-output note", () => {
  const cwd = reviewRepo(), bin = makeTempDir();
  setConfig(cwd, "stopReviewGate", true);
  fs.writeFileSync(path.join(cwd, "file.txt"), "changed\n");
  installFakeCodex(bin);
  const preload = path.join(bin, "review-answer.mjs");
  fs.writeFileSync(preload, `
    import childProcess from "node:child_process";
    import { syncBuiltinESMExports } from "node:module";
    const original = childProcess.spawnSync;
    childProcess.spawnSync = (cmd, args, options) => {
      if (cmd === process.execPath && args[1] === "task") {
        return { status: 0, stdout: JSON.stringify({ rawOutput: process.env.TEST_GATE_ANSWER }) };
      }
      return original(cmd, args, options);
    };
    syncBuiltinESMExports();
  `);
  const review = answer => run(process.execPath, ["--import", preload, stopHook], {
    cwd, env: { ...buildEnv(bin), TEST_GATE_ANSWER: answer }, input: JSON.stringify({ cwd })
  });
  const malformed = review("ALLOW:   \nDetails on a later line");
  assert.equal(malformed.status, 0, malformed.stderr);
  assert.match(malformed.stdout ? JSON.parse(malformed.stdout).systemMessage : malformed.stderr, /unexpected answer/);
  const valid = review("ALLOW: Looks clean");
  assert.equal(valid.status, 0, valid.stderr);
  assert.equal(valid.stdout, "");
});

test("SEC-16 mapped command approvals check optional wire types before asking the parent", () => {
  const context = { threadId: "t", turnId: "r" };
  const check = fields => actionApprovalRequest({ id: 1, method: "item/commandExecution/requestApproval",
    params: { ...context, itemId: "i", startedAtMs: 1, command: "echo ok", cwd: "/repo", ...fields } },
    context, { forwardActions: true });
  for (const fields of [{ approvalId: 42 }, { commandActions: "invalid" }, { commandActions: [{ type: "read", command: "cat" }] }]) {
    const verdict = check(fields);
    assert.equal(verdict.request, null);
    assert.equal(verdict.reply.result.decision, "decline");
    assert.equal(verdict.summary.reason, "malformed-request");
  }
  for (const fields of [{}, { approvalId: null, commandActions: null }, { approvalId: "a", commandActions: [{ type: "unknown", command: "echo ok" }] }]) {
    assert.equal(check(fields).summary.reason, "ask-parent");
  }
});

test("SEC-17 approval staging and verification both require descriptor mode 0600", { skip: process.platform === "win32" }, () => {
  const cwd = makeTempDir();
  const stage = () => stageApprovalArtifact(cwd, "job", "sample");
  const artifact = stage();
  assert.equal(verifyApprovalArtifact(artifact), true);
  for (const mode of [0o644, 0o400]) {
    fs.chmodSync(artifact.path, mode);
    assert.equal(verifyApprovalArtifact(artifact), false);
    assert.throws(stage);
  }
  fs.chmodSync(artifact.path, 0o600);
  assert.deepEqual(stage(), artifact);
});

test("SEC-11 fork filters thinking from structured auxiliary tool results before sizing", () => {
  for (const data of ["opaque", "X".repeat(20000)]) {
    const blocks = [{ type: "thinking", thinking: "private" }, { type: "redacted_thinking", data }, { type: "text", text: "keep" }];
    const call = { type: "assistant", uuid: "call", message: { content: [{ type: "tool_use", id: "id", name: "test", input: {} }] } };
    const primary = { type: "tool_result", tool_use_id: "id", content: blocks };
    for (const [aux, filtered] of [[blocks, blocks.slice(-1)], [{ result: { content: blocks } }, { result: { content: blocks.slice(-1) } }]]) {
      const result = { type: "user", parentUuid: "call", message: { content: [primary] }, toolUseResult: aux };
      const slice = sliceClaudeTranscript([call, result].map(x => JSON.stringify(x)));
      const retained = JSON.parse(slice.lines[1]);
      assert.deepEqual(retained.toolUseResult, filtered);
      assert.deepEqual(retained.message.content[0].content, blocks.slice(-1));
      assert.equal(slice.meta.trimmedToolResults, 0);
    }
  }
});

test("MISC-18 fork falls back to an older complete exchange after repaired-size eviction", () => {
  const entries = [
    { type: "assistant", uuid: "12345678-1234-1234-1234-123456789001", parentUuid: null, message: { content: [{ type: "tool_use", id: "sample" }] } },
    { type: "user", uuid: "12345678-1234-1234-1234-123456789002", parentUuid: "12345678-1234-1234-1234-123456789001",
      message: { content: [{ type: "tool_result", tool_use_id: "sample", content: "Done" }] } }
  ];
  const newest = { type: "assistant", uuid: "12345678-1234-1234-1234-123456789003", parentUuid: null, message: { content: "A".repeat(600) } };
  const budgetBytes = Buffer.byteLength(JSON.stringify(newest));
  const lines = entries.concat(newest).map(entry => JSON.stringify(entry));
  const sliced = sliceClaudeTranscript(lines, { budgetBytes });
  assert.deepEqual(sliced.lines.map(JSON.parse), entries);
  assert.equal(sliced.meta.droppedEntries, 1);
  assert.equal(sliced.meta.slicedBytes, Buffer.byteLength(sliced.lines.join("\n") + "\n"));
  assert.deepEqual(sliceClaudeTranscript(lines, { budgetBytes: budgetBytes + 1 }).lines.map(JSON.parse), [newest]);

  // The paired group also fits its estimate but overflows after the result
  // links to the full call UUID. The older note fits even if initially evicted.
  const note = { type: "system" };
  const pairedLines = entries.map(entry => JSON.stringify(entry));
  const pairBudget = Buffer.byteLength(pairedLines.join("\n") + "\n") - 1;
  assert.deepEqual(sliceClaudeTranscript([JSON.stringify(note), ...pairedLines], { budgetBytes: pairBudget }).lines.map(JSON.parse), [note]);
});

test("MISC-19 fallback records an oversized CLAUDE.md as a named bounded omission", () => {
  const cwd = makeTempDir(), file = path.join(cwd, "CLAUDE.md");
  fs.writeFileSync(file, "");
  fs.truncateSync(file, 4 * 1024 * 1024 + 1);
  const inventory = scanClaudeInstructions(cwd);
  assert.equal(inventory.bounded, true);
  assert.deepEqual(inventory.omittedPaths, [fs.realpathSync(file)]);
  assert.equal(inventory.omittedCount, 1);
  assert.deepEqual(inventory.entries, []);
});
