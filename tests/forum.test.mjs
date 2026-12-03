import "./test-environment.mjs";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import childProcess, { spawn } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { createInterface } from "node:readline";
import { createRoom, listRooms, postEvent, readRoom, readIndex, readThread, readResource, openItems, pending, ack, setStatus, unreadFooter, updateMember, releaseMemberClaim, roundtableStatus, renderRoundtableStatus, renderForum } from "../plugins/codex/scripts/lib/forum.mjs";
import { resolveStateDirForRoot } from "../plugins/codex/scripts/lib/state.mjs";
import { resolveRoster, clampGeminiEffort, personaInstructions, CHAIR_CARD } from "../plugins/codex/scripts/lib/roundtable-personas.mjs";
import { effectiveRoleTable, personaModelsSetup, readPersonaModels, roleModelsSetup } from "../plugins/codex/scripts/lib/setup-config.mjs";
import { formatRoundtableStartMembers, validateRoundtableSeats } from "../plugins/codex/scripts/codex-companion.mjs";
import { approveDuet } from "../plugins/codex/scripts/duet-permission-hook.mjs";
import { parentBridgeConfig } from "../plugins/codex/scripts/lib/codex.mjs";
import { initGitRepo, makeTempDir, run } from "./helpers.mjs";
import { candidateWorkspaceDiff, createMemberWorkspaces } from "../plugins/codex/scripts/lib/roundtable-workspaces.mjs";
import { lifecycleHarness } from "./fake-codex-fixture.mjs";

const script = fileURLToPath(new URL("../plugins/codex/scripts/codex-companion.mjs", import.meta.url));
function fixture({ git = false } = {}) {
  const dir = makeTempDir("forum-"), env = { ...process.env, CODEX_COMPANION_HOME: path.join(dir, "isolated"), CODEX_COMPANION_SESSION_ID: "chair-session" };
  if (git) {
    initGitRepo(dir);
    fs.writeFileSync(path.join(dir, "tracked.txt"), "Base\n"); fs.writeFileSync(path.join(dir, ".gitignore"), "isolated/\n");
    assert.equal(run("git", ["add", "tracked.txt", ".gitignore"], { cwd: dir }).status, 0);
    assert.equal(run("git", ["commit", "-m", "Initial workspace"], { cwd: dir }).status, 0);
  }
  const room = createRoom({ sessionId: env.CODEX_COMPANION_SESSION_ID, workspaceRoot: dir, goal: "Reproduce the race and deliver a fix.", members: resolveRoster() }, env);
  const post = (author, kind, body = "Independent evidence", extra = {}) => postEvent(room.roomId, author, { kind, body, ...extra }, env);
  return { dir, env, room, post, read: (reader, options) => readIndex(room.roomId, reader, options, env),
    thread: (reader, seq) => readThread(room.roomId, reader, seq, env), state: () => readRoom(room.roomId, env),
    call: (args, input, extra = {}) => run(process.execPath, [script, ...args], { cwd: dir, env: { ...env, ...extra }, input }) };
}
const json = result => { assert.equal(result.status, 0, result.stderr + result.stdout); return JSON.parse(result.stdout); };
function storeMemberJob(f, name, jobId, patch) {
  const directory = path.join(resolveStateDirForRoot(f.dir, f.env), "jobs");
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, `${jobId}.json`), JSON.stringify({ id: jobId, sessionId: f.room.sessionId, workspaceRoot: f.dir,
    threadId: `thread-${name}`, turnId: `turn-${jobId}`, status: "completed", ...patch }));
  updateMember(f.room.roomId, name, { status: "active", jobIds: [jobId], threadId: `thread-${name}` }, f.env);
}

