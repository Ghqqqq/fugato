import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { lifecycleHarness, buildEnv, installFakeCodex } from './fake-codex-fixture.mjs';
import { installFakeAntigravity } from './fake-antigravity-fixture.mjs';
import { contextSetup } from '../plugins/codex/scripts/lib/setup-config.mjs';
import { makeTempDir, preloadedMain, readyBroker, requireLocalSockets, waitForCondition } from './helpers.mjs';
import { sendBrokerShutdown } from '../plugins/codex/scripts/lib/broker-lifecycle.mjs';
const {
  fs, path, initGitRepo, resolveStateDir, run, readJobFile, script, alive, fixture, json, direct, waitUntil, patchJob
} = await lifecycleHarness();

const storedJob = (f, id) => readJobFile(path.join(resolveStateDir(f.repo, f.env), "jobs", `${id}.json`));

for (const backend of ["codex", "antigravity", "review"]) {
  test(`cancellation wins the submission lock for ${backend} and releases the slot`, () => {
    const f = fixture("review-ok"), preload = path.join(f.dir, "stop-at-submit.mjs");
    const agy = installFakeAntigravity(f.dir);
    f.env.FUGATO_ANTIGRAVITY_BIN = agy.binary;
    contextSetup({ env: f.env, maxConcurrent: 1 });
    const scripts = new URL("../plugins/codex/scripts/lib/", import.meta.url);
    fs.writeFileSync(preload, `import fs from "node:fs";
      import { requestCancel } from "${scripts}job-runtime.mjs";
      import { listJobs } from "${scripts}state.mjs";
      import { AcpClient } from "${scripts}acp-client.mjs";
      const backend = ${JSON.stringify(backend)};
      let armed = false;
      function stop() {
        armed = false;
        const job = listJobs(process.cwd())[0];
        requestCancel(process.cwd(), job.id);
      }
      const append = fs.appendFileSync;
      fs.appendFileSync = function(file, data, ...rest) {
        if (String(data).includes("Thread ready (")) {
          if (backend === "review") stop();
          else armed = true;
        }
        return append.call(this, file, data, ...rest);
      };
      const request = AcpClient.prototype.request;
      AcpClient.prototype.request = async function(method, ...args) {
        const result = await request.call(this, method, ...args);
        if (method === "session/new") armed = true;
        return result;
      };
      // Commit after the last poll, just before the submission writer acquires its lock.
      const rename = fs.renameSync;
      fs.renameSync = function(from, to, ...args) {
        if (armed && String(to).endsWith(".state-lock")) {
          const stack = new Error().stack;
          if (stack.includes("at updateJob (") && !stack.includes("at renewLease (") &&
              (backend === "antigravity" || stack.includes("at captureTurn ("))) stop();
        }
        return rename.call(this, from, to, ...args);
      };`);
    const args = backend === "review" ? ["review", "--scope", "working-tree"] :
      ["task", "--fresh", "--json", "--backend", backend, "Submission barrier"];
    const result = run(process.execPath, [preloadedMain(f.dir, preload, script), ...args], { cwd: f.repo, env: f.env });
    const id = /Job handle: ([^;]+)/.exec(result.stderr)?.[1];
    assert.ok(id, result.stderr);
    const saved = storedJob(f, id);
    assert.equal(saved.cancelRequested?.reason, "cancelled_by_user", result.stderr);
    const requests = backend === "antigravity" ? agy.requests() :
      fs.existsSync(path.join(f.dir, "fake-codex-state.json.requests.jsonl")) ? f.requests() : [];
    assert.deepEqual(requests.filter(row => ["turn/start", "review/start", "session/prompt"].includes(row.method)).map(row => row.method), []);
    assert.equal(result.status, 1, result.stderr);
    assert.equal(saved.status, "cancelled");
    assert.equal(saved.turnSubmission, null);
    assert.equal(saved.result.turnStatus, "notStarted");
    assert.equal(saved.result.turnEnded, true);
    assert.equal(saved.result.interruptionConfirmed, true);
    if (backend === "review") assert.equal(result.stdout, "Review interrupted.\n");
    else assert.equal(saved.report.status, "cancelled");
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.env.CODEX_COMPANION_HOME, "duet", "concurrency", "slots.json"))), []);
  });
}

