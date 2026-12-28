import { test, expect, mock } from 'claude-code/testing';
import { commandDisplay, fitCommand } from '../hooks/command';
import type { On } from 'claude-code';
import type { CodexLiveJob, CodexLiveLine, CodexLiveMarker, CodexLiveState, ForumRoom } from '../types';
import { attention, attentionCounts, boundState, clearFinished, groupedSessions, normalizeSessions, visibleJobs, visibleSessions,
  collapseActivity, isAbsolutePath, jobSummary, jobView, liveLine, markerView, reusedAgentName, validView } from '../hooks/model';
import { activityItems, eventItem, feedItems, feedLines, feedWindow, footerLayout, headerLayout, jobRow, jobRowColor, jobState,
  normalizeFeed, paneLayout, reconcileFeed, relativePath, scrollFeed, selectedJob, messageLines, sideMargin, shortModel, togglePrompt, toggleForumPosts, width, fit, wrap, tableRow, timelineAxis, timelineSpans, emptyLines, sessionFooter, lineSpans, siteRows } from '../hooks/layout';
import { register } from '../hooks/register';
import { openPane, checkedView, isStalled, quietSites, updateFailure } from '../hooks/runtime';

const createdAt = '2026-10-18T00:00:00.000Z';
const epoch = Date.parse(createdAt);
const marker = (id = 'job-a'): CodexLiveMarker => ({ jobId: id, jobFile: `/jobs/${id}.json`,
  title: 'Codex Task', summary: `Task ${id}`, createdAt, workspaceRoot: '/workspace' });
const running = () => jobView({ id: 'job-a', status: 'running', startedAt: createdAt, sandbox: 'read-only',
  request: { model: 'gpt-6-astra', effort: 'xhigh', serviceTier: 'priority' },
  activity: [{ seq: 1, type: 'agentMessage', text: 'Inspecting the code' },
    { seq: 2, at: createdAt, type: 'commandExecution', command: 'npm test', lifecycle: 'started' }],
  result: 'must not enter state', rendered: 'must not enter state',
}, marker());

const props = { title: 'Fugato', isFocused: true, bodyColumns: 60,
  placement: 'dock' as const, scroll: { offset: 0, bodyRows: 16 }, view: {} };

// Seed an unset or explicitly replaced read; writes still reach the real state bottom and redraw.
function seed(on: On, initial: CodexLiveState, replacement?: () => CodexLiveState | undefined) {
  on('clock.now', () => ({ value: epoch }));
  on('state.get', async ($, e, next) => {
    const result = await next(e);
    if (!('value' in result) || e.key !== 'view') return result;
    const saved = (replacement?.() ?? result.value?.value ?? initial) as CodexLiveState;
    // Stand in for the poller's private transcript cache in render-only tests.
    // The poll integration tests exercise real selected-detail hydration.
    const jobs = saved.jobs.map(job => job.id === saved.selectedId && job.detailsLoaded === false
      ? initial.jobs.find(cached => cached.id === job.id) ?? job : job);
    return { value: { value: { ...saved, jobs }, version: result.value?.version ?? 0 } };
  });
}

const inlineProps = { ...props, bodyColumns: 56, placement: 'inline' as const, scroll: { offset: 0, bodyRows: 14 } };
function fourJobs(now = epoch) {
  return ['running', 'running', 'completed', 'failed'].map((status, i) => jobView({
    id: `job-${i}`, status, startedAt: createdAt, completedAt: status === 'running' ? undefined : new Date(now - 30000).toISOString(),
    activity: [{ seq: 1, type: 'agentMessage', body: Array.from({ length: 35 }, (_, n) => `Line ${n}`).join('\n') }],
  }, { ...marker(`job-${i}`), createdAt: new Date(epoch - i * 1000).toISOString() }));
}
function track(on: On) {
  const writes: CodexLiveState[] = [];
  on('state.set', async ($, e, next) => { const result = await next(e); if (e.key === 'view') writes.push(e.value as CodexLiveState); return result; });
  return writes;
}
const move = (by: number, bodyRows = 14) => ({ component: 'Pane' as const, requestId: 'fugato-live',
  offset: by < 0 ? 0 : 1, by, bodyRows, contentRows: bodyRows + 1, origin: { kind: 'person' as const } });

test('job status labels distinguish progress, attention and confirmed outcomes', async ($, on) => {
  for (const [status, word, color] of [
    ['queued', 'Queued', 'inactive'], ['running', 'Running', 'suggestion'], ['waiting', 'Waiting for Claude', 'inactive'],
    ['completed', 'Done', 'inactive'], ['failed', 'Failed', 'error'], ['blocked', 'Needs your attention', 'error'],
    ['needs_input', 'Needs your attention', 'warning'], ['interrupted', 'Stopped', 'inactive'],
  ]) expect(jobState(jobView({ id: status, status }, marker(status)))).toEqual({ word, color });
  const question = 'Use the existing API?';
  const job = jobView({ id: 'job-a', status: 'running', pendingQuestion: { text: question } }, marker());
  expect(jobState(job)).toEqual({ word: 'Question for Claude', color: 'inactive' });
  seed(on, { jobs: [job], selectedId: job.id, nowMs: epoch });
  const ui = await $.ui.mount({ plugin: 'fugato-live', surface: 'terminal', component: 'Pane', requestId: 'fugato-live', props });
  expect((await ui.find({ key: 'live-status' }))?.text).toContain('needs answer');
  expect((await ui.find({ key: 'transcript' }))?.text).toContain(question);
  await ui.unmount();
});

test('finished needs_input reports retain a terminal question separately from pending questions', () => {
  const question = 'x'.repeat(650) + ' Which deployment region should receive the fix?';
  const report = { status: 'needs_input', summary: 'A repository is required.', question };
  const captured = [{ seq: 1, type: 'agentMessage', body: report.summary, question }];
  const compactReport = { ...report, question: question.slice(0, 600) };
  expect(question.length).toBe(698);
  for (const fields of [{ report }, { activity: captured, report: compactReport },
    { result: { structured: report }, report: compactReport }]) {
    const job = jobView({ id: 'job-a', status: 'needs_input', completedAt: createdAt,
      pendingQuestion: { text: 'Obsolete pending question' }, ...fields }, marker());
    expect(job).toMatchObject({ active: false, finished: true, question: null, terminalQuestion: question });
    expect(attentionCounts([job])).toEqual({ question: 0, blocked: 1, unresolved: 0 });
    const state = boundState({ jobs: [job], selectedId: job.id, nowMs: epoch });
    expect(validView(state)).toBe(true);
    expect(jobSummary(job).terminalQuestion?.endsWith('…')).toBe(true);
    const items = feedItems(selectedJob(state)!, epoch);
    expect(items.at(-1)).toMatchObject({ key: 'terminal-question', results: [{ text: question, color: 'inactive' }] });
    expect(items.some(item => item.key === 'pending-question')).toBe(false);
    expect(feedLines(selectedJob(state)!, epoch, 1000).flatMap(line => line.spans).map(span => span.text).join('')).toContain(question);
  }
  const truncated = jobView({ id: 'job-a', status: 'needs_input',
    report: { ...report, question: 'x'.repeat(2100) } }, marker()).terminalQuestion!;
  expect(truncated.length).toBe(2000);
  expect(truncated.endsWith('…')).toBe(true);
});

test('clearing the final job hides its row and retains its record', async ($, on) => {
  const job = { ...running(), status: 'completed', completedAt: createdAt };
  seed(on, { jobs: [job], selectedId: job.id, nowMs: epoch });
  const writes = track(on);
  const ui = await $.ui.mount({ plugin: 'fugato-live', surface: 'terminal', component: 'Pane', requestId: 'fugato-live', props });
  await ui.press({ key: 'clear-finished' });
  expect(writes.at(-1)?.selectedId).toBe(null);
  expect(writes.at(-1)?.jobs.map(job => job.id)).toEqual([job.id]);
  expect((await ui.find({ key: 'empty-message' }))?.text).toBe('    No workers yet. They enter here when Claude starts one.');
  expect((await ui.find({ key: 'empty-commands' }))?.text).toBe('    /fugato:pair <task>  ·  /fugato:roundtable <task>');
  expect(emptyLines(60).slice(0, 4).map(line => width(line.spans[0]!.text))).toEqual([28, 28, 28, 28]);
  expect((await ui.find({ key: 'footer' }))?.text).toContain('this session');
  expect(await ui.find({ key: 'clear-finished' })).toBe(undefined);
  await ui.unmount();
});

test('an unreadable private job finishes from its workspace index and can be cleared', async ($, on) => {
  const clock = mock.clock(on, { now: epoch });
  const started = epoch - 109 * 3600 * 1000;
  const completedAt = new Date(started + 2000).toISOString();
  let readable = true;
  const folder = '/isolated/duet/sessions/session-a';
  const jobFile = (id: string) => `/state/workspace/jobs/${id}.json`;
  const indexFile = '/state/workspace/state.json';
  const reads: string[] = [];
  mock.env(on, { CODEX_COMPANION_HOME: '/isolated' });
  on('session.start', ($, e) => ({ cwd: e.cwd }));
  on('session.id', () => ({ value: 'session-a' }));
  on('command.register', ($, e) => ({ value: { command: e.name } }));
  on('fs.exists', () => ({ value: false }));
  on('fs.list', ($, e) => ({ value: e.path === folder ? (readable ? ['job-a'] : ['job-a', 'job-b']).map(id =>
    ({ name: `${id}.json`, kind: 'file' as const, size: 100, mtimeMs: epoch, isLink: false })) : [] }));
  on('fs.stat', () => ({ value: { kind: 'file', size: 100, mtimeMs: readable ? 1 : 2, isLink: false } }));
  on('fs.read', ($, e) => {
    reads.push(e.path);
    if (e.path.startsWith(folder + '/')) {
      const id = e.path.slice(folder.length + 1, -5);
      return { value: JSON.stringify({ ...marker(id), v: 1, jobFile: jobFile(id), createdAt: new Date(started).toISOString() }) };
    }
    if (e.path === indexFile) return { value: JSON.stringify({ jobs: ['job-a', 'job-b'].map(id => ({
      id, jobClass: 'task', sessionId: 'session-a', status: 'completed', completedAt, updatedAt: completedAt,
      summary: 'Indexed summary', request: { model: 'gpt-6-astra', effort: 'xhigh' } })) }) };
    if (e.path === jobFile('job-a') && readable) return { value: JSON.stringify({ id: 'job-a', status: 'running',
      activity: [{ seq: 1, type: 'agentMessage', text: 'Still running' }] }) };
    return { deny: 'File exceeds read limit' };
  });
  on('ui.panes', () => ({ value: [] }));
  on('ui.open', () => ({ value: { isPlaced: true } }));
  const writes = track(on);
  await $.session.start({ cwd: '/workspace', surface: 'terminal', isInteractive: true });
  await clock.advance(1000);
  expect(writes.at(-1)?.jobs[0]).toMatchObject({ active: true, detailsLoaded: true });
  expect(reads.includes(indexFile)).toBe(false);
  readable = false;
  await clock.advance(1000);
  const state = writes.at(-1)!;
  expect(reads.filter(path => path === indexFile).length).toBe(1);
  for (const id of ['job-a', 'job-b']) expect(state.jobs.find(job => job.id === id)).toMatchObject({
    status: 'completed', finished: true, active: false, completedAt, detailsUnavailable: true,
    model: 'gpt-6-astra', effort: 'xhigh', label: 'Indexed summary' });
  expect(state.jobs.find(job => job.id === 'job-a')?.events[0]?.text).toBe('Still running');
  const ui = await $.ui.mount({ plugin: 'fugato-live', surface: 'terminal', component: 'Pane', requestId: 'fugato-live',
    props: { ...props, bodyColumns: 100 } });
  const row = (await ui.find({ key: 'job-a' }))?.text;
  expect(row).toContain('✓');
  expect(row).toMatch(/Indexed summary .* astra {2}/);
  expect(row).toContain('2s');
  expect(row).toContain('━' + '─'.repeat(13));
  expect((await ui.find({ key: 'live-status' }))?.text).toContain('done · details unavailable');
  await ui.press({ key: 'clear-finished' });
  await clock.advance(10000);
  expect(await ui.find({ key: 'job-a' })).toBe(undefined);
  expect(visibleJobs(writes.at(-1)!)).toEqual([]);
  await ui.unmount();
});

test('clearing against newer state preserves jobs that ended after the click timestamp', () => {
  const jobs = ['before', 'after', 'observed-after', 'new'].map(id => jobView({ id, status: 'completed',
    completedAt: id === 'observed-after' ? undefined : new Date(epoch + (id === 'before' ? -1 : 2)).toISOString(),
  }, { ...marker(id), createdAt: new Date(epoch + (id === 'new' ? 1 : -5000)).toISOString() }));
  const cleared = clearFinished({ jobs, selectedId: 'before', nowMs: epoch + 5000,
    firstEndedAtMs: { 'observed-after': epoch + 2 },
  }, epoch);
  expect(cleared.hiddenJobIds).toEqual(['before']);
  expect(visibleJobs(cleared).map(job => job.id)).toEqual(['after', 'observed-after', 'new']);
  expect(cleared.selectedId).toBe('new');
});

