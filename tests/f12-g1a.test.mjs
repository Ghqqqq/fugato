import assert from "node:assert/strict";
import cp from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { syncBuiltinESMExports } from "node:module";
import test from "node:test";
import { lifecycleHarness } from "./fake-codex-fixture.mjs";
import { parseArgs, splitRawArgumentString, splitReviewArgumentString } from "../plugins/codex/scripts/lib/args.mjs";
import { requestGrantsInSession, resolveWorkerTarget } from "../plugins/codex/scripts/lib/worker-resolve.mjs";
import { runTrackedJob } from "../plugins/codex/scripts/lib/tracked-jobs.mjs";
import { resolveSessionMarkersRoot } from "../plugins/codex/scripts/lib/session-markers.mjs";
import { startRun } from "../plugins/codex/scripts/lib/run-journal.mjs";
import { resolveStateDir, updateJob, upsertJob, writeJobFile } from "../plugins/codex/scripts/lib/state.mjs";

const { fixture, run, script, json, direct, makeTempDir } = await lifecycleHarness();
const lib = name => new URL(`../plugins/codex/scripts/lib/${name}.mjs`, import.meta.url).href;
const readJson = file => JSON.parse(fs.readFileSync(file, "utf8"));
const stored = (f, id) => readJson(path.join(resolveStateDir(f.repo, f.env), "jobs", `${id}.json`));

function setup() {
  const f = fixture("review-ok");
  f.env.CODEX_COMPANION_HOME = process.env.CODEX_COMPANION_HOME;
  f.env.CODEX_COMPANION_SESSION_ID = path.basename(f.dir);
  return f;
}

function withPreload(f, source, args) {
  const preload = path.join(f.dir, "inject.mjs");
  fs.writeFileSync(preload, `import cp from 'node:child_process'; import fs from 'node:fs'; import path from 'node:path';
    import { syncBuiltinESMExports } from 'node:module';
    ${source}
    syncBuiltinESMExports();
  `);
  return run(process.execPath, ["--import", preload, script, ...args], { cwd: f.repo, env: f.env });
}

// Substitute only the detached PID handshake. The companion still publishes,
// reads and claims the reservation through its regular production entry points.
function interceptSpawn(body) {
  return `const spawnSync = cp.spawnSync;
    cp.spawnSync = function(command, args, ...rest) {
      if (command === process.execPath && args[0] === '--input-type=module' &&
          JSON.parse(args.at(-1)).args.includes('task-worker')) { ${body} }
      return spawnSync.call(this, command, args, ...rest);
    };`;
}

function seed(f, patch) {
  const job = { jobClass: "task", workspaceRoot: f.repo, sessionId: f.env.CODEX_COMPANION_SESSION_ID,
    status: "completed", threadId: patch.id, createdAt: new Date().toISOString(), ...patch };
  upsertJob(f.repo, job);
  writeJobFile(f.repo, job.id, job);
  return job;
}

test("CLI1-1: enabling permission mapping retains the recorded read-only ceiling", () => {
  const f = setup();
  const first = json(f.call("task", "--json", "--sandbox", "read-only", "First turn"));
  json(f.call("setup", "--permission-mapping", "claude", "--json"));
  const follow = json(f.call("task", "--to", first.jobId, "--claude-permission-mode", "default", "--json", "Continue"));
  assert.equal(follow.sandboxPolicy.type, "readOnly");
  assert.equal(stored(f, follow.jobId).request.permissionPolicy.explicitSandbox, "read-only");
});

test("CLI1-2: enqueue preserves an adoption and publishes the replacement's receipt and marker", () => {
  const f = setup();
  const launch = json(withPreload(f, `
    import { adoptJob } from '${lib("job-runtime")}';
    import { listJobs, updateJob } from '${lib("state")}';
    const append = fs.appendFileSync;
    fs.appendFileSync = function(file, data, ...args) {
      if (typeof data === 'string' && data.includes('Queued for background execution.')) {
        const job = listJobs(process.cwd())[0];
        adoptJob(process.cwd(), job.id, 'replacement');
        updateJob(process.cwd(), job.id, () => ({ ownerAttached: true, leaseSec: 777 }));
      }
      return append.call(this, file, data, ...args);
    };
    ${interceptSpawn("return {status: 0, stdout: String(process.pid)};")}
  `, ["task", "--background", "--json", "Dispatch"]));
  const current = stored(f, launch.jobId);
  assert.equal(launch.sessionId, "replacement");
  assert.equal(current.sessionId, "replacement");
  assert.equal(launch.ownerId, current.ownerId);
  assert.equal(current.retiredOwnerIds.length, 1);
  assert.equal(current.ownerAttached, true);
  assert.equal(current.leaseSec, 777);
  assert.equal(current.request.prompt, "Dispatch");
  assert.equal(readJson(path.join(resolveSessionMarkersRoot(f.env), "replacement", launch.jobId + ".json")).jobId, launch.jobId);
});

