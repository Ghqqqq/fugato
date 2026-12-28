# Fugato Live

A read-only live pane for this session's Claude agents, Fugato Codex and
Gemini jobs, and roundtable forums. For jobs, it shows status, elapsed time, model/effort,
assignment prompts, messages, commands, file changes, tool calls,
plans and pending questions in Claude Code’s transcript style. Messages use light
inline styling for bold, code, headings, lists and links; fenced code and tables
stay on one row per source line. Select a session row to view its conversation.

## How to read it

The pane looks like the rest of Claude Code: it has no ground or frame of its own,
and its words and marks use only your theme's colours. An older Claude Code draws it
on its own ground.

In a terminal, a pane of at least 36 columns and 28 rows shows an animal for each
worker: a sheep for Codex, an owl for Gemini, a dog for Claude's own agents. It walks
while the worker runs, sits while it waits, and lies when it has ended. A `!` in the
warning colour beside it needs you, a `✗` in the error colour failed or is blocked.
Beside it stand name, time and tokens, below them the task and the model. The page of
a worker begins with the whole animal. Click the animal or its words to select a worker.

An animal steps every 0.7 seconds, only while its worker runs and the terminal window
has the focus, and never if you asked for less motion. The steps do not redraw the
pane. The drawings come from Herdr Link; `hooks/sprites.ts` is a copy that
`node scripts/sync-animals.mjs` writes. They have fixed colours, one set for light
and one for dark themes.

A smaller pane, and every app outside the terminal, has one line for each worker,
with a mark:

```text
Fugato  6 workers

  ● Noether   Icons and accessibility labels   opus       22s · ↓ 24.0k tokens
    ● Check the icon list                      opus        22s · ↓ 2.3k tokens
❯ ● Takamine  Delivery across versions         astra  12m 36s · ↓ 1.2m tokens
  ✗ Boole     failed · Icon list, second look  astra  12m 30s · ↓ 310.0k tokens
```

- A row has the form of Claude Code's own agent list: pointer, mark, name, task,
  then model, time and tokens at the right. A worker without a name goes by its task.
  An agent started by another one stands below it.
- `●` works, `○` waits or is idle, `✓` done, `■` stopped, `✗` failed or blocked,
  `◆` needs an answer from you, `!` outcome unknown, `⚠` stale. What went wrong or
  needs you also says so in words, before the task.
- Colour says one of three things. Your theme's suggestion colour marks what is
  alive, new or can be pressed; warning is for what waits for you; error for what
  failed. A question for Claude waits for Claude and stays quiet.
- The selected row is bold, and takes the suggestion colour while the pane has the
  keyboard.
- In the conversation `●` stands before a message, `❯` before what Claude told the
  worker, `✓` before the report at the end. Tools that worked are quiet and have no
  mark. `●` runs, `✗` failed. From 96 columns the list also shows when each worker ran.
- `↓ tokens` beside a Claude agent is the number that Claude Code's own list shows,
  the size of its context. The footer has what it used, as `tokens in all`.

Each detailed turn with an available assignment shows its prompt (up to 20,000 characters),
collapsed to one content row plus a click-to-expand/collapse toggle when longer.
Resolved `ask_parent` calls show the parent's answer (up to 2,000 characters),
matched only by call ID, never by order. On fresh and resumed threads, the parent
bridge preserves Codex's `_meta.callId` for matching. Answers without a valid
call ID, including older stored answers, are not shown.

Jobs in this Claude session that share a backend and `threadId` appear as one session,
including `fugato task --to`, `--thread` and `--continue` follow-ups. Its row shows the
lifecycle owner's summary, status and elapsed time, plus a turn count when it fits.
Any active turn keeps the session active; an active turn with a pending question
takes priority. Otherwise an unresolved turn takes priority over ended turns.
Refused follow-ups that never started stay in history without replacing the
owner's status, footer or question. Selecting the session shows retained turns
in creation order; follow-ups preserve selection and following. Clear finished
never hides a session with an active or unresolved turn. A new started follow-up
reveals a cleared session's history again. Jobs without a thread ID stay separate
until one is known; saved job selections and scroll positions migrate to their session.

