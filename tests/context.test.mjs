import "./test-environment.mjs";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { makeTempDir, initGitRepo, run, waitForCondition } from "./helpers.mjs";
import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { gitContext } from "../plugins/codex/scripts/lib/git-context.mjs";
import { agentMemoryFile, prepareAgentMemory } from "../plugins/codex/scripts/lib/agent-memory.mjs";
import { prepareClaudeSkills } from "../plugins/codex/scripts/lib/claude-memory.mjs";
import { skillInventory } from "../plugins/codex/hooks/claude-memory.mjs";
import { buildTurnInput } from "../plugins/codex/scripts/lib/codex.mjs";
import { contextSetup } from "../plugins/codex/scripts/lib/setup-config.mjs";
import { tryAcquireConcurrency, acquireConcurrency } from "../plugins/codex/scripts/lib/concurrency.mjs";
import { JobRuntime } from "../plugins/codex/scripts/lib/job-runtime.mjs";
import { readJobFile, resolveStateDir, writeJobFile } from "../plugins/codex/scripts/lib/state.mjs";

const script = fileURLToPath(new URL("../plugins/codex/scripts/codex-companion.mjs", import.meta.url));
const put = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
function fixture(t) {
  const root = makeTempDir("duet-context-"), repo = path.join(root, "repo");
  fs.mkdirSync(repo); initGitRepo(repo); installFakeCodex(root);
  const env = { ...buildEnv(root), CODEX_COMPANION_HOME: path.join(root, "isolated") };
  // Best effort: a killed wrapper's runtime can still be writing here. The
  // suite removes its whole root after reaping every process it spawned.
  t.after(() => {
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); }
    catch { /* Removed with the suite root. */ }
  });
  const call = (...args) => {
    const result = run(process.execPath, [script, ...args], { cwd: repo, env });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    return JSON.parse(result.stdout);
  };
  return { root, repo, env, call, state: () => JSON.parse(fs.readFileSync(path.join(root, "fake-codex-state.json"))) };
}

test("git context precedes the task, bounds changed paths and skips non-git/opt-out/failure", t => {
  const f = fixture(t);
  for (let index = 0; index < 48; index++) put(path.join(f.repo, `changed-${index}.txt`), "changed");
  const context = gitContext(f.repo, f.env);
  assert.match(context, /Branch\/upstream:.*main/);
  assert.equal(context.split("\n").filter(line => line.startsWith("?? ")).length, 40);
  assert.match(context, /8 additional changed paths omitted/);
  assert.ok(Buffer.byteLength(context) < 25 * 1024);
  assert.equal(gitContext(f.root, f.env), "");
  assert.equal(gitContext(f.repo, { ...f.env, CODEX_COMPANION_GIT_CONTEXT: "0" }), "");
  assert.equal(gitContext(f.repo, { ...f.env, PATH: path.join(f.root, "missing") }), "");
  f.call("task", "--json", "Context brief.");
  assert.ok(f.state().lastTurnStart.rawPrompt.startsWith(context + "Context brief."));
});

test("declared skills under HOME skip aliases of an unselected profile", () => {
  const home = makeTempDir(), pluginRoot = path.join(home, "plugin"), cwd = path.join(home, "repo");
  const env = { ...process.env, HOME: home, CLAUDE_CONFIG_DIR: path.join(home, "profile") };
  put(path.join(pluginRoot, "agents", "worker.md"), "---\nskills: [review]\n---\n");
  put(path.join(home, ".claude", "skills", "review", "SKILL.md"), "OTHER_PROFILE");
  put(path.join(env.CLAUDE_CONFIG_DIR, "skills", "review", "SKILL.md"), "SELECTED_PROFILE");
  fs.mkdirSync(path.join(cwd, ".claude"), { recursive: true });
  fs.symlinkSync(path.join(home, ".claude", "skills"), path.join(cwd, ".claude", "skills"), "dir");
  const options = { agentType: "worker", pluginRoot, cwd };
  assert.match(prepareClaudeSkills(options, env).text, /SELECTED_PROFILE/);
});