test("CLI1-3: a nonce replay and status lookup use the original session after rotation", () => {
  const f = setup();
  const session = f.env.CODEX_COMPANION_SESSION_ID;
  for (const destination of [session, "adopted-session"]) {
    const nonce = "nonce-" + destination, id = "task-" + nonce;
    seed(f, { id, dispatchNonce: nonce, dispatchSessionId: session, sessionId: destination, ownerId: "replacement",
      retiredOwnerIds: ["original"], result: { turnEnded: true }, ownerAttached: true });
    const status = json(f.call("status", "--all", "--json", "--dispatch-nonce", nonce));
    assert.equal(status.latestFinished?.id, id);
    const replay = direct(f.call("task", "--direct", "--quiet", "--dispatch-nonce", nonce, "Replay"), 2);
    assert.equal(replay.status, "ownership_moved");
    assert.equal(replay.jobId, id);
    assert.equal(readJson(path.join(resolveStateDir(f.repo, f.env), "state.json")).jobs.filter(job => job.dispatchNonce === nonce).length, 1);
  }
});

test("CLI1-4: private PID receipts recover dead workers and fence late claims", () => {
  const f = setup();
  const launch = json(withPreload(f, interceptSpawn("return {status: 0, stdout: '2147483647'};"),
    ["task", "--background", "--json", "Dispatch"]));
  assert.equal(stored(f, launch.jobId).pid, 2147483647);
  for (const backend of ["codex", "antigravity"]) {
    const job = seed(f, { id: "task-" + backend, backend, launcherPid: 2147483647, pid: null,
      createdAt: "2000-01-01T00:00:00.000Z", status: "queued", turnSubmission: null, startedAt: null });
    assert.equal(json(f.call("status", job.id, "--json")).job.status, "failed");
    assert.equal(stored(f, job.id).result.turnStatus, "notStarted");
    assert.equal(f.call("task-worker", "--job-id", job.id).status, 0);
    assert.equal(stored(f, job.id).executionClaim, undefined);
  }
  assert.equal(json(f.call("status", launch.jobId, "--json")).job.status, "failed");
});

test("CLI1-4: definitive spawn failure settles immediately while an ambiguous handshake allows a claim", () => {
  for (const definitive of [true, false]) {
    const f = setup();
    const failure = withPreload(f, interceptSpawn("return {status: null, stdout: '', error: new Error('lost handshake')};") +
      `cp.spawn = () => { throw Object.assign(new Error('fallback failed'), {firstSpawnFailed: ${definitive}}); };`,
    ["task", "--background", "--json", "Dispatch"]);
    assert.equal(failure.status, 1);
    const [job] = readJson(path.join(resolveStateDir(f.repo, f.env), "state.json")).jobs;
    assert.equal(job.status, definitive ? "failed" : "queued");
    if (definitive) assert.equal(stored(f, job.id).result.turnStatus, "notStarted");
    else {
      assert.ok(stored(f, job.id).launchUncertainAt);
      assert.equal(json(f.call("status", job.id, "--json")).job.status, "queued");
      const claimed = f.call("task-worker", "--job-id", job.id);
      assert.equal(claimed.status, 0, claimed.stderr);
      assert.equal(stored(f, job.id).status, "completed");
    }
  }
});

test("CLI1-5: journal-linked foreground jobs retain their full dispatch request", () => {
  const f = setup(), cwd = path.join(f.repo, "pkg");
  fs.mkdirSync(cwd);
  const { runId } = startRun(f.repo, f.env.CODEX_COMPANION_SESSION_ID, { goal: "Test linkage", criteria: [] }, f.env);
  const result = json(f.call("task", "--json", "--cwd", cwd, "--run", runId, "--approve-browser-origin", "https://example.org", "Run"));
  const job = stored(f, result.jobId);
  assert.equal(job.request?.cwd, cwd);
  assert.equal(job.request.run, runId);
  assert.deepEqual(job.request.approvedBrowserOrigins, ["https://example.org"]);
});

