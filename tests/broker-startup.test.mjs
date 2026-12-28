import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import { PassThrough, Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import path from "node:path";
import net from "node:net";
import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDir, requireLocalSockets, run, readyBroker, waitForCondition } from "./helpers.mjs";
import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { CodexAppServerClient, createJsonLineReader, createOutboundQueue, MAX_OUTBOUND_BYTES, BROKER_BUSY_RPC_CODE } from "../plugins/codex/scripts/lib/app-server.mjs";
import { createBrokerSessionDir, ensureBrokerSession, loadBrokerSession, restartBrokerRuntime, retireDeadBroker, retireOwnBroker, saveBrokerSession, spawnBrokerProcess, teardownBrokerSession, waitForBrokerEndpoint, sendBrokerShutdown } from "../plugins/codex/scripts/lib/broker-lifecycle.mjs";
import { processStartIdentity } from "../plugins/codex/scripts/lib/acp-process.mjs";
import { createBrokerEndpoint, parseBrokerEndpoint } from "../plugins/codex/scripts/lib/broker-endpoint.mjs";
import { readAppServerTurn } from "../plugins/codex/scripts/lib/codex.mjs";
import { resolveCodexRuntimeIdentity, resolveIsolatedCodexHome } from "../plugins/codex/scripts/lib/codex-home.mjs";
import { spawnDetached, spawnOwned, stopOwnedProcessGroup } from "../plugins/codex/scripts/lib/process.mjs";
import { resolveStateDir, tryAcquirePidLock } from "../plugins/codex/scripts/lib/state.mjs";
import { runDoctor } from "../plugins/codex/scripts/lib/doctor.mjs";
import { runAutomaticRetention } from "../plugins/codex/scripts/lib/retention.mjs";

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const alive = pid => { try { process.kill(pid, 0); return true; } catch (error) { if (error.code === "ESRCH") return false; throw error; } };
async function until(fn, timeoutMs = 30000) {
  for (const deadline = Date.now() + timeoutMs; Date.now() < deadline;) {
    if (fn()) return;
    await delay(10);
  }
  throw new Error("Fixture condition timed out");
}
async function withEnv(overrides, fn) {
  const previous = new Map();
  for (const [key, value] of Object.entries(overrides)) {
    previous.set(key, Object.hasOwn(process.env, key) ? process.env[key] : undefined);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try { return await fn(); }
  finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}
function fixture(behavior = "review-ok", options) {
  const dir = makeTempDir("br-"); installFakeCodex(dir, behavior, options);
  return { dir, env: buildEnv(dir), endpoint: `unix:${path.join(dir, "s")}`, socketPath: path.join(dir, "s") };
}
async function serve(f, handler) {
  const sockets = new Set();
  const server = net.createServer(socket => {
    sockets.add(socket); socket.on("close", () => sockets.delete(socket)); socket.on("error", () => {});
    socket.setEncoding("utf8"); let buffer = "";
    socket.on("data", chunk => {
      buffer += chunk;
      for (let at; (at = buffer.indexOf("\n")) >= 0;) {
        const line = buffer.slice(0, at); buffer = buffer.slice(at + 1);
        if (line) handler(socket, JSON.parse(line));
      }
    });
  });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(f.socketPath, resolve); });
  return async () => { for (const socket of sockets) socket.destroy(); await new Promise(resolve => server.close(resolve)); };
}

function savedGeneration(pid) {
  const sessionDir = createBrokerSessionDir();
  const session = { sessionDir, pid, endpoint: createBrokerEndpoint(sessionDir),
    pidFile: path.join(sessionDir, "broker.pid"), logFile: path.join(sessionDir, "broker.log") };
  fs.writeFileSync(session.pidFile, String(pid));
  fs.writeFileSync(session.logFile, "private broker log");
  return session;
}

// Inject a start time and a detached-launch receipt. Only the test's local
// sockets are real. No PID is signalled, even if a regression attempts it.
function brokerPidFixture(t, { unknown = false } = {}) {
  const f = fixture(), session = savedGeneration(process.pid);
  saveBrokerSession(f.dir, session);
  const state = resolveStateDir(f.dir), published = new Date("2025-01-01T00:00:01Z");
  for (const file of [session.pidFile, path.join(state, "broker.json")]) fs.utimesSync(file, published, published);
  const signals = [], spawnSync = childProcess.spawnSync;
  t.mock.method(process, "kill", (pid, signal) => { if (signal !== 0) signals.push([pid, signal]); return true; });
  t.mock.method(childProcess, "spawnSync", (command, ...args) => {
    if (command === process.execPath) return { status: 0, stdout: String(process.pid) };
    if (command === "/bin/ps" || command.endsWith("powershell.exe")) {
      if (unknown) return { status: 1 };
      return { status: 0, stdout: command === "/bin/ps" ? "Wed Jan  1 00:00:02 2025"
        : JSON.stringify({ started: "2025-01-01T00:00:02Z" }) };
    }
    return spawnSync(command, ...args);
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); assert.deepEqual(signals, []); });
  const retire = () => retireDeadBroker(state, session, f.env, Date.now() + 5000);
  const start = async () => {
    const endpoint = createBrokerEndpoint(f.dir);
    t.after(await serve({ socketPath: parseBrokerEndpoint(endpoint).path }, () => {}));
    return ensureBrokerSession(f.dir, { env: f.env, killProcess: pid => signals.push(pid), createBrokerEndpoint() {
      if (unknown) assert.deepEqual(loadBrokerSession(f.dir), session);
      return endpoint;
    } });
  };
  return { ...f, session, retire, start };
}

test("broker maintenance recognizes a reused PID from a legacy publication or a different start identity", async t => {
  const f = brokerPidFixture(t);
  await f.retire();
  assert.equal(loadBrokerSession(f.dir), null);
  assert.equal(fs.existsSync(f.session.sessionDir), false);
  Object.assign(f.session, savedGeneration(process.pid), {
    startedAt: "2025-01-01T00:00:10Z",
    processStart: process.platform === "linux" ? "linux:previous-boot:123" :
      process.platform === "win32" ? "win:2025-01-01T00:00:01.000Z" : "ps:Wed Jan  1 00:00:01 2025"
  });
  saveBrokerSession(f.dir, f.session);
  await f.retire();
  assert.equal(loadBrokerSession(f.dir), null);
  assert.equal(fs.existsSync(f.session.sessionDir), false);
});

test("broker startup replaces an unreachable generation after PID reuse and records the new identity", async t => {
  if (!await requireLocalSockets(t)) return;
  const f = brokerPidFixture(t);
  const next = await f.start();
  assert.ok(next);
  assert.ok(Number.isFinite(Date.parse(next.startedAt)));
  assert.equal(next.processStart, processStartIdentity(next.pid));
  assert.deepEqual(loadBrokerSession(f.dir), next);
  assert.equal(fs.existsSync(f.session.sessionDir), false);
});

test("unknown broker identity preserves the old files and pointer until a new broker is ready", async t => {
  if (!await requireLocalSockets(t)) return;
  const f = brokerPidFixture(t, { unknown: true });
  await f.retire();
  assert.deepEqual(loadBrokerSession(f.dir), f.session);
  const next = await f.start();
  assert.ok(next);
  assert.notEqual(next.endpoint, f.session.endpoint);
  assert.deepEqual(loadBrokerSession(f.dir), next);
  assert.equal(fs.readFileSync(f.session.logFile, "utf8"), "private broker log");
  assert.ok(fs.existsSync(f.session.pidFile));
});

test("a live broker with a matching identity or a slow handshake keeps its generation", async t => {
  if (!await requireLocalSockets(t)) return;
  const f = brokerPidFixture(t);
  f.session.processStart = processStartIdentity(f.session.pid);
  saveBrokerSession(f.dir, f.session);
  await f.retire();
  assert.equal(await ensureBrokerSession(f.dir, { env: f.env }), null);
  assert.deepEqual(loadBrokerSession(f.dir), f.session);
  const methods = [];
  t.after(await serve({ socketPath: parseBrokerEndpoint(f.session.endpoint).path }, (_, msg) => methods.push(msg.method)));
  assert.equal(await ensureBrokerSession(f.dir, { env: f.env, connectDeadline: Date.now() + 500 }), null);
  assert.deepEqual(methods, ["initialize"]);
  assert.deepEqual(loadBrokerSession(f.dir), f.session);
  assert.ok(fs.existsSync(f.session.logFile));
});

test("a ready broker whose publication fails is stopped by its creator", async t => {
  if (!await requireLocalSockets(t)) return;
  const f = fixture(), state = resolveStateDir(f.dir, f.env);
  const scriptPath = path.join(f.dir, "listening.mjs");
  fs.writeFileSync(scriptPath, `import net from "node:net";
    const endpoint = process.argv[process.argv.indexOf("--endpoint") + 1];
    net.createServer(socket => socket.end()).listen(endpoint.slice(5));`);
  let ready;
  const write = fs.writeFileSync;
  t.mock.method(fs, "writeFileSync", (file, data, ...args) => {
    if (file === path.join(state, "broker.json")) {
      ready = JSON.parse(data);
      assert.ok(alive(ready.pid));
      throw Object.assign(new Error("publication failed"), { code: "EIO" });
    }
    return write(file, data, ...args);
  });
  await assert.rejects(ensureBrokerSession(f.dir, { env: f.env, scriptPath, timeoutMs: 10000 }), { code: "EIO" });
  assert.ok(ready);
  assert.equal(alive(ready.pid), false);
  assert.equal(fs.existsSync(ready.sessionDir), false);
  assert.equal(loadBrokerSession(f.dir, f.env), null);
});

