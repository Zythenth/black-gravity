# Task management

## Waiting with progress

Use `black_gravity_wait` with `taskId`, `after` and `timeoutSeconds` (1–60, default 30). Clients sending `_meta.progressToken` receive `notifications/progress` with real event types and sequence numbers, including tool calls, test receipts and completion. The number is an event cursor. Notifications carry no total, percentage, file text, prompts or terminal output.

The response includes `ready`, `timedOut`, status, token usage and up to 1,000 events. Continue from `nextCursor`. `truncated` indicates that older events were lost. Wait timeouts and MCP call cancellation leave the task running. Use `black_gravity_cancel` to stop it. The final response is available without progress support. Wait can observe tasks from another bridge process through persisted state.

### Terminal wait command

The read-only `wait` command supports one task, one to 32 targets, or an entire group:

```powershell
black-gravity wait [--state-directory <absolute-path>] <taskId> [--after <n>] [--timeout <s>]
black-gravity wait [--state-directory <absolute-path>] <taskId>[:<after>] ... [--timeout <s>]
black-gravity wait [--state-directory <absolute-path>] --group <groupId> [<taskId>:<after> ...] [--timeout <s>]
```

For the plugin, use `node plugin/server.mjs wait ...`. The exact path of the active build is in `waitCommand.argv`. `black_gravity_health`, `black_gravity_dispatch`, `black_gravity_run`, `black_gravity_resume`, `black_gravity_handoff`, `black_gravity_compare` (when it returns `taskIds`), `black_gravity_group_start` (with `--group <groupId>`) and `black_gravity_wait_many` (with `<taskId>:<nextCursor>` for targets without errors) return `waitCommand: { argv, sh, recommendedMode, reason }`.

- `background` with `verified-profile` applies only to clients and versions in `WAIT_MODE_PROFILES`. The verified client is Claude Code >= 2.1.310. Codex, Copilot CLI, VS Code, agy, Cursor, Gemini CLI and other clients are unverified for background, with no promise of completion notifications or additional profiles. Report any exception based on explicit host terminal capabilities as unverified.
- `foreground` applies to `unknown-client`, `version-below-minimum`, `invalid-client-version` and `missing-client-info`. Run a blocking terminal command. Use `black_gravity_wait` with `timeoutSeconds: 60` only when the host cannot run terminal commands.
- MCP client identity affects only `recommendedMode` and `reason`. Permissions, tool catalog and other results stay the same.

The state directory defaults to `BRIDGE_STATE_DIRECTORY` or `~/.black-gravity`. `--after <n>` accepts a safe integer >= 0 (default 0) only in single-task mode, with no colon and no group. Multi-target mode accepts two to 32 targets, or one with a colon. Each takes `<taskId>` with cursor 0 or `<taskId>:<after>`. Group mode accepts zero to 32 `<taskId>:<after>` seeds for tracked tasks. `--timeout <s>` defaults to 1,800 seconds and accepts up to 86,400. The polling interval is 500 ms.

In foreground, use a CLI timeout strictly below the terminal's actual deadline with a safety margin. For example, under a confirmed 600-second deadline use `--timeout 540`. In background, check the actual background deadline in the tool schema or local configuration. It can differ from foreground. In a Bash tool with a confirmed 600,000-ms background deadline, for example, pass `timeout: 600000` and `run_in_background: true`, and add `--timeout 540` to the returned command so it can emit its JSON line before termination. Keep the default 1,800 seconds when the host has no deadline.

The command uses `lstatSync` and `readFileSync` on `<stateDirectory>/<taskId>.json` and, for groups, `<stateDirectory>/group-<groupId>.json`. It follows existing `continuationTaskId` chains up to 64 hops. It creates no directories, files or locks. Stopping the command leaves tasks and groups running. Only questions and blockers published as structured messages, such as with `deliveryMode: "messages"`, can interrupt a wait. The command prints one JSON line without prompt, message or error text. Single-task example:

```json
{"taskId":"<uuid>","outcome":"completed","exitCode":0,"status":"completed","reason":null,"after":0,"cursor":1}
```

Multi-target and group results add `groupId`, `groupState` and `targets`, with `resumeAfter` for the next command:

```json
{"taskId":null,"groupId":null,"outcome":"completed","exitCode":0,"status":null,"groupState":null,"reason":null,"after":null,"cursor":null,"targets":[{"taskId":"<uuid>","status":"completed","after":0,"resumeAfter":0,"cursor":1}]}
```

Top-level `taskId`, `status`, `after` and `cursor` identify the target that caused the exit, or are `null` for collective completion, a paused or ended group, or a deadline. The precedence is a question or blocker, a failed, cancelled or timed-out target, a failed or cancelled group, completion, a paused group or stopped group owner, a stopped task owner, then the deadline. A recorded `continuationTaskId` appears in the result and corresponding target. For `failed`, `reason` gives `error.code` only when it matches `/^[A-Z][A-Z0-9_]{0,63}$/`. Other normal outcomes leave it `null` unless specified below.

