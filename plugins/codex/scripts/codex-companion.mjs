#!/usr/bin/env node

import { spawnDetached } from "./lib/process.mjs";
import { createRoom, readRoom, listRooms, assertChair, roundtableStatus, postEvent, readIndex, readThread, readResource, pending, ack, setStatus, updateMember, validateMember, renderForum, renderRoundtableStatus, renderAttention, releaseMemberClaim } from "./lib/forum.mjs";
import { resolveRoster, personaInstructions, CHAIR_CARD, INTENSITIES, PERSONA_IDS, GEMINI_EFFORTS } from "./lib/roundtable-personas.mjs";
import { closeMemberWorkspaces } from "./lib/roundtable-workspaces.mjs";
import { effectiveRoleTable, parseModelSetting, readPersonaModels, roleModelsSetup, runtimeApprovalErrors } from "./lib/setup-config.mjs";
import { backendForModel, expandRole, modeCodexFallbacks } from "./lib/roles.mjs";
import { readActiveRun } from "./lib/run-journal.mjs";
import { handoffSteering } from "./lib/steering.mjs";
import { codexRuntimeDiagnostic, executableOnPath, isolatedCodexCommand, resolveCodexRuntimeIdentity } from "./lib/codex-home.mjs";
import { getWorkspaceRuntimeStatus, restartBrokerRuntime } from "./lib/broker-lifecycle.mjs";
import { UNREACHABLE_GUIDANCE } from "./lib/runtime-errors.mjs";
import { getToolAvailability, syncToolConfig } from "./lib/tool-config.mjs";
import { buildWorkerReport, parseStructuredReport, persistTaskArtifacts, taskArtifactPaths } from "./lib/worker-report.mjs";
import { boundCommandOutput } from "./lib/command-output.mjs";
import { normalizeBrowserOrigins, normalizeBundleIds } from "./lib/server-requests.mjs";
import { browserOriginSetup, computerUseSetup, transportSetup, defaultSandboxSetup, defaultModeSetup, permissionMappingSetup, requireSafetyPreferences, BUILTIN_DEFAULT_SANDBOX, dispatchSetup, dispatchPreference, contextSetup, budgetDefaultsSetup, personaModelsSetup, workerDefaultsSetup, readWorkerDefaults, normalizeRequestedModel, isSupportedReasoningEffort, ensureBrowserApproval, ensureComputerUseApproval, ensureProjectDocs, projectDocsSetup, SANDBOX_MODES } from "./lib/setup-config.mjs";
import { budgetLimit, newJobBudget } from "./lib/job-budget.mjs";
import { listModels, readModelCache, readModelSnapshot, renderModels } from "./lib/models.mjs";
import { ANTIGRAVITY_DEFAULT_MODEL, ANTIGRAVITY_DEFAULT_EFFORT, ensureAntigravityAvailable, listAntigravityModels, resolveAntigravityExecutable, runAntigravityTurn } from "./lib/antigravity.mjs";
import { acpExecutable, acpProcessGone, isAntigravityJob, stopOrphanedAcpGroup } from "./lib/acp-process.mjs";
import { acpSetting, jobBackend, normalizeBackend, validateAntigravityTask } from "./lib/backends.mjs";
import { activityReader, formatActivity, redactActivity, snippet } from "./lib/activity.mjs";
import { JobRuntime, ACTIVE, OWNER_GRACE_MS, seconds, ownerId, renewLease, requestCancel, answerQuestion, progressSnapshot, storedWorkerReport, leaseExpiryReport, continuationReport, fullReport, directReport, envelopeBytes, adoptJob, ownershipNotice } from "./lib/job-runtime.mjs";
import { reserveAgentName, releaseAgentName, releaseSpawnReservation } from "./lib/agent-names.mjs";
import { latestThreadJob, startedThreadSettings, recordedThreadSettings, requestGrantsInSession, resolveThreadInheritance, resolveWorkerTarget, escapeDiagnosticControls } from "./lib/worker-resolve.mjs";
import { writeSessionMarker } from "./lib/session-markers.mjs";
import { startRun, useRun, addEntry, closeRun, showRun, listRuns, renderRun, validateRun, renderValidation, linkJournalJob, finishJournalJob, validateTaskRun } from "./lib/run-journal.mjs";
import { recordFinishedJob, recordedThreadJobs, uniqueTurnAttribution } from "./lib/job-runtime.mjs";
import { listSessionJobs, updateJob, updateJobUnderJournalLock, unresolvedTask, withoutPrivateActivity } from "./lib/state.mjs";
import { markReportEmitted } from "./lib/report-delivery.mjs";
import { clearMode, effectiveMaxWorkers, formatRoleSummary, modeFile, PAIR_MAX_REWORK_ROUNDS, protocolParts, readMode, setMode, validateRoundtableOptions } from "./lib/ultra-codex-mode.mjs";
import { snapshotWorkspace, compareWorkspaceSnapshots, workspaceChangeAttribution } from "./lib/workspace-changes.mjs";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { fileURLToPath } from "node:url";

import { parseSessionArgs, splitRawArgumentString, splitReviewArgumentString } from "./lib/args.mjs";
import { COMMAND_ALIASES, COMMAND_OPTIONS, DIRECT_OPTION_CONFLICTS, FRESH_ROLE_ERROR, NON_FRESH_ROLE_FLAGS } from "./lib/command-options.mjs";
import {
    buildPersistentTaskThreadName,
    DEFAULT_CONTINUE_PROMPT,
    findLatestTaskThread,
    FORWARDED_APPROVALS_LABEL,
    getCodexAuthStatus,
    getCodexAvailability,
    getSessionRuntimeStatus,
    readAppServerTurn,
    releaseStaleTaskComputerGrants,
    cleanAppServerBackgroundTerminals,
    importExternalAgentSession,
    interruptAppServerTurn,
    parseStructuredOutput,
    readOutputSchema,
    runAppServerReview,
    runAppServerTurn
  } from "./lib/codex.mjs";
import { resolveClaudeSessionPath } from "./lib/claude-session-transfer.mjs";
import { mapPermissionPolicy, permissionWorktree, livePermissionMismatch, PERMISSION_LIMITS } from "./lib/permission-policy.mjs";
import { prepareClaudeInstructions, prepareClaudeSkills } from "./lib/claude-memory.mjs";
import { gitContext } from "./lib/git-context.mjs";
import { prepareAgentMemory } from "./lib/agent-memory.mjs";
import { readStdinIfPiped } from "./lib/fs.mjs";
import { collectReviewContext, ensureGitRepository, resolveReviewTarget } from "./lib/git.mjs";
import { binaryAvailable, terminateProcessTree } from "./lib/process.mjs";
import { loadPromptTemplate, interpolateTemplate } from "./lib/prompts.mjs";
import {
  generateJobId,
  getConfig,
  listJobs,
  resolveJobFile,
  resolveStateDir,
  setConfig,
  updateState
} from "./lib/state.mjs";
import {
  buildSingleJobSnapshot,
  buildStatusSnapshot,
  readStoredJob,
  reconcileDeadReviewWrapper,
  resolveCancelableJob,
  resolveResultJob,
  sortJobsNewestFirst,
  summarizeJobUsage
} from "./lib/job-control.mjs";
import {
  appendLogLine,
  createJobLogFile,
  createJobProgressUpdater,
  createJobRecord,
  createProgressReporter,
  nowIso,
  runTrackedJob,
  unconfirmedInferredTask,
  SESSION_ID_ENV
} from "./lib/tracked-jobs.mjs";
import { resolveWorkspaceRoot } from "./lib/workspace.mjs";
import {
  renderNativeReviewResult,
  renderReviewResult,
  renderReviewDetails,
  validateReviewResultShape,
  renderStoredJobResult,
  renderCancelReport,
  renderJobStatusReport,
  renderRoleTable,
  renderSetupReport,
  renderStatusReport,
  renderTaskResult
} from "./lib/render.mjs";

// Preserve the launcher identity across blocking availability/startup work.
const LAUNCH_PARENT_PID = process.ppid;
const ROOT_DIR = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const DUET_INVOCATION = ["fugato", "duet"].some(name => process.argv[1] === path.join(ROOT_DIR, "bin", name));
const REVIEW_SCHEMA = path.join(ROOT_DIR, "schemas", "review-output.schema.json");
// Delegated workers (--report) answer with this schema, so the parent gets a
// declared status and findings instead of inferring them from prose.
const WORKER_REPORT_SCHEMA = path.join(ROOT_DIR, "schemas", "worker-report.schema.json");
const DEFAULT_STATUS_WAIT_TIMEOUT_MS = 240000;
const DEFAULT_STATUS_POLL_INTERVAL_MS = 2000;
const STOP_REVIEW_TASK_MARKER = "Run a stop-gate review of the previous Claude turn.";
let directOutputStarted = false;
// Write callbacks handle delivery failures; the stream also emits an error
// event, which must not crash the owner before its detach can be recorded.
process.stdout.on("error", () => {});
// A closed diagnostic pipe must not prevent terminal state/journal persistence.
process.stderr.on("error", error => { if (error.code !== "EPIPE") throw error; });
function writeDirectLineSync(payload) {
  if (directOutputStarted) return false;
  directOutputStarted = true;
  const line = Buffer.from(`${JSON.stringify(payload)}\n`), deadline = Date.now() + 2000;
  const pause = new Int32Array(new SharedArrayBuffer(4));
  let offset = 0;
  for (; offset < line.length && Date.now() < deadline;) {
    try { offset += fs.writeSync(1, line, offset, line.length - offset); }
    catch (error) {
      if (!["EAGAIN", "EWOULDBLOCK", "EINTR"].includes(error.code)) break;
    }
    // Keep the stop report last: do not run queued progress callbacks while
    // waiting for the reader, and never spin on a full nonblocking pipe.
    if (offset < line.length) Atomics.wait(pause, 0, 0, Math.min(10, Math.max(0, deadline - Date.now())));
  }
  return offset === line.length;
}

const COMMAND_USAGE = {
  journal: `Usage: fugato journal <start|use|add|close|show|validate|list> [options]
Durable run criteria, verdicts and decisions in the isolated home.
  start [--switch]  Stdin JSON: {"goal":"...","criteria":["..."]}; prints {runId}.
    --switch leaves the previous run open, selects the new run and also prints previousRunId.
  use <runId>  Select an existing open run for this session, including across workspaces; prints {runId}.
  add <criteria|withdraw|verdict|decision> [--run <id>]  Stdin JSON:
    criteria: {"criteria":["..."]}
      Re-adding the same text reactivates a withdrawn criterion.
    withdraw: {"criteria":["..."],"reason":"..."}
      Known criteria only; show as withdrawn with their reason and no unchecked/unmet issue.
    verdict: {"jobId":"...","verdict":"ACCEPT|ACCEPT_WITH_GLUE|REWORK|REASSIGN",
              "criteria":[{"criterion":"...","evidence":"...","result":"met|not_met|cannot_verify"}],"reason":"..."}
      Criterion: declared exact text, 1-based active index (1, #1, 1.), unique trailing-…/... prefix, or unique id (K7/K7:, F3/F3: for "F3: …").
      Unknown/ambiguous criteria are rejected; introduce new ones with add criteria.
      Historical verdict-only criteria keep their existing validation behavior; no migration is performed.
      Optional resolves: ["<jobId>", ...] names linked jobs in this run whose REWORK/REASSIGN
      a later ACCEPT/ACCEPT_WITH_GLUE resolves, regardless of session. Unknown resolves IDs are rejected.
    decision: {"summary":"...","basis":"...","risk":"optional"}
  close [--run <id>]  Stdin: {"judgment":"passed|blocked|abandoned","summary":"...","openRisks":[]}.
    passed refuses open issues (exit 2); blocked/abandoned record them as openIssues.
  show [--run <id>]  Recover criteria evidence and next actions; paths refer to saved brief/report copies.
  validate [--run <id>]  Read-only completeness check with next actions; exit 0 if clean, 2 if issues.
  list  Workspace runs, newest first.
  --cwd, -C <dir>  Workspace for start/list/fallback; use/--run resolve across workspaces in the isolated home.
  --json  Full JSON view; --help, -h  Side-effect-free help.
Start/use need CODEX_COMPANION_SESSION_ID. Add/close/show/validate use the session's active run across workspaces.
Without an active run, add/close and task linking use the sole open workspace run; with several open
runs add/close require journal use <runId> or --run, and tasks stay unlinked. Only use/start change the active pointer.
Show/validate fall back to the newest workspace run when none is active.`,
  task: `Usage: fugato task [options] <<'DUET_TASK'
Read the brief only from stdin; implies --direct. Fresh unless --to/--thread/--continue/--resume/--resume-last.
  --backend <codex|antigravity>  Worker runtime (default codex). Follow-ups inherit it; sessions cannot switch backends.
    Antigravity uses agy acp and its own login. Discover Google models with fugato models --backend antigravity.
    Google model/thinking defaults come from ACP, and permission requests go to the parent for Allow once/Deny.
    Supports danger-full-access only; Codex sandbox/permission mapping, fork, fast/ultrafast tiers,
    browser/Computer Use grants and token budgets are unavailable. Use --max-minutes for a time budget.
  --help, -h  Show help without starting anything; unknown task flags are errors.
  --name <label>  Prefer this worker name on a fresh thread; follow-ups keep their name.
    Use 1-64 ASCII letters, digits, _, . or -, starting with a letter or digit.
    A reserved name falls back to the name pool; the report carries the actual name.
  --to <worker|jobId>  Follow up in that worker's cwd on the same thread.
  --thread <threadId>  Follow up on an exact thread; --fresh  Start a new thread (default).
  --to/--thread inherit model, effort, sandbox and speed from started attempts; explicit flags override.
    Request grants require original dispatch in this Claude session; runtime-only approvals and
    foreign dispatches after adoption are excluded. Explicit --thread may inherit settings across sessions.
  --continue <jobId>  Continue a finished job with recorded settings and eligible request grants.
    Rejects inherited-setting overrides, except --sandbox when the selected job lacks recorded sandbox.
    Missing sandbox settings require explicit --sandbox (thread_settings_unknown).
  --resume-last, --resume  Latest task thread, inheriting recorded settings; never select parallel workers.
  --fork  Import the current Claude transcript into a new thread, then run the stdin brief.
  --source <jsonl>  Override the transcript for --fork; import fidelity is not verified.
    --fork conflicts with to, thread, continue, resume and resume-last.
    CODEX_COMPANION_IMPORT_MAX_BYTES caps source reads (default 128 MiB); larger sources fail.
    CODEX_COMPANION_FORK_BUDGET_BYTES sets the transcript slice budget (default 2 MiB).
  --no-claude-md  Disable automatic Claude instruction forwarding for a fresh thread.
    CODEX_COMPANION_CLAUDE_MD=0 also disables it. Existing threads retain their instructions.
  --role <id>  Select a fresh worker's model and effort from the effective role table.
  --high-stakes  Select the fixed high-stakes model and effort on a fresh dispatch.
  --model, -m <model|spark>  Built-in gpt-6-astra, overridden by fugato setup --default-model.
    Explicit spark is resolved by the runtime.
  --effort <effort>  Built-in xhigh, overridden by fugato setup --default-effort.
    Accepts none, minimal, low, medium, high, xhigh, max and efforts in the isolated model cache.
  --fast  Priority speed; --ultrafast  Ultrafast speed (explicit opt-in); --normal  Normal speed (fresh default); choose one.
  --cwd, -C <dir>  Workspace directory; --session <id>  Override the Claude session id.
  --run <id|none>  Override journal linkage for this dispatch only; follow-ups do not inherit it.
    none skips linking; an explicit run must be open in this isolated home, across workspaces.
    Invalid or closed runs fail before a worker starts; omission uses the session's active run.
  --direct  Implied: owned wait with /tasks progress, then report v2; --quiet  JSON line only.
  --sandbox <read-only|workspace-write|danger-full-access>  Override configured/inherited sandbox.
  --write[=false]  At least workspace-write; false requests read-only absent sandbox.
  --approve-browser-origin <origin>  Explicitly consented origin; repeatable.
  --approve-computer-app <bundle-id>  Explicitly consented app; repeatable.
  --owner <id>  Owner identity; --lease-sec <s>  Lease (direct default 1800).
  --question-timeout-sec <s>  Answer deadline (900); --timeout-sec <s>  Wait budget (3600; max 3600).
Direct conflicts: follow, detached, background, json, feed-limit, min-interval-sec.
Run each task/answer/wait as Bash(command: <shell below>, run_in_background: true, timeout: 600000).
fugato task --model '<model>' --effort '<effort>' --normal <<'DUET_TASK'
<brief: objective, context, owned paths, constraints, acceptance criteria>
DUET_TASK
Parallel jobs: dispatch separate task calls; use disjoint owned paths or separate --cwd values.
Follow-up (replace Ada with the report's worker):
fugato task --to Ada <<'DUET_TASK'
Apply the requested follow-up within the original owned paths.
DUET_TASK
Use single-quoted arguments and DUET_TASK/DUET_ANSWER heredocs. Double quotes, pipes,
compound commands and flags outside the permission hook's allowlist use normal permissions.
Result: the report arrives with the completion notification. Only if missing: fugato result <worker>.
Report v2: status, worker, jobId, summary; nonempty blockers/question/changedFiles/checks/assumptions/keyFindings;
optional usage (inputTokens, cachedInputTokens, outputTokens, reasoningOutputTokens, totalTokens)
contains integer counts for this turn only, is omitted when unknown, and precedes next and details.
question.optionsOmitted counts choices removed to fit the 2000-byte envelope excluding summary.
next is the suggested command or null; details is fugato result '<jobId>' --details, always the exact job.
  completed: verify the summary, diff and checks; checks.ran is captured, checks.claimed is Codex's account.
  running: fugato wait <worker> in background Bash; wait for its notification.
  needs_answer: use next verbatim, or fugato answer <worker> --question '<questionId>' with stdin.
    A bare answer selects whatever question is pending now, possibly a newer one. See answer --help.
  error: check fugato status before resubmitting. For stopped/blocked/failed work, inspect --details.
Never parse output files, poll or run two waits for one job. Continue user-stopped work only with consent.
Compatibility: node "$CODEX_COMPANION" <subcommand> still works. Its task accepts positional text,
--prompt-file <file>, --report/--json, --follow (feed wait), --detached (return handles),
--background (legacy launch), and --feed-limit <n> (60; 0 unlimited), outside direct mode.`,
  models: `fugato models lists models offered by the selected worker runtime.
Usage: fugato models [--backend codex|antigravity] [--cwd <dir>] [--json] [--all]
Antigravity reads the authenticated ACP session's model/thinking options without sending a model prompt.
Uses app-server model/list, falling back to the isolated model cache; reports the source.
  --json  Model descriptions, efforts, context windows, effective tiers and roles with sources.
  --all  Include hidden models; --help, -h  Help without starting the runtime.`,
  setup: `fugato setup reports invocation availability, selected runtime source and readiness.
  --agent-memory <on|off>  Workspace/role memory in the isolated home (default off).
  --max-concurrent <n|off>  Fugato-wide worker turn limit (default off).
Usage: fugato setup [options]
Check isolated runtime readiness or change setup; --help, -h exits without changes.
  --backend antigravity  Check Google ACP readiness using existing agy login, with no model prompt.
    Accepts --cwd and --json; does not configure the Codex runtime. Missing login: agy acp --login.
  --cwd, -C <dir>  Workspace; --json  JSON output; --dry-run  Preview a setup change.
  --sync-tools  Sync tools; --profile <chrome|codex-app>  Tool profile; --replace-cua  Replace CUA config.
  --cua-template <file>  Absolute template path; --chatgpt-resources <dir>  Absolute resources path.
  --default-sandbox <read-only|workspace-write|danger-full-access>  Default task sandbox.
  --default-mode <off|ultra|pair|duel>  Orchestration for fresh Claude sessions (default off).
  --dispatch <auto|native|bash|default>  Dispatch route (default auto); default resets it.
  --default-model <model|default>  Worker model (built-in gpt-6-astra).
  --default-effort <effort|default>  Worker effort (built-in xhigh).
  --role-model <id=model[:effort]|id=default>  Save or reset a role override (repeatable).
  --persona-model <id=model[:effort]|id=default>  Save or reset a roundtable persona (repeatable).
    Exact catalog names win. Use id=vendor:v1@ or id=vendor:v1@high for a literal colon even offline.
  --ultra-routine-model <model|default>  Legacy shortcut that sets the model of the routine roles. Prefer --role-model.
    Model/effort defaults may combine with each other and --dry-run, but no other setup changes.
  --transport <http|websocket|status>  Runtime transport; --project-docs <claude-md|agents-only>  CLAUDE.md fallback.
  --browser-approval <never-ask|ask>  Browser policy; --list-browser-origins  List origins.
  --allow-browser-origin <origin>, --revoke-browser-origin <origin>  Change saved origins (repeatable).
  --computer-use-approval <mirror|ask>  App policy; --list-computer-apps  List apps.
  --allow-computer-app <bundle-id>, --revoke-computer-app <bundle-id>  Change saved apps (repeatable).
  --enable-review-gate, --disable-review-gate  Toggle stop-time review gate (always read-only, also in plan mode).`,
  review: `Usage: fugato review [options]
Read-only native review; no focus text. --help, -h exits without starting a review.
  --base <ref>  Base revision; --scope <auto|working-tree|branch>  Review target.
  --model, -m <model>  Model; --cwd, -C <dir>  Workspace; --json  JSON output.
  --effort <effort>  Reasoning effort; model and effort default to the saved worker defaults.
  --args-stdin  Read raw review arguments via a single-quoted heredoc (e.g. DUET_ARGS), without shell expansion.
  --wait, --background  Accepted routing hints; this helper stays in the foreground.`,
  "adversarial-review": `Usage: fugato adversarial-review [options] [focus text]
Read-only adversarial review. --help, -h shows help.
Unknown flags within 2 edits of a known option are rejected as likely typos;
other unknown flags remain focus text. Use -- for literal typo-like focus text.
  --base <ref>  Base revision; --scope <auto|working-tree|branch>  Review target.
  --model, -m <model>  Model; --cwd, -C <dir>  Workspace; --json  JSON output.
  --effort <effort>  Reasoning effort; model and effort default to the saved worker defaults.
  --args-stdin  Read raw review arguments via a single-quoted heredoc (e.g. DUET_ARGS), without shell expansion.
  --wait, --background  Accepted routing hints; this helper stays in the foreground.
  --  Treat remaining tokens, including help flags, as literal focus text.`,
  transfer: `Usage: fugato transfer [--source <claude-jsonl>] [--cwd <dir>] [--json]
Import a Claude transcript; source defaults to the current session transcript.
  --args-stdin  Read raw arguments from stdin without shell expansion (use a single-quoted heredoc).
  --cwd, -C  Workspace; --json  JSON output; --help, -h  Show help.`,
  status: `Usage: fugato status [worker|jobId|--thread <id>] [options]
Show session jobs or a selected worker/job/thread; --all includes other sessions.
Example: fugato status
  --wait  Wait for completion; --timeout-ms <ms>  Budget; --poll-interval-ms <ms>  Poll interval.
  --owner <id>  Renew that owner; omit for observation.
  --args-stdin  Read raw arguments from stdin without shell expansion (use a single-quoted heredoc).
  --cwd, -C <dir>  Workspace; --json  JSON output; --help, -h  Help.`,
  result: `Usage: fugato result <worker|jobId> [--details] [--cwd <dir>]
Read report v2 without starting a turn. Use when a completion notification lacks its report.
  --details  Full report: handles, settings, evidence, paths and recovery commands.
  --report  Report v2 (also the default); --json alone  Stored payload.
  --thread <id>  Latest tracked turn on that thread; jobId selects an older turn.
  --args-stdin  Read raw arguments from stdin without shell expansion (use a single-quoted heredoc).
  --cwd, -C <dir>  Workspace; --help, -h  Help.
Example: fugato result Ada --details`,
  wait: `Usage: fugato wait <worker|jobId> [options]
Resolve the owner and wait with direct output, renewing its lease. Never run two waits for one job.
Run in background Bash; the report arrives with the completion notification.
Only if the report is missing: fugato result <worker>.
Example: fugato wait Ada
  --owner <id>  Explicit owner; --after-question <id>  Wait past that question.
  --timeout-sec <s>  Budget (3600; max 3600); --quiet  Suppress progress.
  --details  Full report instead of report v2; --direct  Implied by fugato.
  --cwd, -C <dir>  Workspace; --help, -h  Help without attaching.
Direct conflicts: json, feed-limit, min-interval-sec. The compatibility companion's non-direct
wait also accepts --report, --json, --feed-limit <n> (60; 0 unlimited) and --min-interval-sec <s>.`,
  adopt: `Usage: fugato adopt <job-id> [--cwd <dir>] [--json]
Take ownership of an orphaned job; --json prints its new owner and wait command.
  --cwd, -C  Workspace; --help, -h  Show help without adopting.`,
  answer: `Usage: fugato answer <worker|jobId> --question '<questionId>' [options] <<'DUET_ANSWER'
Use the report's next command verbatim, or retain its displayed question ID explicitly.
Resolve the owner, submit stdin once, and wait on the same turn.
Run ONE background Bash call (run_in_background: true, timeout: 600000):
fugato answer Ada --question '<questionId>' <<'DUET_ANSWER'
<answer text>
DUET_ANSWER
Never pass answer text on the command line or start a second wait.
Replace <questionId> with the ID you saw. --question rejects a stale/answered ID.
A bare fugato answer <worker> answers whatever question is pending now, which may be newer
than the one you saw. Native SendMessage already pins the displayed question and is unaffected.
Computer Use approvals accept only an exact displayed option label, its number 1-4,
or call/once/task/always/deny/no. Answers are trimmed and case-insensitive; exact labels
allow a trailing period. Anything else denies, including yes, negations or qualified text.
Send only the choice, without explanation; native SendMessage uses the same rules.
A different owner or attached wait is refused without submitting.
  --owner <id>  Explicit owner; otherwise resolved.
  --question <id>  Pin the displayed question; omission selects the currently pending question.
  --timeout-sec <s>  Wait budget (3600; max 3600); --quiet  JSON line only; --direct  Implied.
  --cwd, -C <dir>  Workspace; --help, -h  Help without answering.
The report arrives with the completion notification; only if missing: fugato result <worker>.
The compatibility companion supports --json receipts without --direct.`,
  runtime: `Usage: fugato runtime <status|restart> [--cwd <dir>] [--json]
Inspect or retire this workspace's shared Codex runtime.
  status  Show the selected Codex binary, source, version and saved broker without starting a runtime.
  restart  Retire the broker only when idle; the next task starts a fresh broker.
Busy brokers refuse restart and report running workspace workers.
  --cwd, -C <dir>  Workspace; --json  JSON output; --help, -h  Help without contacting the broker.`,
  doctor: `Usage: fugato doctor [--json] [--offline] [--cwd <dir>]
Run strictly read-only readiness diagnostics across Codex, Antigravity, dispatch, plugins, config and state.
Creates, modifies and deletes no files; starts no broker or session; submits no model prompt.
  --offline  Skip network/auth probes (no ACP initialize or broker auth query); still runs local --version checks.
  --cwd, -C <dir>  Workspace; --json  Machine-readable JSON report; --help, -h  Help without running probes.
Exit 0 when no check fails (warnings allowed); exit 1 when any check fails.`,
  cancel: `Usage: fugato cancel [<worker|jobId> | --all] [--cwd <dir>] [--json]
Cancel the selected active job and report whether interruption was confirmed.
Example: fugato cancel Ada
Omit the target only when the session has one active job.
  --all  Cancel every active job of this Claude session in the workspace; cannot be combined with a target.
  --args-stdin  Read raw arguments from stdin without shell expansion (use a single-quoted heredoc).
  --cwd, -C <dir>  Workspace; --json  JSON confirmation; --help, -h  Help without cancelling.`,
  cleanup: `Usage: fugato cleanup [--dry-run] [--days <N>] [--json]
Remove eligible ended jobs, inactive runs, markers and unreferenced threads.
  --dry-run  Preview only; --days  Retention age; --json  JSON details; --help, -h  Show help without cleanup.`,
  ultra: `Usage: fugato ultra [on|off|status] [options]
Set or inspect ultra orchestration for this Claude session (default action: status).
  on replaces another active mode; off disables ultra only; status reports the active mode.
  --quick, --thorough  Scale for on (default auto); choose at most one.
  --max-workers <n|auto|unlimited>  Advisory concurrent-worker cap for on (1-64; fresh default auto).
  Auto follows native Ultracode: min(16, CPU count - 2) workers in flight, at least 1 (16 on an 18-core Mac).
  --max-workers raises or lowers concurrency; unlimited removes the cap. The cap never limits coverage; existing saved caps are retained.
  Twelve concurrent workers were measured on the shared runtime; larger fan-out for heavy or mutating work is not yet a measured guarantee.
  --for-command  With status, print a versioned task-only protocol Read instruction.
  --cwd, -C <dir>  Workspace; --session <id>  Override the Claude session id.
  --json  JSON output; --help, -h  Show help without changing mode.
Tasks run through /fugato:ultra <task>; /fugato:ultra-codex and fugato ultra-codex remain aliases. This CLI accepts controls only.`,
  "ultra-codex": `Usage: fugato ultra-codex [on|off|status] [options]
Alias for fugato ultra with identical controls, options and output semantics.
  on replaces another active mode; off disables ultra only; status reports the active mode.
  --quick, --thorough  Scale for on (default auto); choose at most one.
  --max-workers <n|auto|unlimited>  Advisory concurrent-worker cap for on (1-64; fresh default auto).
  --for-command  With status, print a versioned task-only protocol Read instruction.
  --cwd, -C <dir>  Workspace; --session <id>  Override the Claude session id.
  --json  JSON output; --help, -h  Show help without changing mode.
Tasks run through /fugato:ultra <task>; this legacy CLI name remains fully supported.`,
  pair: `Usage: fugato pair [on|off|status] [options]
Set or inspect pair orchestration for this Claude session (default action: status).
  on replaces another active mode; off disables pair only; status reports the active mode.
  Pair uses one primary Codex thread and at most two rework rounds; it has no mode options.
  --for-command  With status, print a versioned task-only protocol Read instruction.
  --cwd, -C <dir>  Workspace; --session <id>  Override the Claude session id.
  --json  JSON output; --help, -h  Show help without changing mode.
Tasks run through /fugato:pair <task>; this CLI accepts controls only.`,
  duel: `Usage: fugato duel [on|off|status] [options]
Set or inspect duel orchestration for this Claude session (default action: status).
  on replaces another active mode; off disables duel only; status reports the active mode.
  --rounds <n>  Total adversarial rounds for on, including the first (1-3; default 3).
  --for-command  With status, print a versioned task-only protocol Read instruction.
  --cwd, -C <dir>  Workspace; --session <id>  Override the Claude session id.
  --json  JSON output; --help, -h  Show help without changing mode.
Tasks run through /fugato:duel <task>; this CLI accepts controls only.`,
  roundtable: `Usage: fugato roundtable [on|off|status] [options]
Set or inspect roundtable orchestration for this Claude session (default action: status).
  on replaces another active mode; off disables roundtable only.
  --intensity light|standard|deep|full  Default intensity for on (fresh default standard).
  start --high-stakes  Use the high-stakes model for each seat without a per-room model.
  start --persona-model id=model[:effort]  Override one seat. Use id=vendor:v1@ or id=vendor:v1@high for a literal colon.
  --roles id,id  Unique persona ids for on; otherwise the chair recommends a roster.
  --for-command  With status, print a versioned task-only protocol Read instruction.
  --cwd, -C <dir>  Workspace; --session <id>  Override the Claude session id.
  --json  JSON output; --help, -h  Show help without changing mode.
Tasks run through /fugato:roundtable <task>. Room commands: start, status <roomId>, pause, resume, close.`,
  "task-worker": `Usage: fugato task-worker --job-id <id> [--cwd <dir>]
Internal detached worker entry point; --job-id selects a stored task.
  --cwd, -C  Workspace; --help, -h  Show help without starting a worker.`,
  "task-resume-candidate": `Usage: fugato task-resume-candidate [--backend <codex|antigravity>] [--cwd <dir>] [--json]
Find the latest resumable task in this session; --json prints its handles.
  --cwd, -C  Workspace; --help, -h  Show help.`
};

function usageFor(subcommand) {
  return Object.hasOwn(COMMAND_USAGE, subcommand) ? COMMAND_USAGE[subcommand] : null;
}