test("only declared agent skills cross over as supported items or bounded fallback text", t => {
  const root = makeTempDir("duet-skills-"), repo = path.join(root, "repo"), pluginRoot = path.join(root, "plugin");
  const env = { ...process.env, HOME: path.join(root, "home"), USERPROFILE: path.join(root, "home"), CLAUDE_CONFIG_DIR: path.join(root, "home", ".claude") };
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(repo);
  const file = path.join(pluginRoot, "skills", "review", "SKILL.md");
  put(path.join(pluginRoot, "agents", "codex-native.md"), "---\nname: codex-native\nskills:\n  - fugato:review\n---\nAgent.");
  put(file, "# Review\nFollow the review contract.");
  put(path.join(env.HOME, ".claude", "skills", "private", "SKILL.md"), "PARENT_ONLY_SKILL");
  const options = { agentType: "fugato:codex-native", pluginRoot, cwd: repo };
  const fallback = prepareClaudeSkills(options, env);
  assert.match(fallback.text, /Follow the review contract/);
  assert.doesNotMatch(fallback.text, /PARENT_ONLY_SKILL/);
  assert.deepEqual(fallback.skills, []);
  const supported = prepareClaudeSkills({ ...options, skillItemsSupported: true }, env);
  assert.equal(supported.text, "");
  assert.deepEqual(buildTurnInput("brief", supported.skills).at(-1), { type: "skill", name: "fugato:review", path: file });
  // Shipped worker declares no skills; parent ~/.claude/skills is never consulted.
  assert.deepEqual(prepareClaudeSkills({ agentType: "fugato:codex-native", cwd: repo }, env), { text: "", skills: [] });
  assert.deepEqual(prepareClaudeSkills({ agentType: "unknown", pluginRoot, cwd: repo }, env), { text: "", skills: [] });
  assert.deepEqual(prepareClaudeSkills({ ...options, skills: [] }, env), { text: "", skills: [] });
  assert.deepEqual(skillInventory([{ name: "bad", text: "x".repeat(30001) }]), []);
  const many = Array.from({ length: 40 }, (_, i) => ({ name: `skill-${i}`, text: "x".repeat(4000) }));
  assert.ok(prepareClaudeSkills({ skills: many }, env).text.length < 31000);
  assert.equal(buildTurnInput("brief").length, 1);
});

test("agent memory is opt-in, scoped by workspace/role, bounded and injected without sandbox changes", t => {
  const f = fixture(t), options = { workspace: f.repo, role: "worker" };
  assert.deepEqual(prepareAgentMemory(options, f.env), { text: "", agentMemory: { enabled: false } });
  assert.equal(fs.existsSync(path.join(f.env.CODEX_COMPANION_HOME, "duet", "agent-memory")), false);
  assert.equal(f.call("setup", "--agent-memory", "on", "--json").agentMemory, "on");
  const mixed = run(process.execPath, [script, "setup", "--agent-memory", "on", "--sync-tools"], { cwd: f.repo, env: f.env });
  assert.equal(mixed.status, 1);
  assert.match(mixed.stderr, /Run context\/concurrency setup separately/);
  assert.equal(prepareAgentMemory({ workspace: f.repo, role: "fugato:codex-native" }, f.env).agentMemory.path,
    agentMemoryFile(f.repo, "codex:codex-native", f.env), "native workers retain their 1.6.0 memory path");
  const file = agentMemoryFile(f.repo, "worker", f.env);
  put(file, Array.from({ length: 250 }, (_, i) => `memory-line-${i}`).join("\n"));
  const memory = prepareAgentMemory(options, f.env);
  assert.match(memory.text, /memory-line-199\n/);
  assert.doesNotMatch(memory.text, /memory-line-200/);
  assert.equal(memory.agentMemory.bounded, true);
  assert.notEqual(file, agentMemoryFile(f.repo, "reviewer", f.env));
  assert.notEqual(file, agentMemoryFile(f.root, "worker", f.env));
  const launched = f.call("task", "--sandbox", "read-only", "--json", "Memory brief.");
  const first = f.state().lastThreadStart;
  assert.match(first.developerInstructions, /memory-line-199/);
  assert.match(first.developerInstructions, /only when the current sandbox already permits/);
  assert.equal(first.sandbox, "read-only");
  const firstJob = JSON.parse(fs.readFileSync(path.join(resolveStateDir(f.repo, f.env), "jobs", `${launched.jobId}.json`)));
  put(file, "Memory changed after dispatch.");
  contextSetup({ agentMemory: "off", env: f.env });
  const continuation = f.call("task", "--continue", firstJob.id, "--json", "Continue memory.");
  assert.equal(f.state().lastThreadResume.developerInstructions, first.developerInstructions);
  const resumedJob = JSON.parse(fs.readFileSync(path.join(resolveStateDir(f.repo, f.env), "jobs", `${continuation.jobId}.json`)));
  assert.deepEqual(resumedJob.request.agentMemory, firstJob.request.agentMemory);
  assert.deepEqual(resumedJob.request.skills, firstJob.request.skills);
  contextSetup({ agentMemory: "on", env: f.env });
  put(file, "x".repeat(50000));
  assert.ok(prepareAgentMemory(options, f.env).text.length < 27 * 1024);
  fs.unlinkSync(file); fs.symlinkSync(path.join(f.repo, "secret"), file);
  assert.equal(prepareAgentMemory(options, f.env).agentMemory.unavailable, true);
});

