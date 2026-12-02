import './test-environment.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { makeTempDir, run, waitForCondition } from './helpers.mjs';
import { classifyKnownBlockers, toolCallBlockers } from '../plugins/codex/scripts/lib/blockers.mjs';
import { answerQuestion, askParentQuestion, directReport, envelopeBytes, fullReport, progressSnapshot, PARENT_BRIDGE_ENV } from '../plugins/codex/scripts/lib/job-runtime.mjs';
import { readJobFile, updateJob, writeJobFile } from '../plugins/codex/scripts/lib/state.mjs';
import { drainGeminiNotes, finalizeUnconsumedGeminiNotes, handoffSteering, queueGeminiNote } from '../plugins/codex/scripts/lib/steering.mjs';
import { buildWorkerReport, parseStructuredReport } from '../plugins/codex/scripts/lib/worker-report.mjs';
import { isC2Report } from '../plugins/codex/scripts/lib/report-delivery.mjs';
import { agentMessageActivity, appendActivity, formatActivity, planActivity } from '../plugins/codex/scripts/lib/activity.mjs';
import { renderJobStatusReport, renderNativeReviewResult, renderReviewResult, renderTaskResult } from '../plugins/codex/scripts/lib/render.mjs';

const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const reportObject = { status: 'completed', summary: 'Finished.', blockers: [], question: null };
function geminiJob(id, patch = {}) {
  const cwd = makeTempDir();
  const job = { id, workspaceRoot: cwd, status: 'running', threadId: 't1', turnId: 't2', ownerId: 'owner',
    sessionId: 'chair', turnSubmission: { at: new Date().toISOString() }, request: { backend: 'antigravity' }, ...patch };
  const file = writeJobFile(cwd, id, job);
  return { cwd, file, job, inbox: file.replace(/\.json$/, '.steering.json') };
}
function bridge(t, { cwd, job }, preload) {
  const script = fileURLToPath(new URL('../plugins/codex/scripts/parent-bridge-mcp.mjs', import.meta.url));
  const child = spawn(process.execPath, [...(preload ? ['--import', preload] : []), script], { cwd, stdio: ['pipe', 'pipe', 'inherit'],
    env: { ...process.env, CODEX_COMPANION_BRIDGE_BACKEND: 'antigravity', [PARENT_BRIDGE_ENV.cwd]: cwd, [PARENT_BRIDGE_ENV.jobId]: job.id } });
  const closed = once(child, 'close');
  t.after(async () => { child.kill(); await closed; });
  const replies = [];
  createInterface({ input: child.stdout }).on('line', line => replies.push(JSON.parse(line)));
  const send = message => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  const ask = (id, question) => send({ id, method: 'tools/call', params: { name: 'ask_parent', arguments: { question } } });
  return { send, ask, replies };
}

test('BRIDGE-2 successful MCP content cannot block a completed report or enter its blocker record', () => {
  const text = 'Manual excerpt: Debugger unattached. Tab 123 was closed. Private document sentence.';
  const item = { type: 'mcpToolCall', status: 'completed', server: 'documents',
    error: { message: text }, result: { isError: false, content: [{ type: 'text', text }], structuredContent: { error: text } } };
  const blockers = toolCallBlockers(item);
  assert.equal(buildWorkerReport({ status: 0, structured: parseStructuredReport(JSON.stringify(reportObject)), blockers }).status, 'completed');
  assert.deepEqual(toolCallBlockers(item), []);
  const [resultError] = toolCallBlockers({ ...item, result: { ...item.result, isError: true } });
  assert.equal(resultError.code, 'browser_tab_debugger_unattached');
  assert.equal(resultError.tabId, '123');
  assert.equal(resultError.message, 'Debugger unattached');
  assert.doesNotMatch(JSON.stringify(resultError), /Manual excerpt|Private document sentence/);
  for (const failed of [{ ...item, status: 'failed' }, { ...item, runtimeError: true }]) {
    const [record] = toolCallBlockers(failed);
    assert.equal(record.tabId, '123');
    assert.equal(record.code, 'browser_tab_debugger_unattached');
    assert.doesNotMatch(JSON.stringify(record), /Manual excerpt|Private document sentence/);
  }
});

