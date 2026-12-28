import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { executableOnPath, terminateProcessTree } from "./process.mjs";

export const isAntigravityJob = job => (job?.request?.backend ?? job?.backend ?? job?.result?.backend) === "antigravity";

export function acpExecutable(cwd) {
  const command = process.env.FUGATO_ANTIGRAVITY_BIN || "agy";
  return command.includes(path.sep) ? path.resolve(cwd, command) : executableOnPath(command) ?? command;
}

function matchesInvocation(command, executable) {
  const windows = process.platform === "win32";
  const normalize = value => windows ? value.toLowerCase() : value;
  const expected = new Set([executable, (windows ? path.win32 : path).basename(executable)]);
  try { expected.add(fs.realpathSync(executable)); } catch { /* The binary may since have been removed. */ }
  // Account for a shebang interpreter or a Windows .cmd shim. Only accept
  // the executable and its single literal ACP argument, never a substring.
  let invocation = normalize(command);
  if (windows) {
    const shim = /^"?(?:[^"]*\\)?cmd\.exe"? \/d \/s \/c "(.+) ([^ ]+)"$/.exec(invocation);
    if (shim) {
      // The executable is cmd-escaped once. Local npm shims escape their
      // quoted argument twice because the shim forwards it through %*.
      const unescape = value => value.replace(/\^(.)/g, "$1");
      const name = unescape(shim[1]);
      const arg = /node_modules[\\/]\.bin[\\/][^\\/]+\.cmd$/.test(name) ? unescape(unescape(shim[2])) : unescape(shim[2]);
      return arg === '"acp"' && [...expected].some(candidate => name === normalize(candidate));
    }
    invocation = invocation.replace(/^"([^"]+)" /, "$1 ");
  }
  invocation = invocation.replace(/^(?:[^\s]*[\\/])?(?:node|sh|bash|dash|zsh|python[\d.]*)(?:\.exe)?\s+/, "");
  return [...expected].some(name => invocation === normalize(name) + " acp");
}

function pidExists(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code !== "ESRCH"; }
}

/** Probes a POSIX process group without authorizing any signal. */
function processGroupExists(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  try { process.kill(-pid, 0); return true; }
  catch (error) {
    if (error.code === "ESRCH") return false;
    // EPERM means that a member exists but is not signalable by this user.
    if (error.code === "EPERM") return true;
    // Test doubles and platform-specific probes can report an unclassified
    // failure. Fail closed for both liveness and signalling.
    return false;
  }
}

/** @type {import("node:child_process").SpawnSyncOptionsWithStringEncoding} */
const INSPECT_OPTIONS = { encoding: "utf8", timeout: 1000, windowsHide: true };
const LSTART_PATTERN = /^\w{3}\s+\w{3}\s+\d+\s+\d\d:\d\d:\d\d\s+\d{4}$/;

export function parseProcStatStartTime(stat) {
  if (typeof stat !== "string") return null;
  const open = stat.indexOf("(");
  const close = stat.lastIndexOf(")");
  if (open === -1 || close <= open) return null;
  const rest = stat.slice(close + 1);
  if (!/^\s/.test(rest)) return null;
  // Field 3 (state) is index 0 after the final ")", so field 22 (starttime) is index 19.
  const startTime = rest.trim().split(/\s+/)[19];
  return startTime && /^\d+$/.test(startTime) ? startTime : null;
}

function queryWindowsProcess(pid) {
  const shell = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const query = `$p = Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}'; if ($p) { @{ command=$p.CommandLine; started=$p.CreationDate.ToUniversalTime().ToString('o') } | ConvertTo-Json -Compress }`;
  const result = spawnSync(shell, ["-NoProfile", "-NonInteractive", "-Command", query], INSPECT_OPTIONS);
  if (result.error || result.status !== 0 || !result.stdout?.trim()) return null;
  try {
    const row = JSON.parse(result.stdout);
    const startedAt = typeof row?.started === "string" ? Date.parse(row.started) : NaN;
    return {
      command: row?.command,
      startedAt,
      startIdentity: Number.isFinite(startedAt) ? `win:${new Date(startedAt).toISOString()}` : null
    };
  } catch {
    return { parseError: true };
  }
}