test("candidate stats cap lines and bytes, preserve overflow prefixes and set Git execution timeouts", t => {
  const f = fixture({ git: true }), id = f.room.roomId;
  const candidate = f.post("critic", "candidate", "Large candidate");
  const original = childProcess.spawnSync, calls = [], statCalls = [];
  let overflow = false;
  const largeStat = Array(1000).fill(`${"界".repeat(90)} | 1 +`).join("\n");
  const mock = t.mock.method(childProcess, "spawnSync", (command, args, options) => {
    calls.push(options);
    if (command === "git" && args.includes("--stat")) {
      statCalls.push(options);
      return { stdout: overflow ? largeStat : "x\n".repeat(1000), stderr: "", status: overflow ? null : 0,
        ...(overflow ? { error: Object.assign(new Error("Output buffer full"), { code: "ENOBUFS" }) } : {}) };
    }
    return original(command, args, options);
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  const first = readResource(id, "chair", `candidate/${candidate.seq}`, f.env);
  assert.equal(first.diff.statTruncated, true);
  assert.ok(Buffer.byteLength(first.diff.stat) <= 4000); assert.ok(first.diff.stat.split("\n").length <= 40);
  assert.match(first.diff.stat, /Stat truncated/);
  const member = f.room.members.find(member => member.name === "critic");
  assert.equal(first.diff.statCommand, `git --no-pager -C '${member.workspace.path}' diff --no-ext-diff --no-textconv --no-color ${member.workspace.base}..HEAD --stat --`);
  assert.match(renderForum(first), /Read full stat: git --no-pager/);
  overflow = true;
  const second = readResource(id, "chair", `candidate/${candidate.seq}`, f.env);
  assert.equal(second.diff.statTruncated, true); assert.match(second.diff.stat, /Stat truncated/);
  assert.ok(Buffer.byteLength(second.diff.stat) <= 4000); assert.ok(second.diff.stat.split("\n").length <= 40);
  assert.ok(calls.every(options => options.timeout === 10000 && options.killSignal === "SIGKILL"));
  assert.ok(statCalls.every(options => options.maxBuffer === 64 * 1024));
});

test("thread resources enforce event and byte budgets with sealed, cursor-safe continuation pages", () => {
  const f = fixture(), id = f.room.roomId, root = f.post("critic", "finding", "界".repeat(4000));
  const file = path.join(f.env.CODEX_COMPANION_HOME, "duet", "roundtables", id, "events.jsonl");
  const events = Array.from({ length: 1000 }, (_, index) => ({ ...root, seq: index + 1, thread: root.seq, replyTo: index ? root.seq : null, initial: index === 0 }));
  fs.writeFileSync(file, events.map(event => JSON.stringify(event)).join("\n") + "\n");
  const resource = `thread/${root.seq}`, sealed = readResource(id, "improver", resource, f.env);
  assert.deepEqual(sealed.events, []); assert.equal(sealed.next, null);
  assert.deepEqual(f.state().members.find(member => member.name === "improver").expanded, {});
  f.post("improver", "intent");
  const first = readResource(id, "improver", resource, f.env, { limit: 5000 });
  assert.ok(first.events.length > 0 && first.events.length < 25);
  assert.ok(Buffer.byteLength(JSON.stringify(first.events)) <= 128 * 1024);
  assert.equal(first.events[0].body.length, 4000);
  assert.deepEqual(first.next, { resource, after: first.events.at(-1).seq, limit: 25 });
  const member = f.state().members.find(member => member.name === "improver");
  assert.equal(member.expanded[root.seq], first.next.after); assert.equal(member.indexCursor, 0);
  const second = readResource(id, "improver", resource, f.env, { after: first.next.after, limit: 2 });
  assert.deepEqual(second.events.map(event => event.seq), [first.next.after + 1, first.next.after + 2]);
  assert.equal(f.state().members.find(member => member.name === "improver").expanded[root.seq], second.events.at(-1).seq);
  const cli = json(f.call(["forum", "read", id, "--resource", resource, "--after", String(first.next.after), "--limit", "2", "--json"]));
  assert.deepEqual(cli.events, second.events);
  assert.match(renderForum(first), new RegExp(`Continue: forum_read\\(resource="${resource}", after=${first.next.after}`));
  const last = readResource(id, "chair", resource, f.env, { after: 998 });
  assert.deepEqual(last.events.map(event => event.seq), [999, 1000]); assert.equal(last.next, null);
  const short = fs.readFileSync(file, "utf8").trim().split("\n").map(JSON.parse).map(event => ({ ...event, body: "Short evidence" }));
  fs.writeFileSync(file, short.map(event => JSON.stringify(event)).join("\n") + "\n");
  assert.equal(f.thread("chair", root.seq).events.length, 25);
});

test("member summaries show recent bounded history and page the remaining jobs and commits explicitly", () => {
  const f = fixture({ git: true }), id = f.room.roomId, member = f.room.members.find(member => member.name === "critic");
  const git = args => { const result = run("git", args, { cwd: member.workspace.path }); assert.equal(result.status, 0, result.stderr); return result.stdout.trim(); };
  const tree = git(["rev-parse", "HEAD^{tree}"]), commits = [], total = 12;
  let parent = member.workspace.base;
  for (let index = 0; index < total; index++) {
    parent = git(["commit-tree", tree, "-p", parent, "-m", `History ${index}`]); commits.unshift(parent);
    storeMemberJob(f, "critic", `history-${index}`, { report: { status: "completed", summary: `Report ${index}` } });
  }
  git(["update-ref", "HEAD", parent]);
  const before = f.state(), resource = "member/critic", summary = readResource(id, "chair", resource, f.env);
  assert.equal(summary.member.jobCount, total); assert.equal(summary.member.jobsOmitted, 2);
  assert.deepEqual(summary.member.jobs.map(job => job.jobId), Array.from({ length: 10 }, (_, index) => `history-${total - 1 - index}`));
  assert.deepEqual(summary.member.workspace.commits, commits.slice(0, 10));
  assert.equal(summary.member.workspace.commitCount, total); assert.equal(summary.member.workspace.commitsOmitted, 2);
  assert.deepEqual(summary.next, { resource, after: 10, limit: 10 });
  assert.match(renderForum(summary), /2 jobs omitted/); assert.match(renderForum(summary), /2 commits omitted/);
  const jobs = [], allCommits = [];
  let page = { resource, after: 0, limit: 5 };
  const maxIterations = total;
  let iterations = 0;
  while (page) {
    assert.ok(++iterations <= maxIterations, `pagination exceeded ${maxIterations} iterations`);
    const view = readResource(id, "chair", page.resource, f.env, page);
    assert.ok(view.member.jobs.length <= 5); assert.ok(view.member.workspace.commits.length <= 5);
    jobs.push(...view.member.jobs.map(job => job.jobId)); allCommits.push(...view.member.workspace.commits);
    if (view.next) assert.ok(Number.isInteger(view.next.after) && view.next.after > page.after && view.next.after < total);
    page = view.next;
  }
  assert.deepEqual(jobs, Array.from({ length: total }, (_, index) => `history-${total - 1 - index}`)); assert.deepEqual(allCommits, commits);
  const cli = json(f.call(["forum", "read", id, "--resource", resource, "--after", "10", "--limit", "2", "--json"]));
  assert.deepEqual(cli.member.jobs.map(job => job.jobId), ["history-1", "history-0"]);
  assert.deepEqual(f.state(), before);
});

test("room status leads with only chair attention, resource pointers and a concise empty case", () => {
  const f = fixture({ git: true }), id = f.room.roomId;
  const empty = roundtableStatus({ roomId: id, sessionId: f.room.sessionId }, f.env);
  assert.deepEqual(empty.attention, []);
  assert.match(renderRoundtableStatus(empty), /^Nothing needs the chair\.\nRoundtable/);
  const old = f.post("critic", "question", "Unaddressed old question");
  const addressed = f.post("critic", "request", "Need chair judgment", { mentions: ["chair"] });
  f.post("critic", "question", "Recent unaddressed question");
  f.post("conjecturer", "intent");
  const initial = f.post("improver", "intent");
  const notify = f.post("critic", "finding", "Older reply makes the wake batch ready", { replyTo: initial.seq });
  const wake = f.post("critic", "request", "Please resume", { mentions: ["improver"] });
  const candidate = f.post("critic", "candidate", "Unreviewed delivery");
  const reviewed = f.post("improver", "candidate", "Reviewed delivery");
  f.post("conjecturer", "finding", "Independently checked", { replyTo: reviewed.seq });
  const eventFile = path.join(f.env.CODEX_COMPANION_HOME, "duet", "roundtables", id, "events.jsonl");
  const events = fs.readFileSync(eventFile, "utf8").trim().split("\n").map(JSON.parse);
  for (const event of events) if ([old.seq, notify.seq].includes(event.seq)) event.at = new Date(Date.now() - 60000).toISOString();
  fs.writeFileSync(eventFile, events.map(event => JSON.stringify(event)).join("\n") + "\n");
  storeMemberJob(f, "critic", "failed-job", { status: "failed" });
  storeMemberJob(f, "conjecturer", "question-job", { status: "running", phase: "needs_answer" });
  storeMemberJob(f, "improver", "blocked-job", { report: { status: "blocked", summary: "Missing dependency" } });
  fs.rmSync(f.room.members.find(member => member.name === "critic").workspace.path, { recursive: true });
  const before = f.state().members.map(({ indexCursor, expanded, notifiedSeq, firstPendingAt }) => ({ indexCursor, expanded, notifiedSeq, firstPendingAt }));
  const status = json(f.call(["roundtable", "status", id, "--json"]));
  assert.equal(Object.keys(status)[0], "attention");
  assert.deepEqual(status.attention.filter(item => item.kind === "open_item").map(item => item.resource), [`post/${old.seq}`, `post/${addressed.seq}`]);
  assert.deepEqual(status.attention.filter(item => item.kind === "pending_relay").map(item => item.name), ["improver"]);
  assert.deepEqual(status.attention.filter(item => item.kind === "job").map(item => item.jobId), ["question-job", "failed-job", "blocked-job"]);
  assert.deepEqual(status.attention.filter(item => item.kind === "unreviewed_candidate").map(item => item.resource), [`candidate/${candidate.seq}`]);
  assert.deepEqual(status.attention.filter(item => item.kind === "missing_workspace").map(item => item.name), ["critic"]);
  assert.ok(status.attention.every(item => item.resource));
  assert.match(renderRoundtableStatus(status), /^Needs the chair \(8\):/);
  const bareText = f.call(["roundtable", "status"]).stdout;
  assert.match(bareText, /^Needs the chair \(8\):/);
  assert.ok(bareText.indexOf(`candidate/${candidate.seq}`) < bareText.indexOf("Roundtable mode:"));
  assert.deepEqual(f.state().members.map(({ indexCursor, expanded, notifiedSeq, firstPendingAt }) => ({ indexCursor, expanded, notifiedSeq, firstPendingAt })), before);
  ack(id, "improver", wake.seq, f.env);
  assert.equal(roundtableStatus({ roomId: id, sessionId: f.room.sessionId }, f.env).attention.some(item => item.kind === "pending_relay"), false);
  postEvent(id, { kind: "chair", name: "chair", sessionId: f.room.sessionId }, { kind: "request", body: "Check this now", mentions: ["improver"] }, f.env);
  assert.deepEqual(roundtableStatus({ roomId: id, sessionId: f.room.sessionId }, f.env).attention.filter(item => item.kind === "pending_relay").map(item => item.name), ["improver"]);
});

test("object resources summarize members and bound candidate diffs without bypassing sealing or changing read cursors", async t => {
  const f = fixture({ git: true }), id = f.room.roomId, author = f.room.members.find(member => member.name === "critic");
  const git = args => { const result = run("git", args, { cwd: author.workspace.path }); assert.equal(result.status, 0, result.stderr); return result.stdout.trim(); };
  fs.writeFileSync(path.join(author.workspace.path, "tracked.txt"), "Candidate evidence line\n".repeat(10000));
  git(["add", "tracked.txt"]); git(["commit", "-m", "Candidate"]);
  const head = git(["rev-parse", "HEAD"]);
  fs.writeFileSync(path.join(author.workspace.path, "local.txt"), "Uncommitted evidence");
  storeMemberJob(f, "critic", "resource-job", { report: { status: "completed", summary: "Evidence ".repeat(100) }, result: { rawOutput: "PRIVATE TRANSCRIPT" } });
  const candidate = f.post("critic", "candidate", "Full candidate post", { title: "Candidate summary", refs: [head] });
  const decision = f.post("chair", "decision", "Public constraint");
  const read = (reader, resource) => readResource(id, reader, resource, f.env);
  for (const resource of [`post/${candidate.seq}`, `candidate/${candidate.seq}`, `thread/${candidate.seq}`, "member/critic"]) {
    const sealed = read("improver", resource);
    assert.equal(sealed.sealed, true); assert.deepEqual(sealed.events, []);
    assert.equal(sealed.member, undefined); assert.equal(sealed.diff, undefined);
    assert.doesNotMatch(renderForum(sealed), /Full candidate|Candidate summary|resource-job|PRIVATE TRANSCRIPT/);
  }
  assert.equal(read("improver", `post/${decision.seq}`).events[0].body, "Public constraint");
  f.post("improver", "intent");
  f.read("improver");
  const before = f.state();
  const member = read("improver", "member/critic").member;
  assert.equal(member.persona, "critic"); assert.equal(member.status, "active");
  assert.equal(member.jobs[0].status, "completed"); assert.equal(member.jobs[0].summary.length, 600);
  assert.equal(member.workspace.path, author.workspace.path); assert.equal(member.workspace.base, author.workspace.base);
  assert.equal(member.workspace.head, head); assert.deepEqual(member.workspace.commits, [head]); assert.equal(member.workspace.dirtyFiles, 1);
  assert.doesNotMatch(JSON.stringify(member), /PRIVATE TRANSCRIPT/);
  assert.equal(read("improver", `post/${candidate.seq}`).events[0].body, "Full candidate post");
  const view = read("improver", `candidate/${candidate.seq}`);
  assert.match(view.diff.stat, /tracked.txt/); assert.equal(view.diff.truncated, true); assert.equal(view.diff.patch.length, 8000);
  assert.match(view.diff.patch, /\[Patch truncated at 8000 characters\]$/);
  assert.equal(view.diff.command, `git --no-pager -C '${author.workspace.path}' diff --no-ext-diff --no-textconv --no-color ${author.workspace.base}..HEAD --`);
  assert.equal(view.events[0].body, "Full candidate post");
  const renderedCandidate = renderForum(view);
  assert.ok(renderedCandidate.indexOf("Candidate summary") < renderedCandidate.indexOf("diff --git"));
  assert.match(renderedCandidate, /Read full patch: git --no-pager/);
  assert.deepEqual(f.state(), before);
  assert.deepEqual(read("chair", `thread/${candidate.seq}`).events, f.thread("chair", candidate.seq).events);
  assert.equal(git(["rev-parse", "HEAD"]), head); assert.equal(git(["status", "--porcelain"]), "?? local.txt");

  storeMemberJob(f, "critic", "resource-job", { status: "running", request: { roundtable: { roomId: id, persona: "critic" } } });
  const bridge = spawn(process.execPath, [fileURLToPath(new URL("../plugins/codex/scripts/parent-bridge-mcp.mjs", import.meta.url))], {
    cwd: f.dir, env: { ...f.env, CODEX_COMPANION_BRIDGE_CWD: f.dir, CODEX_COMPANION_BRIDGE_JOB: "resource-job" }, stdio: ["pipe", "pipe", "pipe"] });
  const closed = new Promise(resolve => bridge.once("close", resolve));
  let stderr = "";
  bridge.stderr.setEncoding("utf8");
  bridge.stderr.on("data", chunk => { stderr += chunk; });
  const stopped = new Promise(resolve => {
    bridge.once("exit", (code, signal) => resolve(new Error(`Forum bridge exited (${signal ?? code})${stderr ? `: ${stderr.trim()}` : ""}`)));
    bridge.once("error", resolve);
    bridge.stdin.on("error", resolve);
  });
  const withinDeadline = (promise, label, timeoutMs = 15_000) => {
    let timer;
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), timeoutMs);
    });
    return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
  };
  const reader = createInterface({ input: bridge.stdout }), replies = reader[Symbol.asyncIterator]();
  let closingBridge = null;
  const closeBridge = () => {
    if (closingBridge) return closingBridge;
    closingBridge = (async () => {
      reader.close();
      try { bridge.stdin.end(); } catch {}
      if (bridge.exitCode === null && bridge.signalCode === null) {
        try { bridge.kill("SIGKILL"); } catch {}
      }
      await withinDeadline(closed, "forum bridge close");
    })();
    return closingBridge;
  };
  t.after(async () => { await closeBridge(); });
  const request = async (seq, method, params) => {
    bridge.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: seq, method, params })}\n`);
    const next = await withinDeadline(Promise.race([replies.next(), stopped.then(error => { throw error; })]), method);
    assert.equal(next.done, false, `Forum bridge closed stdout before responding to ${method}`);
    const response = JSON.parse(next.value); assert.equal(response.id, seq); return response.result;
  };
  try {
    const listing = await request(1, "tools/list");
    assert.deepEqual(listing.tools.find(tool => tool.name === "forum_read").inputSchema.properties.resource, { type: "string" });
    const expanded = await request(2, "tools/call", { name: "forum_read", arguments: { resource: `candidate/${candidate.seq}` } });
    assert.equal(expanded.isError, false); assert.match(expanded.content[0].text, /Patch truncated at 8000 characters/);
    const page = await request(3, "tools/call", { name: "forum_read", arguments: { resource: "member/critic", after: 0, limit: 1 } });
    assert.equal(page.isError, false);
    const invalid = await request(4, "tools/call", { name: "forum_read", arguments: { resource: "member/critic", thread: candidate.seq } });
    assert.equal(invalid.isError, true); assert.match(invalid.content[0].text, /Read a resource or a thread/);
    assert.deepEqual(f.state(), before);
  } finally {
    await closeBridge();
  }
});

test("candidate selection requires a later non-author finding or records the chair's explicit override", () => {
  const f = fixture(), id = f.room.roomId;
  const candidate = f.post("critic", "candidate");
  const select = extra => f.post("chair", "decision", "Accept candidate", { selects: candidate.seq, ...extra });
  assert.throws(() => select(), /non-author member finding/);
  assert.equal(f.call(["forum", "post", id, "--kind", "decision", "--selects", String(candidate.seq)], "Accept").status, 1);
  f.post("critic", "finding", "Author check", { replyTo: candidate.seq });
  f.post("chair", "finding", "Chair check", { replyTo: candidate.seq });
  f.post("improver", "finding", "Other thread");
  f.post("improver", "idea", "Not a finding", { replyTo: candidate.seq });
  assert.throws(() => select(), /non-author member finding/);
  const review = f.post("improver", "finding", "Reproduced candidate", { replyTo: candidate.seq });
  const accepted = json(f.call(["forum", "post", id, "--kind", "decision", "--selects", String(candidate.seq), "--json"], "Accept reviewed result"));
  assert.equal(accepted.selects, candidate.seq); assert.equal(accepted.unreviewed, undefined);
  assert.equal(roundtableStatus({ roomId: id, sessionId: f.room.sessionId }, f.env).selectedCandidate.reviewed, true);
  assert.throws(() => f.post("chair", "decision", "Not candidate", { selects: review.seq, unreviewed: "Urgent" }), /existing candidate/);
  const unreviewed = f.post("conjecturer", "candidate", "Alternative");
  assert.throws(() => f.post("chair", "decision", "Empty override", { selects: unreviewed.seq, unreviewed: " " }), /non-empty text/);
  assert.throws(() => f.post("critic", "idea", "Cannot select", { selects: unreviewed.seq }), /Only a chair decision/);
  const override = json(f.call(["forum", "post", id, "--kind", "decision", "--selects", String(unreviewed.seq), "--unreviewed", "Review unavailable; documented acceptance evidence", "--json"], "Accept with reason"));
  assert.equal(override.selects, unreviewed.seq); assert.equal(override.unreviewed, "Review unavailable; documented acceptance evidence");
  assert.deepEqual(readResource(id, "chair", `post/${override.seq}`, f.env).events[0], override);
  const closed = json(f.call(["roundtable", "close", id, "--json"]));
  assert.deepEqual(closed.selectedCandidate, { seq: unreviewed.seq, resource: `candidate/${unreviewed.seq}`, decision: override.seq, reviewed: false, unreviewed: override.unreviewed });
  assert.match(f.call(["roundtable", "close", id]).stdout, new RegExp(`^Selected candidate: #${unreviewed.seq} \\(unreviewed; override:`));
});