function printUsage(subcommand) {
  console.log(usageFor(subcommand) ?? [
    "Usage: fugato <subcommand> [options]",
    ...Object.values(COMMAND_USAGE).map(usage => `  ${usage.split("\n").find(line => line.startsWith("Usage: ")).slice("Usage: ".length)}`),
    'Run fugato <subcommand> --help (or -h) for flags and examples.',
    "fugato task: one owned job per background Bash call; report v2 arrives with the completion notification.",
    "All companion commands accept --session <id>, overriding CODEX_COMPANION_SESSION_ID.",
    "Help exits before starting anything. fugato task and answer read text only from stdin."
  ].join("\n"));
}

function outputResult(value, asJson) {
  if (asJson) {
    console.log(JSON.stringify(value, null, 2));
  } else {
    process.stdout.write(value);
  }
}

function outputCommandResult(payload, rendered, asJson) {
  outputResult(asJson ? payload : rendered, asJson);
}

function normalizeReasoningEffort(effort) {
  if (effort == null) {
    return null;
  }
  const normalized = String(effort).trim().toLowerCase();
  if (!normalized) {
    return null;
  }
  if (!isSupportedReasoningEffort(normalized)) {
    throw new Error(
      `Unsupported reasoning effort "${effort}". Use none, minimal, low, medium, high, xhigh, max, or an effort listed in Codex's isolated model cache.`
    );
  }
  return normalized;
}

function normalizeArgv(argv, argsStdin = false, config = {}) {
  const index = argsStdin ? argv.indexOf("--args-stdin") : -1;
  const separator = argv.indexOf("--");
  if (index >= 0 && (separator < 0 || index < separator)) {
    // Review preserves literal focus text; job commands parse every token.
    const split = argsStdin === "raw" ? splitRawArgumentString : splitReviewArgumentString;
    return [...argv.slice(0, index), ...split(readStdinIfPiped(), config), ...argv.slice(index + 1)];
  }
  return argv;
}

function parseCommandInput(argv, config = {}) {
  const rawArgsStdin = ["setup", "transfer", "status", "result", "cancel"].includes(process.argv[2]);
  const tokens = normalizeArgv(argv, rawArgsStdin ? "raw" : false);
  const separator = tokens.indexOf("--");
  if (rawArgsStdin && (separator < 0 ? tokens : tokens.slice(0, separator)).some(token => token === "--help" || token === "-h")) {
    printUsage(process.argv[2]);
    process.exit(0);
  }
  return parseSessionArgs(tokens, {
    rejectUnknown: true,
    ...config,
    valueOptions: [...(config.valueOptions ?? []), ...(config.internalValueOptions ?? [])],
    aliasMap: {
      ...COMMAND_ALIASES,
      ...(config.aliasMap ?? {})
    }
  });
}

function resolveCommandCwd(options = {}) {
  const cwd = options.cwd === undefined ? process.cwd() : path.resolve(process.cwd(), options.cwd);
  if (options.cwd !== undefined) {
    let directory = false;
    try { directory = fs.statSync(cwd).isDirectory(); } catch { /* Use the same cwd-specific diagnostic for inaccessible paths. */ }
    if (!directory) throw new Error(`--cwd must name an existing directory: ${JSON.stringify(options.cwd)}.`);
  }
  return cwd;
}

function validatePositionalArity(positionals, maximum, command) {
  if (positionals.length > maximum) {
    throw new Error(`${command} accepts ${maximum === 0 ? "no" : `at most ${maximum}`} positional argument${maximum === 1 ? "" : "s"}.`);
  }
}

function resolveCommandWorkspace(options = {}) {
  return resolveWorkspaceRoot(resolveCommandCwd(options));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function shorten(text, limit = 96) {
  const normalized = String(text ?? "").trim().replace(/\s+/g, " ");
  if (!normalized) {
    return "";
  }
  if (normalized.length <= limit) {
    return normalized;
  }
  return `${normalized.slice(0, limit - 3)}...`;
}

function firstMeaningfulLine(text, fallback) {
  const line = String(text ?? "")
    .split(/\r?\n/)
    .map((value) => value.trim())
    .find(Boolean);
  return line ?? fallback;
}

async function buildSetupReport(cwd, actionsTaken = []) {
  requireSafetyPreferences();
  const SETUP_READINESS_TIMEOUT_MS = 45000, TOOL_VERSION_TIMEOUT_MS = 10000;
  const deadline = Date.now() + SETUP_READINESS_TIMEOUT_MS;
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const nodeStatus = binaryAvailable("node", ["--version"], { cwd, timeoutMs: TOOL_VERSION_TIMEOUT_MS });
  const npmStatus = binaryAvailable("npm", ["--version"], { cwd, timeoutMs: TOOL_VERSION_TIMEOUT_MS });
  const codexStatus = getCodexAvailability(cwd, { deadline });
  Object.assign(codexStatus, codexRuntimeDiagnostic(cwd, codexStatus, process.env, { deadline }));
  const authStatus = await getCodexAuthStatus(cwd, { deadline, availability: codexStatus });
  const config = getConfig(workspaceRoot);
  const canAccess = (file, mode) => {
    try { fs.accessSync(file, mode); return fs.statSync(file).isFile(); } catch { return false; }
  };
  const bundledDuet = path.join(ROOT_DIR, "bin", "fugato");
  const pathDuet = executableOnPath("fugato");
  const duetPath = pathDuet && canAccess(bundledDuet, fs.constants.X_OK) && fs.realpathSync(pathDuet) === fs.realpathSync(bundledDuet) ? pathDuet : bundledDuet;
  const companionPath = process.env.CODEX_COMPANION || null;
  const invocation = {
    duet: { available: nodeStatus.available && canAccess(duetPath, fs.constants.X_OK), path: duetPath },
    companionEnv: { set: Boolean(companionPath), path: companionPath }
  };
  const companionAvailable = nodeStatus.available && companionPath && canAccess(companionPath, fs.constants.R_OK);

  const nextSteps = [];
  if (!codexStatus.available) {
    const guidance = !npmStatus.available && codexStatus.guidance?.includes("npm install -g @openai/codex")
      ? `${codexStatus.guidance} Node.js/npm is required for this install route; install Node.js with npm first.`
      : codexStatus.guidance;
    nextSteps.push(guidance);
  }
  if (codexStatus.warning) nextSteps.push(codexStatus.warning.message);
  const quote = value => `'${String(value).replace(/'/g, `'"'"'`)}'`;
  nextSteps.push(`Invocation: fugato ${invocation.duet.available ? `works at ${duetPath}` : "is unavailable"}; CODEX_COMPANION ${companionAvailable ? "works" : companionPath ? "points to an unreadable file" : "is unset"}.`);
  if (invocation.duet.available) nextSteps.push(`Use: ${duetPath === pathDuet ? "fugato" : quote(duetPath)} task --cwd ${quote(workspaceRoot)} <<'BRIEF'\n<brief>\nBRIEF`);
  if (authStatus.status === "unreachable") {
    nextSteps.push(UNREACHABLE_GUIDANCE);
  } else if (authStatus.status === "unknown") {
    nextSteps.push("Inspect the reported runtime error and rerun setup --json; authentication is unknown.");
  } else if (codexStatus.available && authStatus.status === "unauthenticated") {
    nextSteps.push(`Run \`${isolatedCodexCommand(["login"])}\` in a terminal. Inside Claude Code, run it with a leading \`!\`.`);
    nextSteps.push(`If browser login is blocked, retry with \`${isolatedCodexCommand(["login", "--device-auth"])}\` (inside Claude Code, add a leading \`!\`).`);
  }
  if (!config.stopReviewGate) {
    nextSteps.push("Optional: run `/fugato:setup --enable-review-gate` to require a fresh review before stop.");
  }

  return {
    ready: Boolean(nodeStatus.available && codexStatus.available && authStatus.loggedIn && (invocation.duet.available || companionAvailable)),
    invocation,
    node: nodeStatus,
    npm: npmStatus,
    codex: codexStatus,
    auth: authStatus,
    tools: getToolAvailability(),
    sessionRuntime: getSessionRuntimeStatus(process.env, workspaceRoot),
    reviewGateEnabled: Boolean(config.stopReviewGate),
    defaultSandbox: defaultSandboxSetup().defaultSandbox,
    defaultMode: defaultModeSetup().defaultMode,
    dispatch: dispatchPreference(),
    ...contextSetup(),
    permissionMapping: permissionMappingSetup().permissionMapping,
    permissionMappingLimits: PERMISSION_LIMITS,
    ...workerDefaultsSetup(),
    roles: effectiveRoleTable({ cwd }),
    personaModels: personaModelsSetup().personaModels,
    ...budgetDefaultsSetup(),
    browserOrigins: browserOriginSetup(),
    computerUse: computerUseSummary(),
    projectDocs: projectDocsSummary(),
    actionsTaken,
    nextSteps
  };
}

// Setup's summary must stay read-only: report the state without running the mirror.
function computerUseSummary() {
  try { return computerUseSetup({ dryRun: true }); }
  catch (error) { return { error: error.message }; }
}
function projectDocsSummary() {
  try { return projectDocsSetup({ dryRun: true }); }
  catch (error) { return { error: error.message }; }
}

async function handleModels(argv) {
  const { options, positionals } = parseCommandInput(argv, { valueOptions: ["backend", "cwd"], booleanOptions: ["json", "all"] });
  if (positionals.length) throw new Error("Usage: fugato models [--backend codex|antigravity] [--cwd <dir>] [--json] [--all]");
  const cwd = resolveCommandCwd(options);
  const roles = effectiveRoleTable({ cwd });
  if (normalizeBackend(options.backend) === "antigravity") {
    const catalog = await listAntigravityModels(cwd);
    const report = { backend: "antigravity", source: "antigravity-acp", models: catalog.data.map(model => ({
      slug: model.model ?? model.id, displayName: model.displayName, isDefault: Boolean(model.isDefault),
      isFugatoDefault: model.model === ANTIGRAVITY_DEFAULT_MODEL,
      efforts: model.supportedReasoningEfforts?.map(value => value.reasoningEffort) ?? [], defaultEffort: model.defaultReasoningEffort ?? null
    })), configOptions: catalog.configOptions, roles };
    const rows = report.models.map(model => [model.slug, model.displayName,
      [model.isDefault && "current", model.isFugatoDefault && "Fugato default"].filter(Boolean).join(", "), model.efforts.join(", ")].map(escapeDiagnosticControls).join(" | "));
    outputCommandResult(report, ["Google models from Antigravity ACP", "ID | Name | Selection | Thinking options for the current model", ...rows,
      "Model and thinking values come from the server. Changing models can change the available thinking options.", "", renderRoleTable(roles)].join("\n"), options.json);
    return;
  }
  const catalog = await listModels({ all: Boolean(options.all), cwd });
  const defaults = workerDefaultsSetup();
  const tiers = { strong: defaults.defaultModel, effort: defaults.defaultEffort, routine: defaults.ultraRoutineModel };
  const models = catalog.models.map(model => ({ ...model, inUse: [
    ...(model.slug === tiers.strong.value ? ["default"] : []),
    ...(model.slug === tiers.routine.value ? ["ultra-routine"] : [])
  ] }));
  const report = { ...catalog, models, tiers, roles };
  outputCommandResult(report, renderModels(report) + "\n" + renderRoleTable(roles), options.json);
}

async function handleSetup(argv) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["backend", "cwd", "cua-template", "chatgpt-resources", "transport", "profile", "default-sandbox", "default-mode", "permission-mapping", "dispatch", "default-model", "default-effort", "ultra-routine-model", "browser-approval", "computer-use-approval", "project-docs", "agent-memory", "max-concurrent", "default-max-minutes", "default-max-tokens"],
    repeatableOptions: ["allow-browser-origin", "revoke-browser-origin", "allow-computer-app", "revoke-computer-app", "persona-model", "role-model"],
    booleanOptions: ["json", "enable-review-gate", "disable-review-gate", "sync-tools", "dry-run", "list-browser-origins", "list-computer-apps", "replace-cua"]
  });
  validatePositionalArity(positionals, 0, "setup");
  const cwd = resolveCommandCwd(options);
  const outputChange = (report, roles = effectiveRoleTable({ cwd }), text = JSON.stringify(report, null, 2)) => {
    outputCommandResult({ ...report, roles }, `${text}\n\n${renderRoleTable(roles)}`, options.json);
  };
  if (normalizeBackend(options.backend) === "antigravity") {
    if (Object.keys(options).some(key => !["backend", "cwd", "session", "json"].includes(key))) {
      throw new Error("Antigravity setup accepts only --backend antigravity, --cwd and --json. Authenticate with agy acp --login.");
    }
    const catalog = await listAntigravityModels(cwd);
    const report = { backend: "antigravity", ready: true, models: catalog.data.map(model => model.model ?? model.id),
      detail: "Antigravity ACP initialized and created a session with the current CLI credentials. No model prompt was submitted." };
    outputChange(report, undefined, `${report.detail}\nAvailable models: ${report.models.map(escapeDiagnosticControls).join(", ")}`);
    return;
  }
  const computerUseFlags = options["computer-use-approval"] !== undefined || options["allow-computer-app"] || options["revoke-computer-app"] || options["list-computer-apps"];

  if (options["enable-review-gate"] && options["disable-review-gate"]) {
    throw new Error("Choose either --enable-review-gate or --disable-review-gate.");
  }

  const workspaceRoot = resolveCommandWorkspace(options);
  const actionsTaken = [];
  if (options["role-model"] !== undefined) {
    if (Object.keys(options).some(key => !["role-model", "cwd", "session", "json", "dry-run"].includes(key))) throw new Error("Run --role-model separately from other setup changes.");
    const { table, ...report } = roleModelsSetup({ models: options["role-model"], cwd, dryRun: Boolean(options["dry-run"]) });
    outputChange(report, table);
    return;
  }
  if (options["persona-model"] !== undefined) {
    if (Object.keys(options).some(key => !["persona-model", "cwd", "session", "json", "dry-run"].includes(key))) throw new Error("Run --persona-model separately from other setup changes.");
    const report = personaModelsSetup({ models: options["persona-model"], dryRun: Boolean(options["dry-run"]) });
    outputChange(report);
    return;
  }
  if (options["default-max-minutes"] !== undefined || options["default-max-tokens"] !== undefined) {
    if (Object.keys(options).some(key => !["default-max-minutes", "default-max-tokens", "cwd", "session", "json", "dry-run"].includes(key))) throw new Error("Run budget defaults separately from other setup changes.");
    const report = budgetDefaultsSetup({ maxMinutes: options["default-max-minutes"], maxTokens: options["default-max-tokens"], dryRun: Boolean(options["dry-run"]) });
    outputChange(report);
    return;
  }
  for (const key of ["cua-template", "chatgpt-resources", "profile", "replace-cua"]) {
    if (options[key] !== undefined && !options["sync-tools"]) throw new Error(`--${key} requires --sync-tools.`);
  }
  if (options["permission-mapping"] !== undefined) {
    if (Object.keys(options).some(key => !["permission-mapping", "cwd", "session", "json", "dry-run"].includes(key))) throw new Error("Run --permission-mapping separately from other setup changes.");
    const report = { ...permissionMappingSetup({ mode: options["permission-mapping"], dryRun: Boolean(options["dry-run"]) }), permissionMappingLimits: PERMISSION_LIMITS };
    outputChange(report);
    return;
  }
  if (options["agent-memory"] !== undefined || options["max-concurrent"] !== undefined) {
    if (Object.keys(options).some(key => !["agent-memory", "max-concurrent", "cwd", "session", "json", "dry-run"].includes(key))) throw new Error("Run context/concurrency setup separately from other setup changes.");
    const report = contextSetup({ agentMemory: options["agent-memory"], maxConcurrent: options["max-concurrent"], dryRun: Boolean(options["dry-run"]) });
    outputChange(report);
    return;
  }
  if (options.dispatch !== undefined) {
    if (Object.keys(options).some(key => !["dispatch", "cwd", "session", "json", "dry-run"].includes(key))) throw new Error("Run --dispatch separately from other setup changes.");
    const report = dispatchSetup({ route: options.dispatch, dryRun: Boolean(options["dry-run"]) });
    outputChange(report);
    return;
  }
  if (["default-model", "default-effort", "ultra-routine-model"].some(key => options[key] !== undefined)) {
    if (options["default-mode"] !== undefined || options["default-sandbox"] !== undefined || options["sync-tools"] || options.transport !== undefined || options["browser-approval"] !== undefined || options["allow-browser-origin"] || options["revoke-browser-origin"] || options["list-browser-origins"] || computerUseFlags || options["project-docs"] !== undefined || options["enable-review-gate"] || options["disable-review-gate"]) throw new Error("Run --default-model, --default-effort and --ultra-routine-model separately from other setup changes.");
    const { table, ...report } = workerDefaultsSetup({ defaultModel: options["default-model"], defaultEffort: options["default-effort"], ultraRoutineModel: options["ultra-routine-model"], cwd, dryRun: Boolean(options["dry-run"]) });
    outputChange(report, table);
    return;
  }
  if (options["default-mode"] !== undefined) {
    if (options["default-sandbox"] !== undefined || options["sync-tools"] || options.transport !== undefined || options["browser-approval"] !== undefined || options["allow-browser-origin"] || options["revoke-browser-origin"] || options["list-browser-origins"] || computerUseFlags || options["project-docs"] !== undefined || options["enable-review-gate"] || options["disable-review-gate"]) throw new Error("Run --default-mode separately from other setup changes.");
    const report = defaultModeSetup({ mode: options["default-mode"], dryRun: Boolean(options["dry-run"]) });
    outputChange(report);
    return;
  }
  if (options["default-sandbox"] !== undefined) {
    if (options["sync-tools"] || options.transport !== undefined || options["browser-approval"] !== undefined || options["allow-browser-origin"] || options["revoke-browser-origin"] || options["list-browser-origins"] || computerUseFlags || options["project-docs"] !== undefined || options["enable-review-gate"] || options["disable-review-gate"]) throw new Error("Run --default-sandbox separately from other setup changes.");
    const report = defaultSandboxSetup({ mode: options["default-sandbox"], dryRun: Boolean(options["dry-run"]) });
    outputChange(report);
    return;
  }
  if (options["project-docs"] !== undefined) {
    if (options["sync-tools"] || options.transport !== undefined || options["browser-approval"] !== undefined || options["allow-browser-origin"] || options["revoke-browser-origin"] || options["list-browser-origins"] || computerUseFlags || options["enable-review-gate"] || options["disable-review-gate"]) throw new Error("Run --project-docs separately from other setup changes.");
    const report = { projectDocs: projectDocsSetup({ mode: options["project-docs"], dryRun: Boolean(options["dry-run"]) }) };
    outputChange(report);
    return;
  }
  if (computerUseFlags) {
    if (options["sync-tools"] || options["enable-review-gate"] || options["disable-review-gate"] || options.transport !== undefined || options["browser-approval"] !== undefined || options["allow-browser-origin"] || options["revoke-browser-origin"] || options["list-browser-origins"]) throw new Error("Run Computer Use app setup separately from other setup changes.");
    // Validate every bundle id before any file write; --list-computer-apps alone is a dry run.
    const allow = normalizeBundleIds(options["allow-computer-app"] ?? []), revoke = normalizeBundleIds(options["revoke-computer-app"] ?? []);
    const listOnly = options["list-computer-apps"] && !allow.length && !revoke.length && options["computer-use-approval"] === undefined;
    const report = { computerUse: computerUseSetup({ allow, revoke, approval: options["computer-use-approval"], dryRun: Boolean(options["dry-run"]) || listOnly }) };
    outputChange(report);
    return;
  }
  if (options.transport !== undefined || options["browser-approval"] !== undefined || options["allow-browser-origin"] || options["revoke-browser-origin"] || options["list-browser-origins"]) {
    if (options["sync-tools"] || options["enable-review-gate"] || options["disable-review-gate"]) throw new Error("Run transport/browser setup separately from tool sync and review-gate changes.");
    // Validate every supplied origin before any file write.
    const allow = normalizeBrowserOrigins(options["allow-browser-origin"] ?? []), revoke = normalizeBrowserOrigins(options["revoke-browser-origin"] ?? []);
    if (options.transport !== undefined && (allow.length || revoke.length || options["list-browser-origins"] || options["browser-approval"] !== undefined)) throw new Error("Run transport and browser-origin setup separately.");
    const report = options.transport !== undefined ? { transport: transportSetup({ mode: options.transport, dryRun: Boolean(options["dry-run"]) }) }
      : { browserOrigins: browserOriginSetup({ allow, revoke, approval: options["browser-approval"], dryRun: Boolean(options["dry-run"]) }) };
    outputChange(report);
    return;
  }
  if (options["dry-run"] && !options["sync-tools"]) throw new Error("--dry-run requires --sync-tools.");
  for (const key of ["cua-template", "chatgpt-resources"]) {
    if (options[key] !== undefined) {
      if (!options["sync-tools"]) throw new Error(`--${key} requires --sync-tools.`);
      if (!path.isAbsolute(options[key]) || !options[key].trim()) throw new Error(`--${key} requires an absolute path.`);
    }
  }
  if (options["dry-run"] && (options["enable-review-gate"] || options["disable-review-gate"])) throw new Error("Do not combine --dry-run with review-gate changes.");
  const toolSync = options["sync-tools"] ? syncToolConfig({ dryRun: Boolean(options["dry-run"]), cuaTemplate: options["cua-template"], chatgptResources: options["chatgpt-resources"], profile: options.profile, replaceCua: Boolean(options["replace-cua"]) }) : null;
  // An offline dry run must not start Codex, create its home or refresh auth.
  if (options["dry-run"]) {
    outputChange({ toolSync }, undefined, JSON.stringify(toolSync, null, 2));
    return;
  }

  if (options["enable-review-gate"]) {
    setConfig(workspaceRoot, "stopReviewGate", true);
    actionsTaken.push(`Enabled the stop-time review gate for ${workspaceRoot}.`);
  } else if (options["disable-review-gate"]) {
    setConfig(workspaceRoot, "stopReviewGate", false);
    actionsTaken.push(`Disabled the stop-time review gate for ${workspaceRoot}.`);
  }

  const finalReport = await buildSetupReport(cwd, actionsTaken);
  if (toolSync) {
    finalReport.toolSync = toolSync;
    finalReport.actionsTaken.push(`Tool sync: ${toolSync.added.length} added, ${toolSync.present.length} already present, ${toolSync.skipped.length} skipped.${toolSync.backup ? ` Backup: ${toolSync.backup}` : ""}`);
    finalReport.actionsTaken.push(`CUA surfaces: ${toolSync.surfaces.join(", ") || "none"}; backends: ${toolSync.backends.join(", ") || "none"}.`);
    if (toolSync.changed) finalReport.nextSteps.push("Restart the Claude session/shared Codex runtime to load synced tools.");
  }
  outputResult(options.json ? finalReport : `${renderSetupReport(finalReport)}Default mode: ${finalReport.defaultMode}.\nDispatch route: ${finalReport.dispatch}.\nRoleless default model: ${finalReport.defaultModel.value}/${finalReport.defaultEffort.value} (worker roles are listed above).\nSelected Codex: ${finalReport.codex.executable} (source: ${finalReport.codex.source}).\n`, options.json);
}

function buildAdversarialReviewPrompt(context, focusText) {
  const template = loadPromptTemplate(ROOT_DIR, "adversarial-review");
  return interpolateTemplate(template, {
    REVIEW_KIND: "Adversarial Review",
    TARGET_LABEL: context.target.label,
    USER_FOCUS: focusText || "No extra focus provided.",
    REVIEW_COLLECTION_GUIDANCE: context.collectionGuidance,
    REVIEW_INPUT: context.content
  });
}

function ensureCodexAvailable(cwd) {
  const availability = getCodexAvailability(cwd);
  if (!availability.available) {
    throw new Error(codexRuntimeDiagnostic(cwd, availability).guidance);
  }
  return availability;
}

// Keep the probe local to this dispatch. A changed pin, executable, working
// directory or environment requires the runner's own availability check.
function taskProbeIdentity(cwd) {
  try { return { cwd, binary: resolveCodexRuntimeIdentity(), env: { ...process.env } }; }
  catch { return null; }
}

function buildNativeReviewTarget(target) {
  if (target.mode === "working-tree") {
    return { type: "uncommittedChanges" };
  }

  if (target.mode === "branch") {
    // The verified, fully qualified ref keeps a same-named tag from changing the range.
    return { type: "baseBranch", branch: target.qualifiedBaseRef ?? target.baseRef };
  }

  return null;
}

function validateNativeReviewRequest(target, focusText) {
  if (focusText.trim()) {
    throw new Error(
      `\`/fugato:review\` now maps directly to the built-in reviewer and does not support custom focus text. Retry with \`/fugato:adversarial-review ${focusText.trim()}\` for focused review instructions.`
    );
  }

  const nativeTarget = buildNativeReviewTarget(target);
  if (!nativeTarget) {
    throw new Error("This `/fugato:review` target is not supported by the built-in reviewer. Retry with `/fugato:adversarial-review` for custom targeting.");
  }

  return nativeTarget;
}

function renderStatusPayload(report, asJson, options = {}) {
  return asJson ? report : renderStatusReport(report, options);
}

function isActiveJobStatus(status) {
  return status === "queued" || status === "running";
}

function getCurrentClaudeSessionId() {
  return process.env[SESSION_ID_ENV] ?? null;
}

function filterJobsForCurrentClaudeSession(jobs) {
  const sessionId = getCurrentClaudeSessionId();
  if (!sessionId) {
    return jobs;
  }
  return jobs.filter((job) => (job.sessionId === undefined ? job.ownerId : job.sessionId) === sessionId);
}

function findLatestResumableTaskJob(workspaceRoot, candidates, jobs) {
  const checked = new Set();
  for (const job of sortJobsNewestFirst(candidates, { byDispatch: true })) {
    if (job.jobClass !== "task" || job.title === "Codex Stop Gate Review" || !job.threadId || ACTIVE.has(job.status)) continue;
    const stored = readStoredJob(workspaceRoot, job.id) ?? job;
    if ([stored.turnResolution, stored.result?.turnStatus, stored.recovery?.turnStatus].includes("notStarted")) continue;
    if (checked.has(job.threadId)) continue;
    checked.add(job.threadId);
    const inventory = admissionInventory(workspaceRoot, jobs, job.threadId, jobBackend(job));
    if (!inventory.complete) continue;
    for (const [index, other] of inventory.jobs.entries()) {
      const root = other.workspaceRoot ?? workspaceRoot;
      const current = restoreMissingTaskRecord(root, other);
      if (needsAcpRecovery(current)) reconcileAcpTurn(root, current, () => true);
      inventory.jobs[index] = readStoredJob(root, other.id) ?? current;
    }
    if (!threadBlocker(workspaceRoot, inventory.jobs, null, null)) return stored;
  }
  return null;
}

async function waitForSingleJobSnapshot(cwd, reference, options = {}) {
  const { timeoutMs, deadline } = options;
  const pollIntervalMs = Math.max(100, Number(options.pollIntervalMs) || DEFAULT_STATUS_POLL_INTERVAL_MS);
  let snapshot = await refreshJobSnapshot(cwd, reference);

  while (isActiveJobStatus(snapshot.job.status) && !ownershipNotice(snapshot.job, options.owner) && Date.now() < deadline) {
    await sleep(Math.min(pollIntervalMs, Math.max(0, deadline - Date.now())));
    snapshot = await refreshJobSnapshot(cwd, reference);
  }

  return {
    ...snapshot,
    waitTimedOut: isActiveJobStatus(snapshot.job.status),
    timeoutMs
  };
}

async function resolveLatestTrackedTaskThread(cwd, options = {}) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const sessionId = getCurrentClaudeSessionId();
  const backend = normalizeBackend(options.backend);
  const workspaceJobs = sortJobsNewestFirst(listJobs(workspaceRoot));
  const jobs = workspaceJobs.filter((job) => job.id !== options.excludeJobId && job.title !== "Codex Stop Gate Review"
    && jobBackend(job) === backend);
  const visibleJobs = filterJobsForCurrentClaudeSession(jobs);
  for (const [index, job] of visibleJobs.entries()) {
    if (!ACTIVE.has(job.status)) continue;
    const stored = restoreMissingTaskRecord(workspaceRoot, job);
    if (needsAcpRecovery(stored)) await reconcileLostTurn(workspaceRoot, stored);
    visibleJobs[index] = readStoredJob(workspaceRoot, job.id) ?? stored;
  }
  const activeTask = visibleJobs.find((job) => job.jobClass === "task" && (job.status === "queued" || job.status === "running"));
  if (activeTask) {
    throw new Error(`Task ${activeTask.id} is still running. Use /fugato:status before continuing it.`);
  }

  const trackedTask = findLatestResumableTaskJob(workspaceRoot, visibleJobs, jobs);
  if (trackedTask) {
    return { id: trackedTask.threadId };
  }

  if (sessionId || backend === "antigravity") {
    return null;
  }

  const thread = await findLatestTaskThread(workspaceRoot);
  const gateThreadName = buildPersistentTaskThreadName(`<task>\n${STOP_REVIEW_TASK_MARKER}`);
  return thread?.name === gateThreadName || workspaceJobs.some(job => job.title === "Codex Stop Gate Review" && job.threadId === thread?.id) ? null : thread;
}

async function executeReviewRun(request) {
  request = { ...request, cwd: ensureGitRepository(request.cwd) };
  ensureCodexAvailable(request.cwd);

  const target = request.target;
  const focusText = request.focusText?.trim() ?? "";
  const reviewName = request.reviewName ?? "Review";
  if (reviewName === "Review") {
    const reviewTarget = validateNativeReviewRequest(target, focusText);
    const result = await runAppServerReview(request.cwd, {
      jobId: request.jobId,
      target: reviewTarget,
      model: request.model,
      effort: request.effort,
      onProgress: request.onProgress,
      signal: request.signal
    });
    const validationError = result.status === 0 && !result.reviewText?.trim() ? "Native review returned empty output." : null;
    const exitStatus = result.status || (validationError ? 1 : 0);
    const failureMessage = validationError ?? (result.status !== 0
      ? result.error?.message || result.turn?.error?.message || result.stderr?.trim() || "No failure details were returned."
      : null);
    const summary = failureMessage
      ? `${reviewName} failed: ${firstMeaningfulLine(failureMessage)}`
      : firstMeaningfulLine(result.reviewText, `${reviewName} completed.`);
    const stderr = [result.stderr, failureMessage].filter(Boolean).filter((value, index, values) => values.indexOf(value) === index).join("\n");
    const payload = {
      review: reviewName,
      target,
      threadId: result.threadId,
      sourceThreadId: result.sourceThreadId,
      turnEnded: Boolean(result.turnEnded),
      status: exitStatus,
      ...(validationError ? { errorCode: "review_output_invalid", validationError } : {}),
      ...(failureMessage ? { error: failureMessage, rawOutput: [`${reviewName} failed: ${failureMessage}`, result.reviewText].filter(Boolean).join("\n\n") } : {}),
      codex: {
        status: result.status,
        stderr,
        stdout: result.reviewText,
        reasoning: result.reasoningSummary
      }
    };
    const rendered = renderNativeReviewResult(
      {
        status: exitStatus,
        stdout: result.reviewText,
        stderr
      },
      { reviewLabel: reviewName, targetLabel: target.label, reasoningSummary: result.reasoningSummary }
    );

    return {
      exitStatus,
      threadId: result.threadId,
      turnId: result.turnId,
      payload,
      rendered,
      summary,
      jobTitle: `Codex ${reviewName}`,
      jobClass: "review",
      targetLabel: target.label
    };
  }

  const context = collectReviewContext(request.cwd, target);
  const prompt = buildAdversarialReviewPrompt(context, focusText);
  const result = await runAppServerTurn(context.repoRoot, {
    jobId: request.jobId,
    prompt,
    model: request.model,
    effort: request.effort,
    sandbox: "read-only",
    outputSchema: readOutputSchema(REVIEW_SCHEMA),
    onProgress: request.onProgress,
    signal: request.signal
  });
  const parsed = parseStructuredOutput(result.finalMessage, {
    status: result.status,
    failureMessage: result.error?.message ?? result.stderr
  });
  const validationError = parsed.parseError || validateReviewResultShape(parsed.parsed);
  const outputInvalid = result.status === 0 && Boolean(validationError);
  const exitStatus = result.status || (outputInvalid ? 1 : 0);
  const payload = {
    review: reviewName,
    target,
    threadId: result.threadId,
    turnEnded: Boolean(result.turnEnded),
    status: exitStatus,
    ...(outputInvalid ? { errorCode: "review_output_invalid", error: validationError } : {}),
    validationError,
    context: {
      repoRoot: context.repoRoot,
      branch: context.branch,
      summary: context.summary
    },
    codex: {
      status: result.status,
      stderr: result.stderr,
      stdout: result.finalMessage,
      reasoning: result.reasoningSummary
    },
    result: parsed.parsed,
    rawOutput: parsed.rawOutput,
    parseError: parsed.parseError,
    reasoningSummary: result.reasoningSummary
  };

  return {
    exitStatus,
    threadId: result.threadId,
    turnId: result.turnId,
    payload,
    rendered: renderReviewResult(parsed, {
      reviewLabel: reviewName,
      targetLabel: context.target.label,
      reasoningSummary: result.reasoningSummary
    }),
    summary: outputInvalid ? `${reviewName} failed: ${validationError}` : parsed.parsed?.summary ?? parsed.parseError ?? firstMeaningfulLine(result.finalMessage, `${reviewName} finished.`),
    jobTitle: `Codex ${reviewName}`,
    jobClass: "review",
    targetLabel: context.target.label
  };
}


