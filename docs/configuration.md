# Configuration

Back to the [README](../README.md).

Setup changes to TOML configuration files (`duet/config.toml`, `config.toml`,
`browser/`, and `computer-use/`) are idempotent, preserve unrelated
configuration byte-for-byte, and write timestamped backups of existing
destination files. Workspace review-gate flags (`--enable-review-gate` /
`--disable-review-gate`) update workspace `state.json` atomically without a
timestamped backup. Task startup may apply defaults automatically; new files and
temporary per-task app grants also have no backup.

Setup and tool sync share one PID-aware `.duet-lock` per destination file,
with a bounded wait and a content recheck before replacement. Comments,
including commented-out assignments, are preserved. New keys extend existing
dotted paths in their current section instead of adding conflicting tables.

## Match your Codex App

Workers already default to full access and an unrestricted browser, like the
Codex app's own full-access mode. What remains to opt into is the Codex App's
installed browser/desktop tools; preview the change first from the repository
root:

```bash
plugins/codex/bin/fugato setup --sync-tools --profile codex-app --replace-cua --dry-run --json
```

After reviewing the preview, rerun without `--dry-run` to apply. The defaults
can be lowered independently: `setup --default-sandbox read-only|workspace-write`
and `setup --browser-approval ask` (undo with `--default-sandbox
danger-full-access` and `--browser-approval never-ask`).
**Security:** together these grant full disk write access, desktop control, and
access to any website with the user's logged-in browser. An isolated Codex home
keeps runtime data separate; it does not confine these capabilities. Workers
still follow the assignment's scope and never elevate after a denial.

The `codex-app` profile selects the newest cached unified-computer-use `.mcp.json`
under the normal Codex home, or an explicit `--cua-template /absolute/.mcp.json`.
It mirrors the resolved `cua_repl` server, rewriting only `CODEX_HOME` and the home
entry in `NODE_REPL_TRUSTED_CODE_PATHS`. It retains Sky, instruction strings,
tool visibility/output limits and the template's timeout settings; it does not
add `tool_timeout_sec`. It reports the resulting surfaces and backends (normally
`browser,computer` and `chrome,iab,mcpapps`). Unknown/credential-bearing template
fields are rejected, and credentials are never copied. A different existing CUA
block requires `--replace-cua`; a dry-run without that flag shows the proposed
diff with old values redacted. The default `chrome` profile stays Chrome-only.
To restore that tool profile, preview and apply
`setup --sync-tools --profile chrome --replace-cua`; sandbox and browser approval
remain separate settings.

Before any write, including a dry-run or an otherwise identical definition,
`codex-app` validates a regular executable node file and a regular readable CUA
launcher. Missing or stale asset paths fail without a config write or backup;
repair the installation or select a current template before retrying.

