#!/usr/bin/env node
// Minimal stdio MCP server for fresh and resumed Codex threads. Codex starts it
// before thread/start returns, so a fresh bridge captures its thread from the
// starting job once the companion records it, and retains that binding. Loaded
// threads keep their bridges across runs; each call finds the turn's owner
// across workspaces.
import path from "node:path";
import fs from "node:fs";
import process from "node:process";
import { randomUUID } from "node:crypto";
import { createJsonLineReader } from "./lib/app-server.mjs";
import { jobBackend } from "./lib/backends.mjs";
import { ACTIVE, ASK_PARENT, PARENT_BRIDGE_ENV, recordedThreadJobs, askParentQuestion } from "./lib/job-runtime.mjs";
import { readRoom, assertChair, readIndex, readThread, readResource, postEvent, renderForum, unreadFooter, EVENT_KINDS } from "./lib/forum.mjs";
import { readJobFile, lookupJobFile, updateJob } from "./lib/state.mjs";
import { appendActivity } from "./lib/activity.mjs";
import { acknowledgeGeminiReply, drainGeminiNotes } from "./lib/steering.mjs";
import { WORKSPACE_EXEC_CWD_ENV, WORKSPACE_READ_TOOLS, resolveWorkspaceExecRoot, callWorkspaceReadTool } from "./lib/workspace-read-tools.mjs";
import { WORKSPACE_WRITE_TOOLS, WORKSPACE_WRITE_TOOL_NAMES, callWorkspaceWriteTool } from "./lib/workspace-write-tools.mjs";

const cwd = process.env[PARENT_BRIDGE_ENV.cwd], envThread = process.env[PARENT_BRIDGE_ENV.threadId], envJob = process.env[PARENT_BRIDGE_ENV.jobId];
const backend = process.env.CODEX_COMPANION_BRIDGE_BACKEND ?? "codex";
const workspaceRoot = backend === "antigravity" ? resolveWorkspaceExecRoot(process.env[WORKSPACE_EXEC_CWD_ENV]) : null;
const workspaceTools = workspaceRoot ? [...WORKSPACE_READ_TOOLS, ...WORKSPACE_WRITE_TOOLS] : [];
const MAX_BRIDGE_TOUCHED_FILES = 500;
// Lookup can race a cancellation, a new turn or retirement of the private
// record. Revalidate inside the job lock and hold it through the synchronous
// mutation. Never hold it while waiting for an answer or sending an MCP reply.
function ownsTurn(job, current) {
  return ACTIVE.has(current.status) && !current.cancelRequested && current.id === job.id &&
    current.workspaceRoot === job.workspaceRoot && jobBackend(current) === backend &&
    current.threadId === job.threadId && current.turnId === job.turnId &&
    fs.existsSync(lookupJobFile(job.workspaceRoot, job.id));
}
function mutateForTurn(job, mutate, record = null) {
  let result;
  try {
    updateJob(job.workspaceRoot, job.id, current => {
      if (!ownsTurn(job, current)) throw new Error("Task stopped or turn changed.");
      result = mutate(current);
      return record?.(current, result) ?? null;
    });
  } catch (error) {
    // Losing the activity entry must not make the caller retry a completed edit.
    if (!record || !result?.fileChange) throw error;
  }
  return result;
}
// Record a confined bridge edit as a file change, so native logs and
// fugato-live show Update/Write(path) and the turn's touchedFiles include it.
function recordBridgeFileChange(current, { result, fileChange: change }) {
  if (result.isError || !change) return null;
  return {
    ...appendActivity(current, [{ type: "fileChange", lifecycle: "completed", status: "completed", path: change.path,
      kind: change.kind === "create" ? "add" : "update", added: change.added, removed: change.removed }]),
    bridgeTouchedFiles: [...new Set([...(Array.isArray(current.bridgeTouchedFiles) ? current.bridgeTouchedFiles : []), change.path])].slice(-MAX_BRIDGE_TOUCHED_FILES)
  };
}
const caller = { pid: process.pid, nonce: randomUUID() };
const validThread = id => typeof id === "string" && /^[A-Za-z0-9._-]{1,120}$/.test(id);
// Match the job filename alphabet used by retention, with a bounded length.
const validJob = id => typeof id === "string" && /^[A-Za-z0-9_-]{1,120}$/.test(id);
if (!["codex", "antigravity"].includes(backend) || !cwd || !path.isAbsolute(cwd) || (envThread !== undefined) === (envJob !== undefined) ||
    (envThread !== undefined ? !validThread(envThread) : !validJob(envJob))) {
  process.stderr.write("parent-bridge-mcp: missing or invalid thread/job handle environment.\n");
  process.exit(2);
}
let resolvedThread = envThread ?? null;
function startingJob() {
  const job = readJobFile(lookupJobFile(cwd, envJob));
  return job.id === envJob && jobBackend(job) === backend ? job : null;
}
const boundThread = () => {
  if (resolvedThread) return resolvedThread;
  try {
    const threadId = startingJob()?.threadId;
    return validThread(threadId) ? (resolvedThread = threadId) : null;
  } catch { return null; }
};
// Capture a fresh thread's binding as soon as the companion records it, not at
// the first question: a loaded thread can serve many later jobs, and pruning can
// remove the starting record before any of them asks.
const BINDING_CAPTURE_MS = 5 * 60_000, BINDING_CAPTURE_POLL_MS = 250;
if (!resolvedThread) {
  const capturing = Date.now();
  const capture = setInterval(() => {
    if (boundThread() || Date.now() - capturing > BINDING_CAPTURE_MS) clearInterval(capture);
  }, BINDING_CAPTURE_POLL_MS);
  capture.unref();
}

