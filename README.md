# Agent Worker

## Run Codex in an existing repository

Install the command globally from this project:

```bash
cd /path/to/agent-worker
npm install -g .
```

If the system npm prefix requires administrator access, use
`npm install -g . --prefix "$HOME/.local"` and ensure `~/.local/bin` is on your PATH.

Then launch it from any Git checkout (including a subfolder):

```bash
cd /path/to/my-app
kojomiki --key YOUR_WORKER_TOKEN
# Optional terminal dashboard:
kojomiki --key YOUR_WORKER_TOKEN --tui
```

Codex is the default worker; the explicit `--codex` flag is optional.
Requires Git, Node 22.5+, and a locally installed, authenticated `codex` CLI.
HTTP(S) Office URLs are converted to WS(S); a bare origin uses `/ws/workers`.
Office defaults to `https://office.kojomiki.com/`. Override it with `--office URL`
or `AI_HARNESS_OFFICE_URL` (the flag takes precedence). You can omit `--key`
when `AI_HARNESS_WORKER_TOKEN` is exported. Environment credentials keep the key out of
shell history. This launcher does not load the application's `.env` file.

Codex edits the existing checkout directly. Requests share a serial execution queue;
local changes are preserved without automatic commits, stashes, or branch switches.
Task history, response ZIPs, and an initial Git status snapshot live under
`~/.local/share/agent-worker/<repository-id>/`. Only task responses are automatically
archived and served, not repository files. The local console binds to loopback on an
available port by default; `HOST` and `PORT` can override it.

One worker can own a checkout at a time. Normal shutdown releases its lock. After a
forced kill or crash, inspect the PID in the reported `worker.lock` file and remove
that file only after confirming the old process has stopped. Existing
`npm run start:codex` isolated-workspace behavior remains available.

![Agent Worker Console](screenshots/console-redesign.png)

An asynchronous coding worker for AI Agent Office. By default it initiates an outbound
**Office WebSocket v2.0** connection, persists task commands and result events, and recovers
work through snapshots after reconnect. The harness, Codex, and Claude adapters share this
implementation. Office v2 is not an official A2A binding, and no inbound public worker
endpoint is required.

See [current integration and cutover instructions](docs/AGENT-INTEGRATION.md) and the
[WebSocket v2 protocol guide](docs/websocket-v2-integration.md). Set
`WORKER_PROTOCOL_VERSION=1.0` only for deliberate legacy compatibility.

## Run

Node.js 22.5 or newer is required.

```sh
cp .env.example .env
# Configure AI_HARNESS_OFFICE_URL, AI_HARNESS_WORKER_TOKEN, WORKER_NAME,
# and the PROVIDER_* settings.
npm start
```

Run the terminal monitor with:

```sh
npm start -- --tui
```

The dashboard shows Office and MCP connectivity, the selected model, task and
message queues, recent tasks, and model/tool activity. It refreshes twice per
second and adapts to terminal size. Press **Space** to pause, **Up/Down** to browse
activity history, **r** to return to live updates, or **q / Ctrl+C** to stop the
worker. Quitting restores the terminal; it also stops the running agent.
Piped or redirected output uses plain logs. No additional dependencies are needed.
Use the `--` separator so npm forwards `--tui` to the worker.

The YAML launcher also supports the dashboard:

```sh
node bin/agent-worker.js --config examples/research-assistant.yaml --tui
# Select a service when the manifest contains multiple workers:
node bin/agent-worker.js --config agent-worker.yaml --service developer --tui
```

You can also select an environment file directly:

```sh
node bin/agent-worker.js --config .env.secretary --tui
```

Files named `.env`, `.env.*`, or `*.env` are loaded as environment files. Their
values override inherited shell variables; unspecified values inherit from the
shell. Relative workspace and database paths resolve from the selected file's
directory. `--service` applies only to YAML manifests.

### Use a local Codex session

[`codex.js`](codex.js) is an Agent Office adapter for the locally installed Codex CLI. It uses the
existing Codex login and configuration, gives each Office task an isolated workspace, answers
direct questions, supports confirmed cancellation, and publishes task workspaces through the same
worker protocol:

```sh
codex login                 # only needed when Codex is not already authenticated
npm run start:codex
# Show the terminal monitoring dashboard:
npm run start:codex --tui
# Explicit argument forwarding also works:
npm run start:codex -- --tui
```

It reads the normal Office and worker settings from `.env`. For this adapter, values in `.env` are
authoritative over inherited shell variables, ensuring it uses the same Office URL and worker token
as the other agents. These optional settings customize the Codex subprocess:

```dotenv
CODEX_EXECUTABLE=codex
CODEX_WORKER_NAME=
CODEX_MODEL=
CODEX_PROFILE=
CODEX_SANDBOX=workspace-write
CODEX_EPHEMERAL=false
CODEX_MAX_DIAGNOSTIC_BYTES=32768
```

By default, the adapter registers as `codex-<hostname>` so Codex workers from different computers
are easy to distinguish. Set `CODEX_WORKER_NAME` to override that name. Leaving `CODEX_MODEL` and
`CODEX_PROFILE` empty preserves the local Codex defaults. Approval prompts are disabled because
Office work is unattended; Codex still runs in the configured sandbox, which defaults to
`workspace-write`. Each request starts a separate local Codex conversation so concurrent tasks and
unrelated direct messages cannot contaminate one another.

### Use a local Claude Code session

[`claude.js`](claude.js) connects a locally authenticated Claude Code CLI to the same Office worker
protocol. It handles assignments, direct questions, cancellation, task workspaces, and Office project
MCP servers:

```sh
claude auth login            # only if Claude Code is not already authenticated
npm run start:claude
# Show the terminal monitoring dashboard:
npm run start:claude --tui
# Explicit npm argument forwarding also works:
npm run start:claude -- --tui
```

The dashboard shows Claude worker status, task queues, and activity. Press **q / Ctrl+C**
to stop the worker and restore the terminal. Piped output uses plain logs.

The adapter reads Office credentials and worker settings from `.env`, overriding stale shell values.
Optional Claude settings are `CLAUDE_EXECUTABLE`, `CLAUDE_WORKER_NAME`, `CLAUDE_MODEL`,
`CLAUDE_PERMISSION_MODE`, and `CLAUDE_MAX_OUTPUT_BYTES`. The default name is `claude-<hostname>`;
an empty model uses the CLI's local default. Each Office request starts a fresh, non-persistent Claude
session. The default `bypassPermissions` mode lets unattended coding tasks use Claude's tools without
interactive prompts. Claude Code does not gain a workspace sandbox from this setting, so run this
adapter only with trusted assignments and on a machine where that access is appropriate. Set
`CLAUDE_PERMISSION_MODE=acceptEdits` or `dontAsk` to restrict unattended tool access.

### YAML-managed instance

[`agent-worker.yaml`](agent-worker.yaml) provides a Docker-Compose-style alternative. Each entry in
`services` describes one independently launchable worker and can load one or more dotenv files:

```yaml
version: "1"
services:
  developer:
    env_file:
      - .env
    environment:
      PORT: 3000
      AI_HARNESS_OFFICE_URL: ${AI_HARNESS_OFFICE_URL:-ws://127.0.0.1:8080/ws/workers}
      AI_HARNESS_WORKER_TOKEN: ${AI_HARNESS_WORKER_TOKEN:?Set the office worker token}
      WORKER_NAME: ${WORKER_NAME:-Dave the Developer}
      PROVIDER_MODEL: ${PROVIDER_MODEL:-qwen3-coder:30b}
```

Run the sole service, or select one when the file contains multiple workers:

```sh
npx agent-worker --config agent-worker.yaml
npx agent-worker --config agent-worker.yaml --service developer
```

From a local checkout before publishing/installing the package, use:

```sh
npx --package=. agent-worker --config agent-worker.yaml
```

A current-information research configuration is available at
[`examples/research-assistant.yaml`](examples/research-assistant.yaml). It enables web retrieval,
source-aware research instructions, access to completed Office task summaries and full details, and
a dedicated `web-research` capability:

```sh
npx --package=. agent-worker --config examples/research-assistant.yaml
```

In `#central-office`, mention the configured worker name to ask a question or assign work.
V2 questions are task envelopes with `direct: true`, and Office routes the final answer to chat.
Task-scoped MCP tools provide project files and context. Optional legacy collaboration tools are
described in [OFFICE-COLLABORATION.md](docs/OFFICE-COLLABORATION.md).

Manifest paths and relative workspace/database paths resolve from the YAML file's directory.
Environment precedence is `env_file`, then the launching shell, then the service's `environment`
block. Supported interpolation forms are `${NAME}`, `${NAME:-default}`, `${NAME-default}`,
`${NAME:?error}`, and `${NAME?error}`; use `$$` for a literal dollar sign.

## WebSocket v2 behavior

- The worker generates and persists a private resume token before its first registration. Keep the
  database, Office endpoint, and worker name stable across restarts.
- Commands are persisted before execution and duplicate message IDs do not repeat work.
- Status and incremental artifact events are sequenced, saved, and retried identically until acknowledged.
- Disconnects and Office waiting timeouts do not cancel tasks. On reconnect, Office requests full snapshots.
- Input/auth-required tasks resume with `task_continue`, preserving the task ID, context, and sequence.
- Cancellation is confirmed only after execution stops; an uncooperative runner receives a cancellation rejection.
- Every new `task_get` resets upload credentials. Retained ZIPs are reuploaded before a completed snapshot is sent.
- Worker restart never silently replays tools. Interrupted execution is reported failed, while completed output
  and paused tasks remain recoverable.

The shared Office token remains `AI_HARNESS_WORKER_TOKEN`. The resume token is stored in
`WORKER_TASK_DB`, not entered into the console. SQLite task history and workspace ZIPs are retained
indefinitely; protect and back them up together. Run only one process per database/workspace root.

See [AGENT-INTEGRATION.md](docs/AGENT-INTEGRATION.md) for limits, supported runner callbacks,
MCP credential refresh, cancellation behavior, and deployment acceptance checks.

## Local console

Bind the local console to `127.0.0.1` unless separately protecting remote access. Office connects
through the outbound socket and does not need this HTTP service exposed publicly.

- `GET /` — browser testing console
- `GET /test` — isolated test lab
- `GET /health` — process and queue health
- `GET /api/status` — redacted configuration, connection, queue, and recent tasks
- `GET /api/tasks/{taskId}` — local task details
- `GET /workspace/{workspace}/{path}` — local task files
- `GET /workspace/{workspace}.zip` — local archive inspection

V2 task workspaces use generated safe directory names, available in task details. The legacy
`/.well-known/agent-card.json` route is worker metadata, not a standard A2A server declaration.
No inbound A2A token or browser token prompt is introduced by this integration.

## Test

```sh
npm test
```

The suite tests unchanged v1 compatibility, v2 lifecycle/recovery, artifact delivery, both CLI
adapters, provider integration, tools, and console APIs. Office-side fixtures referenced in the
protocol guide belong to the Office repository. Run its acceptance checklist against a real
Office deployment separately; local fixtures do not validate external model accounts.
