import { test, expect } from 'claude-code/testing';
import type { On } from 'claude-code';
import type { CodexLiveJob, CodexLiveState, ForumRoom } from '../types';
import { smallAnimal, wholeAnimal } from '../hooks/animals';
import { animalKind, animalRow, animalWidth, feedLines, paneLayout, pasture, selectedJob, stance, tableRow, width } from '../hooks/layout';
import { CLAUDE_AGENT_PREFIX, jobView, visibleSessions } from '../hooks/model';
import { inks, small, whole } from '../hooks/sprites';

const createdAt = '2026-10-18T00:00:00.000Z';
const epoch = Date.parse(createdAt);
const job = (id: string, status: string, more: Record<string, unknown> = {}): CodexLiveJob => ({ ...jobView({ id, status, startedAt: createdAt,
  completedAt: ['running', 'queued'].includes(status) ? undefined : createdAt, agentName: `Name-${id}`, request: { model: 'gpt-6-astra', effort: 'xhigh' }, ...more },
{ jobId: id, jobFile: `/jobs/${id}.json`, title: 'Codex Task', summary: `检查 the task ${id}`, createdAt }), agentName: `Name-${id}` });
const crew = () => [job('run', 'running'), { ...job('owl', 'running'), backend: 'antigravity' as const },
  { ...job(CLAUDE_AGENT_PREFIX + 'dog', 'completed'), backend: 'claude' as const, agentId: 'dog' }, job('ask', 'needs_input'), job('bad', 'failed')];
const props = { title: 'Fugato', isFocused: false, bodyColumns: 60, placement: 'dock' as const, scroll: { offset: 0, bodyRows: 36 }, view: {} };
const pane = { plugin: 'fugato-live', component: 'Pane', requestId: 'fugato-live' } as const;

// Counts how often the pane reads its state: once for each drawing.
function seed(on: On, state: CodexLiveState) {
  const count = { reads: 0 };
  on('clock.now', () => ({ value: epoch }));
  on('state.get', async ($, e, next) => {
    const result = await next(e);
    if (!('value' in result) || e.key !== 'view') return result;
    count.reads++;
    return { value: { value: result.value?.value ?? state, version: result.value?.version ?? 0 } };
  });
  return count;
}
const colours = (value: unknown): string[] => !value || typeof value !== 'object' ? []
  : Object.entries(value).flatMap(([key, item]) => ['color', 'backgroundColor'].includes(key) && typeof item === 'string' ? [item] : colours(item));

test('a worker walks, sits and waits, or lies, and what went wrong or needs the person has a mark', () => {
  const asks = job('q', 'running', { pendingQuestion: { text: 'Which one?' } });
  for (const [worker, pose, mark] of [
    [job('a', 'running'), 'a'], [job('b', 'queued'), 'look'], [asks, 'look'], [{ ...job('c', 'completed'), status: 'idle' }, 'look'],
    [job('d', 'completed'), 'rest'], [job('e', 'cancelled'), 'rest'], [job('f', 'failed'), 'rest', '✗ error'], [job('g', 'blocked'), 'rest', '✗ error'],
    [job('h', 'needs_input'), 'look', '! warning'], [{ ...job('i', 'running'), unresolved: true }, 'look', '! warning'],
  ] as const) {
    const at = stance(worker);
    expect([at.pose, at.mark && `${at.mark.text} ${at.mark.color}`]).toEqual([pose, mark]);
  }
  expect(crew().map(animalKind)).toEqual(['codex', 'agy', 'claude', 'codex', 'codex']);
});

test('every drawing has its size, and only inks of the palette in both themes', () => {
  for (const isLight of [false, true]) for (const kind of ['claude', 'codex', 'agy'] as const) {
    const palette = Object.values(inks[isLight ? 'light' : 'dark']);
    const all = [...(['look', 'a', 'b', 'rest'] as const).map(pose => [smallAnimal(kind, pose, isLight), 6, 3] as const),
      ...(['look', 'a', 'rest'] as const).map(pose => [wholeAnimal(kind, { pose }, isLight), 12, 5] as const)];
    for (const [rows, columns, lines] of all) {
      expect(rows.length).toBe(lines);
      for (const row of rows) expect(width(row.map(span => span.text).join(''))).toBe(columns);
      for (const span of rows.flat()) for (const ink of [span.color, span.background]) if (ink) expect(palette).toContain(ink);
    }
  }
  expect(Object.values(small).flatMap(poses => Object.values(poses)).every(rows => rows.length === 5)).toBe(true);
  expect(Object.values(whole).flatMap(poses => Object.values(poses)).every(rows => rows.length === 10)).toBe(true);
});

