import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { binaryAvailable, executableOnPath, spawnDetached } from "./process.mjs";
import { fileURLToPath } from "node:url";
import { createBrokerEndpoint, parseBrokerEndpoint } from "./broker-endpoint.mjs";
import { processStartIdentity } from "./acp-process.mjs";
import { resolveStateDir, tryAcquirePidLock } from "./state.mjs";
import { resolveIsolatedCodexHome, resolveCodexRuntimeIdentity, resolveCodexSelection } from "./codex-home.mjs";
import { stopOwnedProcessGroup } from "./process.mjs";

export const PID_FILE_ENV = "CODEX_COMPANION_APP_SERVER_PID_FILE";
export const LOG_FILE_ENV = "CODEX_COMPANION_APP_SERVER_LOG_FILE";
const BROKER_STATE_FILE = "broker.json";

export function createBrokerSessionDir(prefix = "cxc-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function connectToEndpoint(endpoint) {
  const target = parseBrokerEndpoint(endpoint);
  return net.createConnection({ path: target.path });
}

const DEFAULT_BROKER_TIMEOUT_MS = 2000;
const MAX_CONNECT_DEADLINE_WAIT_MS = 15_000;

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code === "EPERM"; }
}

function isProcessGroupAlive(child) {
  if (!child?.pid) return false;
  if (process.platform !== "win32") {
    try { process.kill(-child.pid, 0); return true; }
    catch (error) { if (error.code === "EPERM") return true; }
  }
  return isPidAlive(child.pid);
}

export async function waitForBrokerEndpoint(endpoint, timeoutMs = DEFAULT_BROKER_TIMEOUT_MS, options = {}) {
  const { child = null, signal = null } = options;
  const hasEvents = typeof child?.once === "function";
  let childDead = Boolean(hasEvents && (child.exitCode !== null && child.exitCode !== undefined || child.signalCode !== null && child.signalCode !== undefined));
  const checkDead = () => childDead || Boolean(signal?.aborted) || (Boolean(child?.pid) && !hasEvents && !isPidAlive(child.pid));
  if (checkDead()) return false;
  let wake = null;
  const onStop = () => { childDead = true; wake?.(); };
  if (hasEvents) { child.once("exit", onStop); child.once("error", onStop); }
  signal?.addEventListener("abort", onStop, { once: true });
  try {
    const deadline = Date.now() + timeoutMs;
    const pollMs = child?.pid && !hasEvents ? 25 : 50;
    while (Date.now() < deadline && !checkDead()) {
      const ready = await new Promise((resolve) => {
        let done = false;
        const socket = connectToEndpoint(endpoint);
        const finish = value => { if (done) return; done = true; wake = null; clearTimeout(timer); socket.destroy(); resolve(value); };
        wake = () => finish(false);
        const timer = setTimeout(() => finish(false), Math.max(1, deadline - Date.now()));
        socket.on("connect", () => finish(true));
        socket.on("error", () => finish(false));
        socket.on("close", () => finish(false));
      });
      if (ready) return true;
      if (checkDead()) return false;
      const pause = Math.max(0, Math.min(pollMs, deadline - Date.now()));
      if (pause > 0) await new Promise((resolve) => {
        let done = false;
        const finish = () => { if (done) return; done = true; wake = null; clearTimeout(timer); resolve(); };
        wake = finish;
        const timer = setTimeout(finish, pause);
      });
    }
    return false;
  } finally {
    if (hasEvents) { child.off?.("exit", onStop); child.off?.("error", onStop); }
    signal?.removeEventListener("abort", onStop);
  }
}

export async function sendBrokerShutdown(endpoint) {
  await new Promise((resolve) => {
    const socket = connectToEndpoint(endpoint);
    const timer = setTimeout(() => { socket.destroy(); resolve(); }, 1000);
    socket.once("close", () => clearTimeout(timer));
    socket.setEncoding("utf8");
    socket.on("connect", () => {
      socket.write(`${JSON.stringify({ id: 1, method: "broker/shutdown", params: {} })}\n`);
    });
    socket.on("data", () => {
      socket.end();
      resolve();
    });
    socket.on("error", resolve);
    socket.on("close", resolve);
  });
}

