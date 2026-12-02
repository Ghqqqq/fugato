import "./test-environment.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import net from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { makeTempDir, waitForCondition } from "./helpers.mjs";
import { installFakeCodex, buildEnv } from "./fake-codex-fixture.mjs";
import { CodexAppServerClient, createJsonLineReader } from "../plugins/codex/scripts/lib/app-server.mjs";
import { runAppServerTurn, runAppServerReview, importExternalAgentSession } from "../plugins/codex/scripts/lib/codex.mjs";
import { ensureBrokerSession, loadBrokerSession, restartBrokerRuntime, saveBrokerSession, sendBrokerShutdown } from "../plugins/codex/scripts/lib/broker-lifecycle.mjs";
import { createBrokerEndpoint, parseBrokerEndpoint } from "../plugins/codex/scripts/lib/broker-endpoint.mjs";
import { resolveCodexRuntimeIdentity, resolveIsolatedCodexHome } from "../plugins/codex/scripts/lib/codex-home.mjs";
import { resolveStateDir, writeJobFile, tryAcquirePidLock } from "../plugins/codex/scripts/lib/state.mjs";
import { JobRuntime } from "../plugins/codex/scripts/lib/job-runtime.mjs";
import { newJobBudget } from "../plugins/codex/scripts/lib/job-budget.mjs";

const turn = (id = "one", status = "inProgress", items = []) => ({ id, status, items, error: null });
const end = (threadId = "root", id = "one", items = []) => ({
  method: "turn/completed", params: { threadId, turn: turn(id, "completed", items) }
});
const start = (threadId, id) => ({ method: "turn/started", params: { threadId, turn: turn(id) } });
const child = (id, parentThreadId) => ({ method: "thread/started", params: { thread: { id, parentThreadId } } });
const item = (threadId, turnId, item) => ({ method: "item/completed", params: { threadId, turnId, item } });
const command = id => ({ id, type: "commandExecution", command: "echo fixture", exitCode: 0 });
const answer = (text, id = "answer") => ({ type: "agentMessage", id, phase: "final_answer", text });

function fixture() {
  const dir = makeTempDir("g2-");
  installFakeCodex(dir, "review-ok", { mutable: true });
  return { dir, env: buildEnv(dir) };
}

// Exercise the public task/review methods with controllable wire ordering.
function capture(t, handler) {
  const f = fixture();
  const previous = process.env.CODEX_COMPANION_BIN;
  process.env.CODEX_COMPANION_BIN = path.join(f.dir, "codex");
  t.after(() => {
    if (previous === undefined) delete process.env.CODEX_COMPANION_BIN;
    else process.env.CODEX_COMPANION_BIN = previous;
  });
  const client = {
    serverRequestPolicy: {}, transport: "direct", stderr: "", exitPromise: new Promise(() => {}),
    setNotificationHandler(fn) { this.notificationHandler = fn; },
    setServerRequestContext(threadId, turnId) { this.serverRequestPolicy = { threadId, turnId }; },
    notify(message) { this.notificationHandler?.(message); },
    async close() {},
    async request(method, params, options) {
      const value = await handler(this, method, params, options);
      if (value !== undefined) return value;
      if (["thread/start", "thread/resume"].includes(method)) return { thread: { id: "root" }, sandbox: { type: "readOnly" } };
      if (method === "turn/start") return { turn: turn() };
      throw new Error("Unexpected fixture method " + method);
    }
  };
  t.mock.method(CodexAppServerClient, "connect", async () => client);
  return { ...f, client, run: options => runAppServerTurn(f.dir, { prompt: "fixture", ...options }) };
}

test("CODEX-1 capture admits child starts by parentage and renames only known threads", async t => {
  const f = capture(t, (c, method) => {
    if (method !== "turn/start") return;
    c.notify(child("early", "root"));
    c.notify(item("early", "a", command("early")));
    setImmediate(() => {
      c.notify(child("other", "outside"));
      c.notify({ method: "thread/name/updated", params: { threadId: "unseen", threadName: "name" } });
      c.notify(item("other", "b", command("other")));
      c.notify(item("unseen", "b", command("unseen")));
      c.notify(child("nested", "early"));
      c.notify(item("nested", "c", command("nested")));
      c.notify(item("root", "one", { type: "collabAgentToolCall", id: "call", receiverThreadIds: ["receiver"], status: "completed" }));
      c.notify(item("receiver", "d", command("receiver")));
      c.notify(end());
    });
  });
  assert.deepEqual((await f.run()).commandExecutions.map(i => i.id), ["early", "nested", "receiver"]);
});

