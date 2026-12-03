import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { waitForCondition, readyBroker, requireLocalSockets } from "./helpers.mjs";
import { workerReportHarness } from "./fake-codex-fixture.mjs";
import { splitRawArgumentString } from "../plugins/codex/scripts/lib/args.mjs";
import { directReport, envelopeBytes, fullReport } from "../plugins/codex/scripts/lib/job-runtime.mjs";
import { isC2Report } from "../plugins/codex/scripts/lib/report-delivery.mjs";

const {
  lifecycle, fixture, storedFixtureJob, callAsync, checkDecisionReport
} = await workerReportHarness();

test("writer-locked follow-ups wait for busy or external writers, bound the wait and preserve fresh fallback", async t => {
  if (!await requireLocalSockets(t)) return;
  const json = (result, status = 0) => { assert.equal(result.status, status, result.stderr + result.stdout); return JSON.parse(result.stdout); };
  const { CodexAppServerClient } = await import("../plugins/codex/scripts/lib/app-server.mjs");
  const { unresolvedTask } = await import("../plugins/codex/scripts/lib/state.mjs");
  const f = fixture("writer-lock");
  f.env.CODEX_COMPANION_BROKER_WAIT_MS = "30000";
  const broker = await readyBroker(f.repo, f.env);
  t.after(broker.close);
  const owner = await CodexAppServerClient.connect(f.repo, { env: f.env, brokerEndpoint: broker.endpoint });
  t.after(() => owner.close());
  const makeThread = async () => (await owner.request("thread/start", { cwd: f.repo, sandbox: "read-only" })).thread.id;
  const target = await makeThread(), timedOut = await makeThread(), stopped = await makeThread(), other = await makeThread();
  const brokerPid = f.state().launches[0].pid;
  const requests = () => fs.readFileSync(path.join(f.dir, "fake-codex-state.json.requests.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
  const turns = id => f.state().threads.find(thread => thread.id === id).turns ?? [];
  const waitLine = "Thread is loaded in the shared Codex runtime; waiting for it to finish its current turn.";
  const follow = threadId => {
    const task = callAsync(f, "task", "--thread", threadId, "--sandbox", "read-only", "--report", "--json", "fixture follow-up");
    let progress = "", ended = false;
    task.child.stderr.on("data", data => { progress += data; });
    task.child.stdout.on("data", data => { progress += data; });
    task.done.then(() => { ended = true; });
    t.after(() => { if (!ended) task.child.kill("SIGTERM"); });
    return { ...task, waiting: async () => {
      await waitForCondition(() => progress.includes(waitLine) || ended, "broker wait or task outcome", 60000).catch(error => { throw new Error(error.message + "\n" + progress); });
      assert.ok(progress.includes(waitLine), progress);
    } };
  };
  const hold = async () => (await owner.request("turn/start", { threadId: other, input: [{ type: "text", text: "hold shared runtime" }] })).turn.id;
  const release = turnId => owner.request("turn/interrupt", { threadId: other, turnId });

  const held = await hold();
  const waiting = follow(target);
  await waiting.waiting();
  const privatePid = f.state().launches.at(-1).pid;
  assert.notEqual(privatePid, brokerPid);
  assert.throws(() => process.kill(privatePid, 0), { code: "ESRCH" }, "the colliding private runtime is closed before waiting");
  assert.equal(turns(target).length, 0);
  const fresh = json(f.call("task", "--fresh", "--report", "--json", "fixture fresh"));
  assert.equal(fresh.status, "completed");
  assert.notEqual(requests().find(request => request.method === "turn/start" && request.params.threadId === fresh.threadId).serverId, brokerPid);
  await release(held);
  const completed = json(await waiting.done);
  assert.equal(completed.status, "completed");
  assert.equal(turns(target).length, 1);
  assert.equal(requests().filter(request => request.method === "turn/start" && request.params.threadId === target).length, 1);
  assert.equal(requests().find(request => request.method === "turn/start" && request.params.threadId === target).serverId, brokerPid);

  const heldAgain = await hold();
  f.env.CODEX_COMPANION_BROKER_WAIT_MS = "100";
  const bounded = follow(timedOut);
  const blocked = json(await bounded.done, 2);
  assert.equal(blocked.status, "blocked");
  assert.equal(blocked.blockers[0].code, "thread_busy");
  assert.match(blocked.blockers[0].message, /shared runtime.*busy with another turn.*Retry after/i);
  assert.equal(turns(timedOut).length, 0);
  assert.equal(requests().some(request => request.method === "turn/start" && request.params.threadId === timedOut), false);
  const saved = storedFixtureJob(f, blocked.jobId);
  assert.equal(saved.result.turnEnded, true);
  assert.equal(saved.turnId, null);
  assert.equal(unresolvedTask(saved), false);
  assert.equal(Boolean(saved.recovered), false);
  assert.equal(json(f.call("result", blocked.jobId, "--json")).storedJob.report.blockers[0].code, "thread_busy");
  const retry = json(f.call("result", blocked.jobId), 2).next;
  assert.deepEqual(splitRawArgumentString(retry), ["fugato", "task", "--to", blocked.jobId, "--cwd", f.repo, "--sandbox", "read-only"]);

  // Stopping the foreground worker aborts backoff without submitting a turn.
  f.env.CODEX_COMPANION_BROKER_WAIT_MS = "30000";
  const stopping = follow(stopped);
  await stopping.waiting();
  stopping.child.kill("SIGTERM");
  const stopResponse = await stopping.done;
  assert.equal(stopResponse.status, 1, stopResponse.stderr);
  const stopReport = JSON.parse(stopResponse.stdout);
  assert.equal(stopReport.status, "interrupted");
  const stoppedJob = storedFixtureJob(f, stopReport.jobId);
  assert.equal(stoppedJob.result.turnEnded, true);
  assert.equal(stoppedJob.result.interruptionConfirmed, true);
  assert.equal(turns(stopped).length, 0);
  await release(heldAgain);
  assert.equal(json(f.call(...splitRawArgumentString(retry).slice(1), "--report", "--json", "fixture retry")).status, "completed");

  // Merged from worker-lifecycle-runtime: a broker resume waits for another runtime's active writer to release the thread.
  const ext = fixture("writer-lock");
  ext.env.CODEX_COMPANION_BROKER_WAIT_MS = "30000";
  const extOwner = await CodexAppServerClient.connect(ext.repo, { env: ext.env, disableBroker: true });
  t.after(() => extOwner.close());
  const { thread } = await extOwner.request("thread/start", { cwd: ext.repo, sandbox: "read-only" });
  const extBroker = await readyBroker(ext.repo, ext.env);
  t.after(extBroker.close);
  const extBrokerPid = ext.state().launches.at(-1).pid;
  const extTask = callAsync(ext, "task", "--thread", thread.id, "--sandbox", "read-only", "--report", "--json", "follow up");
  let extDone = false;
  extTask.done.then(() => { extDone = true; });
  t.after(async () => { if (!extDone) extTask.child.kill("SIGTERM"); await extTask.done; });
  const extRequests = () => fs.existsSync(path.join(ext.dir, "fake-codex-state.json.requests.jsonl"))
    ? fs.readFileSync(path.join(ext.dir, "fake-codex-state.json.requests.jsonl"), "utf8").trim().split("\n").map(JSON.parse) : [];
  const extResumes = () => extRequests().filter(request => request.method === "thread/resume" && request.params.threadId === thread.id);
  await waitForCondition(() => extDone || extResumes().length >= 2, "broker active-writer retry", 60000);
  assert.ok(extResumes().length >= 2, "the broker's active-writer rejection must retry before the holder exits");
  assert.equal(extRequests().filter(request => request.method === "turn/start").length, 0);
  await extOwner.close();
  const extReport = json(await extTask.done);
  assert.equal(extReport.status, "completed");
  assert.equal(extReport.threadId, thread.id);
  assert.ok(extResumes().every(request => request.serverId === extBrokerPid));
  const extStarts = extRequests().filter(request => request.method === "turn/start");
  assert.equal(extStarts.length, 1); assert.equal(extStarts[0].serverId, extBrokerPid);
  assert.equal(ext.state().appServerStarts, 2, "the waiter reuses the broker without spawning a private runtime");
});

// Shared fixture; these contracts were moved from worker-lifecycle to balance file runtime.
{
const {
  fs, path, run, splitRawArgumentString, spawnOwned, script, fixture, json, directLines, direct, waitUntil, job
} = lifecycle;

test("task --direct streams progress as owner, then resumes without replaying activity", async () => {
  const f = fixture("w9-feed"), gate = path.join(f.dir, "finish-turn");
  f.env.CODEX_FIXTURE_TURN_GATE = gate;
  const owner = spawnOwned(process.execPath, [script, "task", "--direct", "fixture"],
    { cwd: f.repo, env: f.env, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "", stderr = "";
  owner.stdout.on("data", chunk => { stdout += chunk; });
  owner.stderr.on("data", chunk => { stderr += chunk; });
  const closed = new Promise(resolve => owner.once("close", resolve));
  await waitUntil(() => {
    assert.equal(owner.exitCode, null, stderr || "direct owner exited before progress");
    return stdout.includes("\n");
  });
  assert.equal(owner.exitCode, null, "fixture completion is still gated");
  assert.equal(stdout.split("\n").some(line => line.startsWith("{")), false);
  fs.writeFileSync(gate, "complete");
  const done = direct({ status: await closed, stdout, stderr });
  assert.equal(done.status, "completed");
  const stored = storedFixtureJob(f, done.jobId);
  assert.equal(directLines(stdout).length - 1, stored.activity.length);
  assert.ok(stored.activity.length > 0);
  assert.equal(stored.leaseSec, 1800);
  assert.equal(stored.direct, true);
  assert.equal(stored.ownerId, json(f.call("result", done.jobId, "--details")).ownerId);
  assert.equal(stored.ownerDetachReason, "returned");
  assert.equal(stored.request.report, true);
  assert.equal(stored.request.detached, true);
  assert.doesNotMatch(JSON.stringify(done), /PRIVATE_FIXTURE/);
  const again = f.call("wait", done.jobId, "--owner", stored.ownerId, "--direct", "--details");
  const repeated = json(again);
  assert.equal(directLines(again.stdout).length, 1);
  assert.equal(repeated.activityCount, 0);
  assert.equal(repeated.turnId, stored.turnId);
  assert.equal(f.state().nextTurnId, 2);
});

test("direct questions provide executable re-wait and stdin-answer commands without replaying progress", () => {
  const f = fixture("w5-parent"), launch = json(f.call("task", "--detached", "--json", "--owner", "parent's owner", "fixture"));
  const output = f.call("wait", launch.jobId, "--owner", launch.ownerId, "--direct");
  const compact = direct(output);
  checkDecisionReport(f, output, "needs_answer", 0);
  const pending = json(f.call("result", launch.jobId, "--details"));
  assert.equal(compact.next, `fugato answer ${launch.agentName} --question '${pending.question.id}'`);
  assert.equal(pending.status, "needs_answer"); assert.ok(pending.question.id);
  assert.deepEqual(pending.question.options, ["Small", "Broad"]);
  assert.deepEqual(splitRawArgumentString(pending.waitCommand), ["node", script, "wait", launch.jobId, "--cwd", f.repo, "--owner", launch.ownerId, "--direct", "--after-question", pending.question.id]);
  assert.deepEqual(splitRawArgumentString(pending.answerCommand), ["node", script, "answer", launch.jobId, "--cwd", f.repo, "--owner", launch.ownerId, "--question", pending.question.id, "--json"]);
  const before = job(f, launch.jobId);
  assert.equal(before.direct, true); assert.equal(before.leaseSec, 180, "direct wait preserves the original lease duration");

  // Backdate lease deterministically so --after-question lease renewal is independent of wall clock.
  const backdated = before.leaseExpiresAt - 60000;
  storedFixtureJob(f, launch.jobId, { leaseExpiresAt: backdated });
  const stillPendingOutput = f.call(...splitRawArgumentString(pending.waitCommand).slice(2), "--timeout-sec", "1");
  const stillPending = direct(stillPendingOutput);
  assert.equal(directLines(stillPendingOutput.stdout).length, 1, "--after-question does not replay progress");
  assert.equal(stillPending.question.id, pending.question.id);
  assert.ok(job(f, launch.jobId).leaseExpiresAt > backdated);

  const answer = run(process.execPath, splitRawArgumentString(pending.answerCommand).slice(1), { cwd: f.repo, env: f.env, input: "Small PRIVATE_FIXTURE_ANSWER" });
  assert.equal(json(answer).status, "answer_submitted");
  const done = direct(f.call(...splitRawArgumentString(pending.waitCommand).slice(2)));
  assert.equal(done.status, "completed"); assert.equal(job(f, done.jobId).turnId, pending.turnId);
});
}

test("directReport keeps next for 3.4 KiB action-approval questions while enforcing the 2000-byte envelope elsewhere", () => {
  const approvalText = "Antigravity requests permission.\n" + "a".repeat(3500) + "\nAllow this operation once?";
  for (const backend of ["antigravity", "codex"]) {
    const job = { id: `task-${backend}-3k`, workspaceRoot: process.cwd(),
      request: { cwd: process.cwd(), ...(backend === "antigravity" ? { backend } : {}) } };
    const payload = { status: "needs_answer", jobId: job.id,
      question: { id: "action-approval-1", kind: "action-approval", text: approvalText, options: ["Allow once", "Deny"], expiresAt: Date.now() + 60000 } };
    const report = directReport(payload, job);
    assert.equal(report.next, `fugato answer ${job.id} --question 'action-approval-1'`);
    assert.equal(report.question.text, approvalText);
    assert.equal(isC2Report(report), true);
    assert.ok(envelopeBytes(report) <= 2000);

    // Extra envelope fields are still fitted into the 2000-byte budget.
    const crowded = directReport({ ...payload, blockers: [{ code: "notice", message: "m".repeat(1500) }],
      keyFindings: Array(10).fill("k".repeat(200)) }, job);
    assert.equal(crowded.next, `fugato answer ${job.id} --question 'action-approval-1'`);
    assert.equal(crowded.question.text, approvalText);
    assert.ok(envelopeBytes(crowded) <= 2000);
    assert.equal(isC2Report(crowded), true);
  }

  // Ordinary questions remain strictly inside the 2000-byte envelope.
  const regular = directReport({ status: "needs_answer", jobId: "task-regular-3k",
    question: { id: "question-1", kind: "question", text: "q".repeat(3500), options: ["A", "B"], expiresAt: Date.now() + 60000 } },
  { id: "task-regular-3k", workspaceRoot: process.cwd(), request: { cwd: process.cwd(), backend: "antigravity" } });
  const { summary, ...envelope } = regular;
  assert.ok(Buffer.byteLength(JSON.stringify(envelope)) <= 2000);
  assert.ok(regular.question.text.length < 2000);
  assert.equal(isC2Report(regular), true);

  // Nested thread_busy blocker with a long CJK action-approval keeps exact predecessor handles inside 2000 B.
  const predecessor = "owner-job";
  const cjkQuestion = { id: "approval-17", kind: "action-approval", text: "Review this proposed edit\n" + "文".repeat(3000), options: ["Allow", "Deny"] };
  const ownerReport = directReport({ jobId: predecessor, status: "needs_answer", question: cjkQuestion });
  assert.equal(ownerReport.question.text, cjkQuestion.text);
  const pinnedAnswerCommand = "fugato answer owner-job --cwd '/workspace/quoted path' --owner owner-7 --question 'approval-17' --json";
  const refused = { jobId: "refused-job", status: "blocked", blockers: [{ code: "thread_busy", message: "Predecessor has a pending approval.",
    predecessorJobId: predecessor, question: ownerReport.question, answerCommand: pinnedAnswerCommand, recoveryCommand: "fugato status owner-job --json" }] };
  const nestedCompact = directReport(refused);
  assert.ok(envelopeBytes(nestedCompact) <= 2000);
  assert.ok(isC2Report(nestedCompact));
  const [reference] = nestedCompact.blockers;
  assert.deepEqual([reference.question.id, reference.answerCommand, nestedCompact.next], [cjkQuestion.id, pinnedAnswerCommand, pinnedAnswerCommand]);
  assert.match(reference.details, /result.*owner-job.*--details/);
  assert.match(nestedCompact.details, /result.*refused-job.*--details/);
  assert.equal(fullReport(refused).blockers[0].question.text, cjkQuestion.text);
});
