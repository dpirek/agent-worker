# Agent Office integration

The worker now serves A2A v1.0 over JSON-RPC. Office is the client; there is no worker WebSocket registration or Office upload step.

See the [current setup and protocol documentation](../README.md) and the [migration specification](legacy-worker-a2a-migration.md).

For cutover:

1. Drain or explicitly stop legacy assignments.
2. Configure `WORKER_PUBLIC_URL` and a new `WORKER_A2A_TOKEN` (or stable callers in `WORKER_A2A_TOKENS`). Keep separate database/workspace paths for each worker process.
3. Start the harness, Codex, or Claude service. Expose its HTTP endpoint to the Office server through HTTPS when remote.
4. Register the base URL or `/.well-known/agent-card.json` in Office's **Connect agent** dialog with the same bearer token.
5. Test native text/file inputs, polling, cancellation, continuation, output import, and recovery using the migration checklist.

Old Office credentials are ignored by the A2A transport. The service advertises polling only, and all three adapters share the same implementation. Legacy transport helper modules remain for historical tooling/tests but are not invoked by the worker server.