test('live and unresolved members control lifecycle, pending questions, status counts and clearing', async ($, on) => {
  const old = { ...conversationTurn('old', 0), question: { text: 'Obsolete question', options: [] } };
  const latest = jobView({ id: 'latest', threadId: 'shared', status: 'waiting',
    pendingQuestion: { text: 'Continue?', options: ['Yes', { label: 'No' }] } }, marker('latest'));
  latest.createdAt = new Date(epoch + 1000).toISOString();
  const state = { jobs: [old, latest], selectedId: 'old', nowMs: epoch + 2000 };
  const session = selectedJob(state)!;
  expect(session.question).toEqual({ text: 'Continue?', options: ['Yes', 'No'] });
  expect(feedItems(session, epoch).at(-1)?.results[0]?.text).toBe('Continue?');
  expect(JSON.stringify(feedItems(session, epoch))).not.toContain('Obsolete question');
  const queued = jobView({ id: 'queued', status: 'queued' }, marker('queued'));
  const countedJobs = [...state.jobs, running(), queued];
  const sessions = groupedSessions(countedJobs);
  expect(sessions.filter(job => job.active && job.status === 'running' && !job.question).length).toBe(1);
  expect(sessions.filter(job => job.active && job.status === 'queued' && !job.question).length).toBe(1);
  expect(attentionCounts(countedJobs)).toEqual({ question: 1, blocked: 0, unresolved: 0 });
  const terminalAttention = ['needs_input', 'blocked'].map(status => jobView({ id: status, status,
    pendingQuestion: { text: 'Stale question' }, completedAt: createdAt }, marker(status)));
  const unknown = jobView({ id: 'unknown', jobClass: 'task', status: 'failed' }, marker('unknown'));
  expect(terminalAttention.map(attention)).toEqual(['blocked', 'blocked']);
  expect(terminalAttention.every(job => job.question === null && job.finished)).toBe(true);
  expect(attention(unknown)).toBe('unresolved');
  expect(attentionCounts([...countedJobs, ...terminalAttention, unknown], 3))
    .toEqual({ question: 1, blocked: 5, unresolved: 1 });
  expect(attentionCounts([])).toEqual({ question: 0, blocked: 0, unresolved: 0 });
  expect(visibleSessions(clearFinished(state, state.nowMs)).length).toBe(1);
  const done = { ...state, jobs: [old, { ...latest, status: 'needs_input', completedAt: createdAt }] };
  expect(selectedJob(done)).toMatchObject({ active: true, finished: false, lifecycleJobId: old.id });
  expect(jobView({ id: 'terminal', status: 'needs_input', pendingQuestion: { text: 'Old' } }, marker('terminal')).question).toBe(null);
  expect(feedItems(selectedJob(done)!, epoch).some(item => item.key.endsWith(':pending-question'))).toBe(true);
  expect(liveLine(done, epoch)).toEqual(liveLine({ jobs: [old] }, epoch));
  const cleared = clearFinished(done, state.nowMs);
  expect(visibleJobs(cleared).map(job => job.id)).toEqual(['old', 'latest']);
  expect(liveLine({ jobs: visibleJobs(cleared) }, epoch)).toEqual(liveLine(done, epoch));
  expect(cleared.selectedId).toBe('codex:thread:shared');
  const resumed = { ...cleared, jobs: [...cleared.jobs, conversationTurn('follow-up', 3)] };
  expect(selectedJob(resumed)?.turns.map(job => job.id)).toEqual(['old', 'latest', 'follow-up']);
  expect(jobView({ id: 'answered', status: 'waiting', pendingQuestion: { text: 'Answered', answer: '' } }, marker('answered')).question).toBe(null);

  const refusals = Array.from({ length: 7 }, (_, n) => jobView({ id: `refusal-${n}`, threadId: 'shared', status: 'blocked',
    completedAt: new Date(epoch + 3000 + n).toISOString(), result: { blockers: [{ code: 'thread_busy' }] } },
  { ...marker(`refusal-${n}`), createdAt: new Date(epoch + 3000 + n).toISOString() }));
  const refused = boundState({ ...state, jobs: [...state.jobs, ...refusals] });
  const owner = selectedJob(refused)!;
  expect(owner).toMatchObject({ active: true, finished: false, lifecycleJobId: latest.id, question: latest.question });
  expect(refused.jobs.find(job => job.id === latest.id)?.detailsLoaded).toBe(true);
  expect(refused.jobs.filter(job => job.detailsLoaded).length).toBe(5);
  expect(feedItems(owner, epoch).some(item => item.key.endsWith(':pending-question'))).toBe(true);
  expect(visibleJobs(clearFinished(refused, epoch + 10000)).length).toBe(refused.jobs.length);
  const ended = { ...state, jobs: [conversationTurn('old', 0, 'completed'), ...refusals] };
  expect(selectedJob(ended)).toMatchObject({ status: 'completed', lifecycleJobId: 'old' });
  expect(visibleJobs(clearFinished(ended, epoch + 10000))).toEqual([]);

  for (const fields of [
    { status: 'completed', result: { inferredCompletion: true, turnEnded: false } },
    { status: 'failed', result: { failureSource: 'transport', turnEnded: false } },
    { status: 'interrupted', turnId: null, turnSubmission: { at: createdAt }, result: { turnEnded: false, interruptionConfirmed: false } },
  ]) {
    const raw = { id: 'lost', jobClass: 'task', threadId: 'shared', turnId: 'turn', completedAt: createdAt, ...fields };
    const lost = jobView(raw, marker('lost'));
    expect(lost).toMatchObject({ unresolved: true, finished: false, active: false });
    expect(jobState(lost).word).toBe('Outcome unknown');
    const unresolved = boundState({ jobs: [lost, ...refusals], selectedId: 'codex:thread:shared', nowMs: epoch });
    expect(selectedJob(unresolved)?.lifecycleJobId).toBe('lost');
    expect(visibleJobs(clearFinished(unresolved, epoch + 10000)).length).toBe(unresolved.jobs.length);
    expect(jobView({ ...raw, recovered: true }, marker('lost')).finished).toBe(true);
    expect(jobView({ ...raw, result: { ...fields.result, turnEnded: true } }, marker('lost')).finished).toBe(true);
  }
  expect(jobView({ id: 'pending-cancelled', jobClass: 'task', status: 'cancelled',
    turnSubmission: { at: createdAt } }, marker('pending-cancelled')))
    .toMatchObject({ status: 'unresolved', unresolved: true, finished: false, active: false });

  const pending = { id: 'expires', status: 'running', pendingQuestion: { text: 'Continue?', expiresAt: epoch + 1000 } };
  const expires = jobView(pending, marker('expires'), true, epoch);
  expect(expires.question?.expiresAt).toBe(epoch + 1000);
  expect(jobSummary(expires).question?.expiresAt).toBe(epoch + 1000);
  expect(jobView(pending, marker('expires'), true, epoch + 1000).question).toBe(null);
  const expired = boundState({ jobs: [expires], selectedId: expires.id, nowMs: epoch + 1000 });
  expect(expired.jobs[0]?.question).toBe(null);
  expect(attentionCounts(expired.jobs).question).toBe(0);
  expect(feedItems(selectedJob(expired)!, expired.nowMs).some(item => item.key.endsWith(':pending-question'))).toBe(false);
  expect(validView({ ...expired, jobs: [{ ...expires, question: { ...expires.question, expiresAt: 'bad' } }] })).toBe(false);
  const coded = ['needs_input', 'blocked'].map((status, i) => jobView({ id: status, status, completedAt: createdAt,
    [i ? 'result' : 'report']: { blockers: [{ code: 'provider_refused' }, { code: 'ignored' }] } }, marker(status)));
  expect(coded.map(job => job.blockerCode)).toEqual(['provider_refused', 'provider_refused']);
  expect(coded.map(jobRowColor)).toEqual(['warning', 'error']);
  const codedState = boundState({ jobs: coded, selectedId: coded[0]!.id, nowMs: epoch });
  expect(validView(codedState)).toBe(true);
  expect(codedState.jobs.map(job => job.blockerCode)).toEqual(['provider_refused', 'provider_refused']);
  for (const job of coded) expect(feedLines(job, epoch, 200).flatMap(line => line.spans).map(span => span.text).join('')).toContain(job.blockerCode!);
  for (const code of ['', 'invalid code', 'bad\ncode', 'x'.repeat(65), '<bad>', 12]) {
    const malformed = jobView({ id: 'bad', status: 'blocked', report: { blockers: [{ code }] } }, marker('bad'));
    expect(malformed.blockerCode).toBe(undefined);
    expect(validView({ ...codedState, jobs: [{ ...coded[0]!, blockerCode: code }] })).toBe(false);
  }
  seed(on, codedState);
  const ui = await $.ui.mount({ plugin: 'fugato-live', surface: 'terminal', component: 'Pane', requestId: 'fugato-live', props });
  const texts = await ui.findAll({ type: 'Text' });
  const bullet = '◆ ';
  expect(texts.filter(text => text.text === bullet).map(text => text.props.color))
    .toEqual(['warning']);
  await ui.unmount();
});

test('attention keeps an old waiting worker visible with its question and orders unanswered questions by age', () => {
  const question = 'Use the existing API?';
  const jobs = [
    { id: 'waiting', status: 'waiting', ago: 720000,
      pendingQuestion: { text: question, expiresAt: epoch + 890000 } },
    { id: 'blocked', status: 'blocked', ago: 600000, completedAt: new Date(epoch - 300000).toISOString() },
    { id: 'tests', status: 'running', ago: 400000 },
    { id: 'build', status: 'running', ago: 300000 },
    { id: 'quiet', status: 'running', ago: 200000 },
  ].map(({ ago, ...job }) => jobView(job, { ...marker(job.id), createdAt: new Date(epoch - ago).toISOString() }, false, epoch));
  const state = boundState({ jobs, selectedId: 'tests', nowMs: epoch });
  const header = headerLayout(state, selectedJob(state)!, 14);
  expect(header.jobs.map(job => job.id)).toEqual(['waiting', 'blocked', 'tests']);
  expect(header.jobs[0]?.question?.text).toBe(question);
  expect(header.jobs[0]?.events).toEqual([]);
  expect(state.selectedId).toBe('tests');

  // A newer worker's older approval takes priority over worker creation order.
  const approval = jobView({ id: 'build', status: 'running', questionTimeoutSec: 60,
    pendingQuestion: { text: 'Allow access?', kind: 'approval', expiresAt: epoch + 40000 },
  }, { ...marker('build'), createdAt: jobs[3]!.createdAt }, false, epoch);
  const next = boundState({ ...state, jobs: state.jobs.map(job => job.id === 'build' ? approval : job) });
  expect(headerLayout(next, selectedJob(next)!, 14).jobs.map(job => job.id)).toEqual(['build', 'waiting', 'tests']);
  expect(headerLayout({ ...next, jobsExpanded: true }, selectedJob(next)!, 14).jobs.map(job => job.id))
    .toEqual(['build', 'waiting', 'blocked', 'quiet', 'tests']);
});

test('overlapping tool invocations remain distinct and completed jobs stop abandoned tools', () => {
  const base = { type: 'commandExecution', command: 'same', at: createdAt };
  const starts = [{ ...base, seq: 1, lifecycle: 'started' }, { ...base, seq: 2, lifecycle: 'started' }];
  const events = [...starts, { seq: 3, type: 'agentMessage', text: 'Still working' },
    { ...base, seq: 4, lifecycle: 'completed', exitCode: 1 }];
  expect(collapseActivity(events).map(event => event.seq)).toEqual([2, 3, 4]);
  const job = jobView({ id: 'a', status: 'completed', activity: events }, marker('a'));
  expect(activityItems(job).map(event => event.seq)).toEqual([2, 3, 4]);
  expect(eventItem(job.events[0]!, job, epoch).color).toBe('inactive');
  expect(eventItem(job.events.at(-1)!, job, epoch).color).toBe('error');
});

test('command outcomes retain warning and failure labels without inventing success', () => {
  for (const [status, exitCode, lifecycle, color, text] of [
    ['completed', null, 'completed', 'warning', 'exit ?'],
    ['completed', 0, 'completed', 'inactive', '✓'],
    ['completed', 9, 'completed', 'error', '✗ exit 9'],
    ['inProgress', undefined, 'started', 'suggestion', 'running —'],
    ['cancelled', undefined, 'completed', 'inactive', 'cancelled'],
  ] as const) {
    const item = eventItem({ seq: 1, type: 'commandExecution', command: 'echo check', status, exitCode, lifecycle }, running(), epoch);
    expect(item.color).toBe(color);
    expect(item.results[0]!.text).toBe(text);
  }
  const raw = '/bin/zsh -lc "node --test /workspace/tests/really-long-integration-test-file-name.mjs"';
  const job = jobView({ id: 'a', status: 'completed', completedAt: createdAt, activity: [
    { seq: 1, type: 'agentMessage', body: 'Checking the change.' },
    { seq: 2, type: 'commandExecution', command: raw, exitCode: 0, lifecycle: 'completed', durationMs: 999 },
    { seq: 3, type: 'fileChange', path: '/workspace/hooks/layout.ts', added: 6, removed: 1, status: 'completed' },
    { seq: 4, type: 'agentMessage', body: 'All checks passed.' },
  ] }, marker('a'));
  for (const columns of [100, 60, 40]) {
    const rows = feedLines(job, epoch, columns), text = rows.map(line => line.spans.map(span => span.text).join(''));
    const command = rows.findIndex(line => line.key === 'event-2-body-0');
    expect(text[command]!.startsWith('  node ')).toBe(true);
    expect(text[command]!).not.toContain('✓'); // Success is the normal case.
    expect(width(text[command]!)).toBe(columns);
    expect(rows[command + 1]?.key).toBe('event-3-body-0');
    expect(text[command + 1]!.startsWith('  edit hooks/layout.ts')).toBe(true);
    expect(text[command + 1]!.endsWith('+6 −1')).toBe(true);
    expect(text[command + 1]!).not.toContain('✓');
    expect(rows[command + 1]?.spans.some(span => span.text === '+6' && span.color === 'inactive')).toBe(true);
    expect(rows[command + 1]?.spans.some(span => span.text === '−1' && span.color === 'inactive')).toBe(true);
    expect(rows[command + 1]?.spans.some(span => span.text === 'layout.ts' && span.color === 'text')).toBe(true);
    expect(text.some(line => /[⎿└]|Done/.test(line))).toBe(false);
    const created = feedLines(jobView({ id: 'n', status: 'running', activity: [{ seq: 1, type: 'fileChange', path: '/workspace/new.ts', added: 2, removed: 0, status: 'completed' }] }, marker('n')), epoch, columns)
      .map(line => line.spans.map(span => span.text).join('')).find(line => line.includes('edit new.ts'));
    expect(created?.endsWith(' +2')).toBe(true);
    expect(rows.find(line => line.key === 'event-4-body-0')?.spans[0]).toMatchObject({ text: '✓ ', color: 'inactive' });
  }
  for (const exitCode of [9, undefined]) {
    const failed = jobView({ id: 'a', status: 'running', activity: [{ seq: 1, type: 'fileChange', path: '/workspace/layout.ts', status: 'failed', exitCode, added: 6, removed: 1 }] }, marker('a'));
    const row = feedLines(failed, epoch, 60).find(line => line.key === 'event-1-body-0')!;
    expect(row.spans.map(span => span.text).join('')).toBe('✗ edit layout.ts'.padEnd(exitCode === undefined ? 55 : 54) + (exitCode === undefined ? 'error' : 'exit 9'));
    expect(row.spans.some(span => span.text === 'layout.ts' && span.color === 'text')).toBe(true);
  }
  expect(job.events[1]?.command).toBe(raw);
  const failure = feedLines({ ...job, status: 'blocked' }, epoch, 60).find(line => line.key === 'event-4-body-0');
  expect(failure?.spans[0]).toMatchObject({ text: '✗ ', color: 'error' });
  const explored = feedItems(jobView({ id: 'a', status: 'completed', activity: [
    { seq: 1, type: 'commandExecution', command: "/bin/zsh -lc 'rg one'", exitCode: 0, lifecycle: 'completed', durationMs: 700 },
    { seq: 2, type: 'commandExecution', command: '/bin/zsh -lc "rg two"', exitCode: 0, lifecycle: 'completed', durationMs: 800 },
    { seq: 3, type: 'commandExecution', command: `/bin/zsh -lc "sed -n '1,80p' a.ts"`, exitCode: 0, lifecycle: 'completed', durationMs: 1000 },
  ] }, marker('a')), epoch).find(item => item.rowKind === 'explored');
  expect(explored?.title).toBe('explored 3 commands · rg ×2, sed');
  expect(explored?.results[0]?.text).toBe('✓ 2s');
  const environment = jobView({ id: 'a', status: 'completed', activity: [
    `/bin/zsh -lc 'LANG=C env -u TEST rg one'`, `/bin/zsh -lc 'env -i LC_ALL=C cat README.md'`,
  ].map((command, i) => ({ seq: i + 1, type: 'commandExecution', command, exitCode: 0, lifecycle: 'completed' })) }, marker('a'));
  expect(feedItems(environment, epoch).find(item => item.rowKind === 'explored')?.title).toBe('explored 2 commands · rg, cat');
});

test('legacy tool totals count all retained paired events beyond the transcript cap', () => {
  const activity = Array.from({ length: 201 }, (_, index) => [
    { seq: index * 2, type: 'commandExecution', command: `echo ${index}`, lifecycle: 'started' },
    { seq: index * 2 + 1, type: 'commandExecution', command: `echo ${index}`, lifecycle: 'completed', exitCode: 0 },
  ]).flat();
  const raw = { id: 'job-a', status: 'completed', activity };
  const job = jobView(raw, marker());
  expect(job.events.length).toBe(200);
  expect(job.toolUses).toBe(201);
  expect(jobView(raw, marker(), false).toolUses).toBe(201);
  expect(jobView({ ...raw, activityTotals: { toolUses: 999 } }, marker()).toolUses).toBe(999);
});

test('transcript projection rejects bad identities, bounds events and preserves safe Unicode content', () => {
  const activity = Array.from({ length: 230 }, (_, seq) => ({ seq, type: 'agentMessage', body: 'x'.repeat(3999) + '👩‍💻' }));
  const job = jobView({ id: 'job-a', status: 'running', activity }, marker());
  expect(JSON.stringify(running())).not.toContain('must not enter state');
  expect(job.events.length).toBe(200);
  expect(job.events[0]?.seq).toBe(30);
  expect(job.events.at(-1)?.body).toBe('x'.repeat(3999) + '…');
  const message = 'x'.repeat(4030);
  const captured = { seq: 1, type: 'agentMessage', body: 'x'.repeat(3999) + '…' };
  for (const event of [captured, { seq: 1, type: 'agentMessage', body: message }]) {
    const projected = jobView({ id: 'job-a', status: 'completed', activity: [{ ...event, seq: 1 }] }, marker());
    expect(projected.events[0]?.body?.length).toBe(4000);
    expect(eventItem(projected.events[0]!, projected, epoch).markdown?.endsWith('…')).toBe(true);
    expect(feedLines(projected, epoch, 80).flatMap(line => line.spans).map(span => span.text).join('').endsWith('…')).toBe(true);
  }
  expect(() => jobView({ id: 'other' }, marker())).toThrow();
  expect(() => markerView({ v: 1, jobId: 'a', jobFile: 'relative.json' })).toThrow();
  const absolutePaths = ['/jobs/a.json', 'C:\\Users\\x\\jobs\\a.json', 'C:/Users/x/jobs/a.json', '\\\\server\\share\\jobs\\a.json'];
  expect(absolutePaths.map(jobFile => {
    try {
      const parsed = markerView({ v: 1, jobId: 'a', jobFile, workspaceRoot: jobFile });
      return [parsed.jobFile, parsed.workspaceRoot];
    } catch { return null; }
  })).toEqual(absolutePaths.map(path => [path, path]));
  for (const path of [...absolutePaths, '/', 'C:\\', 'C:/', '\\\\server\\share']) expect(isAbsolutePath(path)).toBe(true);
  for (const path of ['', 'jobs/a.json', 'C:jobs\\a.json', '\\jobs\\a.json', '\\\\server', '\\\\server\\',
    '\\\\\\server\\share\\a.json', '/jobs/a\0.json', 'C:\\jobs\\a\0.json', '\\\\server\\share\\a\0.json']) {
    expect(isAbsolutePath(path)).toBe(false);
    expect(() => markerView({ v: 1, jobId: 'a', jobFile: path })).toThrow();
    expect(markerView({ v: 1, jobId: 'a', jobFile: '/jobs/a.json', workspaceRoot: path }).workspaceRoot).toBe(undefined);
  }
  for (const [path, root, relative] of [
    ['/workspace/src/../a.ts', '/workspace', 'a.ts'],
    ['/Workspace/a.ts', '/workspace', '/Workspace/a.ts'],
    ['/workspace/a\\b.ts', '/workspace', 'a\\b.ts'],
    ['C:\\Repo\\src\\File.ts', 'c:/repo', 'src/File.ts'],
    ['C:/REPO/src/../File.ts', 'C:\\Repo', 'File.ts'],
    ['C:/src/File.ts', 'c:\\', 'src/File.ts'],
    ['C:/Repo-other/File.ts', 'C:/Repo', 'C:/Repo-other/File.ts'],
    ['D:/Repo/File.ts', 'C:/Repo', 'D:/Repo/File.ts'],
    ['C:/Repo/../File.ts', 'C:/Repo', 'C:/Repo/../File.ts'],
    ['\\\\SERVER\\share\\repo\\src\\File.ts', '\\\\server\\SHARE\\repo', 'src/File.ts'],
    ['\\\\server\\other\\repo\\File.ts', '\\\\server\\share\\repo', '\\\\server\\other\\repo\\File.ts'],
    ['\\\\server\\share\\..\\repo\\File.ts', '\\\\server\\share\\repo', 'File.ts'],
  ]) expect(relativePath(path!, root)).toBe(relative);
  const clean = jobView({ id: 'job-a', status: 'running', activity: [{ seq: 1, type: 'agentMessage',
    body: '\u001b[31m# 修复 👩‍💻\r\n- é\u0000\u202e' }] }, marker());
  expect(clean.events[0]?.body).toBe('# 修复 👩‍💻\n- é  ');
  const rendered = feedLines(clean, epoch, 12).filter(line => line.source === 'event-1-body');
  expect(rendered.every(line => width(line.spans.map(span => span.text).join('')) <= 12)).toBe(true);
  expect(rendered.flatMap(line => line.spans).map(span => span.text).join('')).toContain('👩‍💻');
  const row = jobRow({ ...clean, agentName: '艾达 👩‍💻', lastActivityAt: createdAt,
    question: { text: '检查 é?', options: [] } }, false, 12, epoch + 120000, true);
  expect(width(row.map(span => span.text).join('')) <= 12).toBe(true);

  for (const agentName of ['Tesla-3', 'Tesla-12']) expect(reusedAgentName(jobView({ id: 'job-a', status: 'running', agentName }, marker()))).toBe(true);
  for (const agentName of [undefined, 'Tesla', 'Tesla3', 'Tesla-three', 'Tesla-3-more']) {
    expect(reusedAgentName(jobView({ id: 'job-a', status: 'running', agentName }, marker()))).toBe(false);
  }
  expect(reusedAgentName(jobView({ id: 'job-a', status: 'running' }, { ...marker(), name: 'Tesla-3' }))).toBe(true);
});