Install from the Fugato marketplace with `/plugin install fugato-live@fugato`, then
use `/fugato-live` to open and focus the pane at any terminal width. New active
Codex and Gemini jobs also request a pane automatically. Claude Code leaves it
undrawn below its automatic-opening width threshold. Once you close it by hand,
new jobs no longer open it in that Claude session. `/fugato-live` opens it again
and lets later Codex and Gemini jobs do so too.

## Claude agents

Claude's subagents and teammates appear in the same list when Claude Code
provides them. They never open the pane on their own. Select one to see its
assignment, messages, commands, tool results and plans. `view agent` in the footer
shows it in Claude Code's own view, where you can write to it. The pane reads only
the selected agent's conversation while the pane is on screen. If Claude Code
can't supply a conversation, the agent still has a row. Older versions without
an agent list continue to show Fugato jobs and forums.

A teammate between turns is idle. An agent waiting on its own background work
stays active. A message that wakes an agent updates its original row.
When Claude Code drops an agent from its list, the pane keeps the last view
in finished history. If the pane missed the outcome, it shows the agent as
stopped. Clear finished
hides ended rows. Starting a new session or using `/clear` leaves them behind.
Fugato Live keeps the view in session memory only. It saves no copy of the
conversation to disk and never sends its contents to logs or notices.

Fugato's own agents appear once, as their Codex or Gemini job. The line under
the prompt skips routine updates for Claude agents and for workers that Claude
Code says already have a row. Workers started through Bash still appear there.
Alerts still show, including a Claude agent's failure while the pane was
watching. An agent already finished when first seen raises no alert.

## The line under the prompt

While the pane is off screen, one dim row under the prompt says who works and for
how long. It is drawn at the terminal's `StatusLine` site, under your own
`statusLine` output, which stays exactly as it is.

```text
● Frege · 4m
● Frege, Curie · 4m
● 5 workers · 1h 5m
● Frege · 4m · 2 queued
○ Tarski asks Claude
● Frege · 4m · Curie failed · /fugato-live
```

- The time is the longest run among the working ones, in whole minutes (`<1m`
  before the first), so a running worker costs one redraw a minute. Up to three
  workers appear by name, longest-running first. A worker without a name shows its task.
- The dot is coloured while someone works and hollow (`○`) while work only waits.
  `queued`, `asks Claude` and `waits for Claude` are dim: none of them needs you.
- Only what needs you has a colour. The error colour marks `blocked` and
  `failed`; the warning colour marks `needs an answer` (a job that ended with
  `needs_input`), `outcome unknown` and `worker list may be incomplete`. A mix of
  blocked and unanswered workers reads `2 workers need you`, which also counts
  sessions beyond the retention limits below. `/fugato-live` then names the way in.
- A failure shows until the pane has been on screen. The pane then lists it for
  two minutes, however old it is. Failures from before a resumed session are not
  news and do not show. The other alerts stay until resolved or cleared.
- `worker list may be incomplete` appears only when a failed read has also failed
  its retry. After three rejected updates in a row the line reads
  `worker status is out of date`.
- A narrow row first drops what waits, then turns names into a count, then drops
  the time. What needs you stays longest.
- No row is drawn while the pane is on screen, when nothing is active and nothing
  needs you, or when your own status line already fills the rows Claude Code
  allows. A pane behind another tab, or waiting for a wider terminal, is not on screen.

The desktop app has no such site. There the same words for normal work join the
dim mode labels at the right of the prompt footer, without a colour. What needs
you appears as a Claude Code notice there, in VS Code, on mobile and in a Claude
Code without the site: a warning under the plugin's name, never used for normal
work. VS Code and mobile show nothing for normal work, because their sites would
add a row above the prompt or replace Claude Code's own hint.

## Roundtable forums

