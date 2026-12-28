import { atom, read, update } from 'claude-code';
import type { EngineInterface } from 'claude-code';
import type { CodexLiveJob, CodexLiveJobApprovals, CodexLiveLine, CodexLiveMarker, CodexLiveState, ForumRoom } from '../types';
import { ATTENTION_SESSION_LIMIT, CLAUDE_AGENT_PREFIX, attention, boundState, clean, detailedTurns, expireQuestion, fitState, groupedSessions, jobLifecycle, jobSummary, jobView, liveLine, markerView, normalizeSessions, oldestJob,
  retainedTurns, sessionForId, sessionId, unavailableJob, unresolvedInferred, usageSnapshots, visibleSessions } from './model';
import { feedLines, hasIndexSummary, paneLayout, normalizeFeed, recentEndedJobIds, selectedJob, timelineAxis, timelineSpans } from './layout';
import { createForumPoller, forumId, selectedForum } from './forum';
import { claudeDetails, mergeClaudeUsage, readClaudeAgents } from './claude';
import { checkedView, openPane, publishView, quietSites, reportFailure, updateFailure, viewports } from './runtime';

const view = atom({ plugin: 'fugato-live', key: 'view' } as const,
  { jobs: [], selectedId: null, nowMs: 0 } as CodexLiveState);
const line = atom({ plugin: 'fugato-live', key: 'line' } as const, null as CodexLiveLine | null);
const closedIn = atom({ plugin: 'fugato-live', key: 'closedIn' } as const, '');

// Charge serialized UTF-16 bytes, including escaping, separately from the
// published view's character budget. A single oversized read is never cached.
const PAYLOAD_CACHE_BYTES = 8 * 1024 * 1024;
const READ_BYTES = 4 * 1024 * 1024; // The host's $.fs.read byte ceiling for one call.
const FILE_BYTES = 32 * 1024 * 1024;

// A long turn's record can exceed one read. Take it in pieces that begin where a
// character begins: a cut inside one would come back as U+FFFD on both sides.
async function readWhole($: EngineInterface, path: string, size: number): Promise<string> {
  if (size <= READ_BYTES) return $.fs.read(path);
  if (size > FILE_BYTES) throw new Error('Record too large');
  const before = jobStamp(await $.fs.stat(path));
  let text = '';
  for (let start = 0; start < size;) {
    let end = Math.min(size, start + READ_BYTES);
    if (end < size) for (const least = end - 16; ; end--) {
      if (end <= least) throw new Error('Record has no safe place to divide');
      const next = await $.fs.read(path, { offset: end, length: 4 });
      if (next && next[0] !== '\uFFFD') break;
    }
    text += await $.fs.read(path, { offset: start, length: end - start });
    start = end;
  }
  if (jobStamp(await $.fs.stat(path)) !== before) throw new Error('Record changed while it was read');
  return text;
}

async function readIndexJobs($: EngineInterface, path: string, markers: ReadonlyMap<string, Cached>) {
  const jobs = new Map<string, Record<string, unknown>>();
  try {
    const stat = await $.fs.stat(path);
    if (stat.kind !== 'file') return jobs;
    const index = JSON.parse(await readWhole($, path, stat.size));
    if (Array.isArray(index?.jobs)) for (const job of index.jobs) {
      if (markers.has(job?.id) && typeof job.status === 'string' && job.status.trim()) jobs.set(job.id, job);
    }
  } catch { /* Keep the last good view when the index is also unreadable. */ }
  return jobs;
}

function staleView(job: CodexLiveJob): CodexLiveJob {
  return { ...job, detailsUnavailable: true,
    ...('fromWorkspaceIndex' in job ? { fromWorkspaceIndex: false } : {}) };
}

function unresolvedFromIndex(index: Record<string, unknown>, job: CodexLiveJob, previous: CodexLiveJob): boolean {
  if (index.result) return !!job.unresolved;
  const gemini = job.backend === 'antigravity';
  if (!gemini && index.jobClass === 'task' && !index.recovered && unresolvedInferred(index.status, index)) return true;
  if (index.recovered === true || index.turnEnded === true || (gemini
    ? index.acpProcessExited === true || index.turnSubmission === null : index.interruptionConfirmed === true)) return false;
  if (previous.unresolved) return true;
  if (job.active || index.jobClass !== 'task' || !(index.turnId || index.turnSubmission)) return false;
  if (index.turnResolution === 'unknown') return true;
  if (gemini) return index.turnEnded === false;
  return ['interrupted', 'cancelled'].includes(job.status) && (index.turnEnded === false || index.interruptionConfirmed === false);
}

function jobApprovals(value: unknown, job: CodexLiveJob, nowMs: number): CodexLiveJobApprovals | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const pendingObj = raw.pendingQuestion && typeof raw.pendingQuestion === 'object' && !Array.isArray(raw.pendingQuestion)
    ? raw.pendingQuestion as Record<string, unknown> : undefined;
  const deadline = pendingObj?.expiresAt !== undefined ? Number(pendingObj.expiresAt) : NaN;
  const expiresAt = typeof deadline === 'number' && Number.isFinite(deadline) ? deadline : undefined;
  const pending = job.active && pendingObj?.kind === 'action-approval' && pendingObj.answer == null && !(deadline <= nowMs) ? 1 : 0;
  let answered = 0;
  const totals = raw.approvalTotals && typeof raw.approvalTotals === 'object' && !Array.isArray(raw.approvalTotals)
    ? raw.approvalTotals as Record<string, unknown> : undefined;
  if (totals && typeof totals.answered === 'number' && Number.isSafeInteger(totals.answered) && totals.answered >= 0) {
    answered = totals.answered;
  } else if (Array.isArray(raw.questionHistory)) {
    for (const entry of raw.questionHistory) {
      if (entry && typeof entry === 'object' && !Array.isArray(entry) &&
          (entry as Record<string, unknown>).kind === 'action-approval' &&
          (entry as Record<string, unknown>).answer != null) answered++;
    }
  }
  if (!pending && !answered) return undefined;
  return { pending, answered, ...(pending && expiresAt !== undefined ? { expiresAt } : {}) };
}