test("sealed initial records reveal peers only after posting, with independent index and expansion cursors", () => {
  const f = fixture();
  const peer = f.post("critic", "idea", "Peer-only body", { title: "Peer idea" });
  const decision = f.post("chair", "decision", "Shared constraint");
  const sealed = f.read("improver");
  assert.equal(sealed.sealed, true);
  assert.deepEqual(sealed.events.map(event => event.seq), [decision.seq]);
  assert.deepEqual(sealed.room.members.map(member => member.persona), ["conjecturer", "critic", "improver"]);
  assert.deepEqual(f.thread("improver", peer.seq).events, []);
  assert.equal(f.state().members.find(member => member.name === "improver").expanded[peer.seq], undefined);
  const initial = f.post("improver", "intent");
  assert.equal(initial.initial, true);
  assert.equal(f.state().members.find(member => member.name === "improver").initialSeq, initial.seq);
  assert.equal(f.post("improver", "finding").initial, false);
  const index = f.read("improver", { limit: 1 });
  assert.equal(index.sealed, false); assert.equal(index.events[0].seq, peer.seq);
  assert.equal(index.events[0].delta, "Peer idea"); assert.equal(index.events[0].body, undefined);
  assert.equal(f.thread("improver", peer.seq).events[0].body, "Peer-only body");
  const member = f.state().members.find(member => member.name === "improver");
  assert.equal(member.indexCursor, peer.seq); assert.equal(member.expanded[peer.seq], peer.seq);
  assert.equal(f.read("improver").events[0].seq, decision.seq);
  assert.equal(f.read("chair").events.length, 4);
});

test("open requests close only on a direct addressed reply, a non-author for an unaddressed item, or a chair decision", () => {
  const f = fixture(), addressed = f.post("critic", "request", "Reproduce", { mentions: ["improver"] });
  f.post("conjecturer", "finding", "Unaddressed member replies", { replyTo: addressed.seq });
  f.post("improver", "intent", "Joined thread without answering", { thread: addressed.seq });
  assert.deepEqual(openItems(f.room.roomId, f.env).map(event => event.addressees), [["improver"]]);
  assert.deepEqual(f.read("improver").openForYou, [addressed.seq]);
  const reply = f.post("improver", "finding", "Reproduced", { replyTo: addressed.seq });
  assert.equal(reply.thread, addressed.seq);
  assert.equal(openItems(f.room.roomId, f.env).length, 0);
  const free = f.post("critic", "question", "Any evidence?");
  f.post("critic", "idea", "Own followup", { replyTo: free.seq });
  assert.equal(openItems(f.room.roomId, f.env).length, 1);
  f.post("conjecturer", "finding", "Answer", { replyTo: free.seq });
  const chair = f.post("critic", "request", "Need decision", { mentions: ["chair"] });
  f.post("chair", "decision", "Resolved", { replyTo: chair.seq });
  assert.equal(openItems(f.room.roomId, f.env).length, 0);
  assert.throws(() => f.post("critic", "idea", "Bad target", { replyTo: 999 }), /existing event/);
  assert.throws(() => f.post("critic", "idea", "Wrong thread", { replyTo: reply.seq, thread: free.seq }), /does not match/);
});

test("notifications route mentions and participant replies, coalesce for 30 seconds, and let decisions bypass the window", () => {
  const f = fixture();
  f.post("improver", "intent"); f.post("critic", "idea"); f.post("conjecturer", "idea");
  const request = f.post("critic", "request", "PRIVATE BODY MUST NOT BE NOTIFIED", { mentions: ["improver"], title: "Check ordering" });
  const at = Date.parse(request.at);
  assert.deepEqual(pending(f.room.roomId, { now: at + 29999 }, f.env), []);
  const notices = pending(f.room.roomId, { now: at + 30000 }, f.env);
  assert.equal(notices.length, 1); assert.equal(notices[0].name, "improver"); assert.equal(notices[0].wake, true);
  assert.doesNotMatch(JSON.stringify(notices), /PRIVATE BODY/);
  assert.equal(f.state().members.find(member => member.name === "improver").firstPendingAt, request.at);
  ack(f.room.roomId, "improver", request.seq, f.env);
  assert.equal(f.state().members.find(member => member.name === "improver").firstPendingAt, null);
  assert.deepEqual(pending(f.room.roomId, { now: at + 60000 }, f.env), []);
  const reply = f.post("improver", "finding", "Answer", { replyTo: request.seq });
  const notify = pending(f.room.roomId, { now: Date.parse(reply.at) + 30000 }, f.env);
  assert.equal(notify.length, 1); assert.equal(notify[0].name, "critic"); assert.equal(notify[0].wake, false);
  const decision = f.post("chair", "decision", "CONTROL BODY");
  const immediate = pending(f.room.roomId, { now: Date.parse(decision.at) }, f.env);
  assert.equal(immediate.length, 3); assert.ok(immediate.every(notice => notice.wake));
  assert.doesNotMatch(JSON.stringify(immediate), /CONTROL BODY/);
  assert.throws(() => ack(f.room.roomId, "critic", decision.seq + 1, f.env), /uptoSeq/);
  ack(f.room.roomId, "critic", decision.seq, f.env); ack(f.room.roomId, "critic", 0, f.env);
  assert.equal(f.state().members.find(member => member.name === "critic").notifiedSeq, decision.seq);
});

test("paused and closed rooms and stopped members suppress notifications without cancelling jobs, and reads remain available", () => {
  const f = fixture();
  updateMember(f.room.roomId, "critic", { status: "active", jobIds: ["job-a"], threadId: "thread-a" }, f.env);
  updateMember(f.room.roomId, "critic", { jobIds: ["job-a", "job-b"] }, f.env);
  updateMember(f.room.roomId, "critic", { status: "stopped" }, f.env);
  f.post("chair", "decision", "Next milestone");
  assert.deepEqual(pending(f.room.roomId, {}, f.env).map(member => member.name), ["conjecturer", "improver"]);
  assert.throws(() => f.post("critic", "idea"), /stopped/);
  assert.throws(() => updateMember(f.room.roomId, "critic", { status: "active" }, f.env), /stopped/);
  setStatus(f.room.roomId, "paused", f.env); assert.deepEqual(pending(f.room.roomId, {}, f.env), []);
  setStatus(f.room.roomId, "open", f.env); assert.equal(pending(f.room.roomId, {}, f.env).length, 2);
  setStatus(f.room.roomId, "closed", f.env);
  assert.deepEqual(pending(f.room.roomId, {}, f.env), []);
  assert.throws(() => f.post("improver", "idea"), /closed/);
  assert.equal(f.read("critic").events.length, 1);
  assert.deepEqual(f.state().members.find(member => member.name === "critic").jobIds, ["job-a", "job-b"]);
  assert.ok(f.state().closedAt);
  assert.throws(() => setStatus(f.room.roomId, "open", f.env), /cannot be reopened/);
});

test("only the owning session is the chair and only the chair may issue decisions", () => {
  const f = fixture(), foreign = { ...f.env, CODEX_COMPANION_SESSION_ID: "another-session" };
  assert.throws(() => f.post("critic", "decision"), /Only.*chair/);
  assert.throws(() => postEvent(f.room.roomId, "chair", { kind: "decision", body: "Spoofed" }, foreign), /owning Claude session/);
  assert.throws(() => readIndex(f.room.roomId, "chair", {}, foreign), /owning Claude session/);
  assert.throws(() => setStatus(f.room.roomId, "closed", foreign), /owning Claude session/);
  assert.throws(() => postEvent(f.room.roomId, { kind: "member", name: "critic", persona: "improver" }, { kind: "idea", body: "Spoofed" }, f.env), /persona/);
  assert.equal(f.post("chair", "decision").author.name, "chair");
});