Desktop Accessibility and Screen Recording permissions must already be granted
to **Codex Computer Use.app**. Setup does not grant OS permissions or run live tools.
`setup --json` checks the configured enabled CUA executable locally and reports
`tools.cuaReplReason` when it cannot launch. Other assets and extension connections
remain unprobed. Missing optional CUA tools do not by themselves make core
runtime/invocation/authentication readiness (`ready`) false.
After tool/browser configuration changes, run `fugato runtime restart` when
other workers have finished to reload configuration on the next task. Restart
Claude when switching to a different isolated home. A changed Codex binary is
handled automatically; see [runtime selection](#runtime-selection).

The sandbox default is stored in `<isolated-home>/duet/config.toml` and is
`danger-full-access` until you lower it. An explicit `task --sandbox <mode>` wins
for that call in either direction and needs no other flag; `--write` alone
guarantees at least workspace-write and `--write=false` requests read-only.
Lower the default with `setup --default-sandbox read-only` or `workspace-write`;
use `task --sandbox read-only` for one call. Review commands and the optional
stop review gate always run read-only, including in plan mode; the configured
default does not apply to the gate.

An absent preference keeps its default. A malformed or conflicting safety
setting in `<isolated-home>/duet/config.toml` stops task dispatch. This includes
the sandbox, permission mapping, browser and Computer Use approval preferences,
mirrored and revoked app lists, project instructions, memory and worker limits.
Codex tasks also check the isolated browser and Computer Use approval files
before updating either one. A failed switch to browser ask mode stops the start.
Run `fugato doctor --offline` to identify the file and key. Repair the setting
and start again. Fugato leaves the damaged preference file unchanged.

The browser is unrestricted by default. Before every task the plugin mirrors
top-level `approval_mode = "never_ask"` into the isolated `browser/config.toml`
when the key is absent, so any website opens without a per-origin prompt, and
with permission mapping off, every sandbox mode (even `--sandbox read-only`)
keeps network access on.
`setup --browser-approval ask` removes that key and records the choice in
`duet/config.toml` so later tasks leave it absent; existing per-origin grants
and download/upload/history settings remain unchanged, and a hand-edited custom
value is never overwritten. `setup --json` reports `defaultSandbox`,
`browserOrigins.approval` (the file) and `browserOrigins.preference` (the saved
choice); `setup --list-browser-origins --json` includes the same. See
[worker operations](worker-operations.md#codex-app-profile) and
[browser approvals](browser-approvals.md#all-sites-browser-approval-the-default).

## Claude permission mapping (opt-in)

`fugato setup --permission-mapping claude|off` controls native agents' mapping
from Claude permission modes to Codex sandbox and approval policy. The default
is `off`: the configured Codex sandbox and existing approval behavior apply.
The setting is saved as `permission_mapping` in `<isolated-home>/duet/config.toml`.
Run this change separately from other setup changes; `--dry-run` previews it.

```bash
fugato setup --permission-mapping claude --dry-run
fugato setup --permission-mapping claude
fugato setup --permission-mapping off
```

With mapping enabled, the native adapter supplies the current Claude mode:

| Claude mode | Codex sandbox | Codex approval policy |
| --- | --- | --- |
| `default` | workspace-write | `untrusted` |
| `acceptEdits` | workspace-write | `on-request` |
| `dontAsk`, `auto` | workspace-write | `never` (no action approvals) |
| `plan`, absent or unknown | read-only | `never` |
| `bypassPermissions` | explicit sandbox, else saved sandbox, else workspace-write | `on-request`, or `never` if read-only |

An explicit sandbox can narrow the mapped ceiling; it cannot widen it except
as selected in bypass mode. Role presets still enforce their own sandbox and
plan mode remains read-only. Mapped read-only/workspace-write turns disable
sandbox network access; workspace-write excludes the default `/tmp` and
`TMPDIR` write grants. Browser-origin settings remain separate.

Writable roots are the resolved cwd, or the isolation worktree plus its validated
private Git index/state directory. With `isolation: "worktree"` (also detected
under `.claude/worktrees`), `DUET: --cwd` cannot escape that worktree, and full
access is clamped to workspace-write. Shared Git refs/objects are not added to
writable roots; access requiring approval must be approved per action. A changed
Claude mode cannot be applied to a live turn: it is stopped before continuing.

Supported Codex command/file approval requests become parent questions with
`question.kind: "action-approval"` and choices `Allow once` / `Deny`. Only the
exact answer `Allow once` approves that action; numbers, prose, or timeout on
the pending question deny it. A stale question pin is rejected ("Question is no
longer pending; no answer was sent.") without denying a newer open question;
inspect the current question before answering. Operations up to 16 KiB raw UTF-8 bytes are shown inline
(exempt from the 2000-byte report envelope); file-change items are retained up
to 1 MiB. Larger operations are staged verbatim as `0600` files under
`<stateDir>/approvals/<jobId>/<sha256>.txt` and presented as a compact card
under 2 KiB with their `SHA-256` digest and `Exact operation` path to read in
full before answering. Pending file-change approvals still cancel if the patch
changes, and staged approvals verify the artifact hash before accepting.
Requests that cannot be staged or displayed safely, malformed requests and
persistent root grants are refused.

This maps sandbox and approval requests only. Claude allow/deny rules, the
auto-mode classifier and PreToolUse do not apply to Codex actions. With mapping
off, worktree placement alone does not confine a full-access Codex worker.

## Task budgets (opt-in)

Both defaults are `off`. Save limits for new task turns with
`fugato setup --default-max-minutes <n|off>` and
`fugato setup --default-max-tokens <n|off>` (`default_max_minutes` and
`default_max_tokens` in the shared Fugato config). Minutes accept a positive
number, including fractions; tokens require a positive integer. The two flags
can combine with each other, `--dry-run` and `--json`, but run separately from
other setup changes.

```bash
fugato setup --default-max-minutes 10 --default-max-tokens 100000 --dry-run
fugato setup --default-max-minutes 10 --default-max-tokens 100000
fugato setup --default-max-minutes off --default-max-tokens off
```

Override either default for one task with `--max-minutes <n>` (Codex and
Gemini) or `--max-tokens <n>` (Codex only); native Codex agents accept both in
the `DUET:` header, while Gemini (`fugato:gemini-native` / `--backend antigravity`)
accepts only `--max-minutes` (refusing explicit `--max-tokens` and ignoring a
saved default token limit). Per-task flags require positive values, not `off`.
Each new task turn gets a fresh budget; follow-ups use the current defaults
unless given explicit limits. Reaching a limit while a turn is running
interrupts the turn and adds a `budget_exceeded` blocker; if a crossing is first
observed during final accounting after the turn already finished, `completed`
status is preserved with a `budgetNote` (prepended to `summary` in compact
reports) and no `budget_exceeded` blocker. Wall time excludes queueing and
parked parent questions; tokens are this turn's total, excluding earlier turns.
Token consumption can overshoot by one usage update. See
[operating examples](worker-operations.md#task-budgets).

## Worker context and concurrency

These settings are shared by workspaces using the same isolated home and are
off by default. The two setup flags can combine with each other, `--dry-run`
and `--json`, but run separately from other setup changes.

| Flag | Default | Effect and example |
| --- | --- | --- |
| `--agent-memory on\|off` | `off` | Load Fugato-owned memory keyed by canonical workspace and agent role (the preset type for native agents). Enable with `fugato setup --agent-memory on`; disable with `fugato setup --agent-memory off`. |
| `--max-concurrent <n\|off>` | `off` | Queue new Codex turns at a Fugato-wide cap across workspaces/processes sharing this home. Set a positive integer with `fugato setup --max-concurrent 4`; clear with `fugato setup --max-concurrent off`. |

Memory is stored under `<isolated-home>/duet/agent-memory/<workspace-hash>/<role-hash>/MEMORY.md`
and loaded up to 200 lines / 25 KiB. Workers may update it only when their
existing sandbox permits that path; enabling memory grants no extra write
access. Native dispatch passes each agent's declared type (`fugato:codex-native`,
`fugato:gemini-native`, `fugato:codex-reviewer`, `fugato:codex-investigator`, or
`fugato:codex-implementer`), so each native type uses its own memory key and
declared-skill lookup rather than sharing `fugato:codex-native`. Ordinary
companion workers without `--agent-type` use the `worker` scope. Continuations
retain the thread's original role context.

At task dispatch, a best-effort Git preamble includes branch/upstream and at
most 40 changed paths (a 1.5 s status-read deadline). It is on by default; opt
out with `CODEX_COMPANION_GIT_CONTEXT=0`. Skills declared by the plugin's public
agent definition can be preloaded as bounded text; skills merely invoked in
the parent are not forwarded. The shipped native/preset definitions currently
declare no skills. Fork import omissions are visible as `forkSlice` in
`fugato result <worker> --details`; see [worker context](worker-operations.md#worker-context).

## Default worker models

Use the [worker role table](ultra.md#worker-roles) to choose
`--role <id>` for a fresh native DUET header or `fugato task`.
`fugato models`, `fugato status` and setup output show the effective
role table. The model-invocable `fugato:models` skill covers selection and
setup. Each row supplies its model, effort and backend. Saved role fields take
precedence over inherited model settings and built-ins. An explicit user choice
of `--model` or `--effort` overrides the corresponding role field on that
dispatch. The Agent tool's effort is omitted when the DUET header contains
`--role` or `--high-stakes`.

`--high-stakes` selects the fixed Codex tuple `gpt-6.2-astra` / `xhigh`.
The flag conflicts with explicit model or effort flags. Follow-ups, `--to`,
`--thread`, `--resume`, `--resume-last`, `--continue`, `--fork` and
roundtable seats refuse both role flags. Follow-ups inherit recorded settings.
To change the model or effort on the same thread, use a SendMessage DUET
header, `--to` or `--thread`. The `--continue` form always inherits both
settings and refuses their override flags.

### Save role settings

Preview with `--dry-run` before applying:

```bash
fugato setup --role-model implement=gpt-6.2-sol:high --role-model review=gpt-6.2-astra:medium --dry-run
fugato setup --role-model implement=gpt-6.2-sol:high --role-model review=gpt-6.2-astra:medium
fugato setup --role-model review=default
```

Repeat `--role-model id=model[:effort]` for different roles, specifying each
role only once per command. Use `id=default` to clear both saved fields.
Omitting the effort clears its saved value. Role overrides live under
`[roles.<id>]` in `<isolated-home>/duet/config.toml`. Setup refuses to set
or reset `high-stakes` and reports
`the high-stakes tuple is fixed at gpt-6.2-astra/xhigh`.
Use `/fugato:setup` for the same flags in Claude Code.

Setup's `--role-model` and `--persona-model` and the per-room
`roundtable start --persona-model` first look for the full model name in
the isolated cache or a fresh saved snapshot. If there is no exact match,
the last colon separates the effort. To make the choice explicit even
offline, use `id=model@` or `id=model@effort`. For example,
`implement=vendor:high@` selects the model `vendor:high` alone,
`implement=vendor@high` selects `vendor` with high effort, and
`critic=vendor:v1@low` selects `vendor:v1` with low effort.

The legacy `--ultra-routine-model` shortcut supplies the model for `scan`,
`implement`, `investigate` and `review` only when the saved value is a Codex
model. Use `--ultra-routine-model default` to clear it. A saved Codex
`--default-model` supplies the model for `debug`, `architect`, `verify` and
`judge`. A saved role model takes precedence. Role efforts never inherit
these legacy settings. Roleless Codex dispatches use `--default-model` and
`--default-effort` (built-in `gpt-6-astra` / `xhigh`). The three legacy
flags can be used alone or together. Use `default` to clear a saved legacy
setting. Both model shortcuts reject `claude` and `gemini-*`. Fugato ignores
incompatible values already on disk. Use `--dry-run` to see the resulting
role table, including any role overrides. Run model setup changes separately
from other setup actions.

`gemini-*` model names select the Antigravity backend. When `agy` is
unavailable, the effective row uses its built-in Codex fallback. When present,
use `fugato:gemini-native` for Gemini rows. A role/backend mismatch fails
before launch and names the agent to use. Set a role to `claude` to route it to
a Claude subagent with an inherited model and no effort, for example
`fugato setup --role-model verify=claude`. Dispatch Claude rows with the Agent
tool without a `DUET:` header. In [pair](pair.md) and [duel](duel.md), a required
Codex participant keeps its backend. Claude reports the role's built-in Codex
fallback and passes its model and effort without `--role` for that participant.
See [Gemini dispatch](antigravity.md).

### Model discovery and validation

`fugato models` uses the app-server `model/list` API, falling back to the
isolated cache when necessary. Add `--all` to include hidden models. Output
identifies the source and fetch time. Unknown context windows are `null` in
JSON. If both sources are unavailable, the command exits nonzero with a
`/fugato:setup` hint. The role table is added under `roles` in JSON.
Existing catalog fields, `tiers` and model `inUse` entries are retained.

Model names match `/^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/` after alias
normalization (`spark` maps to `gpt-5.3-codex-spark`). An unknown Codex
model fails validation when the cache is fresh (within 24 hours). A stale or
unavailable cache yields a warning. Refresh it with `fugato models`. Use
`fugato models --backend antigravity` to check advertised Gemini models.
For Codex models, effort accepts `none`, `minimal`, `low`, `medium`, `high`,
`xhigh` or `max` and efforts listed in Codex's isolated model cache. For a
Gemini model on a role, effort accepts `low`, `medium`, `high` or `xhigh`
(any case). Confirm the selected model and runtime support the requested
effort. Speed tiers are per-call flags (`--normal` default, `--fast`, and
explicit opt-in `--ultrafast` only when the user names ultrafast); when the
isolated model cache lists `serviceTiers` for the selected Codex model and
omits `ultrafast`, `--ultrafast` fails before launch.

## Worker dispatch

`fugato setup --dispatch auto|native|bash|default` changes the guidance Claude
receives about dispatching workers. Run it separately from other setup changes;
`--dry-run` previews the change. The saved `dispatch` key lives in
`<isolated-home>/duet/config.toml`; `fugato setup --json` reports the effective route.

| Route | Guidance |
| --- | --- |
| `auto` (built-in default) | Start with the native agent; prefer background Bash after a recent native-unavailable observation. |
| `native` | Always advertise native dispatch, even with a recorded unavailable observation. |
| `bash` | Use background `fugato task` through `fugato:native-fallback` from the first dispatch. |
| `default` | Remove the saved route and restore `auto`. |

Fugato records an unavailable observation when the host never delivers the native
turn start. `auto` honors it for 24 hours after the last observation, or until
`fugato setup --dispatch auto` (or another route) is run without `--dry-run`. These settings change guidance
rather than disable a tool: explicit native calls remain possible. See the
[dispatch recipe](direct-mode.md#native-subagent-default).

## Roundtable persona models

`fugato setup --persona-model <id>=<model>[:<effort>]` saves defaults in
`[roundtable.personas.<id>]` in `<isolated-home>/duet/config.toml`. Repeat it
for different personas; `<id>=default` removes both saved fields. A model-only
change clears an earlier saved effort, allowing the intensity's built-in effort
adjustment. With no persona override, the model comes from the persona's worker
role. Claude-backed and Gemini-backed roles supply their built-in Codex
fallback. Setup and `roundtable status` show the standard-intensity settings.

Run mapping changes separately from all other setup changes. `--dry-run --json`
validates and previews without writing. Before any write, persona ids and model
syntax are checked: Codex models check Codex's isolated model cache (failing on
unknown names or unsupported efforts for that model when the cache is fresh,
warning when stale or missing), while Gemini (`gemini-*`) models validate syntax
and `low`/`medium`/`high`/`xhigh` effort without a cached Antigravity catalog
lookup and emit a warning. Actual provider support for the selected model and
effort is verified at launch. Setup JSON includes `personaModels.<id>.model` and
`.effort`, each `{ value, source }`: `model.source` is `saved` (persona or role
override), `legacy` (inherited legacy tier), `fallback` (Codex fallback for a
Claude-backed or Gemini-backed role), or `built-in`. `effort.source` is `saved` or `built-in`
(standard intensity).
See [Roundtable models](roundtable.md#models-and-redefinition) for defaults,
intensity shifts, per-room overrides and examples.

## Default orchestration mode

`fugato setup --default-mode off|ultra|pair|duel|roundtable` saves the mode for fresh Claude
sessions and `/clear`. Run it separately from other setup changes; add
`--dry-run` to preview it. The `defaultMode` key lives in
`<isolated-home>/duet/config.toml`; `off` is stored explicitly. Missing or invalid
values also mean `off`, the default for new installs. `fugato setup --json` and
each mode's `status --json` report `defaultMode`.

This is opt-in because active orchestration consumes Codex quota, and duel also
consumes Claude quota. Each fresh session uses the mode's standard options:
ultra has auto scale and auto workers, pair has no options, duel has three
rounds, and roundtable has standard intensity with a chair-recommended roster.
Per-session `on`, `off` and switches leave the saved default unchanged;
resume and compaction preserve the session's choice, including off. Save `off`
to stop automatic activation in future sessions.

## Computer Use app approvals

Codex's Computer Use tooling asks before it drives a macOS app. The user's own
Codex app records a "This session" choice in
`~/.codex/computer-use/sessions/<thread>.toml` and an "Always" choice in
`~/.codex/computer-use/config.toml` (`[apps] allowed`). The isolated runtime reads
its own copy, `~/.claude/codex-isolated/computer-use/`. An owned worker job
runs with approval policy `never+elicitations`: an app that is not listed there
pauses the tool call and reaches the parent as a question with four fixed
options (`Allow this call`, `Allow for this task`, `Allow always (isolated Codex
home)`, `Deny`); denied, it fails with `Computer Use was not approved to use
<App>` and the report is `blocked`.

By default (`computer_use_approval = "mirror"`) every task first copies the apps
from the user's global `[apps] allowed` list into the isolated file. Only
"always allowed" apps cross over: session-level choices and the `denied` list
are not imported. The runtime still enforces organization policy; `~/.codex` is
only read. The isolated file is validated, backed up privately if it exists and
written atomically; a second pass changes nothing.

```bash
fugato setup --list-computer-apps --json          # read-only preview
fugato setup --computer-use-approval ask          # stop syncing
fugato setup --computer-use-approval mirror       # default
fugato setup --allow-computer-app com.google.Chrome
fugato setup --revoke-computer-app com.apple.finder
fugato task --approve-computer-app com.google.Chrome <<'DUET_TASK'
<brief for the explicitly approved app>
DUET_TASK
```

`--allow-computer-app` adds an app to the isolated runtime even in `ask` mode;
`--revoke-computer-app` removes it and keeps it out of later mirrors until it is
allowed again. Both take bundle identifiers (`com.google.Chrome`), support
`--dry-run` and `--json`, and never run from a worker. `task
--approve-computer-app` approves only the listed apps, only for that call: the
grant is written as a session-scoped approval for the job's own thread while the
turn runs and withdrawn afterwards; stale task grants after worker death are
released at the next start or recovery. `--to`/`--thread` follow-ups inherit
original request grants only from the same Claude session, unless explicitly
overridden; `--continue` inherits only eligible recorded grants. Runtime-only
approvals and foreign dispatches after adoption are excluded. An explicit
`--thread` may still inherit model, effort, sandbox and speed across sessions.
If the user has only ever chosen "This session" in the Codex app, mirror finds nothing to copy; choose "Always" there,
use `--allow-computer-app`, or answer the forwarded question when a worker asks.
"Allow for this task" grants the app to that worker's thread until the turn
ends; "Allow always (isolated Codex home)" adds an explicit entry to the isolated
home's list, never to `~/.codex`. Submit only an exact displayed option label,
its number `1`–`4`, or `call`/`once`/`task`/`always`/`deny`/`no`. Answers are
trimmed and case-insensitive; exact labels allow a trailing period. Anything
else, including `yes` or an explanation appended to a choice, denies the request.
Details: [Computer Use approvals](computer-use-approvals.md#forwarded-approvals-owned-jobs).

## Browser and computer-use tooling

```bash
fugato setup --sync-tools --dry-run   # preview
fugato setup --sync-tools             # apply
```

Copies only allowlisted browser/computer-use tool settings into the isolated home
and builds a missing `mcp_servers.cua_repl` entry from the installed template
(Chrome/browser only, paths rewritten to the isolated home). Credentials and
provider settings are never copied. For relocated installs add
`--cua-template <file>` and `--chatgpt-resources <dir>`.

Browser assignments always open a fresh, session-owned tab and close it at the
end, including on failure; they never claim an existing user tab.

## Browser origin consent

```bash
fugato setup --allow-browser-origin https://www.example.com
fugato setup --revoke-browser-origin https://www.example.com
fugato setup --list-browser-origins
```

These write the browser runtime's own persisted approval file
(`<isolated home>/browser/config.toml`, `[origins] allowed/denied`), so the bundled
browser service auto-approves exactly that origin without a prompt. Allowing an
origin also removes stale per-thread denies for it. Origins must be bare
`scheme://host[:port]` values: no paths, trailing slash, wildcards or userinfo.
Only add origins the user has explicitly approved; Fugato never adds one after a
denial.

`task --approve-browser-origin <origin>` is narrower: it approves only the
schema-defined, network-only command approval for the current turn. With
permission mapping off, the unrestricted default keeps sandbox network access on, so it is normally
unnecessary. Unsupported browser elicitations are answered with `cancel`, which
the browser runtime does not persist as a deny. Details:
[browser approvals](browser-approvals.md).

## Model transport

```bash
fugato setup --transport status   # read-only
fugato setup --transport http
fugato setup --transport websocket
```

Switches the isolated home between the WebSocket and HTTP ChatGPT provider. Use
`http` if startup timings show WebSocket retries (workers surface a
`startupWarning` when they do). The default is unchanged.

## Other Codex settings

Model and effort defaults for direct Codex CLI sessions through
`codex-isolated.mjs`, without explicit CLI overrides, can be set in
`~/.claude/codex-isolated/config.toml` or a trusted project's `.codex/config.toml`,
for example:

```toml
model = "gpt-5.4-mini"
model_reasoning_effort = "high"
```

`/fugato:review` and adversarial reviews pass the saved
[roleless worker defaults](#default-worker-models) explicitly unless overridden
on the call; these `config.toml` model settings do not apply to them.

See the [Codex configuration reference](https://developers.openai.com/codex/config-reference).


## Runtime selection

The isolated home may contain `runtime.json` with an absolute `codexBinary` path;
`CODEX_COMPANION_BIN` overrides it; otherwise `codex` on PATH is used. A binary
change is detected automatically: new work bypasses a stale workspace broker
and uses a private runtime. An idle stale broker is asked to retire; a busy one
keeps serving its active work. No Claude restart is needed for a binary change.
Setup reports `codex.warning.code: "desktop_managed_codex_runtime"` when the
selected executable or its resolved symlink target is under
`~/.codex/plugins/.plugin-appserver/` or
`ChatGPT.app/Contents/Resources/codex-cli/`. Desktop-app updates can stop the
app-servers launched from these managed CLIs; a ChatGPT desktop auto-update was
one observed cause of interrupted turns. Pin a stable CLI, such as an installed
npm `@openai/codex` binary, with `CODEX_COMPANION_BIN` or `runtime.json`'s
`codexBinary`. Setup includes the warning even when the CLI is available; it
does not change the pin or make `ready` false.

If a pinned runtime is missing or unusable, setup may probe PATH's `codex` to
enrich its repair guidance, but it still reports the broken pin. These optional
version/help probes share setup's 45-second deadline, with a 20-second cap per
probe and no probe when the budget is exhausted. Repair or remove the pin to
select another runtime; installing a global Codex does not override it.
A custom absolute `CODEX_COMPANION_HOME` is supported; homes overlapping
the normal Codex home are rejected. Failures never fall back to the normal
session store.

## Claude instructions and conversation imports

Task dispatch automatically forwards Claude's loaded CLAUDE.md/rules through
Codex's `developerInstructions`. Only the first `prompt.context` in each Claude
session can capture managed, user, project and local instruction files, including
loaded imports; auto-memory entries are excluded. The scan fallback resolves
auto-memory directories and candidate files to real paths, excluding indirect
aliases even when their names contain no memory-directory component. This also
covers symlinked configuration and memory directories. Later contexts are ignored
because this event has no agent attribution. CLAUDE.md edits apply from the next
Claude session. The forwarded text is capped at 60,000 UTF-16 units,
including executor framing and omission notes. `fugato result <worker> --details`
includes `claudeMd` metadata: source, completeness, approximate status and omissions.

A valid loaded inventory remains authoritative even when the capture budget
truncates it: omissions are reported without scanning filtered-out files back
in. If the first inventory is unavailable or invalid, no snapshot is saved;
Fugato uses an approximate startup scan of
readable managed policy, user CLAUDE.md/rules and the ancestors of the Claude
session's directory (the worker cwd when that is unknown). It cannot
reproduce effective settings, exclusions, external-import approvals, inline
policy or later path-triggered rules. Managed environments skip user-supplied `prompt.context` hooks, so a personally
installed plugin uses this fallback there. Project and local files, `.claude/rules`
and their `@` imports are read only when their real path lies inside the ancestor
directory that owns them: a repository's symlinked `.claude` or `.claude/rules`
cannot pull in files from elsewhere on disk. User and managed profiles may still be
symlinks.

User instructions/rules and auto-memory exclusions use an absolute
`CLAUDE_CONFIG_DIR` when set, otherwise `~/.claude`. Missing, empty or relative
values fall back to `~/.claude` for instruction scanning and transcript imports.
Real-path exclusions also cover symlinked profile and memory directories; the
loaded inventory, when available, remains authoritative.
When the selected profile resolves to a different directory from `HOME/.claude`,
the fallback scan excludes the default profile from project and local files,
rules, imports and declared skill lookup. This also covers symlinks into the
default profile and workspaces beneath it. A symlinked selected profile still
supplies its own instructions.

Threads retain the instructions captured at their creation. Start a new Claude
session and a fresh task to apply changed instructions. To disable forwarding,
start a fresh task:

```bash
fugato task --fresh --no-claude-md <<'DUET_TASK'
<brief>
DUET_TASK
```

`CODEX_COMPANION_CLAUDE_MD=0` disables forwarding globally for processes that
inherit it. Opting out on a thread that already has forwarded instructions is
rejected; use a fresh task. These opt-outs do not disable Codex's own AGENTS.md
loading or its CLAUDE.md project fallback. `fugato setup --project-docs agents-only`
removes Fugato's exact `project_doc_fallback_filenames = ["CLAUDE.md"]` default
from the isolated config; custom lists remain unchanged.
When forwarding covers every project CLAUDE.md on the worker's path and no
`.codex/config.toml` on that path sets `project_doc_fallback_filenames`, the thread
disables that default fallback to avoid duplicate delivery. On runtimes that
reject per-thread config, the compatibility retry drops the override, so Codex's
own CLAUDE.md fallback stays on and project instructions can arrive twice; see
[delivery to workers](claude-md.md#delivery-to-workers).

`fugato task --fork` imports the current Claude transcript into a new Codex thread,
then runs the stdin brief. The recorded label is “imported Claude conversation
(fidelity not verified)”. It does not promise a lossless copy of Claude's context.
`--source '<jsonl>'` overrides the source; the file must resolve beneath
the selected Claude profile's `projects/` directory (`~/.claude/projects/` by
default), including when the profile root is symlinked. Both discovered and
explicit sources are checked by real path; sources or symlink targets outside
that root are refused. Private fork/transfer staging and abandoned-stage cleanup
use that same profile's projects root. Imports above the byte limit fail rather than truncate.
`--fork` cannot combine with `--to`, `--thread`, `--continue` or resume flags;
use `--to` after the fork completes.

| Environment variable | Effect |
| --- | --- |
| `CLAUDE_CONFIG_DIR` | Absolute Claude profile root for retention settings, fallback instructions/rules, auto-memory exclusions, transcript discovery/validation and import staging/cleanup. Missing, empty or relative values use `~/.claude` for these operations |
| `CODEX_COMPANION_CLAUDE_MD=0` | Disable instruction capture/forwarding; use a fresh thread to opt out |
| `CODEX_COMPANION_CONNECT_TIMEOUT_MS` | Positive integer deadline for starting and initializing the Codex runtime (broker startup and direct fallback included) for tasks, reviews and transfers; default 60,000 ms |
| `CODEX_COMPANION_IMPORT_MAX_BYTES` | Positive integer cap on the Claude transcript read for `--fork`; default 128 MiB |
| `CODEX_COMPANION_FORK_BUDGET_BYTES` | Positive integer byte budget for the post-compaction slice a fork imports; default 2 MiB (about 175k tokens) |
| `CODEX_COMPANION_SESSION_ID` | Session scope, exported by SessionStart; `--session <id>` overrides it |
| `CODEX_COMPANION_TRANSCRIPT_PATH` | Current Claude JSONL transcript, exported by SessionStart; `--source` overrides it for imports |

Without a session ID, the launcher warns and scopes jobs to the workspace; they
are not linked to a Claude session. Use `fugato task --help` for dispatch options.