test('pane navigation preserves each selection and resumes following', async ($, on) => {
  seed(on, { jobs: fourJobs(), selectedId: 'job-0', nowMs: epoch });
  const writes = track(on);
  const ui = await $.ui.mount({ plugin: 'fugato-live', surface: 'terminal', component: 'Pane', requestId: 'fugato-live', props: inlineProps });
  await $.ui.scroll(move(-5));
  const stopped = writes.at(-1)?.feeds?.['job-0'];
  expect(stopped?.following).toBe(false);
  await ui.press({ key: 'job-1' });
  expect(writes.at(-1)?.selectedId).toBe('job-1');
  expect(writes.at(-1)?.feeds?.['job-0']?.anchor).toEqual(stopped?.anchor);
  await ui.press({ key: 'job-0' });
  await ui.press({ key: 'jump-bottom' });
  expect(writes.at(-1)?.feeds?.['job-0']?.following).toBe(true);
  expect(await ui.find({ key: 'jump-bottom' })).toBe(undefined);
  await ui.unmount();
});

test('Pane windows retained items and keeps older long bodies intact within the drawing budget', async ($, on) => {
  const job = jobView({ id: 'job-a', status: 'running', activity: Array.from({ length: 100 }, (_, seq) => ({
    seq, type: 'agentMessage', body: `${seq}: ` + 'x'.repeat(3996),
  })) }, marker());
  job.detailsUnavailable = true;
  const items = feedItems(job, epoch).filter(item => item.markdown !== undefined);
  expect(items.length).toBe(80);
  expect(items[0]?.markdown).toBe(job.events[20]?.body);
  expect(items.at(-1)?.markdown).toBe(job.events.at(-1)?.body);
  seed(on, { jobs: [job], selectedId: job.id, nowMs: epoch });
  const ui = await $.ui.mount({ plugin: 'fugato-live', surface: 'terminal', component: 'Pane', requestId: 'fugato-live', props });
  expect(JSON.stringify(await ui.drawn()).length < 100000).toBe(true);
  await $.ui.scroll(move(-17, 16));
  expect((await ui.find({ key: 'transcript' }))?.text).toContain('20:');
  await ui.unmount();
});

test('retention keeps a stopped row anchored and counts new rows even at the 80-item cap', () => {
  const job = running();
  job.events = Array.from({ length: 200 }, (_, seq) => ({ seq, type: 'agentMessage', text: `Message ${seq}` }));
  const lines = feedLines(job, epoch, 56);
  const stopped = { ...scrollFeed(lines, 8, undefined, -5, 14, 15), columns: 56 };
  const next = { ...job, events: [...job.events.slice(1), { seq: 200, type: 'agentMessage', text: 'Message 200' }] };
  const after = feedLines(next, epoch, 56);
  expect(after.length).toBe(lines.length);
  const updated = reconcileFeed(job, next, stopped, epoch);
  expect(feedWindow(after, 8, updated).lines.map(line => line.key)).toEqual(feedWindow(lines, 8, stopped).lines.map(line => line.key));
  expect(feedWindow(after, 8, updated).newLines).toBe(2); // Item plus its separator.
  expect(updated.seenLines).toBe(stopped.seenLines);
  const moved = scrollFeed(after, 8, updated, -1, 14, 15);
  expect(feedWindow(after, 8, moved).newLines).toBe(2);
  expect(scrollFeed(after, 8, moved, 15, 14, 15).following).toBe(true);
});

test('resize, plan shrink, identity-based new counts and clock ticks preserve stopped content', () => {
  const job = jobView({ id: 'a', status: 'running', startedAt: createdAt, activity: [
    { seq: 1, type: 'plan', steps: Array.from({ length: 40 }, (_, i) => `Step ${i}`) },
    { seq: 2, type: 'agentMessage', body: 'long words to wrap '.repeat(50) },
    { seq: 3, type: 'commandExecution', command: 'wait', lifecycle: 'started', at: createdAt },
  ] }, marker('a'));
  const lines = feedLines(job, epoch, 60);
  const stopped = { ...scrollFeed(lines, 8, undefined, -5, 14, 15), columns: 60 };
  const initial = feedWindow(lines, 8, stopped);
  const narrow = feedWindow(feedLines(job, epoch, 20), 8, stopped);
  expect(narrow.newLines).toBe(0);
  expect(narrow.lines[0]?.source).toBe(initial.lines[0]?.source);
  expect((narrow.lines[0]?.start ?? 0) <= stopped.anchor!.offset).toBe(true);
  const clockOnly = feedWindow(feedLines(job, epoch + 3600000, 60), 8, stopped);
  expect(clockOnly.newLines).toBe(0);
  expect(clockOnly.lines[0]?.key).toBe(initial.lines[0]?.key);
  const changed = { ...job, events: [...job.events.filter(event => event.type !== 'plan'),
    { seq: 4, type: 'plan', steps: ['One'] }, { seq: 5, type: 'agentMessage', text: 'New content' }] };
  const after = feedWindow(feedLines(changed, epoch, 60), 8, stopped);
  expect(after.offset <= after.bottom).toBe(true);
  expect(after.newLines > 0).toBe(true);
  expect(feedWindow(lines.slice(0, 2), 8, stopped).offset).toBe(0);
  expect(scrollFeed(lines.slice(0, 2), 8, stopped, 1, 14, 15).following).toBe(true);
  expect(feedWindow(feedLines(job, epoch, 1000), 100, stopped).following).toBe(true);
  expect(feedWindow(feedLines(changed, epoch, 20), 8, { ...stopped, following: true }).following).toBe(true);
});

test('cross-surface scroll uses the originating surface width and anchors survive another rendering', async ($, on) => {
  const job = jobView({ id: 'a', status: 'running', activity: [{ seq: 1, type: 'agentMessage', body: 'x'.repeat(4000) }] }, marker('a'));
  seed(on, { jobs: [job], selectedId: 'a', nowMs: epoch });
  const writes = track(on);
  on('session.surface', () => ({ value: 'terminal' }));
  const terminal = await $.ui.mount({ plugin: 'fugato-live', surface: 'terminal', component: 'Pane', requestId: 'fugato-live', props });
  const desktop = await $.ui.mount({ plugin: 'fugato-live', surface: 'desktop', component: 'Pane', requestId: 'fugato-live', props: { ...props, bodyColumns: 120 } });
  await $.ui.scroll(move(-5, 16));
  expect(writes.at(-1)?.feeds?.a?.feedOffset).toBe(feedLines(job, epoch, 60 - sideMargin(60)).length - paneLayout({ jobs: [job], selectedId: 'a', nowMs: epoch }, job, 16).rows - 5);
  expect(writes.at(-1)?.feeds?.a?.columns).toBe(60 - sideMargin(60));
  const anchor = writes.at(-1)?.feeds?.a?.anchor;
  await desktop.redraw({ ...props, bodyColumns: 100 });
  expect(writes.at(-1)?.feeds?.a?.anchor).toEqual(anchor);
  await terminal.unmount(); await desktop.unmount();
});

test('history paging reaches retained jobs, excludes cleared history and keeps tiny controls usable', async ($, on) => {
  const jobs = Array.from({ length: 20 }, (_, n) => jobView({ id: `h-${n}`, status: n ? 'completed' : 'running',
    completedAt: n ? new Date(epoch - 500000).toISOString() : undefined,
  }, { ...marker(`h-${n}`), createdAt: new Date(epoch - n * 1000).toISOString() }));
  const hidden = jobView({ id: 'hidden', status: 'completed', completedAt: new Date(epoch - 600000).toISOString() }, marker('hidden'));
  const forumRooms: ForumRoom[] = Array.from({ length: 3 }, (_, n) => ({ roomId: `rt-a-${n}`, sessionId: 'session-a',
    goal: 'Review the release', status: 'open', intensity: 'standard', members: ['critic'], createdAt, postCount: 0 }));
  const navigationState: CodexLiveState = { jobs: [jobs[0]!, { ...jobs[1]!, status: 'running', completedAt: '', active: true, finished: false }],
    forumRooms, selectedId: 'forum:rt-a-0', nowMs: epoch };
  let navigationAtWrite = -1;
  seed(on, { jobs: [hidden, ...jobs], selectedId: 'h-0', nowMs: epoch, hiddenFinishedBefore: epoch - 600000 },
    () => writes.length === navigationAtWrite ? navigationState : undefined);
  const writes = track(on);
  const ui = await $.ui.mount({ plugin: 'fugato-live', surface: 'terminal', component: 'Pane', requestId: 'fugato-live', props: inlineProps });
  const reached = new Set<string>();
  await ui.press({ key: 'toggle-jobs' });
  const pages = paneLayout({ jobs: [hidden, ...jobs], selectedId: 'h-0', nowMs: epoch, jobsExpanded: true, hiddenFinishedBefore: epoch - 600000 }, jobs[0], inlineProps.scroll.bodyRows).header.pageCount!;
  for (let page = 0; page < pages; page++) {
    const rows = await ui.findAll({ type: 'Button' });
    expect(rows.some(row => row.key === 'hidden')).toBe(false);
    for (const row of rows) if (row.key?.startsWith('h-')) reached.add(row.key);
    if (page === pages - 1) await ui.press({ key: 'h-19' });
    await ui.press({ key: 'toggle-jobs' });
  }
  expect(reached.size).toBe(20);
  expect(writes.at(-1)?.jobsExpanded).toBe(false);
  expect(writes.at(-1)?.selectedId).toBe('h-19');
  expect(await ui.find({ key: 'h-19' })).toBeDefined();
  await ui.redraw({ ...inlineProps, bodyColumns: 14, scroll: { offset: 0, bodyRows: 2 } });
  await ui.press({ key: 'toggle-jobs' });
  expect(writes.at(-1)?.selectedId).toBe('h-0');
  await ui.press({ key: 'toggle-jobs' });
  expect(writes.at(-1)?.selectedId).toBe('h-1');
  await ui.press({ key: 'clear-finished' });
  expect(writes.at(-1)?.selectedId).toBe('h-0');
  expect(visibleSessions(writes.at(-1)!).map(job => job.id)).toEqual(['h-0']);
  expect(writes.at(-1)?.jobs.length).toBe(21);
  expect(await ui.find({ key: 'clear-finished' })).toBe(undefined);
  expect(await ui.find({ key: 'toggle-jobs' })).toBe(undefined);
  navigationAtWrite = writes.length;
  await ui.redraw({ ...inlineProps, scroll: { offset: 0, bodyRows: 10 } });
  const navigation = [(await ui.find({ key: 'toggle-jobs' }))?.text];
  await ui.press({ key: 'toggle-jobs' }); navigation.push(writes.at(-1)?.selectedId ?? undefined);
  await ui.press({ key: 'h-1' }); navigation.push(writes.at(-1)?.selectedId ?? undefined);
  await ui.press({ key: 'forum:rt-a-0' }); navigation.push(writes.at(-1)?.selectedId ?? undefined);
  await ui.redraw({ ...inlineProps, scroll: { offset: 0, bodyRows: 2 } });
  for (let i = 0; i < 3; i++) {
    await ui.press({ key: 'toggle-jobs' }); navigation.push(writes.at(-1)?.selectedId ?? undefined);
  }
  expect(navigation).toEqual(['+2 more', 'h-0', 'h-1', 'forum:rt-a-0', 'h-0', 'h-1', 'forum:rt-a-2']);
  await ui.unmount();
});


function conversationTurn(id: string, n: number, status = 'running', threadId = 'shared') {
  const time = new Date(epoch + n * 1000).toISOString();
  return jobView({ id, threadId, agentName: 'Euclid', status, startedAt: time,
    completedAt: status === 'completed' ? time : undefined,
    activity: [{ seq: 1, type: 'agentMessage', body: `Activity from turn ${n}.` }],
  }, { ...marker(id), createdAt: time, summary: `Turn ${n} task.` });
}

test('same-thread turns render one selectable row and chronological transcript', async ($, on) => {
  const first = conversationTurn('first', 0, 'completed');
  const second = conversationTurn('second', 1);
  const state = { jobs: [second, first], selectedId: 'codex:thread:shared', nowMs: epoch };
  seed(on, state);
  const writes = track(on);
  const ui = await $.ui.mount({ plugin: 'fugato-live', surface: 'terminal', component: 'Pane', requestId: 'fugato-live',
    props: { ...props, scroll: { offset: 0, bodyRows: 30 } } });
  const rows = (await ui.findAll({ type: 'Button' })).filter(row => state.jobs.some(job => row.key === job.id) || row.key === 'codex:thread:shared');
  expect(rows.map(row => row.key)).toEqual(['codex:thread:shared']);
  await ui.press({ key: 'codex:thread:shared' });
  expect(writes.at(-1)?.selectedId).toBe('codex:thread:shared');
  const transcript = (await ui.find({ key: 'transcript' }))!.text;
  const positions = ['Activity from turn 0.', 'Activity from turn 1.'].map(part => transcript.indexOf(part));
  expect(positions.every(index => index >= 0)).toBe(true);
  expect(positions[0]! < positions[1]!).toBe(true);
  expect(await ui.find({ key: 'clear-finished' })).toBe(undefined);
  await ui.unmount();
});

test('unthreaded jobs stay separate and equal creation times have deterministic turn order', () => {
  const first = { ...conversationTurn('a', 0), threadId: undefined };
  const second = { ...conversationTurn('b', 0), threadId: '' };
  const third = { ...conversationTurn('c', 0), threadId: '   ' };
  expect(groupedSessions([first, second, third]).map(session => session.id)).toEqual(['a', 'b', 'c']);
  const sessions = groupedSessions([conversationTurn('z', 0), conversationTurn('a', 0)]);
  expect(sessions[0]?.turns.map(job => job.id)).toEqual(['a', 'z']);
  expect(sessions[0]?.label).toBe('Turn 0 task.');
});

test('legacy job selection and feed anchors render as their session before the first poll', async ($, on) => {
  const first = conversationTurn('first', 0, 'completed');
  first.events = [{ seq: 1, type: 'agentMessage', body: Array.from({ length: 40 }, (_, i) => `Old line ${i}`).join('\n') }];
  const second = conversationTurn('second', 1);
  const legacyLines = feedLines({ ...first, threadId: undefined }, epoch, 60);
  const legacyFeed = scrollFeed(legacyLines, 8, undefined, -20, 16, legacyLines.length);
  const state: CodexLiveState = { jobs: [conversationTurn('other', 2, 'running', 'other'), second, first],
    selectedId: 'first', nowMs: epoch, feeds: { first: { ...legacyFeed, columns: 60, rows: 8 } } };
  seed(on, state);
  const writes = track(on);
  const normalized = normalizeSessions(state);
  expect(normalized.selectedId).toBe('codex:thread:shared');
  expect(normalized.feeds?.['codex:thread:shared']?.anchor?.source).toBe('job:first:event-1-body');
  expect(normalizeSessions(normalized)).toEqual(normalized);
  const ui = await $.ui.mount({ plugin: 'fugato-live', surface: 'terminal', component: 'Pane', requestId: 'fugato-live', props });
  expect((await ui.find({ key: 'transcript' }))?.text).toContain('Old line');
  expect(await ui.find({ key: 'jump-bottom' })).not.toBe(undefined);
  expect(writes.length).toBe(0);
  await $.ui.scroll(move(-1, 16));
  expect(writes.at(-1)?.selectedId).toBe('codex:thread:shared');
  expect(writes.at(-1)?.feeds?.['codex:thread:shared']?.following).toBe(false);
  expect(writes.at(-1)?.feeds?.first).toBe(undefined);
  expect(selectedJob({ ...state, selectedId: 'removed' })?.id).toBe('codex:thread:other');
  await ui.unmount();
});