test("MODES-1: the queued private linkage is readable when job_started is appended", () => {
  const f = setup();
  const { runId } = startRun(f.repo, f.env.CODEX_COMPANION_SESSION_ID, { goal: "Test ordering", criteria: [] }, f.env);
  const observation = path.join(f.dir, "observed.json"), jobs = path.join(resolveStateDir(f.repo, f.env), "jobs");
  // Resolve the record path here: a preload that imports state.mjs gets its
  // own module instance on Node 18.18 and cannot share the held state lock.
  const result = withPreload(f, `
    const write = fs.writeFileSync;
    fs.writeFileSync = function(file, data, ...rest) {
      if (typeof file === "number" && typeof data === "string" && data.includes('"job_started"')) {
        const jobId = JSON.parse(data).jobId, record = path.join(${JSON.stringify(jobs)}, jobId + ".json");
        write(${JSON.stringify(observation)}, fs.existsSync(record) ? fs.readFileSync(record) : 'null');
      }
      return write.call(this, file, data, ...rest);
    };
  `, ["task", "--json", "Run"]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readJson(observation)?.runId, runId);
  assert.equal(readJson(observation)?.status, "queued");
});

test("CLI1-6: creating a nested repository mid-turn keeps artifacts under the admitted workspace", () => {
  const f = setup(), cwd = path.join(f.repo, "pkg");
  fs.mkdirSync(cwd);
  const result = json(withPreload(f, `
    const write = fs.writeFileSync;
    fs.writeFileSync = function(file, data, ...rest) {
      if (typeof file === 'string' && typeof data === 'string' && data.includes('"turnInterruptAttempted"') &&
          !fs.existsSync(${JSON.stringify(path.join(cwd, ".git"))})) {
        cp.execFileSync("git", ["init", "-q", ${JSON.stringify(cwd)}]);
      }
      return write.call(this, file, data, ...rest);
    };
  `, ["task", "--cwd", cwd, "--json", "Run"]));
  assert.ok(fs.existsSync(path.join(cwd, ".git")));
  const job = stored(f, result.jobId);
  assert.equal(result.ownerId, job.ownerId);
  assert.equal(result.resultFile, job.resultFile);
  assert.equal(readJson(result.resultFile).jobId, job.id);
});

test("CLI1-8: rescue skips a newer attempt with a requested handle and a known notStarted outcome", () => {
  const f = setup();
  seed(f, { id: "task-started", createdAt: "2025-01-01", status: "failed", turnId: "actual", result: { turnEnded: true } });
  seed(f, { id: "task-refused", createdAt: "2025-01-02", status: "failed", result: { turnStatus: "notStarted", turnEnded: true } });
  assert.equal(json(f.call("task-resume-candidate", "--json")).candidate?.id, "task-started");
});

test("CLI2-10: rescue selects an idle thread when another session occupies the newer thread", () => {
  const f = setup();
  seed(f, { id: "task-idle", createdAt: "2025-01-01" });
  seed(f, { id: "task-busy", createdAt: "2025-01-02" });
  seed(f, { id: "task-live", createdAt: "2025-01-03", sessionId: "another", status: "running", turnId: "live", threadId: "task-busy", pid: process.pid });
  assert.equal(json(f.call("task-resume-candidate", "--json")).candidate?.id, "task-idle");
});

test("CLI1-9: repeated fork dispatch imports just one transcript for its nonce", () => {
  const f = setup(), source = path.join(f.env.HOME, ".claude", "projects", "repo", "session.jsonl");
  fs.mkdirSync(path.dirname(source), { recursive: true });
  fs.writeFileSync(source, JSON.stringify({ type: "user", message: { content: "Prior request" } }) + "\n");
  const args = ["task", "--fork", "--source", source, "--direct", "--quiet", "--dispatch-nonce", "fork-nonce", "Fork"];
  const first = direct(f.call(...args));
  assert.equal(direct(f.call(...args)).jobId, first.jobId);
  fs.unlinkSync(source);
  assert.equal(direct(f.call(...args)).jobId, first.jobId);
  assert.equal(f.state().externalAgentImports.length, 1);
  assert.equal(stored(f, first.jobId).request.threadId, f.state().lastExternalAgentImport.threadId);
});

