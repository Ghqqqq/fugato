import "./test-environment.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { AcpClient } from "../plugins/codex/scripts/lib/acp-client.mjs";

function peer(t, script, options = {}) {
  const cwd = fs.mkdtempSync(path.join(process.env.CODEX_COMPANION_TEST_ROOT, "acp-"));
  // AcpClient invokes the executable with the single argument "acp".
  fs.writeFileSync(path.join(cwd, "acp"), `
    const fs = require("node:fs");
    const input = require("node:readline").createInterface({ input: process.stdin });
    const receive = handler => input.on("line", line => handler(JSON.parse(line)));
    const send = (message, done) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n", done);
    ${script}
  `);
  const client = new AcpClient(process.execPath, cwd, { timeoutMs: 10000, ...options });
  t.after(async () => {
    await client.close();
    fs.rmSync(cwd, { recursive: true, force: true });
  });
  return { client, cwd };
}

function memClient({ onRequest = null, onNotification = null } = {}) {
  const sent = [];
  return Object.assign(Object.create(AcpClient.prototype), {
    timeoutMs: 0, onNotification, onRequest, pending: new Map(), serverRequests: new Map(),
    nextId: 1, frameParts: [], frameLength: 0, failure: null, closed: false,
    send(message) { sent.push(message); }, sent
  });
}

test("leader exit drains a buffered response and settles pending requests with inherited stdout", async t => {
  const { client, cwd } = peer(t, `
    receive(({ id, method }) => {
      if (method !== "last") return;
      const child = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"],
        { stdio: ["ignore", "inherit", "ignore"] });
      child.unref();
      fs.writeFileSync("grandchild.pid", String(child.pid));
      send({ id, result: "final frame" }, () => process.exit(7));
    });
  `);
  client.child.stdout.pause();
  client.child.once("exit", () => client.child.stdout.resume());
  const pending = assert.rejects(client.request("unanswered", {}), { code: "ACP_TRANSPORT_CLOSED" });
  assert.equal(await client.request("last", {}), "final frame");
  await pending;
  const grandchildPid = Number(fs.readFileSync(path.join(cwd, "grandchild.pid"), "utf8"));
  assert.doesNotThrow(() => process.kill(grandchildPid, 0), "a descendant holding stdout must not delay failure until EOF");
  assert.deepEqual(await client.close(), { exited: true, treeConfirmed: true, error: null });
});

test("close allows a child to save on EOF and escalates when a child stays alive", async t => {
  const cooperative = peer(t, `
    process.on("SIGTERM", () => process.exit(31));
    input.on("close", () => setTimeout(() => fs.writeFileSync("saved", "on EOF"), 30));
    receive(({ id }) => send({ id, result: "ready" }));
  `);
  await cooperative.client.request("ready", {});
  assert.deepEqual(await cooperative.client.close(), { exited: true, treeConfirmed: true, error: null });
  assert.equal(fs.readFileSync(path.join(cooperative.cwd, "saved"), "utf8"), "on EOF");
  assert.equal(cooperative.client.child.exitCode, 0);

  const stubborn = peer(t, `
    input.on("close", () => fs.writeFileSync("eof", ""));
    process.on("SIGTERM", () => fs.writeFileSync("term", ""));
    setInterval(() => {}, 60000);
    receive(({ id }) => send({ id, result: "ready" }));
  `, { exitGraceMs: 100 });
  await stubborn.client.request("ready", {});
  assert.deepEqual(await stubborn.client.close(), { exited: true, treeConfirmed: true, error: null });
  assert.ok(fs.existsSync(path.join(stubborn.cwd, "eof")));
  if (process.platform !== "win32") {
    assert.ok(fs.existsSync(path.join(stubborn.cwd, "term")));
    assert.equal(stubborn.client.child.signalCode, "SIGKILL");
  }
});

test("close reports an unconfirmed exit without replacing a completed result", async t => {
  const { client } = peer(t, 'receive(({ id }) => send({ id, result: "complete" }));', { exitGraceMs: 10 });
  const result = await client.request("turn", {});
  // Withhold exit notifications from this one ChildProcess until cleanup has
  // returned. The fixture still exits normally and the test ledger is updated.
  const child = client.child, emit = child.emit, withheld = [];
  child.emit = function (event, ...args) {
    if (event === "exit" || event === "close") { withheld.push([event, ...args]); return false; }
    return emit.call(this, event, ...args);
  };
  try {
    const closing = client.close();
    assert.equal(client.close(), closing);
    const { exited, error } = await closing;
    assert.equal(exited, false);
    assert.ok(error instanceof Error);
    assert.equal(error.code, "ACP_CLEANUP_FAILED");
    assert.equal(result, "complete");
  } finally {
    child.emit = emit;
    for (const args of withheld) child.emit(...args);
  }
});

test("a response with a null id leaves later requests usable", async () => {
  const client = memClient();
  const first = client.request("first", {});
  client.read(
    `${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } })}\n` +
    `${JSON.stringify({ jsonrpc: "2.0", id: 1, result: "first" })}\n`
  );
  assert.equal(await first, "first");
  const next = client.request("next", {});
  client.read(`${JSON.stringify({ jsonrpc: "2.0", id: 2, result: "next" })}\n`);
  assert.equal(await next, "next");
});

test("$/cancel_request aborts only the server request with the matching id", async () => {
  const signals = new Map();
  const client = memClient({
    onRequest: ({ id }, signal) => {
      signals.set(id, signal);
      return new Promise(() => {});
    }
  });
  const frames = [
    { jsonrpc: "2.0", id: 1, method: "session/request_permission" },
    { jsonrpc: "2.0", id: "1", method: "session/request_permission" },
    { jsonrpc: "2.0", method: "$/cancel_request", params: { requestId: "unknown" } },
    { jsonrpc: "2.0", method: "$/cancel_request", params: { requestId: "1" } }
  ];
  client.read(frames.map(frame => `${JSON.stringify(frame)}\n`).join(""));
  assert.equal(signals.get("1").aborted, true);
  assert.equal(signals.get(1).aborted, false);
});

test("a multi-MiB frame in small chunks scans each character for newline once", async () => {
  const size = 4 * 1024 * 1024;
  const client = memClient();
  const pending = client.request("large", {});
  const frame = `${JSON.stringify({ jsonrpc: "2.0", id: 1, result: "x".repeat(size) })}\n`;
  const indexOf = String.prototype.indexOf;
  let scans = 0, scanned = 0;
  function countScan(needle, start = 0) {
    const end = indexOf.call(this, needle, start);
    if (needle === "\n") {
      scans++;
      scanned += (end < 0 ? this.length : end + 1) - start;
    }
    return end;
  }
  String.prototype.indexOf = countScan;
  try {
    for (let i = 0; i < frame.length; i += 1024) client.read(frame.slice(i, i + 1024));
  } finally {
    String.prototype.indexOf = indexOf;
  }
  const response = await pending;
  assert.equal(response.length, size);
  assert.ok(scans > 1, "the frame spanned multiple reads");
  assert.equal(scanned, frame.length);
});
