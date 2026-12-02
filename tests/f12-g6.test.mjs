import "./test-environment.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { fileURLToPath } from "node:url";
import { initGitRepo, makeTempDir, run } from "./helpers.mjs";
import * as forum from "../plugins/codex/scripts/lib/forum.mjs";
import { resolveRoster } from "../plugins/codex/scripts/lib/roundtable-personas.mjs";
import { candidateWorkspaceDiff } from "../plugins/codex/scripts/lib/roundtable-workspaces.mjs";
import { formatRoundtableStartMembers } from "../plugins/codex/scripts/codex-companion.mjs";
import { startRun, linkJournalJob, addEntry, renderRun, showRun } from "../plugins/codex/scripts/lib/run-journal.mjs";
import { setMode, readMode, clearMode, PROTOCOL_DIR, PROTOCOL_PARTS, reminderText } from "../plugins/codex/scripts/lib/ultra-codex-mode.mjs";
import { resolveStateDirForRoot } from "../plugins/codex/scripts/lib/state.mjs";
import { registerRoundtableNotifier, stopRoundtableMember } from "../plugins/codex/hooks/roundtable-notifier.mjs";

const session = "g6-session";
const script = fileURLToPath(new URL("../plugins/codex/scripts/codex-companion.mjs", import.meta.url));
const forumModule = new URL("../plugins/codex/scripts/lib/forum.mjs", import.meta.url).href;
const git = (cwd, ...args) => {
  const result = run("git", args, { cwd });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
};
const json = result => { assert.equal(result.status, 0, result.stderr); return JSON.parse(result.stdout); };
function fixture({ repo = false, commit = false } = {}) {
  const root = makeTempDir("g6-"), cwd = path.join(root, "workspace");
  fs.mkdirSync(cwd);
  if (repo || commit) initGitRepo(cwd);
  if (commit) git(cwd, "commit", "--allow-empty", "-m", "Base");
  const env = { ...process.env, CODEX_COMPANION_HOME: path.join(root, "isolated"), CODEX_COMPANION_SESSION_ID: session };
  const input = { goal: "Verify the room", sessionId: session, workspaceRoot: cwd, members: resolveRoster({ roles: ["critic", "improver"] }) };
  const create = (changes = {}) => forum.createRoom({ ...input, ...changes }, env);
  const cli = (args, stdin = "") => run(process.execPath, [script, ...args], { cwd, env, input: stdin });
  const rooms = path.join(env.CODEX_COMPANION_HOME, "duet", "roundtables");
  return { root, cwd, env, input, create, cli, rooms };
}
const post = (f, roomId, who, kind, body, extra) => forum.postEvent(roomId, who, { kind, body, ...extra }, f.env);
const verdict = (criterion, jobId = "manual") => ({
  jobId, verdict: "ACCEPT", criteria: [{ criterion, evidence: "Checked", result: "met" }], reason: "Verified"
});

test("MODES-2 discovery survives unpublished rooms and recovers a dead creator’s Git registration", () => {
  const f = fixture({ commit: true }), healthy = f.create();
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
  assert.deepEqual(forum.listRooms(session, f.env).map(room => room.roomId), [healthy.roomId]);
  assert.equal(git(f.cwd, "worktree", "list", "--porcelain"), before);
  assert.deepEqual(fs.readdirSync(f.rooms).sort(), [healthy.roomId, path.basename(legacy)].sort());
});

test("MODES-3 journal show and verdict use the same active ordinal after withdrawal and repeated criteria", () => {
  const f = fixture(), { runId } = startRun(f.cwd, session, { goal: "Ship", criteria: ["A", "B", "C"] }, f.env);
  const add = (type, data) => addEntry(f.cwd, session, type, data, runId, f.env);
  add("criteria", { criteria: ["B"] });
  add("withdraw", { criteria: ["A"], reason: "Replaced" });
  const view = () => showRun(f.cwd, session, runId, f.env);
  assert.match(renderRun(view()), /  - A — withdrawn.*\n  1\. B — unchecked\n  2\. C — unchecked\nJobs:/);
  add("verdict", verdict("#1"));
  assert.equal(view().criterionResults.find(row => row.result === "met").criterion, "B");
});