test("Fugato concurrency is off by default and atomically queues across processes until confirmed end", async t => {
  const f = fixture(t), directory = path.join(f.env.CODEX_COMPANION_HOME, "duet", "concurrency");
  assert.equal(contextSetup({ env: f.env }).maxConcurrent, "off");
  tryAcquireConcurrency({ limit: "off", env: f.env }).release();
  assert.equal(fs.existsSync(directory), false);
  assert.equal(f.call("setup", "--max-concurrent", "1", "--json").maxConcurrent, 1);
  const held = tryAcquireConcurrency({ limit: 1, env: f.env });
  const module = new URL("../plugins/codex/scripts/lib/concurrency.mjs", import.meta.url).href;
  const attempt = submitted => run(process.execPath, ["--input-type=module", "-e", `
    import { tryAcquireConcurrency } from ${JSON.stringify(module)};
    const slot = tryAcquireConcurrency({limit: 1, jobFile: process.env.FIXTURE_JOB});
    console.log(Boolean(slot));
    if (slot) { ${submitted ? "slot.submitted();" : "slot.release();"} }
  `], { env: f.env });
  assert.equal(attempt(false).stdout.trim(), "false");
  const abort = new AbortController();
  let queued = false;
  await assert.rejects(acquireConcurrency({ env: f.env, signal: abort.signal, onQueued: () => { queued = true; abort.abort(); } }), /queue interrupted/);
  assert.equal(queued, true);
  const waiting = f.call("task", "--detached", "--report", "--json", "Wait for a slot.");
  const jobFile = path.join(resolveStateDir(f.repo, f.env), "jobs", `${waiting.jobId}.json`);
  const queuedJob = await waitForCondition(() => {
    const job = JSON.parse(fs.readFileSync(jobFile));
    return job.phase === "queued (concurrency limit)" ? job : null;
  }, "concurrency queue phase");
  assert.equal(queuedJob.status, "queued");
  assert.equal(fs.existsSync(path.join(f.root, "fake-codex-state.json")), false, "a queued worker does not admit a broker/thread turn");
  held.release();
  await waitForCondition(() => JSON.parse(fs.readFileSync(jobFile)).status === "completed", "admitted job completion");
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(directory, "slots.json"))), []);
  assert.equal(attempt(false).stdout.trim(), "true");
  f.env.FIXTURE_JOB = path.join(f.root, "held-job.json");
  put(f.env.FIXTURE_JOB, JSON.stringify({ result: { turnEnded: false } }));
  assert.equal(attempt(true).stdout.trim(), "true");
  assert.equal(tryAcquireConcurrency({ limit: 1, env: f.env }), null, "dead wrapper cannot free an unconfirmed turn");
  put(f.env.FIXTURE_JOB, JSON.stringify({ result: { turnEnded: true } }));
  const released = tryAcquireConcurrency({ limit: 1, env: f.env });
  assert.ok(released); released.release();
  await assert.rejects(acquireConcurrency({ env: f.env, jobFile: f.env.FIXTURE_JOB, signal: AbortSignal.abort() }), /queue interrupted/);
  put(f.env.FIXTURE_JOB, JSON.stringify({ leaseExpiresAt: Date.now() - 1 }));
  await assert.rejects(acquireConcurrency({ env: f.env, jobFile: f.env.FIXTURE_JOB }), /lease expired/);
  assert.equal(contextSetup({ maxConcurrent: "off", env: f.env }).maxConcurrent, "off");
});