test("the store enforces post limits and private regular files and serializes concurrent posts with crash-tail recovery", async () => {
  const f = fixture(), location = path.join(f.env.CODEX_COMPANION_HOME, "duet", "roundtables", f.room.roomId);
  assert.equal(fs.statSync(location).mode & 0o777, 0o700);
  for (const name of ["room.json", "events.jsonl"]) assert.equal(fs.statSync(path.join(location, name)).mode & 0o777, 0o600);
  for (const extra of [{ body: "x".repeat(4001) }, { title: "x".repeat(161) }, { refs: Array(17).fill("r") }, { refs: ["x".repeat(513)] }, { mentions: Array(9).fill("critic") }, { mentions: ["outsider"] }, { label: "certain" }]) {
    assert.throws(() => postEvent(f.room.roomId, "critic", { kind: "idea", body: "Valid", ...extra }, f.env));
  }
  const module = new URL("../plugins/codex/scripts/lib/forum.mjs", import.meta.url).href;
  const children = Array.from({ length: 3 }, () => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", `import { postEvent } from ${JSON.stringify(module)}; for (let i = 0; i < 8; i++) postEvent(${JSON.stringify(f.room.roomId)}, "critic", { kind: "finding", body: "Concurrent evidence" });`], { env: f.env, timeout: 30_000, killSignal: "SIGKILL" });
    let stderr = ""; child.stderr.on("data", chunk => { stderr += chunk; }); child.on("error", reject);
    child.on("close", (code, signal) => code === 0 ? resolve() : reject(new Error(`Forum writer exited (${signal ?? code}): ${stderr}`)));
  }));
  await Promise.all(children);
  assert.deepEqual(f.read("chair").events.map(event => event.seq), Array.from({ length: 24 }, (_, i) => i + 1));
  fs.appendFileSync(path.join(location, "events.jsonl"), '{"seq":25');
  const stale = JSON.parse(fs.readFileSync(path.join(location, "room.json"))); stale.nextSeq = 1; stale.members.find(member => member.name === "critic").initialSeq = null;
  fs.writeFileSync(path.join(location, "room.json"), JSON.stringify(stale));
  assert.equal(f.post("critic", "finding").seq, 25); assert.equal(f.state().members.find(member => member.name === "critic").initialSeq, 1);
  const intact = fs.readFileSync(path.join(location, "room.json"), "utf8");
  const corrupt = JSON.parse(intact); delete corrupt.members[0].initialSeq;
  fs.writeFileSync(path.join(location, "room.json"), JSON.stringify(corrupt));
  assert.throws(() => f.read("conjecturer"), /Invalid roundtable room record/);
  fs.writeFileSync(path.join(location, "room.json"), intact);
  const events = f.thread("chair", 1).events, sample = events[0];
  fs.writeFileSync(path.join(location, "events.jsonl"), Array.from({ length: 5000 }, (_, i) => JSON.stringify({ ...sample, seq: i + 1, thread: i + 1, initial: i === 0 })).join("\n") + "\n");
  assert.throws(() => f.post("critic", "idea"), /5000-event limit/);
  fs.renameSync(path.join(location, "events.jsonl"), path.join(location, "saved.jsonl"));
  fs.symlinkSync(path.join(location, "saved.jsonl"), path.join(location, "events.jsonl"));
  assert.throws(() => f.read("chair"), /regular.*symlink/);
});

test("roundtable and forum CLI resolve the roster, print exact headers, scope the chair and expose status/pending/ack", () => {
  const f = fixture();
  fs.writeFileSync(path.join(f.env.CODEX_COMPANION_HOME, "duet", "config.toml"), '[roundtable.personas.improver]\nmodel = "gpt-6.1-terra"\neffort = "high"\n');
  const runInfo = json(f.call(["journal", "start", "--json"], JSON.stringify({ goal: "Accept the shared result", criteria: ["Evidence verified"] })));
  const started = json(f.call(["roundtable", "start", "--intensity", "light", "--persona-model", "critic=gpt-6-astra:max", "--json"], "A new shared goal"));
  assert.equal(started.runId, runInfo.runId); assert.equal(started.chairCard, CHAIR_CARD);
  assert.equal(started.members[0].model, "gpt-6.1-terra"); assert.equal(started.members[0].effort, "high");
  assert.deepEqual(started.members.map(member => member.persona), ["improver", "critic"]);
  for (const member of started.members) {
    assert.deepEqual(member.workspace, { path: fs.realpathSync(f.dir), base: null, shared: true });
    assert.equal(member.header, `DUET: --model ${member.model} --effort ${member.effort} --normal --roundtable ${started.roomId} --persona ${member.persona} --cwd ${JSON.stringify(member.workspace.path)}`);
  }
  assert.equal(started.members[1].effort, "max");
  assert.equal(roundtableStatus({ sessionId: f.env.CODEX_COMPANION_SESSION_ID }, f.env).roomId, started.roomId);
  const decision = json(f.call(["forum", "post", started.roomId, "--kind", "decision", "--title", "Check", "--json"], "A constraint"));
  assert.equal(decision.author.kind, "chair");
  assert.equal(json(f.call(["forum", "read", started.roomId, "--json"])).events.length, 1);
  const notices = json(f.call(["forum", "pending", "--json"]));
  assert.equal(notices.length, 2); assert.equal(notices[0].roomId, started.roomId);
  json(f.call(["forum", "ack", started.roomId, "--member", "critic", "--upto", String(decision.seq), "--json"]));
  assert.equal(json(f.call(["forum", "pending", "--json"])).length, 1);
  assert.deepEqual(json(f.call(["roundtable", "status", started.roomId, "--json"])).counts, { events: 1, threads: 1, openItems: 0 });
  assert.equal(f.call(["forum", "read", started.roomId, "--json"], undefined, { CODEX_COMPANION_SESSION_ID: "foreign" }).status, 1);
  const badMember = f.call(["forum", "member", started.roomId, "--member", "critic", "--status", "active"]);
  assert.equal(badMember.status, 1);
  assert.match(badMember.stderr, /forum member requires --member and --status stopped\./);
  assert.equal(json(f.call(["forum", "member", started.roomId, "--member", "critic", "--status", "stopped", "--json"])).status, "stopped");
  assert.equal(readRoom(started.roomId, f.env).members.find(member => member.name === "critic").status, "stopped");
  assert.equal(json(f.call(["roundtable", "close", started.roomId, "--json"])).status, "closed");
  const badEffort = f.call(["roundtable", "start", "--persona-model", "critic=gpt-6-astra:bogus", "--json"], "Goal");
  assert.equal(badEffort.status, 1);
  assert.match(badEffort.stderr, /Invalid persona effort\./);
});

test("resolveRoster and clampGeminiEffort enforce Codex/Gemini model precedence, intensity, highStakes, and effort rules", () => {
  const roleModels = { investigate: "investigation", verify: "verification", implement: "implementation", architect: "architecture", judge: "judgment" };
  const roles = ["conjecturer", "critic", "steward", "improver", "integrator", "calibrator"];
  const seats = options => resolveRoster({ roles, roleModels, ...options }).map(({ model, effort }) => [model, effort]);
  assert.deepEqual(seats({}), [
    ["investigation", "medium"], ["verification", "high"], ["investigation", "xhigh"],
    ["implementation", "high"], ["architecture", "high"], ["judgment", "medium"]
  ]);
  const mapping = { critic: { model: "saved-critic", effort: "high" }, steward: { model: "saved-steward" } };
  const overrides = { critic: { model: "room-critic" }, integrator: { effort: "low" } };
  assert.deepEqual(seats({ intensity: "full", mapping, overrides }), [
    ["investigation", "high"], ["room-critic", "high"], ["saved-steward", "max"],
    ["implementation", "xhigh"], ["architecture", "low"], ["judgment", "high"]
  ]);
  assert.deepEqual(seats({ intensity: "full" }).map(([, effort]) => effort), ["high", "max", "max", "xhigh", "max", "high"]);
  const high = "gpt-6.2-astra";
  assert.deepEqual(seats({ intensity: "full", highStakes: true, mapping, overrides }), [
    [high, "high"], ["room-critic", "high"], [high, "max"], [high, "xhigh"], [high, "low"], [high, "high"]
  ]);
  const [lightCritic] = resolveRoster({ roles: ["critic"], intensity: "light", roleModels, mapping, overrides: { critic: { effort: "low" } } });
  assert.deepEqual(lightCritic, { persona: "critic", name: "critic", model: "saved-critic", effort: "low", backend: "codex" });
  assert.equal(resolveRoster({ intensity: "light" })[0].effort, "medium");

  const mixed = resolveRoster({
    intensity: "full", roles: ["critic", "improver", "conjecturer"],
    roleModels: { implement: "gemini-from-role", investigate: "codex-investigate" },
    mapping: { critic: { model: "gpt-6.2-astra", effort: "max" }, conjecturer: { model: "gemini-4-neon", effort: " High " } },
    overrides: { critic: { model: "gemini-4-neon" } }
  });
  assert.deepEqual(mixed, [
    { persona: "critic", name: "critic", model: "gemini-4-neon", effort: "xhigh", backend: "antigravity" },
    { persona: "improver", name: "improver", model: "gpt-6.2-sol", effort: "xhigh", backend: "codex" },
    { persona: "conjecturer", name: "conjecturer", model: "gemini-4-neon", effort: "high", backend: "antigravity" }
  ]);
  assert.deepEqual(resolveRoster({ roles: ["conjecturer"], mapping: { conjecturer: { model: "gemini-4-neon", effort: "low" } }, overrides: { conjecturer: { model: "gpt-6.2-sol" } } })[0],
    { persona: "conjecturer", name: "conjecturer", model: "gpt-6.2-sol", effort: "medium", backend: "codex" });
  assert.deepEqual(resolveRoster({ roles: ["conjecturer"], highStakes: true, mapping: { conjecturer: { model: "gemini-4-neon", effort: "low" } } })[0],
    { persona: "conjecturer", name: "conjecturer", model: "gpt-6.2-astra", effort: "medium", backend: "codex" });
  assert.deepEqual(["max", "ultra", "minimal", "none", " XHigh "].map(clampGeminiEffort), ["xhigh", "xhigh", "low", "low", "xhigh"]);
  assert.throws(() => resolveRoster({ roles: ["critic"], overrides: { critic: { model: "gemini-4-neon", effort: "max" } } }), /Gemini effort/);
  assert.throws(() => resolveRoster({ roles: ["critic"], overrides: { improver: { model: "gemini-4-neon", effort: "max" } } }), /Gemini effort/);
  assert.throws(() => resolveRoster({ roles: ["critic"], mapping: { critic: { model: "gemini-4-neon", effort: "max" } } }), /Gemini effort/);
  assert.throws(() => resolveRoster({ roles: ["critic"], overrides: { critic: { model: "gemini-4-neon" } }, geminiAvailable: false }), /critic/);
  assert.equal(resolveRoster({ roles: ["critic"], mapping: { calibrator: { model: "gemini-4-neon" } }, geminiAvailable: false })[0].backend, "codex");
});