test('BRIDGE-13 negative and contradictory tab cleanup evidence survives compact reporting', () => {
  for (const [diagnostic, expected] of [['Tab 123 was not closed.', false], ['Tab 123 was closed.', true],
    ['Tab 123 could not be closed.', false], ['Tab 123 was not closed. Tab 123 was closed successfully.', undefined],
    ['Tab 123 was inspected. Another window was closed.', undefined], ['Tab 123 was closed, but tab 456 was not closed.', true]]) {
    const blockers = classifyKnownBlockers(`Debugger unattached. ${diagnostic}`);
    const report = directReport(buildWorkerReport({ status: 0, blockers }, { jobId: 'cleanup' }));
    assert.equal(report.blockers[0].tabId, '123');
    assert.equal(report.blockers[0].closed, expected, diagnostic);
  }
});

test('BRIDGE-5 a failed bridge reply keeps the note in flight and reports uncertain delivery without replay', async t => {
  const f = geminiJob('lost-reply');
  await queueGeminiNote(f.cwd, f.job.id, 'Check this change.', { deliveryId: 'steer-7' });
  const snapshot = path.join(f.cwd, 'at-write.json');
  const preload = path.join(f.cwd, 'fail-output.mjs');
  fs.writeFileSync(preload, `import fs from 'node:fs';
    const write = process.stdout.write.bind(process.stdout);
    process.stdout.write = (chunk, ...args) => {
      if (JSON.parse(chunk).id !== 7) return write(chunk, ...args);
      fs.copyFileSync(${JSON.stringify(f.inbox)}, ${JSON.stringify(snapshot)});
      args.find(arg => typeof arg === 'function')?.(new Error('simulated lost write'));
      return false;
    };`);
  const client = bridge(t, f, preload);
  client.ask(7, ''); // The ordinary tool-error path also delivers steering.
  await waitForCondition(() => fs.existsSync(snapshot), 'bridge write', 4000);
  const [atWrite] = read(snapshot).deliveries;
  assert.equal(atWrite.status, 'submitting');
  assert.equal(atWrite.text, 'Check this change.');
  assert.deepEqual(await drainGeminiNotes(f.cwd, f.job.id), []);
  const unconsumedSteers = await finalizeUnconsumedGeminiNotes(f.cwd, f.job.id);
  assert.deepEqual(unconsumedSteers, [{ id: 'steer-7', text: atWrite.text, status: 'unknown' }]);
  const [row] = read(f.inbox).deliveries;
  assert.equal(row.status, 'unknown');
  assert.equal(typeof row.textHash, 'string');
  assert.equal(row.text, undefined);
  const receipt = await handoffSteering(f.cwd, f.job.id, { deliveryId: row.deliveryId, text: atWrite.text, sessionId: 'chair', ownerId: 'owner' });
  assert.equal(receipt.status, 'unknown');
  assert.equal(receipt.fallback, false);
  const report = directReport(buildWorkerReport({ status: 0, rawOutput: 'Finished.', unconsumedSteers }, { jobId: f.job.id }));
  assert.deepEqual(report.unconsumedSteers, unconsumedSteers);
  assert.match(report.notice, /unknown/i);
  assert.doesNotMatch(report.notice, /resend with SendMessage/i);
  assert.ok(isC2Report(report));
});