function taskBrief(request) {
  const prompt = request.report ? `${request.prompt || DEFAULT_CONTINUE_PROMPT}\n\n${loadPromptTemplate(ROOT_DIR, "worker-task")}` : request.prompt;
  return prompt?.trim() || (request.threadId || request.resumeLast ? DEFAULT_CONTINUE_PROMPT : "");
}

function admissionInventory(workspaceRoot, jobs, threadId, backend) {
  const local = jobs.filter(job => job.threadId === threadId && jobBackend(job) === backend);
  if (backend !== "antigravity") return { jobs: local, complete: true };
  // ACP session handles span workspaces. A crashed wrapper can leave a
  // submitted prompt alive after its PID-based session lock is reclaimed.
  const inventory = recordedThreadJobs(threadId, backend);
  const foreign = inventory.jobs.filter(job => job.workspaceRoot !== workspaceRoot);
  return { jobs: local.concat(foreign), complete: inventory.complete };
}

function threadBlocker(workspaceRoot, jobs, jobId, current) {
  const order = (a, b) => String(a.createdAt ?? "").localeCompare(String(b.createdAt ?? "")) || a.id.localeCompare(b.id);
  const candidates = jobs.filter(job => job.id !== jobId)
    .map(job => job.workspaceRoot && job.workspaceRoot !== workspaceRoot ? job : readStoredJob(workspaceRoot, job.id) ?? job)
    .filter(job => (job.status !== "blocked" || job.result?.inferredCompletion === true) && (ACTIVE.has(job.status) || ((job.turnId || job.turnSubmission || job.status === "failed") && unresolvedTask(job))));
  // Prefer the actual turn over queued follow-ups that will themselves be
  // refused. With no turn yet, the oldest reservation wins admission.
  return candidates.filter(job => job.turnId || job.turnSubmission || job.status === "failed").sort(order)[0]
    ?? candidates.filter(job => !current || order(job, current) < 0).sort(order)[0];
}

function threadBusyExecution(workspaceRoot, threadId, predecessor, request, taskMetadata) {
  const root = predecessor?.workspaceRoot ?? workspaceRoot;
  const blocker = predecessor ? threadBusyBlocker(root, readStoredJob(root, predecessor.id) ?? predecessor)
    : { code: "thread_busy", message: `Ownership of Antigravity session ${threadId} is unknown because its cross-workspace job inventory is incomplete.` };
  // Preserve the foreground CLI's stderr diagnostic alongside its typed result.
  if (!request.detached) process.stderr.write(`${blocker.message}\n`);
  return buildTaskExecution({ status: 0, threadId, turnId: null, finalMessage: blocker.message, blockers: [blocker] }, request, taskMetadata, workspaceRoot);
}

function threadBusyBlocker(workspaceRoot, stored) {
  const quote = value => `'${String(value).replace(/'/g, `'"'"'`)}'`;
  // Observation must not attach another wait to an existing owner's lease.
  const recoveryCommand = `node ${quote(fileURLToPath(import.meta.url))} status ${quote(stored.id)} --cwd ${quote(workspaceRoot)} --json`;
  const condition = ACTIVE.has(stored.status) ? "is already running" : "has an unresolved turn";
  const cancelCommand = ACTIVE.has(stored.status) || unresolvedTask(stored)
    ? `node ${quote(path.join(ROOT_DIR, "bin", "fugato"))} cancel ${quote(stored.id)} --cwd ${quote(workspaceRoot)} --json` : null;
  const ownerReport = directReport(progressSnapshot(stored), stored);
  const blocker = { code: "thread_busy", predecessorJobId: stored.id, predecessorStatus: stored.status,
    message: isAntigravityJob(stored)
      ? `Antigravity session ${stored.threadId} ${condition} in task ${stored.id}. Check that task with recoveryCommand or stop its ACP process with cancelCommand.`
      : `Codex thread ${stored.threadId} ${condition} in task ${stored.id}. ${cancelCommand ? "Use recoveryCommand to check it, or cancelCommand to interrupt that exact turn and confirm it stopped." : "Resolve that predecessor with the recovery command before continuing."}`,
    recoveryCommand, ...(cancelCommand ? { cancelCommand } : {}),
    ...(ownerReport.status === "needs_answer" && ownerReport.question?.id
      ? { question: ownerReport.question, answerCommand: ownerReport.next } : {}) };
  return blocker;
}

// The runtime trims the whole prompt; trim the brief itself so the preamble
// does not change what the worker reads. An empty brief keeps its default.
const withGitContext = (context, brief) => brief.trim() && context ? context + brief.trim() : brief;

function taskApprovalPolicy(backend, detached, permissionPolicy) {
  // Only an owned (detached/--follow) job has a parent polling for questions, so
  // only there can a Computer Use request be forwarded; a plain foreground run
  // keeps "never" and such a request fails closed at once.
  return backend === "antigravity" ? detached ? "antigravity+ask-parent" : "antigravity+deny-requests"
    : permissionPolicy ? (detached ? permissionPolicy.approvalPolicy : "never") : detached ? FORWARDED_APPROVALS_LABEL : "never";
}

export function turnSettings(sandbox, permissionPolicy, turnSandbox) {
  if (turnSandbox !== undefined && !SANDBOX_MODES.includes(turnSandbox)) {
    throw new Error("--turn-sandbox must be read-only, workspace-write, or danger-full-access.");
  }
  if (turnSandbox !== undefined && SANDBOX_MODES.indexOf(turnSandbox) < SANDBOX_MODES.indexOf(sandbox)) {
    sandbox = turnSandbox;
    if (permissionPolicy) permissionPolicy = { ...permissionPolicy, sandbox,
      ...(sandbox === "read-only" ? { approvalPolicy: "never", forwardActions: false } : {}) };
  }
  return { sandbox, permissionPolicy };
}

async function executeTaskRun(request) {
  if (request.turnSandbox !== undefined) {
    const effective = turnSettings(request.sandbox, request.permissionPolicy, request.turnSandbox);
    request = { ...request, ...effective, write: effective.sandbox !== "read-only" };
  }
  requireTaskRequest(request.prompt ?? "", request.resumeLast, request.threadId);
  const workspaceRoot = request.workspaceRoot ?? resolveWorkspaceRoot(request.cwd);
  const backend = normalizeBackend(request.backend);
  const probe = backend === "codex" ? taskProbeIdentity(request.cwd) : null;
  const availability = backend === "codex" ? ensureCodexAvailable(request.cwd) : null;

  const taskMetadata = buildTaskRunMetadata({
    backend,
    prompt: request.prompt,
    resumeLast: Boolean(request.resumeLast || request.threadId)
  });

  let resumeThreadId = request.threadId ?? null;
  if (request.resumeLast) {
    const latestThread = await resolveLatestTrackedTaskThread(workspaceRoot, {
      backend,
      excludeJobId: request.jobId
    });
    if (!latestThread) {
      throw new Error("No previous Codex task thread was found for this repository.");
    }
    resumeThreadId = latestThread.id;
  }

  if (resumeThreadId) {
    const jobs = listJobs(workspaceRoot);
    const inventory = admissionInventory(workspaceRoot, jobs, resumeThreadId, backend);
    if (!inventory.complete) return threadBusyExecution(workspaceRoot, resumeThreadId, null, request, taskMetadata);
    for (const candidate of inventory.jobs) {
      if (candidate.id === request.jobId) continue;
      const root = candidate.workspaceRoot ?? workspaceRoot;
      const stored = restoreMissingTaskRecord(root, candidate);
      if (needsAcpRecovery(stored)) await reconcileLostTurn(root, stored);
    }
    const predecessor = threadBlocker(workspaceRoot, inventory.jobs, request.jobId, jobs.find(job => job.id === request.jobId));
    // A lost turn/start response leaves no turn ID. Read that predecessor's
    // thread before admission, just as we reconcile an exact recorded turn.
    if (predecessor) await reconcileLostTurn(predecessor.workspaceRoot ?? workspaceRoot, predecessor, { admittingJobId: request.jobId });
    // Claim the target before starting a turn. updateState serializes competing
    // workers; unrelated threads remain free to run in parallel. Recovery does
    // network I/O outside this lock; always recheck all blockers after it.
    let blocker, incomplete;
    updateState(workspaceRoot, (state) => {
      const latest = admissionInventory(workspaceRoot, state.jobs, resumeThreadId, backend);
      incomplete = !latest.complete;
      if (incomplete) return;
      const current = state.jobs.find((job) => job.id === request.jobId);
      blocker = threadBlocker(workspaceRoot, latest.jobs, request.jobId, current);
      if (blocker) return;
      if (!current) throw new Error("The current task record is missing; refusing to resume a thread without tracking its active turn.");
      current.threadId = resumeThreadId;
    });
    if (incomplete || blocker) return threadBusyExecution(workspaceRoot, resumeThreadId, blocker, request, taskMetadata);
  }

  const before = snapshotWorkspace(workspaceRoot);
  const sandbox = request.sandbox ?? (request.write ? "workspace-write" : "read-only");
  const approvalPolicy = taskApprovalPolicy(backend, request.detached, request.permissionPolicy);
  // Record the executable checked for this request; the runner launches exactly
  // this path and recovery compares against it.
  const executable = backend === "antigravity" ? resolveAntigravityExecutable(request.cwd) : null;
  updateJob(workspaceRoot, request.jobId, () => ({ preExistingChanges: before.preExistingChanges, sandbox, approvalPolicy,
    ...(backend === "antigravity" ? { acpExecutable: executable ?? acpExecutable(request.cwd) } : {}) }));
  request.onProgress?.(backend === "antigravity"
    ? `Antigravity ACP uses its own tool permissions without a Fugato filesystem sandbox; approval policy: ${approvalPolicy}. Captured workspace baseline (${before.status}).`
    : `Sandbox: ${sandbox}; approval policy: ${approvalPolicy}${request.detached ? " (Computer Use app requests are forwarded to the parent)" : ""}. Captured workspace baseline (${before.status}).`);

  const runtime = new JobRuntime(workspaceRoot, request.jobId, { foreground: !request.detached, parentPid: LAUNCH_PARENT_PID, onProgress: request.onProgress });
  let result, memberThreadId = null;
  try {
    if (!request.detached) runtime.abort.signal.throwIfAborted();
    result = await (backend === "antigravity" ? runAntigravityTurn : runAppServerTurn)(workspaceRoot, {
    ...(probe && isDeepStrictEqual(probe, taskProbeIdentity(workspaceRoot)) ? { availability } : {}),
    // Without a resolved path the runner checks the request directory again and
    // fails before launch; it never falls back to the workspace root.
    ...(backend === "antigravity" ? { requestCwd: request.cwd, modelDefault: request.modelDefault, effortDefault: request.effortDefault, ...(executable ? { executable } : {}) } : {}),
    executionCwd: fs.realpathSync(request.cwd),
    jobId: request.jobId,
    onThreadBusy: (threadId, turnIds) => {
      const owner = recordedThreadJobs(threadId).jobs.find(job => job.id !== request.jobId && jobBackend(job) === backend && (turnIds.includes(job.turnId) || (!turnIds.length && ACTIVE.has(job.status))));
      const blocker = owner ? threadBusyBlocker(owner.workspaceRoot, owner) : { code: "thread_busy" };
      return { ...blocker, turnId: turnIds[0], message: `Codex thread ${threadId} ${turnIds.length ? `has in-progress or unresolved turn ${turnIds.join(", ")}` : "has a turn awaiting acceptance"}. ${blocker.message ?? "Resolve that turn before continuing."}` };
    },
    developerInstructions: request.developerInstructions,
    claudeMd: request.claudeMd,
    skills: request.skills,
    resumeThreadId,
    prompt: withGitContext(request.gitContext, request.report ? `${request.prompt || DEFAULT_CONTINUE_PROMPT}\n\n${loadPromptTemplate(ROOT_DIR, "worker-task")}` : request.prompt || (resumeThreadId ? DEFAULT_CONTINUE_PROMPT : "")),
    outputSchema: request.report ? readOutputSchema(WORKER_REPORT_SCHEMA) : null,
    defaultPrompt: resumeThreadId ? DEFAULT_CONTINUE_PROMPT : "",
    model: request.model,
    effort: request.effort,
    serviceTier: request.serviceTier,
    sandbox,
    explicitSandbox: Boolean(request.sandbox),
    permissionPolicy: request.permissionPolicy,
    approvedBrowserOrigins: request.approvedBrowserOrigins ?? [],
    approvedComputerApps: request.approvedComputerApps ?? [],
    onProgress: request.roundtable ? progress => {
      request.onProgress?.(progress);
      if (progress?.threadId && !memberThreadId) {
        updateMember(request.roundtable.roomId, request.roundtable.persona, { threadId: progress.threadId });
        memberThreadId = progress.threadId;
      }
    } : request.onProgress,
    signal: runtime.abort.signal,
    onParentQuestion: message => runtime.question(message),
    onApprovalRequest: request.detached ? approval => runtime.approval(approval) : undefined,
    parentBridge: { cwd: workspaceRoot, ...(request.roundtable ? { roundtable: request.roundtable } : {}), questionTimeoutSec: readStoredJob(workspaceRoot, request.jobId)?.questionTimeoutSec ?? 900 },
    persistThread: taskMetadata.title !== "Codex Stop Gate Review",
    threadName: resumeThreadId ? null : buildPersistentTaskThreadName(request.prompt || DEFAULT_CONTINUE_PROMPT)
  });
  if (result?.turnEnded && result.threadId && result.turnId) {
    try { runtime.recordTurnBudgetEnd(result.threadId, result.turnId); }
    catch { /* Freezing the budget cannot prevent publishing a completed turn. */ }
  }
  } catch (error) {
    const saved = readStoredJob(workspaceRoot, request.jobId);
    if (!runtime.reason && saved?.cancelRequested) runtime.stop(saved.cancelRequested.reason);
    if (!runtime.reason) throw error;
    // The submission record is written before turn/start is sent. A stop that
    // ends the job without one (before or during thread start) sent no turn:
    // nothing is left running, so the interruption is confirmed rather than
    // awaiting a turn outcome.
    const notStarted = !saved.turnId && saved.turnSubmission === null;
    result = { status: 1, threadId: saved.threadId, turnId: saved.turnId, finalMessage: "Task interrupted.", touchedFiles: [],
      turnEnded: notStarted, ...(notStarted ? { turnResolution: "notStarted", interruptionConfirmed: true } : {}) };
  } finally {
    try {
      const saved = readStoredJob(workspaceRoot, request.jobId);
      if (saved?.cancelRequested && !runtime.reason) runtime.stop(saved.cancelRequested.reason);
      // Capture cleanup is only recorded after sending turn/interrupt. A stop
      // observed after capture completed must not claim an interrupt was sent.
      updateJob(workspaceRoot, request.jobId, current => ({
        turnInterruptAttempted: backend === "antigravity" ? Boolean(result?.turnInterruptAttempted ?? current.turnInterruptAttempted) : Boolean(current.backgroundTerminals),
        turnInterrupted: backend === "antigravity" ? Boolean(result?.turnInterruptAttempted && result.turnEnded && result.turn?.status === "interrupted") : Boolean(current.backgroundTerminals && result?.turnEnded && result?.turn?.status === "interrupted")
      }));
    } finally { runtime.close(); }
  }
  if (runtime.reason) Object.assign(result, { interruptionReason: runtime.reason,
    interruptionConfirmed: backend === "antigravity" ? result.interruptionConfirmed === true : Boolean(result.turnEnded), status: 1 });

  Object.assign(result, compareWorkspaceSnapshots(before, snapshotWorkspace(workspaceRoot), result.touchedFiles));
  return buildTaskExecution(result, request, taskMetadata, workspaceRoot);
}

function buildTaskExecution(result, request, taskMetadata = { title: "Codex Task" }, workspaceRoot = request.cwd) {
  const finalMessage = typeof result.finalMessage === "string" ? result.finalMessage : "";
  // A worker's final message is the structured report; its summary is the prose
  // the parent reads, so it takes the place of the raw output everywhere.
  const structured = request.report ? parseStructuredReport(finalMessage) : null;
  const rawOutput = structured ? structured.summary : finalMessage;
  const failureMessage = result.error?.message ?? result.stderr ?? "";
  const rendered = renderTaskResult(
    {
      rawOutput,
      failureMessage,
      reasoningSummary: result.reasoningSummary
    },
    {
      title: taskMetadata.title,
      jobId: request.jobId ?? null,
      write: Boolean(request.write),
      approvedBrowserOrigins: result.approvedBrowserOrigins ?? request.approvedBrowserOrigins ?? [],
      approvedComputerApps: result.approvedComputerApps ?? request.approvedComputerApps ?? []
    }
  );
  const payload = {
    status: result.status,
    ...(request.backend === "antigravity" ? { backend: "antigravity", provider: "Google Antigravity", ...(result.acpUsage ? { acpUsage: result.acpUsage } : {}) } : {}),
    jobId: request.jobId,
    threadId: result.threadId,
    turnId: result.turnId,
    rawOutput,
    ...(structured ? { structured } : {}),
    ...(result.status !== 0 && failureMessage ? { error: failureMessage } : {}),
    ...(result.codexErrorInfo != null ? { codexErrorInfo: result.codexErrorInfo } : {}),
    touchedFiles: result.touchedFiles,
    preExistingChanges: result.preExistingChanges ?? [],
    fileTracking: result.fileTracking,
    sandbox: result.sandbox ?? request.sandbox ?? "unknown",
    sandboxPolicy: result.sandboxPolicy ?? null,
    approvalPolicy: result.approvalPolicy ?? "unknown",
    model: result.model ?? request.model ?? null,
    effort: result.effort ?? (request.backend === "antigravity" ? null : request.effort ?? null),
    serviceTier: result.serviceTier ?? request.serviceTier ?? null,
    approvedBrowserOrigins: result.approvedBrowserOrigins ?? request.approvedBrowserOrigins ?? [],
    approvedComputerApps: result.approvedComputerApps ?? request.approvedComputerApps ?? [],
    blockers: result.blockers ?? [],
    ...(Array.isArray(result.commandExecutions) ? { commandExecutions: boundCommandOutput(result.commandExecutions) } : {}),
    ...(result.usage ? { usage: result.usage } : {}),
    ...(result.unconsumedSteers?.length ? { unconsumedSteers: result.unconsumedSteers } : {}),
    ...(typeof result.notice === "string" && result.notice.trim() ? { notice: result.notice } : {}),
    ...(Array.isArray(result.deniedActions) && result.deniedActions.length ? { deniedActions: result.deniedActions } : {}),
    ...(Number.isInteger(result.denialResumes) && result.denialResumes > 0 ? { denialResumes: result.denialResumes } : {}),
    reasoningSummary: result.reasoningSummary,
    startupTimings: result.startupTimings ?? {}, startupWarning: result.startupWarning ?? null,
    turnEnded: Boolean(result.turnEnded),
    ...(result.inferredCompletion === true ? { inferredCompletion: true, turnStatus: result.turnStatus ?? null } : {}),
    // Recovery and rescue treat a stop before submission as a known outcome.
    ...(result.turnResolution === "notStarted" ? { turnStatus: "notStarted" } : {}),
    interruptionReason: result.interruptionReason ?? null, interruptionConfirmed: result.interruptionConfirmed ?? null
  };
  const trackedJob = readStoredJob(workspaceRoot, request.jobId);
  // The ACP peer can exit without replying to session/cancel or session/prompt.
  // Publish process exit separately from an acknowledgement of the assignment.
  let acpEnd;
  if (request.backend === "antigravity" && result.turnEnded === false &&
      (trackedJob.turnSubmission === null || acpProcessGone(trackedJob))) {
    acpEnd = acpTurnEnd(trackedJob);
    updateJob(workspaceRoot, request.jobId, () => acpEnd);
    Object.assign(payload, acpEnd);
  }
  const sharedChanges = payload.touchedFiles?.length
    ? workspaceChangeAttribution({ ...trackedJob, completedAt: result.completedAt ?? nowIso() }, listJobs(workspaceRoot))
    : {};
  Object.assign(payload, sharedChanges);
  const provenance = result.recovered ? { recovered: true, recoveredAt: result.recoveredAt, completedAt: result.completedAt, recovery: result.recovery } : {};
  Object.assign(payload, provenance);
  Object.assign(payload, { ...(trackedJob?.agentName ? { agentName: trackedJob.agentName } : {}), ownerId: trackedJob?.ownerId ?? null, sessionId: trackedJob?.sessionId ?? null });
  const artifacts = persistTaskArtifacts(workspaceRoot, request.jobId, payload);
  const report = buildWorkerReport(payload, { jobId: request.jobId, ...artifacts });
  if (acpEnd) Object.assign(report, acpEnd, { summary: acpEnd.recovery.detail });
  if (sharedChanges.changedFilesShared) Object.assign(report, { changedFilesShared: true, changedFilesNote: sharedChanges.changedFilesNote });
  Object.assign(report, { ...(trackedJob?.agentName ? { agentName: trackedJob.agentName } : {}), ownerId: payload.ownerId, sessionId: payload.sessionId }, leaseExpiryReport({ ...trackedJob, threadId: payload.threadId, result: payload }));
  if (payload.interruptionReason) {
    if (payload.interruptionReason !== "codex_runtime_restarted") {
      report.status = payload.interruptionReason === "cancelled_by_user" ? "cancelled" : "interrupted";
    }
    // Any interruption leaves a resumable thread; publish the continuation so a
    // replacement worker can pick the task up without reconstructing flags.
    Object.assign(report, continuationReport({ ...trackedJob, id: request.jobId, threadId: payload.threadId, workspaceRoot }));
  }
  if (result.recovered) {
    Object.assign(report, provenance);
    // A completed server turn still uses the normal worker-report outcome;
    // classified runtime blockers also retain their outcome on failed turns.
    if (!payload.interruptionReason && report.status !== "blocked" && ["failed", "interrupted"].includes(result.turnStatus)) report.status = result.turnStatus;
  }
  Object.assign(payload, artifacts, { workerStatus: report.status });

  return {
    exitStatus: report.status === "blocked" ? 2 : result.status !== 0 ? result.status : exitCodeForReport(report.status),
    jobStatus: report.status,
    threadId: result.threadId,
    turnId: result.turnId,
    payload,
    report,
    rendered,
    summary: snippet(firstMeaningfulLine(redactActivity(rawOutput), firstMeaningfulLine(redactActivity(failureMessage), `${taskMetadata.title} finished.`)), 300),
    jobTitle: taskMetadata.title,
    jobClass: "task",
    write: Boolean(request.write)
  };
}

// Worker exit codes: 0 completed; 2 the parent must act (blocked, needs_input,
// moved owner); 1 failed/interrupted/cancelled.
function exitCodeForReport(status) {
  return status === "completed" ? 0 : status === "blocked" || status === "needs_input" ? 2 : 1;
}

function buildReviewJobMetadata(reviewName, target) {
  return {
    kind: reviewName === "Adversarial Review" ? "adversarial-review" : "review",
    title: reviewName === "Review" ? "Codex Review" : `Codex ${reviewName}`,
    summary: `${reviewName} ${target.label}`
  };
}

function buildTaskRunMetadata({ prompt, resumeLast = false, backend = "codex" }) {
  if (!resumeLast && process.env.CODEX_COMPANION_STOP_REVIEW_GATE === "1" && String(prompt ?? "").includes(STOP_REVIEW_TASK_MARKER)) {
    return {
      title: "Codex Stop Gate Review",
      summary: "Stop-gate review of previous Claude turn"
    };
  }

  const title = backend === "antigravity" ? resumeLast ? "Gemini Resume" : "Gemini Task" : resumeLast ? "Codex Resume" : "Codex Task";
  const fallbackSummary = resumeLast ? DEFAULT_CONTINUE_PROMPT : "Task";
  return {
    title,
    summary: shorten(redactActivity(prompt || fallbackSummary))
  };
}

function renderQueuedTaskLaunch(payload) {
  return `${payload.title} started in the background as ${payload.jobId}. Check /fugato:status ${payload.jobId} for progress.\nApproved browser origins (this job): ${(payload.approvedBrowserOrigins ?? []).join(", ") || "none"}\nApproved Computer Use apps (this job): ${(payload.approvedComputerApps ?? []).join(", ") || "none"}\n`;
}

function getJobKindLabel(kind, jobClass) {
  if (kind === "adversarial-review") {
    return "adversarial-review";
  }
  return jobClass === "review" ? "review" : "rescue";
}

function createCompanionJob({ prefix, kind, title, workspaceRoot, jobClass, summary, write = false }) {
  return createJobRecord({
    id: generateJobId(prefix),
    round: 1,
    kind,
    kindLabel: getJobKindLabel(kind, jobClass),
    title,
    workspaceRoot,
    jobClass,
    summary,
    write
  });
}

function createTrackedProgress(job, options = {}) {
  const logFile = options.logFile ?? createJobLogFile(job.workspaceRoot, job.id, job.title);
  const progress = createProgressReporter({
    stderr: Boolean(options.stderr),
    logFile,
    onEvent: createJobProgressUpdater(job.workspaceRoot, job.id)
  });
  if (job.journalWarning && !options.logFile) progress(job.journalWarning);
  return { logFile, progress };
}

function dispatchSession(job) {
  return job.dispatchSessionId === undefined
    ? (job.retiredOwnerIds?.length ? undefined : (job.sessionId === undefined ? job.ownerId : job.sessionId) ?? null)
    : job.dispatchSessionId;
}

function persistedForkImport(job) {
  if (!job?.forked || !job.threadId || !job.forkImportId) return null;
  return {
    threadId: job.threadId,
    forkRequest: {
      forked: true,
      forkSourceSha256: job.forkSourceSha256,
      forkSlice: job.forkSlice,
      forkImportId: job.forkImportId,
      forkLabel: job.forkLabel ?? "imported Claude conversation (fidelity not verified)"
    }
  };
}

// Older records lack a round. Walk the known chain once at reservation time,
// stopping at a recorded round, a pruned ancestor or a cycle.
function followUpRound(previous, candidates) {
  const seen = new Set();
  let byId;
  while (previous && !seen.has(previous.id)) {
    if (Number.isSafeInteger(previous.round) && previous.round > 0) return seen.size + previous.round + 1;
    seen.add(previous.id);
    if (!previous.followUpOf) break;
    byId ??= new Map(candidates.map(job => [job.id, job]));
    previous = byId.get(previous.followUpOf);
  }
  return seen.size + 1;
}

function buildTaskJob(workspaceRoot, taskMetadata, write, sandbox, approvedBrowserOrigins = [], lifecycle = {}, approvedComputerApps = [], detached = false, identity = {}) {
  const job = createCompanionJob({
    prefix: "task",
    kind: "task",
    title: taskMetadata.title,
    workspaceRoot,
    jobClass: "task",
    summary: taskMetadata.summary,
    write
  });
  // Set once on creation; adoption may change sessionId, never this origin.
  // A null submission distinguishes new, never-submitted jobs from legacy ones.
  const record = { ...job,
    ...(identity.settings.role ? { role: identity.settings.role } : {}),
    ...(identity.settings.highStakes ? { highStakes: true } : {}),
    ...(identity.backend === "antigravity" ? { backend: identity.backend, request: { backend: identity.backend, ...identity.settings } } : {}),
    turnSubmission: null, reportTracking: 1, launcherPid: process.pid, dispatchSessionId: job.sessionId ?? null, ownerId: lifecycle.owner ?? ownerId(job.id), sessionId: job.sessionId ?? null, leaseRenewedAt: Date.now(), leaseSec: lifecycle.leaseSec ?? 180, questionTimeoutSec: lifecycle.questionTimeoutSec ?? 900,
    ...(lifecycle.budget ? { budget: lifecycle.budget } : {}),
    ...(identity.dispatchNonce ? { dispatchNonce: identity.dispatchNonce } : {}),
    ...(identity.dispatchToolUseId ? { dispatchToolUseId: identity.dispatchToolUseId,
      deliveryBindings: [{ toolUseId: identity.dispatchToolUseId, sessionId: job.sessionId ?? null }] } : {}),
    leaseExpiresAt: Date.now() + (lifecycle.leaseSec ?? 180) * 1000,
    sandbox: sandbox ?? (write ? "workspace-write" : "read-only"), approvalPolicy: taskApprovalPolicy(identity.backend, detached, identity.permissionPolicy), approvedBrowserOrigins, approvedComputerApps, ...taskArtifactPaths(workspaceRoot, job.id) };
  // Reserve the name under the same workspace lock that publishes job state.
  // Concurrent dispatches see this queued reservation before either launches.
  const stored = listJobs(workspaceRoot);
  const inheritedPrevious = !identity.continued && identity.threadId
    ? latestThreadJob(workspaceRoot, identity.threadId, { backend: identity.backend, startedOnly: true }) : null;
  let duplicateDispatch, releaseReservation;
  updateState(workspaceRoot, state => {
    const currentIds = new Set(state.jobs.map(candidate => candidate.id));
    const candidates = [...state.jobs, ...stored.filter(candidate => !currentIds.has(candidate.id))];
    if (identity.dispatchNonce) {
      duplicateDispatch = candidates.find(candidate => candidate.dispatchNonce === identity.dispatchNonce && dispatchSession(candidate) === record.dispatchSessionId);
      if (duplicateDispatch) return;
      identity.validateForkSource?.();
    }
    const threadCandidates = identity.threadId ? [...candidates, inheritedPrevious]
      .filter(candidate => candidate?.threadId === identity.threadId && jobBackend(candidate) === identity.backend)
      .sort((a, b) => String(b.createdAt ?? "").localeCompare(String(a.createdAt ?? "")) || b.id.localeCompare(a.id)) : [];
    // Another session may use a different name on this thread. Preserve this
    // session's identity while retaining explicit --continue job semantics.
    const previous = identity.continued ?? (record.sessionId ? threadCandidates.find(candidate => candidate.agentName &&
      (candidate.sessionId === undefined ? candidate.ownerId : candidate.sessionId) === record.sessionId) : null) ?? threadCandidates[0];
    const recent = Date.now() - 24 * 60 * 60 * 1000;
    const previousSession = (previous?.sessionId === undefined ? previous?.ownerId : previous.sessionId) || null;
    // 1.3 named workers per workspace, so one session can hold the same name on
    // two threads. Keep the name only while no other thread's job is live with it.
    const liveElsewhere = name => Boolean(record.sessionId) && listSessionJobs(workspaceRoot, record.sessionId)
      .some(job => job.agentName?.toLowerCase() === name.toLowerCase() && job.threadId !== identity.threadId && ACTIVE.has(job.status));
    record.agentName = previous?.agentName && (!record.sessionId || previousSession === record.sessionId) && !liveElsewhere(previous.agentName) ? previous.agentName : reserveAgentName(candidates
      .filter(candidate => !record.sessionId || ((candidate.sessionId === undefined ? candidate.ownerId : candidate.sessionId) || null) === record.sessionId)
      .filter(candidate => ACTIVE.has(candidate.status) || Date.parse(candidate.createdAt) >= recent)
      .map(candidate => candidate.agentName).filter(Boolean), { cwd: workspaceRoot, sessionId: record.sessionId, preferredName: previous?.agentName ?? identity.agentName, threadId: identity.threadId,
        claimOwner: identity.nativeAgentName ? identity.dispatchNonce || record.id : null,
        onReserved: (name, release) => { releaseReservation = release ?? (() => releaseAgentName(record.sessionId, name)); } });
    if (identity.threadId) record.threadId = identity.threadId;
    if (previous) {
      record.followUpOf = previous.id;
      record.round = followUpRound(previous, candidates);
    }
    if (identity.continued) record.continuationOf = identity.continued.id;
    state.jobs.unshift({ ...record, status: "queued", ...(identity.threadId ? { threadId: identity.threadId } : {}) });
  });
  // The nonce is reserved under the same lock as the queued job. Never enqueue
  // another worker, even if a competing launcher has not published handles yet.
  if (duplicateDispatch) return { ...duplicateDispatch, dispatchReused: true };
  try {
    const journalJob = { ...record, cwd: identity.cwd, model: identity.settings.model, effort: identity.settings.effort,
      request: { run: identity.run, ...(identity.roundtable ? { roundtable: identity.roundtable } : {}) } };
    const brief = taskBrief(identity);
    // Lock ordering: journal lock (sessionsDir -> run stateDir) -> workspace state lock.
    // Publish the job's runId linkage inside linkJournalJob's callbacks while
    // the journal lock is held: beforeStart makes the queued private linkage
    // readable before job_started is appended, and afterStart confirms index
    // persistence under the same lock so post-link write failures roll back
    // cleanly while any concurrent closeRun sees the linked queued job.
    let persistedLinkage = null, journalStarted = false;
    const linkedRun = linkJournalJob(journalJob, brief, process.env, linkage => {
      updateJobUnderJournalLock(workspaceRoot, record.id, () => linkage);
      persistedLinkage = linkage;
    }, linkage => {
      journalStarted = true;
      Object.assign(record, linkage);
      updateJobUnderJournalLock(workspaceRoot, record.id, () => linkage);
    });
    if (linkedRun?.runId) {
      Object.assign(record, linkedRun);
    } else if (linkedRun || persistedLinkage) {
      const patch = !journalStarted && persistedLinkage
        ? { runId: undefined, runStateDir: undefined, ...linkedRun } : linkedRun;
      if (patch) {
        Object.assign(record, patch);
        updateJob(workspaceRoot, record.id, () => patch);
      }
    }
  } catch (error) {
    if (identity.run !== undefined && identity.run !== "none") {
      // Linking may have succeeded before the private job write failed. Keep
      // that durable start paired with a terminal report, even without a job.
      if (record.runId) {
        const recorded = finishJournalJob({ ...record, status: "failed" }, {
          status: "failed", summary: `Dispatch rejected before worker launch: ${shorten(redactActivity(error.message), 240)}`
        }, process.env, { rollback: true });
        error.message += recorded
          ? `\nJournal ${record.runId} recorded the rejected dispatch as failed.`
          : `\nJournal ${record.runId} could not record the rejected dispatch; inspect the run.`;
      }
      // Nothing has launched. Roll back the reservation under the same state
      // lock that published it; commitState also removes any private job file.
      // A failed record without a result could block thread admission and
      // advertise an undelivered ending for a worker that never started.
      updateState(workspaceRoot, state => {
        state.jobs = state.jobs.filter(candidate => candidate.id !== record.id);
      });
      if (releaseReservation) {
        try { releaseReservation(); }
        catch (releaseError) { error.message += `\nAgent name reservation could not be released: ${releaseError.message}`; }
      }
      throw error;
    }
    // Automatic journal/job persistence failures must not stop dispatch.
  }
  return record;
}