export function spawnBrokerProcess({ scriptPath, cwd, endpoint, pidFile, logFile, env = process.env }) {
  const logFd = fs.openSync(logFile, "a");
  try {
    return spawnDetached(process.execPath, [scriptPath, "serve", "--endpoint", endpoint, "--cwd", cwd, "--pid-file", pidFile], {
      cwd,
      env,
      detached: true,
      stdio: ["ignore", logFd, logFd]
    });
  } finally {
    fs.closeSync(logFd);
  }
}

function resolveBrokerStateFile(cwd, env = process.env) {
  return path.join(resolveStateDir(cwd, env), BROKER_STATE_FILE);
}

export function loadBrokerSession(cwd, env = process.env) {
  const stateFile = resolveBrokerStateFile(cwd, env);
  if (!fs.existsSync(stateFile)) {
    return null;
  }

  try {
    return JSON.parse(fs.readFileSync(stateFile, "utf8"));
  } catch {
    return null;
  }
}

export function saveBrokerSession(cwd, session, env = process.env) {
  const stateDir = resolveStateDir(cwd, env);
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(stateDir, BROKER_STATE_FILE), `${JSON.stringify(session, null, 2)}\n`, "utf8");
}

function unlinkIfPresent(file) {
  try { fs.unlinkSync(file); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
}

// Callers hold the publication lock and have verified the generation. Only
// removing its pointer proves the provenance of an otherwise bare workspace.
function removeBrokerPointer(file) {
  const dir = path.dirname(file), before = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!before?.isDirectory() || !fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) return;
  try {
    fs.unlinkSync(file);
    const current = fs.lstatSync(dir);
    if (before.dev === current.dev && before.ino === current.ino) fs.rmdirSync(dir);
  } catch (error) {
    if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error.code)) throw error;
  }
}

export function clearBrokerSession(cwd, env = process.env) {
  removeBrokerPointer(resolveBrokerStateFile(cwd, env));
}

const sameGeneration = (current, session) => current && current.endpoint === session.endpoint &&
  current.pid === session.pid && current.sessionDir === session.sessionDir;

const samePublication = (current, session) => sameGeneration(current, session) &&
  current.startedAt === session.startedAt && current.processStart === session.processStart;

const managedDirectory = dir => typeof dir === "string" && path.dirname(dir) === os.tmpdir() &&
  /^cxc-[a-zA-Z0-9]{6}$/.test(path.basename(dir));

// Only the exact private layout created by ensureBrokerSession may be reaped
// from saved state. Never follow arbitrary file names or a replaced directory.
function managedGeneration(session) {
  const { sessionDir, endpoint, pid, pidFile, logFile } = session;
  if (!Number.isSafeInteger(pid) || pid <= 0 || !managedDirectory(sessionDir) ||
      endpoint !== createBrokerEndpoint(sessionDir) || pidFile !== path.join(sessionDir, "broker.pid") ||
      logFile !== path.join(sessionDir, "broker.log")) return false;
  const dir = fs.lstatSync(sessionDir, { throwIfNoEntry: false });
  if (!dir) return true;
  if (!dir.isDirectory() || (process.getuid && (dir.uid !== process.getuid() || (dir.mode & 0o022)))) return false;
  for (const file of [pidFile, logFile]) {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (stat && (!stat.isFile() || stat.nlink !== 1)) return false;
    if (stat && file === pidFile && (stat.size > 64 || fs.readFileSync(file, "utf8").trim() !== String(pid))) return false;
  }
  const socket = parseBrokerEndpoint(endpoint);
  const stat = socket.kind === "unix" && fs.lstatSync(socket.path, { throwIfNoEntry: false });
  return !stat || stat.isSocket();
}

export async function retireOwnBroker(cwd, endpoint, pidFile) {
  if (!pidFile) return false;
  const sessionDir = path.dirname(pidFile);
  const session = { endpoint, pid: process.pid, pidFile, sessionDir, logFile: path.join(sessionDir, "broker.log") };
  if (!managedDirectory(sessionDir) || endpoint !== createBrokerEndpoint(sessionDir)) return false;
  const release = await acquireBrokerLock(resolveStateDir(cwd), {});
  if (!release) return true; // Leave the pointer and evidence for maintenance.
  try {
    const current = loadBrokerSession(cwd);
    const own = sameGeneration(current, session);
    if (!own && current && (current.sessionDir === sessionDir || current.endpoint === endpoint ||
        current.pidFile === pidFile || current.logFile === session.logFile)) return true;
    if (!managedGeneration(session)) return true;
    teardownBrokerSession(session);
    if (own) clearBrokerSession(cwd);
    return true;
  } finally { release(); }
}

