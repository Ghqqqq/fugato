import { atom, read, update } from 'claude-code';
import type { EngineInterface, Register, Timer } from 'claude-code';
import type { CodexLiveJob, CodexLiveLine, CodexLiveState } from '../types';
import { animalKind, animalRow, animalWidth, claudeAgent, feedLines, feedWindow, fit, footerLayout, paneLayout, tableRow, lineSpans, listTitle, emptyLines, sessionFooter,
  pasture, scrollFeed, selectedJob, sideMargin, stance, siteRows, toggleForumPosts, togglePrompt, width } from './layout';
import type { FeedLines, Span } from './layout';
import { clean, clearFinished, jobLifecycle, normalizeSessions, visibleForums, visibleSessions } from './model';
import { createPoller } from './poll';
import { forumId, forumOrder, isolatedHome, readForumRoom, selectedForum } from './forum';
import { checkedView, isStalled, nativeActivity, openPane, quietSites, updateFailure, viewports, writeView } from './runtime';

const view = atom({ plugin: 'fugato-live', key: 'view' } as const,
  { jobs: [], selectedId: null, nowMs: 0 } as CodexLiveState);
const line = atom({ plugin: 'fugato-live', key: 'line' } as const, null as CodexLiveLine | null);
const closedIn = atom({ plugin: 'fugato-live', key: 'closedIn' } as const, '');
import { limitChars } from './text';

// The host follows $ only into functions declared up here.
async function select($: EngineInterface, id: string, poll?: ReturnType<typeof createPoller>) {
  await writeView($, latest => (visibleSessions(latest).some(job => job.id === id) || visibleForums(latest).some(room => forumId(room) === id))
    ? normalizeSessions({ ...latest, selectedId: id, feeds: { ...latest.feeds,
      [id]: latest.feeds?.[id] ?? { feedOffset: 0, following: true, seenLines: 0 } } }) : latest);
  await poll?.(true);
}
const isLight = (theme: unknown) => /^light/i.test(String(theme));