test('turn retention keeps twenty headers, five detailed turns and protects active work', async ($, on) => {
  const jobs = Array.from({ length: 23 }, (_, n) => conversationTurn(`turn-${n}`, n, 'completed'));
  const state = boundState({ jobs, selectedId: 'codex:thread:shared', nowMs: epoch,
    feeds: { 'codex:thread:shared': { feedOffset: 0, following: false, seenLines: 1000 } } });
  const selected = selectedJob(state)!;
  expect(selected.turnCount).toBe(23);
  expect(selected.turns.map(job => job.id)).toEqual(jobs.slice(3).map(job => job.id));
  expect(selected.turns.filter(job => job.detailsLoaded).map(job => job.id)).toEqual(jobs.slice(-5).map(job => job.id));
  expect(selected.turns.slice(0, 15).every(job => job.detailsOmitted && !job.events.length)).toBe(true);
  seed(on, state);
  const ui = await $.ui.mount({ plugin: 'fugato-live', surface: 'terminal', component: 'Pane', requestId: 'fugato-live', props });
  expect(await ui.find({ key: 'earlier-turns' })).toBeDefined();
  await ui.unmount();
  jobs[0] = conversationTurn('turn-0', 0);
  const protectedState = boundState({ ...state, jobs });
  expect(protectedState.jobs.length).toBe(20);
  expect(protectedState.jobs.some(job => job.id === 'turn-0' && job.active)).toBe(true);
  expect(protectedState.jobs.some(job => job.id === 'turn-22')).toBe(true);
  const active = jobs.map(job => ({ ...job, status: 'running', completedAt: '' }));
  expect(boundState({ ...state, jobs: active }).jobs.length).toBe(23);
});

test('each detailed turn exposes its prompt and hint clicks preserve the reading anchor across reload', async ($, on) => {
  const prompt = [
    'OBJECTIVE: Invalidate cached records.',
    '- Keep the existing cache API while rejecting stale results from reads started before the write.',
    '  * Preserve failed-write behavior and avoid clearing unrelated entries when a record update fails.',
    '1. Run regression checks before reporting the final result.',
    'VERIFY: npm test',
    'REPORT: Summarize the fix.',
  ].join('\n');
  const first = jobView({ id: 'prompt-first', status: 'completed', completedAt: createdAt, threadId: 'prompt',
    request: { prompt, report: true },
    activity: [{ seq: 1, type: 'agentMessage', body: Array.from({ length: 50 }, (_, i) => `Activity ${i}`).join('\n') }],
  }, marker('prompt-first'));
  const second = jobView({ id: 'prompt-second', status: 'running', threadId: 'prompt',
    request: { prompt: 'Verify the production build.' },
  }, { ...marker('prompt-second'), createdAt: new Date(epoch + 1).toISOString() });
  const state = boundState({ jobs: [first, second], selectedId: 'codex:thread:prompt', nowMs: epoch });
  const selected = selectedJob(state)!;
  const sized = { ...props, scroll: { offset: 0, bodyRows: 36 } };
  const rows = paneLayout(state, selected, sized.scroll.bodyRows).rows;
  const lines = feedLines(selected, epoch, props.bodyColumns);
  const stopped = normalizeFeed(lines, rows, { feedOffset: 1, following: false, seenLines: lines.length, columns: props.bodyColumns });
  state.feeds = { [selected.id]: stopped };
  seed(on, state);
  const writes = track(on);
  const promptRows = (feed = stopped) => feedLines(selected, epoch, props.bodyColumns, feed)
    .filter(line => line.source === 'job:prompt-first:prompt-results');
  expect(feedItems(selected, epoch).filter(item => item.prompt).map(item => item.prompt!.turnId)).toEqual([first.id, second.id]);
  expect(first.prompt).toBe(prompt);
  const brief = feedLines({ ...first, threadId: undefined, prompt: 'x'.repeat(70) }, epoch, 60);
  expect(brief.find(line => line.key === 'prompt-result-0')?.spans.map(span => span.text).join('')).toBe('❯ ' + 'x'.repeat(57) + '…');
  expect(brief.find(line => line.key === 'prompt-toggle')?.spans.map(span => span.text).join('')).toBe('  … 1 more line');
  expect(promptRows()[0]?.spans.map(span => span.text).join('')).toBe('❯ OBJECTIVE: Invalidate cached records.');
  const ownBrief = 'Review the cache repair.\nCheck saved-state recovery.\nReport observed checks.';
  const roleParagraphs = [
    'Codex reviewer role: Review the assigned changes without modifying files. Prioritize actionable correctness, regression and security findings; cite file locations and explain impact. Report checks actually run and any review limits.',
    'Codex investigator role: Investigate the assigned question without modifying files. Trace the relevant code and evidence, distinguish observations from hypotheses, and report supported conclusions with file locations and remaining uncertainty.',
    'Codex implementer role: Implement the bounded assignment in the authorized workspace. Respect owned paths and existing changes, keep the solution focused, and run appropriate verification. Report the changes, observed checks and remaining limitations.',
  ];
  const presetBriefs = roleParagraphs.map(paragraph => {
    const wrapped = `${paragraph}\n\n${ownBrief}`;
    const job = { ...first, threadId: undefined, prompt: wrapped };
    const collapsed = feedLines(job, epoch, 60);
    const expanded = feedLines(job, epoch, 60, { feedOffset: 0, following: true, seenLines: 0, expandedPromptIds: [job.id] });
    return [collapsed.find(line => line.key === 'prompt-result-0')?.spans.map(span => span.text).join(''),
      collapsed.find(line => line.key === 'prompt-toggle')?.spans.map(span => span.text).join(''),
      expanded.sources?.['prompt-results'] === wrapped + '\n', job.prompt === wrapped];
  });
  const literalBriefs = ['Codex reviewer role: My own instructions.\n\n' + ownBrief,
    roleParagraphs[0] + '\n' + ownBrief];
  expect({ presetBriefs, literalPrefixes: literalBriefs.map(prompt => feedLines({ ...first, threadId: undefined, prompt }, epoch, 60)
    .find(line => line.key === 'prompt-result-0')?.spans.map(span => span.text).join('').startsWith('❯ Codex reviewer role:')) }).toEqual({
    presetBriefs: Array.from({ length: 3 }, () => ['❯ Review the cache repair.', '  … 2 more lines', true, true]),
    literalPrefixes: [true, true],
  });
  const mount = () => $.ui.mount({ plugin: 'fugato-live', surface: 'terminal', component: 'Pane', requestId: 'fugato-live', props: sized });
  let ui = await mount();
  expect((await ui.find({ key: 'toggle-prompt-prompt-first' }))?.props.plain).toBe(true);
  await ui.press({ key: 'toggle-prompt-prompt-first' });
  const expanded = writes.at(-1)!.feeds![selected.id]!;
  expect(expanded.expandedPromptIds).toEqual([first.id]);
  expect(expanded.anchor).toEqual(stopped.anchor);
  expect(promptRows(expanded).length > 3).toBe(true);
  expect(promptRows(expanded).at(-1)!.spans.map(span => span.text).join('')).toContain(prompt.split('\n').at(-1)!);
  await ui.unmount();
  ui = await mount();
  const reloaded = JSON.parse(JSON.stringify(expanded));
  expect(reconcileFeed(selected, selected, reloaded, epoch).anchor).toEqual(stopped.anchor);
  await ui.press({ key: 'toggle-prompt-prompt-first' });
  const collapsed = writes.at(-1)!.feeds![selected.id]!;
  expect(collapsed.expandedPromptIds).toEqual([]);
  expect(collapsed.anchor).toEqual(stopped.anchor);
  await ui.unmount();
});

test('parent calls match C3 history only by callId across timeouts, approvals and missing history', () => {
  const questionHistory = [
    { id: 'timeout', callId: 'call-timeout', kind: 'question', text: 'Keep the cache expiry?', options: [], askedAt: createdAt,
      answer: 'Not an answered resolution', resolution: 'timeout' },
    { id: 'approval', callId: null, kind: 'approval', text: 'Allow the test runner?', options: [], askedAt: createdAt,
      answeredAt: createdAt, answer: 'Allow', resolution: 'answered' },
    { id: 'answered', callId: 'call-answer', kind: 'question', text: 'Keep the cache API?', options: [], askedAt: createdAt,
      answeredAt: createdAt, answer: 'Y'.repeat(2100), resolution: 'answered' },
    { id: 'legacy', kind: 'question', text: 'Legacy entry without a call ID', options: [], askedAt: createdAt,
      answeredAt: createdAt, answer: 'Must not appear', resolution: 'answered' },
  ];
  const raw = { id: 'job-a', status: 'running', questionHistory,
    pendingQuestion: { text: 'A pending question is not an answer source', answer: 'Not history', options: [] },
    activity: [
      { seq: 1, type: 'dynamicToolCall', tool: 'ask_parent', callId: 'call-timeout', lifecycle: 'started' },
      { seq: 2, type: 'dynamicToolCall', tool: 'ask_parent', callId: 'call-timeout', lifecycle: 'completed' },
      { seq: 3, type: 'mcpToolCall', server: 'duet_parent', tool: 'ask_parent', callId: 'call-answer', lifecycle: 'completed' },
      { seq: 4, type: 'dynamicToolCall', tool: 'ask_parent', callId: 'no-history', lifecycle: 'completed' },
      { seq: 5, type: 'dynamicToolCall', tool: 'ask_parent', lifecycle: 'completed' },
    ] };
  const job = jobView(raw, marker());
  expect(job.events.map(event => [event.seq, event.questionText, event.answer])).toEqual([
    [2, questionHistory[0]!.text, undefined],
    [3, questionHistory[2]!.text, 'Y'.repeat(2000)], [4, undefined, undefined], [5, undefined, undefined],
  ]);
  const items = job.events.map(event => eventItem(event, job, epoch));
  expect(items[0]!.results[1]!.text).toBe(questionHistory[0]!.text);
  expect(items[1]!.results[2]!.text).toContain('Y'.repeat(2000));
  const capped = jobView({ ...raw, questionHistory: questionHistory.slice(1) }, marker());
  expect(capped.events.map(event => [event.seq, event.answer])).toEqual([
    [2, undefined], [3, 'Y'.repeat(2000)], [4, undefined], [5, undefined],
  ]);
  const older = jobView({ ...raw, questionHistory: undefined }, marker());
  expect(older.events.every(event => event.answer === undefined && event.questionText === undefined)).toBe(true);
  expect(jobView(raw, marker(), false).events).toEqual([]);
});


test('forum posts form a two-row index and expand full bodies with stable anchors and bounded widths', () => {
  const room: ForumRoom = { roomId: 'rt-a-long', sessionId: 'session-a', goal: 'Review the proposal', status: 'open',
    intensity: 'standard', members: ['critic'], createdAt, postCount: 1, posts: [{ seq: 1, at: createdAt,
      author: { kind: 'member', name: 'critic' }, kind: 'finding', thread: 1, replyTo: null, title: 'Review notes',
      body: Array.from({ length: 9 }, (_, i) => `Body line ${i + 1}`).join('\n'), label: 'observed', refs: ['review.md'], mentions: [],
    }] };
  const root = { ...room.posts![0]!, initial: true };
  const chain = { ...room, postCount: 5, posts: [root,
    { ...root, seq: 2, initial: false, kind: 'candidate' as const, replyTo: 1, title: 'Candidate', body: 'A bounded proposal.' },
    { ...root, seq: 3, initial: false, kind: 'request' as const, replyTo: 2, mentions: ['chair'], title: 'Review', body: 'Please decide.' },
    { ...root, seq: 4, initial: false, kind: 'decision' as const, author: { kind: 'chair', name: 'chair' }, replyTo: 3, title: 'Accepted', body: 'Proceed.' },
    { ...root, seq: 5, initial: false, kind: 'idea' as const, title: '', body: 'Untitled first line\nHidden second line' },
  ] };
  const text = (line: ReturnType<typeof feedLines>[number]) => line.spans.map(span => span.text).join('');
  for (let columns = 0; columns <= 100; columns++) {
    const rendered = feedLines(chain, epoch + 60000, columns);
    const title = (seq: number) => rendered.find(line => line.key === `post:${seq}-title`)!;
    expect(rendered.length).toBe(10);
    expect(rendered.every(line => !!line.togglePostId)).toBe(true);
    expect(rendered.every(line => width(text(line)) <= columns)).toBe(true);
    const expanded = togglePrompt(chain, epoch + 60000, columns, 4, undefined, 'post:1');
    const full = feedLines(chain, epoch + 60000, columns, expanded);
    expect(full.every(line => width(text(line)) <= columns)).toBe(true);
    for (const following of [false, true]) {
      const footer = footerLayout(chain, { jobs: [], selectedId: 'forum:rt-a-long', nowMs: epoch,
        feeds: { 'forum:rt-a-long': expanded } }, columns, following, 2);
      expect(width(footer.left + (footer.toggleGap ?? '') + (footer.toggle ?? '') + footer.gap + footer.right + footer.jump) +
        (!following ? Math.min(3, Math.max(0, columns - width(footer.toggle ?? '') - width(footer.toggleGap ?? ''))) : 0) <= columns).toBe(true);
    }
    if (columns !== 60 && columns !== 100) continue;
    expect([1, 2, 3, 4, 5].map(seq => title(seq).spans[0]!.text.length)).toEqual([15, 17, 19, 19, 15]);
    expect(title(1).spans.some(span => span.text === 'Review notes' && span.bold)).toBe(true);
    expect(title(5).spans.some(span => span.text === 'Untitled first line' && !span.bold && span.color === 'text')).toBe(true);
    expect(title(1).spans.at(-1)).toMatchObject({ text: '▸', color: 'suggestion' });
    expect(full.find(line => line.key === 'post:1-title')?.spans.at(-1)?.text).toBe('▾');
    expect(full.filter(line => line.source === 'post:1-body').length).toBe(9);
    expect(full.map(text).join('\n')).toContain('refs  review.md');
    expect(full.findIndex(line => line.key === 'post:1-gap')).toBe(full.findIndex(line => line.key === 'post:1-refs') + 1);
    expect(full[full.findIndex(line => line.key === 'post:1-gap') + 1]?.key).toBe('post:2-meta');
    expect(feedWindow(full, 4, expanded).newLines).toBe(0);
    const stopped = normalizeFeed(full, 4, { ...expanded, following: false, feedOffset: 5, anchor: undefined });
    const collapsed = togglePrompt(chain, epoch, columns, 4, stopped, 'post:1');
    expect(collapsed.anchor?.source).toBe('post:1-title');
    const all = toggleForumPosts(chain, epoch, columns, 4, expanded);
    expect(all.expandedPromptIds?.length).toBe(5);
    expect(toggleForumPosts(chain, epoch, columns, 4, all).expandedPromptIds).toEqual([]);
    expect(rendered.find(line => line.key === 'post:1-meta')?.spans.some(span => span.text.includes('first record') && span.color === 'inactive')).toBe(true);
    expect(rendered.find(line => line.key === 'post:2-meta')?.spans.some(span => span.text.startsWith('candidate') && span.color === 'text')).toBe(true);
    expect(rendered.find(line => line.key === 'post:3-meta')?.spans.some(span => span.text === ' → chair' && span.color === 'warning')).toBe(true);
    expect(rendered.find(line => line.key === 'post:4-meta')?.spans.some(span => span.text.startsWith('decision') && span.color === 'suggestion')).toBe(true);
  }
  const eight = { ...room, postCount: 8, posts: Array.from({ length: 8 }, (_, i) => ({ ...root, seq: i + 1,
    body: 'First line\nSecond line\nThird line', refs: ['review.md'] })) };
  const partial = { feedOffset: 0, following: false, seenLines: 0, expandedPromptIds: ['post:3'] };
  const partialLines = feedLines(eight, epoch, 60, partial);
  const before = normalizeFeed(partialLines, 4, { ...partial, feedOffset: partialLines.findIndex(line => line.key === 'post:3-gap') });
  const all = toggleForumPosts(eight, epoch, 60, 4, before);
  const none = toggleForumPosts(eight, epoch, 60, 4, all);
  const top = (view: typeof before, rows = 4) => {
    const window = feedWindow(feedLines(eight, epoch, 60, view), rows, view);
    return [window.lines[0]?.key, view.anchor?.source, view.following, window.following];
  };
  const fittingExpand = toggleForumPosts(eight, epoch, 60, 100);
  const fitting = toggleForumPosts(eight, epoch, 60, 100, all);
  const fittingReloaded = JSON.parse(JSON.stringify(fitting));
  expect({ anchors: [top(before), top(all), top(none)], fitting: [fittingExpand.following,
    feedWindow(feedLines(eight, epoch, 60, fittingExpand), 100, fittingExpand).following, fitting.following,
    feedWindow(feedLines(eight, epoch, 60, fittingReloaded), 100, fittingReloaded).following],
    resumed: scrollFeed(feedLines(eight, epoch, 60, fitting), 100, fitting, 1, 100, 16).following }).toEqual({
    anchors: [['post:3-gap', 'post:3-gap', false, false], ['post:3-gap', 'post:3-gap', false, false],
      ['post:3-title', 'post:3-title', false, false]], fitting: [false, false, false, false], resumed: true,
  });
});

