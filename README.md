# Agent Worker

An A2A v1.0 coding agent server for Agent Office, with a built-in model harness and local Codex and Claude Code adapters. Office discovers the Agent Card and calls the worker over HTTP. All three runtimes use the same task store, authentication, file handling, and lifecycle implementation.

## Run

Node.js 22.5 or newer is required. No npm dependencies are needed.

```sh
cp .env.example .env
# Set WORKER_A2A_TOKEN, WORKER_PUBLIC_URL, and PROVIDER_*.
npm start
```

For locally authenticated CLI runtimes:

```sh
npm run start:codex
npm run start:claude
```

Install and sign in to the corresponding CLI first. Provider API credentials are unnecessary for these adapters. Codex settings include `CODEX_EXECUTABLE`, `CODEX_MODEL`, `CODEX_PROFILE`, `CODEX_SANDBOX` (default `workspace-write`), and `CODEX_EPHEMERAL`. Claude settings include `CLAUDE_EXECUTABLE`, `CLAUDE_MODEL`, and `CLAUDE_PERMISSION_MODE` (default `bypassPermissions`). Use CLI execution only for trusted assignments. Each task receives its own workspace; this is filesystem organization, not an OS security sandbox.

`PORT` defaults to 3000 (`start:claude` sets 8099). Set `WORKER_PUBLIC_URL` to the actual externally reachable HTTP(S) base URL, including the correct port. `HOST` controls the listen address. For remote deployments use HTTPS at a reverse proxy preserving the advertised path and request headers.

Append `-- --tui` to an npm start command for the terminal monitor. Space pauses the display, arrow keys browse activity, `r` resumes, and `q` exits. The web console is at `/`, and the test lab at `/test`. Authenticated services ask console users for the worker bearer token, then use an eight-hour HttpOnly, same-site session cookie. A2A requests always use the bearer header.

YAML and environment-file launchers remain available:

```sh
node bin/agent-worker.js --config examples/research-assistant.yaml --tui
node bin/agent-worker.js --config agent-worker.yaml --service developer
node bin/agent-worker.js --config .env.developer
```

Relative workspace/database paths resolve from the configuration directory. Each worker process must have its own database and workspace root.

## Connect from Office

In **Agent workers → Connect agent**, enter the worker base URL (or its complete `/.well-known/agent-card.json` URL) and the configured `WORKER_A2A_TOKEN`. Discovery and the advertised `/a2a` endpoint share an origin. The endpoint must be reachable from the Office server.

For separate callers, set `WORKER_A2A_TOKENS` to a JSON object mapping stable caller names to distinct tokens. Rotating a value while keeping its caller name preserves access to that caller's existing tasks. `WORKER_A2A_TOKEN` uses the caller name `office`. If neither setting is supplied, the service is unauthenticated and all requests share one anonymous caller; use that mode only for isolated local development.

`AI_HARNESS_OFFICE_URL`, `AI_HARNESS_WORKER_TOKEN`, socket registration, heartbeats, reconnects, injected task MCP servers, and Office artifact uploads are no longer part of execution. Existing `.env` files must be updated explicitly; legacy credentials are not automatically accepted as A2A credentials. Drain legacy work before replacing the service, then register the new URL in Office.

## Protocol

The advertised binding is **JSONRPC**, protocol version **1.0**, at `/a2a`. Implemented methods:

- `SendMessage`: validates native `ROLE_USER` messages, generates task/context IDs, and starts execution. `configuration.returnImmediately: true` returns a submitted Task promptly. Otherwise it waits for a terminal or interrupted state.
- `GetTask`: returns the Task directly, including recoverable artifacts and optionally bounded history.
- `ListTasks`: owner-scoped listing with context/status/timestamp filters, pagination, bounded history, and optional artifacts.
- `CancelTask`: aborts execution and returns the resulting Task only after execution stops. If the engine does not stop within `WORKER_CANCEL_TIMEOUT_MS` (default 10000), cancellation returns an error; poll for the eventual result.