test("CLI1-9: fork import persists on the reservation before enqueue and a retry reuses it", () => {
  const f = setup(), source = path.join(f.env.HOME, ".claude", "projects", "repo", "session.jsonl");
  fs.mkdirSync(path.dirname(source), { recursive: true });
  fs.writeFileSync(source, JSON.stringify({ type: "user", message: { content: "Prior request" } }) + "\n");
  const args = ["task", "--fork", "--source", source, "--direct", "--quiet", "--dispatch-nonce", "fork-crash-nonce", "Fork"];
  const interrupted = withPreload(f, `
    const append = fs.appendFileSync;
    fs.appendFileSync = function(file, data, ...rest) {
      if (typeof data === "string" && data.includes("Queued for background execution.")) {
        throw new Error("simulated launcher death after fork import");
      }
      return append.call(this, file, data, ...rest);
    };
  `, args);
  assert.equal(interrupted.status, 1);
  const [reserved] = readJson(path.join(resolveStateDir(f.repo, f.env), "state.json")).jobs;
  const imported = f.state().lastExternalAgentImport;
  assert.equal(reserved.status, "queued");
  assert.equal(reserved.threadId, imported.threadId);
  assert.equal(reserved.forkImportId, imported.importId);
  const privateBeforeEnqueue = stored(f, reserved.id);
  assert.equal(privateBeforeEnqueue.threadId, imported.threadId);
  assert.equal(privateBeforeEnqueue.forkImportId, imported.importId);
  assert.equal(privateBeforeEnqueue.forked, true);
  assert.equal(privateBeforeEnqueue.request, undefined);

  // While the original launcher is still alive, a concurrent same-nonce retry
  // observes the durable import state and waits without re-importing or double-enqueueing.
  updateJob(f.repo, reserved.id, () => ({ launcherPid: process.pid }));
  const statusBeforeEnqueue = json(f.call("status", "--all", "--json", "--dispatch-nonce", "fork-crash-nonce"));
  assert.equal(statusBeforeEnqueue.running[0]?.threadId, imported.threadId);
  assert.equal(statusBeforeEnqueue.running[0]?.forkImportId, imported.importId);
  const whileAlive = direct(f.call("task", "--fork", "--source", source, "--direct", "--quiet", "--dispatch-nonce", "fork-crash-nonce", "--timeout-sec", "1", "Fork"));
  assert.equal(whileAlive.jobId, reserved.id);
  assert.equal(whileAlive.status, "queued");
  assert.equal(f.state().externalAgentImports.length, 1);
  assert.equal(stored(f, reserved.id).request, undefined);
  assert.equal(stored(f, reserved.id).launchAttemptAt, undefined);

  // Once the original launcher is gone, a retry claims launch and reuses the
  // durable import metadata even if the original transcript has been removed.
  updateJob(f.repo, reserved.id, () => ({ launcherPid: 2147483647 }));
  fs.unlinkSync(source);
  const retried = direct(f.call(...args));
  assert.equal(retried.jobId, reserved.id);
  assert.equal(retried.status, "completed");
  assert.equal(f.state().externalAgentImports.length, 1);
  assert.equal(stored(f, reserved.id).request.threadId, imported.threadId);
  assert.equal(stored(f, reserved.id).request.forkImportId, imported.importId);
  assert.equal(stored(f, reserved.id).request.forked, true);
});

test("CLI1-10: review executes the target chosen before the worktree is cleaned", () => {
  const f = setup(), dirty = path.join(f.repo, "untracked");
  fs.writeFileSync(dirty, "dirty");
  const result = json(withPreload(f, `
    const append = fs.appendFileSync;
    fs.appendFileSync = function(file, data, ...rest) {
      if (typeof data === 'string' && data.includes('Starting Codex Review') && fs.existsSync(${JSON.stringify(dirty)})) {
        fs.unlinkSync(${JSON.stringify(dirty)});
      }
      return append.call(this, file, data, ...rest);
    };
  `, ["review", "--json"]));
  assert.equal(fs.existsSync(dirty), false);
  assert.equal(result.target.mode, "working-tree");
});

test("CLI1-11: a compatibility background receipt includes the mapped approval policy", () => {
  const f = setup();
  json(f.call("setup", "--permission-mapping", "claude", "--json"));
  const launch = json(withPreload(f, interceptSpawn("return {status: 0, stdout: String(process.pid)};"),
    ["task", "--background", "--json", "--claude-permission-mode", "default", "Run"]));
  assert.equal(launch.approvalPolicy, "untrusted");
  assert.equal(stored(f, launch.jobId).request.permissionPolicy.approvalPolicy, "untrusted");
});