export function processStartIdentity(pid, { wallClock = false } = {}) {
  if (!Number.isSafeInteger(pid) || pid <= 1) return null;
  // Legacy broker records have only a file timestamp. Linux boot-relative
  // ticks cannot be compared to it, so use the UTC ps reading in that case.
  if (process.platform === "linux" && !wallClock) {
    try {
      const bootId = fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
      const startTime = parseProcStatStartTime(fs.readFileSync(`/proc/${pid}/stat`, "utf8"));
      return bootId && startTime ? `linux:${bootId}:${startTime}` : null;
    } catch {
      return null;
    }
  }
  if (process.platform === "win32") {
    return queryWindowsProcess(pid)?.startIdentity ?? null;
  }
  const result = spawnSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)],
    { ...INSPECT_OPTIONS, env: { ...process.env, LC_ALL: "C", TZ: "UTC" } });
  const lstart = !result.error && result.status === 0 ? (result.stdout ?? "").trim() : "";
  return LSTART_PATTERN.test(lstart) ? `ps:${lstart}` : null;
}

// Inspection failure is distinct from a missing or reused PID. In particular
// it cannot authorize a group signal or release a submitted reservation.
function processIdentity(job) {
  const pid = job.acpProcessPid;
  if (!Number.isSafeInteger(pid) || pid <= 1) return "unknown";
  if (!pidExists(pid)) return "absent";
  let command, startedAt, currentStart;
  if (process.platform === "win32") {
    const row = queryWindowsProcess(pid);
    if (row?.parseError) return "unknown";
    if (row) {
      command = row.command;
      startedAt = row.startedAt;
      currentStart = row.startIdentity;
    }
  } else {
    // lstart uses the locale's weekday/month and the process timezone.
    const result = spawnSync("/bin/ps", ["-ww", "-p", String(pid), "-o", "pgid=,stat=,lstart=,args="],
      { ...INSPECT_OPTIONS, env: { ...process.env, LC_ALL: "C", TZ: "UTC" } });
    const row = !result.error && result.status === 0 && typeof result.stdout === "string" &&
      /^\s*(\d+)\s+(\S+)\s+(\w{3}\s+\w{3}\s+\d+\s+\d\d:\d\d:\d\d\s+\d{4})\s+(.+?)\s*$/.exec(result.stdout);
    if (row) {
      if (row[2].startsWith("Z")) return "absent";
      // AcpClient spawns detached. A different process group proves PID reuse.
      if (Number(row[1]) !== pid) return "reused";
      startedAt = Date.parse(row[3] + " GMT");
      command = row[4];
      if (process.platform !== "linux") currentStart = `ps:${row[3]}`;
    }
  }
  if (!command) return pidExists(pid) ? "unknown" : "absent";
  const executable = job.acpExecutable ?? acpExecutable(job.request?.cwd ?? job.workspaceRoot ?? process.cwd());
  const matches = matchesInvocation(command, executable);
  // A Windows shim launches a separate process. It cannot exec a new image
  // in place like a POSIX launcher.
  if (process.platform === "win32" && !matches && !job.acpProcessStart) return "reused";
  if (typeof job.acpProcessStart === "string" && job.acpProcessStart) {
    const start = currentStart !== undefined ? currentStart : processStartIdentity(pid);
    if (!start) return "unknown";
    if (start !== job.acpProcessStart) return "reused";
    if (matches || start.startsWith("linux:")) return "owned";
    // An exec launcher can change argv in place. A coarse ps timestamp
    // alone cannot distinguish that case from same-second PID reuse.
    return "unknown";
  }
  const observation = job.acpProcessRecordedAt ?? job.turnSubmission?.at;
  const recordedAt = typeof observation === "string" ? Date.parse(observation) : NaN;
  if (!Number.isFinite(startedAt) || !Number.isFinite(recordedAt)) return "unknown";
  const windows = process.platform === "win32";
  const cutoff = windows ? recordedAt : Math.floor(recordedAt / 1000) * 1000;
  if (startedAt > cutoff) return "reused";
  if (!matches) return "unknown";
  if (startedAt < cutoff) return "owned";
  // ps rounds to seconds. If the registered child survived into a later
  // submission second, a replacement could not have been born in this one.
  const submittedAt = job.turnSubmission?.at;
  return !windows && typeof submittedAt === "string" && Date.parse(submittedAt) >= cutoff + 1000 ? "owned" : "unknown";
}