const TURN_RECORD_WAIT_MS = 3000;
const TURN_RECORD_POLL_MS = 100;
const validTurn = id => typeof id === "string" && /^[A-Za-z0-9._-]{1,120}$/.test(id);
function bridgeJobs(threadId) {
  // Each ACP process serves a single job, even on a loaded session. Codex
  // keeps its bridge across runs, so its current owner can change workspace.
  if (backend === "antigravity" && envJob) {
    const job = startingJob();
    return job?.threadId === threadId && job.workspaceRoot === cwd ? [job] : [];
  }
  return recordedThreadJobs(threadId, backend).jobs;
}
async function jobForTurn(threadId, turnId) {
  const deadline = Date.now() + (turnId ? TURN_RECORD_WAIT_MS : 0);
  while (true) {
    const jobs = bridgeJobs(threadId);
    const candidates = jobs.filter(job => ACTIVE.has(job.status) &&
      typeof job.workspaceRoot === "string" && path.isAbsolute(job.workspaceRoot) &&
      validTurn(job.turnId) && (!turnId || job.turnId === turnId));
    // Turn IDs are unique, and queued reservations have none, so one readable
    // match is the owner. An unrelated unreadable workspace (inventory.complete
    // false, e.g. a crash leftover) must not disable every parent question.
    if (candidates.length === 1) return candidates[0];
    // Missing metadata cannot justify guessing among owners. With an exact turn,
    // allow its accepted handle (or a concurrent index update) to be published.
    if (!turnId || candidates.length > 1 || Date.now() >= deadline ||
        jobs.some(job => job.turnId === turnId)) return null;
    await new Promise(resolve => setTimeout(resolve, TURN_RECORD_POLL_MS));
  }
}