function expireApprovals(approvals: CodexLiveJobApprovals | undefined, nowMs: number): CodexLiveJobApprovals | undefined {
  if (!approvals) return undefined;
  if (approvals.pending > 0 && approvals.expiresAt !== undefined && nowMs >= approvals.expiresAt) {
    return approvals.answered > 0 ? { pending: 0, answered: approvals.answered } : undefined;
  }
  return approvals;
}

function approvalSnapshots(
  previous: CodexLiveState['approvalsByJob'],
  jobs: readonly CodexLiveJob[],
  nowMs: number,
  foreign: ReadonlySet<string>,
  removed: ReadonlySet<string>,
): CodexLiveState['approvalsByJob'] {
  const snapshots: Record<string, CodexLiveJobApprovals> = {};
  for (const [id, entry] of Object.entries(previous ?? {})) {
    if (foreign.has(id) || removed.has(id)) continue;
    const next = expireApprovals(entry, nowMs);
    if (next) snapshots[id] = next;
  }
  for (const job of jobs) {
    const next = expireApprovals(job.approvals, nowMs);
    if (next) snapshots[job.id] = next;
    else delete snapshots[job.id];
  }
  if (!Object.keys(snapshots).length) return undefined;
  if (JSON.stringify(snapshots).length > 50_000) {
    let size = 2;
    const kept = Object.entries(snapshots).reverse().filter(entry => {
      size += JSON.stringify(entry).length + 1;
      return size <= 50_000;
    }).reverse();
    return Object.fromEntries(kept);
  }
  return snapshots;
}

function jobStamp(stat: { mtimeMs: number; size: number; ctimeMs?: number; dev?: number; ino?: number }): string {
  return [stat.mtimeMs, stat.size, stat.ctimeMs, stat.dev, stat.ino].join('/');
}

type Cached = {
  marker: CodexLiveMarker;
  markerName: string;
  markerMtime?: number;
  markerSize?: number;
  job: CodexLiveJob;
  raw?: unknown;
  full?: CodexLiveJob;
  fullSource?: object;
  processedStamp?: string;
  lastRead?: number;
  nextCheck: number;
  firstEnded?: number;
  missingSince?: number;
  removed?: boolean;
};