test("room creation snapshots configured role models and Gemini roles' Codex fallbacks", () => {
  const f = fixture(), file = path.join(f.env.CODEX_COMPANION_HOME, "duet", "config.toml"), agy = path.join(f.dir, "fixture-agy.exe");
  fs.writeFileSync(agy, "", { mode: 0o755 });
  fs.writeFileSync(file, 'ultraRoutineModel = "legacy-routine"\n[roles.implement]\nmodel = "gemini-4-neon"\neffort = "max"\n[roles.verify]\nmodel = "configured-verifier"\neffort = "low"\n');
  const env = { ...f.env, FUGATO_ANTIGRAVITY_BIN: agy };
  const roleModels = () => Object.fromEntries(effectiveRoleTable({ env, cwd: f.dir }).roles.filter(row => row.backend !== "claude").map(row => [row.id, row.fallback?.model ?? row.model]));
  const members = resolveRoster({ mapping: readPersonaModels(env), roleModels: roleModels() });
  const room = createRoom({ sessionId: env.CODEX_COMPANION_SESSION_ID, workspaceRoot: f.dir, goal: "Review together", members }, env);
  const seats = list => list.map(({ persona, model, effort }) => [persona, model, effort]);
  assert.deepEqual(seats(room.members), [
    ["conjecturer", "legacy-routine", "medium"], ["critic", "configured-verifier", "high"], ["improver", "gpt-6.2-sol", "high"]
  ]);
  fs.writeFileSync(file, '[roundtable.personas.critic]\nmodel = "gemini-custom"\n');
  assert.deepEqual(seats(readRoom(room.roomId, env).members), seats(room.members));
  const savedGemini = resolveRoster({ mapping: readPersonaModels(env), overrides: { critic: { model: "codex-room-model" } } });
  assert.equal(savedGemini.find(m => m.persona === "critic").backend, "codex");
  fs.writeFileSync(file, "");
  const geminiMembers = resolveRoster({ mapping: readPersonaModels(env), overrides: { critic: { model: "gemini-room" } } });
  validateRoundtableSeats(geminiMembers, { cwd: f.dir, env });
  const formatted = formatRoundtableStartMembers("rt-gemini-room", geminiMembers.map(m => ({ ...m, workspace: { path: f.dir, base: null, shared: true } }))).find(m => m.persona === "critic");
  assert.deepEqual([formatted.model, formatted.backend, formatted.agentType], ["gemini-room", "antigravity", "fugato:gemini-native"]);

  // Seats whose backing role is configured for Claude keep the built-in Codex model rather than inherit.
  roleModelsSetup({ env, cwd: f.dir, models: ["verify=claude"] });
  const claudeRoleMembers = resolveRoster({ roles: ["critic"], mapping: readPersonaModels(env), roleModels: roleModels() });
  const claudeSeat = formatRoundtableStartMembers("rt-claude-role", claudeRoleMembers.map(m => ({ ...m, workspace: { path: f.dir, base: null, shared: true } }))).find(m => m.persona === "critic");
  assert.deepEqual([claudeSeat.backend, claudeSeat.model], ["codex", "gpt-6.2-astra"]);
  assert.doesNotMatch(claudeSeat.header, /inherit/);
});

test("selected persona inline tables and duplicate keys retain their TOML diagnostics", () => {
  const f = fixture(), file = path.join(f.env.CODEX_COMPANION_HOME, "duet", "config.toml");
  for (const [config, diagnostic] of [
    ['[roundtable.personas]\ncritic = { model = "gemini-4-neon", effort = "low" }\n', /convert it to ordinary TOML tables first/],
    ['[roundtable.personas]\ncritic = { model = "gpt-6.2-sol" }\n', /convert it to ordinary TOML tables first/],
    ['[roundtable.personas.critic]\neffort = "low"\neffort = "high"\n', /Duplicate selected TOML setting/]
  ]) {
    fs.writeFileSync(file, config);
    assert.throws(() => readPersonaModels(f.env), diagnostic);
    assert.throws(() => personaModelsSetup({ env: f.env }), diagnostic);
  }
  fs.writeFileSync(file, '[roundtable.personas]\ncalibrator = { model = "gemini-4-neon" }\n[roundtable.personas.critic]\nmodel = "saved-critic"\n[roles.review]\nmodel = "one"\nmodel = "two"\n');
  const mapping = readPersonaModels(f.env, { ids: ["critic"] });
  assert.deepEqual(resolveRoster({ roles: ["critic"], mapping }).map(({ model }) => model), ["saved-critic"]);
});

test("malformed unrelated configuration permits advisory reads and blocks writes", () => {
  const f = fixture(), file = path.join(f.env.CODEX_COMPANION_HOME, "duet", "config.toml");
  const malformed = '[roles.review]\nmodel = "unterminated';
  fs.writeFileSync(file, malformed);
  assert.deepEqual(readPersonaModels(f.env), {});
  const setup = personaModelsSetup({ env: f.env });
  assert.deepEqual(setup.personaModels.critic, {
    model: { value: "gpt-6.2-astra", source: "built-in" }, effort: { value: "high", source: "built-in" }
  });
  assert.equal(setup.warnings.length, 1);
  assert.match(setup.warnings[0], /warning/i);
  assert.ok(setup.warnings[0].includes(JSON.stringify(file)));
  assert.equal(effectiveRoleTable({ env: f.env }).roles.find(row => row.id === "review").source, "built-in");
  assert.throws(() => personaModelsSetup({ env: f.env, models: ["critic=changed"] }), /Unterminated/);
  assert.equal(fs.readFileSync(file, "utf8"), malformed);
});

test("the Bash hook auto-approves only roundtable/forum read forms and the paired task binding", () => {
  const f = fixture(), launcher = fileURLToPath(new URL("../plugins/codex/bin/duet", import.meta.url));
  const env = { ...f.env, PATH: path.dirname(launcher) };
  const approved = command => approveDuet({ hook_event_name: "PreToolUse", tool_name: "Bash", permission_mode: "default", session_id: "chair-session", tool_use_id: "tool-a", cwd: f.dir, tool_input: { command } }, env).hookSpecificOutput?.permissionDecision === "allow";
  assert.equal(approved(`fugato roundtable status ${f.room.roomId} --json`), true);
  assert.equal(approved(`fugato forum read ${f.room.roomId} --after 0 --limit 2 --json`), true);
  assert.equal(approved(`fugato forum read ${f.room.roomId} --resource candidate/1 --json`), true);
  assert.equal(approved("fugato forum pending --json"), true);
  assert.equal(approved(`fugato task --roundtable ${f.room.roomId} --persona critic`), true);
  for (const command of [`fugato task --roundtable ${f.room.roomId}`, `fugato task --persona critic`, "fugato roundtable start", `fugato roundtable close ${f.room.roomId}`, `fugato forum post ${f.room.roomId} --kind decision --selects 1 --unreviewed 'Recorded reason'`, `fugato forum ack ${f.room.roomId} --member critic --upto 1`, `fugato forum read ${f.room.roomId} --kind decision`, "fugato forum pending --session foreign"]) assert.equal(approved(command), false);
});

test("a roundtable task's fake Codex calls forum_post as its bound member and same-thread followups retain the frozen persona", async () => {
  const { fixture: runtimeFixture, job } = await lifecycleHarness();
  const f = runtimeFixture("roundtable-forum");
  assert.equal(run("git", ["commit", "--allow-empty", "-m", "Initial workspace"], { cwd: f.repo }).status, 0);
  const room = createRoom({ sessionId: f.env.CODEX_COMPANION_SESSION_ID, workspaceRoot: f.repo, goal: "Shared fixture goal", members: resolveRoster({ intensity: "light" }), intensity: "light" }, f.env);
  const invoke = args => f.call("task", "--follow", "--report", "--json", ...args, "Post your independent evidence.");
  const workspace = room.members.find(member => member.persona === "critic").workspace.path;
  const first = json(invoke(["--roundtable", room.roomId, "--persona", "critic", "--cwd", workspace])), saved = job(f, first.jobId);
  assert.deepEqual(saved.request.roundtable, { roomId: room.roomId, persona: "critic" });
  const member = readRoom(room.roomId, f.env).members.find(member => member.name === "critic");
  assert.deepEqual(member.jobIds, [first.jobId]); assert.equal(member.status, "active"); assert.equal(member.threadId, saved.threadId);
  assert.equal(f.state().lastTurnStart.model, member.model); assert.equal(f.state().lastTurnStart.effort, member.effort);
  assert.ok(saved.request.developerInstructions.includes(personaInstructions("critic", { roomId: room.roomId, goal: room.goal })));
  const bridge = f.state().lastThreadStart.config.mcp_servers.duet_parent;
  assert.deepEqual(bridge.enabled_tools, ["ask_parent", "forum_read", "forum_post"]);
  assert.equal(bridge.tools.forum_post.approval_mode, "approve");
  const calls = f.state().forumCalls[0];
  assert.deepEqual(calls.listing.result.tools.map(tool => tool.name), bridge.enabled_tools);
  assert.equal(calls.listing.result.tools[2].annotations.readOnlyHint, false);
  assert.equal(calls.listing.result.tools[1].annotations.readOnlyHint, true);
  assert.equal(calls.forged.result.isError, true); assert.equal(calls.posted.result.isError, false);
  assert.match(calls.before.result.content[0].text, /Sealed first round/);
  assert.match(calls.posted.result.content[0].text, /as critic/);
  assert.doesNotMatch(calls.after.result.content[0].text, /"events":/);
  const events = readThread(room.roomId, "critic", 1, f.env).events;
  assert.deepEqual(events[0].author, { kind: "member", name: "critic", persona: "critic", jobId: first.jobId, threadId: saved.threadId });
  const second = json(invoke(["--thread", saved.threadId, "--model", "gpt-6.1-sol", "--effort", "high"]));
  assert.deepEqual(job(f, second.jobId).request.roundtable, saved.request.roundtable);
  assert.equal(f.state().lastThreadResume.developerInstructions, saved.request.developerInstructions);
  assert.equal(f.state().lastTurnStart.model, "gpt-6.1-sol"); assert.equal(f.state().lastTurnStart.effort, "high");
  assert.deepEqual(readRoom(room.roomId, f.env).members.find(member => member.name === "critic").jobIds, [first.jobId, second.jobId]);
  assert.equal(invoke(["--roundtable", room.roomId]).status, 1);
  assert.equal(invoke(["--roundtable", room.roomId, "--persona", "calibrator"]).status, 1);
  assert.equal(invoke(["--thread", saved.threadId, "--roundtable", room.roomId, "--persona", "improver"]).status, 1);
  updateMember(room.roomId, "critic", { status: "stopped" }, f.env);
  assert.equal(invoke(["--thread", saved.threadId]).status, 1);
  const ordinary = parentBridgeConfig({ cwd: f.repo, jobId: "ordinary" }).mcp_servers.duet_parent;
  assert.deepEqual(ordinary.enabled_tools, ["ask_parent"]); assert.deepEqual(ordinary.tools, { ask_parent: { approval_mode: "approve" } });
});