test('BRIDGE-6 cancellation targets one queued or admitted MCP request and suppresses late answers', async t => {
  const f = geminiJob('cancel-call');
  const client = bridge(t, f);
  const pending = () => readJobFile(f.file).pendingQuestion;
  client.ask(7, 'First question?');
  const first = await waitForCondition(pending, 'first question', 4000);
  client.ask(8, 'Queued question?');
  await waitForCondition(() => read(f.file).questionQueue?.length === 2, 'second ticket', 4000);
  client.send({ method: 'notifications/cancelled', params: { requestId: 8 } });
  await waitForCondition(() => read(f.file).questionQueue?.length === 1, 'queued cancellation', 3000);
  assert.equal(pending().id, first.id);
  client.send({ method: 'notifications/cancelled', params: { requestId: 7 } });
  await waitForCondition(() => !pending() && !read(f.file).questionQueue?.length, 'slot cancellation', 3000);
  assert.equal(read(f.file).lastQuestion.resolution, 'cancelled');
  assert.throws(() => answerQuestion(f.cwd, f.job.id, first.id, 'Too late', 'owner'), /no longer pending/);
  client.ask(9, 'Still listening?');
  const next = await waitForCondition(pending, 'next question', 4000);
  answerQuestion(f.cwd, f.job.id, next.id, 'Yes', 'owner');
  await waitForCondition(() => client.replies.some(reply => reply.id === 9), 'surviving response', 4000);
  assert.deepEqual(client.replies.map(reply => [reply.id, reply.result.content[0].text]), [[9, 'Yes']]);
});