For `question` or `blocker`, read the message with `black_gravity_wait` on the returned `taskId` and `after: cursor - 1`. After answering, restart with `--after <cursor>` for one task or `<taskId>:<resumeAfter>` pairs from `targets` for multiple tasks or a group. For `wait-deadline` (exit 8), keep the input cursor. Use the returned `--after <after>` or all `<taskId>:<resumeAfter>` pairs, avoiding automatic advancement to `cursor` or `messageCursor` that could skip unread messages. With a terminal available, restart the command without MCP polling.

| Code | Outcome | Condition and reason |
| --- | --- | --- |
| `0` | `completed` | One task completed, all targets completed, or the group and all its targets completed. `reason: null`. |
| `1` | `error` | Invalid arguments (`INVALID_ARGUMENTS`), relative or invalid state directory (`INVALID_STATE_DIRECTORY`), or a state file that cannot be inspected safely or fails three consecutive reads or parses (`INVALID_STATE`). |
| `2` | `failed` | A target failed. `reason` is a valid `error.code` or `null`. |
| `3` | `cancelled` | A target was cancelled. `reason: null`. |
| `4` | `timeout` | A target reached its execution timeout. `reason: null`. |
| `5` | `question` | Public question with `sequence > after`. The target's `cursor` and `resumeAfter` take that sequence. |
| `6` | `blocker` | Public blocker with `sequence > after`. The target's `cursor` and `resumeAfter` take that sequence. |
| `7` | `unknown-task` | State directory or `<taskId>.json` missing (`TASK_NOT_FOUND`). |
| `8` | `wait-deadline` | `--timeout` reached with active targets, an unfinished group (including `created`), or repeated observations of a group file being replaced (`WAIT_DEADLINE`). Restart with the input cursor or all returned `taskId:resumeAfter` pairs. |
| `9` | `owner-stopped` | The `ownerPid` for a still-active target is gone (`OWNER_STOPPED`). |
| `10` | `unknown-group` | State directory or `group-<groupId>.json` missing (`GROUP_NOT_FOUND`). |
| `11` | `group-paused` | The group is `paused` (`GROUP_PAUSED`) or `running` with its owner process gone (`OWNER_STOPPED`). |
| `12` | `group-ended` | Group `failed` or `cancelled` (its valid `error.code`, `GROUP_FAILED` or `GROUP_CANCELLED`). |

## Handoffs between roles

After a task completes, use `black_gravity_context` to inspect criteria, reports and `treeSha256`. Call `black_gravity_handoff` with `sourceTaskId`, the hash, `role`, `prompt` and optionally `provider`, `model` and `decisions`.

The new task gets an independent copy of current files, including changes awaiting integration, and starts a new CLI session on the selected executor (`agy` or `opencode`, defaulting to primary; never reusing the source `sessionId` across executors). It retains the original project baseline, criteria, up to eight planning or review reports and test provenance. Decisions are client reports. Reports and receipts retain their provenance and grant no integration authority. The whole context must fit the prompt limit. There is no silent truncation.

Planning, implementation and review can use separate roles, models and conversations. Treat handoff context as data to verify. The bridge checks hashes at admission and copying, including after queueing. Review checks that its copy stays intact, including ignored files. The implementation copy remains available for testing, verification and authorized integration. An implementation handoff from review preserves the accumulated patch against the original.

Copies still follow Git ignores and file and byte limits. A changed selection due to new ignore rules fails the handoff. Inspect the context again. Keep secrets out of decisions. `black_gravity_resume` retains the role and copy, and `black_gravity_handoff` creates a new role in another copy and session.

## Model comparisons

After `black_gravity_context`, call `black_gravity_compare` with `sourceTaskId`, `expectedContextSha256`, `prompt` and two to four distinct IDs from `agy models` in `models`. Each model reviews an independent copy of the same version in read-only mode. Comparison consumes quota per task and respects `MAX_CONCURRENT_TASKS`, queue, retention and copy limits. Copies are prepared before the group starts to avoid contention over the source copy.

Keep `comparisonId` and track each `taskId` with `black_gravity_wait`. `black_gravity_comparison` gathers reviews, errors, usage, missing models and findings by file, line and quote. `identical` means literally equal findings. `different` means different interpretations of the same span. `not-reported-by-all` means some reviewers did not report the span. No findings alone do not establish agreement or correctness.

`complete` requires all reviews to finish and their copies to still match the compared content. `contextStale` flags a changed, missing or unverifiable source or copy. Inspect `contextMatches` per review and `startErrors` for admission failures. Failed or removed tasks remain visible. Codex checks sources and synthesizes recommendations, differences and limits. The group performs no semantic vote and grants no integration authority. Each comparison task can be cancelled or discarded individually.

## Interactive replies and preflight token counts

`black_gravity_health.bridgeLimitations` exposes two unavailable capabilities:

- `interactiveReplies.available: false`. The [verified headless protocol](https://www.antigravity.google/docs/cli/headless/#unsupported-messages) rejects `control_request` and `control_response`. New text turns cannot answer pending permission requests. The bridge closes stdin after the prompt. Continue a completed conversation with `black_gravity_resume`. Inspect refused requests in events and errors and respect sandbox denials. The bridge's integration form is a separate MCP operation.
- `preflightTokenCount.available: false`, `exactTokens: null`. There is no verified `agy` command for counting tokens before submission. CLI counters are observed after execution. Character counts give neither exact tokens nor a quota budget. The bridge uses only the official CLI, with no additional API, credentials or estimate labeled as exact.

An open process or invented protocol messages do not resolve these limitations. Future support requires verifying the CLI version and contract.

## Delivery to the coordinator

Use `deliveryMode: "messages"` in `black_gravity_run` for structured public questions, blockers and a final-result excerpt. `black_gravity_wait` returns `messages` and message cursors, omitting detailed events and progress notifications. A question can end a wait before the task finishes. The coordinator can read full results and diffs when needed with the chunk readers.

Messages include provenance, reported model, ID, sequence and timestamp. Text is limited to 2,000 characters and up to 100 messages are retained per task. Pages indicate when older messages were lost. The final reference points to `black_gravity_read_result` with its hash. Model messages are reports and grant neither test evidence nor integration authority.

Omission retains `events` and its event history. `black_gravity_events` remains available for explicit detailed queries. `black_gravity_set_delivery_mode` changes task delivery. Start from `after: 0` after a change and send `cursorMode` from the previous cursor. On a mode change the wait resets to zero and reports `cursorReset: true`. Resumes inherit delivery mode without changing permissions or roles.

## Concurrent execution

The plugin configures two simultaneous tasks. The standalone server defaults to one. `MAX_CONCURRENT_TASKS` accepts 1 to 16, and `MAX_CONCURRENT_OPENCODE_TASKS` accepts 1 to 16 (effective OpenCode concurrency is `min(MAX_CONCURRENT_OPENCODE_TASKS, MAX_CONCURRENT_TASKS)`). Group tasks (group-admitted and group continuations) are governed only by `MAX_CONCURRENT_TASKS`. For standalone (non-group) tasks, the queue is scanned in order and ineligible tasks remain queued in place: at most one active task of any kind runs per project (`workingDirectory`), at most one `agy` task runs overall, and `opencode` tasks run in parallel only across different projects within the effective OpenCode limit. Resumes of the same copy remain sequential.

## Session messages

Use `black_gravity_send_message({taskId, messageId, text})` to send up to 2,000 characters with a client-selected UUID. Repeating the same ID and text returns the existing receipt. The same ID with different text is refused. Up to 20 inputs are retained per task.

An active turn leaves the receipt `queued`. After it finishes, the bridge resumes the official session in the same copy and processes inputs sequentially. `sent` reports that the bridge accepted the turn. Model consumption is unverified. Failures and cancellations are explicit. An interrupted send with no evidence of acceptance is not retried automatically.

Follow `continuationTaskId` with a fresh cursor at zero. `continuationPending: true` in `black_gravity_wait` means inputs still await dispatch after the previous turn. Resumes retain selection, skills, role, mode and criteria. Messages grant no permissions or integration authority, and agy control requests remain unavailable.

## Custom roles

Set `BRIDGE_CUSTOM_ROLES` to a JSON array in the server environment and restart the connection:

```powershell
$env:BRIDGE_CUSTOM_ROLES = '[{"name":"security-review","baseRole":"reviewer","description":"Access control review","instruction":"Inspect access controls in the requested scope and cite actual evidence."}]'
```

`black_gravity_roles` lists available names, descriptions, bases and instruction sizes. Select a name in `role` of `black_gravity_run` or `black_gravity_handoff`. MCP schemas advertise configured roles. A name allows up to 32 lowercase letters, digits and hyphens. Each role requires a `baseRole` and up to 8,000 characters of instructions. The optional description is capped at 500 characters. Up to 20 roles are accepted. Invalid entries, including built-in names, empty instructions, unknown bases or duplicates, are skipped without granting the role or blocking startup, and appear in `configurationIssues`.

`planner` and `reviewer` bases retain read-only mode, JSON contracts and citation checks. `implementer` retains copy-based writes and the same verification and approval requirements for integration. Custom instructions count toward the prompt limit and grant no additional permissions. The task saves its role definition and resumes with the original instructions and base even after configuration changes. Start a new task or handoff to switch roles.

## Events, sessions, and cancellation

Discovery checks for `stream-json` and `--sandbox`. The project validated `agy` 1.3.2. Production CLI launch, NDJSON/stderr parsing, chunked response redaction, process cleanup reconciliation and completion validation run through `AgyExecutionAdapter` behind the neutral `ExecutionAdapter` contract (`src/execution-contract.ts`), while `TaskManager` retains the single queue, policy enforcement, copy isolation and persistence. `TaskManager` passes internal `AgyExecutionHooks` to `AgyExecutionAdapter`; pure `ExecutionAdapter` implementations declaring `cancel: 'supported'` receive `ExecutionContext` (`signal`, `onProcessStarted`, `onProcessCleanup`) and `TaskManager` awaits their process reconciliation after an abort up to a 30-second safety bound, while adapters without `cancel: 'supported'` receive only `ExecutionRequest` and host cancellation/timeout frees the queue slot and ignores late settlements without forcibly stopping provider internals. Structured events arrive as NDJSON and stderr diagnostics remain separate. Invalid lines are exposed as `stream.unparsed`, and output discarded at the line limit before denial inspection emits `process.output_rejected` and fails with `AGY_PROCESS_FAILED`. `EventStore` uses a bounded buffer and reports `truncated: true` when older events are lost. The bridge persists tasks, sessions, available events, model preferences and copy references atomically in `~/.black-gravity` or `BRIDGE_STATE_DIRECTORY`. Keep the state directory private and outside tracked projects and shared folders because it contains prompts and results.

With `BRIDGE_STATE_DIRECTORY` unset, startup and `--prepare-windows-runtime` perform a one-time migration when `~/.antigravity-mcp-bridge` exists, is nonempty and the new directory has no state. `wait` and `--windows-runtime-status` only read. An explicit state directory is used as given, including the previous path, without migration.

Migration copies files to `~/.black-gravity.migrating`, verifies each SHA-256 against the source, writes `migrated-from-legacy.json` last with the source path, date, file count, bytes, digest and skipped entries, then renames the directory to `~/.black-gravity`. Lock files (`*.lock`, `*.lock.recovery`), bridge `.tmp` leftovers and symlinks are skipped. Tasks, groups, project memory, approvals, policies, the model preference and runtime cache are copied byte for byte. File times and non-Windows permission bits are retained. New Windows files inherit the user profile ACL without copying explicit old ACL entries.

The previous directory stays in place for the previous build. Startup reports a blocked migration if Windows test leases are pending. With the Windows LPAC executor selected, `--prepare-windows-runtime` attempts native recovery before retrying a migration blocked by a lease. After migration, tasks carrying agent policy still read the old private policy storage, append to their receipts there on resume and delete those receipts on discard. Keep the previous directory until those tasks are discarded. Both state directories remain protected from sandbox policy paths. On rollback, the old build reads its own directory and newer work is not copied back. Copies created before the rename keep the `agy-mcp-copy-` and `agy-mcp-baseline-` names until discard.

The marker makes migration idempotent. After interruption, the next startup can discard an incomplete stage and start again, or publish a completed intact stage if the previous directory is idle and still matches it exactly. Creating and taking over staging is serialized by `~/.black-gravity.migrating.takeover`. A server that exits holding that gate can leave it behind and cause `legacy-state-busy`.

If the server refuses migration, it copies nothing and starts in degraded mode. Health reports `BRIDGE_STATE_DIRECTORY` in `configurationIssues` with:

- `legacy-state-busy` for a live or unverifiable old lock owner, a task owned by an active old server, a pending Windows lease, or a source file or directory that changes, appears, disappears or is replaced during the copy.
- `legacy-state-conflict` when both directories contain state and the new one was not migrated. A new directory holding only `windows-runtimes` is tolerated and its cache kept.
- `legacy-state-migration-failed` for another failure.

Stop the previous server or fix the cause and restart, or set `BRIDGE_STATE_DIRECTORY` explicitly.

**Recover a stale migration gate.** If health reports `legacy-state-busy` and stderr shows `Another server holds …\.black-gravity.migrating.takeover`, the gate was still present after a five-second wait. Another server can be staging or taking over a copy, or an exited server can have left the file behind. The bridge does not remove it automatically. Close every client that starts the server, including Claude Code and Codex. List the Node command lines, including servers launched through `npm start` (`node dist/src/index.js`), and confirm that all bridge processes have stopped:

```powershell
Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Select-Object ProcessId, CommandLine
```

The gate contains only `{"pid":<number>}`. Confirm that `Get-Process -Id <number>` fails for that PID. Remove only the gate, keep `~/.antigravity-mcp-bridge` and `~/.black-gravity.migrating` intact, and restart the client:

```powershell
Remove-Item -LiteralPath "$env:USERPROFILE\.black-gravity.migrating.takeover"
```

Startup discards incomplete staging or publishes a completed intact stage. An abandoned `~/.black-gravity.migrating.stale-<id>` is unused and can be removed after all servers have stopped.

Private state locks check file identity and a possession token before release. Recovery for a confirmed dead owner is serialized across processes. Incomplete locks, replaced files and interrupted recovery stay protected for local inspection with `STATE_BUSY`. Releasing an already released lock is idempotent. `StateStore` has no general cloud storage support. See [portable runtime](windows-runtime.md#portable-node-runtime) for the narrow OneDrive hardlink-count exceptions and the strict identity, hash, size, reparse, layout and single-link rules.

### Recover task IDs

Call `black_gravity_tasks` with an optional `limit` of 1–50 (default 20). Pass `page.nextCursor` as the opaque `cursor` (at most 512 characters) until the needed ID is found or the cursor is null. Pages use descending UTC-millisecond `createdAt`, then descending `taskId`. Each cursor is a position even if its task is evicted. Removing other tasks leaves surviving tasks in order without repeats or skips; new tasks ahead of the cursor appear only in a fresh listing. `page.limit` echoes the limit and `page.totalTasks` counts currently retained tasks.

`tasks` contains compact rows for messages mode and task metadata with `includedFileCount`, `testCount` and `lastTest` for other tasks. These rows omit prompts, file lists and test histories; `lastTest` excludes output and ProcessContainer receipts. An oversized task still appears as a `listingTruncated: true` stub with its ID, status and creation time; use `black_gravity_status` for details. `quarantinedTasks` is a bounded prefix ordered by task ID, and `page.quarantinedTotal` includes omitted entries.

The [tool contract](tools.md#task-listing) caps each successful stdio response at 256 KiB, measured as UTF-8 bytes of the serialized JSON-RPC envelope with the actual ID, both copies of the page and the terminating newline. IDs whose JSON serialization exceeds 1 KiB get `REQUEST_ID_TOO_LONG` instead of a page.

### Test evidence in shared state

New test continuations store inherited test history as summaries and retain their own complete receipts, with a total cap of 20 test entries. A summary preserves the test's result, hashes, provenance and sandbox metadata, sets `output` to `""` and `outputOmitted` to `true`, records the original SHA-256 as `outputSha256` and the source task as `inheritedFrom`, and omits the inherited ProcessContainer receipt. Further continuations keep the original digest and source even if that task is evicted. Integration gates and workflow validation digests keep the same semantics. New test continuations use the project's included-file list without copying it into their task metadata. Older snapshots remain readable without migration.

**Before creating test tasks with the new bundle, update every server that shares the state directory.** On summarized evidence, older servers fail `black_gravity_preview`, the entire `black_gravity_tasks` listing, and tools that return a strict task record (`status`, `result`, `test`, `discard`, `cancel`, `run`, `resume`, `handoff`, and `dispatch`). An older server can start `resume` or `handoff` from a summarized parent and then return an output-validation error; a client retry can duplicate the task. `black_gravity_integrate` still makes the same decisions.

### Default model

`black_gravity_list_models`, `black_gravity_get_model` and `black_gravity_set_model` accept an optional `provider` parameter (`agy` or `opencode`, defaulting to the primary executor). For the primary executor (`agy`), set `BRIDGE_DEFAULT_MODEL` to an ID returned by `agy models` for the initial default; `black_gravity_set_model` persists a preference in `model-selection.json` shared by servers with the same private state, with precedence: task `model`, saved preference, environment setting and the `agy` default. Additional executors (such as `opencode`) persist their preference separately in `model-selection-<provider>.json` without falling back to `BRIDGE_DEFAULT_MODEL`: when nothing is saved and `model` is omitted, tasks run without `--model`. Selection is checked against the selected executor's current model list before execution and unavailable IDs return `MODEL_NOT_AVAILABLE` naming the executor.

Pass `model: null` for the provider default. On a task it skips bridge defaults. In `black_gravity_set_model` it persists `null` (for primary, overriding `BRIDGE_DEFAULT_MODEL`). Omitting `model` uses the current preference for that provider. To restore the environment default for primary, stop the server and remove only `model-selection.json` from private state.

`black_gravity_resume` accepts exactly one of `taskId` or the `sessionId` from `black_gravity_status` for a completed task, including after a restart, and reuses its isolated copy. Unknown, active, failed (except `TEST_FAILED`), integrated and other-project tasks are refused before starting a process, task or copy. If the isolated copy or its private baseline no longer exists (for example after a restart cleared the temporary directory), resume, preview, tests and integration fail with `COPY_MISSING`; the bridge does not recreate the copy or run in the original project, and `black_gravity_discard` still discards the retained copy and marks the task discarded. Recover IDs with `black_gravity_tasks` and persisted sessions with `black_gravity_sessions`. Interrupted executions are never automatically repeated. They receive `SERVER_RESTARTED` when the previous process has ended. A live recorded PID blocks the copy with `ORPHAN_PROCESS_RUNNING`. The bridge does not kill recovered processes based only on PID. You can track another active server's tasks, but cancellation belongs to the starting server. Local locks prevent concurrent use of one copy. Cancellation stops the local subprocess, and partial copy changes can remain for review.

On cancellation and timeout, the first recorded intent wins (`TASK_CANCELLED` or `TASK_TIMEOUT`). Process exit `0` alone never marks a task completed: execution completes only with exit code `0`, an observed final `result` with exact `status: 'SUCCESS'`, no uninspected stdout/stderr loss from parser line limits (output truncated only for retained buffer/event storage after denial inspection still completes cleanly when no denial occurred), no unresolved non-`SUCCESS` or `needs-host` state (`ERROR`, `INVALID`, `WAITING`, `RUNNING`, `CANCELED`, `INTERRUPTED`, `TIMEOUT`, malformed status, or missing `result`), and no reported `agy` tool/permission/sandbox/hook soft denials (including `result.denied_actions`, `result.error`, streaming tool denials, explicit `agy`/hook/policy/sandbox/MCP/headless denials in `run_command` or `stderr`, pre-tool hook denials recorded in `agentPolicyReceipt.deniedCount` even with silent output and a guarded `finish`, and earlier stderr denials later evicted from bounded storage); ordinary OS or command errors such as `Permission denied (publickey)` or `EACCES` do not trigger false soft denials. Hook-denied reads (`read_file` or `view_file`) corroborated by `agentPolicyReceipt.deniedReadCount` under a staged execution policy allow a CLI run that finishes with `SUCCESS` and exit code `0` to end `completed` with `deniedReads` recorded (and a `task.denied-reads` event), while write or other tool denials, non-zero exits, higher-priority denials, and read denials without a staged hook receipt still fail. Incomplete states, unsolicited provider `cancelled`/`timeout`/`interrupted` outcomes (when no host cancellation or timeout occurred), uninspected output truncation, and soft denials fail using the existing `TaskStatus` values and error codes (`AGY_PROCESS_FAILED`, `AGY_AUTH_REQUIRED`, `AGY_MCP_PERMISSION_REQUIRED`, `AGY_SANDBOX_ACCESS_DENIED`, `AGY_SANDBOX_SETUP_REQUIRED`, `AGY_SANDBOX_BYPASS_DENIED`, `STREAM_PARSE_ERROR`), while host-requested cancellation and execution timeouts retain `cancelled`/`TASK_CANCELLED` and `timeout`/`TASK_TIMEOUT`. The bridge stops the process and descendants where process-group membership and OS permissions allow it. Structured diagnostics distinguish `AGY_NOT_FOUND` (missing binary), `AGY_PERMISSION_DENIED` (binary access denied), `AGY_PROBE_FAILED` (discovery probe failed), `AGY_INCOMPATIBLE` (missing `stream-json` or `--sandbox`), `CLI_INPUT_FAILED` (stdin, EPIPE or early EOF), `AGY_IO_FAILED` (stream I/O) and `AGY_PROCESS_FAILED` (abnormal process exit, non-`SUCCESS` result, uninspected output truncation, or soft CLI denial). The bridge redacts known secret and error patterns, adds no credential values to logs and passes no tokens as arguments. External tool errors can still contain unknown secrets.

For `OpenCodeExecutionAdapter`, ordinary read/search tool errors (`read`, `glob`, or `grep` when allowed in the active mode) matching OpenCode 2.4.0's `File not found: <path>`, `File not found: <path>\n\nThe folder <dir> does not exist. The nearest folder that does is <dir2>.`, `Cannot read binary file: <path>`, or `Search path does not exist: <path>` with no control characters and with the error path, any reported folder names (`<dir>` and `<dir2>`), and any string `input.path` or `input.filePath` resolving inside or equal to the task working directory do not mark the run incomplete; instead, completed runs record them in `toolErrors` (deduplicated per call key, items capped at 50) and emit a `task.tool-errors` event, while permission denials, external paths, write-tool errors, disallowed tools, and any unclassified errors continue to fail with `EXECUTION_INCOMPLETE`.

After every CLI run, including successful runs, the bridge observes its processes again and records `processCleanup` (including the launch's `containment` level and, on Linux, its start identity when known). Each executor declares a `processContainment` level (`contained`, `tracked`, or `none`, defaulting to `none`): `contained` means the kernel proves every process of the launch ended (PID namespace), `tracked` means every process of the executor stays within reach of identity reconciliation (PID plus start time), and `none` means the executor may leave processes outside tracking or records no identity. `AgyExecutionAdapter` declares `tracked`; `OpenCodeExecutionAdapter` declares `none` as its baseline and reports `contained` per launch inside the Bubblewrap PID namespace (and `none` otherwise, because its `setsid` server child escapes identity tracking).

An `agy` process that closes in time does not time out during cleanup. If the first check cannot confirm cleanup and observed no remaining processes, the bridge can make a single confirmation by identity with its own window of about 16 seconds. This can keep the task running for about 16 seconds past its execution deadline while confirming cleanup. The `process.cleanup` event and log report any reason for non-confirmation; a blocked preview includes the reason in the `PROCESS_CLEANUP_UNVERIFIED` message.

For `tracked` launches, cleanup signals the owned processes and checks for survivors with a three-second polling grace (reconstructing the tree on Windows by parent PID and creation time; Windows descendants whose intermediate parent already ended cannot be associated by parent PID and are outside that check, and on POSIX stopping the owned process group). If confirmation fails, `processCleanup.verified` is `false`. Unconfirmed launches are also tracked per copy in a private baseline `PROCESS_CLEANUP_UNVERIFIED` marker keyed by launch ID (recording `containment` and `start` when known) so later executions or repairs cannot clear an earlier unconfirmed entry, enforced before preview, integration, context, handoffs, artifact reads, resumes, tests, executor launches, and native test loop attempts; retention `QUEUE_FULL` errors caused by such tasks name the task and state that `black_gravity_discard` frees its slot. The unconfirmed-cleanup guard runs inside the copy operation after the copy lock is taken and reads the marker from disk, so every operation on the copy (preview, patch reading, verification, recorded tests, integration, context, artifacts, and fork) passes it and sees any marker written by another bridge instance; `black_gravity_discard` is the only operation that skips the guard so a marked copy can still be discarded. `contained` and `none` launches with unconfirmed cleanup block automatic discard, retention eviction, and copy operations until `black_gravity_discard` removes the copy (an unreadable marker also blocks automatic discard). `tracked` launches are reconciled on demand by PID plus start time (`reconcileLaunchIdentity`), which signals only processes whose exact recorded start (Linux `/proc` start time) is re-checked right before the signal; on Windows and macOS no exact start is recorded, so it never signals and confirms only when the launch's processes (and their known descendants) are gone, and a process group whose leader is gone stays unconfirmed. The Linux identity is recorded as `<boot_id>:<start ticks>` (or `boot-unavailable` when the boot ID cannot be read at recording time, which stays unconfirmed without any signal); a launch from a previous boot is confirmed without any signal, an identity without a boot ID or with an unreadable current boot ID stays unconfirmed without any signal, and records created before this change without `start` keep the previous rule. Confirmed launches mark the task record `processCleanup.verified: true`, and `tracked` launches do not block automatic discard or retention eviction (nor does automatic discard reconcile or signal them).

#### Process cleanup time budgets

The table counts waits per reconciliation, starting after the `agy` process closes or when the named caller enters reconciliation. Times assume the event loop can run its timers and exclude synchronous work, filesystem overhead, and executor shutdown before reconciliation.

- **Listing (15 s):** `PROCESS_LISTING_TIMEOUT_MS` in `runBoundedCommand` covers each Windows PowerShell listing and each macOS `ps` listing. On timeout the helper requests termination and rejects immediately without waiting for `close`. Linux `listProcessIdentities` reads `/proc` with no per-listing timer; OpenCode's `gated` utility wraps each listing in a 15 s race and aborts the capture after the race.
- **Windows termination (15 s total):** each reconciliation has one `taskkill` deadline starting with the initial signal batch. It covers every target, including signals for descendants discovered during grace. On expiry, the pending `taskkill` is stopped and remaining signals are skipped. A later valid listing can confirm cleanup; a signal or listing timeout cannot.
- **Polling grace (3 s):** the default `graceMs` starts after the initial signals. An iteration can start a listing at the end of grace and wait for the full listing timeout. If a signal issued from the loop times out, the extra observation starts at the shared `taskkill` deadline, within the same overall ceiling.

| Reachability | Caller and platform | Worst-case waits |
| --- | --- | --- |
| Production | `agy` post-exit, Windows: first listing is valid with no targets | One listing: **15 s**. |
| Production | `agy` post-exit, Windows: first listing finds targets | Initial listing 15 s + `taskkill` 15 s + grace 3 s + an in-flight listing 15 s: **48 s**. If targets remain, no identity confirmation runs. A failed follow-up listing also keeps the last known targets. |
| Production | `agy` post-exit, Windows: first listing fails with no observed targets | Initial listing 15 s + one identity listing up to 15 s: **30 s**. If termination was already requested at exit, the second listing is skipped. A present root returns `start-missing`; an absent root is checked for `windows-leftovers`. |
| Production | `agy` post-exit, POSIX: `reconcileOwnedProcesses` | Synchronous `process.kill` signal and liveness probes, with **3 s** of grace. If the group still appears alive and termination was not already requested at exit, `agy` proceeds to identity confirmation. |
| Production | `agy` POSIX identity confirmation after the group check | macOS: one `ps` listing, **15 s**, for **18 s** combined. Linux: `/proc` has no per-listing cap; the caller's abort race caps the confirmation (up to **15.5 s** for the minimum window, **18.5 s** combined; a later task deadline can allow longer). |
| Production | OpenCode `reconcileTrackedProcesses`, Windows, gated utility or ordinary run | Initial listing 15 s + `taskkill` 15 s + grace 3 s + final listing 15 s: **48 s**. Gated utilities additionally check for unattributed survivors and a reaping acknowledgement. |
| Production | OpenCode `reconcileTrackedProcesses`, macOS gated or ordinary, Linux gated | Initial listing 15 s + grace 3 s + final listing 15 s: **33 s**. Signals are synchronous; there is no `taskkill`. |
| Production | OpenCode `reconcileTrackedProcesses`, Linux ordinary run | Initial `/proc` listing + grace 3 s + an in-flight `/proc` listing. **No fixed wall-clock ceiling** for ungated `/proc`. PID-namespace cleanup takes a separate path. |
| Production | Task manager: discard/reuse checks, marker reconciliation, or on-demand task reconciliation; Windows and macOS | One listing per launch: **15 s**. Without a recorded start, these paths do not enter the matching-root grace loop. They may reconcile multiple launches in sequence. |
| Production | Same task manager callers, Linux | For a matching root: initial `/proc` listing + synchronous signals + grace 3 s + an in-flight `/proc` listing. **No fixed wall-clock ceiling**. Missing, invalid or different-boot identities can skip signals or the listing. |
| Production | ProcessContainer live exit confirmation or recovery, Windows | With no recorded start, an absent/mismatched root, or recovery without a PID: one inspection, **15 s nominal**. A matching recorded start needs up to two inspections despite `graceMs: 0`: **30 s nominal**. No signals are sent. Live confirmation requests abort at **10 s** across both listings. |
| Injected only | Windows `reconcileLaunchIdentity` with a matching start, but no matching `currentStart` | Initial listing 15 s + grace 3 s + final listing 15 s: **33 s** for default grace, with no signals. In the `agy` confirmation path, after a failed first listing this can reach **48 s** if the task deadline is far enough away. |
| Injected only | Windows `reconcileLaunchIdentity` with both matching start and matching `currentStart` | Initial listing 15 s + `taskkill` 15 s + grace 3 s + final listing 15 s: **48 s**. Adding a failed first listing gives **63 s** if both identities are injected and the abort window allows it. |

`agy` does not record a start on Windows or macOS; `launchIdentityMatches` requires a recorded start, and the default `readProcessStart` cannot authorize an identity signal outside Linux. ProcessContainer can record a Windows start from its own listing, but explicitly supplies a `currentStart` that never authorizes a signal. `confirmCleanupByIdentity` uses the later of the task deadline and the 16 s minimum window offered by `agy`, and requests abort 500 ms before that deadline. Its `Promise.race` can return while reconciliation unwinds in the background.

ProcessContainer's `inspectWindows` sets `execFile`'s timeout to 15 s and forwards the caller's abort signal. The nominal limits above assume Node settles the subprocess callback promptly on termination; there is no independent race around `execFile` or time limit on resolving the Windows installation directory. A failed inspection, including one with partial output, cannot prove exit.

OpenCode's stop path can also wait for initial capture and a fresh listing before reconciliation, then for its own 3 s shutdown grace (with another 3 s when a gated launcher needs time to reap after IPC disconnect). After reconciliation, it can wait another 250 ms for streams to close. These waits are separate from the reconciliation ceilings.

Line-ending restoration and Git checkpoint archiving are outside the process cleanup budget. `restoreCrlfLineEndings` walks and rewrites files without a wall-clock timer. The archive has no aggregate deadline; Git commands use the host Git defaults of 120 s per command and up to 3.25 s more for streams to close after termination (the Git excludes-file lookup is capped at 10 s before that grace). File and blob operations in the archive have no wall-clock timer.

When the MCP client closes the server's standard input (on every platform) or the server receives `SIGHUP` (POSIX), it stops accepting requests, lets running tasks finish within their own timeout, saves their state and exits; on POSIX, `SIGINT` and `SIGTERM` cancel running tasks, save them as `cancelled` and exit. On Windows, a forced termination (for example `kill('SIGTERM')` from a client) ends the server without running this cancellation, so close standard input instead; CI covers the closed-input case on Windows and the signal cases on Linux.

### Persisted execution identity

Each task snapshot persists an internal `execution` object in private bridge state (`provider`, `adapterId`, `adapterVersion`, `requested: { model, effort }`, and `observed: { model, status }`), while omitting `execution` from MCP tool outputs so public schemas stay unchanged. `requested` records the selected model and effort (or `null` when defaulted/unset), and `observed` starts as `{ model: null, status: "not-observable" }`: it updates to `{ model, status: "observed" }` only when the stream `init` event reports a non-empty `model` that differs from the requested model or when no model was requested, keeping an echo of the requested model as `not-observable`, never substituting the requested model when `init` omits it or when running a pure non-`agy` adapter, and emitting a `model.mismatch` event when the observed model differs from a requested model. When the observed model of any task that ran in the same isolated copy (including test continuations) differs from its requested model, `black_gravity_verify` fails with a `model-identity` check (blocking integration), integration and workflow node validation apply the same copy-wide check even to older `passed` verifications, and `black_gravity_comparison` marks the comparison incomplete and excludes that mismatched task's opinion from `findings`; an observed value equal to the requested model (including in older snapshots) is never treated as confirmation. The mismatch marker is stored on the project copy, survives task eviction from retention, and is inherited by copies forked via handoff.

Saved identities reload identically across restarts. Legacy snapshots without `execution` remain readable without rewriting stored files and count as provider `"agy"`; older snapshots with a persisted model mismatch are rewritten once on load to record the mismatch marker on every task sharing that copy. Before starting any process, `black_gravity_resume` and session continuations compare the persisted or legacy-implied provider against the active executor's `identity.provider` and refuse any mismatch with `INVALID_SESSION`.