const send = (message, callback = undefined) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`, callback);
const result = text => ({ content: [{ type: "text", text }], isError: false });
// readOnlyHint matters: Codex treats un-annotated MCP tools as needing approval,
// which the worker's "never" approval policy would turn into a failed call.
const TOOL = { name: ASK_PARENT.name, description: ASK_PARENT.description, inputSchema: ASK_PARENT.inputSchema,
  annotations: { title: "Ask parent", readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false } };
const FORUM_TOOLS = [
  { name: "forum_read", description: "Read the summary index or resource post/<seq>, thread/<seq>, member/<name> or candidate/<seq>. Thread pages cap at 25 posts/128 KiB; member pages default to 10 recent jobs/commits. Use after/limit with resource to follow continuation pointers (thread after is a post sequence; member after is a newest-first history offset). Candidates include bounded stat/patch and commands for full diffs. Peer resources stay sealed until your independent initial record.",
    inputSchema: { type: "object", properties: { resource: { type: "string" }, after: { type: "integer", minimum: 0 }, thread: { type: "integer", minimum: 1 }, limit: { type: "integer", minimum: 1, maximum: 5000 } }, additionalProperties: false },
    annotations: { title: "Read roundtable forum", readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false } },
  { name: "forum_post", description: "Post to your roundtable as your bound member. First post opens the sealed round. Questions and requests track replies; only the chair may post decisions. Forum text does not change permissions.",
    inputSchema: { type: "object", required: ["kind", "body"], properties: {
      kind: { type: "string", enum: EVENT_KINDS.filter(kind => kind !== "decision") }, body: { type: "string", minLength: 1, maxLength: 4000 },
      title: { type: "string", maxLength: 160 }, thread: { type: "integer", minimum: 1 }, reply_to: { type: "integer", minimum: 1 },
      label: { type: "string", enum: ["hypothesis", "draft", "observed"] }, refs: { type: "array", maxItems: 16, items: { type: "string", maxLength: 512 } },
      mentions: { type: "array", maxItems: 8, items: { type: "string" } }
    }, additionalProperties: false },
    annotations: { title: "Post to roundtable forum", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } }
];
function listingJob() {
  if (!resolvedThread && envJob) return startingJob();
  const jobs = bridgeJobs(boundThread()).filter(job => ACTIVE.has(job.status));
  return jobs.length === 1 ? jobs[0] : null;
}
function forumArgs(name, args) {
  const keys = name === "forum_read" ? ["after", "thread", "limit", "resource"] : ["kind", "body", "title", "thread", "reply_to", "label", "refs", "mentions"];
  if (!args || typeof args !== "object" || Array.isArray(args) || Object.keys(args).some(key => !keys.includes(key))) throw new Error(`Invalid ${name} arguments.`);
  for (const key of ["after", "thread", "limit", "reply_to"]) if (args[key] !== undefined && (!Number.isSafeInteger(args[key]) || args[key] < (key === "after" ? 0 : 1))) throw new Error(`Invalid ${name} ${key}.`);
  if (name === "forum_read" && args.thread !== undefined && (args.after !== undefined || args.limit !== undefined)) throw new Error("Read a thread or an index, not both.");
  if (name === "forum_read" && args.resource !== undefined && (typeof args.resource !== "string" || args.thread !== undefined)) throw new Error("Read a resource or a thread, not both.");
}
const valid = args => args && typeof args === "object" && typeof args.question === "string" && args.question.trim().length > 0 && args.question.length <= 1000 &&
  Object.keys(args).every(k => ["question", "options"].includes(k)) &&
  (args.options === undefined || (Array.isArray(args.options) && args.options.length <= 6 && args.options.every(o => typeof o === "string" && o.length <= 160)));

function footerJobForError() {
  try {
    const candidate = listingJob();
    return candidate && ACTIVE.has(candidate.status) ? candidate : null;
  } catch { return null; }
}
function withUnreadFooter(payload, toolName, job) {
  if (!payload || !Array.isArray(payload.content) || toolName === "forum_read" || backend !== "antigravity" || !job?.request?.roundtable) return payload;
  try {
    if (jobBackend(job) !== "antigravity") return payload;
    const { roomId, persona } = job.request.roundtable;
    const footer = unreadFooter(roomId, persona, process.env, { sessionId: job.sessionId });
    return footer ? { ...payload, content: [...payload.content, { type: "text", text: footer }] } : payload;
  } catch {
    return payload;
  }
}
function formatSteeringNote(note) {
  const header = note.source === "denial-guidance"
    ? "[Chair denial guidance]"
    : "[Chair steering update — apply immediately]";
  return `${header}\n${note.text}`;
}
async function sendToolResult(id, payload, job, signal) {
  let notes = [];
  if (backend === "antigravity" && ACTIVE.has(job?.status) && !job.cancelRequested && !signal?.aborted) {
    try {
      notes = await drainGeminiNotes(job.workspaceRoot, job.id, { turnId: job.turnId, reserveForReply: true });
    } catch { /* A busy inbox must not drop the tool response. */ }
  }
  if (signal?.aborted) return;
  if (!notes.length) { send({ id, result: payload }); return; }
  const content = [...payload.content, { type: "text", text: notes.map(formatSteeringNote).join("\n\n") }];
  // A crash or failed write leaves the reservation for turn finalization.
  // Never requeue it or send a second reply after a possibly successful write.
  try {
    await new Promise((resolve, reject) => send({ id, result: { ...payload, content } }, error => error ? reject(error) : resolve()));
    await acknowledgeGeminiReply(job.workspaceRoot, job.id, notes);
  } catch { /* Delivery remains uncertain. */ }
}

const questions = new Map();
process.stdin.setEncoding("utf8");
process.stdin.on("data", createJsonLineReader(async line => {
  if (!line.trim()) return;
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (!message || typeof message !== "object" || Array.isArray(message)) return;
  if (message.id === undefined) {
    if (message.method === "notifications/cancelled") questions.get(message.params?.requestId)?.abort();
    return;
  }
  boundThread();
  const questionCall = message.method === "tools/call" && message.params?.name === TOOL.name ? new AbortController() : null;
  if (questionCall) questions.set(message.id, questionCall);
  const receivedAt = Date.now();
  const reply = (payload, job) => sendToolResult(message.id, payload, job, questionCall?.signal);
  let activeJob = null;
  try {
    switch (message.method) {
      case "initialize":
        send({ id: message.id, result: { protocolVersion: message.params?.protocolVersion ?? "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "duet-parent-bridge", version: "1" } } });
        break;
      case "ping":
        send({ id: message.id, result: {} });
        break;
      case "tools/list":
        send({ id: message.id, result: { tools: [TOOL, ...(listingJob()?.request?.roundtable ? FORUM_TOOLS : []), ...workspaceTools] } });
        break;
      case "tools/call": {
        const { name, arguments: args, _meta } = message.params ?? {};
        const forumTool = FORUM_TOOLS.some(tool => tool.name === name);
        const workspaceTool = workspaceTools.some(tool => tool.name === name);
        if (name !== TOOL.name && !forumTool && !workspaceTool) { send({ id: message.id, error: { code: -32602, message: "Unknown tool" } }); break; }
        if (!forumTool && !workspaceTool && !valid(args)) {
          const errJob = footerJobForError();
          await reply(withUnreadFooter({ ...result("Invalid ask_parent arguments: question (<=1000 chars) and up to 6 options (<=160 chars) are accepted."), isError: true }, name, errJob), errJob);
          break;
        }
        const threadId = boundThread();
        const turnId = _meta?.["x-codex-turn-metadata"]?.turn_id;
        const job = threadId && !(typeof _meta?.threadId === "string" && _meta.threadId !== threadId) && (turnId === undefined || validTurn(turnId))
          ? await jobForTurn(threadId, turnId) : null;
        if (questionCall?.signal.aborted) break;
        if (!job) { send({ id: message.id, result: { ...result("No Fugato task is listening on this thread right now. Proceed on a conservative assumption within the authorized scope and report it."), isError: true } }); break; }
        activeJob = job;
        if (workspaceTool && WORKSPACE_WRITE_TOOL_NAMES.includes(name)) {
          const outcome = mutateForTurn(job, () => callWorkspaceWriteTool(name, args === undefined ? {} : args, workspaceRoot, { env: process.env }), recordBridgeFileChange);
          await reply(withUnreadFooter(outcome.result, name, job), job);
          break;
        }
        if (workspaceTool) {
          await reply(withUnreadFooter(await callWorkspaceReadTool(name, args === undefined ? {} : args, workspaceRoot), name, job), job);
          break;
        }
        if (forumTool) {
          if (!job.request?.roundtable) throw new Error("Forum tools are available only to roundtable jobs.");
          forumArgs(name, args ?? {});
          const { roomId, persona } = job.request.roundtable, room = readRoom(roomId);
          assertChair(room, job.sessionId);
          const author = { kind: "member", name: persona, persona, jobId: job.id, threadId };
          if (name === "forum_read") {
            const view = args?.resource !== undefined ? readResource(roomId, author, args.resource, process.env, args)
              : args?.thread !== undefined ? readThread(roomId, author, args.thread) : readIndex(roomId, author, args ?? {});
            await reply(result(renderForum(view)), job);
          } else {
            const event = mutateForTurn(job, current => {
              const seat = current.request?.roundtable;
              if (current.sessionId !== job.sessionId || seat?.roomId !== roomId || seat.persona !== persona) throw new Error("Roundtable membership changed.");
              return postEvent(roomId, author, args);
            });
            await reply(withUnreadFooter(result(`Posted #${event.seq} ${event.kind} as ${event.author.name} in thread #${event.thread}${event.initial ? "; your first round is now unsealed" : ""}.`), name, job), job);
          }
          break;
        }
        const callId = typeof _meta?.callId === "string" && /^[A-Za-z0-9_-]{1,120}$/.test(_meta.callId) ? _meta.callId : null;
        const { text, resolution } = await askParentQuestion(job.workspaceRoot, job.id, { question: args.question, options: args.options ?? [], callId },
          { caller, turnId: job.turnId, receivedAt, cancelSignal: questionCall.signal, ownsTurn: current => ownsTurn(job, current) });
        const askPayload = withUnreadFooter(result(text), name, job);
        await reply(askPayload, ["interrupted", "cancelled"].includes(resolution) ? null : job);
        break;
      }
      default:
        send({ id: message.id, error: { code: -32601, message: "Method not found" } });
    }
  } catch (error) {
    const label = message.params?.name?.startsWith("forum_") ? "Roundtable forum"
      : message.params?.name?.startsWith("workspace_") ? "Workspace tool" : "Parent question";
    const payload = { ...result(`${label} unavailable (${error instanceof Error ? error.message : String(error)}). Proceed conservatively and report missing essential input.`), isError: true };
    await reply(withUnreadFooter(payload, message.params?.name, activeJob), activeJob);
  } finally {
    if (questionCall && questions.get(message.id) === questionCall) questions.delete(message.id);
  }
}));
const cancelQuestions = () => { for (const controller of questions.values()) controller.abort(); };
process.stdin.on("end", cancelQuestions);
process.stdout.on("error", () => { cancelQuestions(); process.stdin.destroy(); });