// Called only after proving that the endpoint is unreachable. PID reuse is
// evidence that the saved broker exited, never authority to signal its PID.
function brokerProcessState(session, file) {
  const { pid, processStart } = session;
  if (!Number.isSafeInteger(pid) || pid <= 0) return "unknown";
  try { process.kill(pid, 0); }
  catch (error) { return error.code === "ESRCH" ? "gone" : "unknown"; }

  const start = processStartIdentity(pid, { wallClock: !processStart });
  if (!start) return "unknown";
  if (processStart) {
    if (start === processStart) return "possible";
    if (typeof processStart !== "string" || !processStart.startsWith(start.split(":")[0] + ":")) return "unknown";
    if (start.startsWith("linux:")) return /^linux:[^:]+:\d+$/.test(processStart) ? "gone" : "unknown";
  }
  const startTime = value => value.startsWith("ps:") ? Date.parse(value.slice(3) + " GMT") : Date.parse(value.slice(4));
  const started = startTime(start);
  if (processStart) {
    const saved = startTime(processStart);
    if (!Number.isFinite(started) || !Number.isFinite(saved)) return "unknown";
    return started === saved ? "possible" : "gone";
  }
  // A legacy PID starting in the same second could still be the broker.
  const published = session.startedAt ? Date.parse(session.startedAt) : fs.lstatSync(file, { throwIfNoEntry: false })?.mtimeMs;
  if (!Number.isFinite(started) || !Number.isFinite(published)) return "unknown";
  return started > published ? "gone" : "possible";
}

// A timeout, access error or a listener that does not speak the expected
// protocol is inconclusive. Only absence or refusal proves unreachability.
function unreachableEndpoint(endpoint, timeoutMs) {
  return new Promise(resolve => {
    let socket;
    try { socket = connectToEndpoint(endpoint); }
    catch { resolve(false); return; }
    const finish = value => { clearTimeout(timer); socket.destroy(); resolve(value); };
    const timer = setTimeout(() => finish(false), timeoutMs);
    socket.once("connect", () => finish(false));
    socket.once("error", error => finish(["ENOENT", "ECONNREFUSED"].includes(/** @type {NodeJS.ErrnoException} */ (error).code)));
    socket.once("close", () => finish(false));
  });
}

export async function retireDeadBroker(stateDir, session, env, deadline) {
  if (!session || !managedGeneration(session)) return;
  // Maintenance never queues behind startup. Check the generation again
  // under the same lock as publication, including after the asynchronous probe.
  const release = await acquireBrokerLock(stateDir, { env, timeoutMs: 0 });
  if (!release) return;
  try {
    const file = path.join(stateDir, BROKER_STATE_FILE);
    const matches = () => fs.lstatSync(file, { throwIfNoEntry: false })?.isFile() &&
      samePublication(JSON.parse(fs.readFileSync(file, "utf8")), session);
    const remaining = Math.min(150, deadline - Date.now());
    if (remaining <= 0 || !matches() || !await unreachableEndpoint(session.endpoint, remaining)) return;
    if (brokerProcessState(session, file) !== "gone" || !matches() || !managedGeneration(session)) return;
    teardownBrokerSession(session);
    removeBrokerPointer(file);
  } finally { release(); }
}

