import "./test-environment.mjs";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { AcpClient } from "../plugins/codex/scripts/lib/acp-client.mjs";
import { runAntigravityTurn } from "../plugins/codex/scripts/lib/antigravity.mjs";
import { tryAcquireConcurrency } from "../plugins/codex/scripts/lib/concurrency.mjs";
import { contextSetup } from "../plugins/codex/scripts/lib/setup-config.mjs";
import { readJobFile, resolveJobFile, upsertJob, writeJobFile } from "../plugins/codex/scripts/lib/state.mjs";
import { installFakeAntigravity } from "./fake-antigravity-fixture.mjs";
import { makeTempDir } from "./helpers.mjs";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));

function spawnAcpPeer(t, script, options = {}) {
  const cwd = fs.mkdtempSync(path.join(process.env.CODEX_COMPANION_TEST_ROOT, "f12-wa-acp-"));
  fs.writeFileSync(path.join(cwd, "acp"), `
    const input = require("node:readline").createInterface({ input: process.stdin });
    const receive = handler => input.on("line", line => handler(JSON.parse(line)));
    const send = (message, done) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n", done);
    ${script}
  `);
  const client = new AcpClient(process.execPath, cwd, { timeoutMs: 3000, ...options });
  t.after(async () => {
    try {
      if (client.pid && client.child.exitCode == null && client.child.signalCode == null) {
        process.kill(client.pid, "SIGKILL");
      }
    } catch {}
    await client.close();
    fs.rmSync(cwd, { recursive: true, force: true });
  });
  return { client, cwd };
}

test("RUNTIME-14: simulated win32 leader-alive close confirms tree via taskkill /T /F", async t => {
  const calls = [];
  const runCommandImpl = (command, args) => {
    calls.push({ command, args });
    if (command === "taskkill") {
      const targetPid = Number(args[args.indexOf("/PID") + 1]);
      // Stop the real host fixture process so Node observes its exit.
      try { process.kill(targetPid, "SIGKILL"); } catch {}
      return { command, args, status: 0, signal: null, stdout: "SUCCESS", stderr: "", error: null };
    }
    throw new Error(`Unexpected command during leader-alive cleanup: ${command}`);
  };

  const { client } = spawnAcpPeer(t, `
    setInterval(() => {}, 60000);
    receive(({ id }) => send({ id, result: "ready" }));
  `, { exitGraceMs: 40, platform: "win32", runCommandImpl });

  assert.equal(await client.request("ping", {}), "ready");
  const leaderPid = client.pid;
  assert.ok(Number.isSafeInteger(leaderPid) && leaderPid > 0);

  const closed = await client.close();
  assert.deepEqual(closed, { exited: true, treeConfirmed: true, error: null });
  assert.deepEqual(calls, [{ command: "taskkill", args: ["/PID", String(leaderPid), "/T", "/F"] }]);
});

