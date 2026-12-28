# Fugato crew index, format v1 (frozen contract)

A read-only, versioned view for outside readers. Fugato is the only writer. It is
derived from the job records. Only ending notices and SessionEnd may use a
complete index to locate candidates, and all decisions still require checking
the actual job records.

Root: `<isolated Codex home>/duet/crew/` (default home `~/.claude/codex-isolated`),
directories 0700, files 0600, each file replaced atomically (temp file + rename).

    crew/<sessionId>/session.json
    crew/<sessionId>/jobs/<jobId>.json     one file per job owned by that session

All times are integer epoch milliseconds. Readers ignore unknown fields. A change
that breaks these meanings raises `v`; a reader that doesn't know `v` ignores the file.

## session.json
    { "v": 1, "sessionId": "...", "complete": true, "updatedAt": 0 }

`complete: true`: every job this session owns has an entry under `jobs/`. Missing
file or `complete: false`: entries that exist are valid, but older jobs may lack one.

## jobs/<jobId>.json
    {
      "v": 1,
      "jobId": "task-...", "sessionId": "...",      owner now (adoption moves the entry)
      "name": "Frege" | null,                        worker name
      "title": "..." | null,                         dispatch description, one line, <= 120 characters
      "kind": "task" | "review" | ..., "purpose": "roundtable" | ... | null,
      "backend": "codex" | "antigravity",
      "role": string|null, "model": string|null, "effort": string|null,
      "speed": "normal" | "fast" | "ultrafast",
      "dispatch": { "sessionId": string|null, "toolUseId": string|null, "native": boolean },
      "threadId": string|null, "followUpOf": jobId|null, "round": 1,
      "run": { "id": "run-...", "dir": "<absolute dir holding journal.jsonl>" } | null,
      "workspaceRoot": "...", "jobFile": "<absolute path of the private job record>",
      "state": "running" | "waiting" | "done" | "failed" | "stopped",
      "status": "<Fugato's own status, informative only>",
      "pid": 123 | null,
      "expiresAt": 0 | null,
      "question": { "id": "...", "kind": "question"|"approval"|"action-approval", "askedAt": 0|null, "expiresAt": 0|null } | null,
      "createdAt": 0, "startedAt": 0|null, "endedAt": 0|null, "updatedAt": 0
    }

Never contains prompts, prompt excerpts (`job.summary`), question or answer text,
commands, output, reports, owner tokens, nonces or environment values.

### state
- queued, running -> `running`; with an unanswered, unexpired pending question -> `waiting`
- needs_input -> `waiting` (the turn ended; `pid` and `expiresAt` are null)
- completed -> `done`; failed, blocked, error -> `failed`; interrupted, cancelled -> `stopped`

### Liveness (active = running or waiting with a non-null expiresAt)
- `expiresAt` is an UPPER bound for the job's lease: once it has passed, the worker is
  not running any more. It is never earlier than the real `leaseExpiresAt`, and at most
  a quarter of the lease plus 10 s later. Renewals inside that bound don't rewrite the file.
- `pid` is the process that carries the turn; null while no such process has claimed the
  job. A non-null pid that no longer exists means that worker died.
- A reader shows an active entry as stopped when either holds, until the file changes.
  Fugato publishes the real end (it may still recover a finished turn) by rewriting it.
- After the computer wakes from sleep, give Fugato 5 s to extend the leases.
- `question.expiresAt` passed -> the worker continues without an answer: show `running`.

A missing entry for a formerly listed job means that Fugato removed the job (or
that another session adopted it).