test('command cleanup follows shared vectors, redirections, heredocs and the forty-cell word limit', () => {
  const vectors = [
    [String.raw`/bin/zsh -lc "rg -n --hidden -g '!native-captures.mjs' 'codex:|codex@fugato' plugins"`, 'rg', "-n --hidden -g '!native-captures.mjs' 'codex:|codex@fugato' plugins"],
    [String.raw`/bin/zsh -lc 'rg -n -g '"'"'!x'"'"' foo'`, 'rg', "-n -g '!x' foo"],
    [String.raw`/bin/zsh -lc "git -c user.name=Ghqqqq -c user.email=a@b commit -m \"Rename main\""`, 'git', "commit -m 'Rename main'"],
    [String.raw`/bin/zsh -lc "nl -ba plugins/codex-live/hooks/poll.ts | sed -n '1,80p'"`, 'nl', '-ba plugins/codex-live/hooks/poll.ts +1'],
    [String.raw`/bin/zsh -lc "N=/x/node env -u CLAUDE_CONFIG_DIR npm_config_offline=true node --test a.mjs"`, 'node', '--test a.mjs'],
    ['/usr/bin/git status --short', 'git', 'status --short'],
    ['git diff HEAD~1 -- src', 'git', 'diff HEAD~1 -- src'],
    ['env -u TEST /bin/zsh -lc "git status"', 'git', 'status'],
    ['git -C /work/repo -c user.name=Alice status', 'git', '-C . status'],
    [String.raw`/bin/zsh -lc "cd /work/repo && npm test"`, 'cd', '. +1'],
  ];
  expect(vectors.map(([raw]) => { const { verb, args } = commandDisplay(raw!, '/work/repo', '/home/user', false); return [verb, args]; }))
    .toEqual(vectors.map(([, verb, args]) => [verb, args]));
  const scriptVectors = [
    [`/bin/zsh -lc "python3 - <<'PY'\nfrom pathlib import Path\nPY"`, 'python3', "- <<'PY'"],
    [`/bin/zsh -lc "cat > check.mjs <<'EOF'\nimport x\nEOF"`, 'cat', "> check.mjs <<'EOF'"],
    ['/bin/zsh -lc "npm test 2>&1 | tail -5"', 'npm', 'test 2>&1 +1'],
    ['/bin/zsh -lc "cd /x\nnpm test"', 'cd', '. +1'],
    ['/bin/zsh -lc "rg foo < list.txt > out.txt"', 'rg', 'foo < list.txt > out.txt'],
    ['cat <<EOF > a.txt\nhi\nEOF\necho done', 'cat', '<<EOF > a.txt +1'],
    ['sort <<< "b a"', 'sort', "<<< 'b a'"],
    ['cat <<"EOF"\nhidden && command > output\nEOF\necho done', 'cat', '<<"EOF" +1'],
    ['cat <<-EOF\n\thidden\n\tEOF\necho done', 'cat', '<<-EOF +1'],
    ["cat << 'EOF'\nhidden\nEOF", 'cat', "<< 'EOF'"],
    ["cat <<A <<'B' > /x/out\nfirst\nA\nsecond\nB\necho done", 'cat', "<<A <<'B' > out +1"],
    ["cat <<'EOF'\nhidden\nEOF_SUFFIX\nstill hidden\nEOF", 'cat', "<<'EOF'"],
    ['cat <<EOF\nunterminated body\necho hidden', 'cat', '<<EOF'],
    ['npm test 1>&2 0<&3 &>> /x/log || echo failed', 'npm', 'test 1>&2 0<&3 &>> log +1'],
    ['echo one\n\necho two; echo three | cat', 'echo', 'one +3'],
    ['echo one\\\n two\necho three', 'echo', 'one two +1'],
    ['npm test 2\\\n>&1 | tail -5', 'npm', 'test 2>&1 +1'],
    ['npm test 2>&\\\n1 | tail -5', 'npm', 'test 2>&1 +1'],
    ['npm test 2>\\\n&1 | tail -5', 'npm', 'test 2>&1 +1'],
    ['echo one &\\\n& echo two', 'echo', 'one +1'],
    ['echo ">" "2>&1" "<<EOF" "&>"', 'echo', "'>' '2>&1' '<<EOF' '&>'"],
  ];
  for (const shorten of [false, true]) {
    expect(scriptVectors.map(([raw]) => { const { verb, args } = commandDisplay(raw!, '/x', '/h', shorten); return [verb, args]; }))
      .toEqual(scriptVectors.map(([, verb, args]) => [verb, args]));
  }
  for (const operator of ['>', '>>', '<', '>&', '<&', '&>', '&>>', '>|', '2>', '1>>', '0<', '3>&', '0<&']) {
    expect(commandDisplay(`cat ${operator} "/x/a b.txt"`, '/x', '/h').args).toBe(`${operator} 'a b.txt'`);
  }
  const heredocPath = commandDisplay("cat <<'long/delimiter' > /x/leading/path/out.txt\nhidden\nlong/delimiter", '/x');
  expect(fitCommand(heredocPath.program, heredocPath.words, 39)).toEqual({ verb: 'cat', args: "<<'long/delimiter' > …/path/out.txt" });
  const redirectedPath = jobView({ id: 'a', status: 'running', request: { cwd: '/x' }, activity: [{ seq: 1,
    type: 'commandExecution', command: 'cat 2>&1 > "/x/leading/path/my file.txt"', exitCode: 0, lifecycle: 'completed' }] }, marker('a'));
  const redirectionRow = feedLines(redirectedPath, epoch, 40).find(line => line.key === 'event-1-body-0')!;
  expect(redirectionRow.spans.map(span => span.text).join('')).toBe("  cat 2>&1 > 'leading/path/my file.txt'".padEnd(40));
  expect(redirectionRow.spans.every(span => span.color !== 'text')).toBe(true); // Done, so quiet.
  const runningPath = { ...redirectedPath, events: redirectedPath.events.map(({ exitCode, ...event }) => ({ ...event, lifecycle: 'started', status: 'inProgress' })) };
  const runningRow = feedLines(runningPath, epoch, 60).find(line => line.key === 'event-1-body-0')!;
  expect(runningRow.spans[0]).toMatchObject({ text: '● ', color: 'suggestion' });
  expect(runningRow.spans).toContainEqual({ text: '2>&1', color: 'inactive' });
  expect(runningRow.spans).toContainEqual({ text: '>', color: 'inactive' });
  expect(runningRow.spans).toContainEqual({ text: "my file.txt'", color: 'text' });
  const word = 'abcdefghijklmnopqrstuvwx' + 'middle'.repeat(8) + 'last-fifteen.mjs';
  expect(commandDisplay(`node /work/repo/${word}`, '/work/repo').args).toBe(`${word.slice(0, 24)}…${word.slice(-15)}`);
  expect(width(commandDisplay(`node ${word}`).args)).toBe(40);
  expect(commandDisplay('echo $(printf "a && b") && node a.mjs', undefined, undefined, false).args).toBe("'$(printf \"a && b\")' +1");
  expect(commandDisplay('/bin/dash -l -c "git -C /work/repo status"', '/work/repo').args).toBe('-C . status');
  expect(commandDisplay('cat /home/user/cache/log.txt', '/work/repo', '/home/user').args).toBe('~/cache/log.txt');
  expect(commandDisplay('cat /Users/me/notes.txt', '/work/repo', '/Users/me').args).toBe('~/notes.txt');
  const nativePath = 'plugins/codex/tests/native-integration.mjs';
  expect(commandDisplay(`node --test ${nativePath}`).args).toBe(`--test ${nativePath}`);
  const commands = jobView({ id: 'a', status: 'running', request: { cwd: '/work/repo' }, activity: [
    { seq: 1, type: 'commandExecution', command: `node --test ${nativePath}`, exitCode: 0, lifecycle: 'completed', durationMs: 164000 },
    { seq: 2, type: 'commandExecution', command: 'git diff d26053a HEAD -- /work/repo/plugins/codex-live/hooks/forum.ts /work/repo/plugins/codex-live/hooks/layout.ts', exitCode: 0, lifecycle: 'completed', durationMs: 500 },
  ] }, marker('a'));
  const commandRow = (columns: number, key: string) => feedLines(commands, epoch, columns).find(line => line.key === key)!;
  expect(commandRow(100, 'event-1-body-0').spans.map(span => span.text).join(''))
    .toBe('  node --test plugins/codex/tests/native-integration.mjs'.padEnd(94) + '2m 44s');
  expect(commandRow(60, 'event-1-body-0').spans.map(span => span.text).join(''))
    .toBe('  node --test …/codex/tests/native-integration.mjs'.padEnd(54) + '2m 44s');
  expect(commandRow(60, 'event-2-body-0').spans.map(span => span.text).join(''))
    .toBe('  git diff d26053a HEAD -- …/hooks/forum.ts …/layout.ts'.padEnd(60));
  const spacedWord = 'a'.repeat(25) + ' ' + 'b'.repeat(20);
  expect(commandDisplay(`echo '${spacedWord}'`).args).toBe("'" + 'a'.repeat(24) + '…' + 'b'.repeat(15) + "'");
  const fortyCells = 'a'.repeat(19) + ' ' + 'b'.repeat(20);
  expect(commandDisplay(`echo '${fortyCells}'`).args).toBe(`'${fortyCells}'`);
  const compound = jobView({ id: 'a', status: 'running', activity: [{ seq: 1, type: 'commandExecution',
    command: `node ${nativePath} && npm test`, exitCode: 0, lifecycle: 'completed' }] }, marker('a'));
  const compoundLine = feedLines(compound, epoch, 40).find(line => line.key === 'event-1-body-0')!;
  expect(compoundLine.spans.map(span => span.text).join('')).toBe('  node …/tests/native-integration.mjs +1'.padEnd(40));
  const spacedPath = jobView({ id: 'a', status: 'running', request: { cwd: '/work/repo' }, activity: [{ seq: 1, type: 'commandExecution',
    command: 'cat "/work/repo/src/my file.ts"', exitCode: 0, lifecycle: 'completed' }] }, marker('a'));
  const pathLine = feedLines(spacedPath, epoch, 60).find(line => line.key === 'event-1-body-0')!;
  expect(pathLine.spans.map(span => span.text).join('')).toBe("  cat 'src/my file.ts'".padEnd(60));
  for (const raw of ['sed -i s/a/b/ target', 'find . -delete', 'rg foo . && touch output',
    "/bin/zsh -lc 'sed -i s/a/b/ target'", "/bin/zsh -lc 'rg foo . && touch output'", "/bin/zsh -lc 'BASH_ENV=./reader cat README.md'",
    'sed -n 1p -i target', 'git diff --output=output', 'rg --pre=writer foo .', 'cat README.md > output', 'BASH_ENV=./reader cat README.md',
    'cat README.md\ntouch output']) {
    const unsafe = jobView({ id: 'a', status: 'running', activity: [raw, 'cat README.md'].map((command, i) => ({ seq: i + 1,
      type: 'commandExecution', command, exitCode: 0, lifecycle: 'completed' })) }, marker('a'));
    expect(feedItems(unsafe, epoch).filter(item => item.rowKind === 'action').length).toBe(2);
    expect(feedItems(unsafe, epoch).some(item => item.rowKind === 'explored')).toBe(false);
    expect(unsafe.events[0]?.command).toBe(raw);
  }
});

test('the Gemini pane header follows dispatch, selected settings and final results', () => {
  const request = { backend: 'antigravity', model: 'gemini-4-neon', effort: 'xhigh' };
  const selected = { selectedModel: 'gemini-3.8-flash', selectedEffort: 'medium' };
  const result = { model: 'gemini-4-carbon', effort: 'high' };
  const header = (fields: Record<string, unknown>) => feedItems(jobView({ id: 'job-a', status: 'running', request, ...fields }, marker()), epoch)[0]?.title;
  expect(header({})).toContain(' · worker · gemini-4-neon xhigh');
  expect(header(selected)).toContain(' · worker · gemini-3.8-flash medium');
  expect(header({ ...selected, result, status: 'completed' })).toContain(' · worker · gemini-4-carbon high');
  expect(header({ request: { model: 'gpt-6-astra', effort: 'xhigh' }, result: { model: 'other', effort: 'low' } })).toContain(' · worker · astra xhigh');
});

test('the pane opens without a ground, by itself too, and an older Claude Code still opens it', async () => {
  for (const [isOld, isRefused] of [[false, false], [true, false], [true, true]] as const) {
    const opens: { backgroundColor?: string; focus?: true }[] = [];
    const engine = { ui: { open: async (pane: { backgroundColor?: string; focus?: true }) => {
      opens.push(pane);
      if (isOld && pane.backgroundColor || isRefused) throw new Error('Refused');
      return { isPlaced: true };
    } } } as unknown as Parameters<typeof openPane>[0];
    const result = await openPane(engine, isOld ? true : undefined).catch(error => String(error));
    expect(result).toEqual(isRefused ? 'Error: Refused' : { isPlaced: true });
    expect(opens.map(pane => pane.backgroundColor)).toEqual(isOld ? ['transparent', undefined] : ['transparent']);
    expect(opens.every(pane => !!pane.focus === isOld)).toBe(true);
  }
});

test('the pane has no ground or frame of its own and keeps one free cell beside the line', async ($, on) => {
  const opens: { backgroundColor?: string }[] = [];
  on('ui.open', ($, e) => { opens.push(e); return { value: { isPlaced: true } }; });
  on('ui.panes', () => ({ value: [] }));
  const job = running();
  const done = jobView({ id: 'b', status: 'completed', agentName: 'Curie', startedAt: createdAt, completedAt: createdAt }, marker('b'));
  seed(on, { jobs: [job, done], selectedId: job.id, nowMs: epoch, recentEndedIds: ['b'] });
  const ask = { command: 'fugato-live', args: '', origin: { kind: 'composer' as const } };
  expect(await $.command.run(ask as Parameters<typeof $.command.run>[0])).toMatchObject({ text: 'Fugato pane opened.' });
  expect(opens).toMatchObject([{ id: 'fugato-live', title: 'Fugato', backgroundColor: 'transparent' }]);
  for (const [bodyColumns, bodyRows, margin] of [[60, 30, 1], [23, 16, 0], [1, 16, 0]] as const) {
    const ui = await $.ui.mount({ plugin: 'fugato-live', surface: 'terminal', component: 'Pane', requestId: 'fugato-live',
      props: { ...props, bodyColumns, scroll: { offset: 0, bodyRows } } });
    expect((await ui.find({ key: 'pane' }))?.props).toMatchObject({ width: bodyColumns, paddingLeft: margin });
    expect(!!await ui.find({ key: 'title-gap' })).toBe(bodyRows >= 24);
    const texts = await ui.findAll({ type: 'Text' });
    expect(texts.some(text => /─{15}|[╌▏]/.test(text.text))).toBe(false);
    // `subtle` is too faint for words in every built-in theme.
    expect(texts.filter(text => text.props.color === 'subtle' && /[^\s─━]/.test(text.text)).map(text => text.text)).toEqual([]);
    await ui.unmount();
  }
});