test("RUNTIME-14: simulated win32 leader-exited enumerates descendants, kills surviving chain, ignores older processes, and confirms via re-query", async t => {
  const calls = [];
  let leaderPid = null;
  let startedAt = null;
  let surviving = new Set([9001, 9002]);

  const makeProcessList = () => {
    const rows = [
      // Unrelated process
      { ProcessId: 7001, ParentProcessId: 1, CreationDate: new Date(startedAt + 300).toISOString() },
      // Older process whose PPID matches leaderPid (created before leader started) plus its child
      { ProcessId: 8001, ParentProcessId: leaderPid, CreationDate: new Date(startedAt - 5000).toISOString() },
      { ProcessId: 8002, ParentProcessId: 8001, CreationDate: new Date(startedAt + 200).toISOString() }
    ];
    if (surviving.has(9001)) {
      rows.push({ ProcessId: 9001, ParentProcessId: leaderPid, CreationDate: new Date(startedAt + 50).toISOString() });
    }
    if (surviving.has(9002)) {
      rows.push({ ProcessId: 9002, ParentProcessId: 9001, CreationDate: new Date(startedAt + 100).toISOString() });
    }
    return JSON.stringify(rows);
  };

  const runCommandImpl = (command, args) => {
    calls.push({ command, args });
    if (/powershell\.exe$/i.test(command)) {
      assert.ok(args.some(arg => /Get-CimInstance\s+Win32_Process/i.test(arg)), "must query Win32_Process via Get-CimInstance");
      return { command, args, status: 0, signal: null, stdout: makeProcessList(), stderr: "", error: null };
    }
    if (command === "taskkill") {
      assert.ok(args.includes("/T") && args.includes("/F"), "must kill descendant trees with /T /F");
      const targetPid = Number(args[args.indexOf("/PID") + 1]);
      if (targetPid === 9001 && surviving.has(9001)) {
        surviving.delete(9001);
        surviving.delete(9002);
        return { command, args, status: 0, signal: null, stdout: "SUCCESS", stderr: "", error: null };
      }
      if (surviving.has(targetPid)) {
        surviving.delete(targetPid);
        return { command, args, status: 0, signal: null, stdout: "SUCCESS", stderr: "", error: null };
      }
      return { command, args, status: 128, signal: null, stdout: "", stderr: `ERROR: The process "${targetPid}" not found.`, error: null };
    }
    throw new Error(`Unexpected command: ${command}`);
  };

  const { client } = spawnAcpPeer(t, `
    input.on("close", () => process.exit(0));
    receive(({ id }) => send({ id, result: "ready" }));
  `, { exitGraceMs: 500, platform: "win32", runCommandImpl });

  leaderPid = client.pid;
  startedAt = Date.now();
  assert.equal(await client.request("ping", {}), "ready");

  const closed = await client.close();
  assert.deepEqual(closed, { exited: true, treeConfirmed: true, error: null });

  const psCalls = calls.filter(call => /powershell\.exe$/i.test(call.command));
  const killCalls = calls.filter(call => call.command === "taskkill");
  assert.equal(psCalls.length, 2, "must enumerate once and re-query once after killing descendants");
  assert.ok(killCalls.some(call => call.args.includes("9001")), "must kill direct surviving descendant 9001");
  for (const ignoredPid of ["7001", "8001", "8002"]) {
    assert.equal(killCalls.some(call => call.args.includes(ignoredPid)), false, `must not kill non-descendant/older PID ${ignoredPid}`);
  }

  // Subcase: surviving descendant remains on re-query -> ACP_TREE_UNCONFIRMED.
  await t.test("descendant surviving re-query fails with ACP_TREE_UNCONFIRMED", async t => {
    const stubbornRunner = (command, args) => {
      if (/powershell\.exe$/i.test(command)) {
        return {
          command, args, status: 0, signal: null, stderr: "", error: null,
          stdout: JSON.stringify([
            { ProcessId: 9100, ParentProcessId: stubbornClient.pid, CreationDate: new Date(Date.now() + 50).toISOString() }
          ])
        };
      }
      if (command === "taskkill") {
        return { command, args, status: 0, signal: null, stdout: "SUCCESS", stderr: "", error: null };
      }
      throw new Error(`Unexpected command: ${command}`);
    };
    const { client: stubbornClient } = spawnAcpPeer(t, `
      input.on("close", () => process.exit(0));
      receive(({ id }) => send({ id, result: "ready" }));
    `, { exitGraceMs: 500, platform: "win32", runCommandImpl: stubbornRunner });
    assert.equal(await stubbornClient.request("ping", {}), "ready");
    const outcome = await stubbornClient.close();
    assert.equal(outcome.exited, true);
    assert.equal(outcome.treeConfirmed, false);
    assert.equal(outcome.error?.code, "ACP_TREE_UNCONFIRMED");
  });
});