test("adversarial submissions and previously stranded review slots belong to the wrapper", () => {
  const root = makeTempDir("duet-review-slot-");
  const env = { ...process.env, CODEX_COMPANION_HOME: path.join(root, "isolated") };
  const ledger = path.join(env.CODEX_COMPANION_HOME, "duet", "concurrency", "slots.json");
  const jobFile = path.join(root, "review.json");
  fs.writeFileSync(jobFile, JSON.stringify({ jobClass: "review", turnId: "adversarial" }));
  const acquire = () => tryAcquireConcurrency({ limit: 1, jobFile, env });
  const review = acquire();
  review.submitted();
  const [slot] = JSON.parse(fs.readFileSync(ledger));
  assert.equal(slot.submitted, false);
  assert.equal(acquire(), null);
  fs.writeFileSync(ledger, JSON.stringify([{ ...slot, pid: 2147483647, submitted: true }]));
  const next = acquire();
  assert.ok(next);
  next.release();
});

test("missing and unreadable dead reservations expire after a day of observed uncertainty only", t => {
  const root = makeTempDir("missing-slots-"), env = { ...process.env, CODEX_COMPANION_HOME: root };
  const ledger = path.join(root, "duet", "concurrency", "slots.json");
  const files = ["missing", "broken", "unresolved", "live"].map(name => path.join(root, name + ".json"));
  const day = 86400000;
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  put(files[1], "{");
  put(files[2], JSON.stringify({ result: { turnEnded: false } }));
  put(ledger, JSON.stringify(files.map((jobFile, i) => ({ jobFile, token: String(i), submitted: true,
    pid: i === 3 ? process.pid : 2147483647 }))));
  const admit = () => tryAcquireConcurrency({ limit: 3, env });
  assert.equal(admit(), null);
  now += day - 1;
  assert.equal(admit(), null);
  now++;
  const next = admit();
  assert.ok(next); next.release();
  assert.deepEqual(JSON.parse(fs.readFileSync(ledger)).map(slot => slot.jobFile), files.slice(2));
});

test("a queued watchdog handles a wake before admission and an ordinary expiry still aborts", async t => {
  const time = { now: 100000, tick: null };
  t.mock.method(Date, "now", () => time.now);
  t.mock.method(globalThis, "setInterval", callback => { time.tick = callback; return { unref() {} }; });
  const realSetTimeout = globalThis.setTimeout, realClearTimeout = globalThis.clearTimeout;
  const root = makeTempDir("duet-queued-wake-");
  const env = { ...process.env, CODEX_COMPANION_HOME: path.join(root, "isolated") };
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  contextSetup({ env, maxConcurrent: 1 });
  for (const wake of [true, false]) {
    const holder = tryAcquireConcurrency({ limit: 1, env });
    const cwd = makeTempDir("duet-queued-job-");
    const file = writeJobFile(cwd, "runtime", { id: "runtime", workspaceRoot: cwd, jobClass: "task", status: "queued", leaseSec: 1, leaseExpiresAt: time.now + 1000 });
    const runtime = new JobRuntime(cwd, "runtime");
    let polls = 0;
    const timeoutMock = t.mock.method(globalThis, "setTimeout", (cb, delay, ...args) => {
      if (delay !== 100) return realSetTimeout(cb, delay, ...args);
      const token = { cancelled: false };
      polls++;
      // Poll 1 lets acquireConcurrency observe the expired deadline first; poll 2 runs the watchdog tick.
      const runTick = polls === 2;
      queueMicrotask(() => {
        if (token.cancelled) return;
        if (runTick) time.tick();
        if (!token.cancelled) cb(...args);
      });
      return token;
    });
    const clearMock = t.mock.method(globalThis, "clearTimeout", token => {
      if (token && typeof token === "object" && "cancelled" in token) token.cancelled = true;
      else realClearTimeout(token);
    });
    try {
      const queued = acquireConcurrency({ jobFile: file, signal: runtime.abort.signal, env, onQueued() {
        holder.release();
        time.now += wake ? 210000 : 1001;
      } });
      if (wake) {
        (await queued).release();
        assert.ok(polls >= 2);
        assert.equal(readJobFile(file).leaseExpiresAt, time.now + 1000);
        assert.equal(runtime.reason, null);
      } else {
        await assert.rejects(queued, { turnStatus: "notStarted" });
        assert.ok(polls >= 2);
        assert.equal(runtime.reason, "lease_expired");
      }
    } finally { timeoutMock.mock.restore(); clearMock.mock.restore(); holder.release(); runtime.close(); }
  }
});