test("only the verified broker-only folder is removed with its pointer under the startup lock", async t => {
  const f = fixture(), dir = resolveStateDir(f.dir), bare = path.join(path.dirname(dir), "bare-0123456789abcdef");
  fs.mkdirSync(bare, { recursive: true });
  const lock = path.join(resolveIsolatedCodexHome(), "duet", "broker-spawn", path.basename(dir) + ".lock");
  const remove = fs.rmdirSync;
  t.mock.method(fs, "rmdirSync", (target, ...args) => {
    if (target === dir) {
      assert.ok(fs.existsSync(lock));
      assert.ok(!args[0]?.recursive);
    }
    return remove(target, ...args);
  });
  const own = savedGeneration(process.pid);
  saveBrokerSession(f.dir, own);
  assert.equal(await retireOwnBroker(f.dir, own.endpoint, own.pidFile), true);
  assert.equal(fs.existsSync(dir), false);
  const dead = savedGeneration(2147483647);
  saveBrokerSession(f.dir, dead);
  await retireDeadBroker(dir, dead, f.env, Date.now() + 5000);
  assert.equal(fs.existsSync(dir), false);
  const shared = savedGeneration(process.pid);
  saveBrokerSession(f.dir, shared);
  fs.writeFileSync(path.join(dir, "note"), "keep");
  await retireOwnBroker(f.dir, shared.endpoint, shared.pidFile);
  assert.deepEqual(fs.readdirSync(dir), ["note"]);
  assert.ok(fs.existsSync(bare));
});

test("idle broker removes its pointer and private files before repeated read-only doctor checks", async t => {
  if (!await requireLocalSockets(t)) return;
  const f = fixture();
  f.env.CODEX_COMPANION_BROKER_IDLE_SEC = "1";
  const session = await ensureBrokerSession(f.dir, { env: f.env, timeoutMs: 30000 });
  assert.ok(session);
  await until(() => !alive(session.pid));
  for (let i = 0; i < 2; i++) {
    const report = await runDoctor({ cwd: f.dir, env: f.env, offline: true });
    assert.equal(report.checks.find(check => check.id === "runtime.broker").status, "pass");
    assert.equal(loadBrokerSession(f.dir), null);
    assert.equal(fs.existsSync(session.sessionDir), false);
  }
});

test("orderly broker shutdown waits for publication and preserves a replacement generation", async t => {
  if (!await requireLocalSockets(t)) return;
  const f = fixture();
  f.env.CODEX_COMPANION_BROKER_IDLE_SEC = "60";
  const session = await ensureBrokerSession(f.dir, { env: f.env, timeoutMs: 30000 });
  assert.ok(session);
  const lock = path.join(resolveIsolatedCodexHome(f.env), "duet", "broker-spawn", path.basename(resolveStateDir(f.dir)) + ".lock");
  const release = tryAcquirePidLock(lock), replacement = savedGeneration(process.pid);
  assert.ok(release);
  try {
    await sendBrokerShutdown(session.endpoint);
    await until(() => !fs.existsSync(parseBrokerEndpoint(session.endpoint).path));
    assert.deepEqual(loadBrokerSession(f.dir), session);
    saveBrokerSession(f.dir, replacement);
  } finally { release(); }
  await until(() => !alive(session.pid));
  assert.deepEqual(loadBrokerSession(f.dir), replacement);
  assert.equal(fs.readFileSync(replacement.logFile, "utf8"), "private broker log");
  assert.equal(fs.existsSync(session.sessionDir), false);
});

test("maintenance retires only dead unreachable broker generations in validated temporary directories", async t => {
  const f = fixture(), dead = 2147483647;
  const save = session => {
    const cwd = makeTempDir("saved-broker-");
    saveBrokerSession(cwd, session);
    return () => loadBrokerSession(cwd);
  };
  const gone = savedGeneration(dead), retired = save(gone);
  const live = savedGeneration(process.pid), running = save(live);
  const unsafe = savedGeneration(dead), foreign = save({ ...unsafe, logFile: live.logFile });
  const changed = savedGeneration(dead), replaced = save(changed);
  fs.writeFileSync(changed.pidFile, String(process.pid));
  const maintenance = () => runAutomaticRetention({ cwd: f.dir, env: f.env, broker: null });
  const publishing = savedGeneration(dead);
  saveBrokerSession(f.dir, publishing);
  const lockDir = path.join(resolveIsolatedCodexHome(f.env), "duet", "broker-spawn");
  fs.mkdirSync(lockDir, { recursive: true });
  const release = tryAcquirePidLock(path.join(lockDir, path.basename(resolveStateDir(f.dir)) + ".lock"));
  assert.ok(release);
  try {
    await maintenance();
    assert.deepEqual(loadBrokerSession(f.dir), publishing);
    assert.ok(fs.existsSync(publishing.logFile));
    saveBrokerSession(f.dir, live);
  } finally { release(); }
  assert.equal(retired(), null);
  assert.equal(fs.existsSync(gone.sessionDir), false);
  assert.deepEqual(running(), live);
  assert.equal(foreign().logFile, live.logFile);
  assert.ok(fs.existsSync(live.logFile));
  assert.deepEqual(replaced(), changed);
  if (!await requireLocalSockets(t)) return;
  const listening = savedGeneration(dead), reachable = save(listening);
  const close = await serve({ socketPath: parseBrokerEndpoint(listening.endpoint).path }, () => {});
  try {
    assert.equal((await maintenance()).reason, "interval");
    assert.deepEqual(reachable(), listening);
  } finally { await close(); }
  await maintenance();
  assert.equal(reachable(), null);
  assert.deepEqual(loadBrokerSession(f.dir), live);
  assert.ok(fs.existsSync(live.logFile));
});

test("concurrent first callers publish and reuse one workspace broker", async t => {
  if (!await requireLocalSockets(t)) return;
  const f = fixture(), entered = path.join(f.dir, "entered"), started = path.join(f.dir, "started");
  const gate = path.join(f.dir, "start-broker"), wrapper = path.join(f.dir, "gated-broker.mjs");
  fs.mkdirSync(entered); fs.mkdirSync(started);
  f.env.CODEX_COMPANION_BROKER_IDLE_SEC = "60";
  fs.writeFileSync(wrapper, `
    import fs from "node:fs";
    fs.writeFileSync(${JSON.stringify(started)} + '/' + process.pid, 'started');
    while (!fs.existsSync(${JSON.stringify(gate)})) await new Promise(resolve => setTimeout(resolve, 10));
    await import(${JSON.stringify(new URL("../plugins/codex/scripts/app-server-broker.mjs", import.meta.url).href)});
  `);
  // An old crashed holder must not prevent the first caller from creating it.
  const dead = run(process.execPath, ["-p", "process.pid"], { env: f.env });
  assert.equal(dead.status, 0, dead.stderr);
  const lock = path.join(resolveIsolatedCodexHome(f.env), "duet", "broker-spawn", `${path.basename(resolveStateDir(f.dir, f.env))}.lock`);
  fs.mkdirSync(lock, { recursive: true });
  const marker = path.join(lock, `owner-${dead.stdout.trim()}-deadbeef`);
  fs.writeFileSync(marker, "");
  fs.utimesSync(marker, new Date(0), new Date(0));
  const callers = Array.from({ length: 3 }, (_, index) => {
    const child = spawnOwned(process.execPath, ["--input-type=module", "-e", `
      import fs from "node:fs";
      import { ensureBrokerSession } from ${JSON.stringify(new URL("../plugins/codex/scripts/lib/broker-lifecycle.mjs", import.meta.url).href)};
      const pending = ensureBrokerSession(process.cwd(), { scriptPath: ${JSON.stringify(wrapper)}, timeoutMs: 30000, connectDeadline: Date.now() + 30000 });
      fs.writeFileSync(${JSON.stringify(path.join(entered, String(index)))}, 'entered');
      console.log(JSON.stringify(await pending));
    `], { cwd: f.dir, env: f.env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.on("data", data => { stdout += data; }); child.stderr.on("data", data => { stderr += data; });
    return { child, done: new Promise(resolve => child.once("close", status => resolve({ status, stdout, stderr }))) };
  });
  t.after(async () => {
    fs.writeFileSync(gate, "release");
    for (const { child } of callers) if (child.exitCode === null) child.kill("SIGTERM");
    await Promise.all(callers.map(caller => caller.done));
    const pids = fs.readdirSync(started).map(Number);
    for (const pid of pids) if (alive(pid)) process.kill(pid, "SIGTERM");
    await until(() => pids.every(pid => !alive(pid)));
  });
  // Keep every broker before listen until all callers have entered ensure.
  await until(() => fs.readdirSync(entered).length === callers.length);
  fs.writeFileSync(gate, "release");
  const sessions = (await Promise.all(callers.map(caller => caller.done))).map(result => {
    assert.equal(result.status, 0, result.stderr);
    const session = JSON.parse(result.stdout); assert.ok(session); return session;
  });
  assert.equal(new Set(sessions.map(session => session.pid)).size, 1);
  assert.deepEqual(fs.readdirSync(started), [String(sessions[0].pid)]);
  assert.ok(sessions.every(session => session.endpoint === sessions[0].endpoint));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(resolveStateDir(f.dir, f.env), "broker.json"))), sessions[0]);
  assert.equal(alive(sessions[0].pid), true);
  assert.equal(fs.existsSync(lock), false);
});