test("roundtable task requires the member workspace before dispatch and followups keep that cwd", async () => {
  const { fixture: runtimeFixture, job } = await lifecycleHarness();
  const f = runtimeFixture("review-ok");
  assert.equal(run("git", ["commit", "--allow-empty", "-m", "Initial workspace"], { cwd: f.repo }).status, 0);
  const room = createRoom({ sessionId: f.env.CODEX_COMPANION_SESSION_ID, workspaceRoot: f.repo, goal: "Keep member cwd", members: resolveRoster({ intensity: "light" }) }, f.env);
  const workspace = room.members.find(member => member.persona === "critic").workspace.path;
  const invoke = args => f.call("task", "--follow", "--report", "--json", ...args, "Inspect the workspace.");
  const wrong = invoke(["--roundtable", room.roomId, "--persona", "critic"]);
  assert.equal(wrong.status, 1); assert.match(wrong.stderr, /must use its recorded workspace/);
  assert.equal(readRoom(room.roomId, f.env).members.find(member => member.persona === "critic").claimedAt, undefined);
  assert.equal(fs.existsSync(path.join(f.dir, "fake-codex-state.json")), false);
  const first = json(invoke(["--roundtable", room.roomId, "--persona", "critic", "--cwd", workspace]));
  const saved = job(f, first.jobId);
  assert.equal(saved.request.cwd, workspace);
  const next = json(invoke(["--to", first.jobId]));
  assert.equal(job(f, next.jobId).request.cwd, workspace);
  assert.equal(job(f, next.jobId).threadId, saved.threadId);
  const moved = invoke(["--thread", saved.threadId, "--cwd", f.repo]);
  assert.equal(moved.status, 1); assert.match(moved.stderr, /must use its recorded workspace/);
});

test("roundtable start owns detached member worktrees at HEAD, prints their cwd, and rolls back a failed room", t => {
  const f = fixture();
  initGitRepo(f.dir);
  assert.equal(run("git", ["commit", "--allow-empty", "-m", "Initial workspace"], { cwd: f.dir }).status, 0);
  const base = run("git", ["rev-parse", "HEAD"], { cwd: f.dir }).stdout.trim();
  const env = { ...f.env, CODEX_COMPANION_HOME: path.join(f.dir, "owned workspaces") };
  const started = json(f.call(["roundtable", "start", "--intensity", "light", "--json"], "Persistent seats", env));
  const stored = readRoom(started.roomId, env);
  for (const member of started.members) {
    const target = path.join(env.CODEX_COMPANION_HOME, "duet", "roundtables", started.roomId, "worktrees", member.persona);
    assert.deepEqual(member.workspace, { path: target, base, shared: false });
    assert.deepEqual(stored.members.find(value => value.persona === member.persona).workspace, member.workspace);
    assert.equal(member.header, `DUET: --model ${member.model} --effort ${member.effort} --normal --roundtable ${started.roomId} --persona ${member.persona} --cwd ${JSON.stringify(target)}`);
    assert.equal(run("git", ["rev-parse", "HEAD"], { cwd: target }).stdout.trim(), base);
    assert.equal(run("git", ["symbolic-ref", "--quiet", "HEAD"], { cwd: target }).status, 1);
    assert.equal(fs.statSync(target).mode & 0o777, 0o700);
  }
  const root = path.join(env.CODEX_COMPANION_HOME, "duet", "roundtables");
  const rooms = fs.readdirSync(root), before = run("git", ["worktree", "list", "--porcelain"], { cwd: f.dir }).stdout;
  const mkdir = fs.mkdirSync;
  const failure = t.mock.method(fs, "mkdirSync", function (target, ...args) {
    if (String(target).endsWith(`${path.sep}worktrees${path.sep}critic`)) throw new Error("Injected second member creation failure");
    return mkdir.call(this, target, ...args);
  });
  assert.throws(() => createRoom({ sessionId: env.CODEX_COMPANION_SESSION_ID, workspaceRoot: f.dir, goal: "Atomic room", members: resolveRoster({ intensity: "light" }) }, env), /second member creation failure/);
  failure.mock.restore();
  assert.deepEqual(fs.readdirSync(root), rooms);
  assert.equal(run("git", ["worktree", "list", "--porcelain"], { cwd: f.dir }).stdout, before);
  const existing = makeTempDir("roundtable-target-"), occupied = path.join(existing, "worktrees");
  fs.mkdirSync(occupied);
  const room = { ...stored, members: resolveRoster({ intensity: "light" }) };
  assert.throws(() => createMemberWorkspaces(room, existing, env), /EEXIST/);
  fs.rmdirSync(occupied); fs.symlinkSync(path.dirname(existing), occupied);
  assert.throws(() => createMemberWorkspaces(room, existing, env), /EEXIST/);
  assert.ok(fs.lstatSync(occupied).isSymbolicLink());
});

test("roundtable close removes only clean base worktrees and reports preserved commits and dirty files", () => {
  const f = fixture();
  initGitRepo(f.dir);
  fs.writeFileSync(path.join(f.dir, "tracked.txt"), "Base\n");
  fs.writeFileSync(path.join(f.dir, ".gitignore"), "ignored.log\nisolated/\n");
  assert.equal(run("git", ["add", "tracked.txt", ".gitignore"], { cwd: f.dir }).status, 0);
  assert.equal(run("git", ["commit", "-m", "Initial workspace"], { cwd: f.dir }).status, 0);
  const started = json(f.call(["roundtable", "start", "--roles", "critic,improver,steward,conjecturer", "--json"], "Preserve candidates"));
  const [committed, dirty, clean, ignored] = started.members;
  assert.equal(run("git", ["commit", "--allow-empty", "-m", "Candidate with unchanged tree"], { cwd: committed.workspace.path }).status, 0);
  const head = run("git", ["rev-parse", "HEAD"], { cwd: committed.workspace.path }).stdout.trim();
  fs.writeFileSync(path.join(dirty.workspace.path, "tracked.txt"), "Candidate\n");
  fs.writeFileSync(path.join(dirty.workspace.path, "new.txt"), "Untracked evidence\n");
  fs.writeFileSync(path.join(ignored.workspace.path, "ignored.log"), "Keep ignored evidence\n");
  const status = json(f.call(["roundtable", "status", started.roomId, "--json"]));
  assert.deepEqual(status.members.map(member => member.workspace.hasChanges), [true, true, false, true]);
  assert.deepEqual(status.members.map(member => member.workspace.dirtyFiles), [0, 2, 0, 1]);
  assert.equal(status.members[0].workspace.head, head); assert.equal(status.members[0].workspace.branch, null);
  assert.deepEqual(status.members[0].workspace.commits, [head]);
  assert.ok(f.call(["roundtable", "status"]).stdout.includes(dirty.workspace.path));
  const closed = json(f.call(["roundtable", "close", started.roomId, "--json"]));
  assert.equal(closed.status, "closed");
  assert.deepEqual(closed.workspaceCleanup.removed.map(workspace => workspace.path), [clean.workspace.path]);
  assert.deepEqual(closed.workspaceCleanup.kept.map(workspace => workspace.path), [committed.workspace.path, dirty.workspace.path, ignored.workspace.path]);
  assert.equal(closed.workspaceCleanup.kept[0].head, head);
  assert.deepEqual(closed.workspaceCleanup.kept[0].commits, [head]);
  assert.equal(closed.workspaceCleanup.kept[0].dirtyFiles, 0);
  assert.equal(closed.workspaceCleanup.kept[1].dirtyFiles, 2);
  assert.equal(fs.existsSync(clean.workspace.path), false);
  assert.equal(fs.readFileSync(path.join(dirty.workspace.path, "tracked.txt"), "utf8"), "Candidate\n");
  assert.equal(fs.readFileSync(path.join(dirty.workspace.path, "new.txt"), "utf8"), "Untracked evidence\n");
  assert.equal(fs.readFileSync(path.join(ignored.workspace.path, "ignored.log"), "utf8"), "Keep ignored evidence\n");
  assert.equal(run("git", ["rev-parse", "HEAD"], { cwd: committed.workspace.path }).stdout.trim(), head);

  // Clean member worktrees are also removed on close after the chair checkout disappears.
  const chair = path.join(makeTempDir("forum-chair-"), "temporary-chair");
  assert.equal(run("git", ["worktree", "add", "--detach", chair, "HEAD"], { cwd: f.dir }).status, 0);
  const goneChair = createRoom({ sessionId: f.env.CODEX_COMPANION_SESSION_ID, workspaceRoot: chair, goal: "Gone chair", members: resolveRoster({ roles: ["critic", "improver"] }) }, f.env);
  assert.equal(run("git", ["worktree", "remove", chair], { cwd: f.dir }).status, 0);
  const closedGone = json(f.call(["roundtable", "close", goneChair.roomId, "--json"]));
  assert.equal(closedGone.workspaceCleanup.removed.length, 2);
  assert.equal(closedGone.workspaceCleanup.kept.length, 0);
});

test("a member is seated by one fresh dispatch, posts only from its bound thread, and journals to the room's run", () => {
  const f = fixture();
  updateMember(f.room.roomId, "critic", { claim: true }, f.env);
  assert.throws(() => updateMember(f.room.roomId, "critic", { claim: true }, f.env), /already dispatched/);
  updateMember(f.room.roomId, "critic", { status: "active", jobIds: ["job-a"], threadId: "thread-a" }, f.env);
  assert.throws(() => updateMember(f.room.roomId, "critic", { claim: true }, f.env), /already has a thread/);
  assert.throws(() => f.post({ kind: "member", name: "critic", jobId: "job-x", threadId: "thread-b" }, "idea"), /bound thread/);
  assert.equal(f.post({ kind: "member", name: "critic", jobId: "job-a", threadId: "thread-a" }, "idea").author.threadId, "thread-a");
  const other = JSON.parse(f.call(["journal", "start"], JSON.stringify({ goal: "Other work", criteria: ["Done"] })).stdout).runId;
  const conflict = f.call(["task", "--roundtable", f.room.roomId, "--persona", "improver", "--run", other, "--json"], "Work.");
  assert.notEqual(conflict.status, 0);
  assert.match(conflict.stderr, /records its activity in run none/);
});