Rooms chaired by the current Claude session appear in the pane's list alongside
jobs. Select a room to see its posts in order: kind, author, mentions, replies,
title, body and refs. Long bodies start collapsed and can be expanded. The
view follows new posts as they arrive. Closing the pane preserves the selected
room and its unread count. Reopening the room marks the displayed posts as viewed.

```text
/fugato-live forum
/fugato-live forum <roomId>
```

The first command opens this session's newest open room, or its newest room if
none are open. During initial discovery it can ask you to retry after the scan.
The second command looks up a specific room immediately. Room metadata can be
up to 4 MiB, and the pane keeps up to 10,000 characters of the goal.
Only rooms this session chairs are visible. The forum view is read-only: it
cannot post, start members or change room state. The chair continues to use
`fugato forum read` and `fugato forum post`; see the
[roundtable guide](../../docs/roundtable.md#the-forum).

## Job activity

The pane pins up to three session rows above the feed: newest active sessions first,
then the selected session (even from older history), then sessions ended within the last
two minutes, ordered by newest end. Done, failed, blocked, needs-input and stopped/cancelled
jobs all use this grace period. Claude agents get an end time only when the pane
observes the change. For a Fugato job with missing or invalid `completedAt`,
the poller caches the time it first observed the job ended. That fallback
time is cached and persisted with session identity so reloads preserve the grace period. Eligibility updates on poll ticks, including when
no jobs are active. At two minutes an unselected ended job moves into history;
selection, its transcript and the retained jobs are unchanged.
Unanswered questions/approvals, unresolved turns and uncleared blocked/needs-input results override this recency order with attention markers while preserving selection; active rows show a pending question (`asks: ...`) in place of the task. The worker's role, effort, provider and folder stand in the header of its conversation.
Terminal-attention protection is bounded by `ATTENTION_SESSION_LIMIT` (40) and
the state budget below. Omitted terminal-attention sessions still count in the line
under the prompt. Clear removes ended attention
and resets that count, without changing job records.
When no workers or rooms are visible (including after clearing finished ones),
the empty pane shows `No workers yet. They enter here when Claude starts one.`
New workers preserve the selected conversation and its scroll position,
highlighting their time in the suggestion colour until selected (unread
rooms highlight their post count the same way); returning to a viewed
conversation restores its saved scroll position.

`+N more` counts omitted sessions. Its first press expands up to ten rows, or with
animals as many as fit into 60% of the pane: active
sessions first, the collapsed rows, then the remaining history newest first. Further
presses page through every retained session, then collapse after the final page. When
all sessions fit, `− Show fewer` collapses immediately. Very short panes put a
`+N more` control in the footer (hotkey `j`) that cycles through all sessions.
At narrow widths, header navigation can also shorten to `j`; Clear finished
shortens to `Clear` or `c`. Clear never displaces the history navigation control.
Selecting history keeps that session in the collapsed header. A free row
separates the list from the feed. Unless a discovery or update warning takes
priority, the worker footer shows the selected session's status (`running`,
`queued`, `idle`, `needs answer`, `done`, `failed`, `blocked`, `stopped`, or `unknown`,
with `· details unavailable` or `· stale` when applicable), tool count, elapsed
time, and known token total. While the pane is open, running jobs update elapsed
time every five seconds, or every second beside an open or paused roundtable. With
only closed roundtables and ended jobs, ages move by the minute.
Queued jobs use the quiet `○` mark. Within a resolved turn,
terminal status or completion time wins over a stale unanswered question. In the pane,
`needs_input` and `blocked` use the warning and error colours respectively, and
the turn header inside the feed shows `Needs attention · <code>` when a first
blocker code is recorded. An unanswered question disappears once
its deadline passes, even if no file changes, matching the companion.
An unresolved turn shows `unknown` in the footer (`outcome unknown` under the
prompt) with `!` attention instead of a finished
failure or stop. It mirrors the companion's unresolved-turn checks for missing
results, transport loss and an interrupt whose turn end is unconfirmed. Such a
turn stays visible until its outcome is resolved; the pane does not resolve it.
When the selected worker's name ends in `-N` and the pane has more than two body
rows (`bodyRows > 2`), a line above the footer explains: `-N: name reused after this session used every name`.
Tool counts prefer the stored `activityTotals.toolUses`; older records fall back
to counting paired retained events.

