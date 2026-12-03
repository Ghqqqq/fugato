import "./test-environment.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { PassThrough } from "node:stream";
import { makeTempDir } from "./helpers.mjs";
import { installFakeCodex } from "./fake-codex-fixture.mjs";
import { CodexAppServerClient, createJsonLineReader } from "../plugins/codex/scripts/lib/app-server.mjs";
import { runAppServerTurn, runAppServerReview, importExternalAgentSession } from "../plugins/codex/scripts/lib/codex.mjs";

const turn = (id = "one", status = "inProgress", items = []) => ({ id, status, items, error: null });
const end = (threadId = "root", id = "one", items = []) => ({
  method: "turn/completed", params: { threadId, turn: turn(id, "completed", items) }
});
const start = (threadId, id) => ({ method: "turn/started", params: { threadId, turn: turn(id) } });
const child = (id, parentThreadId) => ({ method: "thread/started", params: { thread: { id, parentThreadId } } });
const item = (threadId, turnId, payload) => ({ method: "item/completed", params: { threadId, turnId, item: payload } });
const command = id => ({ id, type: "commandExecution", command: "echo fixture", exitCode: 0 });
const answer = (text, id = "answer") => ({ type: "agentMessage", id, phase: "final_answer", text });

function capture(t, handler) {
  const dir = makeTempDir("codex-client-");
  installFakeCodex(dir, "review-ok");
  const previous = process.env.CODEX_COMPANION_BIN;
  process.env.CODEX_COMPANION_BIN = path.join(dir, "codex");
  t.after(() => {
    if (previous === undefined) delete process.env.CODEX_COMPANION_BIN;
    else process.env.CODEX_COMPANION_BIN = previous;
    fs.rmSync(dir, { recursive: true, force: true });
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
  return { dir, client, run: options => runAppServerTurn(dir, { prompt: "fixture", ...options }) };
}

async function connectStubDirectClient(t) {
  const dir = makeTempDir("codex-direct-");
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
  t.mock.method(childProcess, "spawn", () => fakeChild);
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); fs.rmSync(dir, { recursive: true, force: true }); });
  const client = await CodexAppServerClient.connect(dir, {
    env: { ...process.env, CODEX_COMPANION_HOME: path.join(dir, "home") },
    disableBroker: true
  });
  t.after(() => client.close());
  return { dir, client, fakeChild };
}

test("capture admits child starts by parentage and renames only known threads", async t => {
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

test("capture follows successive child turns and rejects retired events", async t => {
  const realTimeout = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (fn, ms, ...args) => realTimeout(fn, ms === 250 ? 0 : ms, ...args));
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
      setImmediate(() => { c.notify(end("child", "second")); c.notify(end()); });
    });
  });
  const result = await f.run();
  assert.equal(result.turnEnded, true);
  assert.deepEqual(result.commandExecutions.map(i => i.id), ["followup"]);
});

test("exact terminal snapshots fill missing text, items and errors", async t => {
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

test("bounded naming and admission reads distinguish unsupported RPCs and release admission", async t => {
  let scenario = "unsupported", failRead = false, submissions = 0;
  const f = capture(t, (_c, method, _params, options) => {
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

test("completed native review item triggers a bounded exact review-turn read", async t => {
  const realTimeout = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (fn, ms, ...args) => realTimeout(fn, ms === 250 ? 0 : ms, ...args));
  let read;
  const f = capture(t, (c, method, params, options) => {
    if (method === "review/start") {
      c.notify(item("review", "one", { type: "exitedReviewMode", id: "review-item", review: "review result" }));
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

test("acknowledged import rejects promptly with its runtime exit cause", async t => {
  const loss = new Error("fixture transport loss");
  const f = capture(t, (c, method) => {
    if (method !== "externalAgentConfig/import") return;
    c.exitError = loss;
    c.exitPromise = Promise.resolve();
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

test("failed JSONL stops dispatch within the same chunk in wire order", async t => {
  for (const failureFirst of [true, false]) {
    const { client } = await connectStubDirectClient(t);
    const messages = [];
    client.setNotificationHandler(m => messages.push(m));
    const record = JSON.stringify(end());
    client.handleChunk(failureFirst ? "broken\n" + record + "\n" : record + "\nbroken\n");
    assert.match(client.exitError.message, /Failed to parse/);
    assert.deepEqual(messages, failureFirst ? [] : [end()]);
    await client.close();
  }
});

test("direct exit drains responses and bounds an inherited open stdout pipe", async t => {
  const realTimeout = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (fn, ms, ...args) => realTimeout(fn, ms === 500 ? 10 : ms, ...args));
  for (const drains of [true, false]) {
    const { client, fakeChild } = await connectStubDirectClient(t);
    t.mock.method(client, "sendMessage", () => {});
    const id = client.nextId;
    const pending = client.request("account/read", {});
    pending.catch(() => {});
    fakeChild.emit("exit", 0, null);
    assert.throws(() => client.request("account/read", {}), /closed/);
    if (drains) {
      fakeChild.stdout.emit("data", JSON.stringify({ id, result: { drained: true } }) + "\n");
      fakeChild.stdout.emit("end");
      assert.deepEqual(await pending, { drained: true });
    } else {
      await assert.rejects(pending, /closed/);
    }
    await client.close();
  }
});

test("JSONL reader scans each chunk once and bounds unfinished frames in bytes", () => {
  const lines = [], part = "x".repeat(32 * 1024);
  const read = createJsonLineReader(line => lines.push(line));
  let scanned = 0;
  const indexOf = String.prototype.indexOf;
  try {
    String.prototype.indexOf = function(search, startAt = 0) {
      if (search === "\n") scanned += this.length - startAt;
      return indexOf.call(this, search, startAt);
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
  read("ignored\n");
  assert.equal(lines.length, 2);
});