test("broker shutdown stops admitting clients before awaiting app-server cleanup", async t => {
  if (!await requireLocalSockets(t)) return;
  const f = fixture("review-ok", { mutable: true }), marker = path.join(f.dir, "stopping"), release = path.join(f.dir, "release");
  const executable = path.join(f.dir, "codex");
  const original = fs.readFileSync(executable, "utf8");
  fs.writeFileSync(executable, original.replace('const fs = require("node:fs");',
    `const fs = require("node:fs");\nsetInterval(() => {}, 1000);\nprocess.on("SIGTERM", () => { fs.writeFileSync(${JSON.stringify(marker)}, "stopping"); const g = setInterval(() => { if (fs.existsSync(${JSON.stringify(release)})) { clearInterval(g); process.exit(0); } }, 10); });`));
  t.after(() => { if (!fs.existsSync(release)) fs.writeFileSync(release, "go"); });
  const child = spawnBrokerProcess({ scriptPath: fileURLToPath(new URL("../plugins/codex/scripts/app-server-broker.mjs", import.meta.url)),
    cwd: f.dir, endpoint: f.endpoint, pidFile: path.join(f.dir, "broker.pid"), logFile: path.join(f.dir, "broker.log"), env: f.env });
  assert.equal(await waitForBrokerEndpoint(f.endpoint, 30000), true);
  assert.equal(Number(fs.readFileSync(path.join(f.dir, "broker.pid"), "utf8").trim()), child.pid);
  const shutdown = sendBrokerShutdown(f.endpoint);
  await until(() => fs.existsSync(marker));
  process.kill(child.pid, "SIGTERM"); // A second shutdown shares the pending cleanup.
  const admitted = await new Promise(resolve => {
    const socket = net.createConnection(f.socketPath);
    socket.once("connect", () => { socket.destroy(); resolve(true); });
    socket.once("error", () => resolve(false));
  });
  fs.writeFileSync(release, "go");
  await shutdown;
  await until(() => !alive(child.pid));
  assert.equal(admitted, false, "A stopping broker must not handshake against its closed app-server");

  // Runtime exits after accepting a turn: shutdown still finishes cleanly.
  const lost = fixture("lost-turn:interrupted"), pidFile = path.join(lost.dir, "broker.pid");
  const broker = spawnOwned(process.execPath, [fileURLToPath(new URL("../plugins/codex/scripts/app-server-broker.mjs", import.meta.url)),
    "serve", "--endpoint", lost.endpoint, "--pid-file", pidFile], { cwd: lost.dir, env: lost.env, stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  broker.stderr.on("data", data => { stderr += data; });
  const exited = new Promise(resolve => broker.once("close", (code, signal) => resolve({ code, signal })));
  t.after(() => { if (broker.exitCode === null && broker.signalCode === null) broker.kill("SIGTERM"); });
  assert.equal(await waitForBrokerEndpoint(lost.endpoint, 30000), true);
  const client = await CodexAppServerClient.connect(lost.dir, { env: lost.env, brokerEndpoint: lost.endpoint });
  t.after(() => client.close());
  const { thread } = await client.request("thread/start", { cwd: lost.dir });
  await client.request("turn/start", { threadId: thread.id, input: [] });
  await client.exitPromise;
  assert.deepEqual(await exited, { code: 0, signal: null }, stderr);
  assert.equal(fs.existsSync(pidFile), false);
  assert.equal(fs.existsSync(lost.socketPath), false);
  const state = JSON.parse(fs.readFileSync(path.join(lost.dir, "fake-codex-state.json")));
  assert.equal(state.threads[0].turns[0].status, "interrupted");
  assert.equal(state.lastInterrupt, null);
});

test("abandoned turns expire without stopping live peers and idle exit reaps the server group", { timeout: 60000 }, async t => {
  if (!await requireLocalSockets(t)) return;
  const f = fixture("interruptible-slow-task", { mutable: true });
  f.env.CODEX_COMPANION_TEST_ABANDONED_TURN_GRACE_MS = "250";
  f.env.CODEX_COMPANION_BROKER_IDLE_SEC = "1";
  const executable = path.join(f.dir, "codex");
  fs.writeFileSync(executable, fs.readFileSync(executable, "utf8")
    .replace('case "turn/interrupt": {', 'case "turn/interrupt": { state.lastInterrupt = message.params; saveState(state); return;'));
  const logFile = path.join(f.dir, "broker.log");
  const child = spawnBrokerProcess({ scriptPath: fileURLToPath(new URL("../plugins/codex/scripts/app-server-broker.mjs", import.meta.url)),
    cwd: f.dir, endpoint: f.endpoint, pidFile: path.join(f.dir, "broker.pid"), logFile, env: f.env });
  t.after(() => { try { process.kill(child.pid, "SIGTERM"); } catch {} });
  assert.equal(await waitForBrokerEndpoint(f.endpoint, 30000), true);
  const owner = await CodexAppServerClient.connect(f.dir, { env: f.env, brokerEndpoint: f.endpoint });
  const peer = await CodexAppServerClient.connect(f.dir, { env: f.env, brokerEndpoint: f.endpoint });
  t.after(() => owner.close()); t.after(() => peer.close());
  const { thread } = await owner.request("thread/start", { cwd: f.dir });
  const { turn } = await owner.request("turn/start", { threadId: thread.id, input: [] });
  const state = () => JSON.parse(fs.readFileSync(path.join(f.dir, "fake-codex-state.json")));
  const serverPid = state().launches.at(-1).pid;
  const events = () => fs.readFileSync(logFile, "utf8").split("\n").filter(line => line.startsWith("{")).map(line => JSON.parse(line));
  assert.equal(state().lastInterrupt, null);
  await owner.close();
  await until(() => events().some(event => event.event === "abandoned_turn" && event.outcome === "expired"));
  await until(() => state().lastInterrupt?.turnId === turn.id);
  assert.equal((await peer.request("initialize", {})).codexCompanionHome, resolveIsolatedCodexHome(f.env));
  assert.equal(alive(child.pid), true);
  await peer.close();
  await until(() => !alive(child.pid) && !alive(serverPid));
});

test("detached broker returns its real PID, leaves the caller tree and keeps stdout/stderr in its log", { skip: process.platform === "win32" }, async () => {
  const f = fixture(), scriptPath = path.join(f.dir, "logging-broker.mjs");
  const pidFile = path.join(f.dir, "broker.pid"), logFile = path.join(f.dir, "broker.log");
  fs.writeFileSync(scriptPath, `
    import fs from "node:fs";
    fs.writeFileSync(process.argv[process.argv.indexOf("--pid-file") + 1], String(process.pid) + "\\n");
    console.log("fixture broker stdout");
    console.error("fixture broker stderr");
    setInterval(() => {}, 1000);
  `);
  const child = spawnBrokerProcess({ scriptPath, cwd: f.dir, endpoint: f.endpoint, pidFile, logFile, env: f.env });
  try {
    await until(() => fs.existsSync(pidFile) && fs.readFileSync(logFile, "utf8").includes("fixture broker stderr"));
    assert.equal(fs.readFileSync(pidFile, "utf8"), `${child.pid}\n`, "the pid-file protocol is unchanged");
    assert.equal(fs.readFileSync(logFile, "utf8"), "fixture broker stdout\nfixture broker stderr\n");
    const record = JSON.parse(fs.readFileSync(path.join(process.env.CODEX_COMPANION_TEST_PROCESSES, `${child.pid}.json`)));
    assert.equal(record.detached, true); assert.equal(alive(record.spawnedBy), false);
    const parent = run("ps", ["-p", String(child.pid), "-o", "ppid="]);
    assert.equal(parent.status, 0, parent.stderr);
    assert.notEqual(Number(parent.stdout.trim()), process.pid);
    assert.notEqual(Number(parent.stdout.trim()), record.spawnedBy);
  } finally {
    // This PID was returned from the fixture's own spawn, never inherited state.
    if (alive(child.pid)) process.kill(child.pid, "SIGTERM");
    await until(() => !alive(child.pid));
  }
});

test("a failed detached launcher falls back once and records the target PID", t => {
  const ledgerDir = makeTempDir("detached-ledger-"), notices = [];
  const fakeChild = Object.assign(new EventEmitter(), { pid: 43210, unrefCalled: false, unref() { this.unrefCalled = true; } });
  const syncMock = t.mock.method(childProcess, "spawnSync", () => ({ status: 23, stdout: "", stderr: "" }));
  const spawnMock = t.mock.method(childProcess, "spawn", () => fakeChild);
  const realWriteSync = fs.writeSync;
  t.mock.method(fs, "writeSync", function(fd, data, ...args) {
    if (fd === 2) { notices.push(String(data)); return Buffer.byteLength(String(data)); }
    return realWriteSync.call(this, fd, data, ...args);
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });

  const result = spawnDetached(process.execPath, ["target.mjs"], {
    stdio: "ignore",
    env: { ...process.env, CODEX_COMPANION_TEST_MODE: "1", CODEX_COMPANION_TEST_PROCESSES: ledgerDir }
  });
  assert.equal(result.pid, 43210);
  assert.equal(syncMock.mock.callCount(), 1);
  assert.equal(spawnMock.mock.callCount(), 1);
  assert.equal(spawnMock.mock.calls[0].arguments[2].detached, true);
  assert.equal(fakeChild.unrefCalled, true);
  assert.deepEqual(notices, ["codex-companion: detached launcher failed; using direct detached spawn.\n"]);
  const recordFile = path.join(ledgerDir, "43210.json");
  assert.deepEqual(JSON.parse(fs.readFileSync(recordFile, "utf8")), { pid: 43210, detached: true, spawnedBy: process.pid, exited: false });
  fakeChild.emit("exit", 0, null);
  assert.equal(JSON.parse(fs.readFileSync(recordFile, "utf8")).exited, true);
});

test("broker handshake EOF retries one private spawn; both transports preserve large and split JSONL", { timeout: 60000 }, async t => {
  if (!await requireLocalSockets(t)) return;
  const f = fixture("large-jsonl", { mutable: true }), methods = [];
  const executable = path.join(f.dir, "codex");
  const source = fs.readFileSync(executable, "utf8"), inputMarker = 'process.stdin.setEncoding("utf8");';
  assert.ok(source.includes(inputMarker));
  fs.writeFileSync(executable, source.replace(inputMarker, `process.stdout.write('null\\n[]\\ntrue\\n42\\n"text"\\n');\n${inputMarker}`));
  const close = await serve(f, (socket, message) => { methods.push(message.method); socket.destroy(); });
  t.after(close);
  const payload = "x".repeat(64 * 1024) + "\u2028\u2029世界🚀\r\n" + "z".repeat(256 * 1024);
  async function roundTrip(client, threadId) {
    let item;
    const completed = new Promise(resolve => client.setNotificationHandler(message => {
      if (message.method === "item/completed") item = message.params.item;
      if (message.method === "turn/completed") resolve(message.params.turn);
    }));
    const { turn } = await client.request("turn/start", { threadId, input: [{ type: "text", text: payload, text_elements: [] }] });
    const ended = await Promise.race([completed, client.exitPromise.then(() => { throw client.exitError ?? new Error("Transport closed before completion"); })]);
    assert.equal(ended.id, turn.id);
    assert.equal(ended.status, "completed");
    assert.ok(item.text === payload, `${client.transport} notification preserves every character`);
    const response = await client.request("thread/read", { threadId, includeTurns: true });
    assert.ok(response.thread.turns.find(entry => entry.id === turn.id).items[0].text === payload,
      `${client.transport} thread/read preserves every character`);
    assert.equal((await client.request("account/read", { refreshToken: false })).account.type, "chatgpt",
      "a later small response still resolves on the same connection");
  }
  const events = [], client = await CodexAppServerClient.connect(f.dir, { env: f.env, brokerEndpoint: f.endpoint, onRuntimeEvent: event => events.push(event) });
  try {
    assert.equal(client.transport, "direct");
    const { thread } = await client.request("thread/start", { cwd: f.dir, sandbox: "read-only", approvalPolicy: "never" });
    assert.deepEqual(methods, ["initialize"]);
    const state = JSON.parse(fs.readFileSync(path.join(f.dir, "fake-codex-state.json")));
    assert.equal(state.threads.length, 1);
    assert.equal(state.appServerStarts, 1);
    assert.ok(events.some(e => e.brokerStartupRetry === true));
    await roundTrip(client, thread.id);
  } finally { await client.close(); }

  const broker = await readyBroker(f.dir, f.env); t.after(broker.close);
  const relayed = await CodexAppServerClient.connect(f.dir, { env: f.env, brokerEndpoint: broker.endpoint });
  try {
    assert.equal(relayed.transport, "broker", "large-message coverage must use the real broker relay");
    const { thread } = await relayed.request("thread/start", { cwd: f.dir });
    await roundTrip(relayed, thread.id);
  } finally { await relayed.close(); }

  // Split multibyte UTF-8 records and queued complete+partial chunks preserve every character.
  const lines = [], reader = createJsonLineReader(line => lines.push(JSON.parse(line)));
  const decoder = new StringDecoder("utf8");
  const echo = { text: "split\u2028\u2029世界🚀" };
  const rec1 = Buffer.from(`${JSON.stringify({ id: 1 })}\n`);
  const rec2 = Buffer.from(`${JSON.stringify({ id: 2, result: echo })}\n`);
  const rec3 = Buffer.from(`${JSON.stringify({ id: 3, result: echo })}\n`);
  const rec4 = Buffer.from(`${JSON.stringify({ id: 4 })}\n`);
  const cut = rec2.indexOf(Buffer.from("\u2028")) + 1;
  reader(decoder.write(Buffer.concat([rec1, rec2.subarray(0, cut)])));
  reader(decoder.write(Buffer.concat([rec2.subarray(cut), rec3.subarray(0, cut)])));
  reader(decoder.write(Buffer.concat([rec3.subarray(cut), rec4])));
  reader.end();
  assert.deepEqual(lines, [{ id: 1 }, { id: 2, result: echo }, { id: 3, result: echo }, { id: 4 }]);
});

test("a broker close after handshake never replays thread/start", async t => {
  if (!await requireLocalSockets(t)) return;
  const f = fixture(), methods = [];
  const close = await serve(f, (socket, message) => {
    methods.push(message.method);
    if (message.method === "initialize") socket.write(JSON.stringify({ id: message.id, result: {
      codexCompanionHome: resolveIsolatedCodexHome(f.env), codexCompanionRuntime: resolveCodexRuntimeIdentity(f.env)
    } }) + "\n");
    if (message.method === "thread/start") socket.destroy();
  });
  t.after(close);
  const client = await CodexAppServerClient.connect(f.dir, { env: f.env, brokerEndpoint: f.endpoint });
  try {
    await assert.rejects(client.request("thread/start", { cwd: f.dir }), /closed/);
    assert.equal(methods.filter(m => m === "thread/start").length, 1);
    assert.equal(fs.existsSync(path.join(f.dir, "fake-codex-state.json")), false);
  } finally { await client.close(); }
});

// Shared fixture; these contracts were moved from worker-lifecycle to balance file runtime.
{
const {
  fs, path, run, requireLocalSockets, resolveSessionMarkersRoot, spawnOwned, script, hook, brokerScript, alive, fixture, json, waitUntil, job
} = await (await import('./fake-codex-fixture.mjs')).lifecycleHarness();

test("runtime status inspects the selected binary and broker identity without starting or retiring a runtime", async t => {
  if (!await requireLocalSockets(t)) return;
  const f = fixture("review-ok", { mutable: true });
  f.env.CODEX_COMPANION_BROKER_IDLE_SEC = "3600";
  const empty = json(f.call("runtime", "status", "--json"));
  assert.equal(empty.runtime.executable, path.join(f.dir, "codex"));
  assert.equal(empty.runtime.source, "PATH");
  assert.equal(empty.runtime.version, "codex-cli test");
  assert.equal(empty.broker, null);
  assert.equal(fs.existsSync(path.join(f.dir, "fake-codex-state.json")), false);
  const broker = await readyBroker(f.repo, f.env); t.after(broker.close);
  const matching = json(f.call("runtime", "status", "--json"));
  assert.equal(matching.broker.pid, broker.pid);
  assert.equal(matching.broker.alive, true);
  assert.equal(matching.broker.endpoint, broker.endpoint);
  assert.equal(matching.broker.runtimeMatches, true);
  assert.equal(matching.broker.busy, null, "the broker has no read-only busy control");
  fs.appendFileSync(path.join(f.dir, "codex"), "\n// Updated fixture binary.\n");
  const stale = json(f.call("runtime", "status", "--json"));
  assert.equal(stale.broker.runtimeMatches, false);
  assert.equal(alive(broker.pid), true);
  assert.equal(f.state().launches.length, 1);
  assert.equal(f.state().lastInterrupt, null);
});

test("runtime restart refuses a busy broker and retires it when idle", async t => {
  if (!await requireLocalSockets(t)) return;
  const f = fixture();
  f.env.CODEX_COMPANION_BROKER_IDLE_SEC = "3600";
  const launch = json(f.call("task", "--fresh", "--detached", "--json", "Keep the runtime busy"));
  await waitUntil(() => job(f, launch.jobId)?.turnId);
  const brokerFile = path.join(resolveStateDir(f.repo, f.env), "broker.json");
  const broker = JSON.parse(fs.readFileSync(brokerFile, "utf8"));
  const serverPid = f.state().launches.at(-1).pid;
  const busy = json(f.call("runtime", "restart", "--json"), 2);
  assert.equal(busy.status, "refused");
  assert.equal(busy.reason, "busy");
  assert.equal(busy.broker.busy, true);
  assert.deepEqual(busy.runningWorkers.map(worker => worker.jobId), [launch.jobId]);
  assert.equal(alive(broker.pid), true);
  assert.equal(f.state().lastInterrupt, null);
  assert.equal(json(f.call("cancel", launch.jobId, "--json")).confirmation, "confirmed");
  const retired = json(f.call("runtime", "restart", "--json"));
  assert.equal(retired.status, "retired");
  await waitUntil(() => !alive(broker.pid) && !alive(serverPid));
  assert.equal(fs.existsSync(brokerFile), false);
  assert.equal(json(f.call("runtime", "restart", "--json")).status, "not_running");
});

test("broker SIGTERM during initialize reaps its separately grouped app-server", async () => {
  const f = fixture("w5-initialize-hang");
  const child = spawnOwned(process.execPath, [brokerScript, "serve", "--endpoint", `unix:${path.join(f.dir, "startup.sock")}`, "--cwd", f.repo], { cwd: f.repo, env: f.env, stdio: "ignore" });
  const serverPid = await waitUntil(() => {
    try { return f.state().launches?.[0]?.pid; } catch (error) { if (error.code === "ENOENT") return null; throw error; }
  });
  child.kill("SIGTERM");
  await waitUntil(() => !alive(serverPid) && !alive(child.pid));
});

test("updated runtime completes privately while a stale broker is busy, then prewarm retires it when idle", async t => {
  if (!await requireLocalSockets(t)) return;
  const f = fixture("interruptible-slow-task", { mutable: true });
  // Retirement must come from the control request, not the normal idle timer.
  f.env.CODEX_COMPANION_BROKER_IDLE_SEC = "3600";
  const broker = await readyBroker(f.repo, f.env); t.after(broker.close);
  const owner = await CodexAppServerClient.connect(f.repo, { env: f.env, brokerEndpoint: broker.endpoint });
  t.after(() => owner.close());
  assert.deepEqual((await owner.request("initialize", {})).codexCompanionBrokerControls, ["shutdownIfIdle"]);
  const { thread } = await owner.request("thread/start", { cwd: f.repo });
  const completed = new Promise(resolve => owner.setNotificationHandler(message => {
    if (message.method === "turn/completed") resolve();
  }));
  const { turn } = await owner.request("turn/start", { threadId: thread.id, input: [] });
  const oldServerPid = f.state().launches[0].pid, binary = path.join(f.dir, "codex");
  const oldIdentity = resolveCodexRuntimeIdentity(f.env);
  fs.writeFileSync(binary, fs.readFileSync(binary, "utf8")
    .replace('const BEHAVIOR = "interruptible-slow-task";', 'const BEHAVIOR = "review-ok";')
    .replace('pid: process.pid, home:', 'pid: process.pid, runtimeVersion: "B", home:'));
  assert.notEqual(resolveCodexRuntimeIdentity(f.env), oldIdentity);
  const events = [], privateClient = await CodexAppServerClient.connect(f.repo, {
    env: f.env, brokerEndpoint: broker.endpoint, onRuntimeEvent: event => events.push(event)
  });
  try {
    assert.equal(privateClient.transport, "direct");
    assert.equal(events.filter(event => event.brokerStartupRetry).length, 1);
  } finally { await privateClient.close(); }
  const task = json(f.call("task", "--fresh", "--direct", "--quiet", "Use the updated runtime"));
  assert.equal(task.status, "completed");
  assert.equal(job(f, task.jobId).status, "completed");
  assert.equal(f.state().launches.at(-1).runtimeVersion, "B");
  assert.equal(alive(broker.pid), true); assert.equal(alive(oldServerPid), true);
  assert.equal(f.state().lastInterrupt, null, "runtime probes cannot interrupt another session's turn");

  await owner.request("turn/interrupt", { threadId: thread.id, turnId: turn.id });
  await completed; await owner.close();
  const pinned = run(process.execPath, [hook, "prewarm", f.repo], { cwd: f.repo, env: f.env });
  assert.equal(pinned.status, 0, pinned.stderr);
  assert.equal(alive(broker.pid), true, "a connected peer also prevents idle retirement");
  broker.close();
  const retired = run(process.execPath, [hook, "prewarm", f.repo], { cwd: f.repo, env: f.env });
  assert.equal(retired.status, 0, retired.stderr);
  await waitUntil(() => !alive(broker.pid) && !alive(oldServerPid));
});

test("broker prewarm is non-blocking and runs automatic retention", async t => {
  if (!await requireLocalSockets(t)) return;
  const f = fixture("review-ok"), gate = path.join(f.dir, "prewarm-release");
  const preload = path.join(f.dir, "hold-prewarm.cjs");
  fs.writeFileSync(preload, `const fs = require('node:fs');
    if (process.argv[2] === 'prewarm') {
      fs.writeFileSync(${JSON.stringify(gate + ".waiting")}, 'ready');
      const pause = new Int32Array(new SharedArrayBuffer(4));
      while (!fs.existsSync(${JSON.stringify(gate)})) Atomics.wait(pause, 0, 0, 25);
    }`);
  t.after(() => { if (!fs.existsSync(gate)) fs.writeFileSync(gate, "continue"); });
  f.env.NODE_OPTIONS = `--require=${preload}`;
  const warmed = run(process.execPath, [hook, "SessionStart"], { cwd: f.repo, env: f.env,
    input: JSON.stringify({ session_id: "fixture-session", cwd: f.repo }) });
  assert.equal(warmed.status, 0, warmed.stderr);
  await waitUntil(() => fs.existsSync(gate + ".waiting"));
  assert.equal(fs.existsSync(gate), false, "hook returned while prewarm cannot finish");
  const broker = await readyBroker(f.repo, f.env); t.after(broker.close);
  fs.writeFileSync(gate, "continue");
  const retentionFile = path.join(f.env.CODEX_COMPANION_HOME, "duet", "retention.json");
  await waitUntil(() => fs.existsSync(retentionFile) && JSON.parse(fs.readFileSync(retentionFile)).lastReport);
  assert.ok(f.state().launches.length);
});

test("stopping a direct shell's whole descendant tree preserves its worker, shared broker and other job", { skip: process.platform === "win32" }, async t => {
  if (!await requireLocalSockets(t)) return;
  const f = fixture(), ownerPidFile = path.join(f.dir, "owner.pid");
  const ready = await readyBroker(f.repo, f.env); t.after(ready.close);
  const processModule = new URL("../plugins/codex/scripts/lib/process.mjs", import.meta.url).href;
  const holder = spawnOwned(process.execPath, ["--input-type=module", "-e", `
    import fs from "node:fs";
    import { spawnOwned } from ${JSON.stringify(processModule)};
    const owner = spawnOwned(process.execPath, ${JSON.stringify([script, "task", "--fresh", "--direct", "fixture tree stop"])}, { stdio: ["ignore", 1, 2] });
    fs.writeFileSync(${JSON.stringify(ownerPidFile)}, String(owner.pid));
    owner.on("exit", code => { process.exitCode = code; });
  `], { cwd: f.repo, env: f.env, stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  holder.stdout.resume(); holder.stderr.on("data", chunk => { stderr += chunk; });
  const holderClosed = new Promise(resolve => holder.once("close", resolve));
  const markerDir = path.join(resolveSessionMarkersRoot(f.env), f.env.CODEX_COMPANION_SESSION_ID);
  const marker = await waitUntil(() => {
    if (!fs.existsSync(markerDir)) return null;
    const file = fs.readdirSync(markerDir).find(name => name.endsWith(".json"));
    return file && JSON.parse(fs.readFileSync(path.join(markerDir, file)));
  });
  const readOwned = () => JSON.parse(fs.readFileSync(marker.jobFile));
  const owned = await waitUntil(() => { const current = readOwned(); return current.ownerAttached && current.turnId && current; });
  const brokerFile = path.join(path.dirname(path.dirname(marker.jobFile)), "broker.json");
  const broker = JSON.parse(fs.readFileSync(brokerFile));
  const brokerPid = Number(fs.readFileSync(broker.pidFile, "utf8").trim());
  assert.equal(broker.pid, brokerPid, "the saved broker PID is its real pid-file PID");
  const brokerServerPid = f.state().launches[0].pid;
  assert.equal(f.state().appServerStarts, 1);

  const peer = json(f.call("task", "--fresh", "--detached", "--json", "fixture peer"));
  const peerJob = await waitUntil(() => { const current = job(f, peer.jobId); return current.turnId && current; });
  assert.equal(f.state().appServerStarts, 2, "the peer uses the existing busy-broker fallback");
  // While the broker streams the holder's turn, privateWhenBusy reads the peer's thread via a private runtime.
  const recovered = await withEnv(f.env, () => readAppServerTurn(f.repo, { threadId: peerJob.threadId, turnId: peerJob.turnId }, { privateWhenBusy: true }));
  assert.equal(recovered?.turnId, peerJob.turnId);
  assert.equal(f.state().appServerStarts, 3);

  const { table, tree } = await waitUntil(() => {
    const tableResult = run("ps", ["-axo", "pid=,ppid=,command="]);
    assert.equal(tableResult.status, 0, tableResult.stderr);
    const table = new Map(tableResult.stdout.trim().split("\n").map(line => {
      const [, pid, ppid, command] = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
      return [Number(pid), { ppid: Number(ppid), command }];
    }));
    const tree = [holder.pid];
    for (let index = 0; index < tree.length; index++) {
      for (const [pid, entry] of table) if (entry.ppid === tree[index]) tree.push(pid);
    }
    return tree.every(pid => fs.existsSync(path.join(process.env.CODEX_COMPANION_TEST_PROCESSES, `${pid}.json`))) && { table, tree };
  });
  const ownerPid = Number(fs.readFileSync(ownerPidFile, "utf8"));
  assert.ok(tree.includes(ownerPid), "the ps walk includes the task --direct owner");
  assert.ok(table.get(owned.pid)?.command.includes(`${script} task-worker --cwd `), "job.pid identifies the real worker");
  assert.ok(table.get(owned.pid).command.includes(`--job-id ${owned.id}`));
  assert.equal(table.get(brokerServerPid)?.ppid, brokerPid, "the app-server stays a child of the broker");
  for (const pid of [owned.pid, brokerPid, peerJob.pid]) {
    assert.equal(tree.includes(pid), false, `PID ${pid} is outside the holder's descendant tree`);
    const record = JSON.parse(fs.readFileSync(path.join(process.env.CODEX_COMPANION_TEST_PROCESSES, `${pid}.json`)));
    assert.equal(record.pid, pid); assert.equal(record.detached, true);
    assert.equal(table.has(record.spawnedBy), false, "the short-lived launcher has already exited");
  }
  for (const pid of tree) assert.equal(JSON.parse(fs.readFileSync(path.join(process.env.CODEX_COMPANION_TEST_PROCESSES, `${pid}.json`))).pid, pid);
  for (const pid of [...tree].reverse()) {
    try { process.kill(pid, "SIGTERM"); } catch (error) { if (error.code !== "ESRCH") throw error; }
  }
  assert.equal(alive(owned.pid), true, "the worker survives the descendant-tree SIGTERM");
  assert.equal(alive(brokerPid), true, "the shared broker survives the descendant-tree SIGTERM");
  const ended = await waitUntil(() => { const current = readOwned(); return current.result && current; });
  assert.equal(ended.status, "interrupted"); assert.equal(ended.ownerDetachReason, "signal");
  assert.equal(ended.result.interruptionReason, "owner_stopped");
  assert.equal(ended.result.interruptionConfirmed, true); assert.equal(ended.result.turnEnded, true);
  assert.equal(f.state().lastInterrupt.turnId, owned.turnId);
  await holderClosed;
  assert.equal(stderr, "");
  assert.equal(job(f, peer.jobId).status, "running"); assert.equal(alive(peerJob.pid), true);
  assert.equal(alive(brokerPid), true); assert.equal(alive(brokerServerPid), true);
  assert.equal(json(f.call("cancel", peer.jobId, "--json")).confirmation, "confirmed", "the surviving peer remains cancellable");
  assert.equal(f.state().lastInterrupt.turnId, peerJob.turnId);
  assert.equal(f.state().appServerStarts, 3);
});
}

test("transport failures settle requests, reap runtimes and bound retained buffers", { timeout: 90000 }, async t => {
  const guarded = async (promise, timeoutMs = 45000) => {
    let timer;
    try { return await Promise.race([promise, new Promise(resolve => { timer = setTimeout(() => resolve({ watchdog: true }), timeoutMs); })]); }
    finally { clearTimeout(timer); }
  };
  await t.test("runtime-1: diagnostic failures preserve handoff and other handoff failures close the client", async st => {
    const f = fixture(), failure = Object.assign(new Error("injected handoff failure"), { code: "EIO" });
    let warnings = 0, timingFailures = 0;
    const realWriteSync = fs.writeSync;
    const writeMock = st.mock.method(fs, "writeSync", function(fd, ...args) {
      if (fd === 2) { warnings++; throw failure; }
      return realWriteSync.call(this, fd, ...args);
    });
    const observations = [];
    try {
      for (const mode of ["timing", "onClient"]) {
        let allocated, returned = false, caught = false;
        try {
          const client = await CodexAppServerClient.connect(f.dir, {
            env: f.env, disableBroker: true,
            onClient: client => { allocated = client; if (mode === "onClient") throw failure; },
            onRuntimeEvent: () => { timingFailures++; throw failure; }
          });
          returned = client === allocated;
          await client.close();
        } catch (error) { caught = error === failure; }
        const pid = allocated.proc?.pid;
        observations.push({ mode, returned, caught, closed: allocated.closed, pending: allocated.pending.size, spawned: Boolean(pid), live: Boolean(pid && alive(pid)) });
      }
    } finally { writeMock.mock.restore(); }
    assert.deepEqual(observations, [
      { mode: "timing", returned: true, caught: false, closed: true, pending: 0, spawned: true, live: false },
      { mode: "onClient", returned: false, caught: true, closed: true, pending: 0, spawned: false, live: false }
    ]);
    assert.ok(timingFailures > 1);
    assert.equal(warnings, 1);
  });
  await t.test("S3-1: asynchronous stdin failure is contained in the worker and broker", async () => {
    for (const broker of [false, true]) {
      const f = fixture("transport-close-stdin");
      const client = await CodexAppServerClient.connect(f.dir, { env: f.env, disableBroker: !broker });
      try {
        const closed = new Promise(resolve => client.setNotificationHandler(m => { if (m.method === "fixture/closedStdin") resolve(); }));
        const first = client.request("account/read", {}).then(() => null, error => error.code);
        await guarded(closed);
        const second = Promise.resolve().then(() => client.request("config/read", {})).then(() => null, error => error.code);
        const errors = await guarded(Promise.all([first, second]));
        assert.ok(Array.isArray(errors) && errors.every(Boolean));
        assert.equal(client.pending.size, 0);
      } finally { await client.close(); }
      const state = JSON.parse(fs.readFileSync(path.join(f.dir, "fake-codex-state.json")));
      await guarded(until(() => state.launches.every(entry => !alive(entry.pid))));
      const survivors = state.launches.filter(entry => alive(entry.pid));
      for (const entry of survivors) await stopOwnedProcessGroup(entry, 50);
      assert.equal(survivors.length, 0);
      if (broker) {
        const session = await withEnv(f.env, () => loadBrokerSession(f.dir));
        const brokerLog = session && fs.existsSync(session.logFile) ? fs.readFileSync(session.logFile, "utf8") : "";
        assert.equal(brokerLog.includes("Unhandled 'error' event"), false);
      }
    }
  });
  await t.test("S3-2: default initialize deadline and exhausted broker budget skips fallback", async st => {
    const f = fixture("w5-initialize-hang");
    let client;
    const realTimeout = globalThis.setTimeout, scheduled = [];
    globalThis.setTimeout = (fn, ms, ...args) => {
      if (ms >= 59000 && ms <= 60000) { scheduled.push(ms); return realTimeout(fn, 200, ...args); }
      return realTimeout(fn, ms, ...args);
    };
    let outcome;
    try {
      outcome = await guarded(CodexAppServerClient.connect(f.dir, { env: f.env, disableBroker: true, onClient: value => { client = value; } }).then(() => ({ connected: true }), error => ({ code: error.code })));
    } finally { globalThis.setTimeout = realTimeout; await client?.close(); }
    assert.deepEqual(outcome, { code: "ETIMEDOUT" });
    assert.equal(scheduled.length, 1);
    assert.equal(client.pending.size, 0); assert.equal(alive(client.proc.pid), false);

    const startup = fixture("w5-initialize-hang"), candidates = [];
    const stateFile = path.join(startup.dir, "fake-codex-state.json");
    const launched = () => {
      try { return JSON.parse(fs.readFileSync(stateFile, "utf8")).launches?.length > 0; } catch { return false; }
    };
    const realNow = Date.now;
    const nowMock = st.mock.method(Date, "now", () => launched() ? realNow() + 60_000 : realNow());
    let startupResult;
    try {
      startupResult = await guarded(CodexAppServerClient.connect(startup.dir, { env: startup.env, connectTimeoutMs: 30_000, onClient: value => candidates.push(value) }).then(() => null, error => error.code));
    } finally { nowMock.mock.restore(); for (const candidate of candidates) await candidate.close(); }
    assert.equal(startupResult, "ETIMEDOUT");
    assert.equal(candidates.length, 0, "an exhausted broker startup budget cannot spawn the direct fallback");
    const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    assert.ok(state.launches.length > 0);
    assert.ok(state.launches.every(entry => !alive(entry.pid)));
  });
  await t.test("S3-6: stderr retains a bounded UTF-8 tail and still detects warnings", async st => {
    const dir = makeTempDir("stderr-unit-"), events = [];
    const fakeChild = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      pid: undefined, exitCode: 0, signalCode: null, kill() {}
    });
    fakeChild.stdin.setEncoding("utf8");
    let buffer = "";
    fakeChild.stdin.on("data", chunk => {
      buffer += chunk;
      for (let at; (at = buffer.indexOf("\n")) >= 0;) {
        const msg = JSON.parse(buffer.slice(0, at)); buffer = buffer.slice(at + 1);
        if (msg.method === "initialize") fakeChild.stdout.write(`${JSON.stringify({ id: msg.id, result: {} })}\n`);
      }
    });
    st.mock.method(childProcess, "spawn", () => fakeChild);
    syncBuiltinESMExports();
    st.after(() => { st.mock.restoreAll(); syncBuiltinESMExports(); });
    const client = await CodexAppServerClient.connect(dir, {
      env: { ...process.env, CODEX_COMPANION_HOME: path.join(dir, "home") },
      disableBroker: true,
      onRuntimeEvent: event => events.push(event)
    });
    try {
      const multibyte = "é".repeat(16 * 1024);
      for (let i = 0; i < 4; i++) fakeChild.stderr.write(multibyte);
      fakeChild.stderr.write("WebSocket retry fallback to HTTP\nTAIL");
      await new Promise(resolve => setImmediate(resolve));
      assert.ok(Buffer.byteLength(client.stderr) <= 64 * 1024);
      assert.equal(client.stderrTruncated, true);
      assert.equal(client.stderr.endsWith("TAIL"), true);
      assert.equal(client.stderr.includes("\uFFFD"), false);
      assert.ok(events.some(event => event.startupWarning));
      const pending = client.request("config/read", {});
      fakeChild.stdout.end();
      await assert.rejects(pending, error => error.code === "CODEX_TRANSPORT_CLOSED" && error.message.includes(client.stderr.trim()));
    } finally { await client.close(); }
  });
  await t.test("S3-5: outbound writer preserves wire order, idle oversized frames and backpressure bounds", async () => {
    const delivered = [], callbacks = [], failures = [];
    const stream = new Writable({ highWaterMark: 1, write(chunk, _encoding, callback) { delivered.push(JSON.parse(chunk)); callbacks.push(callback); } });
    const writer = createOutboundQueue(stream, error => failures.push(error));
    writer.send({ id: 1, method: "account/read" }); writer.send({ id: "callback", result: {} }); writer.send({ id: 2, method: "config/read" });
    assert.equal(delivered.length, 1);
    for (let i = 0; i < 3; i++) { callbacks.shift()(); await new Promise(resolve => setImmediate(resolve)); }
    assert.deepEqual(delivered.map(message => message.id), [1, "callback", 2]);
    assert.equal(writer.bufferedBytes, 0); assert.deepEqual(failures, []); writer.close(); stream.destroy();

    const large = [], drains = [];
    const slow = new Writable({ highWaterMark: 1, write(chunk, _encoding, callback) { large.push(chunk.length); drains.push(callback); } });
    const bulk = createOutboundQueue(slow, error => failures.push(error));
    bulk.send({ id: 3, result: { text: "x".repeat(33 * 1024 * 1024) } }); bulk.send({ method: "turn/completed", params: {} });
    while (drains.length) { drains.shift()(); await new Promise(resolve => setImmediate(resolve)); }
    assert.equal(large.length, 2); assert.deepEqual(failures, []); bulk.close(); slow.destroy();

    const stalled = new Writable({ highWaterMark: 1, write(_chunk, _encoding, _callback) {} });
    const overflow = [], capped = createOutboundQueue(stalled, error => overflow.push(error));
    const frame = { method: "fixture/fill", params: { text: "x".repeat(65536) } };
    let peak = 0;
    for (let i = 0; i < 640 && !overflow.length; i++) {
      capped.send(frame);
      peak = Math.max(peak, capped.bufferedBytes);
    }
    assert.ok(peak <= MAX_OUTBOUND_BYTES);
    assert.equal(overflow.length, 1);
    assert.equal(overflow[0].code, "CODEX_TRANSPORT_BACKPRESSURE");
    assert.equal(overflow[0].maxBytes, MAX_OUTBOUND_BYTES);
    capped.close(); stalled.destroy();
  });
  await t.test("S3-5: overflowing one broker consumer preserves the broker and other peers", async () => {
    const f = fixture("transport-slow-peer"), broker = await readyBroker(f.dir, f.env);
    const client = await CodexAppServerClient.connect(f.dir, { env: f.env, brokerEndpoint: broker.endpoint });
    let peer;
    try {
      client.socket.pause();
      const pending = client.request("account/read", {}).catch(() => {});
      await guarded(until(() => fs.readFileSync(broker.logFile, "utf8").includes("CODEX_TRANSPORT_BACKPRESSURE")));
      const logged = fs.readFileSync(broker.logFile, "utf8").split("\n").filter(line => line.startsWith("{")).map(line => JSON.parse(line));
      assert.ok(logged.some(event => event.event === "transport_error" && event.code === "CODEX_TRANSPORT_BACKPRESSURE" && event.bufferedBytes <= MAX_OUTBOUND_BYTES));
      peer = await CodexAppServerClient.connect(f.dir, { env: f.env, brokerEndpoint: broker.endpoint });
      assert.equal(peer.transport, "broker");
      assert.ok((await peer.request("initialize", {})).codexCompanionHome);
      assert.equal(alive(broker.pid), true);
      const response = await guarded((async () => {
        for (;;) {
          try { return await peer.request("config/read", {}); }
          catch (error) { if (error.rpcCode !== BROKER_BUSY_RPC_CODE) throw error; await delay(10); }
        }
      })());
      assert.deepEqual(response.config, { model_provider: "openai" });
      client.socket.resume(); await pending;
    } finally { await client.close(); await peer?.close(); broker.close(); }
  });
});

test("ensureBrokerSession honors connectDeadline beyond 2s", async t => {
  const dir = makeTempDir("br-deadline-");
  const env = { ...process.env, CODEX_COMPANION_HOME: path.join(dir, "home"), CLAUDE_PLUGIN_DATA: path.join(dir, "data") };
  const start = 1_700_000_000_000;
  let now = start;
  t.mock.method(Date, "now", () => now);
  t.mock.method(childProcess, "spawnSync", () => ({ status: 0, stdout: `${process.pid}\n`, stderr: "" }));
  t.mock.method(net, "createConnection", () => {
    const socket = Object.assign(new EventEmitter(), { destroy() {} });
    queueMicrotask(() => {
      if (now < start + 2500) { now += 600; socket.emit("error", Object.assign(new Error("ENOENT"), { code: "ENOENT" })); }
      else socket.emit("connect");
    });
    return socket;
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });

  const session = await withEnv(env, () => ensureBrokerSession(dir, { env, connectDeadline: start + 10_000 }));
  assert.ok(session, "broker ready after 2.5s must succeed within a 10s connectDeadline");
  assert.ok(now >= start + 2500);
  assert.equal(session.pid, process.pid);
  t.after(() => teardownBrokerSession({ ...session, pid: null }));

  now = start;
  assert.equal(await waitForBrokerEndpoint(`unix:${path.join(dir, "default.sock")}`), false,
    "default 2s timeout stops before 2.5s");
  assert.ok(now < start + 2500);
});

test("ensureBrokerSession returns promptly when the broker child exits immediately", async t => {
  if (!await requireLocalSockets(t)) return;
  const f = fixture(), crashDir = makeTempDir("br-crash-"), crashBroker = path.join(crashDir, "crash-broker.mjs");
  const pidFile = path.join(crashDir, "crashed.pid");
  fs.writeFileSync(crashBroker, `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); process.exit(1);`);
  const session = await withEnv(f.env, () => ensureBrokerSession(crashDir, { scriptPath: crashBroker, env: f.env, connectDeadline: Date.now() + 30_000 }));
  assert.equal(session, null);
  assert.equal(alive(Number(fs.readFileSync(pidFile, "utf8"))), false, "fixture broker exited");
  assert.equal(fs.existsSync(path.join(resolveStateDir(crashDir, f.env), "broker.json")), false);

  const connect = net.createConnection;
  const connections = t.mock.method(net, "createConnection", function(...args) { return connect.apply(this, args); });
  const missing = `unix:${path.join(crashDir, "never.sock")}`;
  for (const event of ["exit", "error"]) {
    const child = new EventEmitter(), pollsBefore = connections.mock.callCount();
    const pending = waitForBrokerEndpoint(missing, 10000, { child });
    child.emit(event, event === "error" ? new Error("spawn failed") : 1);
    assert.equal(await Promise.race([pending, new Promise(resolve => setImmediate(() => resolve("next turn")))]),
      false, `waitForBrokerEndpoint must settle on ${event} before the next event-loop turn`);
    assert.equal(connections.mock.callCount(), pollsBefore + 1, "no retry after the child event");
  }
});

async function brokerWithScript(t, script, idleSec = "60") {
  const f = fixture("review-ok", { mutable: true });
  f.env.CODEX_COMPANION_BROKER_IDLE_SEC = idleSec;
  const binary = path.join(f.dir, "codex"), marker = "    switch (message.method) {";
  const source = fs.readFileSync(binary, "utf8");
  assert.ok(source.includes(marker));
  fs.writeFileSync(binary, source.replace(marker, () => script + "\n" + marker));
  const session = await ensureBrokerSession(f.dir, { env: f.env, timeoutMs: 20000 });
  assert.ok(session);
  t.after(() => sendBrokerShutdown(session.endpoint));
  const connect = async () => {
    const c = await CodexAppServerClient.connect(f.dir, { env: f.env, brokerEndpoint: session.endpoint });
    assert.equal(c.transport, "broker");
    t.after(() => c.close());
    return c;
  };
  return { ...f, session, connect, owner: await connect() };
}

test("stale completions preserve the current stream and terminal replies release ownership", async t => {
  if (!await requireLocalSockets(t)) return;
  const f = await brokerWithScript(t, `
    if (message.method === "turn/start") {
      const { id, status } = message.params;
      send({ id: message.id, result: { turn: buildTurn(id, status) } });
      if (id === "current") {
        const gate = setInterval(() => {
          if (!fs.existsSync(STATE_PATH + ".release")) return;
          clearInterval(gate);
          for (const turnId of ["previous", "current"]) {
            send({ method: "turn/completed", params: { threadId: "root", turn: buildTurn(turnId, "completed") } });
          }
        }, 10);
      }
      return;
    }`);
  const peer = await f.connect();
  await f.owner.request("turn/start", { threadId: "root", id: "previous", status: "completed" });
  assert.ok((await peer.request("account/read", {})).account);
  const delivered = [];
  peer.setNotificationHandler(m => delivered.push(m.params.turn.id));
  await peer.request("turn/start", { threadId: "root", id: "current", status: "inProgress" });
  fs.writeFileSync(path.join(f.dir, "fake-codex-state.json.release"), "");
  await waitForCondition(() => delivered.includes("current"), "current completion", 15000);
  assert.ok((await f.owner.request("account/read", {})).account);
});

test("background terminal cleanup precedes successor admission after owner disconnect with hung interrupt", async t => {
  if (!await requireLocalSockets(t)) return;
  const f = await brokerWithScript(t, `
    if (message.method === "turn/start") {
      send({ id: message.id, result: { turn: buildTurn(message.params.id) } });
      return;
    }
    if (message.method === "turn/interrupt") return;
    if (message.method === "thread/backgroundTerminals/clean") {
      send({ method: "turn/completed", params: { threadId: message.params.threadId, turn: buildTurn("first", "interrupted") } });
      fs.writeFileSync(STATE_PATH + ".cleaning", "");
      const timer = setInterval(() => {
        if (!fs.existsSync(STATE_PATH + ".release")) return;
        clearInterval(timer); send({ id: message.id, result: {} });
      }, 10);
      return;
    }`);
  const peer = await f.connect(), file = path.join(f.dir, "fake-codex-state.json");
  await f.owner.request("turn/start", { threadId: "root", id: "first" });
  await f.owner.close();
  await waitForCondition(() => fs.existsSync(file + ".cleaning"), "cleanup dispatch", 15000);
  const successor = () => peer.request("turn/start", { threadId: "root", id: "second" });
  await assert.rejects(successor(), { rpcCode: -32001 });
  await delay(3100);
  await assert.rejects(successor(), { rpcCode: -32001 }, "caller timeout cannot release an unsettled cleanup");
  fs.writeFileSync(file + ".release", "");
  await waitForCondition(async () => {
    try { return (await successor()).turn.id === "second"; }
    catch (err) { if (err.rpcCode !== -32001) throw err; return false; }
  }, "successor after cleanup", 15000);
  const requests = fs.readFileSync(file + ".requests.jsonl", "utf8").trim().split("\n").map(JSON.parse);
  assert.deepEqual(requests.filter(r => ["turn/interrupt", "thread/backgroundTerminals/clean"].includes(r.method))
    .map(({ method, params }) => [method, params]), [
    ["turn/interrupt", { threadId: "root", turnId: "first" }], ["thread/backgroundTerminals/clean", { threadId: "root" }]
  ]);
});

test("silent and erroring saved endpoints remain owned and leave time for private startup", async t => {
  if (!await requireLocalSockets(t)) return;
  for (const silent of [false, true]) {
    const f = fixture(), requests = [];
    const close = await serve(f, (socket, message) => {
      requests.push(message.method);
      if (!silent) socket.write(JSON.stringify({ id: message.id, error: { code: -32603, message: "fixture handshake error" } }) + "\n");
    });
    t.after(close);
    const fakeChild = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      pid: undefined, exitCode: 0, signalCode: null, kill() {}
    });
    fakeChild.stdin.setEncoding("utf8");
    let buf = "";
    fakeChild.stdin.on("data", chunk => {
      buf += chunk;
      for (let at; (at = buf.indexOf("\n")) >= 0;) {
        const msg = JSON.parse(buf.slice(0, at)); buf = buf.slice(at + 1);
        if (msg.method === "initialize") fakeChild.stdout.write(`${JSON.stringify({ id: msg.id, result: {} })}\n`);
      }
    });
    const spawnMock = t.mock.method(childProcess, "spawn", () => fakeChild);
    syncBuiltinESMExports();
    try {
      saveBrokerSession(f.dir, { endpoint: f.endpoint });
      const c = await CodexAppServerClient.connect(f.dir, { env: f.env, connectTimeoutMs: 4000 });
      try {
        assert.equal(c.transport, "direct");
        assert.deepEqual(loadBrokerSession(f.dir), { endpoint: f.endpoint });
        assert.deepEqual(requests, ["initialize"]);
      } finally { await c.close(); }
    } finally { spawnMock.mock.restore(); syncBuiltinESMExports(); }
  }
});