The plugin scrolls the feed itself. Wheel/arrows move by rows, page keys by the
feed window's height, and Home/End go to its start/end. Wheels over the pinned
header or footer leave the feed alone. Scrolling up stops following; the footer's
`↓ N new` button (hotkey `b` while focused) resumes it. Selecting
a previously viewed session restores its saved scroll position; a new selection
starts following. A plain hotkey button has the engine's `b: ` prefix;
the layout reserves those cells. Narrow footers shorten the left status before
truncating the button label.

Retention keeps 20 sessions, giving watched Claude failures a place first and
filling the remaining places with the newest sessions. It also keeps active,
unresolved or selected sessions outside that group, and the newest 40 uncleared terminal-attention
sessions (`ATTENTION_SESSION_LIMIT`), subject to the state ceiling. A selected
older attention session can remain outside that additional protection cap.
Each session retains up to 20 turns; active and
unresolved turns, the lifecycle owner and the latest turn are always protected,
even when that exceeds the cap. Full activity is limited to 5 turns of the selected
session, reserving a slot for its active owner and filling the rest with the
newest turns. Rows still show the total turn count, and capped transcripts
start with an earlier-turns notice; older retained turns show only their headers.
Evicted markers can be rediscovered. Job records supply only their newest 500
activity events; the pane cannot retrieve events already evicted from that window.
Their cumulative totals survive eviction (legacy records seed totals from their
remaining events). At most 100 hashed pending tool identities are kept for
pairing; an evicted start can make its later completion count as another use.
Each detailed turn keeps up to 200 collapsed events and displays the
last 80 items with only its latest todo plan. Serialized events across all selected
turns share a 450,000-character budget, shortening
oldest message bodies first; the whole state has a 900,000-character ceiling.
Seen/auto-opened IDs, end-time observations and turn counts shrink with retained
jobs and sessions; clear tombstones are capped at 2,000. Poll bookkeeping also
drops entries for markers no longer present, so a failed publication can recover
on the next poll instead of growing an unpublishable lifetime history.
If needed, the pane drops the oldest finished, unselected history turns, then
ordinary finished unselected sessions before uncleared attention sessions, to
fit that ceiling. If attention must also be evicted, the newest is kept and
omissions are counted. Cleared attention has no special protection. Polling hydrates before composing a
single candidate view and reuses it for state publication; a concurrent pane
interaction triggers one extra composition from the latest view state in the same
update, preserving the interaction without delaying new jobs or status updates.
Selected parsed details stay in the private poll cache; when their full projections
exceed its 8 MiB budget, the cache keeps the pane's bounded transcript instead. A rejected
state update shows `Pane update failed · <reason>` in the pinned footer until a
successful write and logs the failure at debug level.

Stopped worker windows use item/character anchors and content snapshots, so retention,
plan replacement and width changes clamp safely. New-row counts use content
identity; elapsed-time text and different wrapping do not add unseen content.
Stopped forum windows keep the post sequence and reading position across new
posts and width changes.
Surface measurements are separate and anchors work across surfaces. Rendering
normalizes immediately without writing state; the next scroll or poll persists
the clamp. Reaching the bottom resumes following. Session identity, selection,
anchors, expansion, seen/auto-opened jobs and fallback end times survive reloads.
Malformed top-level or nested pane caches are reset to an empty view with one
repair diagnostic per invalid-cache episode, then rediscovered from Claude Code
and the companion's files. This can lose pane-only selection, anchors and clear
tombstones. Job and marker files are never repaired or rewritten.
Emoji widths and cuts use whole grapheme clusters (code points as fallback when
`Intl.Segmenter` is unavailable). The drawing reserves
64,000 characters for visible feed text and the rest of the 100,000-character
allowance for pinned rows and controls.