async function inspectBrokerRuntime(endpoint, { env = process.env, timeoutMs = 1000, restart = false } = {}) {
  const home = resolveIsolatedCodexHome(env);
  let runtimeIdentity = null;
  try { runtimeIdentity = resolveCodexRuntimeIdentity(env); } catch { /* A missing selected binary must not hide the saved broker. */ }
  const result = { reachable: false, homeMatches: null, runtimeMatches: null, busy: null, shutdown: false,
    reason: "unreachable", detail: "The saved broker did not confirm idle shutdown; no process was force-stopped." };
  if (!endpoint || timeoutMs <= 0) return result;
  return new Promise(resolve => {
    let socket, buffer = "";
    const finish = () => { clearTimeout(timer); socket?.destroy(); resolve(result); };
    const timer = setTimeout(finish, timeoutMs);
    try { socket = connectToEndpoint(endpoint); } catch { finish(); return; }
    const send = message => socket.write(`${JSON.stringify(message)}\n`);
    socket.setEncoding("utf8");
    socket.on("connect", () => {
      result.reachable = true;
      send({ id: 1, method: "initialize", params: { ...(runtimeIdentity ? { codexCompanionRuntime: runtimeIdentity } : {}) } });
    });
    socket.on("data", chunk => {
      buffer += chunk;
      for (let at; (at = buffer.indexOf("\n")) >= 0;) {
        const line = buffer.slice(0, at); buffer = buffer.slice(at + 1);
        let message;
        try { message = JSON.parse(line); } catch { finish(); return; }
        if (message?.id === 1 && message.result) {
          const identity = message.result;
          result.homeMatches = identity.codexCompanionHome === home;
          result.runtimeMatches = runtimeIdentity && typeof identity.codexCompanionRuntime === "string"
            ? identity.codexCompanionRuntime === runtimeIdentity : null;
          if (!restart) { result.reason = result.detail = null; finish(); return; }
          if (!result.homeMatches) {
            result.reason = "home_mismatch";
            result.detail = "The saved broker belongs to a different isolated Codex home; no shutdown was requested.";
            finish(); return;
          }
          if (!Array.isArray(identity.codexCompanionBrokerControls) || !identity.codexCompanionBrokerControls.includes("shutdownIfIdle") || typeof identity.codexCompanionRuntime !== "string") {
            result.reason = "unsupported_control";
            result.detail = "The broker does not advertise safe idle shutdown; no shutdown was requested.";
            finish(); return;
          }
          send({ id: 2, method: "broker/shutdownIfIdle", params: { runtimeIdentity: identity.codexCompanionRuntime } });
        } else if (message?.id === 2 && typeof message.result?.shutdown === "boolean") {
          result.shutdown = message.result.shutdown;
          result.busy = !result.shutdown;
          result.reason = result.shutdown ? null : "busy";
          result.detail = result.shutdown ? "The shared broker is retiring. The next task starts a fresh broker."
            : "The broker refused idle shutdown: connected peers, active turns or pending requests may still be using it.";
          finish(); return;
        } else if (message?.error) { finish(); return; }
      }
      if (buffer.length > 65536) finish();
    });
    socket.on("error", finish);
    socket.on("close", finish);
  });
}

function brokerStatus(session, probe) {
  let alive = probe.reachable;
  if (Number.isInteger(session.pid) && session.pid > 0) {
    try { process.kill(session.pid, 0); alive = true; }
    catch (error) { if (error.code === "EPERM") alive = true; }
  }
  return { pid: session.pid ?? null, alive, endpoint: session.endpoint ?? null,
    reachable: probe.reachable, homeMatches: probe.homeMatches, runtimeMatches: probe.runtimeMatches, busy: probe.busy };
}

export async function getWorkspaceRuntimeStatus(cwd, options = {}) {
  const env = options.env ?? process.env, selection = resolveCodexSelection(env);
  const executable = path.isAbsolute(selection.binary) ? selection.binary : executableOnPath(selection.binary, env) ?? selection.binary;
  const home = resolveIsolatedCodexHome(env);
  const version = binaryAvailable(executable, ["--version"], { cwd, timeoutMs: 5000,
    env: { ...env, CODEX_HOME: home, CODEX_SQLITE_HOME: home } });
  const session = loadBrokerSession(cwd, env);
  const probe = session ? await inspectBrokerRuntime(session.endpoint, options) : null;
  return { runtime: { binary: selection.binary, executable, source: selection.source,
    version: version.available ? version.detail : null, available: version.available,
    ...(version.available ? {} : { detail: version.detail }) }, broker: session ? brokerStatus(session, probe) : null };
}

