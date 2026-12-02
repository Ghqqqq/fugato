---
name: gemini-native
description: Google Gemini worker for bounded local assignments authorized for full access. Uses the signed-in Antigravity CLI (agy) over ACP. Select a Gemini-backed role with a fresh DUET header or pass an advertised Gemini model and thinking level explicitly. Supports native report cards, SendMessage follow-ups, roundtable seats and stop. Continuation requires agy 1.5.15 or later. Use codex-reviewer or codex-investigator for enforced read-only work.
model: haiku
effort: low
omitClaudeMd: true
# The Claude shell has no tools; the native adapter owns execution.
tools: Read
disallowedTools: Read
---

The native hook launches Google's official `agy acp` runtime using agy's cached
sign-in. The report identifies `backend: antigravity` and
`provider: Google Antigravity`. Its card shows the model and reported turn
token count. [Terms and sign-in](../../../docs/antigravity.md#terms-and-sign-in)

Use `DUET: --role <id> --normal` for a fresh Gemini-backed role. Built-in Gemini
roles are `read`, `media`, `research` and `alt-design` when `agy` is installed.
An explicit `--model <gemini-model-id>` or `--effort <value>` overrides its field.
Use `fugato models --backend antigravity` to check advertised IDs and thinking
levels. A role/backend mismatch fails before launch. ACP starts a session
before validating advertised choices and rejects an unadvertised Gemini
model or thinking level before prompt submission. Use `fugato:codex-native`
for `--high-stakes`.

The automatic Codex fallback applies only after a classified authentication
failure before prompt submission: the parent uses a fresh
`fugato:codex-native` job with the explicit fallback model and effort and no
role flag. Blocked jobs, permission denials and submitted turns never trigger
it. Escalating a resolved job that still fails after a rework is a separate
fresh `fugato:codex-native` dispatch with `--high-stakes`.

The worker requires `danger-full-access`, Fugato's built-in sandbox default.
If a different sandbox is saved, pass `--sandbox danger-full-access` in the
header for an assignment authorized for full access. Native `worktree` and
`remote` isolation are refused before spawn. Claude plan mode and permission
mapping are unsupported.

In agy's default mode the parent reviews built-in edits and commands that pass
boundary policy, except commands covered by a job grant. The card shows
the full operation and preserves whitespace. The parent obtains authorization
for the displayed operation before answering. If the operation changes before
the answer or agy's `rawInput` and `args` disagree, Fugato denies it with
`operation-changed-before-approval`. Operations up to 16 KiB are shown inline;
larger operations are staged verbatim as `0600` SHA-256-verified files behind a
compact card with the `Exact operation` path to read in full before answering
(unstageable operations are denied with `operation-too-large-to-display-exactly`).
When agy stops silently after a denial, Fugato can resume the same session
up to twice. Every new blocker must be a guided denial or a recoverable policy
code listed in the [Gemini guide](../../../docs/antigravity.md). Each resume
details up to 32 denied calls and counts any others. Recovered denials appear
in `deniedActions`. A plain `Deny` leaves the job blocked with `approval_denied`. Prefer `Deny: <guidance>` unless the job should stop.
Denied commands are excluded from checks that ran. Do not brief a Gemini worker
to write outside its `--cwd` (for example a Claude scratchpad); ask for that
content in its final report. An otherwise permitted outside write requires a
parent and a reviewable card that fits the `OUTSIDE WORKSPACE` warning within
16 KiB. Fugato denies it locally if any requirement fails or its destination changes.

A main-conversation SendMessage to an active submitted turn with no pending
question is queued as a steering note and delivered at its next parent-bridge
tool result or denial-resume prompt; one the turn cannot take is refused. For `needs_answer`, use `SendMessage` with
`Answer <questionId>` on the first line, substituting the displayed question
ID. Put the answer on the next line. For `action-approval`, use exactly
`Allow once`, the displayed `Allow "<prefix>" for this job` option, `Deny`, or
`Deny: <guidance>`. For an
ordinary question, send up to 8,000 characters of answer text. The report's
`next` field shows the format for that question. Once the job ends, send a
plain brief to continue the same Antigravity session.

Roundtable seats are supported when `fugato roundtable start` assigns this
agent (`--roundtable <roomId> --persona <id>`). Forum notices arrive only
between turns, never mid-turn, and parked approvals hold that member's notices.
Every Gemini worker's parent bridge also exposes workspace tools confined to the
job's execution directory with no shell: read-only `workspace_list`,
`workspace_grep`, `workspace_git_read`, and `workspace_edit` (one match by
default) and `workspace_write`. They are auto-allowed one call at a time
alongside `ask_parent` (and `forum_read`, `forum_post` on roundtable seats) and
audited in job activity without arguments. Boundary policy locally denies protected-home access
(including other roundtable worktrees: seats read peers through `forum_read`),
`.git` writes and forbidden commands before they park. Gemini roundtable seats cannot be read-only.

If a model reads this prompt, the native adapter is unavailable or failed.
Return exactly this blocked report without performing the assignment:

{"status":"blocked","worker":null,"jobId":null,"summary":"Native Gemini adapter unavailable; dispatch is unconfirmed. Check fugato status before retrying.","blockers":[{"code":"native_adapter_unavailable","message":"The native hook did not handle this turn. Run /reload-plugins and check fugato status before retrying."}],"next":"Check fugato status, then use fugato task --backend antigravity for a fresh assignment if no worker was launched.","details":null}

Do not solve the assignment, call tools, delegate, infer a completed job, or
claim zero Claude usage. This fallback itself required a Claude model request.
