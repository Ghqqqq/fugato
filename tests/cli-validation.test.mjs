import fs from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDir, initGitRepo } from "./helpers.mjs";
import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { parseArgs, splitReviewArgumentString } from "../plugins/codex/scripts/lib/args.mjs";
import { COMMAND_OPTIONS } from "../plugins/codex/scripts/lib/command-options.mjs";
import { resolveStateDir } from "../plugins/codex/scripts/lib/state.mjs";

const cli = fileURLToPath(new URL("../plugins/codex/scripts/codex-companion.mjs", import.meta.url));
const launcher = fileURLToPath(new URL("../plugins/codex/bin/duet", import.meta.url));

function snapshot(file) {
  if (!fs.existsSync(file)) return null;
  return fs.lstatSync(file).isDirectory()
    ? fs.readdirSync(file).sort().map(name => [name, snapshot(path.join(file, name))])
    : fs.readFileSync(file, "utf8");
}

test("parseArgs and splitReviewArgumentString reject malformed flags and typos", () => {
  const reviewCfg = { valueOptions: ["base", "scope", "model"], booleanOptions: ["wait", "background", "json"], rejectOptionTypos: true };
  assert.throws(() => parseArgs(["--enable-review-gate=garbage"], { booleanOptions: ["enable-review-gate"] }), /boolean/);
  assert.throws(() => parseArgs(["task-first", "--thread="], COMMAND_OPTIONS.result), /thread/);
  assert.throws(() => parseArgs(["--thread"], COMMAND_OPTIONS.task), /Missing value for --thread/);
  assert.throws(() => parseArgs(["--direct", "--model", "--frobnicate"], { ...COMMAND_OPTIONS.task, rejectUnknown: true }), /Unknown option: --frobnicate/);
  assert.throws(() => splitReviewArgumentString("--baes main", reviewCfg), /--base/);
  assert.throws(() => splitReviewArgumentString("--model --wait --json", reviewCfg), /Missing value for --model/);
  assert.deepEqual(parseArgs(["--direct", "--", "--help", "--json", "--follow", "-x"], { ...COMMAND_OPTIONS.task, rejectUnknown: true }).positionals,
    ["--help", "--json", "--follow", "-x"]);
});

