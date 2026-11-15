# Agent Office integration

The default integration is **Office WebSocket v2.0**, implemented from [websocket-v2-integration.md](websocket-v2-integration.md). This is an Office protocol inspired by A2A, not an official A2A binding. The harness, Codex, and Claude adapters share its durable execution and recovery implementation.

## Configuration and cutover

1. Drain or stop existing v1 assignments before upgrading the same worker identity.
2. Generate the shared token in Office under **Add member → WebSocket agent**.
3. Set `AI_HARNESS_OFFICE_URL`, `AI_HARNESS_WORKER_TOKEN`, and a stable, unique `WORKER_NAME` (or the adapter's `CODEX_WORKER_NAME` / `CLAUDE_WORKER_NAME`). Set `WORKER_PROTOCOL_VERSION=2.0`, which is also the default.
4. Keep `WORKER_TASK_DB` and `WORKER_WORKSPACE` persistent and private. Every process needs its own database and workspace root. The worker generates its resume token before registration and stores it in the database under the Office endpoint and worker name. Neither token is logged or exposed through the console.
5. Start the chosen worker. The outbound socket is enough for Office; no public worker HTTP endpoint is needed. Use `wss://` outside trusted local networks.

`WORKER_PROTOCOL_VERSION=1.0` explicitly selects the legacy implementation. Do not downgrade a registered v2 identity. Standard A2A agents use Office's separate Agent Card integration; this worker's legacy discovery route is not a standard A2A interface.

The local console continues using its existing local HTTP APIs; it does not ask for the Office shared token or introduce an inbound A2A token. Bind it to loopback (`HOST=127.0.0.1`, as in the examples) unless separately protecting remote console access.

## Lifecycle and reliability

Office supplies task, context, and message IDs. The worker commits commands before starting execution and deduplicates repeated task/continuation messages. Direct questions use the same task pipeline with `direct: true`; they do not use v1 direct-message responses. Workspaces remain separate per task even when tasks share a context.

Status/artifact events use lowercase v2 states, increasing sequence numbers and unique event IDs. Exact event frames are stored before transmission and retried every `WORKER_EVENT_RETRY_MS` (default 2000). Only the oldest unacknowledged sequenced event is transmitted. A sequence gap blocks ordinary delivery and requests `task_sync`.

Socket loss does not cancel execution. On reconnect, existing work waits for Office's `task_get` and returns an authoritative snapshot. Ordinary events resume only after the matching snapshot acknowledgment. Snapshots retain all inline artifacts, even when empty. Every new `task_get` discards old upload credentials/IDs and reuploads the retained ZIP using the fresh assignment credential. Duplicate snapshot requests reuse their saved response. Import rejection is recorded in console task details; repeated snapshot import failures wait for fresh reconciliation instead of looping uploads indefinitely.

Task state, received command IDs, event sequence, exact outbox frames, cancellation requests, snapshot responses, inline artifacts and resume identities are durable SQLite records. Records and ZIPs are retained indefinitely; back up the database and workspace together. Worker restart does not replay running tools: unfinished execution becomes explicitly failed, while interrupted tasks and retained final outputs remain recoverable. A finished run awaiting delivery can complete through a later snapshot. Office timeouts are not cancellation requests.

## Continuation and cancellation

A runner can return `{ state: 'input_required', text: 'Which variant?' }` or `auth_required`. A `task_continue` resumes the original task/workspace and preserves its sequence. CLI text is not interpreted as a protocol pause automatically; the CLI adapters normally finish each invocation with `completed`.

Cancellation requests are persisted and deduplicated. The worker signals the model, tools, CLI process group (POSIX), and pending upload; it reports `cancelled` only after execution stops. If execution remains active beyond `WORKER_CANCEL_TIMEOUT_MS` (default 10000), it sends a durable `NOT_CANCELABLE` response and later reports the actual stopped outcome. Completion that already won the race remains completed. Windows falls back to terminating the CLI parent. Cancellation cannot undo prior external side effects.

## Inputs, MCP, and outputs

V2 inline parts contain `text` or `data`, with optional `mediaType` and plain `filename`. Binary A2A `raw`/`url` parts and v1 `kind`/`mimeType` parts are rejected. Inputs are instructions/context; use assignment-scoped Office MCP tools to fetch project files. No project filesystem is shared with Office.

The built-in harness and both CLI adapters receive task-scoped MCP access when supplied. A private loopback relay forwards MCP calls with the latest validated Office credential, allowing credentials from `task_get` to take effect without restarting running tools. Shared registration and resume credentials are excluded from subprocess environments. CLI runtime permissions still apply: task directories are not OS isolation boundaries.

A runner may return text, or `{ state, text, parts, artifacts }`. `parts` allows structured JSON replies. Optional runner callbacks `onProgress(text)` and `onArtifact(artifact, { append })` generate durable v2 status/artifact events. Artifacts use stable IDs. All inline output is validated against advertised `text/*` and `application/json` modes.

Workspace files are packaged in a ZIP without a wrapper directory, uploaded through the latest task-scoped `artifactUpload` configuration, and referenced by `uploadedArtifactIds`. Hidden files, `node_modules`, and symlinks are excluded in v2. No connectivity-test file is uploaded by v2 registration. Output is bounded to 100 MiB combined delivery and 5,000 ZIP entries. Inline limits follow the negotiated maximums: 2 MiB per frame, 256 KiB/100 parts per array, and 1 MiB/100 artifacts per collection. Final results are not reported as delivered when uploads fail.

## Verification

```sh
npm test
node --test test/office-v2.test.js test/office-connection.test.js test/worker.test.js test/codex.test.js test/claude.test.js
```

The v1 suite explicitly selects `1.0` and remains a compatibility check. V2 fixtures exercise persistence, deduplication, event retries, pause/resume, confirmed/rejected cancellation, disconnect recovery, snapshots, upload reset, and credential refresh. Complete the guide's acceptance checklist against an actual Office deployment before cutover; unit fixtures do not validate a remote deployment or model account.