test("CODEX-6 capture follows successive child turns and rejects retired events", async t => {
  const f = capture(t, (c, method) => {
    if (method === "thread/read") return { thread: { id: "root", turns: [turn()] } };
    if (method !== "turn/start") return;
    setImmediate(() => {
      c.notify(child("child", "root"));
      c.notify(start("child", "first"));
      c.notify(end("child", "first"));
      c.notify(start("child", "second"));
      c.notify(end("child", "first"));
      c.notify(start("child", "first"));
      c.notify(item("root", "one", answer("done")));
      c.notify(item("child", "first", command("late")));
      c.notify(item("child", "second", command("followup")));
      setTimeout(() => { c.notify(end("child", "second")); c.notify(end()); }, 400);
    });
  });
  const result = await f.run();
  assert.equal(result.turnEnded, true);
  assert.deepEqual(result.commandExecutions.map(i => i.id), ["followup"]);
});

test("CODEX-5 exact terminal snapshots fill missing text, items and errors", async t => {
  let scenario = "snapshot";
  const f = capture(t, (c, method) => {
    if (method !== "turn/start") return;
    if (scenario === "failed") return { turn: { ...turn("one", "failed"), error: { message: "terminal cause" } } };
    c.notify(item("root", "one", command("seen")));
    c.notify(item("root", "one", answer("")));
    if (scenario === "stream") c.notify(item("root", "one", answer("streamed")));
    c.notify(end("root", "one", [command("seen"), command("missed"), answer("snapshot")]));
  });
  const result = await f.run();
  assert.equal(result.finalMessage, "snapshot");
  assert.deepEqual(result.commandExecutions.map(i => i.id), ["seen", "missed"]);
  scenario = "stream";
  assert.equal((await f.run()).finalMessage, "streamed");
  scenario = "failed";
  assert.equal((await f.run()).error.message, "terminal cause");
});

test("CODEX-7 bounded naming and admission reads distinguish unsupported RPCs and release admission", async t => {
  let scenario = "unsupported", failRead = false, submissions = 0;
  const f = capture(t, (c, method, params, options) => {
    if (method === "thread/name/set") {
      assert.ok(options?.timeoutMs > 0);
      if (scenario === "unsupported") throw Object.assign(new Error("Method not found"), { rpcCode: -32601 });
      if (scenario === "legacy") throw Object.assign(new Error("unknown variant `thread/name/set`"), { rpcCode: -32600 });
      throw Object.assign(new Error("internal unknown method while storing name"), { rpcCode: -32603 });
    }
    if (method === "thread/read") {
      assert.ok(options?.timeoutMs > 0);
      if (failRead) throw Object.assign(new Error("timed out"), { code: "ETIMEDOUT" });
      return { thread: { id: "root", turns: [] } };
    }
    if (method === "turn/start") { submissions++; return { turn: turn("one", "completed") }; }
  });
  for (scenario of ["unsupported", "legacy"]) assert.equal((await f.run({ threadName: "test" })).turnEnded, true);
  scenario = "internal";
  await assert.rejects(f.run({ threadName: "test" }), /internal unknown method/);
  failRead = true;
  await assert.rejects(f.run({ resumeThreadId: "root" }), { code: "ETIMEDOUT" });
  failRead = false;
  assert.equal((await f.run({ resumeThreadId: "root" })).turnEnded, true);
  assert.equal(submissions, 3);
});

test("CODEX-13 completed native review item triggers a bounded exact review-turn read", async t => {
  let read;
  const f = capture(t, (c, method, params, options) => {
    if (method === "review/start") {
      c.notify(item("review", "one", { type: "exitedReviewMode", id: "review-item", review: "review result" }));
      const timer = setTimeout(() => c.notify(end("review")), 1000);
      t.after(() => clearTimeout(timer));
      return { reviewThreadId: "review", turn: turn() };
    }
    if (method === "thread/read") {
      read = { params, options };
      return { thread: { id: "review", turns: [turn("different"), turn("one", "completed")] } };
    }
  });
  const result = await runAppServerReview(f.dir, { delivery: "detached", target: { type: "uncommittedChanges" } });
  assert.equal(result.inferredCompletion, true);
  assert.deepEqual(read.params, { threadId: "review", includeTurns: true });
  assert.ok(read.options.timeoutMs > 0);
  assert.equal(result.reviewText, "review result");
  assert.equal(result.turnEnded, true);
});

test("RUNTIME-6 a regressing counter preserves the original total-token enforcement baseline", async t => {
  const f = capture(t, (c, method) => {
    if (method !== "turn/start") return;
    for (const [tokens, cached] of [[1060, 30], [1030, 10], [1260, 50]]) {
      const total = { totalTokens: tokens, inputTokens: tokens, cachedInputTokens: cached, outputTokens: 0, reasoningOutputTokens: 0 };
      c.notify({ method: "thread/tokenUsage/updated", params: { threadId: "root", turnId: "one",
        tokenUsage: { total, last: { ...total, inputTokens: 60, totalTokens: 60 } } } });
    }
    c.notify(end());
  });
  const id = "budget-g2";
  writeJobFile(f.dir, id, { id, status: "running", ownerAttached: true, leaseExpiresAt: Date.now() + 180000, threadId: "root", turnId: "one", budget: newJobBudget(null, 100) });
  const runtime = new JobRuntime(f.dir, id);
  t.after(() => runtime.close());
  const result = await f.run();
  assert.equal(result.usage, undefined);
  assert.equal(runtime.reason, "budget_exceeded:max_tokens");
  assert.equal(runtime.budgetTokens, 260);
});