function buildTaskRequest({ cwd, backend = "codex", settings, serviceTier, prompt, write, sandbox, approvedBrowserOrigins = [], approvedComputerApps = [], resumeLast, threadId, jobId, report, detached = false, developerInstructions, claudeMd, skills, agentType, agentMemory, claudeInstructionsBase, gitContext, budget, permissionPolicy, roundtable, turnSandbox }) {
  return {
    cwd,
    ...(backend === "antigravity" ? { backend } : {}),
    ...settings,
    serviceTier,
    prompt,
    developerInstructions,
    claudeMd,
    skills, agentType, agentMemory, claudeInstructionsBase, gitContext, budget,
    ...(permissionPolicy ? { permissionPolicy } : {}),
    ...(turnSandbox !== undefined ? { turnSandbox } : {}),
    ...(roundtable ? { roundtable } : {}),
    write,
    sandbox,
    approvedBrowserOrigins,
    approvedComputerApps,
    resumeLast,
    threadId,
    jobId,
    report,
    detached
  };
}

function renderTransferResult(payload) {
  const lines = [
    "Imported Claude conversation into a Codex thread (fidelity not verified).",
    `Codex session ID: ${payload.threadId}`,
    `Resume in Codex: ${payload.resumeCommand}`
  ];
  return `${lines.join("\n")}\n`;
}

async function executeTransfer(cwd, options = {}) {
  const sourcePath = options.sourcePath ?? resolveClaudeSessionPath(cwd, options, options.env);
  const result = await importExternalAgentSession(cwd, {
    sourcePath, sessionId: options.sessionId, explicitSource: Boolean(options.source)
  });
  const payload = {
    threadId: result.threadId,
    resumeCommand: isolatedCodexCommand(["resume", result.threadId]),
    sourcePath,
    sessionId: path.basename(sourcePath, ".jsonl")
  };

  return {
    payload,
    sourceSha256: result.sourceSha256,
    forkSlice: result.forkSlice,
    importId: result.importId,
    rendered: renderTransferResult(payload)
  };
}

function readTaskPrompt(cwd, options, positionals) {
  if (options["prompt-file"]) {
    return fs.readFileSync(path.resolve(cwd, options["prompt-file"]), "utf8");
  }

  const positionalPrompt = positionals.join(" ");
  return positionalPrompt || readStdinIfPiped();
}

function requireTaskRequest(prompt, resumeLast, threadId) {
  if (!prompt.trim() && !resumeLast && !threadId) {
    throw new Error("Provide a prompt, a prompt file, piped stdin, or use --thread/--resume-last.");
  }
}

async function outputTrackedResult(value, asJson, job, status = job.status) {
  const text = asJson ? `${JSON.stringify(value, null, 2)}\n` : value;
  await new Promise(resolve => process.stdout.write(text, error => {
    if (!error) markReportEmitted(job, status);
    resolve();
  }));
}

async function runForegroundCommand(job, runner, options = {}) {
  const { logFile, progress } = createTrackedProgress(job, {
    logFile: options.logFile,
    stderr: true
  });
  const execution = await runTrackedJob(job, () => runner(progress), { logFile, reserved: job.jobClass === "task", onStarted: started => {
    if (job.jobClass === "task") writeSessionMarker(started);
    progress(`Job handle: ${job.id}; log: ${logFile}${job.rawOutputFile ? `; raw output: ${job.rawOutputFile}` : ""}`);
  } });
  const output = options.report ? (options.json ? execution.report : `${JSON.stringify(execution.report, null, 2)}\n`) : options.json ? execution.payload : execution.rendered;
  if (job.jobClass === "task") await outputTrackedResult(output, options.json, job, execution.jobStatus);
  else outputResult(output, options.json);
  if (execution.exitStatus !== 0) {
    process.exitCode = execution.exitStatus;
  }
  return execution;
}

function spawnDetachedTaskWorker(cwd, jobId, workspaceRoot) {
  const scriptPath = path.join(ROOT_DIR, "scripts", "codex-companion.mjs");
  return spawnDetached(process.execPath, [scriptPath, "task-worker", "--cwd", workspaceRoot, "--job-id", jobId], {
    cwd,
    env: process.env,
    detached: true,
    stdio: "ignore",
    windowsHide: true
  });
}

function enqueueBackgroundTask(cwd, job, request, waitOwner = null) {
  const { logFile } = createTrackedProgress(job);
  appendLogLine(logFile, "Queued for background execution.");

  const root = job.workspaceRoot;
  const launchToken = waitOwner ? randomUUID() : null;
  const queuedRecord = updateJob(root, job.id, current => {
    if (current.status !== "queued" || current.executionClaim || current.launchAttemptAt) throw new Error("Task reservation is no longer available for launch.");
    const now = Date.now();
    // The detached child can outlive the PID handshake. Publish its owner
    // first, without taking back a reservation already adopted by another wait.
    const attach = launchToken && current.ownerId === waitOwner && !current.ownerAttached && !current.cancelRequested &&
      (!current.leaseExpiresAt || now < current.leaseExpiresAt);
    return { logFile, request, phase: current.phase ?? "queued", launchAttemptAt: nowIso(),
      ...(attach ? { ownerAttached: true, ownerAttachedAt: now, ownerWaitPid: process.pid, ownerWaitToken: launchToken,
        leaseRenewedAt: now, leaseExpiresAt: now + current.leaseSec * 1000 } : {}),
      ...(request.forked ? { threadId: request.threadId } : {}),
      ...(job.direct ? { direct: true } : {}) };
  });
  writeSessionMarker(queuedRecord);
  let child;
  try {
    child = spawnDetachedTaskWorker(cwd, job.id, root);
  } catch (error) {
    const current = updateJob(root, job.id, latest => {
      if (latest.status !== "queued" || latest.executionClaim) return null;
      if (error?.firstSpawnFailed !== true) return { launchUncertainAt: nowIso() };
      const provisional = launchToken && latest.ownerId === waitOwner && latest.ownerWaitToken === launchToken && latest.ownerWaitPid === process.pid;
      return { ...abandonedLaunch(latest, error.message),
        ...(provisional ? { ownerAttached: false, ownerDetachedAt: Date.now(), ownerDetachReason: "returned" } : {}) };
    });
    recordFinishedJob(current);
    if (!current.executionClaim) throw error;
  }
  if (child) updateJob(root, job.id, current => current.status === "queued" && !current.executionClaim
    ? { pid: child.pid } : null);

  return {
    launchToken: queuedRecord.ownerWaitToken === launchToken ? launchToken : null,
    payload: {
      jobId: queuedRecord.id,
      ...(queuedRecord.agentName ? { agentName: queuedRecord.agentName } : {}),
      ownerId: queuedRecord.ownerId,
      sessionId: queuedRecord.sessionId ?? null,
      status: "queued",
      sandbox: queuedRecord.sandbox,
      approvalPolicy: queuedRecord.approvalPolicy,
      approvedBrowserOrigins: queuedRecord.approvedBrowserOrigins ?? [],
      approvedComputerApps: queuedRecord.approvedComputerApps ?? [],
      title: queuedRecord.title,
      summary: queuedRecord.summary,
      logFile
    },
    logFile
  };
}

async function handleReviewCommand(argv, config) {
  const roleError = "review commands do not take --role or --high-stakes; pass --model/--effort to choose the reviewer";
  const argumentConfig = {
    rejectedOptions: { role: roleError, "high-stakes": roleError },
    rejectUnknown: config.reviewName !== "Adversarial Review",
    rejectOptionTypos: config.reviewName === "Adversarial Review",
    rejectSeparatorValues: true,
    valueOptions: ["base", "scope", "model", "effort", "cwd", "session"],
    booleanOptions: ["json", "background", "wait"],
    aliasMap: {
      ...COMMAND_ALIASES,
      m: "model"
    }
  };
  const tokens = normalizeArgv(argv, true, argumentConfig);
  const separator = tokens.indexOf("--");
  if ((separator < 0 ? tokens : tokens.slice(0, separator)).some(token => token === "--help" || token === "-h")) {
    printUsage(config.reviewName === "Adversarial Review" ? "adversarial-review" : "review");
    return;
  }
  const { options, positionals } = parseSessionArgs(tokens, argumentConfig);

  const defaults = readWorkerDefaults();
  const model = normalizeRequestedModel(options.model) ?? defaults.model;
  const effort = normalizeReasoningEffort(options.effort) ?? defaults.effort;
  const cwd = ensureGitRepository(resolveCommandCwd(options));
  const workspaceRoot = resolveCommandWorkspace(options);
  const focusText = positionals.join(" ").trim();
  const target = resolveReviewTarget(cwd, {
    base: options.base,
    scope: options.scope
  });

  config.validateRequest?.(target, focusText);
  const metadata = buildReviewJobMetadata(config.reviewName, target);
  const job = createCompanionJob({
    prefix: "review",
    kind: metadata.kind,
    title: metadata.title,
    workspaceRoot,
    jobClass: "review",
    summary: metadata.summary
  });
  Object.assign(job, taskArtifactPaths(workspaceRoot, job.id), { turnSubmission: null });
  await runForegroundCommand(
    job,
    async (progress) => {
      const runtime = new JobRuntime(workspaceRoot, job.id, { foreground: true, parentPid: LAUNCH_PARENT_PID, onProgress: progress });
      let execution;
      try {
        runtime.abort.signal.throwIfAborted();
        execution = await executeReviewRun({
        jobId: job.id,
        cwd,
        target,
        model,
        effort,
        focusText,
        reviewName: config.reviewName,
        onProgress: progress,
        signal: runtime.abort.signal
      }); } catch (error) {
        const stored = readStoredJob(workspaceRoot, job.id);
        if (!runtime.reason && stored?.cancelRequested) runtime.stop(stored.cancelRequested.reason);
        if (!runtime.reason) throw error;
        const notStarted = !stored.turnId && stored.turnSubmission === null;
        execution = { threadId: stored.threadId, turnId: stored.turnId,
          payload: { turnEnded: notStarted, ...(notStarted ? { turnStatus: "notStarted" } : {}) } };
      } finally { runtime.close(); }
      if (runtime.reason) {
        Object.assign(execution.payload, { status: 1, interruptionReason: runtime.reason, interruptionConfirmed: execution.payload.turnEnded === true });
        Object.assign(execution, { exitStatus: 1, jobStatus: runtime.reason === "cancelled_by_user" ? "cancelled" : "interrupted", rendered: "Review interrupted.\n" });
      }
      return execution;
    },
    { json: options.json }
  );
}

async function handleReview(argv) {
  return handleReviewCommand(argv, {
    reviewName: "Review",
    validateRequest: validateNativeReviewRequest
  });
}

function deliveryToolUseId(options) {
  const value = options["tool-use-id"];
  if (value !== undefined && !/^[A-Za-z0-9_-]{1,128}$/.test(value)) {
    throw new Error("--tool-use-id requires a valid tool use id (1-128 identifier characters).");
  }
  return value;
}

function deliveryBinding(job, toolUseId) {
  const sessionId = getCurrentClaudeSessionId();
  if (!toolUseId || !sessionId) return {};
  // Old bindings predate cross-session delivery and belong to the dispatch
  // session. Never relabel them with the current owner after adoption.
  const previous = job.deliveryBindings ?? (job.deliveryToolUseIds ?? [job.dispatchToolUseId])
    .filter(id => typeof id === "string").map(toolUseId => ({ toolUseId, sessionId: job.dispatchSessionId ?? null }));
  return { deliveryBindings: [...previous.filter(binding => binding.toolUseId !== toolUseId || binding.sessionId !== sessionId),
    { toolUseId, sessionId }].slice(-20) };
}

// Internal pre-spawn handshake: no runtime setup or model work, just the same
// session-wide atomic reservation used by task dispatch (including Bash).
function handleReserveName(argv) {
  const { options, positionals } = parseCommandInput(argv, COMMAND_OPTIONS["reserve-name"]);
  const sessionId = getCurrentClaudeSessionId();
  if (!sessionId || !options["session-cwd"] || positionals.length) {
    throw new Error("reserve-name requires a session id and --session-cwd, with no positional arguments.");
  }
  const cwd = resolveCommandWorkspace({ cwd: options["session-cwd"] });
  if (options["release-token"] !== undefined) {
    const released = releaseSpawnReservation(sessionId, options["release-token"]);
    process.stdout.write(`${JSON.stringify({ released })}\n`);
    return;
  }
  const token = randomUUID();
  const name = reserveAgentName([], { cwd, sessionId, preferredName: options.preferred, reserveForSpawn: true, releaseToken: token });
  process.stdout.write(`${JSON.stringify({ name, token })}\n`);
}

const permissionFlags = ["claude-permission-mode", "native-cwd", "native-isolation"];
// Keep delivery flags out of the permission hook's public option lists.
const deferAck = "native-defer-ack", inspectResult = "native-inspect";
const nativePermissionOptions = config => ({ ...config, internalValueOptions: [...(config.internalValueOptions ?? []), ...permissionFlags],
  booleanOptions: [...config.booleanOptions, deferAck] });
function taskPermissionPolicy(options, cwd, previous, preferences = requireSafetyPreferences()) {
  if (preferences.permission_mapping !== "claude" || (options["claude-permission-mode"] === undefined && !previous)) return null;
  const configuredSandbox = preferences.default_sandbox;
  const confinement = permissionWorktree(cwd, { hostCwd: options["native-cwd"] ?? cwd,
    isolation: options["native-isolation"], worktree: previous?.worktree });
  // Older records did not distinguish an explicit ceiling; retain their grant
  // conservatively. A new flag can narrow, never erase, an inherited ceiling.
  const ceiling = previous?.explicitSandbox === undefined ? previous?.sandbox : previous.explicitSandbox;
  if (ceiling != null && !SANDBOX_MODES.includes(ceiling)) throw new Error("Invalid recorded permission sandbox.");
  let explicitSandbox = options.sandbox ?? ceiling ?? undefined;
  if (ceiling && explicitSandbox && SANDBOX_MODES.includes(explicitSandbox)) {
    explicitSandbox = SANDBOX_MODES[Math.min(SANDBOX_MODES.indexOf(ceiling), SANDBOX_MODES.indexOf(explicitSandbox))];
  }
  return { ...mapPermissionPolicy({ mode: options["claude-permission-mode"], configuredSandbox,
    explicitSandbox, isolated: Boolean(confinement.worktree) }), ...confinement };
}
function checkLivePermission(options, workspaceRoot, job) {
  if (ownershipNotice(job, options.owner)) return;
  if (options["claude-permission-mode"] === undefined || !ACTIVE.has(job.status)) return;
  const previous = job.request?.permissionPolicy;
  const policy = taskPermissionPolicy({ ...options, sandbox: previous?.sandbox }, job.request?.cwd ?? workspaceRoot, previous);
  if (livePermissionMismatch(job.request?.permissionPolicy, policy)) {
    const stopped = requestCancel(workspaceRoot, job.id, "permission_mode_changed", {
      expect: current => current.ownerId === job.ownerId && (!options.owner || current.ownerId === options.owner)
    });
    if (!stopped) return; // A concurrent adoption or completion wins under the lock.
    throw new Error("Native permission mode changed; the live Codex turn was interrupted. Start a follow-up after it stops.");
  }
}

export function antigravityTaskSettings(options, previous, recorded, seat = null) {
  const settings = {};
  const defaults = [
    ["model", "selectedModel", ANTIGRAVITY_DEFAULT_MODEL],
    ["effort", "selectedEffort", ANTIGRAVITY_DEFAULT_EFFORT]
  ];
  for (const [key, selectedKey, fallback] of defaults) {
    const actual = previous?.result?.[key] ?? previous?.[selectedKey];
    const seatValue = seat?.[key];
    const inherited = actual ?? seatValue ?? recorded[key];
    const marker = key + "Default";
    settings[key] = acpSetting(options[key] ?? inherited ?? fallback, key);
    // A continued job may have ended before ACP applied its default request.
    // A seat value never sets the backend fallback marker.
    if (options[key] === undefined && actual == null && seatValue == null && (recorded[key] == null || previous?.request?.[marker])) settings[marker] = true;
  }
  return settings;
}

async function withMemberClaim(roundtable, threadId, action) {
  let claimedAt = roundtable && !threadId
    ? updateMember(roundtable.roomId, roundtable.persona, { claim: true })?.claimedAt ?? null
    : null;
  const release = () => {
    if (!claimedAt) return;
    const at = claimedAt;
    claimedAt = null;
    try { releaseMemberClaim(roundtable.roomId, roundtable.persona, { claimedAt: at }); } catch { /* preserve original error */ }
  };
  try {
    return await action({ release });
  } catch (error) {
    release();
    throw error;
  }
}

