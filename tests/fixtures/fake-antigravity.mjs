#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
const { statePath, behavior, version, serverRequests, mcpPermissionRequests, turnUpdates, loadPermission, promptUsage, modelIds, currentModel, currentEffort, sessionGate, promptGate, gateTimeoutMs: configuredGateTimeoutMs } = JSON.parse(fs.readFileSync(path.join(path.dirname(process.argv[1]), "antigravity-config.json"), "utf8"));
const envGateTimeoutMs = Number(process.env.FUGATO_FAKE_ACP_GATE_TIMEOUT_MS);
const gateTimeoutMs = Number.isFinite(configuredGateTimeoutMs) && configuredGateTimeoutMs > 0
  ? configuredGateTimeoutMs
  : Number.isFinite(envGateTimeoutMs) && envGateTimeoutMs > 0
    ? envGateTimeoutMs
    : 30_000;
const read = () => JSON.parse(fs.readFileSync(statePath, "utf8"));
const save = change => {
  const value = read(); change(value);
  const temp = statePath + "." + process.pid + ".tmp";
  fs.writeFileSync(temp, JSON.stringify(value)); fs.renameSync(temp, statePath);
};
save(value => value.launches.push({ pid: process.pid, script: process.argv[1], args: process.argv.slice(2) }));
if (process.argv.includes("--version") || process.argv.includes("--help")) {
  process.stdout.write("Antigravity fixture ACP v1\n"); process.exit(0);
}
if (behavior === "no-acp") { process.stderr.write("Unknown subcommand: acp\n"); process.exit(1); }
let output = Promise.resolve();
function send(message) {
  const buffer = Buffer.from(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  output = output.then(async () => {
    const unicode = buffer.indexOf(Buffer.from("中"));
    const cuts = behavior === "fragmented" ? [1, 12, Math.floor(buffer.length / 2), ...(unicode < 0 ? [] : [unicode + 1, unicode + 2]), buffer.length - 1, buffer.length] : [buffer.length];
    let start = 0;
    for (const end of [...new Set(cuts.filter(value => value > 0 && value <= buffer.length))].sort((a,b) => a-b)) {
      await new Promise(resolve => process.stdout.write(buffer.subarray(start, end), resolve)); start = end;
    }
  });
}
function sendBatch(messages) {
  const frame = messages.map(message => JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n").join("");
  output = output.then(() => new Promise(resolve => process.stdout.write(frame, resolve)));
}
const geminiModels = [
  { value: "gemini-4-neon", name: "Gemini 4 Neon" }, { value: "gemini-4-carbon", name: "Gemini 4 Carbon" },
  { value: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)" }, { value: "gemini-3.8-flash", name: "Gemini 3.8 Flash" }
];
const otherModels = [{ value: "claude-opus-5-5", name: "Claude Opus 5.5" },
  { value: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" }, { value: "gpt-oss-120b-medium", name: "GPT-OSS 120B (Medium)" }];
const available = (behavior === "no-gemini" ? otherModels : [...geminiModels, ...otherModels]).filter(model => !modelIds || modelIds.includes(model.value));
const modelId = behavior === "dynamic-selectors" ? "selected-model" : "model";
const thoughtId = behavior === "dynamic-selectors" ? "reasoning-choice" : "thought_level";
let sessionId = null, model = currentModel ?? (["non-gemini-default", "no-gemini"].includes(behavior) ? otherModels[0].value : geminiModels[0].value);
let thought = currentEffort ?? "high", promptRequest = null, thinkingOverride = null;
let scriptedReplies = 0, mcpServers = [], activeMcpCalls = new Map();
let pendingLoad = null;
// Permission fixtures edit a file inside the session's directory, as agy does;
// Fugato's boundary policy denies writes outside the job execution directory.
let sessionCwd = null;
const configs = () => [
  { id: modelId, category: "model", name: "Model", type: "select", currentValue: model,
    options: behavior === "dynamic-selectors" ? [{ group: "models", name: "Models", options: available }] : available },
  { id: thoughtId, category: "thought_level", name: "Thinking Level", type: "select", currentValue: thought,
    options: (thinkingOverride ?? (model === "gemini-3.8-flash" ? ["low", "medium"] : ["low", "medium", "high", "xhigh"])).map(value => ({ value, name: value[0].toUpperCase() + value.slice(1) })) },
  { id: "mode", category: "mode", name: "Mode", type: "select", currentValue: "default",
    options: ["default", "accept-edits", "auto", "plan"].map(value => ({ value, name: value })) }
];
const update = (data, id = sessionId) => send({ method: "session/update", params: { sessionId: id, update: data } });
const configNotification = () => ({ method: "session/update", params: { sessionId, update: { sessionUpdate: "config_option_update", configOptions: configs() } } });
function failGateTimeout(id, gateName, gatePath) {
  const message = `Fake Antigravity timed out after ${gateTimeoutMs}ms waiting for ${gateName} (${gatePath}).`;
  if (id !== undefined) send({ id, error: { code: -32001, message } });
  process.stderr.write(`${message}\n`);
  output.finally(() => process.exit(1));
}
function sessionReply(id, loaded = false, startedAt = Date.now()) {
  if (sessionGate && !fs.existsSync(sessionGate)) {
    if (Date.now() - startedAt >= gateTimeoutMs) {
      failGateTimeout(id, "sessionGate", sessionGate);
      return;
    }
    setTimeout(() => sessionReply(id, loaded, startedAt), 10);
    return;
  }
  const suffix = loaded ? "load" : "new";
  const response = { id, result: { ...(loaded ? {} : { sessionId }), configOptions: configs() } };
  if (["config-after-" + suffix, "config-before-" + suffix, "config-before-new-only"].includes(behavior)) {
    model = "gemini-3.8-flash"; thought = "medium";
    const notification = configNotification();
    if (behavior === "config-before-new-only") delete response.result.configOptions;
    else if (behavior === "config-before-" + suffix) { model = "gemini-4-neon"; thought = "high"; }
    sendBatch(behavior === "config-after-" + suffix ? [response, notification] : [notification, response]);
  } else send(response);
}
function editCall(toolCallId, root = "/fixture") {
  const rawInput = { Path: path.join(root, "calc.py"), Target: "    return a - b", Replacement: "    return a + b" };
  return { toolCallId, name: "edit_file", title: "Correct the calculation", kind: "edit", args: rawInput, rawInput,
    locations: [{ path: rawInput.Path }], content: [{ type: "diff", path: rawInput.Path, oldText: rawInput.Target, newText: rawInput.Replacement }] };
}
// The default denial fixture ends its first prompt silently, then recovers on
// a second prompt. Individual behaviors vary the calls, ordering or outcome.
const DENIAL_BEHAVIORS = new Set(["policy-deny-resume", "policy-deny-loop", "guided-deny-silent", "mixed-denials", "outside-write-park", "deny-then-message", "resume-silent", "resume-rejected", "credential-denial"]);
let denialPrompts = 0, activeDenial = null;
function denialCall(index) {
  if (["guided-deny-silent", "mixed-denials", "resume-rejected"].includes(behavior)) return editCall("guided-edit-" + index, sessionCwd ?? "/fixture");
  if (behavior === "credential-denial") {
    const CommandLine = "git push log-target-marker -H 'Authorization: Bearer secret-marker-1' token=secret-marker-2 api_key=\"secret-marker-3\" -H 'Authorization: Basic secret-marker-4'";
    return { toolCallId: "deny-command", name: "run_command", kind: "execute", rawInput: { CommandLine } };
  }
  if (behavior === "outside-write-park") {
    const rawInput = { TargetFile: path.join(path.dirname(sessionCwd ?? "/fixture"), "outside-note.md"), CodeContent: "note\n" };
    return { toolCallId: "outside-write-" + index, name: "write_file", kind: "edit", title: "Write note", args: rawInput, rawInput };
  }
  const rawInput = { AbsolutePath: "~/.gemini/oauth_creds.json" };
  return { toolCallId: "deny-read-" + index, name: "read_file", kind: "read", title: "Read file", args: rawInput, rawInput };
}
function requestDenialCall(index) {
  activeDenial = denialCall(index);
  update({ sessionUpdate: "tool_call", ...activeDenial, status: "pending" });
  send({ id: "denial-" + index, method: "session/request_permission", params: { sessionId, toolCall: { sessionUpdate: "tool_call", ...activeDenial, status: "pending" },
    options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }] } });
}
function finish(stopReason = "end_turn", startedAt = Date.now()) {
  if (!promptRequest) return;
  if (stopReason === "end_turn" && promptGate && !fs.existsSync(promptGate)) {
    if (Date.now() - startedAt >= gateTimeoutMs) {
      const request = promptRequest; promptRequest = null;
      failGateTimeout(request.id, "promptGate", promptGate);
      return;
    }
    setTimeout(() => finish(stopReason, startedAt), 10);
    return;
  }
  if (stopReason === "end_turn" && turnUpdates) {
    for (const frame of turnUpdates) update(frame);
  } else if (stopReason === "end_turn") {
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Starting fixture work." } });
    update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Fixture reasoning 中🙂." } });
    const rawInput = { CommandLine: "python3 test_calc.py", WaitMsBeforeAsync: 5000, toolSummary: "Run calculator tests" };
    if (behavior === "command-precedence") {
      for (const [id, input, title] of [["legacy", { command: "pwd" }, "Current directory"], ["string", "ls -a", "List files"], ["title", {}, "ls -l"]]) {
        update({ sessionUpdate: "tool_call", toolCallId: id, name: "run_command", kind: "execute", status: "completed", rawInput: input, title });
      }
      rawInput.command = "legacy value";
    }
    update({ sessionUpdate: "tool_call", toolCallId: "test-command", name: "run_command", kind: "execute", status: "in_progress",
      ...(behavior === "metadata-only" ? {} : { title: behavior === "command-precedence" ? "Run calculator tests" : rawInput.CommandLine, args: rawInput, rawInput }) });
    update({ sessionUpdate: "tool_call_update", toolCallId: "test-command", status: "completed", ...(behavior === "metadata-only" ? {} : { rawOutput: { exitCode: 0, stdout: "fixture tests passed" } }) });
    update({ sessionUpdate: "tool_call", ...editCall("test-edit"), status: behavior === "failed-edit" ? "pending" : "completed" });
    if (behavior === "failed-edit") update({ sessionUpdate: "tool_call_update", toolCallId: "test-edit", status: "failed" });
    update({ sessionUpdate: "usage_update", used: 123, size: 1000000, cost: { amount: 0.03, currency: "USD" } });
    const body = JSON.stringify({ status: "completed", summary: "Antigravity fixture answer.", key_findings: ["Fixture finding"], assumptions: [], verification: ["fixture check: passed"], blockers: [], question: null });
    update({ sessionUpdate: "agent_message_chunk", messageId: "answer", content: { type: "text", text: body.slice(0, 40) } });
    update({ sessionUpdate: "agent_message_chunk", messageId: "answer", content: { type: "text", text: body.slice(40) } });
  }
  const request = promptRequest; promptRequest = null;
  const usage = stopReason === "cancelled"
    ? { inputTokens: 2068, outputTokens: 149, cachedReadTokens: 7508, cachedWriteTokens: 0, thoughtTokens: 149, totalTokens: 9725 }
    : { inputTokens: 9565, outputTokens: 87, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 46, totalTokens: 9652 };
  send({ id: request.id, result: { stopReason, ...(behavior === "no-usage" ? {} : { usage: promptUsage ?? usage }) } });
}
const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on("line", line => {
  const message = JSON.parse(line);
  if (!message.method) {
    save(value => value.serverResponses.push(message));
    if (message.id === "load-permission") { sessionReply(pendingLoad, true); return; }
    if (activeMcpCalls.has(message.id)) {
      const call = activeMcpCalls.get(message.id);
      activeMcpCalls.delete(message.id);
      const approved = message.result?.outcome?.outcome === "selected" && message.result.outcome.optionId === "allow";
      update({ ...call, sessionUpdate: "tool_call_update", status: approved ? "in_progress" : "failed" });
      if (approved) update({ ...call, sessionUpdate: "tool_call_update", status: "completed" });
      if (++scriptedReplies === mcpPermissionRequests.length) finish();
      return;
    }
    if (typeof message.id === "string" && message.id.startsWith("denial-") && activeDenial) {
      const call = activeDenial; activeDenial = null;
      const approved = message.result?.outcome?.outcome === "selected" && message.result.outcome.optionId === "allow";
      update({ ...call, sessionUpdate: "tool_call_update", status: approved ? "completed" : "failed" });
      if (behavior === "mixed-denials" && message.id === "denial-1") { requestDenialCall(2); return; }
      if (approved || behavior === "deny-then-message") { finish(); return; }
      const request = promptRequest; promptRequest = null;
      send({ id: request.id, result: { stopReason: "end_turn" } });
      return;
    }
    if (handleGrantReply(message)) return;
    if (serverRequests.length) {
      if (++scriptedReplies === serverRequests.length) finish();
    } else if (message.id === "1" && behavior !== "permission-cancel") finish();
    return;
  }
  save(value => value.requests.push(message));
  switch (message.method) {
    case "initialize":
      if (behavior === "initialize-hang") break;
      if (behavior === "invalid-json") { process.stdout.write("this is not JSON\n"); break; }
      send({ id: message.id, result: { protocolVersion: behavior === "bad-version" ? 2 : 1,
        agentInfo: { name: "Antigravity ACP Server", ...(version == null ? {} : { version }) },
        agentCapabilities: { loadSession: behavior !== "no-load" }, authMethods: [{ id: "oauth-personal", name: "Google login" }] } });
      break;
    case "session/new": {
      if (behavior === "auth-required") { send({ id: message.id, error: { code: -32000, message: "Authentication required" } }); break; }
      mcpServers = Array.isArray(message.params?.mcpServers) ? message.params.mcpServers : [];
      if (typeof message.params?.cwd === "string") sessionCwd = message.params.cwd;
      save(value => { sessionId = "agy-session-" + value.nextSession++; value.sessions.push({ sessionId, cwd: message.params.cwd }); });
      sessionReply(message.id);
      break;
    }
    case "session/load":
      sessionId = message.params.sessionId;
      if (typeof message.params?.cwd === "string") sessionCwd = message.params.cwd;
      mcpServers = Array.isArray(message.params?.mcpServers) ? message.params.mcpServers : [];
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "OLD REPLAY MUST BE EXCLUDED" } });
      update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "OLD REASONING" } });
      update({ sessionUpdate: "tool_call", toolCallId: "old-command", name: "run_command", kind: "execute", title: "false", status: "completed", rawInput: { CommandLine: "false" }, args: { CommandLine: "false" } });
      if (loadPermission) {
        pendingLoad = message.id;
        send({ id: "load-permission", method: loadPermission.method, params: { sessionId, ...loadPermission.params } });
      } else sessionReply(message.id, true);
      break;
    case "session/set_config_option": {
      const current = configs().find(value => value.id === message.params.configId);
      const values = current?.options.flatMap(value => value.options ?? [value]).map(value => value.value) ?? [];
      if (!values.includes(message.params.value)) { send({ id: message.id, error: { code: -32602, message: "Invalid config value" } }); break; }
      if (message.params.configId === modelId) { model = message.params.value; thought = "low"; }
      else thought = message.params.value;
      const response = { id: message.id, result: { configOptions: configs() } };
      if (message.params.configId === modelId && ["config-after-model", "config-before-model"].includes(behavior)) {
        thinkingOverride = ["low", "high"]; thought = "high";
        const notification = configNotification();
        if (behavior === "config-before-model") { thinkingOverride = null; thought = "low"; }
        sendBatch(behavior === "config-after-model" ? [response, notification] : [notification, response]);
      } else send(response);
      break;
    }
    case "session/prompt":
      promptRequest = message;
      if (mcpPermissionRequests.length) {
        const serverName = mcpServers[0]?.name ?? "duet_parent";
        mcpPermissionRequests.forEach((entry, index) => {
          const reqId = String(index + 1);
          const name = entry.name ?? ("mcp_" + (entry.server ?? serverName) + "_" + entry.tool + (entry.nameSuffix ?? ""));
          const rawInput = Object.hasOwn(entry, "rawInput") ? entry.rawInput : { toolSummary: "Run " + (entry.tool ?? name) };
          const args = Object.hasOwn(entry, "args") ? entry.args : rawInput;
          const toolCallId = entry.toolCallId ?? ("call_mcp_" + (index + 1));
          const base = {
            toolCallId, name, args, kind: entry.kind ?? "other", title: entry.title ?? ("Run " + name), rawInput,
            ...(entry.locations !== undefined ? { locations: entry.locations } : {}),
            ...(entry.content !== undefined ? { content: entry.content } : {})
          };
          const options = entry.options ?? [
            { optionId: "allow", name: "Allow", kind: "allow_once" },
            { optionId: "deny", name: "Deny", kind: "reject_once" }
          ];
          activeMcpCalls.set(reqId, base);
          update({ sessionUpdate: "tool_call", ...base, status: "in_progress" });
          update({ sessionUpdate: "tool_call_update", ...base, status: "pending" });
          send({ id: reqId, method: "session/request_permission", params: { sessionId, toolCall: { sessionUpdate: "tool_call", ...base, status: "pending" }, options } });
        });
        break;
      }
      if (serverRequests.length) {
        serverRequests.forEach(({ method, params, beforeUpdates = [], afterUpdates = [] }, index) => {
          for (const frame of beforeUpdates) update(frame);
          send({ id: String(index + 1), method, params: { sessionId, ...params } });
          for (const frame of afterUpdates) update(frame);
        });
        break;
      }
      if (behavior === "late-message") {
        const chunk = text => ({ method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", messageId: text, content: { type: "text", text } } } });
        sendBatch([chunk("Final answer."), { id: promptRequest.id, result: { stopReason: "end_turn" } }, chunk("Late message.")]);
        promptRequest = null;
        break;
      }
      if (DENIAL_BEHAVIORS.has(behavior)) {
        denialPrompts++;
        if (denialPrompts > 1 && behavior === "resume-rejected") {
          sendBatch([{ id: promptRequest.id, error: { code: -32602, message: "Fixture rejected the resume." } },
            { method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "After rejection." } } } }]);
          promptRequest = null;
          break;
        }
        if (denialPrompts > 1 && behavior === "resume-silent") {
          const request = promptRequest; promptRequest = null;
          send({ id: request.id, result: { stopReason: "end_turn" } });
          break;
        }
        if (denialPrompts > 1 && behavior !== "policy-deny-loop") { finish(); break; }
        if (behavior === "resume-silent" || behavior === "credential-denial") {
          for (const text of ["Model-text-marker.", " Still working."]) update({ sessionUpdate: "agent_message_chunk", messageId: "progress", content: { type: "text", text } });
        }
        requestDenialCall(denialPrompts);
        break;
      }
      if (behavior === "exit") { process.exit(7); break; }
      if (behavior === "stdout-eof") { output.then(() => process.stdout.end()); break; }
      if (["hold", "ignore-cancel"].includes(behavior)) break;
      if (["permission", "mixed-permission", "permission-cancel", "foreign-permission", "only-always", "permission-partial", "permission-unscoped"].includes(behavior)) {
        const toolCall = { sessionUpdate: "tool_call", ...editCall("edit-1", sessionCwd ?? "/fixture"), status: "pending" };
        if (behavior === "permission-partial") update(toolCall);
        const options = [];
        if (["mixed-permission", "only-always"].includes(behavior)) options.push({ optionId: "trust-forever", name: "Always allow", kind: "allow_always" });
        if (behavior !== "only-always") options.push({ optionId: "allow", name: "Allow", kind: "allow_once" });
        options.push({ optionId: "deny", name: "Deny", kind: "reject_once" });
        send({ id: "1", method: "session/request_permission", params: { sessionId: behavior === "foreign-permission" ? "unrelated-session" : sessionId,
          toolCall: ["permission-partial", "permission-unscoped"].includes(behavior) ? { toolCallId: "edit-1" } : toolCall,
          options } });
        break;
      }
      if (behavior === "unknown-request") { send({ id: "1", method: "fs/write_text_file", params: { sessionId, path: "/outside", content: "denied" } }); break; }
      if (behavior === "foreign-session") update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "FOREIGN MESSAGE" } }, "other-session");
      if (startGrantSequence()) break;
      if (behavior === "steer-bridge") { runSteerBridge(); break; }
      finish(); break;
    case "session/cancel":
      if (behavior !== "ignore-cancel") finish("cancelled");
      break;
    default:
      if (message.id !== undefined) send({ id: message.id, error: { code: -32601, message: "Method not found" } });
  }
});
input.on("close", () => { output.finally(() => process.exit(0)); });
process.stdout.on("error", () => process.exit(0));