test('BRIDGE-6 queue admission and the answer slot share the original question deadline', async t => {
  const start = Date.now();
  let clock = start;
  t.mock.method(Date, 'now', () => clock);
  const f = geminiJob('question-budget', { questionTimeoutSec: 900,
    pendingQuestion: { id: 'prior', text: 'Busy?', options: [], expiresAt: start + 900_000 } });
  const controller = new AbortController();
  const waiting = askParentQuestion(f.cwd, f.job.id, { question: 'Next question?' }, { signal: controller.signal });
  try {
    const deadline = read(f.file).questionQueue[0].expiresAt;
    clock += 850_000;
    updateJob(f.cwd, f.job.id, () => ({ pendingQuestion: null }));
    // Use a real-time retry bound while the job's wall clock stays advanced.
    for (let i = 0; !read(f.file).pendingQuestion && i < 100; i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(read(f.file).pendingQuestion?.expiresAt, deadline);
    clock = deadline;
    assert.throws(() => answerQuestion(f.cwd, f.job.id, read(f.file).pendingQuestion.id, 'Late', 'owner'), /no longer pending/);
    assert.equal((await waiting).resolution, 'timeout');
  } finally { controller.abort(); await waiting; }
});

test('BRIDGE-3 / RUNTIME-15 a long nested approval fits with exact predecessor recovery handles', () => {
  const predecessor = 'owner-job';
  const question = { id: 'approval-17', kind: 'action-approval', text: 'Review this proposed edit\n' + '文'.repeat(3000), options: ['Allow', 'Deny'] };
  const ownerReport = directReport({ jobId: predecessor, status: 'needs_answer', question });
  assert.equal(ownerReport.question.text, question.text);
  const pinnedAnswerCommand = "fugato answer owner-job --cwd '/workspace/quoted path' --owner owner-7 --question 'approval-17' --json";
  const blocker = { code: 'thread_busy', message: 'Predecessor has a pending approval.', predecessorJobId: predecessor,
    question: ownerReport.question, answerCommand: pinnedAnswerCommand, recoveryCommand: 'fugato status owner-job --json' };
  const refused = { jobId: 'refused-job', status: 'blocked', blockers: [blocker] };
  const compact = directReport(refused);
  assert.ok(envelopeBytes(compact) <= 2000);
  assert.ok(isC2Report(compact));
  const [reference] = compact.blockers;
  assert.equal(reference.question.id, question.id);
  assert.equal(reference.answerCommand, pinnedAnswerCommand);
  assert.equal(compact.next, pinnedAnswerCommand);
  assert.match(reference.details, /result.*owner-job.*--details/);
  assert.match(compact.details, /result.*refused-job.*--details/);
  assert.equal(fullReport(refused).blockers[0].question.text, question.text);
});

test('BRIDGE-4 only a whole report or a final report fence can replace the worker message', () => {
  const sample = '```json\n' + JSON.stringify({ ...reportObject, summary: 'Example only.' }) + '\n```';
  const question = 'Which workspace should I use?';
  const text = `${sample}\n\n${question}`;
  assert.equal(parseStructuredReport(text), null);
  const fallback = buildWorkerReport({ status: 0, rawOutput: text });
  assert.equal(fallback.status, 'needs_input');
  assert.match(fallback.question, /Which workspace/);
  const final = JSON.stringify(reportObject);
  assert.equal(parseStructuredReport(`${sample}\n\nActual result\n\n\`\`\`json\n${final}\n\`\`\``).summary, 'Finished.');
  assert.equal(parseStructuredReport(final).summary, 'Finished.');
});

test('BRIDGE-7 compact and details reports merge duplicate and distinct blocker sources before counting omissions', () => {
  const runtime = { code: 'computer_use_app_not_approved', app: 'Example', message: 'Refusal' };
  const missing = { code: 'missing_dependency', message: 'Tooling unavailable' };
  const result = { status: 0, blockers: [runtime], structured: parseStructuredReport(JSON.stringify({ ...reportObject, status: 'blocked', blockers: [missing, runtime] })) };
  let report = buildWorkerReport(result, { jobId: 'merge' });
  assert.deepEqual(report.blockers.map(b => b.code), [runtime.code, missing.code]);
  result.structured.blockers.push(...Array.from({ length: 4 }, (_, i) => ({ code: `missing_${i}`, message: 'Details'.repeat(40) })));
  report = buildWorkerReport(result, { jobId: 'merge' });
  const compact = directReport(report, { result });
  assert.equal(report.blockers.length + report.blockersOmitted, 6);
  assert.equal(compact.blockers.length + compact.blockersOmitted, 6);
  assert.equal(fullReport(report, { result }).blockers.length, 6);
  assert.ok(isC2Report(compact));
});

test('BRIDGE-8 expired unanswered slots allow steering and human status offers no answer action', async () => {
  const f = geminiJob('expired-slot', { phase: 'needs_answer', pendingQuestion: { id: 'old', text: 'Expired?', options: [], expiresAt: Date.now() - 1 } });
  assert.equal(progressSnapshot(f.job).status, 'running');
  const receipt = await handoffSteering(f.cwd, f.job.id, { deliveryId: 'fresh', text: 'Continue.', sessionId: 'chair', ownerId: 'owner' });
  assert.equal(receipt.status, 'queued');
  assert.equal(receipt.fallback, false);
  assert.doesNotMatch(renderJobStatusReport(f.job), /Waiting for an answer|Answer it|Expired\?|needs_answer/);
});

test('BRIDGE-9 plan history stays below the delivery reader limit and preserves completion counts', () => {
  const plan = Array.from({ length: 300 }, () => ({ step: '設'.repeat(80), status: 'pending' }));
  let job = {};
  for (let i = 0; i < plan.length; i++) {
    plan[i].status = 'completed';
    job = appendActivity(job, planActivity(plan));
  }
  assert.ok(Buffer.byteLength(JSON.stringify(job, null, 2)) < 16 * 1024 * 1024);
  assert.equal(job.activityTotals.events, 300);
  assert.match(formatActivity(job.activity.at(-2)), /299\/300/);
  assert.match(formatActivity(job.activity.at(-1)), /300\/300/);
  const giant = [...Array.from({ length: 2000 }, () => ({ step: 'Done', status: 'completed' })), { step: 'Active tail', status: 'inProgress' }];
  const last = appendActivity(job, planActivity(giant)).activity.at(-1);
  assert.ok(last.steps.length < giant.length);
  assert.match(formatActivity(last), /2000\/2001 · Active tail/);
});

test('BRIDGE-10 malformed reviews and stderr stay inside a Markdown fence after display cleanup', () => {
  const diagnostic = 'Unexpected output\n```\n# Worker heading\n```\x1b[0m``';
  const meta = { reviewLabel: 'Review', targetLabel: 'Fixture' };
  const rendered = [renderReviewResult({ parsed: null, rawOutput: diagnostic }, meta),
    renderReviewResult({ parsed: {}, rawOutput: diagnostic }, meta), renderNativeReviewResult({ stdout: '', stderr: diagnostic, status: 1 }, meta)];
  for (const text of rendered) {
    assert.match(text, /\n(`{6,})text\nUnexpected output\n```\n# Worker heading\n`````\n\1\n/);
  }
});

test('BRIDGE-11 a first-cut steering excerpt remains well-formed throughout compact JSON delivery', () => {
  const prefix = 'x'.repeat(239);
  const unconsumedSteers = [{ id: 'unicode', text: prefix + '😀' }];
  const report = buildWorkerReport({ rawOutput: 'Finished.', status: 0, unconsumedSteers }, { jobId: 'unicode' });
  assert.equal(report.unconsumedSteers[0].text, prefix);
  const delivered = JSON.parse(JSON.stringify(directReport(report)));
  assert.equal(delivered.unconsumedSteers[0].text, prefix);
  assert.ok(isC2Report(delivered));
});

test('BRIDGE-12 / MISC-21 / LIVE-15 shared display cleanup consumes OSC titles and links through BEL or ST', async () => {
  for (const open of ['\x1b]', '\x9d']) for (const close of ['\x07', '\x1b\\', '\x9c']) {
    const rawOutput = `ab${open}0;Title${close}cd ${open}8;;https://example.invalid${close}guide${open}8;;${close}\u200e\u200f\u061c`;
    assert.equal(renderTaskResult({ rawOutput }).trim(), 'abcd guide');
    assert.equal(agentMessageActivity(rawOutput)[0].text, 'abcd guide');
  }
  const f = geminiJob('osc-only');
  await assert.rejects(queueGeminiNote(f.cwd, f.job.id, '\x1b]0;Title\x07'), /non-empty displayable text/);
});

test('RUNTIME-5 advances the budget while the expired slot and its deadline are still present under the job lock', () => {
  const expired = { id: 'expired', text: 'Lost question?', options: [], expiresAt: Date.now() - 1000 };
  const f = geminiJob('budget-slot', { pendingQuestion: expired,
    budget: { maxMinutes: 1, consumedMs: 100, consumedTokens: 0, runningSince: null } });
  const budget = new URL('../plugins/codex/scripts/lib/job-budget.mjs', import.meta.url).href;
  const runtime = new URL('../plugins/codex/scripts/lib/job-runtime.mjs', import.meta.url).href;
  const calls = path.join(f.cwd, 'budget-calls.jsonl');
  fs.writeFileSync(path.join(f.cwd, 'budget-spy.mjs'), `
    export * from ${JSON.stringify(budget)};
    import { advanceBudget as advance } from ${JSON.stringify(budget)};
    import fs from 'node:fs';
    export function advanceBudget(job, now, options) {
      const stored = JSON.parse(fs.readFileSync(${JSON.stringify(f.file)}));
      fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ slot: job.pendingQuestion, stored: stored.pendingQuestion }) + '\\n');
      return advance(job, now, options);
    }`);
  const loader = path.join(f.cwd, 'loader.mjs');
  fs.writeFileSync(loader, `export function resolve(id, context, next) {
    if (context.parentURL === ${JSON.stringify(runtime)} && id === './job-budget.mjs')
      return { shortCircuit: true, url: new URL('./budget-spy.mjs', import.meta.url).href };
    return next(id, context);
  }`);
  const result = run(process.execPath, ['--experimental-loader', loader, '--input-type=module', '-e', `
    import { askParentQuestion } from ${JSON.stringify(runtime)};
    const controller = new AbortController();
    const waiting = askParentQuestion(process.cwd(), 'budget-slot', { question: 'Replacement?' }, { signal: controller.signal });
    controller.abort();
    await waiting;
  `], { cwd: f.cwd });
  assert.equal(result.status, 0, result.stderr);
  const [first] = fs.readFileSync(calls, 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(first, { slot: expired, stored: expired });
  assert.equal(read(f.file).questionHistory[0].resolution, 'expired');
});