export async function restartBrokerRuntime(cwd, options = {}) {
  const session = loadBrokerSession(cwd, options.env);
  if (!session) return { status: "not_running", reason: null, broker: null,
    detail: "No shared broker is recorded for this workspace. The next task starts a fresh broker." };
  const release = await acquireBrokerLock(resolveStateDir(cwd, options.env), options);
  if (!release) return { status: "refused", reason: "busy", broker: null, detail: "Broker startup or retirement is in progress." };
  try {
    const current = loadBrokerSession(cwd, options.env);
    if (!sameGeneration(current, session)) {
      return { status: "refused", reason: "runtime_changed", broker: null, detail: "The recorded broker changed during restart." };
    }
    const probe = await inspectBrokerRuntime(session.endpoint, { ...options, restart: true });
    if (probe.shutdown && sameGeneration(loadBrokerSession(cwd, options.env), session)) {
      teardownBrokerSession(session);
      clearBrokerSession(cwd, options.env);
    }
    return { status: probe.shutdown ? "retired" : "refused", reason: probe.reason,
      broker: brokerStatus(session, probe), detail: probe.detail };
  } finally { release(); }
}

async function probeBrokerRuntime(endpoint, { env = process.env, timeoutMs = 1000 } = {}) {
  if (!endpoint || timeoutMs <= 0) return null;
  const home = resolveIsolatedCodexHome(env), runtimeIdentity = resolveCodexRuntimeIdentity(env);
  return new Promise(resolve => {
    let socket, reachable = false, matches = false, buffer = "";
    const finish = () => {
      clearTimeout(timer); socket?.destroy();
      resolve(reachable ? { matches } : null);
    };
    const timer = setTimeout(finish, timeoutMs);
    try { socket = connectToEndpoint(endpoint); }
    catch { finish(); return; }
    const send = message => socket.write(`${JSON.stringify(message)}\n`);
    socket.setEncoding("utf8");
    socket.on("connect", () => {
      reachable = true;
      send({ id: 1, method: "initialize", params: { codexCompanionRuntime: runtimeIdentity } });
    });
    socket.on("data", chunk => {
      buffer += chunk;
      for (let at; (at = buffer.indexOf("\n")) >= 0;) {
        const line = buffer.slice(0, at); buffer = buffer.slice(at + 1);
        let message;
        try { message = JSON.parse(line); } catch { finish(); return; }
        if (message?.id === 1) {
          const identity = message.result;
          if (message.error || identity?.codexCompanionHome !== home || typeof identity.codexCompanionRuntime !== "string") {
            finish(); return;
          }
          matches = identity.codexCompanionRuntime === runtimeIdentity;
          if (matches) { finish(); return; }
          // Older brokers forward unknown controls to Codex. Only inspect
          // their identity, then leave the task to use its private runtime.
          if (!Array.isArray(identity.codexCompanionBrokerControls) || !identity.codexCompanionBrokerControls.includes("shutdownIfIdle")) {
            finish(); return;
          }
          send({ id: 2, method: "broker/shutdownIfIdle", params: { runtimeIdentity: identity.codexCompanionRuntime } });
        } else if (message?.id === 2) {
          finish(); return;
        }
      }
    });
    socket.on("error", finish);
    socket.on("close", finish);
  });
}

export async function acquireBrokerLock(stateDir, options) {
  const home = resolveIsolatedCodexHome(options.env ?? process.env);
  // Keep the lock beside, not inside, workspace state: a failed spawn must not
  // create a workspace record.
  const lockDir = path.join(home, "duet", "broker-spawn");
  fs.mkdirSync(lockDir, { recursive: true, mode: 0o700 });
  const lockDeadline = options.connectDeadline ?? Date.now() + (options.timeoutMs ?? DEFAULT_BROKER_TIMEOUT_MS);
  let release;
  while (!(release = tryAcquirePidLock(path.join(lockDir, `${path.basename(stateDir)}.lock`), { deadOwnerGraceMs: 30_000 }))) {
    if (options.signal?.aborted) return null;
    const remaining = lockDeadline - Date.now();
    if (remaining <= 0) return null;
    await new Promise(resolve => setTimeout(resolve, Math.min(50, remaining)));
  }
  return release;
}