async function handleTask(argv) {
  // Parsing --session updates process.env; keep the inherited transcript's
  // original session identity so a nested host cannot relabel its parent's path.
  const forkSourceEnv = { ...process.env };
  const { options, positionals } = parseCommandInput(argv, nativePermissionOptions({ ...COMMAND_OPTIONS.task,
    internalValueOptions: [...(COMMAND_OPTIONS.task.internalValueOptions ?? []), "agent-type"] }));
  const hasRoleFlags = options.role !== undefined || options["high-stakes"] !== undefined;
  if (hasRoleFlags && NON_FRESH_ROLE_FLAGS.some(flag => options[flag])) throw new Error(FRESH_ROLE_ERROR);
  const declaredAgentType = options["agent-type"];
  if (declaredAgentType !== undefined && !["fugato:codex-native", "fugato:codex-reviewer", "fugato:codex-implementer", "fugato:codex-investigator", "fugato:gemini-native"].includes(declaredAgentType)) {
    throw new Error("--agent-type requires a declared native agent type.");
  }
  if (options.backend !== undefined) normalizeBackend(options.backend);
  if (declaredAgentType === "fugato:gemini-native") {
    if (options.backend !== undefined && options.backend !== "antigravity") throw new Error("The Gemini native worker requires --backend antigravity.");
    options.backend = "antigravity";
  } else if (declaredAgentType !== undefined && options.backend === "antigravity") {
    throw new Error(`The ${declaredAgentType} worker requires --backend codex; dispatch fugato:gemini-native for Antigravity.`);
  }
  const preferences = requireSafetyPreferences();
  const budget = newJobBudget(
    options["max-minutes"] !== undefined ? budgetLimit(options["max-minutes"], "max-minutes") : preferences.default_max_minutes === "off" ? null : preferences.default_max_minutes,
    options["max-tokens"] !== undefined ? budgetLimit(options["max-tokens"], "max-tokens") : preferences.default_max_tokens === "off" ? null : preferences.default_max_tokens
  );
  for (const flag of ["name", "agent-name"]) {
    if (/^(task|review|job)-/i.test(options[flag] ?? "")) {
      if (flag === "name") throw new Error("--name cannot start with task-, review- or job-; these prefixes are reserved for job IDs.");
      delete options[flag];
    }
    if (options[flag] !== undefined && !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(options[flag])) {
      throw new Error(`--${flag} requires 1-64 ASCII letters, digits, _, . or -, starting with a letter or digit.`);
    }
  }
  if (options.name !== undefined && options["agent-name"] !== undefined) throw new Error("Choose --name or --agent-name, not both.");
  const agentName = options["agent-name"] ?? options.name;
  const nativeAgentName = options["agent-name"] !== undefined;
  const dispatchToolUseId = deliveryToolUseId(options);
  const dispatchNonce = options["dispatch-nonce"];
  if (dispatchNonce !== undefined && (!options.direct || !getCurrentClaudeSessionId() || !/^[\w.:%-]{1,1024}$/.test(dispatchNonce))) {
    throw new Error("--dispatch-nonce requires --direct, a session id, and a valid nonce (1-1024 identifier characters).");
  }
  validateDirectOptions(argv, DIRECT_OPTION_CONFLICTS.task, options);
  if (DUET_INVOCATION && (positionals.length || options["prompt-file"] !== undefined)) throw new Error("Pass the fugato task brief only on stdin.");
  if (options.fork) {
    for (const flag of ["to", "thread", "continue", "resume", "resume-last"]) {
      if (options[flag] !== undefined) throw new Error(`--fork cannot be combined with --${flag}. Use --to for a follow-up after the fork completes.`);
    }
  } else if (options.source !== undefined) {
    throw new Error("task --source requires --fork.");
  }

  if (options.direct) {
    seconds(options["timeout-sec"], WAIT_MAX_SEC, "--timeout-sec", WAIT_MAX_SEC);
  }
  let cwd = resolveCommandCwd(options);
  let selectedJob = null;
  let threadBackend = options.backend;
  if (options.to !== undefined) {
    for (const flag of ["thread", "continue", "fresh", "resume", "resume-last"]) {
      if (options[flag] !== undefined) throw new Error(`--to cannot be combined with --${flag}.`);
    }
    const selected = resolveWorkerTarget(cwd, options.to.trim());
    if (selected.job.id === options.to.trim()) selectedJob = selected.job;
    threadBackend = jobBackend(selected.job);
    if (selected.job.jobClass !== "task" || !selected.job.threadId) throw new Error(`Worker ${options.to} has no resumable Codex thread.`);
    options.thread = selected.job.threadId;
    cwd = selected.cwd;
  }
  const explicitThread = options.thread !== undefined && options.to === undefined;
  // Resolve legacy resume aliases before selecting settings or permissions.
  // Bind the handle once so a later lookup cannot select a different thread.
  if (options.resume || options["resume-last"]) {
    if (options.thread !== undefined || options.continue !== undefined || options.fresh) throw new Error("Choose --thread, --continue, --fresh, or --resume/--resume-last; these options cannot be combined.");
    threadBackend = normalizeBackend(options.backend);
    const latest = await resolveLatestTrackedTaskThread(resolveWorkspaceRoot(cwd), { backend: threadBackend });
    if (!latest) throw new Error(`No previous ${threadBackend === "antigravity" ? "Antigravity task session" : "Codex task thread"} was found for this repository.`);
    options.thread = latest.id;
  }
  // --continue <job-id>: one more turn on a stopped/finished job's own thread,
  // inheriting that job's recorded authorization and runtime choices so a
  // replacement worker does not have to reconstruct them.
  let continued = options.continue === undefined ? null : readStoredJob(resolveWorkspaceRoot(cwd), String(options.continue).trim());
  if (options.continue !== undefined) {
    if (!continued) throw new Error(`No stored job found for --continue ${options.continue}.`);
    if (continued.jobClass !== "task" || !continued.threadId) throw new Error(`Job ${continued.id} has no resumable Codex thread; nothing to continue.`);
    if (needsAcpRecovery(continued)) {
      await reconcileLostTurn(resolveWorkspaceRoot(cwd), continued);
      continued = readStoredJob(resolveWorkspaceRoot(cwd), continued.id);
    }
    if (ACTIVE.has(continued.status)) throw new Error(`Job ${continued.id} is still ${continued.status}; wait for it to end (or cancel it) before continuing its thread.`);
    for (const flag of ["backend", "thread", "fresh", "resume", "resume-last", "write", "model", "effort", "fast", "normal", "ultrafast"]) {
      if (options[flag] !== undefined) throw new Error(`--continue inherits the original job's ${flag} setting; do not pass --${flag}.`);
    }
    if (options["approve-browser-origin"]?.length) throw new Error("--continue inherits the original job's approved browser origins; do not pass --approve-browser-origin.");
    if (options["approve-computer-app"]?.length) throw new Error("--continue inherits the original job's approved Computer Use apps; do not pass --approve-computer-app.");
    selectedJob = continued;
  }
  let threadId = continued ? continued.threadId : options.thread?.trim() ?? null;
  const inheritance = threadId ? resolveThreadInheritance(cwd, threadId, {
    selectedJob, backend: threadBackend, continued: Boolean(continued), allowCrossSessionFallback: explicitThread || Boolean(selectedJob)
  }) : null;
  const sourceJob = inheritance?.job;
  const previousRequest = sourceJob?.request;
  if (sourceJob && !continued && options.to === undefined && options.cwd === undefined) cwd = previousRequest?.cwd ?? sourceJob.workspaceRoot ?? cwd;
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  validateTaskRun(cwd, options.run);
  if (continued && options.sandbox !== undefined && startedThreadSettings(continued) && recordedThreadSettings(continued).sandbox) {
    throw new Error("--continue inherits the original job's sandbox setting; do not pass --sandbox.");
  }
  // Handles select thread settings, not another Claude session's permission.
  // Never copy grants added only to the job by runtime answers.
  const grants = requestGrantsInSession(sourceJob);
  const grantRequest = grants ? previousRequest : null;
  const recordedSettings = recordedThreadSettings(sourceJob);
  const backend = normalizeBackend(options.backend ?? inheritance?.backend);
  if (inheritance?.backend && backend !== inheritance.backend) {
    throw new Error("A worker session keeps its original backend. Start a fresh task to change --backend.");
  }
  if (options.role !== undefined || options["high-stakes"]) {
    const { model, effort } = expandRole(effectiveRoleTable({ cwd }), {
      role: options.role, highStakes: options["high-stakes"], model: options.model, effort: options.effort, backend
    });
    const modelBackend = backendForModel(model);
    if (modelBackend !== backend) {
      const agent = modelBackend === "codex" ? "fugato:codex-native" : "fugato:gemini-native";
      throw new Error(`Model ${model} runs on ${modelBackend}. Dispatch ${agent} or select a model for the ${backend} backend.`);
    }
    options.model = model;
    options.effort = effort;
  }
  if (backend === "antigravity" && options["max-tokens"] === undefined && budget.maxTokens !== null) {
    budget.maxTokens = null;
    process.stderr.write("Ignoring the saved default max-tokens for Antigravity: ACP reports token usage only when a turn ends, so Fugato cannot stop a turn at a token budget.\n");
  }
  const recordedSandbox = recordedSettings.sandbox;
  if ((continued || options.thread?.trim()) && !SANDBOX_MODES.includes(recordedSandbox) && options.sandbox === undefined) {
    const message = "No recorded sandbox settings are available for this thread; pass --sandbox explicitly before continuing.";
    const report = directReport({ status: "blocked", summary: message, blockers: [{ code: "thread_settings_unknown", message }] });
    if (options.direct) writeDirectLineSync(report);
    else outputResult(report, true);
    process.exitCode = 2;
    return;
  }
  const approvedBrowserOrigins = normalizeBrowserOrigins(options["approve-browser-origin"] ?? grantRequest?.approvedBrowserOrigins ?? []);
  // Per-call Computer Use approval, like --approve-browser-origin: only the
  // listed bundle ids, only for this job's turn.
  const approvedComputerApps = normalizeBundleIds(options["approve-computer-app"] ?? grantRequest?.approvedComputerApps ?? []);
  const lifecycle = { budget, owner: options.owner, leaseSec: seconds(options["lease-sec"] ?? process.env.CODEX_COMPANION_LEASE_SEC, options.direct ? 1800 : 180, "--lease-sec"), questionTimeoutSec: seconds(options["question-timeout-sec"], 900, "--question-timeout-sec") };
  if ((options.roundtable !== undefined) !== (options.persona !== undefined)) throw new Error("--roundtable and --persona must be supplied together.");
  const previousRoundtable = continued?.request?.roundtable ?? previousRequest?.roundtable
    ?? (options.thread ? latestThreadJob(cwd, options.thread, { backend })?.request?.roundtable : null);
  const roundtable = options.roundtable !== undefined ? { roomId: options.roundtable, persona: options.persona } : previousRoundtable;
  if ((continued || options.thread) && options.roundtable !== undefined &&
      (!previousRoundtable || previousRoundtable.roomId !== roundtable.roomId || previousRoundtable.persona !== roundtable.persona)) {
    throw new Error("A resumed thread keeps its original roundtable/persona binding; start a fresh thread to seat a new member.");
  }
  const seating = roundtable ? validateMember(roundtable.roomId, roundtable.persona, getCurrentClaudeSessionId()) : null;
  if (seating) {
    const seatBackend = seating.member.backend ?? backendForModel(seating.member.model);
    if (seatBackend !== backend) {
      const agent = seatBackend === "antigravity" ? "fugato:gemini-native" : "fugato:codex-native";
      throw new Error(`Roundtable member ${roundtable.persona} runs on ${seatBackend}; dispatch ${agent} (use --backend ${seatBackend}).`);
    }
  }
  if (seating?.member.threadId && seating.member.threadId !== (continued?.threadId ?? options.thread)) throw new Error("Roundtable member already has a thread; continue that thread with --to or --thread.");
  // Member activity always journals to the room's run, never the session's
  // current active run; a room without a run journals nowhere.
  if (seating) {
    const roomRun = seating.room.runId ?? "none";
    if (options.run !== undefined && options.run !== roomRun) throw new Error(`Roundtable ${seating.room.roomId} records its activity in run ${roomRun}; omit --run.`);
    options.run = roomRun;
    const workspace = seating.member.workspace?.path ?? seating.room.workspaceRoot;
    if (fs.realpathSync(cwd) !== fs.realpathSync(workspace)) {
      throw new Error(`Roundtable member ${roundtable.persona} must use its recorded workspace; pass --cwd ${JSON.stringify(workspace)}.`);
    }
  }
  const defaults = backend === "codex" ? readWorkerDefaults() : {};
  const settings = backend === "antigravity" ? antigravityTaskSettings(options, sourceJob, recordedSettings, seating?.member) : {
    model: normalizeRequestedModel(options.model) ?? seating?.member.model ?? recordedSettings.model ?? defaults.model,
    effort: normalizeReasoningEffort(options.effort) ?? seating?.member.effort ?? recordedSettings.effort ?? defaults.effort
  };
  if (settings.model && backendForModel(settings.model) !== backend) {
    const modelBackend = backendForModel(settings.model);
    const agent = modelBackend === "codex" ? "fugato:codex-native" : "fugato:gemini-native";
    throw new Error(backend === "antigravity"
      ? `Antigravity supports only Gemini models (gemini-*). Cannot select '${settings.model}'; dispatch ${agent} for Codex models.`
      : `Model ${settings.model} runs on ${modelBackend}. Dispatch ${agent} or select a model for the ${backend} backend.`);
  }
  if (options.role !== undefined) settings.role = options.role;
  if (options["high-stakes"]) settings.highStakes = true;
  if ([options.fast, options.normal, options.ultrafast].filter(Boolean).length > 1) {
    throw new Error("Choose one of --fast, --normal or --ultrafast.");
  }
  const serviceTier = options.ultrafast ? "ultrafast"
    : options.fast ? "priority"
    : options.normal || options.fast === false || options.ultrafast === false ? null
    : recordedSettings.serviceTier ?? null;
  if (backend === "codex" && serviceTier === "ultrafast" && settings.model) {
    const catalogModel = readModelCache()?.models.find(model => model.slug === settings.model);
    if (Array.isArray(catalogModel?.serviceTiers) && !catalogModel.serviceTiers.includes("ultrafast")) {
      throw new Error(`Model ${settings.model} does not offer the ultrafast tier; use --fast or --normal.`);
    }
  }
  const prompt = readTaskPrompt(cwd, options, positionals);

  const resumeLast = false;
  const fresh = Boolean(options.fresh);
  if (options.thread !== undefined && (!threadId || threadId.startsWith("--"))) {
    throw new Error("Provide a non-empty thread ID for --thread.");
  }
  if (threadId && fresh) {
    throw new Error("Choose --thread, --fresh, or --resume/--resume-last; these options cannot be combined.");
  }
  const contextRequest = previousRequest ?? (threadId ? latestThreadJob(cwd, threadId, { backend })?.request : null);
  const claudeInstructions = prepareClaudeInstructions({
    sessionId: process.env[SESSION_ID_ENV], cwd, sessionCwd: options["session-cwd"],
    previousRequest: contextRequest?.claudeInstructionsBase !== undefined ? { ...contextRequest, developerInstructions: contextRequest.claudeInstructionsBase } : contextRequest,
    resuming: Boolean(threadId), disabled: Boolean(options["no-claude-md"])
  });
  // Permission model: the parent adjusts Codex's sandbox per call with --sandbox
  // (like choosing a permission mode for a native subagent); without it the
  // configured default applies, which is danger-full-access unless the user ran
  // `setup --default-sandbox`. --write survives as a floor (at least
  // workspace-write) and --write=false as an explicit read-only request.
  let write = continued ? Boolean(recordedSandbox && recordedSandbox !== "read-only") : Boolean(options.write);
  let sandbox = continued ? options.sandbox ?? recordedSandbox : options.sandbox;
  if (!continued && sandbox === undefined && options.write === undefined) sandbox = recordedSandbox ?? undefined;
  if (sandbox !== undefined && !SANDBOX_MODES.includes(sandbox)) {
    throw new Error("--sandbox must be read-only, workspace-write, or danger-full-access.");
  }
  if (sandbox === "read-only" && write) throw new Error("--sandbox read-only cannot be combined with --write.");
  requireTaskRequest(prompt, resumeLast, threadId);
  if (!continued && sandbox === undefined) {
    const configured = preferences.default_sandbox ?? BUILTIN_DEFAULT_SANDBOX;
    if (options.write === false) sandbox = "read-only";
    else if (write && configured === "read-only") sandbox = "workspace-write";
    else sandbox = configured;
  }
  const previousPolicy = previousRequest?.permissionPolicy ?? (recordedSandbox === "read-only" && options["claude-permission-mode"] !== undefined ? { sandbox: recordedSandbox } : null);
  const permissionPolicy = taskPermissionPolicy(options, cwd, previousPolicy, preferences);
  if (permissionPolicy) sandbox = permissionPolicy.sandbox;
  const turnSandbox = options["turn-sandbox"];
  const effective = turnSettings(sandbox, permissionPolicy, turnSandbox);
  if (backend === "antigravity") {
    validateAntigravityTask({ options, ...effective, budget });
    if (preferences.permission_mapping === "claude") throw new Error("Antigravity ACP does not support Claude permission mapping. Use a Codex worker while permission mapping is enabled.");
  }
  write = sandbox !== "read-only";
  const agentType = contextRequest?.agentType ?? declaredAgentType ?? (nativeAgentName ? (backend === "antigravity" ? "fugato:gemini-native" : "fugato:codex-native") : null);
  const skillContext = threadId ? { skills: contextRequest?.skills ?? [], text: "" } : prepareClaudeSkills({ agentType, cwd });
  const memoryContext = threadId ? { agentMemory: contextRequest?.agentMemory ?? { enabled: false }, text: "" }
    : prepareAgentMemory({ workspace: workspaceRoot, role: agentType ?? "worker" });
  const claudeInstructionsBase = claudeInstructions.developerInstructions;
  Object.assign(claudeInstructions, { claudeInstructionsBase, agentType, gitContext: gitContext(cwd), skills: skillContext.skills, agentMemory: memoryContext.agentMemory,
    developerInstructions: threadId ? contextRequest?.developerInstructions ?? null : (claudeInstructionsBase ?? "") + skillContext.text + memoryContext.text || null });
  if (roundtable) {
    claudeInstructions.roundtable = roundtable;
    if (!threadId) claudeInstructions.developerInstructions = [claudeInstructions.developerInstructions,
      personaInstructions(roundtable.persona, { roomId: roundtable.roomId, goal: seating.room.goal })].filter(Boolean).join("\n\n");
  }
  let forkRequest = {};
  if (options.fork && !prompt.trim()) throw new Error("Provide the task --fork brief on stdin.");
  const forkOptions = { source: options.source, sessionId: getCurrentClaudeSessionId(), env: forkSourceEnv };
  let forkSourcePath;
  // Reject a missing source before creating a fresh reservation. A replay
  // needs only its nonce, even if the original transcript has since disappeared.
  const validateForkSource = options.fork && dispatchNonce ? () => {
    forkSourcePath = resolveClaudeSessionPath(cwd, forkOptions, forkSourceEnv);
  } : undefined;
  const importFork = async () => {
    const { payload, sourceSha256, importId, forkSlice } = await executeTransfer(cwd, { ...forkOptions, sourcePath: forkSourcePath });
    threadId = payload.threadId;
    forkRequest = { forked: true, forkSourceSha256: sourceSha256, forkSlice, forkImportId: importId,
      forkLabel: "imported Claude conversation (fidelity not verified)" };
  };
  // The browser is unrestricted by default: mirror the saved preference into
  // the browser runtime's own file before Codex starts (a no-op once written).
  if (backend === "codex") {
    const approvalErrors = Object.values(runtimeApprovalErrors());
    if (approvalErrors.length) throw new Error(approvalErrors.map(error => error.message).join("\n"));
    try { ensureBrowserApproval(); } catch (error) {
      if (preferences.browser_approval === "ask") throw new Error(`Could not enforce browser_approval = "ask" in browser/config.toml. ${error.message}`);
      process.stderr.write(`Browser approval preference not applied: ${error.message}\n`);
    }
    // Computer Use: in mirror mode (the default) the apps the user marked "always
    // allow" in their Codex app are copied into the isolated runtime's own
    // approval file (read-only on ~/.codex; a no-op once in step).
    try { ensureComputerUseApproval(); } catch {
      // Retry once. Never start with a stale grant or an unverified allowlist.
      try { ensureComputerUseApproval(); } catch (error) {
        if (!error.computerUseWarning) throw error;
        process.stderr.write(`Computer Use approval preference not applied: ${error.message}\n`);
      }
    }
    // Project instructions: let Codex read CLAUDE.md where no AGENTS.md exists
    // (its own project_doc_fallback_filenames; a no-op once written).
    try { ensureProjectDocs(); } catch (error) { process.stderr.write(`Project instructions preference not applied: ${error.message}\n`); }
  }
  if (options.fork && !dispatchNonce) await importFork();
  const taskMetadata = buildTaskRunMetadata({
    backend,
    prompt,
    resumeLast: Boolean(resumeLast || threadId || options.fork)
  });

  if (options.background || options.detached || options.follow || options.direct) {
    if (backend === "antigravity") ensureAntigravityAvailable(cwd);
    else ensureCodexAvailable(cwd);

    const { job, request, reused, waitOwner } = await withMemberClaim(roundtable, threadId, async ({ release }) => {
      let job = buildTaskJob(workspaceRoot, taskMetadata, effective.sandbox !== "read-only", effective.sandbox, approvedBrowserOrigins, lifecycle, approvedComputerApps, true, { cwd, backend, permissionPolicy: effective.permissionPolicy, continued, threadId, resumeLast, prompt, settings, agentName, nativeAgentName, run: options.run, roundtable, dispatchNonce, dispatchToolUseId, validateForkSource, report: Boolean(options.report || options.detached || options.follow || options.direct) });
      let waitOwner = job.retiredOwnerIds?.[0] ?? job.ownerId;
      if (job.dispatchReused) {
        let claimedLaunch = false;
        // A same-nonce retry can resume a fork reservation whose launcher died
        // after persisting import metadata and before enqueueing. Keep live
        // launchers, adopted/cancelled jobs, and already-enqueued jobs on wait.
        const current = options.fork && dispatchNonce && job.status === "queued" && !job.request && !job.launchAttemptAt && !job.executionClaim
          ? updateJob(workspaceRoot, job.id, latest => {
            const persisted = persistedForkImport(latest);
            if (!persisted || latest.status !== "queued" || latest.request || latest.launchAttemptAt || latest.executionClaim || latest.cancelRequested || latest.retiredOwnerIds?.length) return null;
            if (latest.launcherPid && latest.launcherPid !== process.pid && processAlive(latest.launcherPid)) return null;
            claimedLaunch = true;
            return { launcherPid: process.pid };
          }) : job;
        waitOwner = current.retiredOwnerIds?.[0] ?? current.ownerId;
        if (!claimedLaunch) {
          release();
          return { job: current, request: null, reused: true, waitOwner };
        }
        const persisted = persistedForkImport(current);
        threadId = persisted.threadId;
        forkRequest = persisted.forkRequest;
        job = current;
      } else if (options.fork && dispatchNonce) {
        try {
          await importFork();
          const imported = updateJob(workspaceRoot, job.id, current => {
            if (current.status !== "queued" || current.executionClaim) return null;
            return { threadId, ...forkRequest };
          });
          if (!imported.threadId || !imported.forkImportId) throw new Error("Fork import completed but could not be persisted on its task reservation.");
          job = imported;
        } catch (error) {
          const settled = updateJob(workspaceRoot, job.id, current => current.status === "queued" && !current.executionClaim
            ? abandonedLaunch(current, error.message) : null);
          if (!ACTIVE.has(settled.status)) recordFinishedJob(settled);
          throw error;
        }
      }
      if (options.direct) job.direct = true;
      const request = buildTaskRequest({
        ...claudeInstructions, budget, permissionPolicy, turnSandbox, cwd, backend, settings, serviceTier, prompt, write, sandbox,
        approvedBrowserOrigins, approvedComputerApps, resumeLast, threadId, jobId: job.id,
        report: Boolean(options.report || options.detached || options.follow || options.direct), detached: true
      });
      if (continued) request.continuedFrom = continued.id;
      if (options.run !== undefined) request.run = options.run;
      if (inheritance?.details) request.settingsInheritance = inheritance.details;
      Object.assign(request, forkRequest);
      if (roundtable) updateMember(roundtable.roomId, roundtable.persona, { status: "active", jobIds: [job.id], ...(threadId ? { threadId } : {}) });
      return { job, request, reused: false, waitOwner };
    });
    if (reused) {
      await waitForJob(workspaceRoot, job, { native: options[deferAck], owner: waitOwner, timeoutSec: options["timeout-sec"], direct: true, quiet: options.quiet, toolUseId: dispatchToolUseId });
      return;
    }
    const { payload, launchToken } = enqueueBackgroundTask(cwd, job, request, options.follow || options.direct ? waitOwner : null);
    if (options.follow || options.direct) {
      // Native-like single call: submit, then stay attached as the owner until the
      // job ends, needs an answer, or the wait budget runs out.
      await waitForJob(workspaceRoot, job, { native: options[deferAck], owner: waitOwner, launchToken, timeoutSec: options["timeout-sec"], feedLimit: options["feed-limit"], json: options.json, direct: options.direct, quiet: options.quiet, toolUseId: dispatchToolUseId });
      return;
    }
    if (options.detached) {
      // Return quickly even if a model/provider is slow. Missing handles remain
      // null and are published by wait as soon as the runtime acknowledges them.
      for (const deadline = Date.now() + 1200; Date.now() < deadline;) {
        const current = readStoredJob(workspaceRoot, job.id);
        Object.assign(payload, progressSnapshot(current));
        if (current.turnId || !ACTIVE.has(current.status) || current.pendingQuestion) break;
        await sleep(50);
      }
    }
    outputCommandResult(payload, renderQueuedTaskLaunch(payload), options.json);
    return;
  }

  const job = await withMemberClaim(roundtable, threadId, () => {
    const job = buildTaskJob(workspaceRoot, taskMetadata, effective.sandbox !== "read-only", effective.sandbox, approvedBrowserOrigins, lifecycle, approvedComputerApps, false, { cwd, backend, permissionPolicy: effective.permissionPolicy, continued, threadId, resumeLast, prompt, settings, agentName, nativeAgentName, run: options.run, roundtable, dispatchToolUseId, report: Boolean(options.report) });
    job.request = buildTaskRequest({ ...claudeInstructions, budget, permissionPolicy, turnSandbox, cwd, backend, settings, serviceTier, prompt, write, sandbox, approvedBrowserOrigins, approvedComputerApps, resumeLast, threadId, jobId: job.id, report: Boolean(options.report) });
    if (options.run !== undefined) job.request.run = options.run;
    if (inheritance?.details) job.request.settingsInheritance = inheritance.details;
    Object.assign(job.request, forkRequest);
    if (roundtable) updateMember(roundtable.roomId, roundtable.persona, { status: "active", jobIds: [job.id], ...(threadId ? { threadId } : {}) });
    return job;
  });
  await runForegroundCommand(
    job,
    (progress) =>
      executeTaskRun({
        ...claudeInstructions,
        workspaceRoot,
        permissionPolicy,
        turnSandbox,
        cwd,
        backend,
        ...settings,
        serviceTier,
        prompt,
        write,
        sandbox,
        approvedBrowserOrigins,
        approvedComputerApps,
        resumeLast,
        threadId,
        jobId: job.id,
        report: Boolean(options.report),
        onProgress: progress
      }),
    { json: options.json, report: Boolean(options.report) }
  );
}

async function handleTransfer(argv) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["cwd", "source"],
    booleanOptions: ["json"]
  });
  validatePositionalArity(positionals, 0, "transfer");

  const cwd = resolveCommandCwd(options);
  const { payload, rendered } = await executeTransfer(cwd, {
    source: options.source, sessionId: getCurrentClaudeSessionId()
  });
  outputCommandResult(payload, rendered, options.json);
}

async function handleTaskWorker(argv) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["cwd", "job-id"]
  });
  validatePositionalArity(positionals, 0, "task-worker");

  if (!options["job-id"]) {
    throw new Error("Missing required --job-id for task-worker.");
  }

  const cwd = resolveCommandCwd(options);
  const workspaceRoot = resolveCommandWorkspace(options);
  let storedJob = readStoredJob(workspaceRoot, options["job-id"]);
  if (!storedJob) {
    throw new Error(`No stored job found for ${options["job-id"]}.`);
  }

  // A launcher can lose its PID receipt after spawning us, then start a
  // fallback worker. Only the claimant may enter the runtime. Reclaim only a
  // queued job: a dead worker that already started may still have a live turn.
  let claimed = false;
  storedJob = updateJob(workspaceRoot, storedJob.id, current => {
    if (current.status !== "queued" || (current.executionClaim && processAlive(current.executionClaim.pid))) return null;
    claimed = true;
    return { executionClaim: { pid: process.pid, at: nowIso() }, pid: process.pid };
  });
  if (!claimed) {
    appendLogLine(storedJob.logFile, "Execution already claimed or job no longer queued; duplicate worker exiting.");
    return;
  }

  const request = storedJob.request;
  if (!request || typeof request !== "object") {
    throw new Error(`Stored job ${options["job-id"]} is missing its task request payload.`);
  }

  const { logFile, progress } = createTrackedProgress(
    {
      ...storedJob,
      workspaceRoot
    },
    {
      logFile: storedJob.logFile ?? null
    }
  );
  await runTrackedJob(
    {
      ...storedJob,
      workspaceRoot,
      logFile
    },
    () =>
      executeTaskRun({
        ...request,
        workspaceRoot,
        onProgress: progress
      }),
    { logFile }
  );
}

function processAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code !== "ESRCH"; }
}

function abandonedLaunch(job, errorMessage) {
  const completedAt = nowIso();
  const reason = job.cancelRequested?.reason;
  const status = reason ? reason === "cancelled_by_user" ? "cancelled" : "interrupted" : "failed";
  return { status, phase: status, pid: null, completedAt, errorMessage, summary: errorMessage,
    recovered: true, recoveredAt: completedAt, turnResolution: "notStarted",
    recovery: { status: "recovered", source: "launcher-liveness", threadId: job.threadId ?? null, turnId: null,
      turnStatus: "notStarted", detail: errorMessage },
    result: { status: 1, threadId: job.threadId ?? null, turnId: null, turnStatus: "notStarted", turnEnded: true, error: errorMessage,
      ...(reason ? { workerStatus: status, interruptionReason: reason, interruptionConfirmed: true } : {}) } };
}

function restoreMissingTaskRecord(workspaceRoot, job) {
  const stored = readStoredJob(workspaceRoot, job.id);
  const snapshot = stored ?? job;
  if (snapshot.jobClass !== "task" || !ACTIVE.has(snapshot.status) || (stored && snapshot.status !== "queued")) return snapshot;
  const unstarted = latest => latest.status === "queued" && !latest.turnId && !latest.turnSubmission && !latest.startedAt;
  if (stored && (!unstarted(stored) || processAlive(stored.pid) ||
      (!stored.pid && stored.launchAttemptAt && !stored.launchUncertainAt && processAlive(stored.launcherPid)))) return stored;
  return updateJob(workspaceRoot, job.id, latest => {
    const hasPrivate = fs.existsSync(resolveJobFile(workspaceRoot, job.id));
    if (unstarted(latest)) {
      // Older launchers recorded a successful handshake only in the index.
      const legacyPid = hasPrivate && !latest.launchAttemptAt && !latest.pid
        ? listJobs(workspaceRoot).find(candidate => candidate.id === job.id)?.pid : null;
      const childPid = latest.executionClaim?.pid || latest.pid || legacyPid || job.pid;
      if (processAlive(childPid)) return null;
      if (!childPid) {
        if (!latest.launchUncertainAt && processAlive(latest.launcherPid)) return null;
        // A launcher can die after spawning but before storing its PID. Give
        // that child time to claim; the state lock fences a later arrival.
        if (hasPrivate || !latest.launcherPid) {
          const graceFrom = latest.launchUncertainAt ?? latest.launchAttemptAt ?? latest.createdAt;
          if (!(Date.now() - Date.parse(graceFrom) >= 60000)) return null;
        }
      }
      return abandonedLaunch(latest, "Launch was abandoned before a worker started its turn.");
    }
    if (hasPrivate) return null;
    // A started task may still have a server turn. Restore enough state for
    // exact-turn recovery/cancellation, without declaring that turn finished.
    if (ACTIVE.has(latest.status) && latest.pid && !processAlive(latest.pid)) {
      return { status: "failed", phase: "failed", pid: null, completedAt: nowIso(), privateRecordRestored: true,
        errorMessage: "Worker exited before its turn outcome was recorded." };
    }
    return null;
  });
}

function recordTurnResolution(workspaceRoot, stored, outcome, recovery, isCurrent = () => true) {
  updateJob(workspaceRoot, stored.id, latest => isCurrent(latest) && unresolvedTask(latest) && latest.threadId === stored.threadId && latest.turnId === stored.turnId
    ? { turnResolution: outcome, recovery } : null);
  return { outcome, recovery };
}

async function handleInferredTurnRecheck(argv) {
  // Internal only: the scheduler supplies an exact job ID and canonical root.
  const [jobId, cwdFlag, workspaceRoot] = argv;
  if (argv.length !== 3 || !jobId || path.basename(jobId) !== jobId || cwdFlag !== "--cwd" || !path.isAbsolute(workspaceRoot)) return;
  const eligible = job => unconfirmedInferredTask(job) && job.inferredRecheck
    && job.threadId === job.inferredRecheck.threadId && job.turnId === job.inferredRecheck.turnId
    && job.completedAt === job.inferredRecheck.completedAt;
  const delay = (name, fallback) => {
    const value = Number(process.env[name]);
    return Number.isSafeInteger(value) && value > 0 && value <= 2147483647 ? value : fallback;
  };
  try {
    // Scheduled jobs already have private records. Do not import or restore a
    // deleted job through the user-facing legacy lookup path.
    const jobFile = path.join(resolveStateDir(workspaceRoot), "jobs", `${jobId}.json`);
    const read = () => fs.existsSync(jobFile) ? JSON.parse(fs.readFileSync(jobFile, "utf8")) : null;
    const original = read();
    if (!eligible(original) || original.inferredRecheck.claimedAt) return;
    let claimed = false;
    updateJob(workspaceRoot, jobId, current => {
      if (!fs.existsSync(jobFile) || !eligible(current) || current.inferredRecheck.claimedAt
        || current.inferredRecheck.scheduledAt !== original.inferredRecheck.scheduledAt) return null;
      claimed = true;
      return { inferredRecheck: { ...current.inferredRecheck, claimedAt: nowIso(), pid: process.pid } };
    });
    if (!claimed) return;
    const isCurrent = job => fs.existsSync(jobFile) && eligible(job) && job.inferredRecheck.pid === process.pid
      && job.inferredRecheck.scheduledAt === original.inferredRecheck.scheduledAt;
    for (const ms of [delay("CODEX_COMPANION_INFERRED_RECHECK_MS", 15000), delay("CODEX_COMPANION_INFERRED_RECHECK_RETRY_MS", 45000)]) {
      await new Promise(resolve => setTimeout(resolve, ms));
      const current = read();
      if (!isCurrent(current)) return;
      const result = await reconcileLostTurn(workspaceRoot, current, { isCurrent, privateWhenBusy: true });
      if (result.outcome !== "in_progress" && result.recovery?.status !== "unreachable") return;
    }
  } catch { /* Optional recovery must never surface a helper failure to the user. */ }
}

function acpTurnEnd(job) {
  const turnResolution = job.turnSubmission === null ? "notStarted" : "unknown";
  const detail = turnResolution === "notStarted"
    ? "The worker stopped before submitting the Antigravity prompt."
    : "The owned Antigravity process exited without a confirmed prompt result. The turn outcome is unknown. The assignment has not been replayed.";
  return { turnEnded: true, turnResolution, interruptionConfirmed: false,
    recovery: { status: "recovered", source: "antigravity-acp", threadId: job.threadId ?? null,
      turnId: job.turnId ?? null, turnStatus: turnResolution, detail } };
}

// A record can still need its final status published after its turn has
// already ceased to block the session. Leave unclaimed queued launches alone.
function needsAcpRecovery(job) {
  return isAntigravityJob(job) && job.jobClass === "task" && !job.recovered && !job.result?.turnEnded
    && (ACTIVE.has(job.status) ? Boolean(job.pid) : ["failed", "interrupted", "cancelled"].includes(job.status))
    && !processAlive(job.pid);
}

function readEndedAcpResult(job, artifacts) {
  if (!job.threadId || !job.turnId) return null;
  try {
    const result = JSON.parse(fs.readFileSync(artifacts.resultFile, "utf8"));
    if (result?.backend !== "antigravity" || result.jobId !== job.id || result.threadId !== job.threadId ||
        result.turnId !== job.turnId || result.turnEnded !== true || !Number.isInteger(result.status) ||
        typeof result.rawOutput !== "string") return null;
    const ownReason = result.interruptionReason;
    const turnResolution = result.turnResolution ?? (ownReason ? result.interruptionConfirmed ? "interrupted" : "unknown"
      : result.status === 0 ? "completed" : "failed");
    const reason = ownReason || job.cancelRequested?.reason;
    const stopStatus = reason === "cancelled_by_user" ? "cancelled" : "interrupted";
    if (reason && !ownReason) {
      // Cancellation won the publication lock after the worker saved its
      // result. Preserve the actual turn outcome across a retry of recovery.
      Object.assign(result, { status: 1, workerStatus: stopStatus, turnResolution,
        interruptionReason: reason, interruptionConfirmed: result.interruptionConfirmed === true });
      const temporary = artifacts.resultFile + "." + randomUUID() + ".tmp";
      try {
        fs.writeFileSync(temporary, JSON.stringify(result, null, 2) + "\n", { flag: "wx", mode: 0o600 });
        fs.renameSync(temporary, artifacts.resultFile);
      } finally {
        fs.rmSync(temporary, { force: true });
      }
    }
    const report = buildWorkerReport(result, { jobId: job.id, ...artifacts });
    const status = reason ? stopStatus : report.status;
    if (reason) Object.assign(report, continuationReport(job));
    const recovery = result.recovery ?? { status: "recovered", source: "result-artifact", threadId: job.threadId,
      turnId: job.turnId, turnStatus: turnResolution, detail: "Recovered the matching final Antigravity result saved before the worker exited." };
    const completedAt = job.completedAt ?? nowIso();
    return { ...artifacts, status, phase: status === "completed" ? "done" : status, completedAt, pid: null,
      recovered: true, recoveredAt: nowIso(), recovery, turnEnded: true, turnResolution,
      interruptionConfirmed: result.interruptionConfirmed === true, errorMessage: result.error ?? null,
      result: { ...result, ...artifacts, workerStatus: status }, report: { ...report, status, recovery },
      summary: snippet(firstMeaningfulLine(redactActivity(result.rawOutput), result.error ?? recovery.detail), 300) };
  } catch (error) {
    if (error.code === "ENOENT" || error instanceof SyntaxError || error instanceof TypeError) return null;
    throw error;
  }
}

function reconcileAcpTurn(workspaceRoot, stored, isCurrent) {
  const current = updateJob(workspaceRoot, stored.id, latest => {
    if (!isCurrent(latest) || !needsAcpRecovery(latest)) return null;
    const artifacts = taskArtifactPaths(workspaceRoot, latest.id);
    const ended = readEndedAcpResult(latest, artifacts);
    if (ended) return ended;
    const reason = latest.result?.interruptionReason ?? latest.cancelRequested?.reason;
    const status = reason ? reason === "cancelled_by_user" ? "cancelled" : "interrupted"
      : ACTIVE.has(latest.status) ? "failed" : latest.status;
    const stopped = { status, phase: status, completedAt: latest.completedAt ?? nowIso(), pid: null };
    const gone = acpProcessGone(latest);
    if (!gone && latest.turnSubmission !== null) {
      const detail = "The Antigravity worker exited without a prompt result. Exit of its owned ACP process is unconfirmed.";
      return { ...stopped, turnResolution: "unknown", recovery: { status: "unknown", source: "antigravity-acp", detail } };
    }
    const end = acpTurnEnd(latest);
    const result = { status: 1, backend: "antigravity", threadId: latest.threadId ?? null, turnId: latest.turnId ?? null,
      error: latest.errorMessage ?? end.recovery.detail, ...latest.result, ...end, workerStatus: status,
      ...(reason ? { interruptionReason: reason } : {}) };
    // A crash between the artifact write and terminal publication can leave
    // captured output on disk. Keep it available for inspection.
    if (!fs.existsSync(artifacts.rawOutputFile)) fs.writeFileSync(artifacts.rawOutputFile, result.rawOutput ?? "", { mode: 0o600 });
    fs.writeFileSync(artifacts.resultFile, JSON.stringify(result, null, 2) + "\n", { mode: 0o600 });
    const report = { ...(latest.report ?? buildWorkerReport(result, { jobId: latest.id, ...artifacts })),
      status, ...end, ...(reason ? { interruptionReason: reason, ...continuationReport(latest) } : {}), summary: end.recovery.detail };
    return { ...stopped, ...artifacts, ...end, ...(gone ? { acpProcessExited: true } : {}),
      recovered: true, recoveredAt: nowIso(), result, report, summary: end.recovery.detail };
  });
  if (current.recovered) recordFinishedJob(current);
  return { outcome: current.turnResolution ?? "unknown", result: current.result, recovery: current.recovery };
}

function hasCapturedAnswer(result) {
  return Boolean(result?.structured || (typeof result?.rawOutput === "string" && result.rawOutput.trim()));
}