test("repeated busy peers cannot extend retirement of an abandoned pending request", async t => {
  if (!await requireLocalSockets(t)) return;
  const f = await brokerWithScript(t, `
    if (message.method === "fixture/pending") {
      fs.writeFileSync(STATE_PATH + ".pending", "");
      return;
    }`, "1");
  f.owner.request("fixture/pending", {}).catch(() => {});
  await waitForCondition(() => fs.existsSync(path.join(f.dir, "fake-codex-state.json.pending")), "pending request", 15000);
  await f.owner.close();
  const socketPath = parseBrokerEndpoint(f.session.endpoint).path;
  for (const deadline = Date.now() + 15000; Date.now() < deadline && alive(f.session.pid);) {
    await new Promise((resolve, reject) => {
      const socket = net.createConnection(socketPath);
      socket.setEncoding("utf8");
      socket.once("connect", () => socket.write('{"id":1,"method":"account/read","params":{}}\n'));
      socket.on("data", createJsonLineReader(line => {
        try { assert.equal(JSON.parse(line).error.code, -32001); } catch (err) { reject(err); }
        socket.destroy();
      }));
      socket.on("error", err => { if (!["ECONNRESET", "ECONNREFUSED", "ENOENT"].includes(err.code)) reject(err); });
      socket.once("close", resolve);
    });
    await delay(80);
  }
  assert.equal(alive(f.session.pid), false);
});