Streaming, push notifications, extended cards, and tenant routing are not enabled. Unsupported capability operations return protocol errors. The worker currently represents model questions as Tasks too; it does not guess whether a prompt should bypass task execution and return an immediate Message.

```sh
curl http://localhost:3000/a2a \
  -H "Authorization: Bearer $WORKER_A2A_TOKEN" \
  -H 'Content-Type: application/json' -H 'A2A-Version: 1.0' \
  -d '{"jsonrpc":"2.0","id":"submit-1","method":"SendMessage","params":{"message":{"messageId":"request-1","role":"ROLE_USER","parts":[{"text":"Create hello.txt containing Hello."}]},"configuration":{"returnImmediately":true}}}'
```

Use the returned task `id` with `GetTask` or `CancelTask`. A continuation supplies that ID as `message.taskId`, its original `contextId`, and a new message ID. Only input/auth-required tasks accept continuation; terminal tasks cannot be reopened. Requests to an actively executing task are rejected instead of scheduling overlapping runs. Submission retries are not deduplicated; recover known assignments with `GetTask`.

## Execution and delivery

Native text, structured data, base64 files, and HTTP(S) resource URLs are passed to execution. Text parts labeled `# Input file: relative/path` and raw parts with `filename` are materialized after path validation. URL parts are supplied as resource references, not automatically fetched by the transport. Input limits are 100 files and 20 MiB, with a default 32 MiB HTTP request limit (`WORKER_MAX_MESSAGE_BYTES`).

`WORKER_WORKSPACE` defaults to `.workspace`. Each server-generated task ID owns a directory that is reused for continuation. Stateless CLI adapters receive previous conversation text with each resumed request. Model/tool telemetry stays local. A runner can return a string, or `{ text, state, artifacts }`; supported interrupted states are `TASK_STATE_INPUT_REQUIRED` and `TASK_STATE_AUTH_REQUIRED`. These pauses must be explicitly reported by the runner; CLI prose alone does not trigger them.

Completed tasks contain their final response in `status.message`. Changed/new workspace files are returned as native base64 ZIP artifacts with project-relative entries and no wrapper directory. Unchanged supplied files, hidden files, `node_modules`, and symlinks are excluded. ZIP delivery is bounded to 90 MiB and 5,000 files; the serialized artifact collection is bounded to 120 MiB. Oversized delivery fails explicitly. Deletions are not represented by ZIP delivery. Custom runners may return native text/data/raw/URL artifacts; URL availability remains the runner's responsibility.

`WORKER_CONCURRENCY` defaults to 1. The built-in harness uses `PROVIDER_*`, `WORKER_MAX_TURNS`, `WORKER_TOOLS`, prompt overrides, and optional locally configured MCP tools. Office-specific collaboration tools remain optional utilities and are not required or enabled by default. POSIX CLI cancellation signals the CLI process group, including child tools; Windows falls back to terminating the CLI parent. Tool or external-service side effects cannot be rolled back by cancellation.

## Persistence and recovery

`WORKER_TASK_DB` defaults to `db/tasks.sqlite`. A2A records are stored in separate tables, preserving legacy tables for audit. Tasks, caller ownership, history, final status, and artifact bytes are retained indefinitely until an operator removes them. Back up the database and workspace together; protect both as task data. Run only one worker process against a database.

HTTP disconnects and Office timeouts do not cancel work. After a worker restart, completed artifacts remain queryable, interrupted tasks remain resumable, and previously submitted/working tasks become explicitly failed without replay. Graceful shutdown requests cancellation. This implementation does not automatically resume a model/subprocess after a worker crash.

## Verification

```sh
npm test
node --test test/worker.test.js test/codex.test.js test/claude.test.js
```

Tests cover the protocol boundary, native file exchange, continuation, isolation, cancellation, restart recovery, CLI invocation, and local console APIs. Real model accounts and an external Office deployment are not exercised by unit tests. Use the [migration acceptance checklist](docs/legacy-worker-a2a-migration.md#12-acceptance-checklist) for deployment validation. Protocol reference: [A2A v1.0](https://a2a-protocol.org/v1.0.0/specification/).