export const register: Register = on => {
  let timer: Timer | undefined;
  // ui.scroll has rows but no columns. Keep measurements per surface;
  // content anchors survive different wrapping without render-time state writes.
  let poll: ReturnType<typeof createPoller> | undefined;
  // Why Claude Code did not show an agent. Said once, where the button stands.
  let denied: { id: string; text: string } | undefined;
  // The animals need the terminal's cells and a pane with room for them. Without
  // one of the two, or after a fault of theirs, the list has its marks as before.
  let hasFault = false;
  const openPasture = (canDraw: boolean, bodyRows: number, columns: number) => {
    pasture.isOpen = canDraw && !hasFault && bodyRows >= 28 && columns >= 36;
  };
  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'fugato-live', description: 'Open the read-only Fugato jobs and forum pane' });
    try { pasture.isLight = isLight((await $.config.list()).find(row => row.key === 'theme')?.value); } catch { /* Drawn for a dark ground. */ }
    if (!timer) { poll = createPoller($, { includeClaudeAgents: true }); timer = $.clock.every(1000, () => poll!()); }
    return next(e);
  });

  on('config.set', { key: 'theme' }, async ($, e, next) => {
    const set = await next(e);
    if (set.deny === undefined) { pasture.isLight = isLight(set.value); $.ui.invalidate('ui.render'); }
    return set;
  }).catch(($, e, next) => next(e));

  // A click on an animal is a click on its row.
  on('ui.message', { component: 'Pane', requestId: 'fugato-live' }, async ($, e) => {
    if (typeof e.data === 'string') await select($, e.data, poll);
    return {};
  });
  on('ui.fault', { component: 'Pane', requestId: 'fugato-live' }, ($, e, next) => { hasFault = true; return next(e); });

  on('command.run', { command: 'fugato-live' }, async ($, e) => {
    if (!['composer', 'bridge', 'sdk'].includes(e.origin.kind)) return { text: 'Open Fugato activity by running /fugato-live yourself.' };
    const target = e.args.trim();
    let requestedJob: string | undefined;
    if (/^forum(?:\s|$)/.test(target)) {
      await poll?.(true);
      const session = await $.session.id();
      const id = target.slice(5).trim();
      const state = checkedView($, await read($, view));
      if (!id && state.forumDiscovery === 'scanning') return { text: 'Roundtable discovery is still in progress. Try again shortly.' };
      if (!id && state.forumDiscovery === 'unavailable') return { text: 'Roundtable discovery is incomplete because some metadata is unreadable.' };
      const { room, warning } = id ? await readForumRoom($, await isolatedHome($), session, id)
        : { room: visibleForums(state).filter(room => room.sessionId === session).sort(forumOrder)[0], warning: undefined };
      if (warning) return { text: warning };
      if (!room) return { text: id ? `Roundtable ${limitChars(id, 128)} was not found in this Claude session.`
        : 'No roundtables in this Claude session yet.' };
      const selectedId = forumId(room);
      if (!await writeView($, latest => ({ ...latest, selectedId,
        forumRooms: [...visibleForums(latest).filter(old => old.roomId !== room.roomId).sort(forumOrder).slice(0, 3),
          { ...room, viewedPosts: latest.forumRooms?.find(old => old.roomId === room.roomId)?.viewedPosts }],
        feeds: { ...latest.feeds, [selectedId]: latest.feeds?.[selectedId] ?? { feedOffset: 0, following: true, seenLines: 0 } } }))) {
        return { text: 'Roundtable could not be selected.' };
      }
    } else if (target) {
      const activity = await nativeActivity($, target).catch(() => undefined);
      if (!activity) return { text: `No unique Fugato activity found for ${limitChars(target, 100)}.` };
      const selectedId = activity.jobId;
      requestedJob = selectedId;
      if (!await writeView($, latest => ({ ...latest, selectedId, openedJobId: activity.jobId,
        feeds: { ...latest.feeds, [selectedId]: { feedOffset: 0, following: true, seenLines: 0 } } }))) {
        return { text: 'Fugato activity could not be selected.' };
      }
    }
    await update($, closedIn, () => ''); // Asked for again: later workers may open it too.
    await openPane($, true);
    await poll?.(true);
    if (requestedJob) {
      const state = checkedView($, await read($, view));
      if (!visibleSessions(state).some(session => session.id === state.selectedId && session.turns.some(job => job.id === requestedJob))) {
        return { text: 'Fugato activity could not be selected.' };
      }
    }
    return { text: 'Fugato pane opened.' };
  });

  // Closed by hand means closed for this session: the poller asks before it
  // opens the pane for a new worker. The line returns at once, not on a tick.
  on('ui.close', { id: 'fugato-live' }, async ($, e, next) => {
    const result = await next(e);
    if (e.origin.kind === 'person' && !(await $.ui.panes()).some(pane => pane.id === 'fugato-live')) {
      const session = await $.session.id();
      await update($, closedIn, () => session);
    }
    await poll?.(true);
    return result;
  }).catch(($, e, next) => next(e));

  // The terminal's own place for a quiet line. The person's status line, drawn
  // by the engine or a plugin beneath, stays first and exactly as it came.
  on('ui.render', { component: 'StatusLine' }, async ($, e, next) => {
    quietSites.hasLine = true;
    const spans = lineSpans(await read($, line), e.props.columns, isStalled());
    const theirs = await next(e);
    if (!spans.length || siteRows(theirs, e.props.text) >= e.props.maxRows) return theirs;
    const { Box, Text } = $.ui.resolve(e);
    return <Box flexDirection="column">
      {theirs}
      <Box key="fugato-line" height={1} flexShrink={0} overflow="hidden"><Text wrap="truncate-end">
        {spans.map(span => <Text color={span.color} dimColor={span.dim} wrap="truncate-end">{span.text}</Text>)}</Text></Box>
    </Box>;
  });

  // The desktop app has no StatusLine, but its footer has dim mode labels. They
  // take no colour, so what needs the person goes through $.ui.status there.
  on('ui.render', { component: 'SessionMode', surface: 'desktop' }, async ($, e, next) => {
    const words = await read($, line);
    const label = words && lineSpans({ ...words, alerts: [] }, 42).map(span => span.text).join('').slice(2);
    return next(label ? { ...e, props: { ...e.props, modes: [...e.props.modes, label] } } : e);
  });

  on('ui.scroll', { component: 'Pane', requestId: 'fugato-live' }, async ($, e) => {
    const surface = await $.session.surface().catch(() => null);
    const measured = viewports.get(surface ?? 'terminal') ?? viewports.values().next().value;
    const columns = measured?.columns ?? 0;
    if (!columns || !e.by) return {};
    await writeView($, state => {
      state = normalizeSessions(state);
      const job = selectedForum(state) ?? selectedJob(state);
      if (!job) return state;
      openPasture(surface === 'terminal', e.bodyRows, columns);
      const { bodyRows, pinnedRows, footerRows, rows } = paneLayout(state, job, e.bodyRows, false, columns);
      const id = 'roomId' in job ? forumId(job) : job.id;
      // A wheel over pinned chrome does not move the transcript beneath it.
      if (e.pointer && (e.pointer.row < pinnedRows || e.pointer.row >= bodyRows - footerRows ||
          e.pointer.column < 0 || e.pointer.column > columns)) return state;
      const lines = feedLines(job, state.nowMs, columns, state.feeds?.[id]);
      const next = scrollFeed(lines, rows, state.feeds?.[id], e.by, bodyRows, e.contentRows, !!e.pointer);
      return { ...state, feeds: { ...state.feeds, [id]: { ...next, columns, surface: surface ?? 'terminal' } } };
    });
    // Consume the move; render compensates for any retained engine offset.
    return {};
  }).catch(() => ({ deny: 'Fugato feed kept its window' }));

  on('ui.render', { component: 'Pane', requestId: 'fugato-live' }, async ($, e) => {
    const { Box, Text, Button } = $.ui.resolve(e);
    const Client = e.surface === 'terminal' ? $.ui.resolve(e).Client : undefined;
    const state = normalizeSessions(checkedView($, await read($, view)));
    const bodyColumns = Math.max(0, Math.floor(e.props.bodyColumns));
    const margin = sideMargin(bodyColumns);
    const columns = bodyColumns - margin;
    const failure = updateFailure();
    const selected = selectedForum(state) ?? selectedJob(state);
    const selectedId = selected && ('roomId' in selected ? forumId(selected) : selected.id);
    openPasture(!!Client, e.props.scroll.bodyRows, columns);
    const { bodyRows, header, top, nameHint, rows } = paneLayout(state, selected, e.props.scroll.bodyRows, !!failure || !!state.discoveryWarning, columns);
    viewports.set(e.surface, { columns, bodyRows });
    const engineOffset = Math.max(0, Math.floor(e.props.scroll.offset));
    const jobs = visibleSessions(state);
    const lines: FeedLines = selected ? feedLines(selected, state.nowMs, columns, state.feeds?.[selectedId!])
      : emptyLines(columns);
    const window = selected ? feedWindow(lines, rows, state.feeds?.[selectedId!]) : { lines: lines.slice(0, rows), following: true, newLines: 0 };
    const hiddenForums = visibleForums(state).sort(forumOrder)
      .filter(room => !header.forumRooms.some(shown => shown.roomId === room.roomId)).map(forumId);
    const compactIds = [...jobs.map(job => job.id), ...hiddenForums];
    const needsHistory = !!header.toggle || !header.workerRows && compactIds.some(id => id !== selectedId);
    // Preserve normal labels when they fit; compact keyboard controls remain
    // registered even when an explicitly opened pane clips their final cells.
    const clearRoom = columns - (needsHistory ? 5 : 0);
    const clearText = clearRoom >= 14 ? 'Clear finished' : clearRoom >= 5 ? 'Clear' : '';
    const clearHotkey = clearText ? undefined : 'c';
    const clearWidth = width(clearText) + (clearHotkey ? 3 : 0);
    const canClear = jobs.some(job => jobLifecycle(job).finished) || visibleForums(state).some(room => room.status === 'closed');
    const tinyClear = !header.clear && canClear;
    const tinyHistory = !!selected && !header.workerRows && compactIds.some(id => id !== selectedId);
    const historyText = fit(`+${compactIds.filter(id => id !== selectedId).length} more`, Math.max(0, columns - 3 - (tinyClear ? clearWidth + 2 : 0)));
    const footerColumns = Math.max(0, columns - (tinyHistory ? width(historyText) + 4 : 0)
      - (tinyClear ? clearWidth + 2 : 0));
    const fullToggleText = header.more ? `+${header.more} more` : '− Show fewer';
    const headerClear = !!header.clear && canClear;
    const indent = pasture.isOpen ? 2 + animalWidth : columns >= 40 ? 4 : 0; // Below the names.
    const toggleRoom = columns - indent - (headerClear ? clearWidth + 2 : 0);
    const compactToggle = width(fullToggleText) > toggleRoom;
    const toggleText = compactToggle ? '' : fullToggleText;
    const headerToggle = header.toggle;
    const clear = async () => {
      const now = await $.clock.now();
      await writeView($, latest => clearFinished(latest, now));
      await poll?.(true);
    };
    const footer = failure ? { left: fit(`Pane update failed · ${failure}`, footerColumns), right: '', jump: '', gap: '', color: 'error' as const }
      : state.discoveryWarning ? { left: fit(state.discoveryWarning, footerColumns), right: '', jump: '', gap: '', color: 'warning' as const }
      : denied && denied.id === selectedId ? { left: fit(denied.text, footerColumns), right: '', jump: '', gap: '', color: 'warning' as const }
      : selected ? footerLayout(selected, state, footerColumns, window.following, window.newLines) : sessionFooter(state, footerColumns);
    const jumpToBottom = async () => {
      await writeView($, latest => ({ ...latest, feeds: { ...latest.feeds,
        [selectedId!]: { ...latest.feeds?.[selectedId!], feedOffset: 0, following: true, seenLines: 0,
          anchor: undefined, seenItems: undefined } } }));
    };
    const viewAgent = async (agentId: string) => {
      const reason = await $.ui.view({ agentId }).then(shown => shown.deny, () => 'this Claude Code cannot show it here');
      if (!reason) return;
      const said = denied = { id: selectedId!, text: `Not shown · ${limitChars(clean(reason), 200)}` };
      $.ui.invalidate('ui.render');
      $.clock.after(8000, () => {
        if (denied !== said) return;
        denied = undefined;
        $.ui.invalidate('ui.render');
      });
    };
    const toggle = async (turnId: string) => {
      await writeView($, latest => {
        latest = normalizeSessions(latest);
        const job = selectedForum(latest) ?? selectedJob(latest);
        if (!job || latest.selectedId !== selectedId || ('roomId' in job
          ? !job.posts?.some(post => `post:${post.seq}` === turnId)
          : !job.turns.some(turn => turn.id === turnId && turn.prompt !== undefined))) return latest;
        const currentRows = paneLayout(latest, job, bodyRows, false, columns).rows;
        return { ...latest, feeds: { ...latest.feeds, [selectedId!]: {
          ...togglePrompt(job, latest.nowMs, columns, currentRows, latest.feeds?.[selectedId!], turnId), surface: e.surface,
        } } };
      });
    };
    const toggleAll = async () => {
      await writeView($, latest => {
        const room = selectedForum(latest);
        if (!room || latest.selectedId !== selectedId) return latest;
        const currentRows = paneLayout(latest, room, bodyRows, false, columns).rows;
        return { ...latest, feeds: { ...latest.feeds, [selectedId!]: {
          ...toggleForumPosts(room, latest.nowMs, columns, currentRows, latest.feeds?.[selectedId!]), surface: e.surface,
        } } };
      });
    };
    // Budget the drawn rows, not the retained messages. Reserve 36k for the
    // (bounded) job list, footer and Button labels. Offscreen bodies stay whole.
    let remaining = 64_000;
    let styles = 1800;
    const drawSpans = (spans: Span[]) => {
      if (spans.length > styles) spans = [{ text: spans.map(span => span.text).join('') }];
      styles -= spans.length;
      return spans.map(span => {
      let text = span.text;
      if (text.length > remaining) text = remaining > 0
        ? `${limitChars(text, remaining - 1)}…` : '';
      remaining -= text.length;
      return <Text color={span.color} backgroundColor={span.background} bold={span.bold} italic={span.italic} dimColor={span.dim}
        wrap="truncate-end">{text}</Text>;
    }); };
    const tableEntries = [...header.forumRooms, ...header.jobs];
    const animalEntry = (job: CodexLiveJob) => {
      if (!Client || !pasture.isOpen) return;
      const { lead, lines } = animalRow(job, selectedId === job.id, columns, state, tableEntries, e.props.isFocused), at = stance(job);
      return <Box key={`header-${job.id}`} flexDirection="row" height={3} flexShrink={0} overflow="hidden">
        <Box width={lead.text.length} flexShrink={0}><Text>{drawSpans([lead])}</Text></Box>
        <Client key={`animal-${at.pose}-${job.id}`} module="./animal.tsx" props={{ id: job.id, kind: animalKind(job), stance: at, isLight: pasture.isLight }} width={animalWidth} height={3} />
        <Button key={job.id} plain onPress={() => select($, job.id, poll)}><Text wrap="truncate-end">{drawSpans(lines[0]!)}{'\n'}{drawSpans(lines[1]!)}</Text></Button>
      </Box>;
    };
    return <Box key="pane" flexDirection="column" width={bodyColumns} paddingLeft={margin} height={engineOffset + bodyRows + 1} minHeight={0} flexShrink={1}>
      {engineOffset > 0 && <Box key="engine-offset-pad" height={engineOffset} flexShrink={0} />}
      {!!header.titleRows && <Box key="list-title" height={1} flexShrink={0} overflow="hidden">
        <Text wrap="truncate-end">{drawSpans(listTitle(state, columns))}</Text>
      </Box>}
      {header.titleRows > 1 && <Box key="title-gap" height={1} flexShrink={0}><Text wrap="truncate-end"> </Text></Box>}
      {header.forumRooms.map(room => <Box key={`header-${forumId(room)}`} height={1} flexShrink={0} overflow="hidden">
        <Button key={forumId(room)} plain onPress={() => select($, forumId(room), poll)}><Text wrap="truncate-end">
          {drawSpans(tableRow(room, selectedId === forumId(room), columns, state, tableEntries, e.props.isFocused))}</Text></Button>
      </Box>)}
      {!!header.roomGap && <Box key="room-gap" height={1} flexShrink={0}><Text wrap="truncate-end"> </Text></Box>}
      {header.jobs.map(job => animalEntry(job) ?? <Box key={`header-${job.id}`} height={1} flexShrink={0} overflow="hidden">
        <Button key={job.id} plain onPress={() => select($, job.id, poll)}><Text wrap="truncate-end">
          {drawSpans(tableRow(job, selectedId === job.id, columns, state, tableEntries, e.props.isFocused))}</Text></Button>
      </Box>)}
      {(header.toggle || header.clear) && <Box key="header-toggle" flexDirection="row" paddingLeft={indent} height={1} flexShrink={0} overflow="hidden">
        {headerToggle && <Button key="toggle-jobs" plain hotkey={compactToggle ? 'j' : undefined} onPress={async () => {
          await writeView($, latest => {
            const current = selectedForum(latest) ?? selectedJob(latest);
            const pages = paneLayout(latest, current, bodyRows, !!updateFailure() || !!latest.discoveryWarning, columns).header.pageCount ?? 1;
            const nextPage = (latest.historyPage ?? 0) + 1;
            return !latest.jobsExpanded ? { ...latest, jobsExpanded: true, historyPage: 0 }
              : nextPage < pages ? { ...latest, historyPage: nextPage } : { ...latest, jobsExpanded: false, historyPage: 0 };
          });
        }}><Text color="inactive" wrap="truncate-end">{toggleText}</Text></Button>}
        {headerToggle && headerClear && <Text>  </Text>}
        {headerClear && <Button key="clear-finished" plain hotkey={clearHotkey} onPress={clear}><Text color="inactive">{clearText}</Text></Button>}
      </Box>}
      {header.rows > 0 && <Box key="header-gap" height={1} flexShrink={0}>
        <Text wrap="truncate-end"> </Text>
      </Box>}
      {top.map((spans, i) => <Box key={`forum-pinned-${i}`} height={1} flexShrink={0} overflow="hidden">
        <Text wrap="truncate-end">{drawSpans(spans)}</Text>
      </Box>)}
      <Box key="transcript" flexDirection="column" height={rows} minHeight={0} flexShrink={1} overflow="hidden">
        {Array.from({ length: rows }, (_, i) => {
          const line = window.lines[i];
          return <Box key={line?.key ?? `padding-${i}`} height={1} flexShrink={0} overflow="hidden">
            {line?.togglePostId ? <Button key={`toggle-post-${line.key}`} plain onPress={() => toggle(line.togglePostId!)}>
              <Text wrap="truncate-end">{drawSpans(line.spans)}</Text>
            </Button> : line?.togglePromptId ? <Button key={`toggle-prompt-${line.togglePromptId}`} plain onPress={() => toggle(line.togglePromptId!)}>
              <Text wrap="truncate-end">{drawSpans(line.spans)}</Text>
            </Button> : <Text wrap="truncate-end">{line?.spans.length ? drawSpans(line.spans) : ' '}</Text>}
          </Box>;
        })}
      </Box>
      {nameHint && <Box key="name-reuse-hint" height={1} flexShrink={0} overflow="hidden">
        <Text color="inactive" wrap="truncate-end">{fit(nameHint, columns)}</Text>
      </Box>}
      {footer && bodyRows > 2 && <Box key="footer-gap" height={1} flexShrink={0}><Text wrap="truncate-end"> </Text></Box>}
      {footer && bodyRows > 0 && <Box key="footer" flexDirection="row" height={1} flexShrink={0} overflow="hidden" gap={0}>
        <Box key="live-status" width={width(footer.left)} flexShrink={0}>
          <Text color={footer.color} wrap="truncate-end">{'leftSpans' in footer ? drawSpans(footer.leftSpans) : footer.left}</Text>
        </Box>
        {/* Not in fragments: a fragment in a row is laid out as a column. */}
        {'toggle' in footer && <Text wrap="truncate-end">{footer.toggleGap}</Text>}
        {'toggle' in footer && <Button key="toggle-forum-posts" plain onPress={toggleAll}><Text color="suggestion" wrap="truncate-end">{footer.toggle}</Text></Button>}
        {'action' in footer && !!footer.action && <Text color="inactive" wrap="truncate-end">{footer.actionGap}</Text>}
        {'action' in footer && !!footer.action && <Button key="view-agent" plain onPress={() => viewAgent(claudeAgent(selected)!)}><Text color="inactive" wrap="truncate-end">{footer.action}</Text></Button>}
        <Text wrap="truncate-end">{footer.gap}</Text>
        {footer.right && <Text key="footer-tokens" color="inactive" wrap="truncate-end">{footer.right}</Text>}
        {!window.following && !failure && !state.discoveryWarning && <Button key="jump-bottom" plain hotkey="b" onPress={jumpToBottom}>
          <Text color="suggestion" wrap="truncate-end">{footer.jump}</Text></Button>}
        {tinyHistory && <Button key="toggle-jobs" plain hotkey="j" onPress={() => {
          const index = compactIds.indexOf(selectedId!);
          return select($, compactIds[(index + 1) % compactIds.length]!, poll);
        }}><Text color="inactive" wrap="truncate-end">{historyText}</Text></Button>}
        {tinyClear && columns >= clearWidth + 2 && <Text>  </Text>}
        {tinyClear && <Button key="clear-finished" plain hotkey={clearHotkey} onPress={clear}><Text color="inactive">{clearText}</Text></Button>}
      </Box>}
      <Box key="scroll-sentinel" height={1} flexShrink={0}><Text wrap="truncate-end"> </Text></Box>
    </Box>;
  });
};
