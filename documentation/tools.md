# Tool profiles and catalog

## Tool profiles

Set `BRIDGE_TOOL_PROFILE` in the server environment and restart the MCP connection.

| Value | Tools | Catalog and execution |
| --- | --- | --- |
| `full` (default) | 53 | All tools, preserving the existing configuration. |
| `query` | 39 | Queries, models, sessions, handoff, comparison and sandbox policy inspection. Read-only tasks. |
| `review` | 42 | Queries plus preview, patch reads and verification. Read-only tasks. |
| `implementation` | 53 | Full flow, including tests, authorized integration and discard. |

`black_gravity_health.toolProfile` reports the profile. Tools outside it are unregistered and direct calls are refused. `query` and `review` refuse `mode: "write"` and default to read-only when the mode is omitted. Sandboxing and integration approval still apply. Unknown profile values prevent startup.

## Tool catalog

Every tool publishes an `outputSchema` describing fields and types in its structured response, including success and `error: { code, message }`. The SDK checks required fields before returning successful responses, and clients can validate the received JSON. Raw CLI data has an open type because its format belongs to the provider. Schema validation does not verify a model's execution claims.

| Tool | Purpose |
| --- | --- |
| `black_gravity_health` | Checks executable, version, apparent authentication, capabilities, registered `executors` availability, and `antiAiCraft` snapshot status. |
| `black_gravity_list_models` | Lists IDs returned by the selected `provider` (defaults to the primary executor). |
| `black_gravity_capabilities` | Reports each CLI capability as observed, absent or unknown from version and help output only, whether the CLI exposes the model actually used, recorded edit-tool restrictions, and registered `executors` declared capabilities. |
| `black_gravity_resolve_model` | Resolves the `flash` or `argon` alias and requested effort to an exact ID from `agy models`, without substituting or downgrading, and reports effective-model observability. |
| `black_gravity_get_model` / `black_gravity_set_model` | Reads or saves the default model for the selected `provider` (defaults to primary). `null` resets to the provider default. |
| `black_gravity_context` / `black_gravity_handoff` | Inspects and transfers plans, decisions, criteria and evidence to another role in an independent copy, optionally selecting another registered `provider`. |
| `black_gravity_compare` / `black_gravity_comparison` | Requests reviews from two to four models and gathers findings, differences, failures and observed usage. |
| `black_gravity_get_agent_policy` | Lists native ceilings and configured MCP IDs and tools without transport or credentials. |
| `black_gravity_roles` | Lists built-in and configured custom roles. |
| `black_gravity_get_sandbox_policy` | Reads normalized global policy, ceilings and current hash. |
| `black_gravity_set_sandbox_policy` | Replaces the global policy after checking its previous hash, with a human MCP form in `ask` mode. |
| `black_gravity_send_message` | Queues caller text with an idempotent receipt and official session continuation. |
| `black_gravity_run` | Starts a task and returns its `taskId`. |
| `black_gravity_dispatch` | Starts a task through the provider-neutral entry with an explicit `provider` from the registered executors (see `black_gravity_health` for availability) and the same fields as `black_gravity_run`; strict input rejected before dispatch, compact response with the selected executor identity. |
| `black_gravity_list_project_files` | Lists files eligible for copying. |
| `black_gravity_preview` | Shows added, modified and deleted files, line totals, per-file statistics, patch, hash and recorded tests. |
| `black_gravity_record_test` | Records client-reported command, output and exit code against the hash. |
| `black_gravity_test` | Runs the exact command with the caller's sandbox selection and captures evidence from the selected executor. |
| `black_gravity_verify` | Checks task criteria and review evidence against actual files. |
| `black_gravity_read_patch` | Reads a patch by file or in chunks bound to the complete hash. |
| `black_gravity_read_result` | Reads the final CLI JSON in chunks with a content hash. |
| `black_gravity_read_structured_result` | Reads retained structured JSON in chunks bound to its content hash. |
| `black_gravity_artifacts` | Lists retained task artifacts with paths, byte sizes and SHA-256 hashes. |
| `black_gravity_read_artifact` | Reads a retained artifact in chunks bound to its SHA-256 hash. |
| `black_gravity_set_delivery_mode` | Changes a retained task's delivery mode. |
| `black_gravity_usage` | Aggregates observed tokens by task, session and model. |
| `black_gravity_integrate` | Applies the verified patch to the original under the configured approval mode. |
| `black_gravity_tasks` | Recovers locally persisted task IDs and metadata in [bounded pages](#task-listing). |
| `black_gravity_status` | Reads state, process, session, usage and Git snapshots. |
| `black_gravity_wait` | Waits up to 60 seconds with MCP notifications for observed events. A wait timeout leaves the task running. |
| `black_gravity_events` | Reads events after the `after` cursor. |
| `black_gravity_result` | Returns the result or reports `ready: false`. |
| `black_gravity_discard` | Removes the copy and baseline of a finished task. |
| `black_gravity_cleanup` | Removes finished copies whose retention period expired. |
| `black_gravity_cancel` | Cancels a queued task or stops the local process. |
| `black_gravity_sessions` | Lists sessions known to local state. |
| `black_gravity_resume` | Resumes by `taskId` or the `sessionId` from `black_gravity_status`. |

See [groups and specialist controls](groups.md) for the group, workflow and memory tools, and [task management](task-management.md) for delivery, waiting and lifecycle details.

`black_gravity_run` takes a `prompt`, an absolute `workingDirectory` at a Git repository root, and optional `model`, `timeoutSeconds`, `mode` and `includePaths` relative to the root. Without `includePaths` the bridge copies tracked and untracked files that pass all Git ignore rules, including `.gitignore` and `.git/info/exclude`. Tracked files that later become ignored are excluded too. `includePaths` only narrows selection. Symlinks and paths outside the root are refused. Check `black_gravity_list_models` before selecting a model.

See [test sandbox policy](configuration-and-security.md#test-sandbox-policy) for test selection and [review and integration](review-and-integration.md) for the implementation flow.

### Task listing

`black_gravity_tasks` takes `limit` (integer 1–50, default 20) and an optional opaque `cursor` (string, at most 512 characters). Send `arguments: {}` for the default first page. It returns `{ tasks, quarantinedTasks, page: { limit, nextCursor, totalTasks, quarantinedTotal } }`. Tasks are ordered by `createdAt` normalized to UTC milliseconds, descending, then by `taskId` in descending string order. Pass `page.nextCursor` as `cursor` to continue strictly after the last returned key; `null` ends the listing. A valid key remains a position after its task is removed. Invalid cursor strings return `INVALID_CURSOR`. Retained tasks are not repeated or skipped as other tasks are removed. Newer keys added ahead of the cursor appear only in a fresh listing. `totalTasks` counts all retained tasks when the current page was built.

Messages-mode rows use the existing compact task metadata. Other rows omit `prompt`, replace `includedFiles` with `includedFileCount` (the record's list when present, otherwise the project's list, or zero), and replace `tests` with `testCount` and `lastTest`. `lastTest` is null when there is no test; otherwise it contains `command`, `exitCode`, `sha256`, `recordedAt`, `source`, and, when present, `testTaskId` and `sandbox`. If a row does not fit, it starts the next page. If it does not fit even as the first row, it is returned as `{ taskId, status, createdAt, listingTruncated: true }`; call `black_gravity_status` for full metadata. `quarantinedTasks` is a bounded prefix of `{ taskId, reason }` entries sorted by ascending task ID. Subtract its length from `page.quarantinedTotal` to find how many entries were omitted.

Each successful page is at most 256 KiB (262,144 bytes) on stdio. This counts the UTF-8 bytes of `JSON.stringify({ result, jsonrpc: '2.0', id }) + '\n'` with the actual request ID and terminating newline. Both `result.structuredContent` and `result.content[0].text` carry the page; `text` is exactly `JSON.stringify(page)`, and its escaping and the quarantine entries count toward the limit. Request IDs whose JSON serialization exceeds 1 KiB (1,024 UTF-8 bytes) get `REQUEST_ID_TOO_LONG` instead of a page; the error still echoes the ID in the JSON-RPC envelope.

**Update every server sharing the state directory before creating test tasks with the new bundle.** On summarized evidence, older servers fail preview, the entire task listing and responses containing strict task records. An older server can start a resume or handoff before output validation fails, so retrying can duplicate the task. Integration keeps the same decisions. See [test evidence in shared state](task-management.md#test-evidence-in-shared-state) for the affected tools.