export async function reconcileLostTurn(workspaceRoot, job, { turnResult = null, interruptRequested = false, admittingJobId = null, isCurrent = () => true, privateWhenBusy = false, deadline = null } = {}) {
  let stored = restoreMissingTaskRecord(workspaceRoot, job);
  if (!isCurrent(stored)) return { outcome: "unknown" };
  // Each ACP connection owns one process. A second connection cannot read
  // the lost turn's result, including through a session/load history replay.
  if (needsAcpRecovery(stored)) return reconcileAcpTurn(workspaceRoot, stored, isCurrent);
  if (!unresolvedTask(stored)) {
    return { outcome: stored?.recovered ? stored.recovery?.turnStatus ?? stored.status : "unknown", result: stored?.result };
  }
  if (jobBackend(stored) === "antigravity") {
    return { outcome: "unknown", recovery: stored.recovery };
  }
  // A queued launch without a PID is not evidence of a dead worker. Legacy
  // terminal records without turn handles must also retain their outcome.
  const deadBeforeTurn = !stored.turnId && (stored.status === "failed" || (ACTIVE.has(stored.status) && stored.pid)
    || (stored.turnSubmission && ["cancelled", "interrupted"].includes(stored.status)));
  if (!stored.turnId && !deadBeforeTurn) {
    return { outcome: "unknown", recovery: { status: "unknown", detail: "No exact thread/turn handle was recorded. Inspect the job log; do not automatically rerun the task." } };
  }
  try {
    releaseStaleTaskComputerGrants(stored.threadId);
    // The wrapper is dead even when its server turn cannot yet be read. Keep
    // the turn unresolved, but never advertise the dead PID as a running job.
    if (ACTIVE.has(stored.status) && stored.pid && !processAlive(stored.pid)) {
      stored = updateJob(workspaceRoot, stored.id, latest => isCurrent(latest) && unresolvedTask(latest) && ACTIVE.has(latest.status) && !processAlive(latest.pid)
        ? { status: "failed", phase: "failed", pid: null, completedAt: nowIso(), errorMessage: "Worker exited before its turn outcome was recorded." } : null);
    }
    let result = turnResult ?? (stored.threadId ? await readAppServerTurn(workspaceRoot, stored, {
      admittingJobId, privateWhenBusy: privateWhenBusy || Boolean(admittingJobId), deadline
    }) : { turnStatus: "notStarted" });
    if (!result) return recordTurnResolution(workspaceRoot, stored, "unknown", { status: "unknown", detail: "The recorded turn is not readable. It may not have been persisted; do not automatically rerun it." }, isCurrent);
    const ambiguous = { turnResolution: "unknown", recovery: { status: "unknown", detail: "The thread's recorded ownership is incomplete or ambiguous; no turn was attributed to this job." } };
    const attributionConfirmed = latest => {
      if (result.turnStatus === "notStarted" && stored.turnSubmission === null) return latest.turnSubmission === null;
      if (!latest.threadId || latest.turnId) return true;
      const inventory = recordedThreadJobs(latest.threadId, "codex");
      return result.turnId ? uniqueTurnAttribution(latest, { id: result.turnId, startedAt: result.turnStartedAt }, inventory, admittingJobId) : inventory.complete;
    };
    if (!stored.turnId) {
      if (result.turnStatus === "inProgress") {
        const recovery = { status: "running", source: "thread/read", threadId: stored.threadId, turnId: result.turnId, turnStatus: "inProgress",
          detail: "The worker exited before recording its turn handle; found an unclaimed in-progress turn." };
        const current = updateJob(workspaceRoot, stored.id, latest => {
          if (!isCurrent(latest) || !unresolvedTask(latest) || latest.threadId !== stored.threadId || latest.turnId) return null;
          // Revalidate all owners and competing start windows before attaching
          // a handle. A dead wrapper still owns its recorded server turn.
          return attributionConfirmed(latest) ? { turnId: result.turnId, turnResolution: "in_progress", recovery } : ambiguous;
        });
        return { outcome: current.turnResolution ?? "unknown", recovery: current.recovery };
      }
      if (result.turnStatus === "notStarted") {
        result = { status: 1, threadId: stored.threadId, turnId: null, turnStatus: "notStarted", turnEnded: true,
          finalMessage: "", touchedFiles: [], error: { message: "worker exited before starting its turn" } };
      }
    }
    if (result.turnStatus === "inProgress") return recordTurnResolution(workspaceRoot, stored, "in_progress", { status: "running", detail: "The wrapper stopped; the recorded Codex turn is still in progress." }, isCurrent);
    if (!["completed", "failed", "interrupted", "notStarted"].includes(result.turnStatus)) return recordTurnResolution(workspaceRoot, stored, "unknown", { status: "unknown", detail: `Unrecognized turn status: ${result.turnStatus}` }, isCurrent);
    // A later recovery cannot compare against the current tree: subsequent
    // turns may have edited it. Keep exact-turn events and mark coverage partial.
    Object.assign(result, {
      preExistingChanges: stored.preExistingChanges ?? [],
      fileTracking: { status: "partial", basis: result.turnStatus === "notStarted" ? "The worker exited without starting a turn; no end-of-turn workspace snapshot survived." : "Recovered exact-turn file-change events only; no end-of-turn workspace snapshot survived." },
      sandbox: stored.sandbox ?? "unknown", approvalPolicy: stored.approvalPolicy ?? "unknown",
      approvedBrowserOrigins: stored.approvedBrowserOrigins ?? [], approvedComputerApps: stored.approvedComputerApps ?? []
    });
    let recovered = false;
    const current = updateJob(workspaceRoot, stored.id, latest => {
      // A concurrent status/result/wait may already have resolved this record.
      // Do not overwrite its outcome, timestamps, artifacts or a changed handle.
      if (!isCurrent(latest) || !unresolvedTask(latest) || latest.threadId !== stored.threadId || latest.turnId !== stored.turnId) return null;
      if (!attributionConfirmed(latest)) return ambiguous;
      const provenance = { recovered: true, recoveredAt: nowIso(), completedAt: result.turnStatus === "notStarted" ? nowIso() : result.turnEndedAt ?? latest.completedAt ?? null,
        recovery: { status: "recovered", source: result.turnStatus === "notStarted" && stored.turnSubmission === null ? "submission-record" : stored.threadId ? "thread/read" : "worker-liveness", threadId: stored.threadId ?? null, turnId: result.turnId ?? stored.turnId, turnStatus: result.turnStatus,
          originalError: latest.errorMessage ?? latest.result?.error ?? null, wrapperEndedAt: latest.completedAt ?? null, turnEndedAt: result.turnEndedAt ?? null,
          ...(interruptRequested ? { interruptRequested: true } : {}),
          detail: result.turnStatus === "notStarted"
            ? stored.turnSubmission === null ? "The worker exited before recording a turn submission; no turn was sent."
              : !stored.threadId ? "The worker exited before recording a thread handle; no turn was submitted."
              : "Read the thread with turns; no unclaimed turn started during this job."
            : "Fetched the exact persisted turn without rerunning it." } };
      const stopReason = latest.result?.interruptionReason || latest.report?.interruptionReason || latest.interruptionReason
            || (latest.cancelRequested ? latest.cancelRequested.reason || "cancelled_by_user" : null)
            || (interruptRequested ? "cancelled_by_user" : null)
            || (latest.ownerDetachReason != null && latest.ownerDetachReason !== "returned" ? "owner_stopped" : null);
      if (["completed", "needs_input", "blocked"].includes(latest.status) && latest.result?.inferredCompletion === true) {
        // Resolving the leftover turn must not replace the already captured
        // answer with missing or partial items from persisted server history.
        // Stops persist their intent before interrupting (cancel, runtime stop),
        // and an owner stop leaves a non-returned detach. Without either, the
        // worker reconciling its own leftover turn (owner still attached) or a
        // returned owner means the broker ended the turn after the answer.
        const ownerStopped = latest.ownerDetachReason != null && latest.ownerDetachReason !== "returned";
        const completedAfterAnswer = result.turnStatus === "interrupted"
          && hasCapturedAnswer(latest.result)
          && !stopReason && !ownerStopped;
        const status = result.turnStatus === "failed" ? "failed"
          : stopReason ? stopReason === "cancelled_by_user" ? "cancelled" : "interrupted"
          : result.turnStatus === "completed" || completedAfterAnswer ? latest.status : result.turnStatus;
        const exitStatus = exitCodeForReport(status);
        if (completedAfterAnswer) provenance.recovery.detail = "The leftover turn was interrupted after the final answer was captured; no stop was requested.";
        if (stopReason) provenance.recovery.interruptRequested = true;
        const interruption = stopReason
          ? { interruptionReason: stopReason, interruptionConfirmed: true } : {};
        const payload = { ...latest.result, ...provenance, ...interruption, status: exitStatus,
          workerStatus: status, turnStatus: result.turnStatus, turnEnded: true,
          ...(result.error?.message ? { error: result.error.message } : {}) };
        const report = { ...(latest.report ?? buildWorkerReport(latest.result, { jobId: stored.id,
          rawOutputFile: latest.rawOutputFile, resultFile: latest.resultFile })), ...provenance, ...interruption,
          status, exitCode: exitStatus };
        persistTaskArtifacts(workspaceRoot, stored.id, payload);
        recovered = true;
        return { ...provenance, ...interruption, status, phase: status === "completed" ? "done" : status,
          turnResolution: result.turnStatus, pid: null, errorMessage: result.error?.message ?? null, result: payload, report };
      }
      if (["interrupted", "cancelled"].includes(latest.status) && latest.result) {
        // The owner's stopped outcome remains authoritative. A later server
        // result only establishes that this exact turn no longer blocks reuse.
        provenance.completedAt = latest.completedAt ?? null;
        const payload = { ...latest.result, ...provenance, turnEnded: true, interruptionConfirmed: true };
        const report = { ...(latest.report ?? buildWorkerReport(latest.result, { jobId: stored.id,
          rawOutputFile: latest.rawOutputFile, resultFile: latest.resultFile })), ...provenance,
          status: latest.status, interruptionConfirmed: true };
        persistTaskArtifacts(workspaceRoot, stored.id, payload);
        recovered = true;
        return { ...provenance, turnId: result.turnId ?? latest.turnId, turnResolution: result.turnStatus, interruptionConfirmed: true, pid: null, result: payload, report };
      }
      Object.assign(result, provenance);
      if (stopReason || result.turnStatus === "interrupted") {
        // For a failed job with a result, unresolvedTask above established a
        // transport loss (including legacy diagnostics). A dead wrapper alone
        // is insufficient evidence. Recorded Fugato stops always take precedence.
        const reason = stopReason ?? (latest.status === "failed" && latest.result ? "codex_runtime_restarted" : null);
        if (reason) Object.assign(result, { status: 1, interruptionReason: reason, interruptionConfirmed: true });
        if (stopReason && result.turnStatus !== "notStarted") provenance.recovery.interruptRequested = true;
      }
      const execution = buildTaskExecution(result, { ...latest.request, cwd: workspaceRoot, jobId: stored.id, write: latest.write,
        report: latest.request?.report ?? Boolean(parseStructuredReport(result.finalMessage)) });
      recovered = true;
      return { ...provenance, turnId: result.turnId ?? stored.turnId, turnResolution: result.turnStatus, status: execution.jobStatus, phase: execution.jobStatus === "completed" ? "done" : execution.jobStatus,
        pid: null, errorMessage: result.error?.message ?? null, summary: execution.summary,
        rawOutputFile: execution.payload.rawOutputFile, resultFile: execution.payload.resultFile,
        result: execution.payload, report: execution.report, rendered: execution.rendered };
    });
    if (recovered || isCurrent(current)) recordFinishedJob(current);
    if (recovered) appendLogLine(current.logFile, stored.turnId ? `Recovered recorded turn ${stored.turnId}; status ${current.status}. No new turn submitted.` : "Resolved dead worker before turn start from thread/read. No new turn submitted.");
    return { outcome: current.recovered ? current.recovery?.turnStatus ?? current.status : "unknown", result: current.result, recovery: current.recovery };
  } catch (error) {
    return recordTurnResolution(workspaceRoot, stored, "unknown", { status: "unreachable", detail: error.message }, isCurrent);
  }
}

async function refreshJobSnapshot(cwd, reference) {
  const snapshot = buildSingleJobSnapshot(cwd, reference);
  const { workspaceRoot, job } = snapshot;
  const stored = restoreMissingTaskRecord(workspaceRoot, job);
  if (stored) recordFinishedJob(stored);
  if (!needsAcpRecovery(stored) && !unresolvedTask(stored)) {
    const refreshed = buildSingleJobSnapshot(cwd, job.id);
    const reviewRecovery = stored?.jobClass === "review" && stored.recovered && stored.recovery ? stored.recovery : null;
    return { ...refreshed, ...(reviewRecovery ? { recovery: reviewRecovery } : {}) };
  }
  const { recovery } = await reconcileLostTurn(workspaceRoot, job);
  // A concurrent reader may have recovered while this read was unavailable.
  // Prefer its committed terminal result over our transient recovery notice.
  const latest = readStoredJob(workspaceRoot, job.id);
  let notice = latest?.recovered ? latest.recovery : recovery;
  if (notice && unresolvedTask(latest ?? stored)) {
    const { recoveryCommand, cancelCommand } = threadBusyBlocker(workspaceRoot, latest ?? stored);
    notice = { ...notice, recoveryCommand, cancelCommand };
  }
  return { ...buildSingleJobSnapshot(cwd, job.id), ...(notice ? { recovery: notice } : {}) };
}

async function handleStatus(argv) {
  const { options, positionals } = parseCommandInput(argv, COMMAND_OPTIONS.status);
  validatePositionalArity(positionals, 1, "status");
  const timeoutMs = options["timeout-ms"] === undefined ? DEFAULT_STATUS_WAIT_TIMEOUT_MS : Number(options["timeout-ms"]);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0 || options["timeout-ms"]?.trim() === "") {
    throw new Error("--timeout-ms must be a non-negative integer in milliseconds.");
  }

  let cwd = resolveCommandCwd(options);
  let reference = options.thread ?? positionals[0] ?? "";
  if (!reference) {
    const workspace = resolveWorkspaceRoot(cwd);
    for (const job of listJobs(workspace)) {
      try { restoreMissingTaskRecord(workspace, job); }
      catch { /* Keep the index listing when a private record is unavailable. */ }
    }
  }
  if (options["dispatch-nonce"] !== undefined) {
    const nonce = options["dispatch-nonce"].trim();
    if (!nonce || !options.all || !options.json || reference || options.wait || options.owner) throw new Error("--dispatch-nonce requires status --all --json with a non-empty nonce and no job selector.");
    const workspace = resolveWorkspaceRoot(cwd), session = getCurrentClaudeSessionId()?.trim() || null;
    const label = session || "unknown";
    const jobs = sortJobsNewestFirst(listJobs(workspace).filter(job => job.dispatchNonce === nonce &&
      dispatchSession(job) === session))
      .map(job => ({ ...buildSingleJobSnapshot(workspace, job.id).job, sessionLabel: label.length > 13 ? `${label.slice(0, 8)}…${label.slice(-4)}` : label }));
    const report = buildStatusSnapshot(cwd, { all: true });
    report.roles = effectiveRoleTable({ cwd });
    report.running = jobs.filter(job => ACTIVE.has(job.status));
    const ended = jobs.filter(job => !ACTIVE.has(job.status));
    report.latestFinished = ended[0] ?? null;
    report.recent = ended.slice(1);
    report.historyOmitted = 0;
    report.usageTotals = summarizeJobUsage(report.workspaceRoot, jobs);
    outputResult(report, true);
    return;
  }
  if (reference) ({ cwd, reference } = resolveWorkerTarget(cwd, reference, { legacyReferences: true, selector: options.thread !== undefined ? "thread" : "worker" }));
  if (reference) {
    const selected = buildSingleJobSnapshot(cwd, reference);
    const renewed = renewLease(selected.workspaceRoot, selected.job.id, options.owner);
    if (reportMovedOwner(renewed, options.owner, options.json)) return;
    let renewalTimer, renewalError, snapshot;
    const parentPid = process.ppid;
    const deadline = Date.now() + timeoutMs;
    const scheduleRenewal = current => {
      if (!options.wait || !options.owner || !ACTIVE.has(current.status) || current.ownerId !== options.owner ||
          current.cancelRequested || process.ppid !== parentPid || Date.now() >= deadline) return;
      renewalTimer = setTimeout(() => {
        if (process.ppid !== parentPid || Date.now() >= deadline) return;
        try { scheduleRenewal(renewLease(selected.workspaceRoot, selected.job.id, options.owner)); }
        catch (error) { renewalError = error; }
      }, Math.min(1000, (current.leaseSec ?? 180) * 250, deadline - Date.now()));
    };
    try {
      // Renewal must not depend on the snapshot polling interval or a slow recovery read.
      scheduleRenewal(renewed);
      snapshot = options.wait
        ? await waitForSingleJobSnapshot(cwd, reference, {
            timeoutMs, deadline,
            pollIntervalMs: options["poll-interval-ms"], owner: options.owner
          })
        : await refreshJobSnapshot(cwd, reference);
      if (renewalError) throw renewalError;
    } finally { clearTimeout(renewalTimer); }
    if (reportMovedOwner(snapshot.job, options.owner, options.json)) return;
    outputCommandResult(snapshot, `${renderJobStatusReport(snapshot.job)}${snapshot.recovery ? `Recovery: ${snapshot.recovery.detail}\n` : ""}`, options.json);
    return;
  }

  if (options.wait) {
    throw new Error("`status --wait` requires a job id.");
  }

  const report = buildStatusSnapshot(cwd, { all: options.all });
  report.roles = effectiveRoleTable({ cwd });
  const rendered = renderStatusPayload(report, options.json, { all: options.all });
  outputResult(options.json || !report.historyOmitted ? rendered
    : `${rendered}\nOlder finished jobs omitted in this scope: ${report.historyOmitted}\n`, options.json);
}

async function handleResult(argv) {
  const { options, positionals } = parseCommandInput(argv, {
    ...COMMAND_OPTIONS.result, booleanOptions: [...COMMAND_OPTIONS.result.booleanOptions, inspectResult]
  });
  validatePositionalArity(positionals, 1, "result");
  const emit = options[inspectResult] ? outputResult : outputTrackedResult;

  let cwd = resolveCommandCwd(options);
  let reference = options.thread ?? positionals[0] ?? "";
  if (reference) ({ cwd, reference } = resolveWorkerTarget(cwd, reference, { legacyReferences: true, selector: options.thread !== undefined ? "thread" : "worker" }));
  let inferredNotice;
  if (reference) {
    const snapshot = await refreshJobSnapshot(cwd, reference);
    if (snapshot.recovery?.status === "unreachable") {
      const latest = readStoredJob(snapshot.workspaceRoot, snapshot.job.id);
      if (unconfirmedInferredTask(latest) && hasCapturedAnswer(latest.result)) {
        inferredNotice = snapshot.recovery;
      }
    }
    if (!inferredNotice && snapshot.recovery && snapshot.recovery.status !== "recovered") {
      const pending = { status: snapshot.job.privateRecordRestored && snapshot.recovery.status === "running" ? "unknown" : snapshot.recovery.status, jobId: snapshot.job.id, ...(snapshot.job.agentName ? { agentName: snapshot.job.agentName } : {}), threadId: snapshot.job.threadId, turnId: snapshot.job.turnId, logFile: snapshot.job.logFile, rawOutputFile: snapshot.job.rawOutputFile, resultFile: snapshot.job.resultFile, approvedBrowserOrigins: snapshot.job.approvedBrowserOrigins ?? [], approvedComputerApps: snapshot.job.approvedComputerApps ?? [], error: snapshot.job.errorMessage ?? null, recovery: snapshot.recovery,
        blockers: [threadBusyBlocker(snapshot.workspaceRoot, readStoredJob(snapshot.workspaceRoot, snapshot.job.id) ?? snapshot.job)] };
      if (options.json && !options.report && !options.details) outputCommandResult(pending, `${snapshot.recovery.detail}\n`, true);
      else outputResult(options.details ? fullReport(pending, snapshot.job) : directReport({ ...pending, summary: snapshot.recovery.detail }, snapshot.job), true);
      process.exitCode = pending.status === "running" ? 0 : 2;
      return;
    }
    if (ACTIVE.has(snapshot.job.status) && (options.details || options.report || !options.json)) {
      const current = readStoredJob(snapshot.workspaceRoot, snapshot.job.id) ?? snapshot.job;
      const report = progressSnapshot(current);
      outputResult(options.details ? fullReport(report, current) : directReport(report, current), true);
      return;
    }
  }
  const { workspaceRoot, job } = resolveResultJob(cwd, reference);
  const storedJob = readStoredJob(workspaceRoot, job.id);
  if (options.report || options.details || !options.json) {
    const current = storedJob ?? job;
    const report = storedWorkerReport(current, job);
    if (inferredNotice && unconfirmedInferredTask(current)) {
      report.recovery = inferredNotice;
      report.notice = [report.notice, inferredNotice.detail].filter(Boolean).join(" ");
    }
    const output = options.details
      ? current.jobClass === "review" ? renderReviewDetails(fullReport(report, current), current) : fullReport(report, current)
      : directReport(report, current);
    await emit(output, true, current, output.status);
    process.exitCode = exitCodeForReport(output.status);
    return;
  }
  const payload = {
    job: withoutPrivateActivity(job),
    storedJob: withoutPrivateActivity(storedJob),
    ...(inferredNotice && unconfirmedInferredTask(storedJob) ? { recovery: inferredNotice } : {})
  };

  await emit(options.json ? payload : renderStoredJobResult(job, storedJob), options.json, storedJob ?? job);
}

function handleTaskResumeCandidate(argv) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["backend", "cwd"],
    booleanOptions: ["json"]
  });
  validatePositionalArity(positionals, 0, "task-resume-candidate");

  const cwd = resolveCommandCwd(options);
  const workspaceRoot = resolveCommandWorkspace(options);
  const sessionId = getCurrentClaudeSessionId();
  const jobs = listJobs(workspaceRoot);
  const backend = normalizeBackend(options.backend);
  const candidates = filterJobsForCurrentClaudeSession(jobs).filter(job => jobBackend(job) === backend);
  const candidate = findLatestResumableTaskJob(workspaceRoot, candidates, jobs);

  const payload = {
    available: Boolean(candidate),
    sessionId,
    candidate:
      candidate == null
        ? null
        : {
            id: candidate.id,
            ...(jobBackend(candidate) === "antigravity" ? { backend: "antigravity" } : {}),
            status: candidate.status,
            title: candidate.title ?? null,
            summary: candidate.summary ?? null,
            ...(candidate.agentName ? { agentName: candidate.agentName } : {}),
            threadId: candidate.threadId,
            completedAt: candidate.completedAt ?? null,
            updatedAt: candidate.updatedAt ?? null
          }
  };

  const rendered = candidate
    ? `Resumable task found: ${candidate.id} (${candidate.status}).\n`
    : "No resumable task found for this session.\n";
  outputCommandResult(payload, rendered, options.json);
}

async function handleRuntime(argv) {
  const { options, positionals } = parseCommandInput(argv, COMMAND_OPTIONS.runtime);
  validatePositionalArity(positionals, 1, "runtime");
  const action = positionals[0];
  if (!["status", "restart"].includes(action)) throw new Error("runtime requires status or restart.");
  const cwd = resolveCommandWorkspace(options);
  if (action === "status") {
    const payload = { workspaceRoot: cwd, ...await getWorkspaceRuntimeStatus(cwd) };
    const { runtime, broker } = payload;
    const rendered = [`Codex: ${runtime.executable}`, `Source: ${runtime.source}; version: ${runtime.version ?? `unavailable (${runtime.detail})`}`,
      ...(broker ? [`Broker: pid ${broker.pid ?? "unknown"}; alive: ${broker.alive}; reachable: ${broker.reachable}`,
        `Endpoint: ${broker.endpoint}`, `Runtime identity: ${broker.runtimeMatches === null ? "unknown" : broker.runtimeMatches ? "matching" : "stale"}; busy: ${broker.busy === null ? "unknown" : broker.busy ? "busy" : "idle"}`]
        : ["No shared broker is recorded for this workspace."])];
    outputCommandResult(payload, `${rendered.map(escapeDiagnosticControls).join("\n")}\n`, options.json);
    return;
  }
  const payload = { workspaceRoot: cwd, ...await restartBrokerRuntime(cwd), runningWorkers: [] };
  if (payload.status === "refused") {
    payload.runningWorkers = listJobs(cwd).filter(job => ACTIVE.has(job.status)).map(job => ({
      jobId: job.id, ...(job.agentName ? { agentName: job.agentName } : {}), status: job.status,
      sessionId: (job.sessionId === undefined ? job.ownerId : job.sessionId) ?? null
    }));
    process.exitCode = 2;
  }
  const rendered = [payload.detail, ...payload.runningWorkers.map(job => `Running worker: ${job.agentName ?? job.jobId} (${job.jobId}, ${job.status}, session ${job.sessionId ?? "unknown"})`)];
  outputCommandResult(payload, `${rendered.map(escapeDiagnosticControls).join("\n")}\n`, options.json);
}

async function handleCancel(argv) {
  const { options, positionals } = parseCommandInput(argv, COMMAND_OPTIONS.cancel);
  validatePositionalArity(positionals, 1, "cancel");
  if (options.all && positionals.length) throw new Error("cancel --all cannot be combined with a worker argument.");
  const cwd = resolveCommandCwd(options);
  if (options.owner !== undefined && (!options.owner.trim() || options.all || !positionals.length)) {
    throw new Error("cancel --owner requires a non-empty owner and a single worker argument.");
  }
  if (!options.all) {
    const expect = options.owner === undefined ? null : current => current.ownerId === options.owner &&
      (options.session === undefined || (current.sessionId === undefined ? current.ownerId : current.sessionId) === options.session.trim());
    await cancelWorker(cwd, positionals[0] ?? "", payload => {
      if (payload.reason === "ownership_moved") {
        payload.status = "ownership_moved";
        process.exitCode = 2;
      }
      outputCommandResult(payload, `${JSON.stringify(payload, null, 2)}\n`, options.json);
    }, { expect });
    return;
  }
  const sessionId = process.env[SESSION_ID_ENV];
  if (!sessionId?.trim()) throw new Error("cancel --all requires a Claude session ID; use --session <id>.");
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const active = listJobs(workspaceRoot).filter(job => ACTIVE.has(job.status) &&
    (job.sessionId === undefined ? job.ownerId : job.sessionId) === sessionId);
  // Each invocation commits its session-checked stop synchronously, then
  // waits here before polling, discovering handles or contacting a runtime.
  let startConfirmation;
  const batch = new Promise(resolve => { startConfirmation = resolve; });
  const pending = active.map(async job => {
    let outcome;
    try { await cancelWorker(workspaceRoot, job.id, payload => { outcome = payload; }, {
      batch, expect: current => (current.sessionId === undefined ? current.ownerId : current.sessionId) === sessionId
    }); }
    catch (error) {
      outcome = { jobId: job.id, ...(job.agentName ? { agentName: job.agentName } : {}), status: "error", confirmation: "unconfirmed", detail: error.message };
      process.exitCode = 2;
    }
    return outcome;
  });
  startConfirmation(Date.now() + 6000);
  const jobs = await Promise.all(pending);
  const payload = { workspaceRoot, sessionId, jobs, ...(jobs.length ? {} : { detail: "No active jobs for this Claude session in this workspace." }) };
  outputCommandResult(payload, jobs.length ? `${jobs.map(job => JSON.stringify(job, null, 2)).join("\n")}\n` : `${payload.detail}\n`, options.json);
}

async function cancelWorker(cwd, reference, report, { expect = null, batch = null } = {}) {
  let namedWorker = false;
  let selectedTarget;
  const reportOutcome = current => {
    const ended = !ACTIVE.has(current.status);
    const confirmed = ended && current.result?.interruptionConfirmed === true;
    const alreadyEnded = ended && !current.cancelRequested;
    const attempted = current.turnInterruptAttempted ?? Boolean(current.backgroundTerminals);
    const payload = { jobId: current.id, ...(current.agentName ? { agentName: current.agentName } : {}),
      status: confirmed || alreadyEnded ? current.status : "interrupt_unconfirmed",
      confirmation: confirmed || alreadyEnded ? "confirmed" : "unconfirmed",
      turnInterruptAttempted: attempted,
      turnInterrupted: attempted && (current.turnInterrupted ?? confirmed), reason: "cancelled_by_user",
      ...(isAntigravityJob(current) && current.recovery?.detail ? { detail: current.recovery.detail } : {}),
      backgroundTerminals: current.backgroundTerminals ?? { cleaned: false, detail: "Background terminal cleanup has not been confirmed." } };
    report(payload);
    if (!confirmed && !alreadyEnded) process.exitCode = 2;
  };
  const reportUnchanged = (workspaceRoot, job) => {
    const current = readStoredJob(workspaceRoot, job.id) ?? job;
    if (expect && !expect(current)) {
      report({ jobId: current.id, ...(current.agentName ? { agentName: current.agentName } : {}),
        status: "skipped", reason: "ownership_moved", detail: "Ownership moved to another Claude session; cancellation skipped." });
    } else reportOutcome(current);
  };
  if (reference) {
    const target = resolveWorkerTarget(cwd, reference, { command: "cancel", nameState: "cancel", legacyReferences: true });
    namedWorker = target.job.agentName?.toLowerCase() === reference.toLowerCase();
    if (namedWorker) {
      const expectedOwner = target.job.ownerId, callerSession = getCurrentClaudeSessionId()?.trim();
      const supplied = expect;
      expect = current => (!supplied || supplied(current)) && current.ownerId === expectedOwner
        && (!callerSession || (current.sessionId === undefined ? current.ownerId : current.sessionId) === callerSession);
    }
    ({ cwd, reference } = target);
  } else {
    selectedTarget = resolveCancelableJob(cwd, reference, { env: process.env });
    reference = selectedTarget.job.id;
  }
  if (reference) {
    const snapshot = buildSingleJobSnapshot(cwd, reference);
    const restored = restoreMissingTaskRecord(snapshot.workspaceRoot, snapshot.job);
    // A protected reservation must stay index-only until its launcher writes
    // the request. Other live legacy jobs keep the usual cancelRequested path.
    let stored = readStoredJob(snapshot.workspaceRoot, snapshot.job.id)
      ?? (restored.status === "queued" && !restored.pid && !restored.turnId ? restored : null);
    // A rejected follow-up is now the newest job with this worker name, but
    // has no turn of its own. Explicit job IDs still target only that job.
    if (namedWorker && stored?.status === "blocked" && stored.threadId) {
      const predecessorId = stored.result?.blockers?.find(blocker => blocker.code === "thread_busy")?.predecessorJobId;
      const predecessor = predecessorId && readStoredJob(snapshot.workspaceRoot, predecessorId);
      if (predecessor?.threadId === stored.threadId && jobBackend(predecessor) === jobBackend(stored) && unresolvedTask(predecessor)) stored = predecessor;
    }
    if (stored) selectedTarget = { workspaceRoot: snapshot.workspaceRoot, job: stored };
    if (stored && expect && !expect(stored)) {
      reportUnchanged(snapshot.workspaceRoot, stored);
      return;
    }
    if (isAntigravityJob(stored)) {
      let current = stored;
      if (ACTIVE.has(current.status) || unresolvedTask(current)) {
        current = requestCancel(snapshot.workspaceRoot, stored.id, "cancelled_by_user", { expect });
        if (!current) { reportUnchanged(snapshot.workspaceRoot, stored); return; }
      }
      // Give the live worker its chance to send session/cancel on the original
      // connection. A dead worker can no longer signal its orphaned group.
      const deadline = batch ? await batch : Date.now() + 6000;
      while (Date.now() < deadline && ACTIVE.has(current.status)
          && (!current.pid || processAlive(current.pid))) {
        await sleep(100);
        current = readStoredJob(snapshot.workspaceRoot, stored.id);
      }
      if (expect && !expect(current)) { reportUnchanged(snapshot.workspaceRoot, current); return; }
      if (!processAlive(current.pid) && current.acpProcessPid && !current.acpProcessExited) {
        await stopOrphanedAcpGroup(current);
        if (acpProcessGone(current)) {
          current = updateJob(snapshot.workspaceRoot, stored.id, latest => latest.acpProcessPid === current.acpProcessPid
            && !processAlive(latest.pid) ? { acpProcessExited: true } : null);
        }
      }
      if (needsAcpRecovery(current)) await reconcileLostTurn(snapshot.workspaceRoot, current);
      reportOutcome(readStoredJob(snapshot.workspaceRoot, stored.id));
      return;
    }
    const recovering = unresolvedTask(stored);
    if (stored && !ACTIVE.has(stored.status) && !recovering) {
      reportOutcome(stored);
      return;
    }
    // Save intent before handle discovery or an interrupt can race recovery.
    // Keep a protected launch reservation index-only until its launcher writes.
    if (recovering) {
      if (readStoredJob(snapshot.workspaceRoot, stored.id)) {
        const current = requestCancel(snapshot.workspaceRoot, stored.id, "cancelled_by_user", { expect });
        if (!current) { reportUnchanged(snapshot.workspaceRoot, stored); return; }
        stored = current;
      }
      else {
        const cancelRequested = { reason: "cancelled_by_user", at: nowIso() };
        let current, applied = false;
        updateState(snapshot.workspaceRoot, state => {
          current = state.jobs.find(job => job.id === stored.id);
          if (current && ACTIVE.has(current.status) && (!expect || expect(current))) {
            current.cancelRequested ??= cancelRequested;
            applied = true;
          }
        });
        if (!applied) { reportUnchanged(snapshot.workspaceRoot, current ?? stored); return; }
        stored = current;
      }
    }
    const deadline = batch && recovering ? await batch : null;
    if (recovering && !stored.turnId) {
      if (unresolvedTask(stored)) {
        await reconcileLostTurn(snapshot.workspaceRoot, stored, { deadline });
        stored = readStoredJob(snapshot.workspaceRoot, stored.id) ?? stored;
      }
      if (stored.recovered && stored.recovery?.turnStatus === "notStarted") {
        const inventory = stored.threadId ? recordedThreadJobs(stored.threadId, "codex") : { jobs: [], complete: true };
        const otherOwner = inventory.jobs.find(candidate => candidate.id !== stored.id &&
          (processAlive(candidate.pid) || (candidate.turnId && (ACTIVE.has(candidate.status) || unresolvedTask(candidate)))));
        const backgroundTerminals = stored.threadId && inventory.complete && !otherOwner
          ? await cleanAppServerBackgroundTerminals(snapshot.workspaceRoot, stored.threadId, deadline)
          : { cleaned: !stored.threadId, detail: stored.threadId ? "Cleanup deferred: another job may own this thread's terminals." : null };
        const committed = updateJob(snapshot.workspaceRoot, stored.id, () => ({ backgroundTerminals, turnInterruptAttempted: false, turnInterrupted: false }));
        const payload = { jobId: stored.id, ...(stored.agentName ? { agentName: stored.agentName } : {}), status: committed.status, confirmation: "confirmed",
          turnInterruptAttempted: false, turnInterrupted: false, reason: "cancelled_by_user", backgroundTerminals, detail: "The worker exited before starting its turn; no interrupt was needed." };
        report(payload);
        return;
      }
    }
    if (recovering && unresolvedTask(stored) && !stored.turnId) {
      const payload = { jobId: stored.id, ...(stored.agentName ? { agentName: stored.agentName } : {}), status: "interrupt_unconfirmed", confirmation: "unconfirmed",
        turnInterruptAttempted: false, turnInterrupted: false, reason: "cancelled_by_user",
        detail: stored.recovery?.detail ?? "No unique turn handle could be discovered; cancellation is unconfirmed." };
      report(payload);
      process.exitCode = 2;
      return;
    }
    if (recovering && unresolvedTask(stored) && stored.threadId && stored.turnId) {
      const interruption = await interruptAppServerTurn(snapshot.workspaceRoot, stored, deadline);
      const attempted = interruption.attempted && Boolean(interruption.transport);
      const interrupted = attempted && interruption.result?.turnStatus === "interrupted";
      updateJob(snapshot.workspaceRoot, stored.id, () => ({ backgroundTerminals: interruption.backgroundTerminals,
        turnInterruptAttempted: attempted, turnInterrupted: interrupted }));
      if (interruption.result?.turnEnded) {
        await reconcileLostTurn(snapshot.workspaceRoot, stored, { turnResult: interruption.result, interruptRequested: true });
      } else {
        recordTurnResolution(snapshot.workspaceRoot, stored, interruption.result?.turnStatus === "inProgress" ? "in_progress" : "unknown",
          { status: interruption.result ? "running" : "unreachable", detail: interruption.detail });
      }
      const latest = readStoredJob(snapshot.workspaceRoot, stored.id);
      const confirmed = latest.recovered === true && latest.result?.turnEnded === true;
      const payload = { jobId: stored.id, ...(stored.agentName ? { agentName: stored.agentName } : {}),
        status: confirmed ? latest.status : "interrupt_unconfirmed", confirmation: confirmed ? "confirmed" : "unconfirmed",
        turnInterruptAttempted: attempted, turnInterrupted: confirmed && interrupted, reason: "cancelled_by_user",
        backgroundTerminals: interruption.backgroundTerminals,
        detail: confirmed ? `Recorded turn resolved as ${latest.recovery.turnStatus}.` : `Could not confirm cancellation; the turn remains unresolved. ${interruption.detail}` };
      appendLogLine(stored.logFile, payload.detail);
      report(payload);
      if (!confirmed) process.exitCode = 2;
      return;
    }
  }
  const { workspaceRoot, job } = selectedTarget ?? resolveCancelableJob(cwd, reference, { env: process.env });
  let current = requestCancel(workspaceRoot, job.id, "cancelled_by_user", { expect });
  if (!current) { reportUnchanged(workspaceRoot, job); return; }
  if (!ACTIVE.has(current.status) && !unresolvedTask(current)) {
    reportOutcome(current);
    return;
  }
  appendLogLine(job.logFile, "Cancelled by user: interrupt requested; awaiting confirmation.");
  const deadline = batch ? await batch : Date.now() + 6000;
  while (ACTIVE.has(current.status) && Date.now() < deadline) {
    if (current.pid && unresolvedTask(current)) break;
    await sleep(100);
    current = readStoredJob(workspaceRoot, job.id);
  }
  if (current.pid && unresolvedTask(current)) {
    // The worker accepted the stop but died before publishing confirmation.
    return cancelWorker(workspaceRoot, job.id, report, { expect, batch });
  }
  reportOutcome(current);
}