test('Claude agents stand in the one list, under the agent that started them', () => {
  const agent = (id: string, fields: Record<string, unknown>, extra: Partial<CodexLiveJob> = {}): CodexLiveJob => ({ ...jobView({ id, status: 'running', startedAt: createdAt,
    request: { model: 'claude-opus-5-6' }, ...fields }, { ...marker(id), name: '', summary: `Task ${id}` }), id: `claude:agent:${id}`, backend: 'claude', agentId: id, threadId: undefined, ...extra });
  const parent = agent('p', { agentName: 'Noether', usage: { totalTokens: 90_000 } }, { tokenCount: 24_000 });
  const child = agent('c', { request: { model: 'claude-haiku-5-5' } }, { parentId: 'p', currentOperation: 'rg Image' });
  const lone = agent('l', { status: 'completed' }, { parentId: 'gone' });
  const codex = jobView({ id: 'x', status: 'failed', agentName: 'Boole', startedAt: createdAt, completedAt: createdAt, request: { model: 'gpt-6-astra' } }, marker('x'));
  const state: CodexLiveState = { jobs: [child, codex, lone, parent], selectedId: child.id, nowMs: epoch + 5000, jobsExpanded: true };
  const shown = paneLayout(state, child, 40).header.jobs;
  const ids = shown.map(job => job.agentId ?? job.id);
  expect(validView(state)).toBe(true);
  expect(ids.indexOf('c')).toBe(ids.indexOf('p') + 1);
  const row = (job: CodexLiveJob, columns = 76, focused = false) => tableRow(job, job.agentId === 'c', columns, state, shown, focused);
  const words = (job: CodexLiveJob, columns?: number) => row(job, columns).map(span => span.text).join('');
  expect(words(parent)).toMatch(/^ {2}● Noether +Task p +opus +5s · ↓ 24\.0k tokens$/);
  expect(words(child)).toMatch(/^❯ {3}● Task c {2}rg Image +haiku +5s$/); // The task is the name; what it does follows.
  expect(words(lone)).toMatch(/^ {2}✓ Task l +opus +$/); // Its parent is not in the list, its end was not seen.
  expect(words(codex)).toMatch(/^ {2}✗ Boole +failed · Task x +astra +0s$/);
  expect(row(child).filter(span => span.bold).map(span => span.color)).toEqual(['text']);
  expect(row(child, 76, true).filter(span => span.bold).map(span => span.color)).toEqual(['suggestion']);
  for (let columns = 0; columns <= 100; columns++) for (const job of shown) expect(width(words(job, columns)) <= columns).toBe(true);
  expect(['claude-opus-5-6', 'claude-3-5-sonnet-20241022', 'us.anthropic.claude-haiku-4-5-v1:0', 'gpt-6.3-astra', 'other'].map(shortModel))
    .toEqual(['opus', 'sonnet', 'haiku', 'astra', 'other']);
  expect(feedItems(parent, epoch)[0]?.title).toBe('Noether · agent · opus · workspace');
  const idle = agent('i', { status: 'idle' });
  expect(jobState(idle)).toEqual({ word: 'Idle', color: 'inactive' });
  expect(tableRow(idle, false, 76, state, [idle]).map(span => span.text).join('')).toContain('○ Task i');

  expect(footerLayout(child, state, 90, true, 0)).toMatchObject({ action: 'view agent' });
  expect(footerLayout(codex, state, 90, true, 0)).toMatchObject({ action: '' });
  const used = { ...state, usageByJob: { [child.id]: { model: 'one', usage: { totalTokens: 90_000 } } } };
  expect(footerLayout(child, used, 90, true, 0)).toMatchObject({ action: 'view agent', right: '5s · 90.0k tokens in all' });
  expect(footerLayout(child, used, 50, true, 0)).toMatchObject({ action: 'view agent', right: '5s' });
  expect(footerLayout(child, used, 30, true, 0)).toMatchObject({ action: '' });
  for (let columns = 0; columns <= 100; columns++) for (const following of [true, false]) {
    const footer = footerLayout(child, used, columns, following, 3);
    expect(width(footer.left + (footer.actionGap ?? '') + (footer.action ?? '') + footer.gap + footer.right + footer.jump) <= Math.max(columns, 0)).toBe(true);
  }
  expect(words(codex, 30)).toMatch(/^ {2}✗ Boole +failed/); // The mark keeps its word.
});

test("a Claude agent's transcript names its tools and shows the first words they gave back", () => {
  const job: CodexLiveJob = { ...jobView({ id: 'c', status: 'running', startedAt: createdAt, request: { cwd: '/work/repo' } }, marker('c')), id: 'claude:agent:c', backend: 'claude', agentId: 'c',
    prompt: 'Fix the radius.', events: [
      { seq: 1, type: 'agentMessage', body: 'I’ll read it first.' },
      { seq: 2, type: 'dynamicToolCall', tool: 'Read /work/repo/src/Host.swift', lifecycle: 'completed', status: 'completed', text: '1 import UIKit' },
      { seq: 3, type: 'commandExecution', command: 'swift test', exitCode: 1, lifecycle: 'completed', status: 'failed', text: 'Exit code 1 two tests failed' },
      { seq: 4, type: 'fileChange', kind: 'Write', path: '/work/repo/src/New.swift', lifecycle: 'completed', status: 'completed', text: 'File created' },
      { seq: 5, type: 'agentMessage', body: 'Claude › Keep the old name.' },
      { seq: 6, type: 'mcpToolCall', server: 'figma', tool: 'get_file', lifecycle: 'completed', status: 'completed', text: 'A page with two frames' },
      { seq: 7, type: 'dynamicToolCall', tool: 'Agent Check the icons', lifecycle: 'started', status: 'inProgress' },
    ] };
  const lines = feedLines(job, epoch, 60), rows = lines.map(line => line.spans.map(span => span.text).join('').trimEnd());
  expect(rows.slice(1)).toEqual(['❯ Fix the radius.', '', '● I’ll read it first.', '', '  Read src/Host.swift',
    '✗ swift test'.padEnd(54) + 'exit 1', '  ⎿  Exit code 1 two tests failed', '  write src/New.swift', '', '❯ Keep the old name.', '',
    '  call figma.get_file', '  ⎿  A page with two frames', '● Agent Check the icons'.padEnd(53) + 'running']);
  expect(lines.find(line => line.key === 'event-3-output')?.spans.at(-1)?.color).toBe('error');
  expect(feedLines({ ...job, backend: 'codex', agentId: undefined }, epoch, 60).some(line => line.key.endsWith('-output'))).toBe(false);
  for (let columns = 0; columns <= 60; columns++) expect(feedLines(job, epoch, columns).every(line => width(line.spans.map(span => span.text).join('')) <= columns)).toBe(true);
});

test('Chinese lines never begin with closing punctuation, and English words among them stay whole', () => {
  const text = '设置页拆成三组：外观、通知、账号。先改外观分组，再跑界面测试。English names and 中文 mixed 也要对齐。';
  for (let columns = 13; columns <= 80; columns++) {
    const rows = messageLines(text, columns).map(row => row.map(span => span.text).join(''));
    expect(rows.every(row => width(row) <= columns && !/^[，。、：]/.test(row))).toBe(true);
    expect(rows.join('').replace(/ /g, '')).toBe(text.replace(/ /g, ''));
    for (const word of ['English', 'names', 'mixed']) expect(rows.some(row => row.includes(word))).toBe(true);
  }
});

test('a press shows a Claude agent in its own view, and a refusal is said once in the footer', async ($, on) => {
  const job: CodexLiveJob = { ...jobView({ id: 'c', status: 'running', startedAt: createdAt }, marker('c')), id: 'claude:agent:a-c', backend: 'claude', agentId: 'a-c' };
  const state: CodexLiveState = { jobs: [job], selectedId: job.id, nowMs: epoch };
  const views: unknown[] = [], timers: (() => void)[] = [];
  let answer: { deny?: string } = {};
  on('ui.view', ($, e) => { views.push(e.agentId); return { value: answer }; });
  on('ui.invalidate', () => ({ value: undefined }));
  on('clock.after', () => new Promise(resolve => timers.push(() => resolve({ value: undefined }))));
  seed(on, state);
  const wide = { ...props, bodyColumns: 90, scroll: { offset: 0, bodyRows: 30 } };
  const ui = await $.ui.mount({ plugin: 'fugato-live', surface: 'terminal', component: 'Pane', requestId: 'fugato-live', props: wide });
  let bodyRows = 30;
  const footer = async () => { await ui.redraw({ ...wide, scroll: { offset: 0, bodyRows: ++bodyRows } }); return (await ui.find({ key: 'footer' }))?.text ?? ''; };
  expect(await footer()).toContain('running · 0 tools · view agent');
  await ui.press({ key: 'view-agent' });
  expect(views).toEqual(['a-c']);
  expect(await footer()).toContain('view agent');
  answer = { deny: 'The agent was stopped.' };
  await ui.press({ key: 'view-agent' });
  expect(views).toEqual(['a-c', 'a-c']);
  expect(await footer()).toContain('The agent was stopped.');
  expect(await footer()).not.toContain('view agent');
  timers[0]!(); // It goes by itself.
  for (let i = 0; i < 9; i++) await Promise.resolve();
  expect(await footer()).toContain('view agent');
  await ui.unmount();
});

test('the list shares one fourteen-cell time axis and hides timeline/detail at their width thresholds', () => {
  const live = { ...running(), agentName: 'Carnot', role: 'reviewer', startedAt: new Date(epoch + 60000).toISOString() };
  const done = { ...running(), id: 'done', agentName: 'Sohonie', role: 'implementer', status: 'completed', active: false, finished: true,
    completedAt: new Date(epoch + 120000).toISOString() };
  const room: ForumRoom = { roomId: 'rt-a-axis', sessionId: 'session-a', goal: 'Review the release', status: 'open', intensity: 'deep',
    members: ['critic'], createdAt, postCount: 2, timeline: [epoch + 30000, -(epoch + 150000)] };
  const entries = [room, live, done], nowMs = epoch + 180000;
  const state: CodexLiveState = { jobs: [live, done], forumRooms: [room], selectedId: done.id, nowMs, newSessionIds: [live.id] };
  const axis = timelineAxis(entries, nowMs);
  expect(axis).toEqual({ start: epoch, end: nowMs });
  expect(timelineSpans(live, axis).map(span => span.text).join('')).toBe('────━━━━━━━━━━');
  expect(timelineSpans(done, axis).map(span => span.text).join('')).toBe('━━━━━━━━━─────');
  expect(timelineSpans(room, axis).map(span => span.text).join('')).toBe('  ·       •   ');
  expect(timelineSpans(room, axis).find(span => span.text === '•')?.color).toBe('suggestion');
  const projected = jobView({ id: 'role', status: 'running', request: { agentType: 'fugato:fugato-reviewer', cwd: '/work/repo/subdir', model: 'gpt-6-astra', effort: 'xhigh' } }, marker('role'));
  expect(feedItems(projected, nowMs)[0]?.title).toContain(' · reviewer · astra xhigh · subdir');
  expect(feedItems({ ...projected, cwd: 'C:\\work\\repo' }, nowMs)[0]?.title).toContain(' · repo');
  expect(jobView({ id: 'role', status: 'running', request: { roundtable: { persona: 'calibrator' } } }, marker('role')).role).toBe('calibrator');
  const row = (columns: number) => tableRow(live, false, columns, state, entries);
  expect(row(100).map(span => span.text).join('')).toContain('Task job-a');
  expect(row(100).map(span => span.text).join('')).toContain(' astra ');
  expect(row(100).at(-1)?.color).toBe('suggestion');
  expect(row(60).map(span => span.text).join('')).not.toContain('━');
  expect(row(47).map(span => span.text).join('')).not.toContain('reviewer');
  expect([100, 60, 47, 12].map(columns => width(row(columns).map(span => span.text).join('')))).toEqual([100, 60, 47, 12]);
  const tiny = jobView({ id: 'tiny', status: 'completed', completedAt: createdAt, request: { prompt: 'A', report: true },
    activity: [{ seq: 1, type: 'agentMessage', body: 'D' }] }, marker('tiny'));
  const expanded = { feedOffset: 0, following: true, seenLines: 0, expandedPromptIds: ['tiny'] };
  expect(feedLines(tiny, epoch, 9).find(line => line.key === 'prompt-result-0')?.spans.map(span => span.text).join('')).toBe('❯ A');
  expect(feedLines({ ...tiny, prompt: 'Hello world' }, epoch, 8, expanded).find(line => line.key === 'prompt-result-0')?.spans.map(span => span.text).join('')).toBe('❯ Hello');
  expect(feedLines(tiny, epoch, 1).find(line => line.key === 'event-1-body-0')?.spans.map(span => span.text).join('')).toBe('D');
  const narrowRoom: ForumRoom = { ...room, posts: [{ seq: 1, at: createdAt, author: { kind: 'member', name: 'critic' }, kind: 'finding',
    thread: 1, replyTo: null, title: 'A title', body: 'Hello world\nMore\nBody\nLines\nHere\nAnd\nHere', label: '', refs: ['src/my file.ts'], mentions: ['chair'] }] };
  for (let columns = 0; columns <= 100; columns++) {
    const lines = [...feedLines(tiny, epoch, columns), ...feedLines({ ...tiny, prompt: 'Hello world' }, epoch, columns, expanded),
      ...feedLines(narrowRoom, epoch, columns), ...emptyLines(columns)];
    expect(lines.every(line => width(line.spans.map(span => span.text).join('')) <= columns)).toBe(true);
    expect(width(row(columns).map(span => span.text).join('')) <= columns).toBe(true);
  }
  expect(sessionFooter({ ...state, usageByJob: {
    a: { model: 'gpt-6-astra', usage: { inputTokens: 609000, cachedInputTokens: 0, outputTokens: 0, totalTokens: 609000 } },
    b: { model: 'gpt-6-sol', usage: { inputTokens: 526000, cachedInputTokens: 0, outputTokens: 0, totalTokens: 526000 } },
    c: { model: 'gpt-6-terra', usage: { inputTokens: 5000, cachedInputTokens: 0, outputTokens: 0, totalTokens: 5000 } },
  } }, 100).right).toBe('1.1m tokens · astra 609.0k · sol 526.0k · +1');
  const footerJob = running();
  const footerState = { jobs: [footerJob], selectedId: footerJob.id, nowMs: epoch + 12000 };
  const unknown = footerLayout(footerJob, footerState, 60, true, 0);
  const known = { ...footerJob, usage: { inputTokens: 1000, cachedInputTokens: 0, outputTokens: 234, totalTokens: 1234 } };
  expect({ unknown: [unknown.left, unknown.right], known: footerLayout(known, footerState, 60, true, 0).right,
    zero: footerLayout({ ...known, usage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, totalTokens: 0 } }, footerState, 60, true, 0).right,
    stopped: footerLayout(footerJob, footerState, 60, false, 3).jump }).toEqual({
    unknown: ['running · 1 tool', '12s'], known: '12s · ↓ 1.2k tokens', zero: '12s · ↓ 0 tokens', stopped: '↓ 3 new',
  });
});

test('Gemini roundtable member rows, headers, status lines and cache validation follow backend', () => {
  const geminiMember = jobView({
    id: 'rt-critic', status: 'running', agentName: 'critic', startedAt: createdAt,
    request: { backend: 'antigravity', model: 'gemini-4-neon', effort: 'high',
      cwd: '/work/repo/critic', roundtable: { persona: 'critic' } },
  }, { ...marker('rt-critic'), title: '', summary: '' });
  const codexMember = jobView({
    id: 'rt-improver', status: 'running', agentName: 'improver', startedAt: createdAt,
    request: { model: 'gpt-6.2-sol', effort: 'high', cwd: '/work/repo/improver', roundtable: { persona: 'improver' } },
  }, { ...marker('rt-improver'), title: '', summary: '' });
  expect(geminiMember).toMatchObject({ backend: 'antigravity', role: 'critic', model: 'gemini-4-neon', effort: 'high', label: 'Gemini Task' });
  expect(codexMember).toMatchObject({ backend: 'codex', role: 'improver', model: 'gpt-6.2-sol', effort: 'high', label: 'Codex Task' });
  const state: CodexLiveState = { jobs: [geminiMember, codexMember], selectedId: geminiMember.id, nowMs: epoch + 15000 };
  const geminiRow = tableRow(geminiMember, true, 100, state, state.jobs).map(span => span.text).join('');
  const codexRow = tableRow(codexMember, false, 100, state, state.jobs).map(span => span.text).join('');
  expect(geminiRow).toContain('critic');
  expect(geminiRow).toMatch(/^❯ ● critic .* neon {2}15s$/);
  expect(codexRow).toMatch(/^ {2}● improver .* sol {3}15s$/);
  expect(geminiRow + codexRow).not.toMatch(/Google|Antigravity|Task/);
  expect(feedItems(geminiMember, epoch)[0]?.title).toBe('critic · critic · gemini-4-neon high · Google Antigravity · critic');
  expect(feedItems(codexMember, epoch)[0]?.title).toBe('improver · improver · sol high · improver');
  // Names say who works on either backend; no provider or plugin name stands in.
  expect(liveLine({ jobs: [geminiMember, codexMember] }, epoch)?.working?.names).toEqual(['critic', 'improver']);
  expect(liveLine({ jobs: [{ ...geminiMember, agentName: undefined, label: 'Check the parser' }] }, epoch)?.working?.names).toEqual(['Check the parser']);
  const { backend: _omitted, ...legacyJob } = codexMember;
  expect(validView({ jobs: [legacyJob, geminiMember], selectedId: geminiMember.id, nowMs: epoch,
    usageByJob: { old: { model: 'gpt-6-astra', usage: { inputTokens: 1, cachedInputTokens: 0, outputTokens: 1, totalTokens: 2 } } } })).toBe(true);
  expect(validView({ ...state, jobs: [{ ...geminiMember, backend: 'other' as never }] })).toBe(false);
  expect(validView({ ...state, usageByJob: { bad: { backend: 'other' as never, model: 'gemini-4-neon',
    usage: { inputTokens: 1, cachedInputTokens: 0, outputTokens: 1, totalTokens: 2 } } } })).toBe(false);
});

test('partial usage is preserved by jobView and never fabricates NaN or zero totals in footers', () => {
  const partial = jobView({ id: 'gem-a', status: 'completed', completedAt: createdAt,
    request: { backend: 'antigravity', model: 'gemini-4-neon' },
    result: { model: 'gemini-4-neon', usage: { inputTokens: 300, outputTokens: 40, totalTokens: 340 } } }, marker('gem-a'));
  const noTotal = jobView({ id: 'gem-b', status: 'completed', completedAt: createdAt,
    request: { backend: 'antigravity', model: 'gemini-3.8-flash' },
    result: { model: 'gemini-3.8-flash', usage: { inputTokens: 120, outputTokens: 20 } } }, marker('gem-b'));
  const bad = jobView({ id: 'gem-bad', status: 'completed', completedAt: createdAt,
    request: { backend: 'antigravity', model: 'gemini-4-neon' },
    result: { usage: { inputTokens: 100, cachedInputTokens: null } } }, marker('gem-bad'));
  expect(partial.usage).toEqual({ inputTokens: 300, outputTokens: 40, totalTokens: 340 });
  expect(noTotal.usage).toEqual({ inputTokens: 120, outputTokens: 20 });
  expect(bad.usage).toBe(undefined);
  const state = boundState({ jobs: [partial, noTotal], selectedId: noTotal.id, nowMs: epoch });
  expect(validView(state)).toBe(true);
  expect(validView({ ...state, jobs: [{ ...partial, usage: {} }] })).toBe(false);
  expect(footerLayout(partial, state, 60, true, 0).right).toBe('0s · ↓ 340 tokens');
  expect(footerLayout(noTotal, state, 60, true, 0).right).not.toContain('token');
  expect(sessionFooter({ jobs: [], selectedId: null, nowMs: epoch,
    usageByJob: { b: { backend: 'antigravity', model: 'gemini-3.8-flash', usage: { inputTokens: 120, outputTokens: 20 } } } }, 80).right).toBe('');
  expect(sessionFooter(state, 80).right).toBe('340+ tokens · gemini-4-neon 340');
});