test("RUNTIME-14: simulated win32 enumeration failure sets ACP_TREE_UNCONFIRMED, retains submitted reservation, skips acpProcessExited, and records acp_tree_unconfirmed blocker", async t => {
  const dir = makeTempDir("f12-wa-win32-unconfirmed-");
  const isolated = path.join(dir, "isolated");
  const prevHome = process.env.CODEX_COMPANION_HOME;
  const prevBin = process.env.FUGATO_ANTIGRAVITY_BIN;
  const fake = installFakeAntigravity(dir, "normal");
  process.env.CODEX_COMPANION_HOME = isolated;
  process.env.FUGATO_ANTIGRAVITY_BIN = fake.binary;
  const slotsFile = path.join(isolated, "duet", "concurrency", "slots.json");
  t.after(() => {
    if (prevHome === undefined) delete process.env.CODEX_COMPANION_HOME;
    else process.env.CODEX_COMPANION_HOME = prevHome;
    if (prevBin === undefined) delete process.env.FUGATO_ANTIGRAVITY_BIN;
    else process.env.FUGATO_ANTIGRAVITY_BIN = prevBin;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  contextSetup({ env: process.env, maxConcurrent: 1 });
  const jobId = "job-win32-unconfirmed";
  const job = { id: jobId, workspaceRoot: dir, backend: "antigravity", status: "running", pid: process.pid, request: { backend: "antigravity" } };
  upsertJob(dir, job);
  writeJobFile(dir, jobId, job);

  const failingRunner = (command, args) => {
    if (/powershell\.exe$/i.test(command)) {
      return { command, args, status: 1, signal: null, stdout: "", stderr: "WMI Win32_Process enumeration failed", error: null };
    }
    return { command, args, status: 128, signal: null, stdout: "", stderr: "Process not found", error: null };
  };

  const originalClose = AcpClient.prototype.close;
  t.mock.method(AcpClient.prototype, "close", function () {
    return originalClose.call(this, { platform: "win32", runCommandImpl: failingRunner });
  });

  const result = await runAntigravityTurn(dir, {
    jobId,
    prompt: "Complete the fixture task.",
    sandbox: "danger-full-access"
  });

  assert.equal(result.acpProcessExited, false);
  assert.equal(result.acpTreeCleanupUnconfirmed, true);
  assert.ok(result.blockers.some(blocker => blocker.code === "acp_tree_unconfirmed"),
    `expected acp_tree_unconfirmed blocker, got: ${JSON.stringify(result.blockers)}`);

  const stored = readJobFile(resolveJobFile(dir, jobId));
  assert.equal(stored.acpProcessExited, false);
  assert.equal(stored.acpTreeCleanupUnconfirmed, true);

  // Submitted reservation must remain held in slots.json and block admission at limit 1.
  const slots = JSON.parse(fs.readFileSync(slotsFile, "utf8"));
  assert.equal(slots.length, 1);
  assert.equal(slots[0].submitted, true);
  assert.equal(tryAcquireConcurrency({ limit: 1, env: process.env }), null);

  // Even after the wrapper PID exits and the turn has ended, the unconfirmed tree keeps the slot held.
  const dead = childProcess.spawnSync(process.execPath, ["-e", ""]);
  assert.equal(dead.status, 0);
  writeJobFile(dir, jobId, { ...stored, result: { turnEnded: true } });
  fs.writeFileSync(slotsFile, JSON.stringify([{ ...slots[0], pid: dead.pid }]));
  assert.equal(tryAcquireConcurrency({ limit: 1, env: process.env }), null);
});

test("RUNTIME-14: POSIX cleanup stays unchanged (treeConfirmed: true, acpProcessExited: true, reservation released)", { skip: process.platform === "win32" }, async t => {
  const dir = makeTempDir("f12-wa-posix-");
  const isolated = path.join(dir, "isolated");
  const prevHome = process.env.CODEX_COMPANION_HOME;
  const prevBin = process.env.FUGATO_ANTIGRAVITY_BIN;
  const fake = installFakeAntigravity(dir, "normal");
  process.env.CODEX_COMPANION_HOME = isolated;
  process.env.FUGATO_ANTIGRAVITY_BIN = fake.binary;
  t.after(() => {
    if (prevHome === undefined) delete process.env.CODEX_COMPANION_HOME;
    else process.env.CODEX_COMPANION_HOME = prevHome;
    if (prevBin === undefined) delete process.env.FUGATO_ANTIGRAVITY_BIN;
    else process.env.FUGATO_ANTIGRAVITY_BIN = prevBin;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  contextSetup({ env: process.env, maxConcurrent: 1 });
  const jobId = "job-posix-ok";
  const job = { id: jobId, workspaceRoot: dir, backend: "antigravity", status: "running", pid: process.pid, request: { backend: "antigravity" } };
  upsertJob(dir, job);
  writeJobFile(dir, jobId, job);

  const result = await runAntigravityTurn(dir, {
    jobId,
    prompt: "Complete the fixture task.",
    sandbox: "danger-full-access"
  });

  assert.equal(result.status, 0);
  assert.equal(result.acpProcessExited, true);
  assert.equal(result.acpTreeCleanupUnconfirmed, undefined);
  assert.deepEqual(result.blockers, []);

  const stored = readJobFile(resolveJobFile(dir, jobId));
  assert.equal(stored.acpProcessExited, true);
  assert.equal(stored.acpTreeCleanupUnconfirmed, undefined);

  const next = tryAcquireConcurrency({ limit: 1, env: process.env });
  assert.ok(next, "POSIX confirmed cleanup must release the concurrency reservation");
  next.release();
});

test("TESTS-12: fake-antigravity sessionGate, promptGate, and steer-bridge gates give up after bounded wait with clear error", async t => {
  for (const [label, gateKind, behavior] of [
    ["sessionGate", "sessionGate", "normal"],
    ["promptGate", "promptGate", "normal"],
    ["steer-bridge promptGate", "promptGate", "steer-bridge"]
  ]) {
    await t.test(label, async t => {
      const dir = makeTempDir("f12-wa-gate-");
      const missingGate = path.join(dir, "never-created-gate");
      const fake = installFakeAntigravity(dir, { behavior, [gateKind]: missingGate });
      const client = new AcpClient(fake.binary, dir, {
        timeoutMs: 3000,
        env: { ...process.env, FUGATO_FAKE_ACP_GATE_TIMEOUT_MS: "150" }
      });
      t.after(async () => {
        await client.close();
        fs.rmSync(dir, { recursive: true, force: true });
      });

      await client.request("initialize", { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "test", version: "1.0.0" } });
      if (gateKind === "sessionGate") {
        await assert.rejects(
          client.request("session/new", { cwd: dir, mcpServers: [] }, { timeoutMs: 2000 }),
          error => error.code === "ACP_RPC_ERROR" && /sessionGate/i.test(error.message) && /timed out/i.test(error.message)
        );
      } else {
        const session = await client.request("session/new", { cwd: dir, mcpServers: [] });
        await assert.rejects(
          client.request("session/prompt", { sessionId: session.sessionId, prompt: [{ type: "text", text: "Wait on gate." }] }, { timeoutMs: 2000 }),
          error => error.code === "ACP_RPC_ERROR" && /promptGate/i.test(error.message) && /timed out/i.test(error.message)
        );
      }
      await client.waitForExit(1500);
      assert.equal(client.hasExited, true, "fixture must exit after gate timeout");
      assert.match(client.stderr, new RegExp(gateKind));
    });
  }
});

test("TESTS-12: acp-wiring and forum tests bound bridge waits, await teardown in body, and cap pagination iterations", () => {
  const acpWiring = fs.readFileSync(path.join(repoRoot, "tests/acp-wiring.test.mjs"), "utf8");
  assert.doesNotMatch(acpWiring, /new Promise\(resolve\s*=>\s*\{\s*const id = nextId\+\+/,
    "tests/acp-wiring.test.mjs must not have an unbounded bridge request promise");
  assert.match(acpWiring, /Timed out waiting for/,
    "tests/acp-wiring.test.mjs must bound bridge requests with a deadline");
  assert.match(acpWiring, /finally\s*\{\s*await\s+\w+\.close\(\)/,
    "tests/acp-wiring.test.mjs must await bridge child teardown in the test body");

  const forumTest = fs.readFileSync(path.join(repoRoot, "tests/forum.test.mjs"), "utf8");
  assert.match(forumTest, /finally\s*\{\s*await\s+closeBridge\(\)/,
    "tests/forum.test.mjs must await bridge teardown in the test body");
  assert.match(forumTest, /maxPages|maxIterations/,
    "tests/forum.test.mjs pagination loop must enforce an explicit iteration cap");
});

test("RUNTIME-14: a reused leader PID's children are never treated as ours", async () => {
  const { findWindowsDescendants } = await import("../plugins/codex/scripts/lib/process.mjs");
  const started = 1_000_000;
  const rows = [
    { pid: 100, ppid: 4, createdAt: started + 5_000 },          // a new process reusing the exited leader's PID
    { pid: 201, ppid: 100, createdAt: started + 1_000 },        // our orphan, born before the reuse
    { pid: 202, ppid: 100, createdAt: started + 6_000 },        // the reuser's child
    { pid: 301, ppid: 201, createdAt: started + 2_000 },        // our grandchild
    { pid: 302, ppid: 201, createdAt: started + 500 }           // older than its parent: a previous holder of 201
  ];
  assert.deepEqual(findWindowsDescendants(rows, 100, started).map(row => row.pid).sort(), [201, 301]);
  // While Node still sees the leader alive, the PID row is the leader itself.
  assert.deepEqual(findWindowsDescendants(rows, 100, started, { leaderExited: false }).map(row => row.pid).sort(), [201, 202, 301]);
  assert.throws(() => findWindowsDescendants([{ pid: 100, ppid: 4, createdAt: NaN }], 100, started), { code: "ACP_TREE_UNCONFIRMED" });
});

test("RUNTIME-14: a POSIX group-stop error keeps leader exit as cleanup evidence", { skip: process.platform === "win32" }, async t => {
  const client = new AcpClient(process.execPath, process.cwd(), { platform: "linux", exitGraceMs: 2000 });
  await client.waitForExit(5000);
  assert.equal(client.hasExited, true);
  // The group signal fails after the leader already exited.
  t.mock.method(process, "kill", () => { throw Object.assign(new Error("injected group stop failure"), { code: "EINVAL" }); });
  const result = await client.close();
  t.mock.restoreAll();
  assert.equal(result.exited, true);
  assert.equal(result.treeConfirmed, true);
  assert.match(String(result.error?.message), /injected group stop failure/);
});
