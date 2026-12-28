// session.send runs in the sender before the recipient's queue (host d.ts
// SessionSendInput/Result). session.receive runs inside the recipient's turn;
// it is not our interception point while turn.step owns that turn's wait.
import { FRESH_ROLE_ERROR } from '../scripts/lib/command-options.mjs';
import { cleanDisplayText } from '../scripts/lib/display-text.mjs';
import { keyFor, originalOwner, ours, sameDispatch } from './native-identity.mjs';
import { bindMailbox } from './lifecycle-hooks.mjs';
import { GEMINI_AGENT_TYPE, isNativeType } from './presets.mjs';
export const GEMINI_BUSY = 'This Gemini worker is in the middle of a turn and cannot take new instructions. Wait for its report, then send again.';
const GEMINI_RESERVED_ANSWER = /^Answer\s+\S+/;
const unknownReason = (label = 'Codex') => `${label} steering outcome unknown; the message may or may not have reached the running turn and will not be resent automatically. Inspect the Fugato job before resending.`;
const geminiIdPart = value => String(value ?? '').replace(/[^A-Za-z0-9._-]/g, '').slice(0, 12) || 'x';
async function deliveryId($, session, agentId, isGemini = false) {
  if (isGemini) {
    return `g:${geminiIdPart(session)}:${geminiIdPart(agentId)}:${(await $.clock.now()).toString(36)}:${Math.random().toString(36).slice(2, 12)}`;
  }
  return `${session}:${agentId}:${await $.clock.now()}:${Math.random().toString(36).slice(2)}`;
}
function command($, state, args, input = '') {
  return { argv: ['node', `${$.plugin.root}/bin/fugato`, ...args, '--cwd', state.cwd, '--session', state.session], cwd: state.cwd, input };
}
async function resolveJob($, state) {
  const request = command($, state, ['status', '--all', '--json', '--dispatch-nonce', state.intent.nonce]);
  const result = await $.process.run(request.argv, { cwd: request.cwd, timeoutMs: 5000 });
  if (result.exitCode !== 0 || result.isStdoutTruncated) return;
  const snapshot = JSON.parse(result.stdout);
  const jobs = [...(snapshot.running ?? []), snapshot.latestFinished, ...(snapshot.recent ?? [])].filter(Boolean);
  const matches = jobs.filter(job => sameDispatch(state, job));
  if (matches.length === 1 && matches[0].sessionId === state.session && originalOwner(state, matches[0])) Object.assign(state, { jobId: matches[0].id, ownerId: matches[0].ownerId });
}
const MESSAGE_HEADER = '[Fugato queued ';
const BRIEF_HEADER = MESSAGE_HEADER + 'brief]\n';
function queueText(text, jobId, questionId) {
  if (jobId && questionId) return `${MESSAGE_HEADER}answer ${encodeURIComponent(jobId)} ${encodeURIComponent(questionId)}]\n${text}`;
  return text.startsWith(MESSAGE_HEADER) || text.startsWith('The coordinator sent a message while you were working:\n')
    ? BRIEF_HEADER + text : text;
}
export function queuedMessage(text) {
  if (text.startsWith(BRIEF_HEADER)) return { text: text.slice(BRIEF_HEADER.length) };
  const header = /^\[Fugato queued answer (\S+) (\S+)\]\n/.exec(text);
  if (!header) return { text };
  return { text: text.slice(header[0].length), jobId: decodeURIComponent(header[1]), questionId: decodeURIComponent(header[2]) };
}
// Completed agents can disappear from the live roster while their displayed
// question is still answerable by name or id. Never steer a durable-only row.
async function recipients($, to) {
  const agents = await $.agent.list().catch(() => []);
  const matches = agents.filter(agent => agent.id === to || agent.name?.toLowerCase() === to.toLowerCase());
  if (matches.length) return matches;
  // Completed agents may disappear from discovery while their binding still
  // owns a displayed question. Probe the direct binding key first so
  // id-addressed sends and store mocks without keys() never scan the store.
  const session = await $.session.id();
  const direct = await $.store.get(keyFor(session, to));
  if (direct?.agentId === to) {
    const agent = await ours($, to);
    return agent ? [{ ...agent, name: direct.name || agent.name, status: 'idle' }] : [];
  }
  let keys;
  try { keys = await $.store.keys(); } catch { return []; }
  const prefix = keyFor(session, ''), durable = [];
  for (const key of keys) if (key.startsWith(prefix)) {
    const state = await $.store.get(key);
    if (!state || key !== keyFor(session, state.agentId) || state.name?.toLowerCase() !== to.toLowerCase()) continue;
    const agent = await ours($, state.agentId);
    if (agent) durable.push({ ...agent, name: state.name || agent.name, status: 'idle' });
  }
  return durable;
}
export function registerSteering(on, hasRoleHeader) {
  on('session.send', async ($, e, next) => {
    let attempted = false, bindingDelivery = false, label = 'Codex';
    try {
      const matches = await recipients($, e.to);
      if (matches.length !== 1 || !isNativeType(matches[0].type)) return next(e);
      const isGemini = matches[0].type === GEMINI_AGENT_TYPE;
      label = isGemini ? 'Gemini' : 'Codex';
      // A running Gemini worker keeps refusing anything it cannot steer, as before
      // mid-turn steering; only `Answer <id>` reaches the ordinary queue.
      if (isGemini && matches[0].status !== 'running') return next(e);
      if (isGemini && typeof e.text === 'string' && GEMINI_RESERVED_ANSWER.test(e.text.split(/\r?\n/, 1)[0].trim())) return next(e);
      const session = await $.session.id();
      bindingDelivery = !isGemini;
      const state = await $.store.get(`native:v2:${session}:${matches[0].id}`);
      // The answer owner wait can outlive the question. Its old status is
      // not another displayed question, even before the first progress line.
      const parkedAtQuestion = state?.answer?.status === 'needs_answer'
        || (state?.status === 'needs_answer' && !(state.intent?.kind === 'answer' && !state.answer));
      // Snapshot the displayed id before any asynchronous steer or host queue
      // operation. A deferred steer always keeps its original brief intent.
      const questionId = !state?.bindingPending && state?.session === session && parkedAtQuestion
        ? state.questionId : undefined;
      const ordinary = async () => {
        if (isGemini) return { isDelivered: false, reason: GEMINI_BUSY };
        await bindMailbox($, session, matches[0].id);
        const text = typeof e.text === 'string' ? queueText(e.text, state?.jobId, questionId) : e.text;
        return next(text === e.text ? e : { ...e, text });
      };
      if (matches[0].status !== 'running' || e.agentId || typeof e.text !== 'string' || !e.text.trim() || e.text.length > 65536) return ordinary();
      if (isGemini && !cleanDisplayText(e.text).trim()) return ordinary();
      if (!state || state.session !== session || state.bindingPending || parkedAtQuestion) return ordinary();
      if (hasRoleHeader(e.text)) return { isDelivered: false, reason: FRESH_ROLE_ERROR };
      // An early send can precede the progress lookup that publishes jobId.
      // Resolve its durable launch nonce; never spawn or mutate its binding.
      if (!state.jobId && state.intent?.kind === 'task') await resolveJob($, state);
      if (!state.jobId || !state.ownerId) return ordinary();
      const id = await deliveryId($, session, matches[0].id, isGemini);
      const request = command($, state, ['steer', state.jobId, '--delivery-id', id, '--owner', state.ownerId], e.text);
      attempted = true;
      const result = await $.process.run(request.argv, { cwd: request.cwd, stdin: request.input, timeoutMs: 12000 });
      if (result.exitCode !== 0 || result.isStdoutTruncated) throw new Error('Steering receipt unavailable.');
      const receipt = JSON.parse(result.stdout);
      if (receipt.jobId !== state.jobId || receipt.deliveryId !== id || !['queued', 'applied', 'deferred', 'failed', 'unknown'].includes(receipt.status)) throw new Error('Invalid steering receipt.');
      // A running Gemini turn that cannot take a steer (no submitted turn, a
      // pending question, sealed inbox) refuses as before instead of queuing a
      // host delivery that would be refused later or start a second turn.
      if (receipt.status === 'deferred' && receipt.fallback === true) return ordinary();
      const text = `${label} steering ${receipt.status}${receipt.status === 'unknown' ? '; acknowledgement missing, message will not be replayed' : ''}.`;
      try { await $.session.append({ message: { type: 'system', content: [{ type: 'text', text }] } }); }
      catch { /* A notice failure cannot replay a durable delivery. */ }
      if (receipt.status === 'unknown') return { isDelivered: false, reason: unknownReason(label) };
      return receipt.status === 'failed' ? { isDelivered: false,
        reason: `${label} steering failed (${receipt.reason ?? 'steer_rejected'}); the message will not be resent automatically. Inspect the Fugato job before resending.` } : { isDelivered: true };
    } catch {
      // After process launch a lost receipt is ambiguous. Never release that
      // text to the host queue, which could start a second turn.
      if (attempted) return { isDelivered: false, reason: unknownReason(label) };
      return bindingDelivery ? { isDelivered: false, reason: 'Could not bind the message to this native worker.' } : next(e);
    }
  }).catch(() => ({ isDelivered: false, reason: unknownReason() }));
}