function reportMovedOwner(job, owner, json) {
  const notice = ownershipNotice(job, owner);
  if (!notice) return false;
  outputCommandResult(notice, `${JSON.stringify(notice, null, 2)}\n`, json);
  process.exitCode = 2;
  return true;
}

function handleAdopt(argv) {
  const { options, positionals } = parseCommandInput(argv, { valueOptions: ["cwd"], booleanOptions: ["json"] });
  if (!positionals[0]) throw new Error("adopt requires a job id.");
  validatePositionalArity(positionals, 1, "adopt");
  const cwd = resolveCommandCwd(options), { workspaceRoot, job } = buildSingleJobSnapshot(cwd, positionals[0]);
  const result = adoptJob(workspaceRoot, job.id, getCurrentClaudeSessionId());
  if (result.adopted) writeSessionMarker(readStoredJob(workspaceRoot, job.id));
  outputCommandResult(result, `${JSON.stringify(result, null, 2)}\n`, options.json);
  if (!result.adopted) process.exitCode = 2;
}

// Claude's Bash tool returns output only when the command ends, so the default
// wait budget is one call just under the 10-minute Bash maximum: a worker makes
// one call per ~9.5 minutes instead of one every 10-30 seconds. Early return on
// activity is opt-in (--min-interval-sec) for human-facing feed consumers.
const WAIT_DEFAULT_SEC = 570, WAIT_MAX_SEC = 3600, REPORTED_ACTIVITY_LIMIT = 12;
// Feed mode (no --json) streams one line per Codex event so the Bash output in a
// Claude agent view shows Codex working live. Every streamed line also lands in
// that agent's context when the call returns, so one call streams at most
// --feed-limit lines (0 = unlimited) and summarizes the rest in the final JSON.
const FEED_LIMIT_DEFAULT = 60;

function optionTokens(argv) {
  const tokens = normalizeArgv(argv);
  const separator = tokens.indexOf("--");
  return separator < 0 ? tokens : tokens.slice(0, separator);
}

function requestsDirect(argv) {
  return optionTokens(argv).some(token => token === "--direct" || (token.startsWith("--direct=") && token !== "--direct=false"));
}

function validateDirectOptions(argv, conflicts, options) {
  const tokens = optionTokens(argv);
  if (!options.direct && tokens.some(token => token === "--quiet" || token.startsWith("--quiet="))) throw new Error("--quiet requires --direct.");
  if (!requestsDirect(argv)) return;
  for (const flag of conflicts) {
    if (tokens.some(token => token === `--${flag}` || token.startsWith(`--${flag}=`))) throw new Error(`--direct cannot be combined with --${flag}.`);
  }
}

// At most 200 progress lines, including the write in flight. Only one stdout
// callback is outstanding, so Node's writable buffer cannot grow with the job.
// Once an overflow starts, count new lines until the backlog drains, then emit
// one notice before accepting the next episode. Stored activity is unaffected.
function directProgressQueue(writeLine, onError) {
  const lines = [];
  let draining = null, inFlight = false, omitted = 0, stopped = false, failure = null;
  const drain = async () => {
    try {
      while (!stopped && (lines.length || omitted)) {
        let line = lines.shift();
        if (line === undefined) { line = `… ${omitted} progress lines omitted`; omitted = 0; }
        inFlight = true;
        await writeLine(line);
        inFlight = false;
      }
    } catch (error) {
      failure = error;
      stopped = true; lines.length = 0; omitted = 0;
      onError(error);
    } finally { inFlight = false; draining = null; }
  };
  return {
    push(line) {
      if (stopped) return;
      if (omitted || lines.length + Number(inFlight) >= 200) omitted += 1;
      else lines.push(line);
      draining ??= drain();
    },
    // Events evicted from the retained window before they were read join the
    // current omission episode, so displayed plus omitted lines still add up.
    skip(count) {
      if (stopped || !(count > 0)) return;
      omitted += count;
      draining ??= drain();
    },
    async flush() { await draining; if (failure) throw failure; },
    stop() { stopped = true; lines.length = 0; omitted = 0; }
  };
}

// Claim and (optionally) answer under the same state lock. A separate check then
// markOwnerAttachment would let two CLI processes both become the owner wait.
function attachOwnerWait(workspaceRoot, id, owner, token, answer, toolUseId) {
  const result = updateJob(workspaceRoot, id, current => {
    const now = Date.now();
    if (ownershipNotice(current, owner) || !fs.existsSync(resolveJobFile(workspaceRoot, id))) return null;
    if (answer) {
      if (typeof answer.text !== "string" || !answer.text.trim() || answer.text.length > 8000) throw new Error("Answer stdin must contain 1–8000 characters.");
      if (!owner || current.ownerId !== owner) throw new Error("Answer requires the current --owner; no answer was sent.");
      const pending = current.pendingQuestion;
      if (!ACTIVE.has(current.status) || !pending || pending.id !== answer.questionId || pending.expiresAt <= now || pending.answer !== undefined) throw new Error("Question is no longer pending; no answer was sent.");
      if (current.cancelRequested || (current.leaseExpiresAt && current.leaseExpiresAt <= now)) throw new Error("Owner lease expired or job is stopping; no answer was sent.");
    }
    if (!owner || current.ownerId !== owner) return null;
    // An owner wait can reach an already-finished job. Bind its report without
    // changing the finished job's attachment/lease state.
    if (!ACTIVE.has(current.status)) return toolUseId ? deliveryBinding(current, toolUseId) : null;
    if (current.leaseExpiresAt && current.leaseExpiresAt <= now) return null;
    // SIGKILL leaves ownerAttached set. Reclaim a dead wait immediately, inside
    // the worker's existing grace window; reject only a live, recent attachment.
    // Older records have no PID: conservatively protect them while fresh.
    const hasPid = Number.isSafeInteger(current.ownerWaitPid) && current.ownerWaitPid > 0;
    const live = current.ownerAttached && now - (current.leaseRenewedAt ?? 0) < OWNER_GRACE_MS &&
      (!hasPid || processAlive(current.ownerWaitPid));
    if (live && (current.ownerWaitPid !== process.pid || current.ownerWaitToken !== token)) throw new Error("An owner wait is already attached; no new wait was attached or answer sent.");
    return { ...deliveryBinding(current, toolUseId), ownerAttached: true, ownerAttachedAt: now, ownerDetachedAt: null, ownerDetachReason: null,
      ownerWaitPid: process.pid, ownerWaitToken: token,
      leaseRenewedAt: now, leaseExpiresAt: now + (current.leaseSec ?? 180) * 1000,
      ...(answer ? { pendingQuestion: { ...current.pendingQuestion, answer: answer.text.trim() } } : {}) };
  });
  recordFinishedJob(result);
  return result;
}

// Fence renewals and detaches with the attachment identity, not just the owner:
// a stale but still-alive wait must not renew or detach its replacement.
function updateOwnerWait(workspaceRoot, id, owner, token, reason = null) {
  const result = updateJob(workspaceRoot, id, current => {
    if (!owner || current.ownerId !== owner || current.ownerWaitToken !== token || current.ownerWaitPid !== process.pid) return null;
    if (!fs.existsSync(resolveJobFile(workspaceRoot, id))) return null;
    const now = Date.now();
    if (reason !== null) return current.ownerAttached || ACTIVE.has(current.status)
      ? { ownerAttached: false, ownerDetachedAt: now, ownerDetachReason: reason } : null;
    return current.ownerAttached && ACTIVE.has(current.status) && !current.cancelRequested && (!current.leaseExpiresAt || current.leaseExpiresAt > now)
      ? { leaseRenewedAt: now, leaseExpiresAt: now + (current.leaseSec ?? 180) * 1000 } : null;
  });
  if (reason !== null) recordFinishedJob(result);
  return result;
}

async function waitForJob(workspaceRoot, job, { native, owner, launchToken, timeoutSec, minIntervalSec, afterQuestion, feedLimit, json, direct, quiet, answer, details, toolUseId }) {
  const timeout = seconds(timeoutSec, direct ? WAIT_MAX_SEC : WAIT_DEFAULT_SEC, "--timeout-sec", WAIT_MAX_SEC);
  const feedMax = feedLimit === undefined ? FEED_LIMIT_DEFAULT : /^\d+$/.test(String(feedLimit)) ? Number(feedLimit) : (() => { throw new Error("--feed-limit must be a non-negative integer."); })();
  let streamed = 0;
  const minimum = minIntervalSec === undefined ? null : seconds(minIntervalSec, 10, "--min-interval-sec", WAIT_MAX_SEC);
  if (direct || details) json = true;
  const reader = activityReader(owner), started = Date.now(), activity = [];
  let recoveryRetryAt = 0, recoveryBackoffMs = 1000, lastRecoveryKey, lastRecovery;
  const recoveryHandle = current => JSON.stringify([current.threadId, current.turnId, current.pid,
    current.turnSubmission, current.cancelRequested, current.acpProcessPid, current.acpProcessExited]);
  const recoveryKey = current => JSON.stringify([recoveryHandle(current), current.status,
    current.turnResolution, current.recovery?.status]);
  let cursor = 0, initialized = false;
  const persistCursor = () => updateJob(workspaceRoot, job.id, stored => fs.existsSync(resolveJobFile(workspaceRoot, job.id))
    ? { activityCursors: { ...stored.activityCursors, [reader]: Math.max(cursor, stored.activityCursors?.[reader] ?? 0) } } : null);
  let renewalTimer = null, renewalError = null, outputError = null, detachReason = null;
  let finalWrite = null, stopping = false;
  const stopRenewal = () => { clearTimeout(renewalTimer); renewalTimer = null; };
  const waitToken = launchToken ?? (owner ? randomUUID() : null);
  let attached = Boolean(launchToken);
  const startPpid = launchToken ? LAUNCH_PARENT_PID : process.ppid;
  // An owner that leaves abnormally cannot tell the worker; mark the detach so the
  // worker interrupts after the grace period unless a replacement wait re-attaches.
  const detach = reason => { stopRenewal(); if (attached && !detachReason) { detachReason = reason; try { updateOwnerWait(workspaceRoot, job.id, owner, waitToken, reason); } catch { /* best effort */ } } };
  const reportOwnerStopped = () => {
    if (!direct) return;
    let current = job;
    try { current = readStoredJob(workspaceRoot, job.id) ?? job; } catch { /* retain known handles */ }
    const stopped = { status: "owner_stopped", jobId: current.id, ...(current.agentName ? { agentName: current.agentName } : {}), ownerId: current.ownerId ?? null,
      threadId: current.threadId ?? null, turnId: current.turnId ?? null, interruptionReason: "owner_stopped",
      ...(current.threadId ? { continuationCommand: continuationReport({ ...current, direct: true }).continuationCommand } : {}) };
    // Native dispatches persist their nonce before startup. The host discards
    // an aborted process stream; the adapter marks the stop it actually returns.
    if (writeDirectLineSync(details ? fullReport(stopped, current) : directReport(stopped, current)) && !native && !current.dispatchNonce) {
      markReportEmitted(current, stopped.status);
    }
  };
  const stopOwner = async reason => {
    if (stopping) return;
    stopping = true;
    detach(reason); progress?.stop();
    if (finalWrite) {
      // JSON already in the pipe cannot be replaced by owner_stopped. Give
      // its pending stream write the same bounded opportunity to finish.
      let timeout;
      await Promise.race([finalWrite.catch(() => {}), new Promise(resolve => { timeout = setTimeout(resolve, 2000); })]);
      clearTimeout(timeout);
    } else reportOwnerStopped();
    process.exit(130);
  };
  const signalHandlers = new Map();
  if (owner) {
    // Install the handlers before publishing the attachment: a stop that
    // follows the visible attach must always record its signal detach.
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
      const handler = () => { void stopOwner("signal"); };
      signalHandlers.set(signal, handler); process.on(signal, handler);
    }
  }
  // Feed and final writes retain their delivery callbacks. Direct progress is
  // drained separately so neither polling nor owner renewal waits for stdout.
  const writeLine = line => new Promise((resolve, reject) => process.stdout.write(`${line}\n`, error => error ? reject(error) : resolve()));
  const progress = direct && !quiet ? directProgressQueue(writeLine, error => {
    outputError = error;
    if (error.code === "EPIPE") { detach("stdout_closed"); process.exitCode = 130; }
  }) : null;
  const finish = async (payload, exitCode = 0, current = job) => {
    const output = details ? current.jobClass === "review" ? renderReviewDetails(fullReport(payload, current), current) : fullReport(payload, current) : direct ? directReport(payload, current) : payload;
    if (output.status !== payload.status) exitCode = exitCodeForReport(output.status);
    const line = JSON.stringify(output);
    try {
      await progress?.flush();
      if (direct) directOutputStarted = true;
      finalWrite = writeLine(line).then(() => {
        if (json && activity.length) persistCursor();
        // Only an adapter that explicitly took responsibility for delivery
        // waits for Claude's acceptance. Older adapters also pass --native-cwd.
        if (!native) markReportEmitted(current, output.status);
      });
      await finalWrite;
    }
    catch (error) {
      if (error.code !== "EPIPE") throw error;
      detach("stdout_closed"); process.exitCode = 130; return;
    }
    detach("returned");
    if (exitCode) process.exitCode = exitCode;
  };
  let activityEvicted = 0;
  const reported = () => {
    const activityOmitted = Math.max(0, activity.length - REPORTED_ACTIVITY_LIMIT) + activityEvicted;
    return { activity: activity.slice(-REPORTED_ACTIVITY_LIMIT), activityCount: activity.length + activityEvicted,
      ...(activityOmitted ? { activityOmitted } : {}), ...(activityEvicted ? { activityEvicted } : {}) };
  };
  try {
    // Attachment already renewed the lease. Keep the <= 1 s cadence independent of output.
    // Check the parent here too: a blocked final/feed write must never keep an
    // orphaned owner's lease alive. Signals and every detach clear this timer.
    const renewalInterval = current => Math.min(1000, (current.leaseSec ?? 180) * 250);
    const renew = () => {
      if (detachReason) return;
      if (process.ppid !== startPpid) { void stopOwner("parent_exit"); return; }
      try {
        const current = updateOwnerWait(workspaceRoot, job.id, owner, waitToken);
        if (current.ownerId !== owner || current.ownerWaitToken !== waitToken || current.ownerWaitPid !== process.pid) { stopRenewal(); return; }
        renewalTimer = setTimeout(renew, renewalInterval(current));
      } catch (error) { renewalError = error; stopRenewal(); }
    };
    for (;;) {
      if (renewalError) throw renewalError;
      if (outputError) { if (outputError.code !== "EPIPE") throw outputError; return; }
      if (owner && process.ppid !== startPpid) { await stopOwner("parent_exit"); return; }
      let current = readStoredJob(workspaceRoot, job.id);
      if (!current) {
        const indexed = buildSingleJobSnapshot(workspaceRoot, job.id).job;
        restoreMissingTaskRecord(workspaceRoot, indexed);
        current = readStoredJob(workspaceRoot, job.id);
        if (!current) {
          const moved = ownershipNotice(indexed, owner);
          if (moved) { await finish({ ...moved, ...reported(), cursor }, 2, indexed); return; }
          if (!ACTIVE.has(indexed.status) || answer) throw new Error(`Private record for job ${job.id} is unavailable.`);
          if (Date.now() - started >= timeout * 1000) {
            await finish({ ...progressSnapshot(indexed), ...reported(), cursor }, 0, indexed);
            return;
          }
          // Only the launcher may publish the request for a live reservation.
          await sleep(100);
          continue;
        }
      }
      if (!initialized) {
        cursor = current.activityCursors?.[reader] ?? 0;
        if (direct && !current.direct) current = updateJob(workspaceRoot, job.id, latest =>
          latest.direct || ownershipNotice(latest, owner) || !fs.existsSync(resolveJobFile(workspaceRoot, job.id)) ? null : { direct: true,
            ...(latest.report?.continuationCommand ? { report: { ...latest.report, ...continuationReport({ ...latest, direct: true }) } } : {}) });
        if (owner) {
          current = attachOwnerWait(workspaceRoot, job.id, owner, waitToken, answer, toolUseId);
          attached = current.ownerId === owner && current.ownerWaitToken === waitToken && current.ownerWaitPid === process.pid;
          if (attached) renewalTimer = setTimeout(renew, Math.max(0, current.leaseRenewedAt + renewalInterval(current) - Date.now()));
        }
        initialized = true;
      }
      const moved = ownershipNotice(current, owner);
      if (moved) { detachReason = "moved"; stopRenewal(); await finish({ ...moved, ...reported(), cursor }, 2); return; }
      if (attached && current.ownerWaitToken !== waitToken) { stopRenewal(); throw new Error("This owner wait was replaced; the replacement is responsible for waiting."); }
      if (current.jobClass === "review" && ACTIVE.has(current.status)) {
        current = reconcileDeadReviewWrapper(workspaceRoot, current) ?? current;
      }
      let recovery = null;
      if (needsAcpRecovery(current) || unresolvedTask(current)) {
        // Keep polling local state at feed speed. Only repeated remote reads
        // back off, and a changed handle or stop must be observed immediately.
        if (lastRecoveryKey !== recoveryKey(current)) { recoveryRetryAt = 0; recoveryBackoffMs = 1000; }
        if (Date.now() >= recoveryRetryAt) {
          const handle = recoveryHandle(current);
          const resolution = await reconcileLostTurn(workspaceRoot, current);
          current = readStoredJob(workspaceRoot, job.id);
          if (!current) continue;
          const key = recoveryKey(current);
          if (key !== lastRecoveryKey || resolution.recovery?.status !== lastRecovery?.status) recoveryBackoffMs = 1000;
          lastRecoveryKey = key;
          lastRecovery = resolution.recovery;
          if (handle !== recoveryHandle(current)) {
            // A concurrent change during the read needs a fresh attempt too.
            recoveryRetryAt = 0;
            recoveryBackoffMs = 1000;
          } else {
            recoveryRetryAt = Date.now() + recoveryBackoffMs;
            recoveryBackoffMs = Math.min(recoveryBackoffMs * 2, 30000);
          }
        }
        // A failed wrapper with a live or unknown turn is still pending. Keep
        // captured final answers and intentional stop outcomes deliverable.
        if (unresolvedTask(current) && current.status === "failed") recovery = current.recovery ?? lastRecovery;
      }
      const next = (current.activity ?? []).filter(event => event.seq > cursor);
      if (next[0]?.seq > cursor + 1) {
        const evicted = next[0].seq - cursor - 1;
        activityEvicted += evicted;
        // Count only gaps after this reader has seen activity, not history
        // that was already evicted before its first read.
        if (cursor > 0) progress?.skip(evicted);
      }
      for (const event of next) {
        if (direct && !quiet) {
          const text = redactActivity(formatActivity(event, { root: current.request?.cwd ?? workspaceRoot })).replace(/\s+/g, " ").trim();
          // Progress never marks directOutputStarted: a later signal must still
          // emit its owner_stopped JSON. The formatter prefixes every event.
          const limit = event.type === "agentMessage" ? 600 + `[${event.seq}] Codex: `.length : 200;
          const line = text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
          progress.push(line);
        } else if (!json && (feedMax === 0 || streamed < feedMax)) {
          streamed += 1;
          const line = streamed === feedMax ? `${formatActivity(event, { root: current.request?.cwd ?? workspaceRoot })}\n… feed paused after ${feedMax} lines; later events are counted in the final JSON (activityCount) and shown by /fugato:status` : formatActivity(event, { root: current.request?.cwd ?? workspaceRoot });
          try { await writeLine(line); }
          catch (error) { if (error.code !== "EPIPE") throw error; detach("stdout_closed"); process.exitCode = 130; return; }
        }
        activity.push(event); cursor = event.seq;
      }
      if (next.length && !json) persistCursor();
      const pending = recovery ? null : current.pendingQuestion;
      const terminal = !recovery && !ACTIVE.has(current.status);
      // An expired slot is abandoned (its bridge is gone): wait past it, as the
      // snapshot already reports running, instead of returning immediately.
      if (terminal || (pending && pending.answer === undefined && !(Date.now() >= pending.expiresAt) && pending.id !== afterQuestion) || Date.now() - started >= timeout * 1000 || (minimum !== null && activity.length && Date.now() - started >= minimum * 1000)) {
        const blocker = recovery ? threadBusyBlocker(workspaceRoot, current) : null;
        const report = recovery ? { status: "running", jobId: current.id, threadId: current.threadId, turnId: current.turnId,
          logFile: current.logFile, rawOutputFile: current.rawOutputFile, resultFile: current.resultFile,
          approvedBrowserOrigins: current.approvedBrowserOrigins ?? [], approvedComputerApps: current.approvedComputerApps ?? [],
          summary: recovery.detail, recovery: { ...recovery, recoveryCommand: blocker.recoveryCommand, cancelCommand: blocker.cancelCommand }, blockers: [blocker] }
          : terminal ? storedWorkerReport(current, job) : progressSnapshot(current);
        if (current.agentName) report.agentName = current.agentName;
        // Compact reports may contain captured commands and assistant snippets too.
        // Preserve handles/paths; redact only display text, never serialized JSON.
        if (terminal) {
          for (const key of ["verification", "keyFindings", "assumptions"]) {
            if (report[key]) report[key] = report[key].map(redactActivity);
          }
          if (report.blockers) report.blockers = report.blockers.map(blocker => typeof blocker === "string" ? redactActivity(blocker) : typeof blocker?.message === "string" ? { ...blocker, message: redactActivity(blocker.message) } : blocker);
          if (typeof report.question === "string") report.question = redactActivity(report.question);
          if (report.status !== "completed" && current.threadId && (!report.continuationCommand || current.direct)) Object.assign(report, continuationReport(current));
          // A worker may have read its report settings just before this wait
          // set direct. Keep later result reads on the same continuation mode.
          if (current.direct && current.report?.continuationCommand && current.report.continuationCommand !== report.continuationCommand) {
            updateJob(workspaceRoot, job.id, stored => ({ report: { ...stored.report, ...continuationReport(stored) } }));
          }
        }
        await finish({ ...report, ...reported(), cursor }, terminal ? exitCodeForReport(report.status) : 0, current);
        return;
      }
      await sleep(100);
    }
  } finally {
    stopRenewal(); progress?.stop();
    for (const [signal, handler] of signalHandlers) process.off(signal, handler);
  }
}

async function handleWait(argv) {
  const { options, positionals } = parseCommandInput(argv, nativePermissionOptions(COMMAND_OPTIONS.wait));
  validatePositionalArity(positionals, 1, "wait");
  const toolUseId = deliveryToolUseId(options);
  validateDirectOptions(argv, DIRECT_OPTION_CONFLICTS.wait, options);
  if (!positionals[0]) throw new Error("wait requires a job id.");
  const selected = resolveWorkerTarget(resolveCommandCwd(options), positionals[0], { command: "wait", nameState: "wait", legacyReferences: !DUET_INVOCATION || options.owner !== undefined });
  const { workspaceRoot, job } = buildSingleJobSnapshot(selected.cwd, selected.reference);
  if (options.owner === undefined && (DUET_INVOCATION || positionals[0].toLowerCase() === job.agentName?.toLowerCase())) options.owner = selected.job.ownerId;
  checkLivePermission(options, workspaceRoot, job);
  await waitForJob(workspaceRoot, job, { native: options[deferAck], owner: options.owner, timeoutSec: options["timeout-sec"], minIntervalSec: options["min-interval-sec"], afterQuestion: options["after-question"], feedLimit: options["feed-limit"], json: options.json, direct: options.direct, quiet: options.quiet, details: options.details, toolUseId });
}

async function handleSteer(argv) {
  const { options, positionals } = parseCommandInput(argv, { valueOptions: ["cwd", "delivery-id", "owner"], booleanOptions: ["json"] });
  if (positionals.length !== 1) throw new Error("steer requires one job ID; pass message text on stdin.");
  const receipt = await handoffSteering(resolveCommandCwd(options), positionals[0], {
    deliveryId: options["delivery-id"], text: readStdinIfPiped({ maxBytes: 256 * 1024 }),
    sessionId: process.env[SESSION_ID_ENV], ownerId: options.owner
  });
  outputResult(receipt, true);
}

async function handleAnswer(argv) {
  const { options, positionals } = parseCommandInput(argv, nativePermissionOptions(COMMAND_OPTIONS.answer));
  const toolUseId = deliveryToolUseId(options);
  validateDirectOptions(argv, DIRECT_OPTION_CONFLICTS.answer, options);
  if (!positionals[0]) throw new Error("answer requires a worker name or job id; pass answer text on stdin.");
  if (positionals.length !== 1) throw new Error("Pass answer text only on stdin, never on the command line.");
  const shortcut = options.question === undefined;
  const selected = resolveWorkerTarget(resolveCommandCwd(options), positionals[0], { command: "answer", nameState: "pending", pending: shortcut, legacyReferences: !shortcut });
  try {
    if (shortcut) {
      options.question = selected.job.pendingQuestion.id;
    }
    options.owner ??= selected.job.ownerId;
    if (options.direct && !options.owner) throw new Error("answer --direct requires --owner <id>.");
    if (!options.direct && options["timeout-sec"] !== undefined) throw new Error("--timeout-sec requires --direct.");
    const { workspaceRoot, job } = buildSingleJobSnapshot(selected.cwd, selected.reference);
    checkLivePermission(options, workspaceRoot, job);
    const text = readStdinIfPiped();
    if (options.direct) {
      await waitForJob(workspaceRoot, job, { native: options[deferAck], owner: options.owner, afterQuestion: options.question,
        timeoutSec: options["timeout-sec"], direct: true, quiet: options.quiet, answer: { questionId: options.question, text }, toolUseId });
      return;
    }
    const answered = answerQuestion(workspaceRoot, job.id, options.question, text, options.owner);
    if (reportMovedOwner(answered, options.owner, options.json)) return;
    const renewed = renewLease(workspaceRoot, job.id, options.owner);
    if (reportMovedOwner(renewed, options.owner, options.json)) return;
    const payload = { jobId: job.id, ...(job.agentName ? { agentName: job.agentName } : {}), questionId: options.question, status: "answer_submitted" };
    outputResult(options.json ? payload : `${JSON.stringify(payload)}\n`, options.json);
  } catch (error) {
    throw Object.assign(error, { resolvedJob: selected.job });
  }
}