test("closing with a decision records it and closes the room without waking members", () => {
  const f = fixture();
  storeMemberJob(f, "critic", "job-critic");
  assert.equal(f.call(["roundtable", "close", f.room.roomId, "--unreviewed", "No review"], "").status, 1);
  assert.equal(f.state().status, "open", "A refused closing decision leaves the room open");
  const closed = json(f.call(["roundtable", "close", f.room.roomId, "--title", "Close: done", "--json"], "Finished; no candidate."));
  assert.equal(closed.status, "closed"); assert.equal(closed.closingDecision.title, "Close: done");
  assert.equal(f.read("chair").events.at(-1).kind, "decision");
  assert.deepEqual(pending(f.room.roomId, {}, f.env), []);
  assert.deepEqual(roundtableStatus({ roomId: f.room.roomId, sessionId: f.room.sessionId }, f.env).attention, []);
});

test("room records derive and persist member backend, default older rooms to codex and surface backend/model in status and resources", () => {
  const f = fixture();
  const mixed = createRoom({
    sessionId: f.env.CODEX_COMPANION_SESSION_ID, workspaceRoot: f.dir, goal: "Mixed backend room",
    members: [{ persona: "critic", model: "gemini-4-neon", effort: "high" }, { persona: "improver", model: "gpt-6.2-sol", effort: "high" }]
  }, f.env);
  assert.deepEqual(mixed.members.map(({ persona, backend, model }) => [persona, backend, model]), [
    ["critic", "antigravity", "gemini-4-neon"], ["improver", "codex", "gpt-6.2-sol"]
  ]);
  const resource = readResource(mixed.roomId, "chair", "member/critic", f.env);
  assert.equal(resource.member.backend, "antigravity"); assert.equal(resource.member.model, "gemini-4-neon");
  assert.match(renderForum(resource), /antigravity gemini-4-neon/);
  const status = roundtableStatus({ roomId: mixed.roomId, sessionId: mixed.sessionId }, f.env);
  assert.equal(status.members[0].backend, "antigravity"); assert.equal(status.members[0].model, "gemini-4-neon");
  assert.match(renderRoundtableStatus(status), /critic: seated; antigravity gemini-4-neon;/);
  const file = path.join(f.env.CODEX_COMPANION_HOME, "duet", "roundtables", f.room.roomId, "room.json");
  const legacy = JSON.parse(fs.readFileSync(file, "utf8"));
  for (const member of legacy.members) delete member.backend;
  fs.writeFileSync(file, JSON.stringify(legacy));
  const loaded = readRoom(f.room.roomId, f.env);
  assert.ok(loaded.members.every(member => member.backend === "codex" && member.abandonedJobIds === undefined));
  legacy.members[0].abandonedJobIds = ["../bad"];
  fs.writeFileSync(file, JSON.stringify(legacy));
  assert.throws(() => readRoom(f.room.roomId, f.env), /Invalid roundtable room record/);
});

test("updateMember claim lazily re-claims only after terminal notStarted jobs and refuses submitted, running or posted seats", () => {
  const f = fixture(), dir = path.join(resolveStateDirForRoot(f.dir, f.env), "jobs");
  fs.mkdirSync(dir, { recursive: true });
  const writeJob = (id, patch) => fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({ id, sessionId: f.room.sessionId, workspaceRoot: f.dir, ...patch }));
  const first = updateMember(f.room.roomId, "critic", { claim: true }, f.env);
  assert.equal(typeof first.claimedAt, "string");
  writeJob("ns-1", { status: "failed", turnResolution: "notStarted" });
  updateMember(f.room.roomId, "critic", { status: "active", jobIds: ["ns-1"] }, f.env);
  const second = updateMember(f.room.roomId, "critic", { claim: true }, f.env);
  assert.equal(second.status, "seated"); assert.deepEqual(second.jobIds, []); assert.deepEqual(second.abandonedJobIds, ["ns-1"]);
  assert.notEqual(second.claimedAt, first.claimedAt);
  writeJob("ns-2", { status: "cancelled", result: { turnStatus: "notStarted" } });
  writeJob("ns-3", { status: "failed", recovery: { turnStatus: "notStarted" } });
  updateMember(f.room.roomId, "critic", { status: "active", jobIds: ["ns-2", "ns-3"] }, f.env);
  const third = updateMember(f.room.roomId, "critic", { claim: true }, f.env);
  assert.deepEqual(third.abandonedJobIds, ["ns-1", "ns-2", "ns-3"]); assert.deepEqual(third.jobIds, []);
  for (const [id, patch] of [
    ["running-job", { status: "running", result: { turnStatus: "notStarted" } }],
    ["submitted-job", { status: "completed", turnResolution: "completed" }],
    ["unknown-fail", { status: "failed", turnResolution: "unknown" }]
  ]) {
    const g = fixture(), gdir = path.join(resolveStateDirForRoot(g.dir, g.env), "jobs");
    fs.mkdirSync(gdir, { recursive: true });
    fs.writeFileSync(path.join(gdir, `${id}.json`), JSON.stringify({ id, sessionId: g.room.sessionId, workspaceRoot: g.dir, ...patch }));
    updateMember(g.room.roomId, "critic", { claim: true }, g.env);
    updateMember(g.room.roomId, "critic", { status: "active", jobIds: [id] }, g.env);
    assert.throws(() => updateMember(g.room.roomId, "critic", { claim: true }, g.env), /already dispatched/, id);
  }
  const posted = fixture(), pdir = path.join(resolveStateDirForRoot(posted.dir, posted.env), "jobs");
  fs.mkdirSync(pdir, { recursive: true });
  fs.writeFileSync(path.join(pdir, "ns-post.json"), JSON.stringify({ id: "ns-post", sessionId: posted.room.sessionId, workspaceRoot: posted.dir, status: "failed", turnResolution: "notStarted" }));
  updateMember(posted.room.roomId, "critic", { claim: true }, posted.env);
  updateMember(posted.room.roomId, "critic", { status: "active", jobIds: ["ns-post"] }, posted.env);
  posted.post("critic", "idea", "Already posted");
  assert.throws(() => updateMember(posted.room.roomId, "critic", { claim: true }, posted.env), /already dispatched/);
});

test("releaseMemberClaim clears claimedAt only when claimedAt matches, jobIds is empty and threadId is null", () => {
  const f = fixture(), id = f.room.roomId;
  assert.deepEqual(releaseMemberClaim(id, "critic", { claimedAt: undefined }, f.env), { released: false });
  const claimed = updateMember(id, "critic", { claim: true }, f.env);
  assert.deepEqual(releaseMemberClaim(id, "critic", { claimedAt: "2000-01-01T00:00:00.000Z" }, f.env), { released: false });
  assert.equal(f.state().members.find(member => member.name === "critic").claimedAt, claimed.claimedAt);
  assert.deepEqual(releaseMemberClaim(id, "critic", { claimedAt: claimed.claimedAt }, f.env), { released: true });
  assert.equal(f.state().members.find(member => member.name === "critic").claimedAt, undefined);
  assert.deepEqual(releaseMemberClaim(id, "critic", { claimedAt: claimed.claimedAt }, f.env), { released: false });
  const next = updateMember(id, "critic", { claim: true }, f.env);
  updateMember(id, "critic", { status: "active", jobIds: ["job-1"] }, f.env);
  assert.deepEqual(releaseMemberClaim(id, "critic", { claimedAt: next.claimedAt }, f.env), { released: false });
  const threaded = updateMember(id, "improver", { claim: true }, f.env);
  updateMember(id, "improver", { threadId: "thread-1" }, f.env);
  assert.deepEqual(releaseMemberClaim(id, "improver", { claimedAt: threaded.claimedAt }, f.env), { released: false });
});