test('LIVE-3 narrow pending and terminal questions scroll through the full qualifier exactly once', () => {
  const question = 'Should the release use the primary region for the first rollout, including the fallback WEST_REGION?';
  for (const [status, fields] of [
    ['waiting', { pendingQuestion: { text: question, options: ['Yes', 'No'] } }],
    ['needs_input', { report: { question } }],
  ] as const) {
    const job = jobView({ id: 'job-a', status, ...fields }, marker());
    const lines = feedLines(job, epoch, 48);
    const rows = lines.filter(line => line.key.includes('-question-')).map(line => line.spans.map(span => span.text).join(''));
    expect(rows.map(row => row.trimStart()).join(' ')).toBe(`? asks Claude · ${question}${status === 'waiting' ? ' 1. Yes 2. No' : ''}`);
    expect(rows.every(row => width(row) <= 48)).toBe(true);
    const top = scrollFeed(lines, 1, undefined, -lines.length, 8, lines.length);
    const suffixRow = lines.findIndex(line => line.spans.some(span => span.text.includes('WEST_REGION?')));
    const view = scrollFeed(lines, 1, top, suffixRow, 8, lines.length, true);
    expect(feedWindow(lines, 1, view).lines[0]?.spans.some(span => span.text.includes('WEST_REGION?'))).toBe(true);
  }
});

test('LIVE-4 unconfirmed submitted ACP failures survive Clear until a confirmed end', () => {
  const record = { id: 'job-a', jobClass: 'task', backend: 'antigravity', status: 'failed', turnSubmission: { sent: true },
    turnId: 'turn', completedAt: createdAt, result: { turnEnded: false }, recovery: { status: 'unknown' } };
  const clear = (fields: Record<string, unknown>) => {
    const job = jobView({ ...record, ...fields }, marker());
    return visibleSessions(clearFinished({ jobs: [job], selectedId: job.id, nowMs: epoch }, epoch)).map(job => jobState(job).word);
  };
  expect(clear({})).toEqual(['Outcome unknown']);
  for (const fields of [{ acpProcessExited: true }, { recovered: true }, { result: { turnEnded: true } }, { turnSubmission: null }]) {
    expect(clear(fields)).toEqual([]);
  }
});

test('LIVE-8 scrolling a large forum preserves the anchor and counts only appended post rows', () => {
  const posts = Array.from({ length: 2000 }, (_, i) => ({ seq: i + 1, at: createdAt, initial: false, kind: 'idea' as const,
    author: { kind: 'member', name: 'm' }, thread: 1, replyTo: null, title: 'X', body: 'x',
    label: '', refs: ['r'], mentions: [] }));
  expect(JSON.stringify(posts).length <= 400_000).toBe(true);
  const room: ForumRoom = { roomId: 'rt-a-long', sessionId: 'session-a', status: 'open', members: ['m'],
    goal: 'Discuss', intensity: 'standard', createdAt, posts, postCount: posts.length, timeline: posts.map(() => epoch) };
  const id = 'forum:rt-a-long';
  const lines = feedLines(room, epoch, 48);
  const stopped = scrollFeed(lines, 8, undefined, -1, 16, lines.length);
  const state = boundState({ jobs: [], selectedId: id, nowMs: epoch, forumRooms: [room], feeds: { [id]: stopped } });
  const saved = state.feeds![id]!;
  expect(JSON.stringify(saved).length < 1000).toBe(true);
  expect(saved.following).toBe(false);
  const extended = feedLines({ ...room, posts: [...posts, { ...posts[0]!, seq: 2001 }] }, epoch, 42, saved);
  const window = feedWindow(extended, 8, saved);
  expect(window.view.anchor).toEqual(stopped.anchor);
  expect(window.newLines).toBe(2);
  const migrated = normalizeSessions({ ...state, feeds: { [id]: { ...saved, seenPostSeq: undefined,
    seenItems: { 'post:2000-title': { length: 1, hash: 0 } } } } }).feeds![id]!;
  expect(migrated.anchor).toEqual(saved.anchor);
  expect(feedWindow(extended, 8, migrated).newLines).toBe(2);
});

test('LIVE-10 overlapping provider handles keep separate rows, transcripts and legacy scroll anchors', () => {
  const codex = { ...running(), id: 'c', threadId: 'shared' };
  const gemini = { ...running(), id: 'g', backend: 'antigravity' as const, threadId: 'shared' };
  const feed = { following: false, feedOffset: 2, seenLines: 6, anchor: { source: 'job:g:event-1-body', offset: 2 } };
  const state = boundState({ jobs: [codex, gemini], selectedId: 'thread:shared', nowMs: epoch,
    turnCounts: { 'thread:shared': 12 }, feeds: { 'thread:shared': feed }, usageByJob: {
      evicted: { backend: 'antigravity', model: 'Gemini', usage: { totalTokens: 12 }, sessionId: 'thread:shared' } } });
  expect(visibleSessions(state).map(job => [job.id, job.turnCount])).toEqual([['codex:thread:shared', 1], ['antigravity:thread:shared', 1]]);
  expect(liveLine(state, epoch)?.working?.count).toBe(2);
  expect(selectedJob(state)?.turns.map(job => job.id)).toEqual(['g']);
  expect(state.feeds?.['antigravity:thread:shared']).toEqual(feed);
  expect(state.usageByJob?.evicted?.sessionId).toBe('antigravity:thread:shared');
  expect(normalizeSessions({ ...state, selectedId: 'c' }).selectedId).toBe('codex:thread:shared');
  const legacy = normalizeSessions({ jobs: [gemini], selectedId: 'thread:shared', nowMs: epoch,
    turnCounts: { 'thread:shared': 12 }, feeds: { 'thread:shared': feed } });
  expect(legacy.turnCounts).toEqual({ 'antigravity:thread:shared': 12 });
  expect(legacy.selectedId).toBe('antigravity:thread:shared');
});

test('LIVE-11 invalid cached member jobs or approval counts repair before layout', async $ => {
  const job = running();
  const room: ForumRoom = { roomId: 'rt-a-local', sessionId: 'session-a', goal: 'Release', intensity: 'standard',
    members: ['critic'], createdAt, status: 'open', postCount: 1, memberJobIds: { critic: [job.id] } };
  const state = { jobs: [job], selectedId: 'forum:rt-a-local', nowMs: epoch, forumRooms: [room] };
  for (const value of [{ ...state, forumRooms: [{ ...room, memberJobIds: { critic: 7 } }] },
    { ...state, jobs: [{ ...job, approvals: { pending: 0, answered: 'invalid' } }] },
    { ...state, approvalsByJob: { [job.id]: { pending: -1, answered: 2 } } }]) {
    expect(validView(value)).toBe(false);
    expect(checkedView($, value)).toEqual({ jobs: [], selectedId: null, nowMs: 0 });
  }
  expect(validView({ ...state, approvalsByJob: { [job.id]: { pending: 1, answered: 0, expiresAt: epoch } } })).toBe(true);
});

test('LIVE-14 zero width separators preserve the last visible cell and grapheme boundaries', () => {
  const word = 'ab\u200bcd';
  expect(width(word)).toBe(4);
  expect(fit(word, 4)).toBe(word);
  expect(wrap(word, 4, 2)).toEqual([word]);
  expect(width('👩‍💻')).toBe(2);
});

test('jobView distinguishes ultrafast, fast and normal speed tiers while preserving fast and cache validation', () => {
  const ultrafast = jobView({ id: 'uf', status: 'running', request: { model: 'gpt-6.2-sol', effort: 'high', serviceTier: 'ultrafast' } }, marker('uf'));
  const fast = jobView({ id: 'fa', status: 'running', request: { model: 'gpt-6.2-sol', effort: 'high', serviceTier: 'priority' } }, marker('fa'));
  const normal = jobView({ id: 'no', status: 'running', request: { model: 'gpt-6.2-sol', effort: 'high', serviceTier: null } }, marker('no'));
  expect({ fast: ultrafast.fast, speed: ultrafast.speed }).toEqual({ fast: false, speed: 'ultrafast' });
  expect({ fast: fast.fast, speed: fast.speed }).toEqual({ fast: true, speed: 'fast' });
  expect({ fast: normal.fast, speed: normal.speed }).toEqual({ fast: false, speed: 'normal' });
  expect(validView({ jobs: [ultrafast, fast, normal], selectedId: ultrafast.id, nowMs: epoch })).toBe(true);
  const { speed: _legacyOmitted, ...legacy } = fast;
  expect(validView({ jobs: [legacy], selectedId: legacy.id, nowMs: epoch })).toBe(true);
  expect(validView({ jobs: [{ ...ultrafast, speed: 'turbo' as never }], selectedId: ultrafast.id, nowMs: epoch })).toBe(false);
});

// The quiet line outside the pane.

const minutesAgo = (n: number) => new Date(epoch - n * 60_000).toISOString();
const worker = (agentName: string, status = 'running', minutes = 4, fields: Record<string, unknown> = {}) =>
  jobView({ id: agentName, agentName, status, startedAt: minutesAgo(minutes), ...fields }, { ...marker(agentName), createdAt: minutesAgo(minutes) });
const asking = (agentName: string) => worker(agentName, 'waiting', 1, { pendingQuestion: { text: 'Which API?' } });
const rowText = (state: Parameters<typeof liveLine>[0], columns = 120) =>
  lineSpans(liveLine(state, epoch), columns).map(span => span.text).join('');

test('the quiet line says who works and for how long, and draws nothing without news', () => {
  const frege = worker('Frege'), curie = worker('Curie', 'running', 2), euler = worker('Euler', 'running', 0);
  const done = worker('Gauss', 'completed', 9, { completedAt: minutesAgo(1) });
  const row = (...jobs: ReturnType<typeof worker>[]) => rowText({ jobs });
  expect(liveLine({ jobs: [] }, epoch)).toBe(null);
  expect(liveLine({ jobs: [done, worker('Boole', 'interrupted', 3)] }, epoch)).toBe(null);
  expect(lineSpans(null, 80)).toEqual([]);
  expect(row(frege, done)).toBe('● Frege · 4m');
  expect(row(euler)).toBe('● Euler · <1m');
  // Longest-running first, whatever order the jobs arrive in.
  expect(row(euler, curie, frege)).toBe('● Frege, Curie, Euler · 4m');
  expect(row(frege, curie, euler, worker('Noether', 'running', 65), worker('Hilbert'))).toBe('● 5 workers · 1h 5m');
  expect(row(worker('Hilbert', 'running', 120))).toBe('● Hilbert · 2h');
  expect(row(worker('Tarski', 'queued'))).toBe('○ Tarski queued');
  expect(row(frege, worker('Tarski', 'queued'), worker('Kekule', 'queued'))).toBe('● Frege · 4m · 2 queued');
  expect(row(asking('Tarski'))).toBe('○ Tarski asks Claude');
  expect(row(frege, asking('Tarski'), asking('Kekule'))).toBe('● Frege · 4m · 2 workers ask Claude');
  expect(row(worker('Tarski', 'waiting'))).toBe('○ Tarski waits for Claude');
});

test('only what needs the person has a colour, and normal work has one dot', () => {
  const colours = (state: Parameters<typeof liveLine>[0]) => lineSpans(liveLine(state, epoch), 120).filter(span => span.color)
    .map(span => [span.color, span.text]);
  const frege = worker('Frege'), blocked = worker('Curie', 'blocked', 5, { completedAt: minutesAgo(1) });
  const input = worker('Boole', 'needs_input', 5, { completedAt: minutesAgo(1) });
  const failed = worker('Euler', 'failed', 5, { completedAt: minutesAgo(1) });
  const lost = worker('Gauss', 'failed', 5, { jobClass: 'task' });
  expect(colours({ jobs: [frege, worker('Tarski', 'queued'), asking('Kekule')] })).toEqual([['suggestion', '● ']]);
  expect(colours({ jobs: [asking('Kekule')] })).toEqual([]);
  expect(colours({ jobs: [frege, blocked] })).toEqual([['suggestion', '● '], ['error', 'Curie blocked']]);
  expect(colours({ jobs: [input] })).toEqual([['warning', 'Boole needs an answer']]);
  expect(colours({ jobs: [lost] })).toEqual([['warning', 'Gauss: outcome unknown']]);
  expect(colours({ jobs: [failed], unseenFailedIds: ['Euler'] })).toEqual([['error', 'Euler failed']]);
  expect(liveLine({ jobs: [failed] }, epoch)).toBe(null); // Seen, or older than this session.
  expect(rowText({ jobs: [blocked, input] })).toBe('2 workers need you · /fugato-live');
  expect(rowText({ jobs: [frege, blocked], attentionOmitted: 3 })).toBe('● Frege · 4m · 4 workers need you · /fugato-live');
  expect(rowText({ jobs: [], attentionOmitted: 1 })).toBe('1 worker needs you · /fugato-live');
  expect(liveLine({ jobs: [] }, epoch, true)?.alerts).toEqual([{ text: 'worker list may be incomplete', color: 'warning' }]);
  for (const jobs of [[frege], [blocked, frege], [lost]]) expect(rowText({ jobs })).not.toContain('⚠');
});

test('a narrow quiet line shortens what matters least first and never passes its width', () => {
  const state = { jobs: [worker('Frege'), worker('Curie', 'running', 3), worker('Euler', 'running', 2), asking('Tarski'), worker('Kekule', 'queued')] };
  const alert = { jobs: [...state.jobs, worker('Boole', 'blocked', 5, { completedAt: minutesAgo(1) })] };
  expect([80, 50, 30, 18, 12, 6].map(columns => rowText(state, columns))).toEqual([
    '● Frege, Curie, Euler · 4m · Tarski asks Claude · Kekule queued', '● Frege, Curie, Euler · 4m · Tarski asks Claude',
    '● Frege, Curie, Euler · 4m', '● 3 workers · 4m', '● 3 workers', '● 3 w…']);
  // What needs the person outlasts who works.
  expect([100, 80, 45, 32, 20, 8].map(columns => rowText(alert, columns))).toEqual([
    '● Frege, Curie, Euler · 4m · Tarski asks Claude · Kekule queued · Boole blocked · /fugato-live',
    '● Frege, Curie, Euler · 4m · Tarski asks Claude · Kekule queued · Boole blocked',
    '● Frege, Curie, Euler · 4m · Boole blocked', '● 3 workers · 4m · Boole blocked', 'Boole blocked', 'Boole b…']);
  for (let columns = 0; columns < 110; columns++) for (const jobs of [state, alert]) expect(width(rowText(jobs, columns)) <= columns).toBe(true);
  const wide = { jobs: [worker('研究者の名前がとても長い場合はここで切る')] };
  for (let columns = 0; columns < 40; columns++) expect(width(rowText(wide, columns)) <= columns).toBe(true);
});

const site = { plugin: 'fugato-live', component: 'StatusLine' as const, surface: 'terminal' as const, requestId: 'status-line' };
const siteProps = { text: null as string | null, isManaged: false, isWorking: false, maxRows: 5, columns: 80 };

test('the terminal accepts the row under the person\'s own status line', async ($, on) => {
  let line = liveLine({ jobs: [worker('Frege'), worker('Curie', 'running', 2)] }, epoch);
  on('state.get', async ($, e, next) => e.key === 'line' ? { value: { value: line, version: 1 } } : next(e));
  on('ui.render', ($, e) => {
    const { Box, Text } = $.ui.resolve(e);
    const output = (e.props as { text: string | null }).text;
    return Box({ flexDirection: 'column', children: output === null ? [] : output.split('\n').map(text => Text({ children: [text] })) });
  });
  const mount = (props: Partial<typeof siteProps>) => $.ui.mount({ ...site, props: { ...siteProps, ...props } })
    .catch(error => { if (/is not a component/.test(String(error))) return undefined; throw error; });
  const own = await mount({ text: 'main  opus\nsecond row' });
  if (!own) return; // Claude Code before this site, such as 2.1.302: nothing is ever drawn here.
  expect((await own.find({ key: 'fugato-line' }))?.text).toBe('● Frege, Curie · 4m');
  expect(await own.find({ type: 'Text', text: /^main  opus$/ })).toBeDefined();
  await own.unmount();
  const narrow = await mount({ columns: 16 });
  expect((await narrow!.find({ key: 'fugato-line' }))?.text).toBe('● 2 workers · 4m');
  await narrow!.unmount();
  line = null; // No news: the answer is the engine's own, with no blank row.
  const quiet = await mount({});
  expect(await quiet!.find({ key: 'fugato-line' })).toBe(undefined);
  expect((await quiet!.find({ type: 'Box' }))?.children ?? []).toEqual([]);
  await quiet!.unmount();
});