export async function ensureBrokerSession(cwd, options = {}) {
  const budget = ms => Math.max(0, Math.min(ms, (options.connectDeadline ?? Infinity) - Date.now()));
  const release = await acquireBrokerLock(resolveStateDir(cwd, options.env), options);
  if (!release) return null;
  try {
    // Re-read only after admission: another caller may have published a broker.
    const existing = loadBrokerSession(cwd, options.env);
    if (existing) {
      // Reserve part of a short connection budget for private initialization.
      const timeoutMs = Math.min(1000, Math.floor(budget(Infinity) / 2));
      if (timeoutMs <= 0) return null;
      const probe = await probeBrokerRuntime(existing.endpoint, { env: options.env, timeoutMs });
      if (probe) {
        // An idle stale broker has been asked to retire; a busy one stays alive.
        // This task uses a private runtime, and a later ensure can start a broker.
        return probe.matches ? existing : null;
      }
    }
    if (!budget(Infinity)) return null;

    if (existing) {
      if (!await unreachableEndpoint(existing.endpoint, budget(150))) return null;
      const owner = brokerProcessState(existing, resolveBrokerStateFile(cwd, options.env));
      if (owner === "possible" || !samePublication(loadBrokerSession(cwd, options.env), existing)) return null;
      if (owner === "gone") {
        if (managedDirectory(existing.sessionDir)) {
          if (!managedGeneration(existing)) return null;
          teardownBrokerSession(existing);
        }
        clearBrokerSession(cwd, options.env);
      }
      // Unknown ownership leaves the files intact. Keep the pointer too
      // until a replacement has actually reached listen under this lock.
      if (!budget(Infinity)) return null;
    }

    const sessionDir = createBrokerSessionDir();
    const endpointFactory = options.createBrokerEndpoint ?? createBrokerEndpoint;
    const endpoint = endpointFactory(sessionDir, options.platform);
    const pidFile = path.join(sessionDir, "broker.pid");
    const logFile = path.join(sessionDir, "broker.log");
    const scriptPath =
      options.scriptPath ??
      fileURLToPath(new URL("../app-server-broker.mjs", import.meta.url));

    const child = spawnBrokerProcess({
      scriptPath,
      cwd,
      endpoint,
      pidFile,
      logFile,
      env: options.env ?? process.env
    });

    const readyTimeoutMs = budget(
      options.timeoutMs ?? (options.connectDeadline != null ? MAX_CONNECT_DEADLINE_WAIT_MS : DEFAULT_BROKER_TIMEOUT_MS)
    );
    const owned = { endpoint, pidFile, logFile, sessionDir, pid: child.pid ?? null };
    let published = false;
    try {
      if (!await waitForBrokerEndpoint(endpoint, readyTimeoutMs, { child, signal: options.signal })) return null;
      const session = { ...owned, processStart: processStartIdentity(child.pid), startedAt: new Date().toISOString() };
      saveBrokerSession(cwd, session, options.env);
      published = true;
      return session;
    } finally {
      // Listening alone does not transfer ownership. Never signal a PID
      // obtained from an inherited pointer, even if publishing failed.
      if (!published) {
        if (isProcessGroupAlive(child)) await stopOwnedProcessGroup(child);
        teardownBrokerSession({ ...owned, killProcess: options.killProcess ?? null });
      }
    }
  } finally {
    release();
  }
}

export function teardownBrokerSession({ endpoint = null, pidFile, logFile, sessionDir = null, pid = null, killProcess = null }) {
  if (Number.isFinite(pid) && killProcess) {
    try {
      killProcess(pid);
    } catch {
      // Ignore missing or already-exited broker processes.
    }
  }

  if (pidFile) unlinkIfPresent(pidFile);

  if (logFile) unlinkIfPresent(logFile);

  if (endpoint) {
    try {
      const target = parseBrokerEndpoint(endpoint);
      if (target.kind === "unix" && fs.existsSync(target.path)) {
        fs.unlinkSync(target.path);
      }
    } catch {
      // Ignore malformed or already-removed broker endpoints during teardown.
    }
  }

  const resolvedSessionDir = sessionDir ?? (pidFile ? path.dirname(pidFile) : logFile ? path.dirname(logFile) : null);
  if (resolvedSessionDir && fs.existsSync(resolvedSessionDir)) {
    try {
      fs.rmdirSync(resolvedSessionDir);
    } catch {
      // Ignore non-empty or missing directories.
    }
  }
}
