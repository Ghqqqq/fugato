# Job state, migration and retention

Back to the [README](../README.md).

## Job state and migration

Job records, logs and result artifacts live in the isolated home, next to the
plugin's settings file:

```text
~/.claude/codex-isolated/duet/config.toml                  # default sandbox, browser and Computer Use approval
~/.claude/codex-isolated/computer-use/config.toml           # isolated Computer Use app approvals (mirrored + explicit)
~/.claude/codex-isolated/duet/state/<workspace>/state.json # per-workspace job index
~/.claude/codex-isolated/duet/state/<workspace>/jobs/      # <id>.json, .log, .output.txt, .result.json
~/.claude/codex-isolated/duet/state/<workspace>/broker.json
~/.claude/codex-isolated/duet/ultra-codex/<session-id>.json # single active ultra/pair/duel/roundtable record, shared across workspaces
```

`<workspace>` is a trimmed ASCII basename slug plus the first 16 lowercase
SHA-256 hex digits of the canonical workspace root. The inert-workspace
exemption below also requires a recognized artifact layout; placement beneath
`duet/state` alone does not prove ownership. Directories are created `0700` and
job/result JSON files `0600`; log files and `broker.json` follow the process
umask. The location depends only on the isolated home
(`CODEX_COMPANION_HOME` or `~/.claude/codex-isolated`), so a terminal, a Claude
session and the SessionEnd hook read and write the same records;
`CLAUDE_PLUGIN_DATA` is no longer involved.

Outside readers can list a Claude session's workers in the
[read-only crew index](crew-index.md) under `duet/crew/<sessionId>/`. Check
`session.json` for coverage and each job's lease and PID for liveness. Fugato
removes entries when it prunes jobs and moves them when ownership changes.
Retention also sweeps orphaned entries and old empty session directories.

An older Fugato can keep writing jobs after a plugin upgrade. Before narrowing
an ending-notice or SessionEnd scan, Fugato checks the session markers against
the crew entries and compares each entry's file timestamp with its private job
file. A missing or mismatched entry or a newer job file triggers a full scan.
Resume and compact repeat the inventory in the background. Coverage can return
to `complete: false` while the inventory runs or if it finds active jobs.
SessionEnd also refreshes across all workspaces because older foreground
reviews can start without a task marker.

Earlier releases stored state under `CLAUDE_PLUGIN_DATA/state`, which Claude Code
derives from the plugin ID (`~/.claude/plugins/data/codex-codex-isolated-local`,
then `~/.claude/plugins/data/codex-duet`), and under
`$TMPDIR/codex-companion-isolated` when the companion ran outside Claude. The
first command that touches a workspace merges those directories into the new one,
once, under the new directory's state lock. When there is no workspace state
or matching trusted legacy directory, status, lookups, Stop and SessionEnd
leave the workspace directory absent. Later reads still check for legacy data.

- Migration keeps the newer `updatedAt` record per job ID and applies the normal
  history cap; legacy directories stay in place. Pruning can delete records and
  artifacts within the job's own directory; age cleanup retains legacy-path
  artifacts for manual review.
- Retained records keep absolute artifact paths (`logFile`, `rawOutputFile`,
  `resultFile`) unchanged; those artifacts remain readable in place.
- A legacy job whose worker is still running is served in place until that
  worker ends, then is merged. This migration fallback does not make mixed-version
  writes safe: **upgrade or downgrade with no Fugato jobs running**.
- A busy legacy lock is retried later rather than waited on. Concurrent first
  commands migrate once; the marker is `<workspace>/.legacy-migration.json`.
- `status`/`result`/`wait`/`adopt`/`cancel`/`task --continue` with a job or thread
  ID that is unknown to the new directory look in the legacy directories and
  import the match, so a job an older session writes after the merge is found.
  A late import reconciles additions to the same source before refreshing its
  fingerprint. Pending workers and unverified changes still block cleanup.

Migration preserves existing record fields and owner/lease semantics.
Once no older release runs anymore, remove a legacy directory by hand only when
the artifacts its migrated records reference are no longer needed.