test("submission records distinguish a dead wrapper's pending start from a never-submitted turn (never submitted)", async t => {
  if (!await requireLocalSockets(t)) return;
  const brokerFile = f => path.join(resolveStateDir(f.repo, f.env), "broker.json");
  const requests = f => fs.existsSync(path.join(f.dir, "fake-codex-state.json.requests.jsonl")) ? f.requests() : [];
  const follow = (f, threadId, cwd = f.repo) => run(process.execPath,
    [script, "task", "--thread", threadId, "--sandbox", "read-only", "--direct", "--quiet", "follow up"], { cwd, env: f.env });
  const workspace = f => { const cwd = path.join(f.dir, "other-workspace"); fs.mkdirSync(cwd); initGitRepo(cwd); return cwd; };
  const kill = async pid => { process.kill(pid, "SIGKILL"); await waitUntil(() => !alive(pid)); };

  await t.test("explicit start rejection clears submission before failure or broker retry", async () => {
    const f = fixture("reject-turn-start"), gate = path.join(f.dir, "fake-codex-state.json.reject-start");
    fs.writeFileSync(gate, JSON.stringify({ code: -32602, message: "unsupported effort for selected model" }));
    const first = f.call("task", "--fresh", "--sandbox", "read-only", "--direct", "--quiet", "--timeout-sec", "60", "invalid");
    const rejected = storedJob(f, JSON.parse(first.stdout.trim().split("\n").at(-1)).jobId);
    fs.rmSync(gate);
    const corrected = JSON.parse(f.call("task", "--to", rejected.id, "--sandbox", "read-only", "--direct", "--quiet", "corrected").stdout.trim().split("\n").at(-1));

    const malformed = fixture("malformed-turn-start");
    const lostReply = malformed.call("task", "--fresh", "--sandbox", "read-only", "--report", "--json", "malformed reply");
    const lost = storedJob(malformed, /Job handle: ([^;]+)/.exec(lostReply.stderr)?.[1]);
    const busy = fixture("reject-turn-start"), busyGate = path.join(busy.dir, "fake-codex-state.json.reject-start");
    const keeper = await readyBroker(busy.repo, busy.env);
    try {
      const seed = direct(busy.call("task", "--fresh", "--sandbox", "read-only", "--direct", "--quiet", "seed"));
      fs.writeFileSync(busyGate, JSON.stringify({ code: -32001, message: "Shared Codex broker is busy." }));
      const launch = json(busy.call("task", "--to", seed.jobId, "--detached", "--json", "busy"));
      // It submits again every few seconds. Hold it, so that it ends between two attempts also on a slow machine.
      const waiting = await waitUntil(() => {
        const job = storedJob(busy, launch.jobId);
        if (!fs.readFileSync(job.logFile, "utf8").includes("waiting for it to finish")) return;
        process.kill(job.pid, "SIGSTOP");
        const held = storedJob(busy, launch.jobId);
        if (held.turnSubmission === null) return held;
        process.kill(job.pid, "SIGCONT");
      });
      await kill(waiting.pid);
      const admission = path.join(busy.env.CODEX_COMPANION_HOME, "duet", "thread-admission");
      for (const lock of fs.readdirSync(admission)) for (const owner of fs.readdirSync(path.join(admission, lock))) {
        if (owner.startsWith(`owner-${waiting.pid}-`)) fs.utimesSync(path.join(admission, lock, owner), 0, 0);
      }
      fs.rmSync(busyGate);
      const retry = JSON.parse(busy.call("task", "--to", launch.jobId, "--direct", "--quiet", "retry").stdout.trim().split("\n").at(-1));
      assert.deepEqual({ rejected: { submission: rejected.turnSubmission, turnStatus: rejected.result?.turnStatus,
        turnEnded: rejected.result?.turnEnded, follow: corrected.status },
      malformed: { submitted: Boolean(lost.turnSubmission), turnStatus: lost.result?.turnStatus ?? null },
      busy: { submission: waiting.turnSubmission, turnId: waiting.turnId ?? null,
        recovery: storedJob(busy, launch.jobId).recovery?.turnStatus, follow: retry.status,
        turns: busy.state().threads[0].turns.length } },
      { rejected: { submission: null, turnStatus: "notStarted", turnEnded: true, follow: "completed" },
        malformed: { submitted: true, turnStatus: null },
        busy: { submission: null, turnId: null, recovery: "notStarted", follow: "completed", turns: 2 } });
    } finally { fs.rmSync(busyGate, { force: true }); keeper.close(); }
  });

  for (const scenario of ["cross-workspace replacement", "legacy record"]) {
    await t.test(scenario, async () => {
      const f = fixture("before-turn-start"), stateFile = path.join(f.dir, "fake-codex-state.json"), remote = workspace(f);
      const launch = json(f.call("task", "--fresh", "--detached", "--json", "never submitted"));
      let keeper;
      try {
        await waitUntil(() => fs.existsSync(stateFile + ".before-start"));
        const original = storedJob(f, launch.jobId);
        assert.ok(original.threadId && !original.turnId);
        await kill(original.pid);
        const broker = JSON.parse(fs.readFileSync(brokerFile(f)));
        await sendBrokerShutdown(broker.endpoint); await waitUntil(() => !alive(broker.pid));
        assert.equal(requests(f).filter(request => request.method === "turn/start").length, 0);
        if (scenario === "cross-workspace replacement") {
          keeper = await readyBroker(f.repo, f.env);
          assert.equal(direct(follow(f, original.threadId, remote)).status, "completed");
        } else {
          const stateDir = resolveStateDir(f.repo, f.env), file = path.join(stateDir, "jobs", `${original.id}.json`);
          const record = storedJob(f, original.id), index = JSON.parse(fs.readFileSync(path.join(stateDir, "state.json")));
          delete record.turnSubmission;
          for (const candidate of index.jobs) if (candidate.id === original.id) delete candidate.turnSubmission;
          fs.writeFileSync(file, JSON.stringify(record)); fs.writeFileSync(path.join(stateDir, "state.json"), JSON.stringify(index));
          patchJob(f, original.id, { startedAt: new Date(Date.now() + 60000).toISOString() });
          assert.equal(direct(follow(f, original.threadId, remote), 2).blockers[0].code, "thread_busy");
          patchJob(f, original.id, { startedAt: new Date(Date.now() - 60000).toISOString() });
        }
        const before = requests(f).length;
        json(f.call("result", original.id, "--details"), 1);
        assert.equal(storedJob(f, original.id).recovery.turnStatus, "notStarted");
        if (scenario === "legacy record") assert.equal(requests(f).slice(before).filter(request => request.method === "thread/read").length, 1);
        else {
          assert.equal(original.turnSubmission, null);
          assert.equal(storedJob(f, original.id).recovery.source, "submission-record");
          assert.deepEqual(requests(f).slice(before), [], "a never-submitted job needs no runtime read");
        }
        assert.equal(direct(follow(f, original.threadId)).status, "completed");
      } finally { fs.writeFileSync(stateFile + ".release-start", "release"); keeper?.close(); }
    });
  }

  await t.test("submission write failure sends no turn", () => {
    // CommonJS preload: Node 18.18 cannot run extensionless fixture executables under --import.
    const f = fixture("task-ok"), preload = path.join(f.dir, "fail-submission.cjs");
    fs.writeFileSync(preload, `const fs = require('node:fs');
      const rename = fs.renameSync;
      fs.renameSync = function(source, target) {
        if (String(target).includes('/jobs/') && String(target).endsWith('.json')) {
          const record = JSON.parse(fs.readFileSync(source, 'utf8'));
          if (record.turnSubmission) throw Object.assign(new Error('injected submission write failure'), { code: 'EIO' });
        }
        return rename.call(this, source, target);
      };`);
    f.env.NODE_OPTIONS = `--require=${preload}`;
    const report = direct(f.call("task", "--fresh", "--direct", "--quiet", "fixture"), 1);
    assert.equal(report.status, "failed");
    assert.equal(storedJob(f, report.jobId).status, "failed");
    assert.equal(storedJob(f, report.jobId).result.turnStatus, "notStarted");
    assert.equal(storedJob(f, report.jobId).turnSubmission, null);
    assert.equal(requests(f).filter(request => request.method === "turn/start").length, 0);
  });
});

test("an owner stop recorded before submission sends no turn and confirms the interruption", async () => {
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
  const owner = spawn(process.execPath, [script, "task", "--direct", "--quiet", "--fresh"], { cwd: repo, env, stdio: ["pipe", "pipe", "pipe"] });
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