test("CLI rejects malformed input before side effects, handles --help, and sanitizes diagnostics", t => {
  const dir = makeTempDir("cli-validation-"), repo = path.join(dir, "repo");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(repo); initGitRepo(repo); installFakeCodex(dir);
  const env = { ...buildEnv(dir), CODEX_COMPANION_HOME: path.join(dir, "isolated"),
    CLAUDE_PLUGIN_DATA: path.join(dir, "data"), HOME: path.join(dir, "home"),
    USERPROFILE: path.join(dir, "home"), CODEX_HOME: path.join(dir, "normal"),
    CODEX_SQLITE_HOME: path.join(dir, "normal"), CODEX_COMPANION_SESSION_ID: "cli-validation" };
  const stateDir = resolveStateDir(repo, env), jobs = [];
  fs.mkdirSync(path.join(stateDir, "jobs"), { recursive: true });
  for (const [id, status, createdAt] of [["task-first", "completed", "2026-01-01"], ["task-active", "queued", "2026-01-03"]]) {
    const job = { id, status, createdAt, updatedAt: createdAt, workspaceRoot: repo,
      sessionId: env.CODEX_COMPANION_SESSION_ID, jobClass: "task", leaseExpiresAt: 0,
      threadId: `thread-${id}`, request: { sandbox: "read-only" }, report: { status: "completed", summary: id } };
    jobs.push(job);
    fs.writeFileSync(path.join(stateDir, "jobs", `${id}.json`), JSON.stringify(job));
  }
  fs.writeFileSync(path.join(stateDir, "state.json"), JSON.stringify({ version: 1, config: { defaultSandbox: "read-only" }, jobs }));
  assert.equal(spawnSync(process.execPath, [cli, "status", "--json"], { cwd: repo, env, encoding: "utf8" }).status, 0);
  const notDirectory = path.join(dir, "file");
  fs.writeFileSync(notDirectory, "ordinary file");
  const state = () => ["isolated", "data", "home", "normal", "fake-codex-state.json", "processes"].map(name => [name, snapshot(path.join(dir, name))]);
  const before = state();
  const help = spawnSync(process.execPath, [cli, "task", "--direct", "--model", "--help"], { cwd: repo, env, encoding: "utf8" });
  assert.equal(help.status, 0, help.stderr);
  assert.ok(help.stdout.length);
  assert.deepEqual(state(), before, "--help must have no side effects");

  const reference = "absent\nInjected\r\t\x1b[31m\x7f\u0085\u2028";
  const cases = [
    { args: ["task", "--quiet"], input: " \n\t ", launcher: true },
    { args: ["task", "--quiet", "--sandbox", "invalid"], error: /sandbox/, launcher: true },
    { args: ["task", "--write", "--sandbox", "read-only"], error: /sandbox/ },
    { args: ["task", "--fast", "--normal"], error: /fast.*normal/ },
    { args: ["task", "--name", "task-1", "brief"], error: /reserved/ },
    { args: ["task", "--name", "bad name", "brief"], error: /--name/ },
    { args: ["task", "--fork", "--to", "task-first", "brief"], error: /--fork/ },
    { args: ["task", "--thread", "thread-task-first", "--sandbox", "read-only", "--fresh", "brief"], error: /cannot be combined/ },
    { args: ["task", "--thread", "thread-task-first", "--resume", "brief"], error: /cannot be combined/ },
    { args: ["task", "--thread", "thread-task-first", "--resume-last", "brief"], error: /cannot be combined/ },
    { args: ["task", "--direct", "--json", "brief"], direct: true },
    { args: ["task", "--direct", "--timeout-sec", "3601", "brief"], direct: true },
    { args: ["task", "--direct", "--lease-sec", "bad", "brief"], direct: true },
    { args: ["wait", "task-first", "--direct", "--json"], direct: true },
    { args: ["setup", "--default-sandbox", "read-only", "EXTRA"], error: /positional/ },
    { args: ["cancel", "task-active", "EXTRA", "--json"], error: /positional/ },
    { args: ["cancel", "--all", "task-active", "--json"], error: /--all/ },
    { args: ["runtime", "status", "EXTRA", "--json"], error: /positional/ },
    { args: ["runtime", "restart", "EXTRA", "--json"], error: /positional/ },
    { args: ["runtime", "unknown", "--json"], error: /status.*restart/ },
    { args: ["task", "--cwd", path.join(dir, "missing")], input: "Valid brief", error: /cwd/ },
    { args: ["journal", "start", "--cwd", notDirectory], input: '{"goal":"No phantom run","criteria":[]}', error: /cwd/ },
    { args: ["result", reference], sanitized: true },
    { args: ["task", "--continue", reference], sanitized: true },
    { args: ["task", "--direct", "--model", "--frobnicate"], direct: true },
    { args: ["review", "focus text"] },
    { args: ["adversarial-review", "--scope", "staged"], error: /scope/ }
  ];
  const input = path.join(dir, "stdin");
  for (const entry of cases) {
    const label = JSON.stringify(entry.args);
    fs.writeFileSync(input, entry.input ?? "");
    const fd = fs.openSync(input, "r");
    let result;
    try {
      result = spawnSync(process.execPath, [entry.launcher ? launcher : cli, ...entry.args], {
        cwd: repo, env, stdio: [fd, "pipe", "pipe"], encoding: "utf8", timeout: 60000
      });
    } finally { fs.closeSync(fd); }
    assert.equal(result.status, 1, `${label}: ${result.stderr}`);
    if (entry.error) assert.match(result.stderr, entry.error, label);
    if (entry.direct) {
      const report = JSON.parse(result.stdout);
      assert.equal(report.status, "error", label);
      assert.ok(report.summary.length, label);
    }
    if (entry.sanitized) {
      assert.doesNotMatch(result.stderr.trimEnd(), /[\x00-\x1f\x7f-\x9f\u2028\u2029]/, label);
      assert.match(result.stderr, /absent\\nInjected/, label);
    }
  }
  assert.deepEqual(state(), before, "invalid inputs must not mutate preferences, jobs or runtime state");
});
