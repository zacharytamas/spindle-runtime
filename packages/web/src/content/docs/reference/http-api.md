---
title: HTTP and WebSocket API
description: Complete endpoint, authentication, payload, WebSocket frame, close code, and error reference for spindle serve.
---

All HTTP routes mount under `{prefix}` (default `""`) and accept `Authorization: Bearer <token>`. Owner keys see only threads where `owner === "key:<name>"`; keys created with `--admin` reach all threads and `/admin/*` endpoints.

## Timestamp units

- **Whole Unix seconds**: `thread.created_at`, `last_activity_at`, `last_message_at`, `skill.updatedAt`.
- **Microseconds**: `thread.terminated`, `status.since`, `message.created_at`, `model_calls[].createdAt`, `model_calls[].updatedAt`.
- **Milliseconds**: WebSocket `event` frame `timestamp`.

## HTTP endpoints

| Method and path | Request / Query | Response |
| --- | --- | --- |
| `POST {prefix}/auth/websocket-ticket` | `{ pathname }` | `200 { ticket, expires_in: 60 }` (single-use, 60s TTL, max 32/key) |
| `GET {prefix}/agents` | Optional `?primary=true` | `200 { agents }` |
| `POST {prefix}/threads` | `{ agent_id, tags?, env? }` | `200 { threadId, agent_id }` (runs `after_thread_created`, starts no run) |
| `GET {prefix}/threads` | `?limit=50&offset=0&agent_id=` (max limit `1000`) | `200 { threads, total, hasMore }` (`preview` <= 200 code points) |
| `GET {prefix}/threads/{id}` | | `200 { thread, agent, status }` |
| `PATCH {prefix}/threads/{id}` | `{ tags: string[] }` (max 100 tags x 256 code points) | `200 { id, agent_id, user_id, tags, created_at }` |
| `DELETE {prefix}/threads/{id}` | | `200 { success, threadId, deletedThreadIds, deletedCount }` |
| `GET {prefix}/threads/{id}/messages` | `?limit=100&offset=0&order=desc&includeSilent=false&depth=0` | `200` redacted `MessagesResult` (`limit` max `1000`) |
| `POST {prefix}/threads/{id}/messages` | `{ role: "user" \| "assistant" \| "system", content?, attachments? }` | `202 { status: "queued", messageId }` (`423` if terminated) |
| `DELETE {prefix}/threads/{id}/messages/{messageId}` | | `200 { success: true }` (`409` if open tool call) |
| `GET {prefix}/threads/{id}/fs/{*path}` | | Chunked stream (`nosniff`, `sandbox` CSP, attachment download on HTML/SVG) |
| `POST {prefix}/threads/{id}/stop` | Empty body required (`0` bytes) | `200 { status: "stopped" }` |
| `GET {prefix}/threads/{id}/variables/{reqId}` | Subagent bootstrap env query | `200 { required, missing }` |
| `POST {prefix}/threads/{id}/variables/{reqId}` | `{ values: Record<string, string> }` | `201 { reference }` |
| `GET {prefix}/admin/threads/{id}/model-calls` | Admin key required | `200 { calls }` (full `ModelCallRecord[]` oldest first) |
| `GET {prefix}/admin/skills` | Admin key, `?includeDisabled=true` | `200 { skills }` (shared library) |
| `POST {prefix}/admin/skills` | Admin key, `{ files: [{ path, content }] }` | `200 { skill }` |
| `PATCH {prefix}/admin/skills/{name}` | Admin key, `{ enabled: boolean }` | `200 { name, enabled }` |
| `DELETE {prefix}/admin/skills/{name}` | Admin key | `200 { name, removed: true }` |

## Custom endpoints (`agents/api/`)

Files under `agents/api/` map beneath `{prefix}/threads/{threadId}/`:

- File suffixes `.get`, `.post`, `.put`, `.patch`, `.delete` match HTTP methods (default `GET`).
- Dynamic folders/files `[param]` match one segment; trailing `[*]` captures remaining segments in `params["*"]`.
- `index.ts` maps to the directory root. Static segments win over `[param]`, which wins over `[*]`.
- Built-in paths (`messages`, `messages/*`, `fs`, `fs/*`, `stop`, `stream`, `variables/*`) are reserved and cannot be overridden.

## WebSocket streaming (`GET {prefix}/threads/{id}/stream`)

Authenticate via `?ticket=<ticket>` or `Authorization: Bearer <token>`. Optional query filters: `?depth=0&includeSilent=false&reasoning=true`.

### Server frames

| Frame `type` | Fields | Meaning |
| --- | --- | --- |
| `thread_status` | `status: { state, since, reason }` | Initial snapshot frame upon connect and every status transition |
| `message_data` | `message_id, depth, data` | Provisional `pending` draft or committed redacted `Message` |
| `message_chunk` | `message_id, depth, chunk` | Online-redacted text delta |
| `reasoning_chunk` | `message_id, depth, chunk` | Online-redacted reasoning delta (only when `reasoning` enabled) |
| `event` | `eventType, data, timestamp` | `tool_call_started`, `tool_call_done`, or `state.emit` event |

Send exact text `"stream_ping"` to receive `"stream_pong"`. Transport pings run every `30` seconds.

### Close codes

| Code | Reason |
| --- | --- |
| `1000` | Thread deleted or fenced |
| `1001` | Server shutting down |
| `1008` | API key revoked |
| `1009` | Client frame exceeded `4 KiB` |
| `1011` | Internal store or stream error |
| `1013` | Slow client (`> 4 MiB` outbound buffer) |

## Refusal error codes

Every runtime error returns `{ "error": { "code": "...", "message": "..." } }`:

| HTTP | `error.code` | HTTP | `error.code` |
| --- | --- | --- | --- |
| `400` | `invalid_path` | `404` | `skill_not_found` |
| `400` | `invalid_query` | `408` | `body_timeout` |
| `400` | `invalid_body` | `409` | `message_busy` |
| `400` | `invalid_upgrade` | `409` | `env_request_conflict` |
| `400` | `invalid_variables` | `410` | `env_request_expired` |
| `401` | `unauthenticated` | `413` | `body_too_large` |
| `403` | `forbidden` | `423` | `thread_terminated` |
| `404` | `route_not_found` | `500` | `endpoint_failed` |
| `404` | `thread_not_found` | `500` | `internal_error` |
| `404` | `agent_not_found` | `503` | `too_many_streams` |
| `404` | `message_not_found` | `504` | `endpoint_timeout` |
| `404` | `file_not_found` | | |