/** Confirms the historical PGID is safe to signal after leader reuse or exit. */
function canSignalRecordedGroup(job, identity) {
  if (process.platform === "win32" || job.acpProcessGroup !== true) return false;
  const pid = job.acpProcessPid;
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  if (!pidExists(pid)) return true;
  const pgid = currentProcessGroupId(pid);
  if (pgid === null) return false;
  // A reused PID in another process group cannot own the recorded group. The
  // group probe below then remains safe to signal by its historical PGID.
  if (pgid !== pid) return true;
  // A process that now leads the same numeric group is exactly the dangerous
  // PID-reuse case. Require the recorded start identity before killpg.
  return identity === "owned" && (!job.acpProcessStart || processStartIdentity(pid) === job.acpProcessStart);
}

function currentProcessGroupId(pid) {
  const result = spawnSync("/bin/ps", ["-ww", "-p", String(pid), "-o", "pgid=,stat=,lstart=,args="],
    { ...INSPECT_OPTIONS, env: { ...process.env, LC_ALL: "C", TZ: "UTC" } });
  const row = !result.error && result.status === 0 && typeof result.stdout === "string" &&
    /^\s*(\d+)\s+(\S+)\s+(\w{3}\s+\w{3}\s+\d+\s+\d\d:\d\d:\d\d\s+\d{4})\s+(.+?)\s*$/.exec(result.stdout);
  return row ? Number(row[1]) : null;
}

export function acpProcessGone(job) {
  if (job.acpTreeCleanupUnconfirmed) return false;
  const identity = processIdentity(job);
  // POSIX cannot reuse a PGID while its old members remain. A reused leader
  // that now owns the recorded numeric PGID therefore proves the old group is
  // gone, even when kill(-pgid, 0) sees the replacement process.
  if (process.platform !== "win32" && identity === "reused" && currentProcessGroupId(job.acpProcessPid) === job.acpProcessPid) return true;
  if (process.platform !== "win32" && job.acpProcessGroup === true && processGroupExists(job.acpProcessPid)) return false;
  if (job.acpProcessExited === true) return true;
  return identity === "absent" || identity === "reused";
}

export async function stopOrphanedAcpGroup(job) {
  if (job.acpTreeCleanupUnconfirmed || job.acpProcessGroup !== true) return;
  const identity = processIdentity(job);
  if (!job.acpProcessExited && !["owned", "absent", "reused"].includes(identity)) return;
  const pid = job.acpProcessPid;
  if (process.platform === "win32") {
    terminateProcessTree(pid);
  } else {
    // An owned live leader proves that its own group exists. Reused or absent
    // leaders require an explicit historical-PGID liveness probe first.
    if ((identity !== "owned" && !processGroupExists(pid)) || !canSignalRecordedGroup(job, identity)) return;
    const signalGroup = signal => {
      try { process.kill(-pid, signal); }
      catch (error) { if (error.code !== "ESRCH") throw error; }
    };
    signalGroup("SIGTERM");
    await delay(200);
    // Recheck both group liveness and its current leader before escalation.
    const afterIdentity = processIdentity(job);
    if ((identity === "owned" || processGroupExists(pid)) && canSignalRecordedGroup(job, afterIdentity)) signalGroup("SIGKILL");
  }
  for (const deadline = Date.now() + 1000; Date.now() < deadline && !acpProcessGone(job);) await delay(50);
}