test('rows beside animals fit every width, and their list leaves room for the conversation', () => {
  const room: ForumRoom = { roomId: 'rt-1', sessionId: 's', goal: '一个很长的目标 that never ends', status: 'open', intensity: 'standard', members: ['critic'],
    createdAt, postCount: 3, posts: [], memberJobIds: {} } as unknown as ForumRoom;
  const jobs = Array.from({ length: 14 }, (_, i) => job(String(i), i % 3 ? 'running' : 'failed'));
  pasture.isOpen = true;
  try {
    for (const jobsExpanded of [false, true]) for (const forumRooms of [[], [room]]) for (let bodyRows = 28; bodyRows <= 70; bodyRows++) {
      const state: CodexLiveState = { jobs, selectedId: '1', nowMs: epoch + 4_000_000, jobsExpanded, forumRooms };
      const { header, pinnedRows, footerRows, rows } = paneLayout(state, selectedJob(state), bodyRows);
      expect(pinnedRows + footerRows + rows).toBe(bodyRows);
      expect(header.jobs.length).toBeGreaterThan(jobsExpanded ? 2 : 1);
      expect(header.jobs.length * 3).toBeLessThan(bodyRows * .6);
      expect(header.rows).toBe(header.titleRows + forumRooms.length + header.roomGap + header.jobs.length * 3 + 2);
      expect(rows).toBeGreaterThan(6);
    }
    expect(tableRow(room, false, 60, { jobs, selectedId: '1', nowMs: epoch }, [room, ...jobs]).map(span => span.text).join(''))
      .toBe('        ● Roundtable  一个很长的目标 that never en…  3 posts');
    const state: CodexLiveState = { jobs, selectedId: '1', nowMs: epoch + 4_000_000 };
    for (let columns = 36; columns <= 140; columns++) for (const worker of visibleSessions(state)) {
      const { lead, lines } = animalRow(worker, worker.id === '1', columns, state, jobs);
      for (const line of lines) expect(lead.text.length + animalWidth + width(line.map(span => span.text).join(''))).toBe(columns);
      for (const line of feedLines(worker, state.nowMs, columns)) expect(width(line.spans.map(span => span.text).join(''))).toBeLessThan(columns + 1);
    }
  } finally { pasture.isOpen = false; }
});

test('the pane shows an animal for each worker, and the whole one where its page begins', async ($, on) => {
  seed(on, { jobs: crew(), selectedId: 'bad', nowMs: epoch, jobsExpanded: true });
  const ui = await $.ui.mount({ ...pane, surface: 'terminal', props });
  const animals = async () => (await ui.findAll({ type: 'Client' })).map(found => found.key);
  expect((await animals()).sort()).toEqual(['animal-a-owl', 'animal-a-run', 'animal-look-ask', 'animal-rest-bad', `animal-rest-${CLAUDE_AGENT_PREFIX}dog`]);
  const page = (await ui.find({ key: 'transcript' }))!.text!;
  expect(page.match(/▀/g)!.length).toBeGreaterThan(20);
  expect(page).toContain('✗');
  expect(page).toContain('Name-bad');
  expect(page).toContain('worker · astra xhigh');
  // A click on the animal is a click on its row.
  await ui.pointer({ type: 'down', x: 1, y: 1, button: 'left', in: 'animal-look-ask' });
  expect((await ui.find({ key: 'transcript' }))?.text).toContain('Name-ask');
  // Every colour is a word of the theme or an ink of the drawings.
  const known = ['text', 'inactive', 'subtle', 'suggestion', 'warning', 'error', ...Object.values(inks.dark)];
  const drawn = [await ui.drawn(), ...await Promise.all((await animals()).map(key => ui.drawn({ in: key })))];
  for (const colour of drawn.flatMap(colours)) expect(known).toContain(colour);
  await ui.unmount();
});

test('only a running worker moves, without a drawing of the pane, and not when nobody looks', async ($, on) => {
  const count = seed(on, { jobs: crew(), selectedId: 'run', nowMs: epoch, jobsExpanded: true });
  const ui = await $.ui.mount({ ...pane, surface: 'terminal', props });
  const keys = (await ui.findAll({ type: 'Client' })).map(found => found.key!);
  const look = async () => Object.fromEntries(await Promise.all(keys.map(async key => [key, JSON.stringify(await ui.drawn({ in: key }))] as const)));
  const moved = (a: Record<string, string>, b: Record<string, string>) => keys.filter(key => a[key] !== b[key]).sort();
  const first = await look(), reads = count.reads;
  await ui.advance(600);
  expect(moved(first, await look())).toEqual([]);
  await ui.advance(100);
  const second = await look();
  expect(moved(first, second)).toEqual(['animal-a-owl', 'animal-a-run']);
  await ui.advance(700);
  expect(await look()).toEqual(first);
  if ('setMotionReduced' in ui) { // Claude Code 2.1.302 reports neither focus nor motion.
    await ui.setWindowFocused(false);
    await ui.advance(700);
    expect(await look()).toEqual(first);
    await ui.setWindowFocused(true);
    await ui.setMotionReduced(true);
    await ui.advance(2100);
    expect(await look()).toEqual(first);
  }
  expect(count.reads).toBe(reads);
  // The same state again is the same picture.
  await ui.redraw();
  expect(await look()).toEqual(first);
  await ui.unmount();
});

test('a small pane or another surface leaves the list with its marks', async ($, on) => {
  seed(on, { jobs: crew(), selectedId: 'run', nowMs: epoch });
  for (const [surface, bodyColumns, bodyRows] of [['terminal', 60, 27], ['terminal', 36, 40], ['desktop', 60, 40]] as const) {
    const ui = await $.ui.mount({ ...pane, surface, props: { ...props, bodyColumns, scroll: { offset: 0, bodyRows } } });
    expect(await ui.findAll({ type: 'Client' })).toEqual([]);
    expect((await ui.find({ key: 'header-run' }))?.text).toContain('● Name-run');
    expect((await ui.find({ key: 'transcript' }))?.text).not.toContain('▀');
    await ui.unmount();
  }
  const ui = await $.ui.mount({ ...pane, surface: 'terminal', props });
  expect((await ui.findAll({ type: 'Client' })).length).toBe(3);
  await ui.unmount();
});
