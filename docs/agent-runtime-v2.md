# Durable agent task transport

Agent Runtime V2 keeps desktop Sessions and tool execution local. This backend owns durable model tasks, provider output, wallet settlement and replayable transport events.

Tasks submitted with `protocolVersion: 2` publish ordered `AiTaskEvent` records through `GET /v1/ai/tasks/:taskId/events`. The cursor is `<taskId>:<sequence>`. Events contain the task/attempt identity, a decimal sequence and a typed payload. `task.completed` is committed with the task result and credit settlement; clients fetch the authoritative result from the original task endpoint. Streamed model finish/tool proposals alone do not authorize a desktop tool.

Idempotency remains `(userId, type, requestId)`. The canonical payload hash rejects conflicting reuse. Unchanged payloads reuse the original task even when the requesting client has upgraded transport versions. Never recover a network interruption by generating another paid request ID.

The server never replays an uncertain provider submission. The current desktop has a separately authorized recovery policy: query the original task six times, then allow a bounded fresh model task with a distinct request identity if no usable result was recovered. That policy preserves the old uncertain attempt and completed local tools; it is not an automatic server retry or a re-execution of the whole desktop task.

A completed provider result and pending event tail are checkpointed before final settlement. `model-task-runner.ts` recovers settlement using that checkpoint without invoking the provider again. Independent lease tokens fence stale worker executions; cancellation, completion and credit release use explicit task/request ownership.

One PostgreSQL LISTEN client is shared by each API process. Transactional notifications carry only task identity/sequence and wake durable replay. Bounded fallback reads cover lost notifications; SSE clients do not each own a PostgreSQL listener. Per-account active-task limits, task event byte/count limits and 14-day bulky-record retention limit overhead. Archived tasks retain small idempotency tombstones and return an explicit expired-result response.

Apply the checked-in `20261210000000_agent_runtime_transport` migration through the normal deployment process before enabling V2 clients. This implementation does not itself deploy or alter production. The production host must continue pulling the prebuilt immutable backend image; it must not build locally.

## Compatibility and release checks

Clients that omit `protocolVersion` continue using version 1. Existing task submission, snapshot polling, cancellation, result choices and settled wallet usage remain available. The event stream and context-capacity endpoints are additions; version 1 clients do not need to open an event stream. The transport migration only adds columns, indexes, a nullable request relation and an event table. Existing queued and completed tasks remain readable and executable. `test/legacy-agent-compatibility.test.ts` exercises migration from the old schema with existing records, legacy POST/poll/cancel, account ownership and single settlement through the current worker runner.

The global six-attempt ceiling changes recovery for confirmed preconnect errors and retryable HTTP responses, including requests from old clients. Uncertain output, cancellation and accepted partial model output do not permit server replay. Normal successful calls keep one provider request and one settlement. There is a maximum of eight queued/running model tasks per account; clients receive HTTP 429 when that bound is reached.

Banana 3, 8K output and Gemini layer splitting require explicit route/capability/pricing configuration. This release does not rewrite existing published models, routes or prices. Older clients can continue requesting their existing resolutions and adapters. A service replacement briefly restarts API/worker processes; backward compatibility does not promise uninterrupted in-flight network connections during deployment.

Authenticated `GET /v1/ai/models/context?model=<selected>` returns only public context-capacity metadata: canonical model ID, nullable context window, optional output limit, source and stable revision. Capacity comes from explicit canonical/route declarations or the exact channel/upstream discovery record. Fallback routes use the smallest common known limit; missing coverage returns `unknown` instead of a model-name guess. Pricing context tiers are not model capacities. Existing model selection, routing and prices are unchanged.

The desktop caches this read per account/model for five minutes and uses the same account-bound budget for main, child and team requests. A missing capacity or an older server without the endpoint is explicitly labelled as an application fallback policy; authentication and transport failures do not silently become model metadata. This endpoint creates no task, credit hold, provider call or server-side Session.