test('rows already at the status line site are counted for any tree beneath', () => {
  const text = (...children: string[]) => ({ type: 'Text' as const, props: {}, children });
  const box = (flexDirection: 'row' | 'column', ...children: ReturnType<typeof text>[]) => ({ type: 'Box' as const, props: { flexDirection }, children });
  expect(siteRows({ type: 'engine', ref: 1 }, null)).toBe(0);
  expect(siteRows({ type: 'engine', ref: 1 }, 'a\nb\nc')).toBe(3);
  expect(siteRows(box('column', text('a'), text('b\nc')), null)).toBe(3);
  expect(siteRows(box('row', text('a'), text('b\nc')), null)).toBe(2);
  expect(siteRows(box('column'), null)).toBe(0);
});

test('the desktop footer gets a dim label for work only; other surfaces keep their footer', async ($, on) => {
  const words = liveLine({ jobs: [worker('Frege'), worker('Curie', 'blocked', 5, { completedAt: minutesAgo(1) })] }, epoch);
  on('state.get', async ($, e, next) => e.key === 'line' ? { value: { value: words, version: 1 } } : next(e));
  const modes: unknown[] = [];
  on('ui.render', ($, e) => { modes.push((e.props as { modes: string[] }).modes); return $.ui.resolve(e).Box({}); });
  for (const surface of ['desktop', 'terminal'] as const) {
    const ui = await $.ui.mount({ plugin: 'fugato-live', component: 'SessionMode', surface, requestId: 'session-mode', props: { modes: ['focus'] } });
    await ui.unmount();
  }
  expect(modes).toEqual([['focus', 'Frege · 4m'], ['focus']]);
});

// The plugin's own hooks over an in-memory engine. The kit cannot raise the
// person's `ui.close`, so this drives every hook register() adds, timer included.
async function liveHost() {
  const files = new Map<string, string>();
  const values = new Map<string, { value: unknown; version: number }>();
  const lines: (CodexLiveLine | null)[] = [];
  const statuses: (string | undefined)[] = [];
  const views: CodexLiveState[] = [];
  const logs: string[] = [];
  const host = { pane: undefined as { isShown: boolean; isPlaced: boolean } | undefined, session: 'session-a', opens: 0,
    placed: true, refuse: false, reject: '', stringified: 0, invalidations: 0 };
  let now = epoch, tick = async () => {};
  const missing = () => { throw new Error('ENOENT: no such file or directory'); };
  const engine = {
    command: { register: async () => ({}) },
    session: { id: async () => host.session, surface: async () => 'terminal' },
    env: { get: async (name: string) => name === 'CODEX_COMPANION_HOME' ? '/home' : undefined },
    clock: { now: async () => now, every: (_ms: number, run: () => Promise<void>) => { tick = run; return {}; } },
    ui: {
      panes: async () => host.pane ? [{ id: 'fugato-live', title: 'Fugato', isFocused: false, ...host.pane }] : [],
      open: async () => {
        host.opens++;
        if (host.refuse) throw new Error('Refused by a hook');
        host.pane = { isShown: host.placed, isPlaced: host.placed };
        return { isPlaced: host.placed };
      },
      status: (text: string | undefined) => { statuses.push(text); },
      log: (text: string) => { logs.push(text); },
      invalidate: () => { host.invalidations++; },
      resolve: () => Object.fromEntries(['Box', 'Text'].map(type => [type,
        ({ children, ...props }: { children?: unknown }) => ({ type, props, children: [children].flat(3) })])),
    },
    fs: {
      exists: async () => true,
      stat: async (path: string) => path === '/home' ? { kind: 'dir', size: 0, mtimeMs: 1, realPath: path }
        : files.has(path) ? { kind: 'file', size: files.get(path)!.length, mtimeMs: 1 } : missing(),
      list: async (path: string) => [...new Set([...files.keys()].filter(file => file.startsWith(`${path}/`))
        .map(file => file.slice(path.length + 1).split('/')[0]!))].map(name => ({ name, kind: files.has(`${path}/${name}`) ? 'file' : 'dir' })),
      read: async (path: string) => files.get(path) ?? missing(),
    },
    state: {
      get: async ({ key }: { key: string }) => values.get(key) ?? { value: undefined, version: 0 },
      set: async ({ key }: { key: string }, value: never) => {
        if (host.reject && key === 'view') throw new Error(host.reject);
        const version = (values.get(key)?.version ?? 0) + 1;
        values.set(key, { value, version });
        if (key === 'line') lines.push(value);
        if (key === 'view') views.push(value);
        return { isSet: true, version };
      },
    },
  };
  const hooks: { event: string; matcher: Record<string, string>; hook: Function }[] = [];
  register(((event: string, matcher: never, hook?: Function) => {
    hooks.push({ event, matcher: hook ? matcher : {}, hook: hook ?? matcher });
    return { catch: () => {} };
  }) as never, {});
  quietSites.hasLine = false;
  const raise = (event: string, component: string | undefined, e: unknown, answer: () => unknown = () => ({})) =>
    hooks.find(entry => entry.event === event && entry.matcher.component === component)!.hook(engine, e, async () => answer());
  await raise('session.start', undefined, opening);
  const advance = async (ms: number) => { for (const end = now + ms; now < end;) { now += 1000; await tick(); } };
  const put = (name: string, status = 'running', ago = 0, fields: Record<string, unknown> = {}) => {
    const at = new Date(now - ago).toISOString();
    files.set(`/home/duet/sessions/${host.session}/${name}.json`, JSON.stringify({ v: 1, jobId: name, jobFile: `/jobs/${name}.json`, name, summary: `Task ${name}`, createdAt: at }));
    files.set(`/jobs/${name}.json`, JSON.stringify({ id: name, agentName: name, status, createdAt: at, startedAt: at, activity: [], ...fields }));
  };
  const end = (name: string, status: string) => files.set(`/jobs/${name}.json`, JSON.stringify({ ...JSON.parse(files.get(`/jobs/${name}.json`)!),
    status, completedAt: new Date(now).toISOString() }));
  return { host, files, lines, statuses, views, values, logs, put, end, advance,
    row: () => lineSpans(lines.at(-1) ?? null, 120).map(span => span.text).join(''),
    command: () => raise('command.run', undefined, { command: 'fugato-live', args: '', origin: { kind: 'composer' } }),
    close: (kind: 'person' | 'unload' = 'person', kept = false) => raise('ui.close', undefined, { id: 'fugato-live', origin: { kind } },
      () => { if (!kept) host.pane = undefined; }),
    // `sent` is what the hook passed on to the engine, `answer` what it drew.
    site: async (props: Partial<typeof siteProps> = {}) => {
      const e = { surface: 'terminal', component: 'StatusLine', props: { ...siteProps, ...props } };
      let sent: unknown;
      const theirs = { type: 'engine', ref: 1 };
      const answer = await hooks.find(entry => entry.matcher.component === 'StatusLine')!.hook(engine, e, async (passed: unknown) => { sent = passed; return theirs; });
      return { answer, theirs, untouched: sent === e };
    },
  };
}
const opening = { cwd: '/workspace', surface: 'terminal' as const, isInteractive: true };

test('an open pane says it all; closed by hand it stays closed until the person asks', async () => {
  const f = await liveHost();
  f.put('Frege');
  await f.advance(1000);
  expect(f.host.opens).toBe(1);
  await f.advance(70_000);
  expect(f.lines).toEqual([]); // Not even for the tick before the pane opened.
  await f.close('person', true); // Another plugin's hook kept it open: that is no close.
  expect(f.values.get('closedIn')).toBe(undefined);
  await f.close();
  expect(f.row()).toBe('● Frege · 1m'); // At once, without waiting for a tick.
  f.put('Curie');
  await f.advance(2000);
  expect(f.host.opens).toBe(1);
  expect(f.row()).toBe('● Frege, Curie · 1m');
  await f.command();
  expect(f.host.opens).toBe(2);
  expect(f.lines.at(-1)).toBe(null);
  f.put('Euler');
  await f.advance(1000);
  expect(f.host.opens).toBe(3); // Asked for again, so later workers may open it as before.
  // A pane that goes with its drawing (not by hand) does not count as closed.
  await f.close('unload');
  f.put('Gauss');
  await f.advance(1000);
  expect(f.host.opens).toBe(4);
  // The choice belongs to one Claude session, even when made before its first poll.
  await f.close();
  f.host.session = 'session-b';
  f.put('Boole');
  await f.advance(1000);
  expect(f.host.opens).toBe(5);
  f.host.session = 'session-c';
  await f.close();
  f.put('Hilbert');
  await f.advance(1000);
  expect(f.host.opens).toBe(5);
});

test('a pane waiting undrawn or behind another tab does not hide the quiet line', async () => {
  const f = await liveHost();
  f.host.placed = false;
  f.put('Frege');
  await f.advance(1000);
  expect(f.row()).toBe('● Frege · <1m');
  for (const [isShown, isPlaced, row] of [[true, false, '● Frege · <1m'], [false, true, '● Frege · <1m'], [true, true, '']] as const) {
    f.host.pane = { isShown, isPlaced };
    await f.advance(1000);
    expect(f.row()).toBe(row);
  }
});

test('the quiet line is published once a minute at most while nothing but time changes', async () => {
  const f = await liveHost();
  f.host.placed = false;
  f.put('Frege');
  await f.advance(599_000);
  expect(f.lines.map(line => line?.working?.age)).toEqual(['<1m', '1m', '2m', '3m', '4m', '5m', '6m', '7m', '8m', '9m']);
  f.end('Frege', 'completed');
  await f.advance(60_000);
  expect(f.lines.length).toBe(11);
  expect(f.lines.at(-1)).toBe(null);
  expect(f.statuses.filter(Boolean)).toEqual([]);
});

test('an open pane redraws with its five-second clock, not every second', async () => {
  const f = await liveHost();
  f.put('Frege');
  await f.advance(5000);
  const before = f.views.length;
  await f.advance(50_000); // Active files are read again after a minute, which is a change of its own.
  expect(f.views.length - before).toBe(10);
});

test('a failure stays on the quiet line until the pane has been on screen, which then lists it', async () => {
  const f = await liveHost();
  f.host.placed = false;
  f.put('Hilbert', 'failed', 3_600_000, { completedAt: minutesAgo(50) }); // Old news in a resumed session.
  f.put('Frege'); f.put('Curie');
  await f.advance(1000);
  f.end('Frege', 'failed');
  await f.advance(1000);
  expect(f.row()).toBe('● Curie · <1m · Frege failed · /fugato-live');
  f.end('Curie', 'completed');
  await f.advance(600_000);
  expect(f.row()).toBe('Frege failed · /fugato-live');
  expect(f.views.at(-1)?.unseenFailedIds).toEqual(['Frege']);
  expect(validView(f.views.at(-1))).toBe(true);
  f.host.placed = true;
  await f.command();
  expect(f.views.at(-1)?.unseenFailedIds).toBe(undefined);
  // Ten minutes old, yet listed for two more: the line sent the person here for it.
  expect(f.views.at(-1)?.recentEndedIds).toEqual(['Frege']);
  await f.advance(100_000);
  expect(f.views.at(-1)?.recentEndedIds).toEqual(['Frege']);
  await f.advance(30_000);
  expect(f.views.at(-1)?.recentEndedIds).toEqual([]);
  await f.close();
  await f.advance(10_000);
  expect(f.lines.at(-1)).toBe(null);
});

test('without a StatusLine the notice carries what needs the person and never normal work', async () => {
  const f = await liveHost();
  f.host.placed = false;
  f.put('Frege'); f.put('Tarski', 'queued'); f.put('Kekule', 'waiting', 0, { pendingQuestion: { text: 'Which API?' } });
  await f.advance(10_000);
  expect(f.statuses).toEqual([undefined]);
  f.end('Frege', 'blocked');
  await f.advance(1000);
  expect(f.statuses).toEqual([undefined, 'Frege blocked']);
  // With the site the row carries the same words, so the notice never shows.
  const terminal = await liveHost();
  terminal.host.placed = false;
  await terminal.site();
  terminal.put('Frege');
  await terminal.advance(1000);
  terminal.end('Frege', 'blocked');
  await terminal.advance(10_000);
  expect(terminal.row()).toBe('Frege blocked · /fugato-live');
  expect(terminal.statuses).toEqual([undefined]);
});

test('an unreadable marker reaches the quiet line only after its retry has failed too', async () => {
  const f = await liveHost();
  f.files.set('/home/duet/sessions/session-a/half.json', '{');
  await f.advance(1000);
  f.files.delete('/home/duet/sessions/session-a/half.json');
  await f.advance(10_000);
  expect(f.lines).toEqual([]);
  f.files.set('/home/duet/sessions/session-a/half.json', '{');
  await f.advance(15_000);
  expect(f.row()).toBe('worker list may be incomplete · /fugato-live');
});

test('a refused pane is not a failed update, and the quiet line still appears', async () => {
  const f = await liveHost();
  f.host.refuse = true;
  f.put('Frege');
  await f.advance(1000);
  expect(f.row()).toBe('● Frege · <1m');
  expect(updateFailure()).toBe('');
  expect(f.logs.some(text => text.includes('Pane not opened · Refused by a hook'))).toBe(true);
});

test('a stuck update is reported once, and only then does the quiet line call itself out of date', async () => {
  const f = await liveHost();
  f.host.placed = false;
  f.put('Frege');
  await f.advance(2000);
  f.host.reject = 'State store is full';
  f.end('Frege', 'completed');
  await f.advance(2000);
  expect(isStalled()).toBe(false);
  const { invalidations } = f.host;
  await f.advance(30_000);
  expect(isStalled()).toBe(true);
  expect(f.host.invalidations - invalidations).toBe(1);
  expect(f.logs.filter(text => text.includes('Pane update failed')).length).toBe(2);
  expect(lineSpans(f.lines.at(-1)!, 80, isStalled()).map(span => span.text).join('')).toBe('worker status is out of date · /fugato-live');
  f.host.reject = '';
  await f.advance(1000);
  expect(isStalled()).toBe(false);
  expect(f.lines.at(-1)).toBe(null);
});

test('an idle tick leaves before it serializes the stored view', async () => {
  const f = await liveHost();
  f.put('Frege', 'completed', 60_000, { completedAt: minutesAgo(0) });
  await f.advance(6000);
  let serialized = 0;
  const stored = f.values.get('view')!;
  f.values.set('view', { ...stored, value: { ...stored.value as CodexLiveState, toJSON() { serialized++; return stored.value; } } });
  await f.advance(4000);
  expect(serialized).toBe(0);
});

test('a list of closed roundtables does not redraw an open pane every second', async () => {
  const f = await liveHost();
  const room = (status: string) => {
    f.files.set('/home/duet/roundtables/rt-a-local/room.json', JSON.stringify({ roomId: 'rt-a-local', sessionId: 'session-a', status,
      goal: 'Choose a release', intensity: 'standard', createdAt, nextSeq: 2, members: [{ name: 'critic' }], pad: status.length }));
    f.files.set('/home/duet/roundtables/rt-a-local/events.jsonl', `${JSON.stringify({ seq: 1, at: createdAt, author: { kind: 'member', name: 'critic' },
      kind: 'idea', thread: 1, replyTo: null, body: 'An idea', refs: [], mentions: [] })}\n`);
  };
  room('open');
  await f.command();
  await f.advance(6000);
  let before = f.views.length;
  await f.advance(30_000);
  expect(f.views.length - before).toBe(30); // Ages of new posts count in seconds.
  room('closed');
  await f.advance(6000);
  before = f.views.length;
  await f.advance(180_000);
  expect(f.views.length - before).toBe(3);
  expect(f.views.at(-1)?.forumRooms?.[0]?.status).toBe('closed');
  // Never backwards, and post ages still move by the minute.
  const clocks = f.views.map(view => view.nowMs);
  expect(clocks.every((at, i) => !i || at >= clocks[i - 1]!)).toBe(true);
  expect(clocks.at(-1)! - clocks[before - 1]!).toBeGreaterThan(120_000);
});

test('the row never costs the person a row of their own status line', async () => {
  const f = await liveHost();
  f.host.placed = false;
  const quiet = await f.site({ text: 'main  opus' });
  expect(quiet.answer === quiet.theirs).toBe(true); // Nothing to say: no row, not even a blank one.
  f.put('Frege');
  await f.advance(1000);
  const words = (node: { children?: unknown[] } | string): string => typeof node === 'string' ? node : (node.children ?? []).map(child => words(child as never)).join('');
  for (const [text, maxRows, drawn] of [[null, 5, true], ['a\nb', 5, true], ['a\nb', 3, true], ['a\nb', 2, false],
    ['a\nb\nc\nd\ne\nf\ng', 5, false], [null, 0, false]] as const) {
    const { answer, theirs, untouched } = await f.site({ text, maxRows });
    expect(untouched).toBe(true); // The engine draws the person's line from exactly what it sent.
    if (!drawn) { expect(answer === theirs).toBe(true); continue; }
    expect(answer.props).toEqual({ flexDirection: 'column' });
    expect(answer.children[0] === theirs).toBe(true);
    expect(answer.children.length).toBe(2);
    expect(words(answer.children[1])).toBe('● Frege · <1m');
  }
});