test("CLI1-12: both slash tokenizers preserve quoted Windows paths and literal separator tails", () => {
  const cwd = String.raw`C:\Work Files\Repo`, config = { valueOptions: ["cwd"] };
  for (const fn of [splitRawArgumentString, splitReviewArgumentString]) {
    for (const tail of ["", " -- exact focus"]) {
      const tokens = fn(`--cwd "${cwd}"${tail}`, config);
      assert.equal(parseArgs(tokens, config).options.cwd, cwd);
      if (tail) assert.deepEqual(tokens.slice(2), fn === splitRawArgumentString ? ["--", "exact", "focus"] : ["--", "exact focus"]);
    }
  }
});

test("MISC-3: inheriting request grants requires a nonempty matching original session", () => {
  const job = { request: {}, sessionId: null, dispatchSessionId: null };
  assert.equal(requestGrantsInSession(job, null), false);
  assert.equal(requestGrantsInSession({ ...job, sessionId: "B", dispatchSessionId: "A" }, "B"), false);
  assert.equal(requestGrantsInSession({ ...job, sessionId: "A", dispatchSessionId: "A" }, "A"), true);
});

test("MISC-5: a by-name answer cannot acquire the owner that just adopted the indexed job", () => {
  const f = setup(), original = seed(f, { id: "task-adopted", agentName: "Ada", ownerId: "old", status: "running", pendingQuestion: { id: "q" } });
  for (const patch of [{ sessionId: "B" }, { agentName: "Other" }, {}]) {
    writeJobFile(f.repo, original.id, { ...original, ownerId: "replacement", ...patch });
    assert.throws(() => resolveWorkerTarget(f.repo, "Ada", { command: "answer", pending: true, sessionId: original.sessionId }), /ownership changed/);
  }
});

function reviewFixture() {
  const dir = makeTempDir();
  return { workspaceRoot: dir, id: "review-sample", jobClass: "review", rawOutputFile: path.join(dir, "output"), resultFile: path.join(dir, "result") };
}
const reviewSuccess = () => ({ exitStatus: 0, payload: { status: 0, turnEnded: true }, rendered: "Review completed.", summary: "Done" });

test("RUNTIME-10: cancellation accepted during review artifact publication wins the terminal commit", async t => {
  const review = reviewFixture(), write = fs.writeFileSync;
  t.mock.method(fs, "writeFileSync", function(file, ...args) {
    if (file === review.rawOutputFile) updateJob(review.workspaceRoot, review.id, () => ({ cancelRequested: { reason: "cancelled_by_user" } }));
    return write.call(this, file, ...args);
  });
  const result = await runTrackedJob(review, reviewSuccess);
  assert.equal(result.exitStatus, 1);
  assert.equal(result.jobStatus, "cancelled");
  assert.equal(readJson(review.resultFile).interruptionReason, "cancelled_by_user");
  const job = readJson(path.join(resolveStateDir(review.workspaceRoot), "jobs", review.id + ".json"));
  assert.equal(job.status, result.jobStatus);
  assert.equal(job.result.interruptionConfirmed, true);
  assert.equal(job.turnInterruptAttempted ?? false, false);
});

test("RUNTIME-12: persistent review artifact failure records the original error and clears the PID", async t => {
  const review = reviewFixture(), write = fs.writeFileSync;
  let attempt = 0;
  t.mock.method(fs, "writeFileSync", function(file, ...args) {
    if (file === review.resultFile) throw new Error("artifact write " + ++attempt);
    return write.call(this, file, ...args);
  });
  await assert.rejects(runTrackedJob(review, reviewSuccess), /artifact write 1/);
  const job = readJson(path.join(resolveStateDir(review.workspaceRoot), "jobs", review.id + ".json"));
  assert.equal(job.status, "failed");
  assert.equal(job.pid, null);
  assert.equal(job.errorMessage, "artifact write 1");
});