{
  const g6Session = "g6-session";
  const forumModule = new URL("../plugins/codex/scripts/lib/forum.mjs", import.meta.url).href;
  const git = (cwd, ...args) => { const r = run("git", args, { cwd }); assert.equal(r.status, 0, r.stderr); return r.stdout; };
  function roomFixture({ repo = false, commit = false } = {}) {
    const root = makeTempDir("forum-g6-"), cwd = path.join(root, "workspace");
    fs.mkdirSync(cwd);
    if (repo || commit) initGitRepo(cwd);
    if (commit) git(cwd, "commit", "--allow-empty", "-m", "Base");
    const env = { ...process.env, CODEX_COMPANION_HOME: path.join(root, "isolated"), CODEX_COMPANION_SESSION_ID: g6Session };
    const input = { goal: "Verify the room", sessionId: g6Session, workspaceRoot: cwd, members: resolveRoster({ roles: ["critic", "improver"] }) };
    const create = (changes = {}) => createRoom({ ...input, ...changes }, env);
    const cli = (args, stdin = "") => run(process.execPath, [script, ...args], { cwd, env, input: stdin });
    const rooms = path.join(env.CODEX_COMPANION_HOME, "duet", "roundtables");
    const post = (roomId, who, kind, body, extra) => postEvent(roomId, who, { kind, body, ...extra }, env);
    return { root, cwd, env, input, create, cli, rooms, post };
  }

  test("discovery survives unpublished rooms and recovers a dead creator's Git registration", () => {
    const f = roomFixture({ commit: true }), healthy = f.create();
    const before = git(f.cwd, "worktree", "list", "--porcelain");
    const child = run(process.execPath, ["--input-type=module", "-e", `
      import fs from "node:fs"; import { createRoom } from ${JSON.stringify(forumModule)};
      const rename = fs.renameSync;
      fs.renameSync = (src, dst) => { if (dst.endsWith("/room.json")) process.exit(75); rename(src, dst); };
      createRoom(${JSON.stringify({ ...f.input, sessionId: "other-session" })});
    `], { env: f.env });
    assert.equal(child.status, 75, child.stderr);
    assert.notEqual(git(f.cwd, "worktree", "list", "--porcelain"), before);
    const legacy = path.join(f.rooms, "rt-unpublished-legacy"); fs.mkdirSync(legacy);
    assert.deepEqual(listRooms(g6Session, f.env).map(room => room.roomId), [healthy.roomId]);
    assert.equal(git(f.cwd, "worktree", "list", "--porcelain"), before);
    assert.deepEqual(fs.readdirSync(f.rooms).sort(), [healthy.roomId, path.basename(legacy)].sort());
  });

  test("adoption hides foreign job details and close cleans up using the selection in the log", () => {
    const f = roomFixture({ commit: true }), room = f.create(), [member] = room.members;
    const dir = path.join(resolveStateDirForRoot(member.workspace.path, f.env), "jobs");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "moved.json"), JSON.stringify({ id: "moved", sessionId: "other", status: "running", summary: "foreign summary" }));
    updateMember(room.roomId, member.name, { jobIds: ["moved"] }, f.env);
    const candidate = f.post(room.roomId, "critic", "candidate", "Changes");
    f.post(room.roomId, "chair", "decision", "Selected", { selects: candidate.seq, unreviewed: "Chair verified" });
    const status = json(f.cli(["roundtable", "status", room.roomId, "--json"]));
    assert.equal(status.members[0].jobs[0].status, "unavailable");
    assert.doesNotMatch(JSON.stringify(status), /foreign summary/);
    const closed = json(f.cli(["roundtable", "close", room.roomId, "--json"]));
    assert.equal(closed.selectedCandidate.seq, candidate.seq); assert.equal(closed.workspaceCleanup.removed.length, 2);
  });

  test("pending filters chair history before serialization and pages large recipient batches", () => {
    const f = roomFixture(), room = f.create(), id = room.roomId;
    const first = f.post(id, "critic", "finding", "Evidence", { mentions: ["chair"], title: "界".repeat(160) });
    const rows = Array.from({ length: 1200 }, (_, i) => ({ ...first, seq: i + 1, thread: i + 1, initial: !i }));
    fs.writeFileSync(path.join(f.rooms, id, "events.jsonl"), rows.map(row => JSON.stringify(row)).join("\n") + "\n");
    const page = (chairs, next) => {
      const result = f.cli(["forum", "pending", "--delivery", "--json"], JSON.stringify({ chairs, next }));
      const data = json(result);
      assert.ok(Buffer.byteLength(result.stdout) < 128 * 1024);
      return { entries: data, next: data.at(-1)?.nextPage };
    };
    assert.deepEqual(page({ [id]: 1199 }).entries[0].events.map(row => row.seq), [1200]);
    assert.equal(page({}).entries[0].events.length, 20);
    for (let i = 0; i < 4; i++) {
      const other = f.create().roomId;
      fs.copyFileSync(path.join(f.rooms, id, "events.jsonl"), path.join(f.rooms, other, "events.jsonl"));
    }
    const firstPage = page({}); assert.ok(firstPage.next);
    const secondPage = page({}, firstPage.next);
    assert.equal(new Set([...firstPage.entries, ...secondPage.entries].map(row => row.roomId)).size, 5);
  });

  test("sealed decision acknowledgement leaves the earlier peer request pending after unsealing", () => {
    const f = roomFixture(), id = f.create().roomId;
    f.post(id, "critic", "request", "Peer request", { mentions: ["improver"] });
    f.post(id, "chair", "decision", "Chair decision");
    const updates = () => pending(id, { windowMs: 0 }, f.env).find(row => row.name === "improver")?.events.map(e => e.seq) ?? [];
    assert.deepEqual(updates(), [2]); ack(id, "improver", 2, f.env);
    f.post(id, "improver", "finding", "Initial");
    assert.deepEqual(updates(), [1]);
    ack(id, "improver", 2, f.env, { sealed: true }); assert.deepEqual(updates(), [1]);
    ack(id, "improver", 1, f.env); assert.deepEqual(updates(), []);
  });

  test("a dead pre-binding launcher is reclaimable only without an unresolved reservation", () => {
    const f = roomFixture(), id = f.create().roomId;
    const claim = () => updateMember(id, "critic", { claim: true }, f.env);
    const child = run(process.execPath, ["--input-type=module", "-e", `
      import { updateMember } from ${JSON.stringify(forumModule)};
      updateMember(${JSON.stringify(id)}, "critic", { claim: true }); console.log(process.pid);
    `], { env: f.env });
    assert.equal(child.status, 0, child.stderr);
    const status = () => roundtableStatus({ sessionId: g6Session, roomId: id }, f.env);
    assert.match(status().attention[0].summary, /retry the fresh dispatch/);
    const stateDir = resolveStateDirForRoot(f.cwd, f.env); fs.mkdirSync(stateDir, { recursive: true });
    const index = path.join(stateDir, "state.json");
    fs.writeFileSync(index, JSON.stringify({ jobs: [{ launcherPid: Number(child.stdout), sessionId: g6Session, status: "queued" }] }));
    assert.throws(claim, /already dispatched/);
    fs.writeFileSync(index, JSON.stringify({ jobs: [] }));
    assert.equal(claim().claimPid, process.pid); assert.throws(claim, /already dispatched/);
  });

  test("committed posts and closing decisions survive metadata faults and retries", t => {
    const f = roomFixture(), id = f.create().roomId, rename = fs.renameSync;
    const failure = t.mock.method(fs, "renameSync", (src, dst) => {
      if (dst.endsWith("room.json")) throw Object.assign(new Error("Room write failed"), { code: "EIO" });
      return rename(src, dst);
    });
    const send = () => f.post(id, "critic", "finding", "One post", { operationId: "dispatch-1" });
    assert.equal(send().seq, 1); assert.equal(send().seq, 1);
    assert.throws(() => f.post(id, "critic", "finding", "Changed", { operationId: "dispatch-1" }), /different content/);
    const member = { kind: "member", name: "critic", jobId: "active-job" };
    assert.equal(f.post(id, member, "idea", "A native retry").seq, 2);
    assert.equal(f.post(id, member, "idea", "A native retry").seq, 2);
    const close = () => f.post(id, "chair", "decision", "Done", { closesRoom: true });
    assert.equal(close().seq, 3); assert.equal(readRoom(id, f.env).status, "closed");
    assert.equal(setStatus(id, "closed", f.env).status, "closed");
    failure.mock.restore();
    const retry = json(f.cli(["roundtable", "close", id, "--json"], "Done"));
    assert.equal(retry.closingDecision.seq, 3);
    assert.equal(readRoom(id, f.env).nextSeq, 4);
  });

  test("failure to read an existing HEAD commit aborts seat creation", () => {
    const f = roomFixture({ commit: true });
    const oid = git(f.cwd, "rev-parse", "HEAD").trim();
    fs.unlinkSync(path.join(f.cwd, ".git", "objects", oid.slice(0, 2), oid.slice(2)));
    assert.throws(() => f.create(), /starting commit|Git repository/);
    fs.writeFileSync(path.join(f.cwd, ".git", "refs", "heads", "main"), "broken ref\n");
    assert.throws(() => f.create(), /starting commit/);
    assert.deepEqual(fs.readdirSync(f.rooms), []);
  });

  test("future index offsets and legacy out-of-range cursors cannot hide unread posts", () => {
    const f = roomFixture(), id = f.create().roomId;
    f.post(id, "critic", "idea", "Start");
    const read = opts => readIndex(id, "critic", opts, f.env);
    assert.equal(read({ after: 5000 }).cursor, 1); f.post(id, "chair", "decision", "Next");
    assert.ok(unreadFooter(id, "critic", f.env)); assert.equal(read({}).events.at(-1).seq, 2);
    const file = path.join(f.rooms, id, "room.json"), room = JSON.parse(fs.readFileSync(file));
    room.members[0].indexCursor = 9000; fs.writeFileSync(file, JSON.stringify(room));
    assert.equal(read({}).events.at(-1).seq, 2);
  });

  test("committed candidate patches are independent of a failing dirty-file scan", t => {
    const f = roomFixture({ commit: true }), room = f.create(), [member] = room.members, cwd = member.workspace.path;
    fs.writeFileSync(path.join(cwd, "answer"), "candidate value\n"); git(cwd, "add", "answer"); git(cwd, "commit", "-m", "Candidate");
    const spawnSyncOrig = childProcess.spawnSync;
    const mock = t.mock.method(childProcess, "spawnSync", (command, args, options) => {
      if (command === "git" && args[0] === "status") return { error: Object.assign(new Error("Too much output"), { code: "ENOBUFS" }) };
      return spawnSyncOrig(command, args, options);
    });
    syncBuiltinESMExports(); t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
    assert.match(candidateWorkspaceDiff(room, member, f.env).patch, /\+candidate value/);
  });

  test("seat authorization, explicit budgets and speed including ultrafast survive the start CLI", () => {
    const f = roomFixture(), cli = flags => f.cli(["roundtable", "start", "--roles", "critic,improver", ...flags, "--json"], "Goal");
    const room = json(cli(["--seat", "critic:sandbox=read-only", "--seat", "critic:max-tokens=1200", "--seat", "critic:max-minutes=.25",
      "--seat", "improver:speed=fast"]));
    assert.match(room.members[0].header, /--sandbox read-only --max-tokens 1200 --max-minutes .25 /);
    assert.match(room.members[1].header, /--fast /); assert.doesNotMatch(room.members[1].header, /--normal/);
    const ufRoom = json(cli(["--seat", "improver:speed=ultrafast"]));
    assert.match(ufRoom.members[0].header, /--normal /);
    assert.match(ufRoom.members[1].header, /--ultrafast /); assert.doesNotMatch(ufRoom.members[1].header, /--normal/);
    const seat = { ...room.members[0], backend: "antigravity", model: "gemini-4-neon", dispatch: { sandbox: "danger-full-access", "max-minutes": "2" } };
    assert.match(formatRoundtableStartMembers(room.roomId, [seat])[0].header, /--sandbox danger-full-access --max-minutes 2/);
    for (const dispatch of [{ sandbox: "read-only" }, { speed: "fast" }, { "max-tokens": "1" }]) {
      assert.throws(() => formatRoundtableStartMembers(room.roomId, [{ ...seat, dispatch }]), /Invalid roundtable/);
    }
    assert.throws(
      () => formatRoundtableStartMembers(ufRoom.roomId, [{ ...seat, dispatch: { speed: "ultrafast" } }]),
      /Invalid roundtable antigravity seat setting: speed=ultrafast\./
    );
    assert.equal(cli(["--seat", "critic:max-tokens=-1"]).status, 1);
    assert.equal(cli(["--seat", "steward:sandbox=read-only"]).status, 1);
  });

  test("start and status identify shared seats in an unborn repository", () => {
    const f = roomFixture({ repo: true }), room = json(f.cli(["roundtable", "start", "--roles", "critic,improver", "--json"], "Goal"));
    assert.ok(room.members.every(member => member.workspace.shared && member.workspace.path === f.cwd));
    assert.match(room.workspaceNotice, /share.*coordinate writes/i);
    assert.match(f.cli(["roundtable", "status", room.roomId]).stdout, /shared; coordinate writes/);
  });

  test("control characters in a recorded directory are rejected before room publication", () => {
    const f = roomFixture();
    for (const control of ["\t", "\n"]) {
      const cwd = path.join(f.root, `a${control}b`); fs.mkdirSync(cwd);
      assert.throws(() => f.create({ workspaceRoot: cwd }), /control characters/);
    }
    assert.deepEqual(fs.readdirSync(f.rooms), []);
  });
}