test("CODEX-12 acknowledged import rejects promptly with its runtime exit cause", async t => {
  const loss = new Error("fixture transport loss");
  const f = capture(t, (c, method) => {
    if (method !== "externalAgentConfig/import") return;
    c.exitError = loss;
    c.exitPromise = Promise.resolve();
    const timer = setTimeout(() => c.notify({ method: "externalAgentConfig/import/completed", params: { importId: "i", itemTypeResults: [] } }), 700);
    t.after(() => clearTimeout(timer));
    return { importId: "i" };
  });
  const config = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = path.join(f.dir, "config");
  t.after(() => { if (config === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = config; });
  const source = path.join(process.env.CLAUDE_CONFIG_DIR, "projects", "repo", "source.jsonl");
  fs.mkdirSync(path.dirname(source), { recursive: true });
  fs.writeFileSync(source, JSON.stringify({ type: "user", cwd: f.dir, message: { role: "user", content: "fixture" } }) + "\n");
  await assert.rejects(importExternalAgentSession(f.dir, { sourcePath: source, explicitSource: true }), err => err === loss);
});

test("CODEX-3 failed JSONL stops dispatch within the same chunk in wire order", async t => {
  for (const failureFirst of [true, false]) {
    const f = fixture(), c = await CodexAppServerClient.connect(f.dir, { env: f.env, disableBroker: true });
    t.after(() => c.close());
    const messages = [];
    c.setNotificationHandler(m => messages.push(m));
    const record = JSON.stringify(end());
    c.handleChunk(failureFirst ? "broken\n" + record + "\n" : record + "\nbroken\n");
    assert.match(c.exitError.message, /Failed to parse/);
    assert.deepEqual(messages, failureFirst ? [] : [end()]);
  }
});

test("CODEX-11 direct exit drains responses and bounds an inherited open stdout pipe", async t => {
  for (const drains of [true, false]) {
    const f = fixture(), c = await CodexAppServerClient.connect(f.dir, { env: f.env, disableBroker: true });
    t.after(() => c.close());
    t.mock.method(c, "sendMessage", () => {});
    const id = c.nextId;
    const pending = c.request("account/read", {});
    pending.catch(() => {});
    c.proc.emit("exit", 0, null);
    assert.throws(() => c.request("account/read", {}), /closed/);
    if (drains) {
      c.proc.stdout.emit("data", JSON.stringify({ id, result: { drained: true } }) + "\n");
      c.proc.stdout.emit("end");
      assert.deepEqual(await pending, { drained: true });
    } else {
      await assert.rejects(pending, /closed/);
    }
    await c.close();
  }
});

test("CODEX-14 PERF-11 JSONL scans each chunk once and bounds unfinished frames in bytes", () => {
  const lines = [], part = "x".repeat(32 * 1024);
  const read = createJsonLineReader(line => lines.push(line));
  let scanned = 0;
  const indexOf = String.prototype.indexOf;
  try {
    String.prototype.indexOf = function(search, start = 0) {
      if (search === "\n") scanned += this.length - start;
      return indexOf.call(this, search, start);
    };
    for (let i = 0; i < 32; i++) read(part);
    read("\n");
  } finally { String.prototype.indexOf = indexOf; }
  assert.deepEqual(lines, [part.repeat(32)]);
  assert.ok(scanned <= part.length * 32 + 1, "newline search must scan only newly arrived data");
  read(Buffer.from("buffer input\n"));
  assert.equal(lines[1], "buffer input");
  const multibyte = "é".repeat(512 * 1024);
  assert.throws(() => { for (let i = 0; i < 129; i++) read(multibyte); }, { code: "CODEX_FRAME_TOO_LARGE" });
  read('ignored\n');
  assert.equal(lines.length, 2);
});

async function broker(t, script, idleSec = "60") {
  const f = fixture();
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

test("CODEX-2 stale completions preserve the current stream and terminal replies release ownership", async t => {
  const f = await broker(t, `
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
  await waitForCondition(() => delivered.includes("current"), "current completion", 3000);
  assert.ok((await f.owner.request("account/read", {})).account);
});

for (const ownerLost of [false, true]) {
  test("CODEX-4 cleanup precedes successor admission with a hung interrupt and " + (ownerLost ? "disconnected" : "live") + " owner", async t => {
    const f = await broker(t, `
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
    let cleanup;
    if (ownerLost) await f.owner.close();
    else {
      f.owner.request("turn/interrupt", { threadId: "root", turnId: "first" }).catch(() => {});
      cleanup = f.owner.request("thread/backgroundTerminals/clean", { threadId: "root" });
      cleanup.catch(() => {});
    }
    await waitForCondition(() => fs.existsSync(file + ".cleaning"), "cleanup dispatch", 3000);
    const successor = () => peer.request("turn/start", { threadId: "root", id: "second" });
    await assert.rejects(successor(), { rpcCode: -32001 });
    if (ownerLost) {
      await delay(3100);
      await assert.rejects(successor(), { rpcCode: -32001 }, "caller timeout cannot release an unsettled cleanup");
    }
    fs.writeFileSync(file + ".release", "");
    await cleanup;
    await waitForCondition(async () => {
      try { return (await successor()).turn.id === "second"; }
      catch (err) { if (err.rpcCode !== -32001) throw err; return false; }
    }, "successor after cleanup", 3000);
    const requests = fs.readFileSync(file + ".requests.jsonl", "utf8").trim().split("\n").map(JSON.parse);
    assert.deepEqual(requests.filter(r => ["turn/interrupt", "thread/backgroundTerminals/clean"].includes(r.method))
      .map(({ method, params }) => [method, params]), [
      ["turn/interrupt", { threadId: "root", turnId: "first" }], ["thread/backgroundTerminals/clean", { threadId: "root" }]
    ]);
  });
}

async function listener(t, f, onMessage) {
  const endpoint = createBrokerEndpoint(f.dir);
  const socketPath = parseBrokerEndpoint(endpoint).path;
  const connections = new Set();
  const server = net.createServer(socket => {
    connections.add(socket);
    socket.on("close", () => connections.delete(socket));
    socket.on("error", () => {});
    socket.setEncoding("utf8");
    socket.on("data", createJsonLineReader(line => onMessage(socket, JSON.parse(line))));
  });
  await new Promise((resolve, reject) => { server.on("error", reject); server.listen(socketPath, resolve); });
  t.after(async () => { for (const socket of connections) socket.destroy(); await new Promise(resolve => server.close(resolve)); });
  return endpoint;
}

test("CODEX-8 silent and erroring saved endpoints remain owned and leave time for private startup", async t => {
  for (const silent of [false, true]) {
    const f = fixture(), requests = [];
    const endpoint = await listener(t, f, (socket, message) => {
      requests.push(message.method);
      if (!silent) socket.write(JSON.stringify({ id: message.id, error: { code: -32603, message: "fixture handshake error" } }) + "\n");
    });
    saveBrokerSession(f.dir, { endpoint });
    const c = await CodexAppServerClient.connect(f.dir, { env: f.env, connectTimeoutMs: 3000 });
    try {
      assert.equal(c.transport, "direct");
      assert.deepEqual(loadBrokerSession(f.dir), { endpoint });
      assert.deepEqual(requests, ["initialize"]);
    } finally { await c.close(); }
  }
});

test("CODEX-9 repeated busy peers cannot extend retirement of an abandoned pending request", async t => {
  const f = await broker(t, `
    if (message.method === "fixture/pending") {
      fs.writeFileSync(STATE_PATH + ".pending", "");
      return;
    }`, "1");
  f.owner.request("fixture/pending", {}).catch(() => {});
  await waitForCondition(() => fs.existsSync(path.join(f.dir, "fake-codex-state.json.pending")));
  await f.owner.close();
  const socketPath = parseBrokerEndpoint(f.session.endpoint).path;
  const alive = () => {
    try { process.kill(f.session.pid, 0); return true; }
    catch (err) { if (err.code !== "ESRCH") throw err; return false; }
  };
  for (const deadline = Date.now() + 3000; Date.now() < deadline && alive();) {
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
  assert.equal(alive(), false);
});

test("CODEX-10 restart honors the publication lock and removes only the retired generation's files", async t => {
  const f = fixture();
  const identity = { codexCompanionRuntime: resolveCodexRuntimeIdentity(f.env), codexCompanionHome: resolveIsolatedCodexHome(f.env),
    codexCompanionBrokerControls: ["shutdownIfIdle"] };
  const endpoint = await listener(t, f, (socket, m) => {
    socket.write(JSON.stringify({ id: m.id, result: m.method === "initialize" ? identity : { shutdown: true } }) + "\n");
  });
  const sessionDir = path.join(f.dir, "retired");
  fs.mkdirSync(sessionDir);
  const session = { endpoint, sessionDir, logFile: path.join(sessionDir, "broker.log"), pidFile: path.join(sessionDir, "broker.pid") };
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