export function createPoller($: EngineInterface, options?: {
  includeClaudeAgents?: boolean;
  onCompose?(): void; onBound?(): void; onLayout?(): void;
  onPayloadCache?(snapshot: { bytes: number; budget: number; ids: string[] }): void;
}): (force?: boolean) => Promise<void> {
  const pollForum = createForumPoller($);
  let inFlight: Promise<void> | undefined;
  let tick = 0;
  let session = '';
  let home = '';
  let displayHome = '';
  let canonical = false;
  let lastLine: string | undefined;
  // Null until said once: a notice pinned before a reload outlives the code that set it.
  let lastStatus: string | undefined | null = null;
  let discoverySince: number | undefined;
  // When the pane first showed each failure, for its two minutes in the list.
  const failureShown = new Map<string, number>();
  const cache = new Map<string, Cached>();
  // Evicted entries keep only a header summary and file identity, never raw/details.
  const evicted = new Map<string, Pick<Cached, 'job' | 'processedStamp' | 'lastRead' | 'marker' | 'markerMtime' | 'markerSize' |
    'firstEnded' | 'missingSince' | 'removed'>>();
  const markerNames = new Set<string>();
  const retryMarker = new Map<string, number>();
  const markerErrors = new Map<string, string>();
  const jobErrors = new Map<string, string>();
  let lastDiscovery = '';
  // Keep only identities after ownership moves, including across failed writes.
  const foreignJobs = new Set<string>();
  // Successful observations outside the retained view live only while present.
  const knownJobs = new Set<string>();
  let bounded: { key: string; sources: (object | undefined)[]; state: CodexLiveState } | undefined;
  const payloads = new Map<Cached, number>(); // Insertion order is least recently used first.
  let payloadBytes = 0;
  const observePayloads = () => options?.onPayloadCache?.({ bytes: payloadBytes, budget: PAYLOAD_CACHE_BYTES,
    ids: [...payloads.keys()].map(entry => entry.job.id) });
  const dropPayload = (entry: Cached) => {
    payloadBytes -= payloads.get(entry) ?? 0;
    payloads.delete(entry);
    entry.raw = undefined; entry.full = undefined; entry.fullSource = undefined;
  };
  const cachePayload = (entry: Cached, raw?: unknown, full?: CodexLiveJob, rawBytes = 0) => {
    dropPayload(entry);
    const bytes = full ? JSON.stringify(full).length * 2 : rawBytes;
    if (bytes <= PAYLOAD_CACHE_BYTES) {
      while (payloadBytes + bytes > PAYLOAD_CACHE_BYTES) dropPayload(payloads.keys().next().value!);
      entry.raw = raw; entry.full = full;
      if (full) entry.fullSource = {};
      payloads.set(entry, bytes);
      payloadBytes += bytes;
    }
    observePayloads();
  };
  const touchPayload = (entry: Cached) => {
    const bytes = payloads.get(entry);
    if (bytes === undefined) return;
    payloads.delete(entry); payloads.set(entry, bytes);
  };

  const run = async (force: boolean) => {
    let detailedIds: Set<string> | undefined;
    try {
      tick++;
      const stored = await read($, view);
      let current = checkedView($, stored);
      const repaired = current !== stored;
      // A pane can be open and undrawn: a tab behind another, or waiting for a wider terminal.
      const paneShown = async () => (await $.ui.panes()).some(pane => pane.id === 'fugato-live' &&
        pane.isShown !== false && pane.isPlaced !== false);
      let paneOpen = await paneShown();
      if (!force && !repaired && !groupedSessions(current.jobs).some(job => job.active) && !paneOpen && tick % 5 !== 1) return;
      const expected = JSON.stringify(stored); // Up to 900k characters; idle ticks have left already.
      const now = await $.clock.now();
      const currentSession = await $.session.id();
      const sessionChanged = !!current.sessionId && current.sessionId !== currentSession;
      if (session !== currentSession || repaired) {
        session = currentSession;
        cache.clear(); evicted.clear(); markerNames.clear(); retryMarker.clear(); foreignJobs.clear(); knownJobs.clear();
        markerErrors.clear(); jobErrors.clear(); lastDiscovery = '';
        discoverySince = undefined; failureShown.clear();
        bounded = undefined;
        payloads.clear(); payloadBytes = 0;
      }
      if (sessionChanged) current = { jobs: [], selectedId: null, nowMs: 0 };
      const claude = await readClaudeAgents($, current, now, !!options?.includeClaudeAgents);
      const currentSelection = sessionForId(groupedSessions(current.jobs), current.selectedId);
      detailedIds = new Set(currentSelection ? detailedTurns(currentSelection).map(job => job.id) : []);
      const previouslySeen = new Set(current.seenJobIds ?? current.jobs.map(job => job.id));
      const previouslyKnown = new Set([...previouslySeen, ...current.jobs.map(job => job.id),
        ...knownJobs]);
      const previousLatest = new Map(groupedSessions(current.jobs).map(group => [group.id, group.turns.at(-1)!]));
      const seen = new Set(previouslySeen);
      const joinedThreads = new Set<string>();
      const opened = new Set(current.autoOpenedJobIds ?? current.jobs.filter(job => job.active && job.backend !== 'claude').map(job => job.id));
      const firstEndedAtMs = { ...current.firstEndedAtMs };
      if (!home) {
        const override = await $.env.get('CODEX_COMPANION_HOME');
        const userHome = await $.env.get('HOME') || await $.env.get('USERPROFILE');
        displayHome = userHome || '';
        home = override || (userHome ? `${userHome}/.claude/codex-isolated` : '');
        if (!home && !claude.jobs.length && !sessionChanged) return;
      }
      if (home && !canonical && await $.fs.exists(home)) {
        home = (await $.fs.stat(home, { resolve: true })).realPath || home;
        canonical = true;
      }
      const { rooms: forumRooms, discovery: forumDiscovery } = home
        ? await pollForum(home.replace(/\/$/, ''), currentSession, now, current, paneOpen) : { rooms: [], discovery: undefined };
      const folder = `${home.replace(/\/$/, '')}/duet/sessions/${session}`;
      let directoryError = '';
      const diagnostic = (error: unknown) => clean(error instanceof Error ? error.message : String(error)).slice(0, 300);
      const missing = (error: unknown) => (error as { code?: string })?.code === 'ENOENT' ||
        /\bENOENT\b|no such file or directory/i.test(diagnostic(error));
      const entries = !home ? [] : await $.fs.list(folder).catch(error => {
        // A fresh session has no marker directory yet. Other failures must not
        // be mistaken for an empty inventory, even if cached jobs are readable.
        const tracked = [...previouslyKnown, ...(current.hiddenJobIds ?? [])];
        if (missing(error) && tracked.every(id => id.startsWith(CLAUDE_AGENT_PREFIX)) &&
            (tracked.length || current.hiddenFinishedBefore === undefined)) return [];
        directoryError = diagnostic(error) || 'Directory unreadable';
        return undefined;
      });
      const presentMarkers = entries && new Set(entries.filter(entry => entry.kind === 'file' && entry.name.endsWith('.json'))
        .map(entry => entry.name));
      const removedJobs = new Set<string>();
      if (presentMarkers) for (const [name, entry] of evicted) if (!presentMarkers.has(name)) {
        removedJobs.add(entry.job.id); jobErrors.delete(entry.job.id); evicted.delete(name);
      }
      if (presentMarkers) {
        for (const name of retryMarker.keys()) if (!presentMarkers.has(name)) retryMarker.delete(name);
        for (const name of markerErrors.keys()) if (!presentMarkers.has(name)) markerErrors.delete(name);
        // Marker-age pruning can remove live work's marker while its job file
        // remains readable. Only finished, resolved retained jobs can be dropped.
        for (const [id, entry] of cache) if (entry.job.finished && !entry.job.unresolved && !presentMarkers.has(entry.markerName)) {
          removedJobs.add(id); dropPayload(entry); jobErrors.delete(id); knownJobs.delete(id);
          cache.delete(id); markerNames.delete(entry.markerName); foreignJobs.delete(id);
        }
      }
      for (const entry of entries ?? []) {
        if (entry.kind !== 'file' || !entry.name.endsWith('.json') || markerNames.has(entry.name) || now < (retryMarker.get(entry.name) ?? 0)) continue;
        try {
          const remembered = evicted.get(entry.name);
          const markerPath = `${folder}/${entry.name}`;
          const markerStat = await $.fs.stat(markerPath);
          const unchanged = remembered && remembered.markerMtime === markerStat.mtimeMs && remembered.markerSize === markerStat.size;
          const marker = unchanged ? remembered.marker : markerView(JSON.parse(await $.fs.read(markerPath)));
          const previous = !foreignJobs.has(marker.jobId) ? current.jobs.find(job => job.id === marker.jobId) : undefined;
          const memo = unchanged ? remembered : undefined;
          if (!cache.has(marker.jobId)) {
            const cached: Cached = {
              marker, markerName: entry.name, markerMtime: markerStat.mtimeMs, markerSize: markerStat.size,
              job: memo?.job ?? (previous ? jobSummary(previous) : unavailableJob(marker)),
              processedStamp: memo?.processedStamp, lastRead: memo?.lastRead,
              firstEnded: memo?.firstEnded,
              missingSince: memo?.missingSince, removed: memo?.removed,
              nextCheck: 0,
            };
            cache.set(marker.jobId, cached);
            if (previous && previous.detailsLoaded !== false) cachePayload(cached, undefined, previous);
          }
          evicted.delete(entry.name);
          markerNames.add(entry.name); // Only a successful parse marks the marker seen.
          retryMarker.delete(entry.name);
          markerErrors.delete(entry.name);
        } catch (error) {
          retryMarker.set(entry.name, now + 5000);
          markerErrors.set(entry.name, diagnostic(error));
        }
      }
      const discoveryWarning = directoryError ? 'Discovery warning: session directory unreadable; inventory may be incomplete'
        : markerErrors.size ? `Discovery warning: ${markerErrors.size} unreadable session markers; inventory may be incomplete` : undefined;
      const discovery = discoveryWarning ? JSON.stringify([directoryError, [...markerErrors].sort()]) : '';
      if (discovery !== lastDiscovery) {
        $.ui.log(`fugato-live: ${discoveryWarning ?? 'Discovery recovered'}${directoryError ? ` · ${directoryError}` : ''}`, { to: 'debug' });
        lastDiscovery = discovery;
      }
      discoverySince = discoveryWarning ? discoverySince ?? now : undefined;
      const newlyActive: string[] = [];
      const newlyFailed = new Set<string>();
      const indexes = new Map<string, Awaited<ReturnType<typeof readIndexJobs>>>();
      const recovered = (entry: Cached) => {
        if (jobErrors.delete(entry.job.id)) $.ui.log(`fugato-live: Job ${clean(entry.job.id)} read recovered`, { to: 'debug' });
      };
      const unreadable = async (entry: Cached, error: unknown) => {
        const reason = diagnostic(error) || 'Job unreadable';
        if (jobErrors.get(entry.job.id) !== reason) {
          $.ui.log(`fugato-live: Job ${clean(entry.job.id)} unreadable · ${reason}`, { to: 'debug' });
          jobErrors.set(entry.job.id, reason);
        }
        entry.nextCheck = now + 5000;
        const indexPath = entry.marker.jobFile.replace(/([/\\])jobs[/\\][^/\\]+$/, '$1state.json');
        if (indexPath !== entry.marker.jobFile) {
          if (!indexes.has(indexPath)) indexes.set(indexPath, await readIndexJobs($, indexPath, cache));
          const indexed = indexes.get(indexPath)!.get(entry.marker.jobId);
          if (indexed) {
            if (!belongsHere(indexed, entry)) return;
            // A task's missing private result normally means its outcome is
            // unresolved. An index omits that result for every task by design.
            const indexedBackend = indexed.backend ?? (indexed.request && typeof indexed.request === 'object' ? (indexed.request as Record<string, unknown>).backend : undefined) ?? entry.job.backend;
            const rawIndexed = { ...indexed, ...(indexedBackend ? { backend: indexedBackend } : {}), jobClass: indexed.result ? indexed.jobClass : undefined };
            const job = jobView(rawIndexed,
              { ...entry.marker, summary: clean(indexed.summary).slice(0, 1000) || entry.marker.summary }, false, now);
            if (unresolvedFromIndex(indexed, job, entry.job)) {
              Object.assign(job, { status: 'unresolved', active: false, finished: false, unresolved: true });
            }
            const approvals = jobApprovals(rawIndexed, job, now);
            if (sessionId(entry.job) !== sessionId(job) && previouslyKnown.has(job.id)) joinedThreads.add(job.id);
            const updated = Date.parse(typeof indexed.updatedAt === 'string' ? indexed.updatedAt : '');
            const summary = { ...job, ...(approvals ? { approvals } : {}), fromWorkspaceIndex: true, detailsUnavailable: true,
              lastUpdateMs: Number.isFinite(updated) ? updated : entry.job.lastUpdateMs };
            entry.job = summary;
            entry.missingSince = undefined; entry.removed = false;
            return;
          }
        }
        entry.job = staleView(entry.job);
        // Two ENOENT observations at least five seconds apart prove removal
        // only while both the session inventory and the jobs parent are readable
        // and that listing no longer names the job file.
        const parent = entry.marker.jobFile.replace(/[/\\][^/\\]+$/, '') || '/';
        const base = entry.marker.jobFile.slice(parent.length + 1);
        const gone = !directoryError && missing(error) &&
          await $.fs.list(parent).then(entries => !entries.some(item => item.name === base), () => false);
        if (gone) {
          if (entry.missingSince !== undefined && now - entry.missingSince >= 5000) entry.removed = true;
          entry.missingSince ??= now;
        } else entry.missingSince = undefined;
        if (entry.removed) removedJobs.add(entry.job.id);
      };
      const belongsHere = (raw: { sessionId?: unknown } | null, entry: Cached): boolean => {
        const id = entry.marker.jobId;
        // Missing session IDs are legacy records scoped by their marker.
        if (typeof raw?.sessionId !== 'string' || !raw.sessionId || raw.sessionId === currentSession) {
          foreignJobs.delete(id);
          return true;
        }
        foreignJobs.add(id);
        jobErrors.delete(id);
        cache.delete(id);
        evicted.delete(entry.markerName);
        markerNames.delete(entry.markerName);
        retryMarker.set(entry.markerName, now + 10000);
        return false;
      };
      // Read before eviction: a newly discovered old marker may describe a live job.
      // Keep this tick's selected reads until hydration, even if their raw
      // records exceed the private cache together.
      const selectedReads = new Map<string, unknown>();
      let recheckedHistory = false;
      for (const entry of cache.values()) {
        if (now < entry.nextCheck) continue;
        try {
          const stat = await $.fs.stat(entry.marker.jobFile);
          const stamp = jobStamp(stat);
          const age = now - (entry.lastRead ?? now);
          const historyDue = entry.job.finished && !recheckedHistory && age >= 300_000;
          if (stamp !== entry.processedStamp || entry.job.detailsUnavailable || historyDue ||
              (entry.job.active || entry.job.unresolved) && age >= 60_000) {
            if (historyDue) recheckedHistory = true;
            const text = await readWhole($, entry.marker.jobFile, stat.size);
            const raw = JSON.parse(text);
            if (!belongsHere(raw, entry)) continue;
            const job = jobView(raw, entry.marker, false, now);
            const approvals = jobApprovals(raw, job, now);
            if ((entry.processedStamp !== undefined || current.jobs.some(previous => previous.id === job.id)) &&
                sessionId(entry.job) !== sessionId(job)) joinedThreads.add(job.id);
            if (detailedIds.has(job.id)) selectedReads.set(job.id, raw);
            cachePayload(entry, raw, undefined, text.length * 2);
            entry.job = { ...job, ...(approvals ? { approvals } : {}), lastUpdateMs: now };
            entry.processedStamp = stamp; // Commit only after read + parse + projection succeeded.
            entry.lastRead = now;
          }
          recovered(entry);
          entry.missingSince = undefined; entry.removed = false;
          entry.nextCheck = entry.job.finished ? now + 10000 : 0;
        } catch (error) { await unreadable(entry, error); }
      }
      for (const entry of [...cache.values(), ...evicted.values()]) if (entry.removed) removedJobs.add(entry.job.id);
      for (const entry of cache.values()) {
        if (foreignJobs.has(entry.job.id) || removedJobs.has(entry.job.id)) continue;
        // Also retry bookkeeping after a rejected state write with unchanged mtime.
        if (entry.processedStamp !== undefined || hasIndexSummary(entry.job)) {
          if (!previouslyKnown.has(entry.job.id) && entry.job.active && !opened.has(entry.job.id)) newlyActive.push(entry.job.id);
          seen.add(entry.job.id);
        }
        if (jobLifecycle(entry.job).status === 'failed') {
          // A correction from a previously finished view is news too, even
          // if recovery preserved the original completion time.
          const before = current.jobs.find(job => job.id === entry.job.id);
          const ended = Date.parse(entry.job.completedAt);
          if (before ? before.active || before.unresolved || ['completed', 'needs_input', 'blocked'].includes(before.status)
            : !previouslyKnown.has(entry.job.id) && now - ended < 120_000) newlyFailed.add(entry.job.id);
        }
        if (entry.job.finished) {
          // A reloaded cleared history has no retained end observation. Keep
          // its creation-time fallback instead of making it newly finished.
          // Jobs still in the last good view (including active-at-clear jobs)
          // continue to receive their actual first observed end time.
          const clearedHistory = current.hiddenFinishedBefore !== undefined && !current.jobs.some(job => job.id === entry.job.id)
            ? Date.parse(entry.job.createdAt) : NaN;
          entry.firstEnded ??= firstEndedAtMs[entry.job.id] ?? (Number.isFinite(clearedHistory) ? clearedHistory : now);
          firstEndedAtMs[entry.job.id] = entry.firstEnded;
        } else if (entry.job.active || entry.job.unresolved) { delete firstEndedAtMs[entry.job.id]; entry.firstEnded = undefined; }
      }
      // A reload may coincide with an unreadable marker/directory. Preserve
      // live and unresolved work even when marker-age pruning removed its marker.
      const restored: Cached[] = current.jobs.filter(job => {
        if (job.backend === 'claude' || cache.has(job.id) || foreignJobs.has(job.id)) return false;
        if (job.finished && !job.unresolved && presentMarkers && !presentMarkers.has(`${job.id}.json`)) {
          removedJobs.add(job.id);
          return false;
        }
        return true;
      }).map(job => ({
        marker: { jobId: job.id, jobFile: '', summary: job.label, title: '', createdAt: job.createdAt },
        markerName: '', job: staleView(jobSummary(job)),
        full: job.detailsLoaded !== false ? job : undefined, nextCheck: Infinity,
      }));
      // Include evicted summaries when grouping: a follow-up can immediately
      // restore its entire conversation before the marker's retry deadline.
      const knownIds = new Set([...cache.keys(), ...restored.map(entry => entry.job.id)]);
      const remembered: Cached[] = [...evicted.entries()].filter(([, entry]) => !knownIds.has(entry.job.id))
        .map(([markerName, entry]) => ({ ...entry, markerName, nextCheck: now + 10000 }));
      // Agent rows share planning, retention and selection, but never enter
      // the file/marker caches or trigger automatic pane opening.
      const openForWorker = newlyActive.length > 0;
      for (const id of newlyActive) opened.add(id);
      const resumed = new Set<string>();
      const agents: Cached[] = claude.jobs.map(job => {
        const before = claude.previous.get(job.id);
        if (job.active && !before) newlyActive.push(job.id);
        if (job.status === 'failed' && before && !before.finished) newlyFailed.add(job.id);
        if (!job.finished) {
          resumed.add(job.id);
          delete firstEndedAtMs[job.id];
          failureShown.delete(job.id);
        } else if (job.completedAt) firstEndedAtMs[job.id] = Date.parse(job.completedAt);
        seen.add(job.id);
        return { marker: { jobId: job.id, jobFile: '', summary: job.label, title: '', createdAt: job.createdAt },
          markerName: '', job, nextCheck: Infinity };
      });
      let newest = [...cache.values(), ...restored, ...remembered, ...agents].filter(entry => !foreignJobs.has(entry.job.id) && !removedJobs.has(entry.job.id))
        .sort((a, b) => b.job.createdAt.localeCompare(a.job.createdAt) || b.job.id.localeCompare(a.job.id));
      // Expiry is a clock transition, including when the file is unchanged or unreadable.
      for (const entry of newest) {
        entry.job = expireQuestion(entry.job, now);
        if (entry.job.approvals) entry.job = { ...entry.job, approvals: expireApprovals(entry.job.approvals, now) };
        if (entry.full) {
          entry.full = expireQuestion(entry.full, now);
          if (entry.full.approvals) entry.full = { ...entry.full, approvals: expireApprovals(entry.full.approvals, now) };
        }
      }
      const byId = new Map(newest.map(entry => [entry.job.id, entry]));
      // Selection and hydration use lightweight summaries, before any event
      // serialization or transcript layout. Replanning is cheap after hydration.
      const plan = (latest: CodexLiveState) => {
        // Migrate a saved total before adding a follow-up found on this poll.
        if (Object.keys(latest.turnCounts ?? {}).some(id => id.startsWith('thread:'))) latest = normalizeSessions(latest);
        const rooms: ForumRoom[] = [...forumRooms];
        // A command can select an older room during this tick's filesystem
        // reads. Preserve that choice through CAS; hydrate it on the next tick.
        const openedForum = selectedForum(latest);
        if (openedForum?.sessionId === currentSession && latest.selectedId !== current.selectedId &&
            !rooms.some(room => room.roomId === openedForum.roomId)) rooms.push(openedForum);
        const turnCounts = { ...latest.turnCounts };
        for (const entry of newest) if ((!previouslyKnown.has(entry.job.id) && seen.has(entry.job.id)) || joinedThreads.has(entry.job.id)) {
          const id = sessionId(entry.job);
          // After reload, older omitted turns are rediscovered from markers.
          // Their count is already included; only newer arrivals extend it.
          const previous = previousLatest.get(id);
          if (!previous || oldestJob(entry.job, previous) > 0 || joinedThreads.has(entry.job.id)) {
            turnCounts[id] = (turnCounts[id] ?? 0) + 1;
          }
        }
        // Include this tick's first end observations before deciding visibility.
        const removedSessions = new Set(latest.jobs.filter(job => foreignJobs.has(job.id) || removedJobs.has(job.id)).map(sessionId));
        const feeds = removedSessions.size && latest.feeds
          ? Object.fromEntries(Object.entries(latest.feeds).filter(([id]) => !foreignJobs.has(id) && !removedJobs.has(id) && !removedSessions.has(id)))
          : latest.feeds;
        const hiddenJobIds = latest.hiddenJobIds?.filter(id => !removedJobs.has(id) && !resumed.has(id));
        const visibility = normalizeSessions({ ...latest, hiddenJobIds, forumRooms: rooms, jobs: newest.map(entry => entry.job), feeds, firstEndedAtMs, turnCounts });
        const visible = visibleSessions(visibility);
        const selectedSession = sessionForId(visible, visibility.selectedId);
        const activated = visible.filter(session => session.turns.some(job => newlyActive.includes(job.id)));
        // Preserve the reader's conversation, including stopped feed anchors.
        // Follow-ups already share its session ID; only an absent selection
        // allows a newly activated conversation to take focus.
        const selectedId = selectedForum(visibility) ? visibility.selectedId : selectedSession?.id
          ?? activated.find(session => session.backend !== 'claude')?.id ?? activated[0]?.id
          ?? visible.find(session => session.active)?.id ?? visible[0]?.id ?? null;
        const protectedAttention = new Set(visible.filter(session => attention(session) === 'blocked')
          .sort((a, b) => oldestJob(b, a)).slice(0, ATTENTION_SESSION_LIMIT).map(session => session.id));
        // An older Claude agent can fail while many younger agents run.
        // Reserve a history slot for the alert until the pane has shown it.
        const failures = visible.filter(job => job.backend === 'claude' && job.status === 'failed' &&
          (newlyFailed.has(job.id) || latest.unseenFailedIds?.includes(job.id) ||
            now - (failureShown.get(job.id) ?? -Infinity) < 120_000));
        const history = new Set(failures.slice(0, 20));
        for (const session of visible) {
          if (history.size >= 20) break;
          history.add(session);
        }
        const retained = visible.filter(session => history.has(session) || session.active || session.unresolved ||
          session.id === selectedId || protectedAttention.has(session.id));
        const retainedSessions = new Set(retained.map(session => session.id));
        const attentionOmitted = visible.filter(session => attention(session) && !retainedSessions.has(session.id)).length;
        const retainedIds = new Set(retained.flatMap(session => retainedTurns(session, latest.openedJobId).map(job => job.id)));
        const selected = sessionForId(retained, selectedId);
        const detailedIds = new Set(selected ? detailedTurns(selected).map(job => job.id) : []);
        for (const session of visible) turnCounts[session.id] = session.turnCount;
        return { visibility, selectedId, retained, retainedSessions, retainedIds, detailedIds, turnCounts, attentionOmitted };
      };
      let planned = plan(current);
      let hydrated = false;
      // Snapshot every selected payload before projecting or hydrating any miss:
      // replacing one raw record must not evict the next selected turn's source.
      const selectedPayloads = new Map([...planned.detailedIds].map(id => {
        const entry = byId.get(id)!;
        return [id, { raw: selectedReads.get(id) ?? entry.raw, full: entry.full, source: entry.fullSource }] as const;
      }));
      const details = new Map<string, { full: CodexLiveJob; source: object }>();
      const projectDetails = (entry: Cached, raw = selectedPayloads.get(entry.job.id)?.raw ?? entry.raw) => {
        const saved = selectedPayloads.get(entry.job.id);
        let full = saved?.full ?? entry.full;
        if (!full && raw) {
          full = jobView(raw, entry.marker, true, now);
          const approvals = jobApprovals(raw, full, now);
          if (approvals) full = { ...full, approvals };
        }
        if (!full && entry.job.detailsUnavailable) full = current.jobs.find(job => job.id === entry.job.id && job.detailsLoaded !== false);
        if (full) {
          touchPayload(entry);
          details.set(entry.job.id, { full, source: saved?.source ?? entry.fullSource ?? {} });
        }
      };
      // An unchanged mtime cannot hydrate details discarded during eviction.
      // Only the five newest selected turns may trigger these extra reads.
      for (const id of planned.detailedIds) {
        const entry = byId.get(id)!;
        const saved = selectedPayloads.get(id);
        if (saved?.raw || saved?.full || !entry.marker.jobFile || entry.job.detailsUnavailable) {
          projectDetails(entry);
          continue;
        }
        hydrated = true;
        try {
          const stat = await $.fs.stat(entry.marker.jobFile);
          const raw = JSON.parse(await readWhole($, entry.marker.jobFile, stat.size));
          if (!belongsHere(raw, entry)) continue;
          const summary = jobView(raw, entry.marker, false, now);
          const approvals = jobApprovals(raw, summary, now);
          entry.job = { ...summary, ...(approvals ? { approvals } : {}), lastUpdateMs: jobStamp(stat) === entry.processedStamp
            ? entry.job.lastUpdateMs : now };
          projectDetails(entry, raw);
          entry.processedStamp = jobStamp(stat);
          entry.lastRead = now;
          recovered(entry);
          entry.missingSince = undefined; entry.removed = false;
          entry.nextCheck = entry.job.finished ? now + 10000 : 0;
          if (entry.job.finished) firstEndedAtMs[id] = entry.firstEnded ??= firstEndedAtMs[id] ?? now;
          else if (entry.job.active || entry.job.unresolved) { delete firstEndedAtMs[id]; entry.firstEnded = undefined; }
        } catch (error) { await unreadable(entry, error); projectDetails(entry); }
      }
      if (hydrated) {
        newest = newest.filter(entry => !foreignJobs.has(entry.job.id) && !removedJobs.has(entry.job.id));
        planned = plan(current);
      }
      // Full selected projections can exceed the private cache in aggregate.
      // Cache the same bounded transcript the pane can display in that case,
      // rather than permanently missing and rereading an unchanged turn.
      const detailBytes = [...details].reduce((bytes, [id, detail]) => {
        const entry = byId.get(id)!;
        return bytes + ((entry.full === detail.full ? payloads.get(entry) : undefined) ?? JSON.stringify(detail.full).length * 2);
      }, 0);
      if (detailBytes > PAYLOAD_CACHE_BYTES) {
        const compact = boundState({ jobs: [...details.values()].map(detail => detail.full),
          selectedId: planned.selectedId, nowMs: now });
        for (const full of compact.jobs) details.set(full.id, { full, source: {} });
      }
      // Release raw and unselected payloads first so selected projections fit
      // together; each cached full remains stable across unchanged polls.
      for (const entry of payloads.keys()) if (!details.has(entry.job.id) || entry.raw) dropPayload(entry);
      for (const [id, detail] of details) {
        const entry = byId.get(id)!;
        if (entry.full !== detail.full) {
          cachePayload(entry, undefined, detail.full);
          detail.source = entry.fullSource ?? detail.source;
        }
      }
      selectedPayloads.clear();
      selectedReads.clear();
      if (paneOpen && selectedForum(current)) paneOpen = await paneShown();
      const agent = planned.selectedId && byId.get(planned.selectedId);
      if (agent && agent.job.backend === 'claude') {
        if (paneOpen) paneOpen = await paneShown();
        const before = claude.previous.get(agent.job.id);
        agent.job = await claudeDetails($, agent.job, before,
          paneOpen && claude.available && (claude.listed.has(agent.job.agentId!) || !before?.detailsLoaded));
      }
      const compose = (latest: CodexLiveState, selection?: ReturnType<typeof plan>): CodexLiveState => {
        options?.onCompose?.();
        if (sessionChanged && latest.sessionId !== currentSession) latest = current;
        const { visibility, selectedId, retained, retainedSessions, retainedIds, detailedIds, turnCounts, attentionOmitted } = selection ?? plan(latest);
        const sources: (object | undefined)[] = [];
        const jobs = newest.filter(entry => retainedIds.has(entry.job.id)).map(entry => {
          sources.push(entry.job);
          if (!detailedIds.has(entry.job.id) || entry.job.backend === 'claude') return { ...entry.job, homeDir: displayHome || undefined };
          if (!details.has(entry.job.id)) projectDetails(entry);
          const detail = details.get(entry.job.id);
          // Identity tokens keep the memo from retaining an evicted full payload.
          sources.push(detail?.source);
          if (!detail) return entry.job;
          // Keep any last readable transcript without restoring its stale header.
          const full = 'fromWorkspaceIndex' in entry.job ? { ...entry.job, events: detail.full.events,
            detailsLoaded: detail.full.detailsLoaded, prompt: detail.full.prompt, promptReport: detail.full.promptReport,
            toolUses: detail.full.toolUses } : detail.full;
          return { ...full, homeDir: displayHome || undefined, detailsUnavailable: entry.job.detailsUnavailable, lastUpdateMs: entry.job.lastUpdateMs };
        });
        const unseen = new Set(retained.filter(session => session.status === 'failed' &&
          (newlyFailed.has(session.lifecycleJobId) || latest.unseenFailedIds?.includes(session.lifecycleJobId)))
          .map(session => session.lifecycleJobId));
        if (paneOpen) for (const id of unseen) failureShown.set(id, now);
        const stale = jobs.some(job => job.detailsUnavailable);
        // Posts in a live room age by the second. Closed rooms only need their
        // ages to move by the minute, and never backwards.
        let nowMs = paneOpen && forumRooms.some(room => room.status !== 'closed') ? Math.floor(now / 1000) * 1000
          : stale || jobs.some(job => !job.finished) ? Math.floor(now / 5000) * 5000
            : paneOpen && forumRooms.length ? Math.max(latest.nowMs, Math.floor(now / 60_000) * 60_000) : latest.nowMs;
        if (!nowMs && (forumRooms.length || jobs.some(job => Number.isFinite(Date.parse(job.startedAt))))) nowMs = now;
        const approvalsByJob = approvalSnapshots(latest.approvalsByJob, newest.map(entry => entry.job), now, foreignJobs, removedJobs);
        const usageByJob = mergeClaudeUsage(latest.usageByJob, claude.usage);
        let candidate: CodexLiveState = { ...latest, forumDiscovery, forumRooms: visibility.forumRooms?.map(room => ({ ...room,
          viewedPosts: paneOpen && room.posts && !room.warning && forumId(room) === selectedId && selectedId === current.selectedId
            ? room.postCount : latest.forumRooms?.find(old => old.roomId === room.roomId)?.viewedPosts })),
          jobs, selectedId, nowMs, sessionId: currentSession,
          ...(usageByJob || newest.some(entry => entry.job.usage) ? { usageByJob: usageSnapshots(
            Object.fromEntries(Object.entries(usageByJob ?? {}).filter(([id]) => !foreignJobs.has(id))), newest.map(entry => entry.job)) } : {}),
          ...(approvalsByJob ? { approvalsByJob } : latest.approvalsByJob ? { approvalsByJob: undefined } : {}),
          turnCounts: Object.fromEntries(Object.entries(turnCounts).filter(([id]) => retainedSessions.has(id))),
          discoveryWarning, attentionOmitted,
          ...(unseen.size && !paneOpen ? { unseenFailedIds: [...unseen] } : latest.unseenFailedIds ? { unseenFailedIds: undefined } : {}),
          feeds: visibility.feeds && Object.fromEntries(Object.entries(visibility.feeds).filter(([id]) => retainedSessions.has(id) || id.startsWith('forum:'))),
          viewedSessionIds: visibility.viewedSessionIds,
          newSessionIds: [...new Set([...(visibility.newSessionIds ?? []),
            ...retained.filter(session => session.turns.some(job => newlyActive.includes(job.id)) &&
              !visibility.viewedSessionIds?.includes(session.id)).map(session => session.id)])]
            .filter(id => retainedSessions.has(id) && id !== selectedId),
          // Omitted marker rediscovery must not invalidate an unchanged retained transcript.
          seenJobIds: [...seen].filter(id => retainedIds.has(id)), autoOpenedJobIds: [...opened].filter(id => retainedIds.has(id)),
          hiddenJobIds: visibility.hiddenJobIds,
          firstEndedAtMs: Object.fromEntries(Object.entries(firstEndedAtMs).filter(([id]) => retainedIds.has(id))),
          recentEndedIds: recentEndedJobIds(retained, now, job => {
            const latestId = sessionForId(retained, job.id)!.lifecycleJobId;
            // The line sends the person here for a failure, however old: list it
            // until the pane has shown it for the usual two minutes.
            if (unseen.has(latestId)) return now;
            if (failureShown.has(latestId)) return failureShown.get(latestId)!;
            const end = Date.parse(job.completedAt);
            return Number.isFinite(end) ? end : firstEndedAtMs[latestId] ?? NaN;
          }),
        };
        // Historical rows need another clock publication only when their
        // displayed endpoints move to a different timeline cell.
        if (paneOpen && nowMs === latest.nowMs && nowMs !== now && !forumRooms.length && jobs.length && !stale && jobs.every(job => job.finished)) {
          for (const { columns, bodyRows } of viewports.values()) {
            if (columns < 64) continue;
            const rows = paneLayout(candidate, selectedJob(candidate), bodyRows, false, columns).header.jobs;
            const before = timelineAxis(rows, nowMs), after = timelineAxis(rows, now);
            if (rows.some(job => timelineSpans(job, before).map(span => span.text).join('') !==
                timelineSpans(job, after).map(span => span.text).join(''))) {
              candidate.nowMs = nowMs = now; break;
            }
          }
        }
        // Closed panes retain their last feed anchor. Reuse the bounded projection
        // when only the clock changed; content identities and all other
        // state (including selection and concurrent interactions) invalidate it.
        const key = JSON.stringify({ ...candidate, jobs: undefined, nowMs: undefined });
        if (!paneOpen && bounded?.key === key && sources.length === bounded.sources.length &&
            sources.every((source, i) => source === bounded!.sources[i])) {
          candidate = { ...bounded.state, nowMs };
        } else {
          options?.onBound?.();
          candidate = boundState(candidate);
          bounded = { key, sources, state: { ...candidate } };
        }
        // Only the selected transcript is laid out. Other stopped windows keep
        // their small content anchors/snapshots until selected again.
        const selected = selectedForum(candidate) ?? selectedJob(candidate);
        const feed = selectedId ? candidate.feeds?.[selectedId] : undefined;
        if (paneOpen && selected && feed) {
          const measured = viewports.get(feed.surface ?? 'terminal');
          const columns = measured?.columns ?? feed.columns;
          const rows = measured ? paneLayout(candidate, selected, measured.bodyRows, false, columns).rows : feed.rows ?? 8;
          if (columns) {
            options?.onLayout?.();
            candidate.feeds = { ...candidate.feeds, ['roomId' in selected ? forumId(selected) : selected.id]: normalizeFeed(feedLines(selected, nowMs, columns, feed), rows, { ...feed, columns }) };
          }
        }
        return fitState(candidate);
      };
      detailedIds = planned.detailedIds;
      let candidate = compose(current, planned);
      if (JSON.stringify(candidate) !== expected || updateFailure()) {
        const published = await publishView($, expected, candidate, compose);
        if (!published) return;
        candidate = published; // Status and eviction must use the view actually saved.
      }
      const selected = sessionForId(groupedSessions(candidate.jobs), candidate.selectedId);
      detailedIds = new Set(selected ? detailedTurns(selected).map(job => job.id) : []);
      const retainedIds = new Set(candidate.jobs.map(job => job.id));
      for (const id of failureShown.keys()) if (id.startsWith(CLAUDE_AGENT_PREFIX) && !retainedIds.has(id)) failureShown.delete(id);
      knownJobs.clear();
      for (const entry of [...cache.values(), ...remembered]) if (!entry.removed && (entry.processedStamp !== undefined || hasIndexSummary(entry.job)) &&
        (retainedIds.has(entry.job.id) || !presentMarkers || presentMarkers.has(entry.markerName))) knownJobs.add(entry.job.id);
      for (const entry of remembered) if (retainedIds.has(entry.job.id)) {
        cache.set(entry.job.id, entry);
        evicted.delete(entry.markerName);
        markerNames.add(entry.markerName);
        retryMarker.delete(entry.markerName);
      }
      for (const [id, entry] of cache) if (!retainedIds.has(id)) {
        if (!foreignJobs.has(id) && (!presentMarkers || presentMarkers.has(entry.markerName))) evicted.set(entry.markerName, {
          job: jobSummary(entry.job), processedStamp: entry.processedStamp, lastRead: entry.lastRead,
          marker: entry.marker, firstEnded: entry.firstEnded,
          markerMtime: entry.markerMtime, markerSize: entry.markerSize,
          missingSince: entry.missingSince, removed: entry.removed,
        });
        cache.delete(id);
        markerNames.delete(entry.markerName);
        retryMarker.set(entry.markerName, now + 10000); // Eviction is not a permanent "seen" tombstone.
      }
      if (openForWorker && await read($, closedIn) !== currentSession) {
        await openPane($)
          .catch(error => $.ui.log(`fugato-live: Pane not opened · ${diagnostic(error)}`, { to: 'debug' }));
        paneOpen = await paneShown(); // The line must not flash under a pane that has just opened.
      }
      // An unreadable marker is read again after five seconds; only a warning
      // that outlasts that retry is worth a line.
      const words = paneOpen ? null : liveLine(candidate, now, discoverySince !== undefined && now - discoverySince >= 5000, claude.nativeRows);
      const next = JSON.stringify(words);
      lastLine ??= JSON.stringify(await read($, line));
      if (next !== lastLine) { await update($, line, () => words); lastLine = next; }
      // $.ui.status is a warning notice under the plugin's name on every surface.
      // Where the host has no StatusLine it carries what needs the person, never
      // normal work. The first ticks give the host time to ask for the site.
      const status = quietSites.hasLine || tick <= 3 ? undefined : words?.alerts.map(alert => alert.text).join(' · ') || undefined;
      if (status !== lastStatus) { $.ui.status(status); lastStatus = status; }
    } catch (error) { reportFailure($, error); }
    finally {
      // Also release candidates after a rejected publication. Keep summaries and
      // mtimes so unchanged unselected records need no read or parse next time.
      for (const entry of payloads.keys()) if (cache.get(entry.job.id) !== entry || detailedIds && !detailedIds.has(entry.job.id)) dropPayload(entry);
      observePayloads();
    }
  };
  return async (force = false) => {
    while (inFlight) {
      if (!force) return;
      await inFlight;
    }
    inFlight = run(force);
    try { await inFlight; } finally { inFlight = undefined; }
  };
}