Each render budgets only its current `scroll.bodyRows`, never a previously
cached larger height. Render, scroll and polling share the same row allocation;
scroll uses its event's current height, and polling uses the latest measurement
for that surface. The pane and transcript allow flex shrinking with a zero
minimum height; the pinned rows do not shrink, and overflow in the transcript
is clipped. With smaller render metrics, the feed loses rows before the job list
is reduced. Growing the body restores the feed while preserving its content
anchor or following the bottom.

The requested tree height is `scroll.offset + scroll.bodyRows + 1`. After
`scroll.offset` blank rows, it contains: job header,
feed window, optional name-reuse hint, footer, then a blank sentinel. The footer is at the last visible
body row; the sentinel is just beyond it. The 2.1.302 API says an exactly
fitting tree has no scroll range and arrows dispatch only while rows can scroll.
The sentinel supplies that range; the `ui.scroll` hook consumes every move
without `next`. Leading padding compensates for any retained engine offset,
keeping pinned rows aligned. Tests redraw the same mount at 20, 14, then 20 rows
on all four surfaces, docked and inline, with offsets 0, 1 and 5. They check the
footer's position, unchanged job rows, following and stopped feeds, page and
wheel scrolling, the footer's jump control and polling at the smaller height.
Very short panes reduce the job list; a one-row body shows only the footer,
a two-row body shows one transcript row above the footer, and bodies with more
than two rows add a free row above the footer and the name-reuse hint when applicable.

Known limitation: while Claude Code's slash-command suggestions are open, they cover
the lower rows of a docked pane, including its footer, until the menu closes. The
engine does not redraw a pane for a height-only change and exposes no count of the
rows actually showing (`reference.md` 140–142; `RenderPropsOf.Pane.scroll` in
`types/claude-code.d.ts` 10759–10767 describes the room, not the visible rows), so
the pane cannot move its footer out of the way.

The test kit's `MountedMembers`
(16300–16304; `redraw` at 16430–16442) checks descriptions and hooks, not terminal
paint, so the tests cannot establish the engine's physical overlay behavior.

The plugin reads session markers, job JSON and roundtable forums written by the
Fugato companion in `CODEX_COMPANION_HOME` (default `~/.claude/codex-isolated`).
It never writes job or room files, calls the companion, answers questions,
starts/cancels jobs, invokes a model or appends session messages. Polling and
rendering cost no model tokens.
The slash command reports `Fugato pane opened.` on success. A named open
reports when it cannot select the requested activity. The pane uses only Box,
Text and Button on terminal, desktop, VS Code and mobile.

Polling runs every second, or every five seconds with no active jobs and no open
pane. Immutable markers are read once while present. Job JSON is read when its
size, modification time or available file identity changes, or when selection
needs details discarded from the private cache. Active and unresolved jobs
are rechecked after a minute even with identical file stamps. Finished records
become eligible for a recheck after five minutes, one per poll.
Unchanged selected details are reused. Finished jobs are stat-checked every ten seconds for recovery rewrites.
Failed marker/job reads retry after five seconds, without consuming the marker
or file stamp. A failed read keeps the last good view and a pinned
`⚠ stale · last update <age> ago` warning. Reload-time marker failures also keep
the valid persisted view. Directory listing and new-marker failures have a
separate discovery warning, even with no selected job or with healthy cached
jobs. The warning replaces empty-inventory copy and takes footer priority;
diagnostics are emitted on changes/recovery rather than repeated for each retry.
A fresh absent directory is quiet, but disappearance after known Fugato jobs warns.
Recovery clears the discovery warning. Fugato commands and tool calls pair overlapping starts/completions
FIFO at the completion’s sequence position. Cancelled/declined calls say
`Cancelled`; unmatched starts in ended jobs say `Interrupted` without an age,
and individual tool starts in unresolved turns still say `Unresolved` (the
worker status says `Outcome unknown`). The pane reads no worker logs or diffs.
Claude tool output is limited to a short excerpt. Requires Claude Code's
2.1.302 function-hooks pane API.