test("broker restart honors the publication lock and removes only the retired generation's files", async t => {
  if (!await requireLocalSockets(t)) return;
  const f = fixture();
  const identity = { codexCompanionRuntime: resolveCodexRuntimeIdentity(f.env), codexCompanionHome: resolveIsolatedCodexHome(f.env),
    codexCompanionBrokerControls: ["shutdownIfIdle"] };
  const close = await serve(f, (socket, m) => {
    socket.write(JSON.stringify({ id: m.id, result: m.method === "initialize" ? identity : { shutdown: true } }) + "\n");
  });
  t.after(close);
  const sessionDir = path.join(f.dir, "retired");
  fs.mkdirSync(sessionDir);
  const session = { endpoint: f.endpoint, sessionDir, logFile: path.join(sessionDir, "broker.log"), pidFile: path.join(sessionDir, "broker.pid") };
  for (const file of [session.logFile, session.pidFile]) fs.writeFileSync(file, "");
  saveBrokerSession(f.dir, session);
  const lockDir = path.join(identity.codexCompanionHome, "duet", "broker-spawn");
  fs.mkdirSync(lockDir, { recursive: true });
  const release = tryAcquirePidLock(path.join(lockDir, path.basename(resolveStateDir(f.dir)) + ".lock"));
  assert.ok(release);
  try {
    const refused = await restartBrokerRuntime(f.dir, { env: f.env, timeoutMs: 70 });
    assert.equal(refused.status, "refused");
    assert.deepEqual(loadBrokerSession(f.dir), session);
    const racing = restartBrokerRuntime(f.dir, { env: f.env });
    const replacement = { endpoint: "replacement", pid: 42 };
    saveBrokerSession(f.dir, replacement);
    release();
    assert.equal((await racing).status, "refused");
    assert.deepEqual(loadBrokerSession(f.dir), replacement);
    saveBrokerSession(f.dir, session);
  } finally { release(); }
  const retired = await restartBrokerRuntime(f.dir, { env: f.env });
  assert.equal(retired.status, "retired");
  assert.equal(loadBrokerSession(f.dir), null);
  assert.equal(fs.existsSync(sessionDir), false);
});