// Orchestration mode: a per-session switch read by the
// UserPromptSubmit hook. `status --for-command` is what the slash command's
// preamble runs, without interpolating task text into shell source. Claude
// dispatches the raw arguments in prose and Reads the protocol only for tasks.
const MODE_COMMANDS = {
  ultra: { label: "Ultra", verb: "ultra", heading: "Ultra mode", usage: "[on [--quick|--thorough] [--max-workers <n|auto|unlimited>] [<task>] | off | status | [--quick|--thorough] [--max-workers <n|auto|unlimited>] <task>]" },
  pair: { label: "Pair", verb: "pair", heading: "Pair mode", usage: "[on [<task>] | off | status | <task>]" },
  duel: { label: "Duel", verb: "duel", heading: "Duel mode", usage: "[on [--rounds <n>] [<task>] | off | status | [--rounds <n>] <task>]" },
  roundtable: { label: "Roundtable", verb: "roundtable", heading: "Roundtable mode", usage: "[on [--intensity light|standard|deep|full] [--roles id,id] [<task>] | off | status | [--intensity light|standard|deep|full] [--roles id,id] <task>]" }
};
function renderOrchestrationMode(activeMode, requestedName) {
  const { label, verb } = MODE_COMMANDS[requestedName];
  if (!activeMode) return `${label} mode: off for this session. No orchestration mode is active. Turn it on with /fugato:${verb} on; a task given as arguments is orchestrated once without changing the mode.`;
  if (activeMode.name !== requestedName) return `${label} mode: off for this session. Active mode: ${activeMode.name}. Turn it off with /fugato:${MODE_COMMANDS[activeMode.name].verb} off.`;
  const { options } = activeMode;
  const cap = requestedName === "ultra" ? (options.maxWorkers === "auto" ? `${effectiveMaxWorkers("auto")} (auto)` : options.maxWorkers) : null;
  const description = requestedName === "ultra" ? `scale: ${options.scale}; max workers: ${cap}`
    : requestedName === "roundtable" ? `intensity: ${options.intensity}; roles: ${options.roles?.join(",") ?? "recommend for confirmation"}`
    : requestedName === "pair" ? `one primary Codex worker; max rework rounds: ${PAIR_MAX_REWORK_ROUNDS}` : `Claude vs Codex; max rounds: ${options.rounds}`;
  return `${label} mode: on for this session since ${activeMode.since ?? "unknown"} (${description}). Turn it off with /fugato:${verb} off.`;
}
function modeSummary(mode) {
  return mode ? { name: mode.name, options: mode.options, since: mode.since } : null;
}
function protocolPayloadFields(modeName) {
  const [core, modePart] = protocolParts(modeName);
  return {
    protocolFile: modePart.file,
    protocolVersion: modePart.version,
    protocolCoreFile: core.file,
    protocolCoreVersion: core.version
  };
}
function modePayload(activeMode, requestedName, sessionId) {
  const selected = activeMode?.name === requestedName;
  return {
    mode: selected ? "on" : "off", modeName: requestedName, sessionId, activeMode: modeSummary(activeMode),
    ...protocolPayloadFields(requestedName),
    ...(selected ? { since: activeMode.since } : {}),
    ...(selected && requestedName === "ultra" ? { scale: activeMode.options.scale, maxWorkers: effectiveMaxWorkers(activeMode.options.maxWorkers), maxWorkersSetting: activeMode.options.maxWorkers } : {})
  };
}
function modeRunningJobs(workspaceRoot, sessionId) {
  return listSessionJobs(workspaceRoot, sessionId).filter(job => ACTIVE.has(job.status)).map(job => ({ jobId: job.id, ...(job.agentName ? { agentName: job.agentName } : {}), title: job.title ?? null, status: job.status }));
}
function modeJobLines(running) {
  return [running.length ? `Jobs from this session still running: ${running.map(job => `${job.jobId} (${job.status})`).join(", ")}. Cancel them only if the user asks:` : "No jobs from this session are still running.", ...running.map(job => `/fugato:cancel ${job.jobId}`)];
}
async function handleOrchestrationMode(argv, modeName) {
  const { label, verb, heading, usage } = MODE_COMMANDS[modeName];
  const modeOptions = modeName === "ultra" ? ["quick", "thorough", "max-workers"] : modeName === "duel" ? ["rounds"] : modeName === "roundtable" ? ["intensity", "roles"] : [];
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["cwd", ...(modeName === "ultra" ? ["max-workers"] : modeName === "duel" ? ["rounds"] : modeName === "roundtable" ? ["intensity", "roles"] : [])],
    booleanOptions: ["json", "for-command", ...(modeName === "ultra" ? ["quick", "thorough"] : [])]
  });
  const action = positionals[0] ?? "status";
  if (!["on", "off", "status"].includes(action) || positionals.length > 1) throw new Error(`${verb} takes one of: on, off, status [--for-command]; mode options apply to on only.`);
  if (options.quick && options.thorough) throw new Error("Choose either --quick or --thorough.");
  if (action !== "on" && modeOptions.some(key => options[key] !== undefined)) throw new Error(`${modeOptions.map(key => `--${key}`).join(", ")} apply to on only.`);
  if (action !== "status" && options["for-command"] !== undefined) throw new Error("--for-command applies to status only.");
  const workspaceRoot = resolveCommandWorkspace(options);
  const sessionId = getCurrentClaudeSessionId() || null;
  if (action === "status") {
    const mode = sessionId ? readMode(workspaceRoot, sessionId) : null;
    const defaultMode = defaultModeSetup().defaultMode;
    const models = readWorkerDefaults();
    const personaModels = modeName === "roundtable" ? personaModelsSetup().personaModels : null;
    // Bare roundtable status also reports the session's latest room; outside a
    // session (or for the slash-command preamble) there is no room to show.
    let latestRoom = null;
    if (modeName === "roundtable" && sessionId && !options["for-command"]) {
      try { latestRoom = roundtableStatus({ sessionId }); } catch { latestRoom = null; }
    }
    const payload = { ...modePayload(mode, modeName, sessionId), defaultMode, models, ...(personaModels ? { personaModels } : {}),
      ...(modeName === "roundtable" && !options["for-command"] ? { latestRoom, attentionCount: latestRoom?.attention.length ?? 0 } : {}) };
    const preamble = options["for-command"]
      ? `Usage: /fugato:${verb} ${usage}\nIf the arguments describe a task, Read both ${payload.protocolCoreFile} (core v${payload.protocolCoreVersion}) and ${payload.protocolFile} (${modeName} v${payload.protocolVersion}) before orchestrating; otherwise do not read them.\nFor this task, apply the core protocol and "${heading}". Task-prefix options override saved options; a one-shot task leaves the session mode unchanged.\n`
      : "";
    const defaultLine = defaultMode === "off" ? "" : `default mode: ${defaultMode} (fugato setup --default-mode)\n`;
    const roles = personaModels ? null : effectiveRoleTable({ cwd: resolveCommandCwd(options) });
    const fallbacks = roles ? modeCodexFallbacks(roles, modeName) : [];
    const modelLine = personaModels ? `persona models: ${Object.entries(personaModels).map(([id, entry]) => `${id} ${entry.model.value}/${entry.effort.value}`).join(", ")}`
      : `models: roles ${formatRoleSummary(roles)}; roleless default ${models.model}/${models.effort}` +
        (fallbacks.length ? `\nFor a required Codex participant, report the fallback and omit --role. ${fallbacks.join(", ")}` : "");
    const roomLine = latestRoom ? `latest room: ${latestRoom.roomId} (${latestRoom.status}, ${latestRoom.intensity}); needs the chair: ${latestRoom.attention.length}; members ${latestRoom.members.map(member => `${member.name}:${member.status} workspace ${member.workspace.path} (${member.workspace.hasChanges === null ? "changes unknown" : member.workspace.hasChanges ? "changed" : "clean"})`).join(", ")}; open items ${latestRoom.counts.openItems}\n` : "";
    const text = `${latestRoom ? renderAttention(latestRoom) : ""}${renderOrchestrationMode(mode, modeName)}\n${modelLine}\n${defaultLine}${roomLine}${preamble}`;
    outputCommandResult(payload, text, options.json);
    return;
  }
  modeFile(workspaceRoot, sessionId); // on/off require a valid session even when no mode is active.
  const supplied = modeName === "ultra" ? {
    scale: options.quick ? "quick" : options.thorough ? "thorough" : "auto",
    ...(options["max-workers"] !== undefined ? { maxWorkers: ["auto", "unlimited"].includes(options["max-workers"]) ? options["max-workers"] : Number(options["max-workers"]) } : {})
  } : modeName === "duel" && options.rounds !== undefined ? { rounds: Number(options.rounds) }
    : modeName === "roundtable" ? {
      ...(options.intensity !== undefined ? { intensity: options.intensity } : {}),
      ...(options.roles !== undefined ? { roles: options.roles.split(",") } : {})
    } : {};
  // Reject numeric input before readMode can discard workspace-legacy records.
  // setMode remains responsible for all write validation and option inheritance.
  if (Object.hasOwn(supplied, "maxWorkers") && !["auto", "unlimited"].includes(supplied.maxWorkers) &&
      (!Number.isInteger(supplied.maxWorkers) || supplied.maxWorkers < 1 || supplied.maxWorkers > 64)) throw new Error("--max-workers must be an integer from 1 to 64, auto or unlimited.");
  if (Object.hasOwn(supplied, "rounds") && (!Number.isInteger(supplied.rounds) || supplied.rounds < 1 || supplied.rounds > 3)) throw new Error("--rounds must be an integer from 1 to 3.");
  if (modeName === "roundtable") validateRoundtableOptions(supplied);
  let previous = null;
  const onPrevious = mode => { previous = mode; };
  if (action === "on") {
    const mode = setMode(workspaceRoot, sessionId, { name: modeName, options: supplied }, process.env, onPrevious);
    const replaced = previous && previous.name !== modeName;
    const running = replaced ? modeRunningJobs(workspaceRoot, sessionId) : [];
    const payload = { ...modePayload(mode, modeName, sessionId), ...(replaced ? { replacedMode: modeSummary(previous), runningJobs: running } : {}) };
    const lines = [
      ...(replaced ? [`Replaced ${previous.name} mode with ${modeName} mode for this session. Existing jobs are unchanged; cancel them only if the user asks.`] : []),
      renderOrchestrationMode(mode, modeName),
      `From now on every substantive prompt in this session uses ${modeName} orchestration (a reminder is attached to each prompt); conversational turns and trivial mechanical edits stay inline.`,
      ...(replaced ? modeJobLines(running) : [])
    ];
    outputCommandResult(payload, `${lines.join("\n")}\n`, options.json);
    return;
  }
  const wasOn = clearMode(workspaceRoot, sessionId, process.env, { name: modeName, onPrevious });
  const activeMode = wasOn ? null : previous;
  const running = modeRunningJobs(workspaceRoot, sessionId);
  const payload = { mode: "off", modeName, sessionId, wasOn, activeMode: modeSummary(activeMode), ...protocolPayloadFields(modeName), runningJobs: running };
  const lines = [
    ...(activeMode ? [`${label} mode was already off for this session. Active mode ${activeMode.name} is unchanged.`, renderOrchestrationMode(activeMode, activeMode.name)] : [
      wasOn ? `${label} mode: off. Orchestration has ended for this session.` : `${label} mode was already off for this session.`,
      "Handle requests normally from here on; spawn Codex workers only when asked."
    ]),
    ...modeJobLines(running)
  ];
  outputCommandResult(payload, `${lines.join("\n")}\n`, options.json);
}

function forumNumber(value, name) {
  if (value === undefined) return undefined;
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw new Error(`--${name} requires a non-negative integer.`);
  return Number(value);
}
function roundtableOptions(options, allowed, command) {
  for (const key of Object.keys(options)) if (!["json", "session", ...allowed].includes(key)) throw new Error(`${command} does not accept --${key}.`);
}

function normalizeSeatEffort(effort, backend) {
  if (backend !== "antigravity") return normalizeReasoningEffort(effort);
  if (effort == null) return null;
  const normalized = String(effort).trim().toLowerCase();
  if (!normalized) return null;
  if (!GEMINI_EFFORTS.includes(normalized)) {
    throw new Error(`Invalid Gemini effort "${effort}". Use ${GEMINI_EFFORTS.join(", ")}.`);
  }
  return normalized;
}
export function validateRoundtableSeats(members, { cwd = process.cwd(), env = process.env } = {}) {
  const geminiSeats = members.filter(member => (member.backend ?? backendForModel(member.model)) === "antigravity").map(member => member.persona);
  if (!geminiSeats.length) return;
  const list = geminiSeats.join(", ");
  if (!resolveAntigravityExecutable(cwd, env)) {
    throw new Error(`Gemini roundtable seats (${list}) require the Antigravity CLI (agy). Install agy, set FUGATO_ANTIGRAVITY_BIN, or choose Codex models for those seats.`);
  }
  if (permissionMappingSetup({ env }).permissionMapping === "claude") {
    throw new Error(`Gemini roundtable seats (${list}) cannot run while Claude permission mapping is enabled (setup --permission-mapping claude). Disable permission mapping or choose Codex models for those seats.`);
  }
}
function seatOptions(backend, options = {}) {
  const flags = [];
  for (const [key, value] of Object.entries(options)) {
    if (key === "sandbox" && SANDBOX_MODES.includes(value) && (backend !== "antigravity" || value === "danger-full-access")) {
      flags.push("--sandbox", value);
    } else if (key === "max-minutes" || (key === "max-tokens" && backend !== "antigravity")) {
      budgetLimit(value, key);
      flags.push(`--${key}`, String(value));
    } else if (key !== "speed" || backend === "antigravity" || !["normal", "fast", "ultrafast"].includes(value)) {
      throw new Error(`Invalid roundtable ${backend} seat setting: ${key}=${value}.`);
    }
  }
  if (backend !== "antigravity") flags.unshift(`--${options.speed ?? "normal"}`);
  return flags;
}
export function formatRoundtableStartMembers(roomId, members) {
  return members.map(({ persona, name, model, effort, backend, workspace, dispatch }) => {
    const seatBackend = backend ?? backendForModel(model);
    const agentType = seatBackend === "antigravity" ? "fugato:gemini-native" : "fugato:codex-native";
    if (/[\x00-\x1f\x7f-\x9f]/.test(workspace.path)) throw new Error("Roundtable workspace paths cannot contain control characters.");
    const header = ["DUET:", ...(seatBackend === "antigravity" ? ["--backend", "antigravity"] : []),
      "--model", model, "--effort", effort, ...seatOptions(seatBackend, dispatch), "--roundtable", roomId, "--persona", persona,
      "--cwd", JSON.stringify(workspace.path)].join(" ");
    return { persona, name, model, effort, backend: seatBackend, agentType, workspace, header };
  });
}

// Room operations are separate from the orchestration-mode on/off handler.
async function handleRoundtable(argv) {
  const { options, positionals } = parseCommandInput(argv, { ...COMMAND_OPTIONS.roundtable,
    booleanOptions: [...COMMAND_OPTIONS.roundtable.booleanOptions, "delivery"],
    repeatableOptions: [...COMMAND_OPTIONS.roundtable.repeatableOptions, "seat"] });
  const [action, roomId] = positionals, sessionId = getCurrentClaudeSessionId();
  if (!["start", "status", "pause", "resume", "close"].includes(action) || positionals.length !== (action === "start" ? 1 : 2)) {
    throw new Error("roundtable takes start, status <roomId>, pause <roomId>, resume <roomId> or close <roomId>.");
  }
  roundtableOptions(options, action === "start" ? ["intensity", "roles", "run", "cwd", "persona-model", "high-stakes", "seat"]
    : action === "close" ? ["title", "label", "selects", "unreviewed"] : action === "status" ? ["delivery"] : [], `roundtable ${action}`);
  if (action === "start") {
    const requestCwd = resolveCommandCwd(options), cwd = resolveWorkspaceRoot(requestCwd), overrides = {};
    const settings = options["persona-model"] ?? [];
    const catalog = settings.length ? readModelCache() : null, snapshot = settings.length ? readModelSnapshot() : null;
    for (const value of settings) {
      const match = /^([^=]+)=(.+)$/.exec(value);
      if (!match || !PERSONA_IDS.includes(match[1])) throw new Error("--persona-model needs a known persona=model[:effort].");
      const [, persona, setting] = match;
      const { model: slug, effort: suffix, hint = "" } = parseModelSetting(setting, catalog, snapshot);
      const model = normalizeRequestedModel(slug);
      if (!model || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/.test(model)) throw new Error("Invalid persona model.");
      const seatBackend = backendForModel(model);
      let effort;
      if (suffix !== undefined) {
        const trimmed = suffix.trim().toLowerCase();
        if (!trimmed || (seatBackend === "antigravity" ? !GEMINI_EFFORTS.includes(trimmed) : !isSupportedReasoningEffort(trimmed))) {
          throw new Error(seatBackend === "antigravity"
            ? `Invalid Gemini effort for ${persona}: ${suffix}. Use ${GEMINI_EFFORTS.join(", ")}.${hint}`
            : "Invalid persona effort." + hint);
        }
        effort = trimmed;
      }
      if (Object.hasOwn(overrides, persona)) throw new Error(`Duplicate --persona-model for ${persona}.`);
      overrides[persona] = { model, ...(effort !== undefined ? { effort } : {}) };
    }
    const intensity = options.intensity ?? "standard";
    const roles = options.roles?.split(",").map(id => id.trim()) ?? INTENSITIES[intensity]?.roster ?? [];
    const warnings = [];
    const mapping = readPersonaModels(process.env, { ids: roles, warnings });
    for (const warning of warnings) process.stderr.write(`${warning}\n`);
    // Claude-backed role rows have no worker model; their personas keep the built-in Codex seat.
    const roleModels = Object.fromEntries(effectiveRoleTable({ cwd: requestCwd }).roles
      .filter(row => row.backend !== "claude").map(row => [row.id, row.fallback?.model ?? row.model]));
    const members = resolveRoster({ intensity, roles, mapping, overrides, roleModels, highStakes: options["high-stakes"] });
    for (const member of members) {
      member.model = normalizeRequestedModel(member.model);
      const seatBackend = member.backend ?? backendForModel(member.model);
      member.backend = seatBackend;
      member.effort = normalizeSeatEffort(member.effort, seatBackend);
      if (!member.model || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/.test(member.model) || !member.effort) throw new Error(`Invalid saved model/effort for ${member.persona}.`);
    }
    for (const setting of options.seat ?? []) {
      const match = /^([a-z]+):(sandbox|speed|max-minutes|max-tokens)=(.+)$/.exec(setting);
      const member = match && members.find(member => member.persona === match[1]);
      if (!member) throw new Error("--seat requires a seated persona:setting=value.");
      member.dispatch ??= {};
      if (Object.hasOwn(member.dispatch, match[2])) throw new Error(`Duplicate --seat setting: ${match[1]}:${match[2]}.`);
      member.dispatch[match[2]] = match[3];
      seatOptions(member.backend, member.dispatch);
    }
    validateRoundtableSeats(members, { cwd: requestCwd });
    const runId = options.run === undefined ? readActiveRun(cwd, sessionId)?.runId ?? null : validateTaskRun(cwd, options.run)?.runId ?? null;
    const room = createRoom({ sessionId, workspaceRoot: cwd, goal: readStdinIfPiped(), intensity, members, runId });
    const payload = { roomId: room.roomId, runId, intensity, members: formatRoundtableStartMembers(room.roomId, room.members), chairCard: CHAIR_CARD,
      ...(room.members.some(member => member.workspace.shared) ? { workspaceNotice: "Members share the recorded workspace. Coordinate writes." } : {}) };
    outputCommandResult(payload, `${JSON.stringify(payload, null, 2)}\n`, options.json);
    return;
  }
  if (action === "status" && options.delivery) {
    const room = readRoom(roomId);
    assertChair(room, sessionId);
    outputCommandResult({ roomId, status: room.status, sessionId,
      members: room.members.map(({ name, persona, threadId, status, jobIds, abandonedJobIds }) =>
        ({ name, persona, threadId, status, jobIds: jobIds.slice(-20), abandonedJobIds: abandonedJobIds?.slice(-20) })) }, "", true);
    return;
  }
  // Closing with its decision in one command means the delivery pass that
  // follows this tool call already sees a closed room and wakes nobody.
  let closing = null;
  if (action === "close") {
    const body = readStdinIfPiped();
    if (body?.trim() || ["title", "label", "selects", "unreviewed"].some(name => options[name] !== undefined)) {
      closing = postEvent(roomId, { kind: "chair", name: "chair", sessionId }, { kind: "decision", closesRoom: true, body: body?.trim() ? body : options.title,
        title: options.title, label: options.label, selects: forumNumber(options.selects, "selects"), unreviewed: options.unreviewed });
    }
  }
  const payload = action === "status" ? roundtableStatus({ sessionId, roomId })
    : setStatus(roomId, { pause: "paused", resume: "open", close: "closed" }[action]);
  if (closing) payload.closingDecision = { seq: closing.seq, title: closing.title, selects: closing.selects ?? null };
  if (action === "close") {
    payload.workspaceCleanup = closeMemberWorkspaces(payload);
  }
  const selectionLine = action === "close" ? `Selected candidate: ${payload.selectedCandidate ? `#${payload.selectedCandidate.seq} (${payload.selectedCandidate.reviewed ? "reviewed" : `unreviewed; override: ${payload.selectedCandidate.unreviewed}`})` : "none"}\n` : "";
  outputCommandResult(payload, action === "status" ? renderRoundtableStatus(payload) : `${selectionLine}${JSON.stringify(payload, null, 2)}\n`, options.json);
}

async function handleForum(argv) {
  const { options, positionals } = parseCommandInput(argv, { ...COMMAND_OPTIONS.forum,
    booleanOptions: [...COMMAND_OPTIONS.forum.booleanOptions, "delivery", "sealed"],
    valueOptions: [...COMMAND_OPTIONS.forum.valueOptions, "status", "operation-id"] });
  const [action, roomId] = positionals, sessionId = getCurrentClaudeSessionId();
  if (!["read", "post", "pending", "ack", "member"].includes(action) || positionals.length !== (action === "pending" ? 1 : 2)) throw new Error("forum takes read <roomId>, post <roomId>, pending, ack <roomId> or member <roomId>.");
  const allowed = { read: ["after", "thread", "limit", "resource"], post: ["kind", "thread", "reply-to", "title", "label", "ref", "mention", "selects", "unreviewed", "operation-id"], pending: ["delivery"], ack: ["member", "upto", "sealed"], member: ["member", "status"] };
  roundtableOptions(options, allowed[action], `forum ${action}`);
  if (action === "pending") {
    const page = options.delivery ? JSON.parse(readStdinIfPiped({ maxBytes: 128 * 1024 }) || "{}") : null;
    const rows = listRooms(sessionId).filter(room => room.status === "open").flatMap(room =>
      pending(room.roomId, { chairAfter: page?.chairs?.[room.roomId] ?? 0, limit: page ? 20 : 5000 })
        .map(entry => ({ roomId: room.roomId, roomStatus: room.status, ...entry })));
    if (page) {
      const key = entry => `${entry.roomId}:${entry.name}`;
      const start = Math.max(0, rows.findIndex(entry => key(entry) === page.next));
      const entries = [];
      let bytes = 0;
      for (const entry of rows.slice(start)) {
        const cost = Buffer.byteLength(JSON.stringify(entry, null, 2)) + 1024;
        if (bytes + cost > 96 * 1024) break;
        bytes += cost;
        entries.push(entry);
      }
      const next = rows[start + entries.length];
      if (next && entries.length) entries.at(-1).nextPage = key(next);
      outputCommandResult(entries, "", true);
    } else outputCommandResult(rows, `${rows.map(entry => entry.text).join("\n")}\n`, options.json);
    return;
  }
  assertChair(readRoom(roomId), sessionId);
  const author = { kind: "chair", name: "chair", sessionId };
  let payload;
  if (action === "read") {
    if (options.resource !== undefined && options.thread !== undefined) throw new Error("forum read --resource cannot be combined with --thread.");
    if (options.thread !== undefined && (options.after !== undefined || options.limit !== undefined)) throw new Error("forum read --thread cannot be combined with --after or --limit.");
    payload = options.resource !== undefined ? readResource(roomId, author, options.resource, process.env, { after: forumNumber(options.after, "after"), limit: forumNumber(options.limit, "limit") })
      : options.thread !== undefined ? readThread(roomId, author, forumNumber(options.thread, "thread"))
      : readIndex(roomId, author, { after: forumNumber(options.after, "after"), limit: forumNumber(options.limit, "limit") });
  } else if (action === "post") {
    payload = postEvent(roomId, author, { kind: options.kind, deduplicate: true, operationId: options["operation-id"], body: readStdinIfPiped(), title: options.title, label: options.label,
      thread: forumNumber(options.thread, "thread"), replyTo: forumNumber(options["reply-to"], "reply-to"), refs: options.ref, mentions: options.mention,
      selects: forumNumber(options.selects, "selects"), unreviewed: options.unreviewed });
  } else if (action === "member") {
    if (!options.member || options.status !== "stopped") throw new Error("forum member requires --member and --status stopped.");
    payload = updateMember(roomId, options.member, { status: "stopped" });
  } else {
    if (!options.member || options.upto === undefined) throw new Error("forum ack requires --member and --upto.");
    payload = ack(roomId, options.member, forumNumber(options.upto, "upto"), process.env, { sealed: options.sealed });
  }
  outputCommandResult(payload, action === "read" ? renderForum(payload) : `${JSON.stringify(payload)}\n`, options.json);
}

async function handleJournal(argv) {
  const { options, positionals } = parseCommandInput(argv, { valueOptions: ["cwd", "run"], booleanOptions: ["json", "switch"], rejectUnknown: true });
  const [action, type] = positionals;
  if (!["start", "use", "add", "close", "show", "validate", "list"].includes(action) || positionals.length !== (["add", "use"].includes(action) ? 2 : 1)) throw new Error("journal takes start, use <runId>, add <criteria|withdraw|verdict|decision>, close, show, validate or list.");
  if (options.run !== undefined && ["start", "use", "list"].includes(action)) throw new Error(`journal ${action} does not accept --run.`);
  if (options.switch !== undefined && action !== "start") throw new Error(`journal ${action} does not accept --switch.`);
  const cwd = resolveCommandWorkspace(options), sessionId = getCurrentClaudeSessionId();
  if (action === "use") {
    const result = useRun(cwd, sessionId, type);
    outputCommandResult(result, `${JSON.stringify(result)}\n`, options.json);
    return;
  }
  if (action === "list") {
    const runs = listRuns(cwd);
    outputCommandResult(runs, `${runs.map(run => `${run.runId} ${run.state}${run.judgment ? ` (${run.judgment})` : ""}: ${snippet(run.goal, 100)}`).join("\n") || "No Fugato runs."}\n`, options.json);
    return;
  }
  if (action === "show") {
    const view = showRun(cwd, sessionId, options.run);
    outputCommandResult(view, renderRun(view), options.json);
    return;
  }
  if (action === "validate") {
    const result = validateRun(cwd, sessionId, options.run);
    outputCommandResult(result, renderValidation(result), options.json);
    process.exitCode = result.ok ? 0 : 2;
    return;
  }
  let input;
  try { input = JSON.parse(readStdinIfPiped()); } catch { throw new Error("Journal stdin must contain valid JSON."); }
  try {
    const result = action === "start" ? startRun(cwd, sessionId, input, process.env, { switchRun: Boolean(options.switch) })
      : action === "add" ? addEntry(cwd, sessionId, type, input, options.run) : closeRun(cwd, sessionId, input, options.run);
    outputCommandResult(result, `${JSON.stringify(result)}\n`, options.json);
  } catch (error) {
    if (error.code !== "RUN_HAS_OPEN_ISSUES") throw error;
    outputCommandResult(error.validation, `Passed close refused. ${renderValidation(error.validation)}`, options.json);
    process.exitCode = 2;
  }
}

async function handleCleanup(argv) {
  const { options, positionals } = parseCommandInput(argv, { valueOptions: ["days"], booleanOptions: ["dry-run", "json"] });
  if (positionals.length) throw new Error("cleanup accepts only --dry-run, --days N and --json.");
  const { planRetention, applyRetentionWithBroker } = await import("./lib/retention.mjs");
  const plan = planRetention({ days: options.days });
  const dryRun = options["dry-run"], result = dryRun ? plan : await applyRetentionWithBroker(plan);
  const bytes = dryRun ? [...plan.jobs, ...plan.runs, ...plan.runSessions, ...plan.markers, ...plan.rooms, ...plan.admissionLocks, ...plan.approvalDirs, ...plan.threads].reduce((sum, item) => sum + item.bytes, 0) : result.bytesFreed;
  const counts = dryRun ? `${plan.jobs.length} jobs, ${plan.runs.length} runs, ${plan.runSessions.length} run pointers, ${plan.markers.length} markers, ${plan.rooms.length} rooms, ${plan.admissionLocks.length} admission locks, ${plan.approvalDirs.length} approval dirs, ${plan.threads.length} threads eligible` : `${result.jobsDeleted} jobs, ${result.runsDeleted} runs, ${result.runSessionsDeleted} run pointers, ${result.markersDeleted} markers, ${result.roomsDeleted} rooms, ${result.admissionLocksDeleted} admission locks, ${result.approvalDirsDeleted} approval dirs, ${result.threadsDeleted} threads deleted; ${result.threadsSkipped} threads skipped`;
  const summary = `${dryRun ? "Dry run" : "Cleanup"} (${plan.days} days): ${counts}; ${(bytes / 1_000_000).toFixed(2)} MB ${dryRun ? "eligible; nothing deleted" : "freed"}.`;
  const legacyRetained = result.retained.filter(job => job.reason === "legacy-paths").length;
  const quotePath = value => `'${value.replaceAll("'", "'\\''")}'`;
  const planned = dryRun ? [
    ...plan.rooms.map(item => `Planned room: ${item.roomId} (${item.path}, ${item.bytes} bytes)`),
    ...plan.admissionLocks.map(item => `Planned admission lock: ${item.path} (${item.bytes} bytes)`),
    ...plan.approvalDirs.map(item => `Planned approval dir: ${item.path} (${item.bytes} bytes)`)
  ] : [];
  const directories = [
    ...result.inertWorkspaces.map(item => `Inert workspace: ${item.workspace} — does not block inventory or retention; safe to delete manually while inactive: rm -r ${quotePath(item.workspace)}`),
    ...result.workspacesRetained.map(item => `Kept workspace (may be live): ${item.workspace} (${item.reason})`),
    ...(result.roomsRetained ?? []).map(item => `Retained room: ${item.roomId} (${item.path}): ${item.reason}`)
  ];
  outputCommandResult(result, `${[summary, ...planned, ...directories, ...(legacyRetained ? [`${legacyRetained} retained (legacy paths)`] : []), ...result.warnings, ...(result.errors.length ? [`${result.errors.length} errors/skips; use --json for details.`] : [])].join("\n")}\n`, options.json);
}

async function handleDoctor(argv) {
  const tokens = normalizeArgv(argv, "raw");
  const separator = tokens.indexOf("--");
  if ((separator < 0 ? tokens : tokens.slice(0, separator)).some(token => token === "--help" || token === "-h")) {
    printUsage("doctor");
    return;
  }
  const { options, positionals } = parseCommandInput(tokens, COMMAND_OPTIONS.doctor);
  validatePositionalArity(positionals, 0, "doctor");
  const cwd = resolveCommandCwd(options);
  const { runDoctor, renderDoctorReport } = await import("./lib/doctor.mjs");
  const report = await runDoctor({ cwd, offline: Boolean(options.offline), env: process.env });
  outputCommandResult(report, renderDoctorReport(report), options.json);
  if (!report.ok) process.exitCode = 1;
}

async function main() {
  const [subcommand, ...argv] = process.argv.slice(2);
  // 1.12.1 also exits successfully here, with plain help instead of JSON.
  if (subcommand === "help" && argv.length === 1 && argv[0] === "--native-capabilities") {
    outputResult({ nativeReportFlags: [deferAck, inspectResult] }, true);
    return;
  }
  if (!subcommand || subcommand === "help" || subcommand === "--help" || subcommand === "-h") {
    printUsage();
    return;
  }

  // Help wins even over malformed/conflicting options, before validation, stdin,
  // workspace resolution, setup writes, job creation or runtime startup.
  if (usageFor(subcommand) && optionTokens(argv).some(token => token === "--help" || token === "-h")) {
    printUsage(subcommand);
    return;
  }

  switch (subcommand) {
    case "forum":
      await handleForum(argv);
      break;
    case "journal":
      await handleJournal(argv);
      break;
    case "cleanup":
      await handleCleanup(argv);
      break;
    case "setup":
      await handleSetup(argv);
      break;
    case "models":
      await handleModels(argv);
      break;
    case "review":
      await handleReview(argv);
      break;
    case "adversarial-review":
      await handleReviewCommand(argv, {
        reviewName: "Adversarial Review"
      });
      break;
    case "reserve-name":
      handleReserveName(argv);
      break;
    case "task":
      await handleTask(argv);
      break;
    case "transfer":
      await handleTransfer(argv);
      break;
    case "task-worker":
      await handleTaskWorker(argv);
      break;
    case "inferred-turn-recheck":
      await handleInferredTurnRecheck(argv);
      break;
    case "wait":
      await handleWait(argv);
      break;
    case "adopt":
      handleAdopt(argv);
      break;
    case "answer":
      await handleAnswer(argv);
      break;
    case "steer":
      await handleSteer(argv);
      break;
    case "status":
      await handleStatus(argv);
      break;
    case "result":
      await handleResult(argv);
      break;
    case "task-resume-candidate":
      handleTaskResumeCandidate(argv);
      break;
    case "cancel":
      await handleCancel(argv);
      break;
    case "runtime":
      await handleRuntime(argv);
      break;
    case "doctor":
      await handleDoctor(argv);
      break;
    case "roundtable": {
      // Mode-control seam: bare status/no action belongs here. The room CLI
      // owns start, status <roomId>, pause, resume and close at integration.
      const { positionals } = parseCommandInput(argv, { rejectUnknown: false,
        valueOptions: ["cwd", "intensity", "roles"], booleanOptions: ["json", "for-command"] });
      const action = positionals[0] ?? "status";
      // on/off and bare status are mode controls; start, status <roomId>,
      // pause, resume and close manage rooms.
      if (["on", "off", "status"].includes(action) && !(action === "status" && positionals.length > 1)) {
        await handleOrchestrationMode(argv, "roundtable");
        break;
      }
      await handleRoundtable(argv);
      break;
    }
    case "ultra":
    case "ultra-codex":
      await handleOrchestrationMode(argv, "ultra");
      break;
    case "pair":
      await handleOrchestrationMode(argv, "pair");
      break;
    case "duel":
      await handleOrchestrationMode(argv, "duel");
      break;
    default:
      throw new Error(`Unknown subcommand: ${subcommand}`);
  }
}

if (DUET_INVOCATION || (process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))) main().catch((error) => {
  let message = escapeDiagnosticControls(error instanceof Error ? error.message : String(error));
  if (error.code === "UNKNOWN_OPTION" && usageFor(process.argv[2])) message += `\n\n${usageFor(process.argv[2])}`;
  if (["task", "wait", "answer"].includes(process.argv[2]) && requestsDirect(process.argv.slice(3))) {
    const job = error.resolvedJob;
    // Keep the identity without projecting the completed turn's result over
    // this command's error summary or attaching its checks and usage.
    const report = directReport({ status: "error", error: message }, job ? {
      id: job.id, agentName: job.agentName, workspaceRoot: job.workspaceRoot ?? job.request?.cwd
    } : undefined);
    // Reuse the quoted exact handle and cwd from details; observing a rejected
    // answer must never submit a newer question or start a follow-up task.
    if (job) {
      report.next = report.details.replace(/ --details$/, "");
      if (envelopeBytes(report) > 2000) report.next = null;
    }
    writeDirectLineSync(report);
  }
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
});