test("STATE-2: inferred needs_input and blocked reports retain their outcome and schedule an exact-turn recheck", async t => {
  const calls = [], spawn = cp.spawnSync;
  t.mock.method(cp, "spawnSync", function(command, args, ...rest) {
    if (command === process.execPath && args[0] === "--input-type=module") {
      calls.push(JSON.parse(args.at(-1)).args);
      return { status: 0, stdout: "1234" };
    }
    return spawn.call(this, command, args, ...rest);
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  for (const status of ["needs_input", "blocked"]) {
    const root = makeTempDir(), job = { workspaceRoot: root, jobClass: "task", id: "task-" + status };
    const report = { status, summary: "Response captured" };
    await runTrackedJob(job, () => ({ jobStatus: status, exitStatus: 2, threadId: "thr", turnId: "turn",
      payload: { inferredCompletion: true, turnEnded: false }, report }));
    const current = readJson(path.join(resolveStateDir(root), "jobs", job.id + ".json"));
    assert.deepEqual(current.report, report);
    assert.equal(current.turnResolution, "unknown");
    assert.equal(current.inferredRecheck.turnId, "turn");
    assert.equal(calls.at(-1)[1], "inferred-turn-recheck");
  }
});

test("NATIVE-4: a turn-only clamp narrows execution while a follow-up retains its thread sandbox", () => {
  const f = setup();
  for (const mapped of [false, true]) {
    const mode = mapped ? ["--claude-permission-mode", "default"] : [];
    if (mapped) json(f.call("setup", "--permission-mapping", "claude", "--json"));
    const first = json(f.call("task", "--json", ...mode, "--sandbox", "workspace-write", "--turn-sandbox", "read-only", "Read now"));
    assert.equal(first.sandboxPolicy.type, "readOnly");
    const saved = stored(f, first.jobId);
    assert.equal(saved.request.sandbox, "workspace-write");
    assert.equal(saved.request.turnSandbox, "read-only");
    if (mapped) assert.equal(saved.request.permissionPolicy.explicitSandbox, "workspace-write");
    const next = json(f.call("task", "--json", "--to", first.jobId, ...mode, "Next turn"));
    assert.equal(next.sandboxPolicy.type, "workspaceWrite");
    const narrower = json(f.call("task", "--json", ...mode, "--sandbox", "read-only", "--turn-sandbox", "danger-full-access", "Still read only"));
    assert.equal(narrower.sandboxPolicy.type, "readOnly");
  }
  assert.match(f.call("task", "--turn-sandbox", "invalid", "Task").stderr, /--turn-sandbox/);
});

test("NATIVE-12: a release token frees only its session's unclaimed reservation", () => {
  const f = setup();
  const reserve = () => json(f.call("reserve-name", "--session-cwd", f.repo, "--preferred", "Ada"));
  const release = token => json(f.call("reserve-name", "--session-cwd", f.repo, "--release-token", token)).released;
  const first = reserve(), session = f.env.CODEX_COMPANION_SESSION_ID;
  assert.equal(first.name, "Ada");
  assert.ok(first.token);
  f.env.CODEX_COMPANION_SESSION_ID = "foreign-session";
  assert.equal(release(first.token), false);
  f.env.CODEX_COMPANION_SESSION_ID = session;
  assert.equal(release(first.token), true);
  const second = reserve();
  assert.equal(second.name, "Ada");
  assert.notEqual(second.token, first.token);
  assert.equal(release(first.token), false);
  const job = json(f.call("task", "--json", "--agent-name", "Ada", "Claim"));
  assert.equal(stored(f, job.jobId).agentName, "Ada");
  assert.equal(release(second.token), false);
  assert.notEqual(reserve().name, "Ada");
});

test("cancel accepts hook owner and session options as internal values", async () => {
  const { COMMAND_OPTIONS } = await import("../plugins/codex/scripts/lib/command-options.mjs");
  for (const key of ["owner", "session"]) assert.ok(COMMAND_OPTIONS.cancel.internalValueOptions?.includes(key));
});

test("CLI1-4: an abandoned reservation with accepted cancellation records a confirmed stop before turn start", () => {
  const f = setup();
  const job = seed(f, { id: "task-abandoned", status: "queued", createdAt: "2000-01-01", launcherPid: 2147483647,
    cancelRequested: { reason: "cancelled_by_user" }, pid: null, turnSubmission: null });
  json(f.call("status", job.id, "--json"));
  const saved = stored(f, job.id);
  assert.equal(saved.status, "cancelled");
  assert.equal(saved.result.turnStatus, "notStarted");
  assert.equal(saved.result.interruptionReason, "cancelled_by_user");
  assert.equal(saved.result.interruptionConfirmed, true);
});