Routine lease, cursor and progress updates avoid rereading retained private
output when the index proves pruning cannot change membership. When private
records are needed for pruning, a bounded in-process cache reuses unchanged
records after checking file identity, timestamps and size. The newest-started
thread anchors and unresolved-turn protections below still apply. Mapping an
already recorded non-Git workspace root to its state directory needs no Git
process, including when the root is a symlink with no Git boundary at its real path.

Each job keeps its newest 500 activity events, independently of job-record age
retention. `activityTotals.events` and `activityTotals.toolUses` count all appended
activity; legacy jobs seed them once from retained events. Up to 100 hashed
pending tool identities support start/completion pairing; eviction can overcount
a later matching completion. The pane and `/fugato:status` show retained events
only. See [activity limits](worker-lifecycle.md#fallback-and-compatibility-feed-mode).

If a writer cannot read or parse a workspace's `state.json` after brief retries,
it keeps the file as `state.json.unreadable-<time>`, rebuilds the index from the
job records in `jobs/`, publishes it before its own change, warns on stderr and
continues. A job record that stays unreadable after retries is left out until its
next update. Index-only settings return
to defaults and jobs without a job record leave the listing; both remain in the
kept file. Read-only commands never rebuild; they show an empty listing meanwhile.

## Orchestration mode state

[Ultra](ultra.md), [pair](pair.md), [duel](duel.md) and [roundtable](roundtable.md) share the existing
`duet/ultra-codex/<session-id>.json` path, keyed only by the Claude session ID.
The directory name is retained for compatibility. There is one active record,
with no saved bank of inactive modes. Schema 2 stores `schemaVersion: 2`,
`sessionId`, `name`, mode-specific `options` and the ISO `since` timestamp:

| `name` | `options` |
| --- | --- |
| `ultra` | `scale` (`auto`, `quick`, `thorough`), `maxWorkers` (`auto`, a positive integer, `unlimited`) |
| `pair` | `{}` |
| `duel` | `rounds` (integer 1–3, default 3) |
| `roundtable` | `intensity` (`light`, `standard`, `deep`, `full`; default `standard`), `roles` (`null` or nonempty array of unique persona IDs) |

No protocol hash, participant handles or round counters are persisted here.
Directories/files use `0700`/`0600`; writes use a temporary file and atomic
rename. The last successful control write wins. `on` replaces another mode;
named `off` removes only the matching mode. One-shot tasks never change the
record. Replacing or disabling a mode discards its options and leaves jobs
unchanged. See [command controls](commands.md#orchestration-controls).

An unversioned **session-global** record with a valid `scale` is read as ultra
and normalized to schema 2 in memory. Status and reminders do not rewrite it;
the next successful `on` writes the canonical shape. A missing legacy timestamp
reads as `since: null`; the next `on` supplies it. Positive saved caps are
retained exactly, including older caps of 6 and grandfathered values above 64.
Missing, noninteger or nonpositive legacy caps use `auto`. Unknown schemas,
names, malformed records and invalid mode options are treated as inactive.
This differs from **workspace-keyed** legacy mode files: those are discarded,
never adopted, so enable the desired mode again after that layout's upgrade.
There is no reverse schema migration for downgrades.

Fresh ultra activation defaults to `auto`, following native Ultracode:
min(16, CPU count − 2) workers in flight, with a minimum of one (16 on an
18-core Mac). `--max-workers <n|auto|unlimited>` raises or lowers the cap;
explicit integers must be 1–64 and `unlimited` removes it. It limits concurrency,
never coverage. Repeated ultra `on` resets scale to `auto` unless supplied and
retains the saved cap unless explicitly overridden. Repeated duel `on` retains
saved rounds, and repeated roundtable `on` retains saved intensity and roles
unless overridden. Same-mode `on` retains a known `since`; activation after off or
replacement uses fresh defaults and a new timestamp. Resume and compaction
preserve the active record and options.

SessionEnd keeps the record for resume or compaction of the same session.
Fresh SessionStart and `/clear` reset it and apply the saved default mode;
SessionStart for `resume`/`compact` preserves it. Stale mode records older than
30 days are pruned at SessionStart in both global and legacy locations. Startup
skips busy mode locks and retries stale cleanup on a later start. This fixed lifecycle is
separate from configurable job retention. Mode changes do not cancel workers;
conflicting writes must settle before new work. The cap and round limits are
advisory protocol rules, not runtime scheduling or counters. Sixteen native
read-only workers were measured in flight together; larger or heavy mutating
fan-out is not a measured guarantee. Shared reminders and
their current hash are described in [the ultra guide](ultra.md#protocol-content-version).

## Retention

At session start, Fugato's detached prewarm child cleans ended job records, session
markers and old Codex threads that no retained job uses, at most once every 12
hours. It reads `cleanupPeriodDays` from the absolute Claude profile's `settings.json`
(default 30 days). A missing, empty or relative `CLAUDE_CONFIG_DIR` selects
`~/.claude/settings.json`. `CODEX_COMPANION_RETENTION_DAYS` overrides it. Values below one
are clamped to one day and reported. Age cleanup protects running/queued jobs,
attached owners, live worker or launcher PIDs (on either the index entry or the job record) and unresolved turns (a lost or unconfirmed
turn that may still run on the server). Dead orphan records whose outcome is
still unresolved remain protected until reconciliation proves the turn ended.
Expired dead orphan files that are not unresolved can be cleaned even if their
saved status is stale. An index entry whose private record is missing is removed
only when it shows a terminal status, has no protection (including a live
launcher PID) and every recorded timestamp is past the cutoff; a stale `running`
entry without its record stays until recovery or manual cleanup.

A finished job releases a dead wait's attachment when its owner, token and PID
still match under the job lock. Cleanup keeps live readers and older attachments
whose identity cannot be checked.

With `--max-concurrent`, recovery releases the dead worker's slot as soon as it
confirms the turn ended. Count and age cleanup repeat that check before deleting
the job. If a submitted turn's private record is missing or unreadable, the
counter reserves the slot for 24 hours from the first check that also finds the
worker dead. This allows a full maximum lease for the record to reappear. A
live worker or a readable record resets that clock. Expiry frees capacity only.
It leaves the turn outcome unknown and never authorizes a replay.

Worker-name reservations are kept per session while any retained job can still
be addressed. Age cleanup retires a session's reservations once no surviving job
belongs to that session, no live writer holds a claim and the folder is past the
cutoff. Stale claim temporaries from dead processes are also removed. Partial,
locked or unreadable job inventories retain every reservation.

Closed roundtable rooms under `duet/roundtables/<roomId>/` are eligible only
when the forum reader validates `room.json` and `events.jsonl` and finds a
closed room with `closedAt` older than the retention cutoff. Unexpected entries
keep the room and are reported. Cleanup unlinks only those two files and removes
empty directories non-recursively. Open or paused rooms, newer closed rooms,
unparsable/invalid room records and symlinked room directories are never
removed; unsafe rooms are reported in `roomsRetained` and `errors`. Before
removing a room, retention checks every member worktree with
`memberWorkspaceStatus`. Any non-shared member worktree with commits beyond its
base, dirty/untracked/ignored files or an unknown status retains the entire
room with a reason naming the member and worktree path; shared workspaces are
never touched. Clean leftover worktrees are removed with `git worktree remove`
(without `--force`) from `room.workspaceRoot` before deleting the room
directory, rechecking under the room lock during apply so rooms reopened or
modified after planning are kept.

Stale Antigravity session admission locks under
`duet/antigravity-session-admission/` (`*.lock` directories whose every owner
marker names a dead PID (`ESRCH`) and is older than the 60-second grace, plus
dead-PID `*.lock.owner-<pid>-<uuid>` candidate directories past the grace) are
removed non-recursively after revalidation. Locks with a live owner,
unrecognized entry or symlink are kept.

Staged approval artifacts under `<stateDir>/approvals/<jobId>/` are removed
when `<jobId>` is deleted in the same retention pass, or when no job record for
`<jobId>` exists in that state directory and the directory's newest file mtime
is older than the cutoff. Directories for existing (active or retained) jobs
are kept. Only regular `<64 hex>.txt` files and empty directories are removed;
symlinks or unexpected entries retain the directory and report an error.
Preview (`fugato cleanup --dry-run` / `--dry-run --json`) lists planned rooms,
admission locks and approval directories with byte counts plus retained rooms
and deletes nothing; apply reports `roomsDeleted`, `admissionLocksDeleted` and
`approvalDirsDeleted` and adds their bytes to `bytesFreed`. Automatic retention
applies the same plan with no extra throttle.

Every detached session-start prewarm also runs stale-job maintenance, independently
of the 12-hour age-cleanup interval, under the same retention lock. A pass has a
five-second budget and at most five exact-turn recovery attempts. It reserves
two seconds for recovery and saves its position across workspaces and jobs so a
slow scan can continue on the next start. It also removes
a saved broker and its private temporary files when the recorded process has
exited or its PID has been reused, the endpoint is absent or refuses connections
and the same generation is still recorded under the broker startup lock.
When removing a verified broker pointer leaves its workspace empty, Fugato
removes that directory non-recursively under the same lock. Unrelated bare
directories stay in place. If publishing a ready broker fails, its creator
stops the process it started.
For older records, a process that started after publication proves PID reuse.
If the process identity is unavailable, maintenance preserves the record.
Startup can replace the pointer once a new broker is ready, leaving the old
files untouched. Candidates for turn recovery must
be nonactive unresolved tasks with recorded thread and turn IDs, no live attached owner
or live worker/launcher PID, and all recorded activity older than 30 minutes or
the lease plus one minute, whichever is longer. A recorded lease must also have
expired at least a minute earlier. Only terminal server evidence is reconciled;
unavailable or still-running turns remain unchanged. Missing handles, locked or
incomplete state and pending migrations are skipped. Recovery never starts a turn.

The pass scans at most 100 session marker files, using a persisted cursor across
all session folders. Empty folders also advance the cursor. It removes
an orphan only when the marker points to its expected owned job path, the state
and jobs directories are readable, the job file is absent and no state lock is
present. Ordinary retention also removes markers for jobs it deletes, even when
those markers are newer than the age cutoff.

Maintenance also checks up to 256 workspace folders per pass, continuing from
a saved cursor. It waits for full sweeps of both session markers and crew
entries that began after the workspace became empty. This preserves the job
directories and state index until orphan checks can finish.
Only folders older than a day with a valid blank migration
marker, no sources or pending jobs, and at most an empty `jobs/` and a default
empty `state.json` qualify. A broker pointer, runs, approvals, symlinks, custom
settings or unknown files keep the folder. Maintenance takes the broker startup
lock and the workspace lock without waiting, rechecks the contents and unlinks
the known files. It holds the startup lock until the empty directory is removed.
This sweep runs separately from manual cleanup and dry runs.

Both age and count pruning require a recognized terminal status in the index
and in any private record. A running or queued private record protects its job
even when the index says it ended. The dead orphan exception above applies
only to age cleanup. Count pruning keeps active/unresolved jobs, the 50 newest ended jobs
and, for settings inheritance, the newest ended job that started a turn on each
of the 200 most recent threads (a newer refused or never-started attempt does not
replace it). Those 200 thread anchors are protected from count pruning only:
otherwise eligible ended anchors still expire with the age window. Status
listings apply the 50-ended-job cap after session filtering, then the smaller
default display limit; `--all` removes that smaller limit. `historyOmitted` counts
retained jobs hidden in the selected scope, not deleted records. Threads
use rollout last-activity time and are deleted through Codex's `thread/delete`
API, keeping its indexes consistent; unavailable deletion is reported and skipped.
Jobs with legacy artifact paths are kept and listed under `retained`, separately
from errors. Their threads stay protected while unrelated old threads can expire.

Preview with `fugato cleanup --dry-run --json`; apply with
`fugato cleanup --json`. Both ignore the 12-hour limit; `--days N`
overrides the period for that command. Nothing is removed immediately on job
completion, so results, continuations and pane history remain available during
the retention period (subject to the count cap). The orphan-marker maintenance
above is separate from this age-based preview/apply cycle.

Retention and thread recovery share a read-only classifier for workspaces
without `state.json`. Readable index-less directories with no private job files
are exempt from blocking either inventory and are not listed as inert, even
if they contain other files. Private job filenames are `jobs/<id>.json`, where
`<id>` contains only letters, digits, `_` or `-`; `.result.json` files do not
count. Unreadable or unsafe directories still prevent a complete inventory.

For an index-less directory with private job files, the name must match Fugato's
workspace-key form and every entry must fit its artifact layout. Recognized
entries include job `.json`, `.log`, `.output.txt` and `.result.json` files,
migration metadata, journal streams/briefs/reports and lock owner markers.
Identified jobs must be settled with status `completed`, `failed`, `cancelled`
or `interrupted`; unparsable artifacts and parsed files without a job ID
(including `{}`) are inert only within that proven layout. Live PIDs, a broker
pointer, attached owners, unresolved or nonterminal/unknown jobs, pending
migrations, open/unreadable journals and recent activity prevent the exemption.
Unknown names/content, wrong entry types or symlinks yield `unknown-content`;
recognized temporary writes or outstanding lock candidates yield `pending-write`,
even when old. These job-bearing directories remain in place with a reason and
continue blocking inventory completeness.

All file/directory mtimes must be older than the relevant minimum age: retention
uses its configured cutoff (including `--days`), while recovery inventory uses
24 hours (`INERT_INDEXLESS_MIN_AGE_MS`). A two-day-old workspace can therefore
stop blocking recovery while still blocking cleanup under a 30-day policy.
The classifier rechecks observed file/directory identities and timestamps;
changes during inspection prevent the exemption. Apply rechecks inert candidates,
and thread deletion rechecks the reference inventory. Valid terminal records
remain readable for turn attribution. Proven-inert leftovers no longer keep
the inventory incomplete, so unrelated thread cleanup can proceed in the same
plan when no other directory or error blocks it.

Classification acquires no state lock and moves or deletes nothing. Both
dry-run and apply JSON return `inertWorkspaces: [{ workspace, bytes }]` and
`workspacesRetained` with reasons for non-inert job-bearing trees. Text output
lists inert workspaces with a shell-quoted manual `rm -r` hint, valid only while
the workspace remains inactive. Classification adds nothing to `jobsDeleted`
or `bytesFreed`; the listed bytes do not contribute to deletion totals through
this classification. Automatic cleanup uses the same classification.
Independent [per-run retention](run-journal.md#recovery-retention-and-limits)
is unchanged and can still prune an eligible run in an index-less workspace.

Retention reuses parsed private records for one plan/apply cycle, including
locked revalidation and thread-reference checks. Each reuse checks file identity,
timestamps and size; changed records are reread, and the cache is released after
apply. Deleting jobs from indexed workspaces still rechecks eligibility under
the state lock.

## Native adapter store

Native agent bindings use the hook store separately from companion job history.
Admission fits within 128 binding records and a conservative 2 MiB serialized-size
budget. Finished history occupies spare slots and is evicted oldest-first when
space is needed; it no longer blocks admission merely by reaching 128 records.
Active turns and pending questions remain protected. Unconfirmed cancellations
are protected from pressure eviction until the turn is proven ended (a closed
turn or confirmed cancellation), or the existing seven-day age expiry is reached.
A stopped agent whose recovery is unresolved (an inferred completion with an
unconfirmed turn, or an `unknown`/`unreachable` report) gets no finish time, so
neither pressure eviction nor age expiry removes it until an ending is confirmed.

Timestamped spawn guards protect bindings awaiting their start for ten minutes;
a guard whose start never produced a binding is reclaimed after 24 hours.
Legacy never-started bindings get ten minutes from first observation, then yield
under pressure after finished history. A brief over 65,536 characters is rejected
as `native_message_too_large` before eviction. Every admission refusal clears its
spawn guard. If protected records or the byte budget still prevent admission,
`native_capacity` launches nothing; wait for active workers, stop them if intended,
or use background `fugato task`. A follow-up whose binding was evicted returns
`native_binding_gone`; start a new native agent. These limits do not delete the
companion's job results, which follow the retention rules above.