test("MODES-4 adoption hides foreign job details and close cleans up using the selection in the log", () => {
  const f = fixture({ commit: true }), room = f.create(), [member] = room.members;
  const dir = path.join(resolveStateDirForRoot(member.workspace.path, f.env), "jobs");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "moved.json"), JSON.stringify({ id: "moved", sessionId: "other", status: "running", summary: "foreign summary" }));
  forum.updateMember(room.roomId, member.name, { jobIds: ["moved"] }, f.env);
  const candidate = post(f, room.roomId, "critic", "candidate", "Changes");
  post(f, room.roomId, "chair", "decision", "Selected", { selects: candidate.seq, unreviewed: "Chair verified" });
  const status = json(f.cli(["roundtable", "status", room.roomId, "--json"]));
  assert.equal(status.members[0].jobs[0].status, "unavailable");
  assert.doesNotMatch(JSON.stringify(status), /foreign summary/);
  const closed = json(f.cli(["roundtable", "close", room.roomId, "--json"]));
  assert.equal(closed.selectedCandidate.seq, candidate.seq); assert.equal(closed.workspaceCleanup.removed.length, 2);
});

test("MODES-6 pending filters chair history before serialization and pages large recipient batches", () => {
  const f = fixture(), room = f.create(), id = room.roomId;
  const first = post(f, id, "critic", "finding", "Evidence", { mentions: ["chair"], title: "界".repeat(160) });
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

test("MODES-7 sealed decision acknowledgement leaves the earlier peer request pending after unsealing", () => {
  const f = fixture(), id = f.create().roomId;
  post(f, id, "critic", "request", "Peer request", { mentions: ["improver"] });
  post(f, id, "chair", "decision", "Chair decision");
  const updates = () => forum.pending(id, { windowMs: 0 }, f.env).find(row => row.name === "improver")?.events.map(e => e.seq) ?? [];
  assert.deepEqual(updates(), [2]); forum.ack(id, "improver", 2, f.env);
  post(f, id, "improver", "finding", "Initial");
  assert.deepEqual(updates(), [1]);
  forum.ack(id, "improver", 2, f.env, { sealed: true }); assert.deepEqual(updates(), [1]);
  forum.ack(id, "improver", 1, f.env); assert.deepEqual(updates(), []);
});

test("MODES-8 / CLI2-13 a dead pre-binding launcher is reclaimable only without an unresolved reservation", () => {
  const f = fixture(), id = f.create().roomId;
  const claim = () => forum.updateMember(id, "critic", { claim: true }, f.env);
  const child = run(process.execPath, ["--input-type=module", "-e", `
    import { updateMember } from ${JSON.stringify(forumModule)};
    updateMember(${JSON.stringify(id)}, "critic", { claim: true }); console.log(process.pid);
  `], { env: f.env });
  assert.equal(child.status, 0, child.stderr);
  const status = () => forum.roundtableStatus({ sessionId: session, roomId: id }, f.env);
  assert.match(status().attention[0].summary, /retry the fresh dispatch/);
  const stateDir = resolveStateDirForRoot(f.cwd, f.env); fs.mkdirSync(stateDir, { recursive: true });
  const index = path.join(stateDir, "state.json");
  fs.writeFileSync(index, JSON.stringify({ jobs: [{ launcherPid: Number(child.stdout), sessionId: session, status: "queued" }] }));
  assert.throws(claim, /already dispatched/);
  fs.writeFileSync(index, JSON.stringify({ jobs: [] }));
  assert.equal(claim().claimPid, process.pid); assert.throws(claim, /already dispatched/);
});

test("MODES-9 / CLI2-14 conditional off keeps a replacement and propagates a removal failure", t => {
  const f = fixture();
  setMode(f.cwd, session, { name: "pair" }, f.env);
  const duel = setMode(f.cwd, session, { name: "duel" }, f.env);
  assert.equal(clearMode(f.cwd, session, f.env, { name: "pair" }), false);
  assert.equal(readMode(f.cwd, session, f.env).name, "duel");
  const unlink = fs.unlinkSync;
  t.mock.method(fs, "unlinkSync", file => {
    if (file === duel.file) throw Object.assign(new Error("Removal denied"), { code: "EACCES" });
    return unlink(file);
  });
  assert.throws(() => clearMode(f.cwd, session, f.env, { name: "duel" }), { code: "EACCES" });
});

test("MODES-9 pruning rechecks the old file under the replacement lock", async () => {
  const f = fixture(), { file } = setMode(f.cwd, session, { name: "pair" }, f.env);
  fs.utimesSync(file, 0, 0);
  const modeModule = new URL("../plugins/codex/scripts/lib/ultra-codex-mode.mjs", import.meta.url).href;
  const start = code => new Promise((resolve, reject) => {
    const child = childProcess.spawn(process.execPath, ["--input-type=module", "-e", code], { cwd: f.cwd, env: f.env });
    let error = "";
    child.stderr.on("data", chunk => { error += chunk; });
    child.once("error", reject);
    child.once("exit", status => status === 0 ? resolve() : reject(new Error(error || `Child exited ${status}`)));
  });
  const setup = `
    import fs from "node:fs";
    import { pruneModes, setMode } from ${JSON.stringify(modeModule)};
    const file = ${JSON.stringify(file)}, session = ${JSON.stringify(session)};
    function waitFor(name) {
      const end = Date.now() + 10000;
      while (!fs.existsSync(name)) {
        if (Date.now() > end) throw new Error("Timed out at " + name);
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
      }
    }
  `;
  await Promise.all([start(setup + `
    const lstat = fs.lstatSync;
    fs.lstatSync = (name, ...args) => {
      const stat = lstat(name, ...args);
      if (name === file) { fs.writeFileSync("expiry-read", ""); waitFor("replacement"); }
      return stat;
    };
    pruneModes(process.cwd(), 1000);
  `), start(setup + `
    waitFor("expiry-read");
    const rename = fs.renameSync;
    fs.renameSync = (src, dst) => {
      try { return rename(src, dst); }
      catch (error) {
        if (dst.endsWith(".state-lock")) fs.writeFileSync("replacement", "");
        throw error;
      }
    };
    setMode(process.cwd(), session, { name: "duel" });
    fs.writeFileSync("replacement", "");
  `)]);
  assert.equal(readMode(f.cwd, session, f.env)?.name, "duel");
});

test("MODES-10 / CLI2-15 committed posts and closing decisions survive metadata faults and retries", t => {
  const f = fixture(), id = f.create().roomId, rename = fs.renameSync;
  const failure = t.mock.method(fs, "renameSync", (src, dst) => {
    if (dst.endsWith("room.json")) throw Object.assign(new Error("Room write failed"), { code: "EIO" });
    return rename(src, dst);
  });
  const send = () => post(f, id, "critic", "finding", "One post", { operationId: "dispatch-1" });
  assert.equal(send().seq, 1); assert.equal(send().seq, 1);
  assert.throws(() => post(f, id, "critic", "finding", "Changed", { operationId: "dispatch-1" }), /different content/);
  const member = { kind: "member", name: "critic", jobId: "active-job" };
  assert.equal(post(f, id, member, "idea", "A native retry").seq, 2);
  assert.equal(post(f, id, member, "idea", "A native retry").seq, 2);
  const close = () => post(f, id, "chair", "decision", "Done", { closesRoom: true });
  assert.equal(close().seq, 3); assert.equal(forum.readRoom(id, f.env).status, "closed");
  assert.equal(forum.setStatus(id, "closed", f.env).status, "closed");
  failure.mock.restore();
  const retry = json(f.cli(["roundtable", "close", id, "--json"], "Done"));
  assert.equal(retry.closingDecision.seq, 3);
  assert.equal(forum.readRoom(id, f.env).nextSeq, 4);
});

test("MODES-11 a verdict resolving another job requires a started issuing job", () => {
  const f = fixture(), { runId } = startRun(f.cwd, session, { goal: "Ship", criteria: ["A"] }, f.env);
  const link = id => linkJournalJob({ id, workspaceRoot: f.cwd, sessionId: session, jobClass: "task" }, "Brief", f.env);
  link("original");
  const add = () => addEntry(f.cwd, session, "verdict", { ...verdict("A", "replacement"), resolves: ["original"] }, runId, f.env);
  assert.throws(add, /started issuing job/); link("replacement"); assert.doesNotThrow(add);
});

test("MODES-12 clean member worktrees are removed after the chair checkout disappears", () => {
  const f = fixture({ commit: true }), chair = path.join(f.root, "temporary-chair");
  git(f.cwd, "worktree", "add", "--detach", chair, "HEAD");
  const room = f.create({ workspaceRoot: chair });
  git(f.cwd, "worktree", "remove", chair);
  const closed = json(f.cli(["roundtable", "close", room.roomId, "--json"]));
  assert.equal(closed.workspaceCleanup.removed.length, 2);
  assert.equal(closed.workspaceCleanup.kept.length, 0);
});

test("MODES-13 failure to read an existing HEAD commit aborts seat creation", () => {
  const f = fixture({ commit: true });
  const oid = git(f.cwd, "rev-parse", "HEAD").trim();
  fs.unlinkSync(path.join(f.cwd, ".git", "objects", oid.slice(0, 2), oid.slice(2)));
  assert.throws(() => f.create(), /starting commit|Git repository/);
  fs.writeFileSync(path.join(f.cwd, ".git", "refs", "heads", "main"), "broken ref\n");
  assert.throws(() => f.create(), /starting commit/);
  assert.deepEqual(fs.readdirSync(f.rooms), []);
});

test("MODES-14 future index offsets and legacy out-of-range cursors cannot hide unread posts", () => {
  const f = fixture(), id = f.create().roomId;
  post(f, id, "critic", "idea", "Start");
  const read = opts => forum.readIndex(id, "critic", opts, f.env);
  assert.equal(read({ after: 5000 }).cursor, 1); post(f, id, "chair", "decision", "Next");
  assert.ok(forum.unreadFooter(id, "critic", f.env)); assert.equal(read({}).events.at(-1).seq, 2);
  const file = path.join(f.rooms, id, "room.json"), room = JSON.parse(fs.readFileSync(file));
  room.members[0].indexCursor = 9000; fs.writeFileSync(file, JSON.stringify(room));
  assert.equal(read({}).events.at(-1).seq, 2);
});

test("MODES-16 committed candidate patches are independent of a failing dirty-file scan", t => {
  const f = fixture({ commit: true }), room = f.create(), [member] = room.members, cwd = member.workspace.path;
  fs.writeFileSync(path.join(cwd, "answer"), "candidate value\n"); git(cwd, "add", "answer"); git(cwd, "commit", "-m", "Candidate");
  const spawn = childProcess.spawnSync;
  const mock = t.mock.method(childProcess, "spawnSync", (command, args, options) => {
    if (command === "git" && args[0] === "status") return { error: Object.assign(new Error("Too much output"), { code: "ENOBUFS" }) };
    return spawn(command, args, options);
  });
  syncBuiltinESMExports(); t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  assert.match(candidateWorkspaceDiff(room, member, f.env).patch, /\+candidate value/);
});

test("MODES-17 Git forces LF for every protocol Markdown file", () => {
  const root = path.resolve(PROTOCOL_DIR, "../../../..");
  for (const part of PROTOCOL_PARTS) assert.match(git(root, "check-attr", "eol", "--", `plugins/codex/prompts/protocol/${part}.md`), /: eol: lf\n$/);
});

test("CLI2-17 mode replacement and off identify active jobs across backends", () => {
  const f = fixture(), state = resolveStateDirForRoot(f.cwd, f.env);
  fs.mkdirSync(state, { recursive: true });
  fs.writeFileSync(path.join(state, "state.json"), JSON.stringify({ jobs: [{ id: "gemini-job", sessionId: session, workspaceRoot: f.cwd, backend: "antigravity", status: "running" }] }));
  json(f.cli(["pair", "on", "--json"]));
  for (const action of [["duel", "on"], ["duel", "off"]]) {
    const result = f.cli(action); assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^Jobs from this session still running: gemini-job \(running\)/m);
  }
});

test("DOCS-1 seat authorization, explicit budgets and speed survive the start CLI", () => {
  const f = fixture(), cli = flags => f.cli(["roundtable", "start", "--roles", "critic,improver", ...flags, "--json"], "Goal");
  const room = json(cli(["--seat", "critic:sandbox=read-only", "--seat", "critic:max-tokens=1200", "--seat", "critic:max-minutes=.25",
    "--seat", "improver:speed=fast"]));
  assert.match(room.members[0].header, /--sandbox read-only --max-tokens 1200 --max-minutes .25 /);
  assert.match(room.members[1].header, /--fast /); assert.doesNotMatch(room.members[1].header, /--normal/);
  const seat = { ...room.members[0], backend: "antigravity", model: "gemini-4-neon", dispatch: { sandbox: "danger-full-access", "max-minutes": "2" } };
  assert.match(formatRoundtableStartMembers(room.roomId, [seat])[0].header, /--sandbox danger-full-access --max-minutes 2/);
  for (const dispatch of [{ sandbox: "read-only" }, { speed: "fast" }, { "max-tokens": "1" }]) {
    assert.throws(() => formatRoundtableStartMembers(room.roomId, [{ ...seat, dispatch }]), /Invalid roundtable/);
  }
  assert.equal(cli(["--seat", "critic:max-tokens=-1"]).status, 1);
  assert.equal(cli(["--seat", "steward:sandbox=read-only"]).status, 1);
});

test("DOCS-2 start and status identify shared seats in an unborn repository", () => {
  const f = fixture({ repo: true }), room = json(f.cli(["roundtable", "start", "--roles", "critic,improver", "--json"], "Goal"));
  assert.ok(room.members.every(member => member.workspace.shared && member.workspace.path === f.cwd));
  assert.match(room.workspaceNotice, /share.*coordinate writes/i);
  assert.match(f.cli(["roundtable", "status", room.roomId]).stdout, /shared; coordinate writes/);
});

test("DOCS-18 control characters in a recorded directory are rejected before room publication", () => {
  const f = fixture();
  for (const control of ["\t", "\n"]) {
    const cwd = path.join(f.root, `a${control}b`); fs.mkdirSync(cwd);
    assert.throws(() => f.create({ workspaceRoot: cwd }), /control characters/);
  }
  assert.deepEqual(fs.readdirSync(f.rooms), []);
});

test("TESTS-8 reminders on both sides of the locator budget resolve core and active files", () => {
  const f = fixture(), mode = { name: "roundtable", options: { intensity: "deep", roles: ["steward", "critic", "improver"] } };
  const table = { gemini: { installed: false } }, locator = "paths from fugato roundtable status --for-command";
  for (const length of [99, 101, 210]) {
    const dir = path.join(f.root, "p".repeat(length - f.root.length - "/prompts/protocol".length - 1), "prompts/protocol");
    assert.equal(dir.length, length); fs.mkdirSync(dir, { recursive: true });
    for (const part of ["core", mode.name]) fs.copyFileSync(path.join(PROTOCOL_DIR, part + ".md"), path.join(dir, part + ".md"));
    const text = reminderText(mode, dir, table);
    assert.ok(text.length <= 280, text);
    const expanded = text.replace(locator, dir);
    assert.ok(text.includes(expanded.length > 280 ? locator : dir));
    if (text.includes(locator)) {
      const resolved = f.cli(["roundtable", "status", "--for-command"]);
      assert.equal(resolved.status, 0, resolved.stderr);
      for (const part of ["core", mode.name]) {
        const actual = path.join(PROTOCOL_DIR, part + ".md");
        assert.ok(resolved.stdout.includes(actual));
        assert.deepEqual(fs.readFileSync(actual), fs.readFileSync(path.join(dir, part + ".md")));
      }
    }
  }
});

test("MODES-19 / PERF-13 the prompt hook leaves legacy sweeping to mode control", () => {
  const f = fixture(), dir = path.join(resolveStateDirForRoot(f.cwd, f.env), "ultra-codex");
  fs.mkdirSync(dir, { recursive: true });
  const legacy = path.join(dir, session + ".json"); fs.writeFileSync(legacy, "{}");
  const hook = path.join(path.dirname(script), "ultra-codex-hook.mjs");
  const result = run(process.execPath, [hook], { cwd: f.cwd, env: f.env, input: JSON.stringify({ cwd: f.cwd, session_id: session, prompt: "Task" }) });
  assert.equal(result.status, 0); assert.equal(result.stdout, "");
  assert.ok(fs.existsSync(legacy)); readMode(f.cwd, session, f.env); assert.equal(fs.existsSync(legacy), false);
});

function notifierFixture(f, sessionId = session) {
  const hooks = new Map(), timers = new Map(), notices = [], store = new Map();
  registerRoundtableNotifier((name, fn) => { hooks.set(name, fn); return { catch() {} }; });
  let tick;
  const $ = {
    session: { id: async () => sessionId, root: async () => f.cwd, append: async args => { notices.push(args); return {}; } },
    store: { get: async key => store.get(key), keys: async () => [...store.keys()],
      set: async (key, value) => store.set(key, value), delete: async key => store.delete(key) },
    env: { get: async () => null }, plugin: { root: path.dirname(path.dirname(script)) },
    clock: { now: async () => 1000, every: (_ms, cb) => { tick = cb; return { cancel() {} }; },
      after: (ms, cb) => { timers.set(ms, cb); return { cancel() { timers.delete(ms); } }; } },
    process: { run: async (argv, options) => {
      if (argv[0] === "node") return { exitCode: 0, stdout: process.execPath };
      const result = f.cli(argv.slice(2), options.stdin);
      return { exitCode: result.status, stdout: result.stdout };
    } }
  };
  return { $, notices, store, timers, tick: () => tick(), start: () => hooks.get("session.start")($, {}, async () => {}),
    end: () => hooks.get("session.end")($, { sessionId }, async () => {}) };
}

test("NATIVE-9 a lease-free owner stop bounds forum sync by its explicit deadline", async () => {
  const f = fixture(), room = f.create(), { $ } = notifierFixture(f);
  const state = persona => ({ session, cwd: f.cwd, agentId: persona, roundtable: { roomId: room.roomId, persona } });
  const timeouts = [], run = $.process.run;
  $.process.run = async (argv, options) => {
    if (argv[2] === "forum") timeouts.push(options.timeoutMs);
    return run(argv, options);
  };
  const now = await $.clock.now();
  await stopRoundtableMember($, state("critic"), undefined, now + 125);
  assert.deepEqual(timeouts, [125]);
  await assert.rejects(stopRoundtableMember($, state("improver"), undefined, now), /deadline expired/);
  assert.deepEqual(forum.readRoom(room.roomId, f.env).members.map(member => member.status), ["stopped", "seated"]);
  await stopRoundtableMember($, state("improver"));
  assert.deepEqual(timeouts, [125, 1000]);
});

test("MODES-5 resuming a session retains the acknowledged room cursor even with a new host store", async () => {
  const f = fixture(), room = f.create(), host = notifierFixture(f);
  post(f, room.roomId, "critic", "finding", "First", { mentions: ["chair"] });
  await host.start(); await host.tick(); assert.equal(host.notices.length, 1);
  await host.end();
  const resumed = notifierFixture(f); await resumed.start();
  try {
    await resumed.tick(); assert.equal(resumed.notices.length, 0);
    post(f, room.roomId, "critic", "finding", "Second", { mentions: ["chair"] });
    await resumed.tick(); assert.equal(resumed.notices.length, 1);
    assert.match(JSON.stringify(resumed.notices), /#2 finding/);
  } finally { await resumed.end(); }
});

test("MODES-15 a stalled store write cannot hold session end or delivery in another session", async () => {
  const f = fixture(), room = f.create(), host = notifierFixture(f);
  const secondId = "g6-second", second = f.create({ sessionId: secondId }), other = notifierFixture(f, secondId);
  post(f, room.roomId, "critic", "finding", "First", { mentions: ["chair"] });
  post(f, second.roomId, "critic", "finding", "Second", { mentions: ["chair"] });
  let release, entered;
  const gate = new Promise(resolve => { release = resolve; });
  const waiting = new Promise(resolve => { entered = resolve; });
  const write = host.$.store.set;
  host.$.store.set = async (...args) => { entered(); await gate; return write(...args); };
  await host.start(); await other.start();
  const active = host.tick(); await waiting;
  host.timers.get(32000)(); await active;
  const otherTick = other.tick();
  let ended = false;
  const end = host.end().then(() => { ended = true; });
  try {
    await new Promise(resolve => setImmediate(resolve));
    host.timers.get(1000)?.();
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(ended, "session teardown exceeded its clock deadline");
    assert.equal(other.notices.length, 1, "another session must write independently");
  } finally {
    release(); await end; await otherTick; await other.end();
  }
  assert.equal(host.notices.length, 0, "an expired delivery cannot append after its write resumes");
});