let grantQueue = null;
function grantCommandCall(toolCallId, command) {
  const rawInput = { CommandLine: command, WaitMsBeforeAsync: 5000, toolSummary: "Run " + command };
  return { toolCallId, name: "run_command", kind: "execute", title: command, args: rawInput, rawInput };
}
function sendNextGrantCommand() {
  if (!grantQueue || grantQueue.index >= grantQueue.commands.length) { grantQueue = null; finish(); return; }
  const idx = grantQueue.index++;
  const reqId = "grant-" + (idx + 1);
  const call = grantCommandCall("grant-cmd-" + (idx + 1), grantQueue.commands[idx]);
  grantQueue.active = { reqId, call };
  const options = [
    { optionId: "allow", name: "Allow", kind: "allow_once" },
    { optionId: "deny", name: "Deny", kind: "reject_once" }
  ];
  update({ sessionUpdate: "tool_call", ...call, status: "in_progress" });
  update({ sessionUpdate: "tool_call_update", ...call, status: "pending" });
  send({ id: reqId, method: "session/request_permission", params: { sessionId, toolCall: { sessionUpdate: "tool_call", ...call, status: "pending" }, options } });
}
function startGrantSequence() {
  const sequences = {
    "grant-sequence": ["node --test tests/a.test.mjs", "node --test tests/b.test.mjs", "node --test a.mjs && echo done"],
    "grant-single-test": ["node --test tests/c.test.mjs"],
    "grant-cross-prefix": ["node --test tests/a.test.mjs", "claude plugin test plugins/codex"],
    "grant-escape-after-grant": ["node --test tests/a.test.mjs", "node --test ../outside.test.mjs"]
  };
  const commands = sequences[behavior];
  if (!commands) return false;
  grantQueue = { commands, index: 0, active: null };
  sendNextGrantCommand();
  return true;
}
function handleGrantReply(message) {
  if (!grantQueue?.active || message.id !== grantQueue.active.reqId) return false;
  const { call } = grantQueue.active;
  grantQueue.active = null;
  const approved = message.result?.outcome?.outcome === "selected" && message.result.outcome.optionId === "allow";
  update({ ...call, sessionUpdate: "tool_call_update", status: approved ? "completed" : "failed",
    ...(approved ? { rawOutput: { exitCode: 0, stdout: "ok" } } : {}) });
  sendNextGrantCommand();
  return true;
}
async function runSteerBridge() {
  const startedAt = Date.now();
  while (promptGate && !fs.existsSync(promptGate)) {
    if (!promptRequest) return;
    if (Date.now() - startedAt >= gateTimeoutMs) {
      const request = promptRequest; promptRequest = null;
      failGateTimeout(request.id, "promptGate", promptGate);
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  if (!promptRequest) return;
  const server = mcpServers[0];
  if (!server) { finish(); return; }
  const { spawn } = await import("node:child_process");
  const childEnv = { ...process.env, ...Object.fromEntries((server.env ?? []).map(({ name, value }) => [name, value])) };
  const child = spawn(server.command, server.args ?? [], { env: childEnv, stdio: ["pipe", "pipe", "pipe"] });
  const pending = new Map();
  let nextId = 1;
  let bridgeError = null;
  const failBridge = error => {
    if (bridgeError) return;
    bridgeError = error;
    for (const waiter of pending.values()) waiter.reject(error);
    pending.clear();
  };
  child.once("exit", (code, signal) => failBridge(new Error(`Steer bridge exited (${signal ?? code})`)));
  child.once("error", failBridge);
  const bridgeReader = readline.createInterface({ input: child.stdout });
  bridgeReader.on("line", line => {
    try {
      const msg = JSON.parse(line);
      const waiter = pending.get(msg.id);
      if (waiter) { pending.delete(msg.id); waiter.resolve(msg); }
    } catch {}
  });
  const call = (method, params = {}) => new Promise((resolve, reject) => {
    if (bridgeError) { reject(bridgeError); return; }
    const id = nextId++;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`Bridge timeout: ${method}`)); }, 10000);
    pending.set(id, {
      resolve: msg => { clearTimeout(timer); resolve(msg); },
      reject: error => { clearTimeout(timer); reject(error); }
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  });
  try {
    await call("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "fake-agy", version: "1" } });
    const first = await call("tools/call", { name: "workspace_list", arguments: { depth: 1 } });
    const second = await call("tools/call", { name: "workspace_list", arguments: { depth: 1 } });
    save(value => { value.steerBridgeReplies = [first.result, second.result]; });
  } finally {
    bridgeReader.close();
    try { child.stdin.end(); } catch {}
    try { child.kill("SIGKILL"); } catch {}
  }
  finish();
}
