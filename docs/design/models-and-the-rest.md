**Status.** Revised for milestone M7 on 2026-12-10 after Astra's pre-code design review (`m7-design-review-1`, thread `t3-thread://v2/9706d289-cd9b-421e-a2c7-f3714fe98adf/thread:delegated-task:command%3Amcp%3A902a7ab5-0a35-4a3e-b0d0-da49384b43d0%3Adelegate-task%3Am7-design-review-1`), settling all 14 blocking findings and 5 review notes. Reads `chore/effect-4.2.1` (`007b9b2b`, stacked on `origin/main` `9f23aa5a`), Standard Agent Specification 0.2.0 (`f462a67`), `@standardagents/spec` 0.45.13, and `effect` 4.2.1. It settles the M7 items of `docs/plans/milestones.md`: built-in clean-room providers (`openrouter`, `anthropic`) and provider catalogs (`specification:providers`, `infrastructure:providers`), model capabilities, fallbacks, provider tools, durable call logs, and pricing (`specification:models`, `specification:prompts:132940db`), Agent Skills and hybrid short `scopedEnv` redaction (`specification:threads`, `specification:subagents`, `infrastructure:runtime:021cec7c`), optional pluggable `RuntimeStreams` (`specification:threads/runtime-streams`, `infrastructure:runtime:f891d849`), and build-time type registry generation (`specification:type-registry`). Section 7 records the operator decisions and this note's two-way-door choices. `docs/plans/m7-models-and-the-rest.md` is the build plan.

# Models and the rest (M7)

M7 completes the remaining Model, Provider, Subagent redaction, Agent Skills, Runtime Streams, and Type Registry requirements (**65** ledger entries: **56 `planned`**, **9 `partial`**) across four vertical pull requests and two SQLite migrations (`0032_model_calls.ts` and `0033_skills.ts`).

Three operator decisions (2026-12-10) frame this note:

- **Clean-room built-in providers:** Enhance `openaiCompatible` and ship clean-room built-in `openrouter` and `anthropic` providers in `#runtime`, implemented exclusively from the pinned specification text and `@standardagents/spec` (never installing or reading proprietary `@standardagents/*` provider packages).
- **Hybrid short `scopedEnv` redaction:** Close `infrastructure:runtime:021cec7c`, `specification:subagents:149f2374`, and `specification:subagents:bf140dbe` with exact whole-string/leaf matching, name-anchored key/value matching, and Unicode token-boundary matching for short (1–7 code point) transferred values without shredding ordinary prose.
- **Optional pluggable `RuntimeStreams`:** Provide a host capability (`RuntimeStreamHost`) on `ThreadSupervisor` `LayerOptions`; omit `ThreadState.runtimeStreams` (`undefined`) by default when no host capability is configured.

Architectural constraint (`AGENTS.md`): keep `packages/runtime/src/execution/thread-state.ts` and `packages/runtime/src/execution/assemble.ts` thin; place M7 logic in dedicated modules under `providers/`, `execution/`, `store/`, `registry/`, `server/api/`, and `cli/`.

## 1. Providers, extensions, config slots, and catalogs

### Data model and module layout

M7-1 adds zero SQLite migrations. All built-in provider HTTP logic shares a single clean-room transport helper so request timeouts, `Retry-After` parsing, error mapping, and streaming SSE framing are never duplicated:

- `packages/runtime/src/providers/http.ts` — shared HTTP POST/GET transport, `AbortSignal` composition, timeout/cause classification (`isTimeout` / `providerErrorCode`), `retryAfterSeconds`, `httpError`, JSON error extraction, SSE framing built on `Sse.makeParser` from `effect/encoding/Sse` (`effect@4.2.1`, enforcing `maxEventSize` and decoding typed `event`/`id`/`data` frames for `openaiCompatible`, `openrouter`, and `anthropic`), an attempt-local streaming `responseId` carrier (`attachStreamResponseId` / `readStreamResponseId`), base64 URL truncation for request inspection, and SVG-to-data-URI encoding.
- `packages/runtime/src/providers/openai-compatible.ts` — refactored onto `providers/http.ts`; retains `configSlots` (`apiKey`, `baseUrl`, `timeout`) plus optional `defaultHeaders` handling, and adds optional methods (`inspectRequest`, `getModels`, `getModelsPage`, `supportsModel`, `getIcon`, `getTools`).
- `packages/runtime/src/providers/openrouter.ts` — clean-room OpenRouter factory exported from `packages/runtime/src/index.ts`.
- `packages/runtime/src/providers/anthropic.ts` — clean-room Anthropic Messages API (`/v1/messages`) factory exported from `packages/runtime/src/index.ts`.
- `packages/runtime/src/providers/catalog.ts` — runtime helper API for provider identity, request inspection, and catalog/tool queries, enforcing Rule 5's `state` distinction.

### Rules 1–6

1. **Built-in clean-room providers (`openrouter`, `anthropic`, `openaiCompatible`).**
   - **`openrouter` (`packages/runtime/src/providers/openrouter.ts`):**
     - **Config slots:** `apiKey` (`type: "secret"`, `required: true`, `defaultEnv: "OPENROUTER_API_KEY"`), `baseUrl` (`type: "url"`, `required: false`, `default: "https://openrouter.ai/api/v1"`, `defaultEnv: "OPENROUTER_BASE_URL"`), `timeout` (`type: "number"`, `required: false`), and optional `httpReferer` (`defaultEnv: "OPENROUTER_HTTP_REFERER"`) / `appTitle` (`defaultEnv: "OPENROUTER_APP_TITLE"`) mapped to `HTTP-Referer` and `X-Title` headers alongside resolved `defaultHeaders`.
     - **Zod `providerOptions` schema:** Attached at `openrouter.providerOptions` (`ZodTypeAny`) validating documented OpenRouter request fields (e.g., `provider` routing object `{ order?, allow_fallbacks?, require_parameters?, data_collection?, only?, ignore?, quantizations?, sort? }`, `transforms?`, `models?`, `route?`, `reasoning?`, `plugins?`, `metadata?`) while allowing documented pass-through options via `.loose()` / `.catchall(z.unknown())` or explicit strict rejection of invalid field types (so `defineModel` validates invalid `providerOptions` types at runtime, e.g., `provider: { only: "not-an-array" }`).
     - **Request mapping:** Translates `ProviderRequest` to OpenRouter Chat Completions (`POST ${baseUrl}/chat/completions`). Maps `request.user` (`user`), `request.reasoning` (`reasoning: { effort?, max_tokens?, exclude? }` from `mapReasoningLevel` and `request.reasoning.maxTokens`), and optional `includedProviders` forwarded via `request.providerOptions` or direct routing helper without overwriting explicit request-tier `provider.only`. Translates OpenRouter's `usage.cost`, `usage.pricing` (`prompt`/`completion`/`input_cache_read` or `inputPerMillion`/`outputPerMillion`/`cachedInputPerMillion`), and upstream `provider` string onto `ProviderUsage`. Captures upstream generation ID from `body.id` (non-streaming) and any SSE event carrying an ID (first chunk `parsed.id` or SSE `event.id`, streaming) into an invocation-local variable attached via `attachStreamResponseId`.
     - **Response metadata & catalogs:**
       - `getResponseMetadata(summary, signal)`: when `summary.responseId` is absent, returns `null`; otherwise fetches `GET ${baseUrl}/generation?id=${encodeURIComponent(summary.responseId)}` and returns the normalized `data` record (preserving numeric `total_cost` -> `generation_cost` when reported).
       - `getModels(filter?)`: fetches `GET ${baseUrl}/models`, parses `{ data: [...] }` into `ProviderModelInfo[]` (`id`, `name`, `description`, `contextLength`, `iconId` derived from model lab prefix, `slug`, normalized USD per-1M `inputPrice`/`outputPrice`/`cachedPrice`, and `capabilities`), filtered case-insensitively by `filter`.
       - `getModelsPage(query?)`: slices filtered results by 1-based `page` and `perPage` (returning `{ models, hasNextPage }`).
       - `getModelCapabilities(modelId)`: looks up the model in `getModels()` and returns `ModelCapabilities | null`.
       - `supportsModel(modelId)` (sync): returns `typeof modelId === "string" && modelId.trim().length > 0` (OpenRouter accepts multi-lab `<provider>/<model>` and suffix tags like `:free`, `:online`).
       - `getIcon(modelId?)` (sync): returns an SVG `data:image/svg+xml,...` URI for known model lab prefixes (`anthropic/...`, `openai/...`, `google/...`, `meta-llama/...`, `deepseek/...`, etc.) when `modelId` matches, or OpenRouter's SVG data URI otherwise.
       - `inspectRequest(request)`: returns `InspectedRequest` (`{ body, messagesPath: "messages", metadata: { endpoint: "${baseUrl}/chat/completions", headers } }`), omitting auth headers and truncating base64 data URLs.
   - **`anthropic` (`packages/runtime/src/providers/anthropic.ts`):**
     - **Config slots:** `apiKey` (`type: "secret"`, `required: true`, `defaultEnv: "ANTHROPIC_API_KEY"`), `baseUrl` (`type: "url"`, `required: false`, `default: "https://api.anthropic.com/v1"`, `defaultEnv: "ANTHROPIC_BASE_URL"`), `timeout` (`type: "number"`, `required: false`).
     - **Zod `providerOptions` schema:** Attached at `anthropic.providerOptions` (`ZodObject` validating `thinking`, `metadata`, `betas`, `service_tier`, `top_k`) so `defineModel({ provider: anthropic, providerOptions })` enforces schema types at runtime.
     - **Request mapping (`POST ${baseUrl}/messages`):**
       - Headers: `x-api-key` (never sent as Bearer unless explicitly overridden via `defaultHeaders`), `anthropic-version: "2023-06-01"`, `content-type: "application/json"`, plus optional `anthropic-beta` when `providerOptions.betas` is supplied.
       - Translates `system` messages into top-level `system: string`, consecutive/interleaved `user`/`assistant`/`tool` messages into Anthropic content blocks (`text`, `image` base64 source parsed strictly via `parsedDataUrl`, `document` for PDF/files, `tool_use`, `tool_result` with `is_error`, and `thinking` / `redacted_thinking` blocks mapped deterministically from `ProviderMessage.reasoningDetails`). Ensures valid `max_tokens` (from `request.maxOutputTokens`, falling back to `4096` because Anthropic Messages API requires `max_tokens`).
       - Maps `request.reasoning`: if `request.reasoning.maxTokens` is positive (and not mapped to `null` by `levels`), clamps `budget_tokens = Math.max(1024, Math.trunc(request.reasoning.maxTokens))` (Anthropic Messages API minimum) and unconditionally raises `max_tokens = Math.max(max_tokens, budget_tokens + 1)` (whether `max_tokens` came from explicit `request.maxOutputTokens` or the `4096` fallback); if `level` maps to `'enabled'` without `maxTokens`, defaults `budget_tokens: 1024` and ensures `max_tokens = Math.max(max_tokens, 1025)`; if mapped to `null`, omits `thinking`.
       - Maps local function tools (`tools` where `executionMode !== "provider"`) into Anthropic `{ name, description, input_schema }` definitions, and maps Anthropic server tools (`executionMode: "provider"`, e.g. `web_search` -> `{ type: "web_search_20250305", name: "web_search", ... }`).
       - Parses Anthropic JSON responses (`generate`) and SSE events (`stream` via `Sse.makeParser`: `message_start`, `content_block_start`, `content_block_delta` (`text_delta`, `thinking_delta`, `signature_delta`, `input_json_delta`), `content_block_stop`, `message_delta`, `message_stop`, `error`) into canonical `ProviderResponse` and `ProviderStreamChunk` streams—requiring a full `thinking` + `signature_delta` + `redacted_thinking` round trip through canonical `ProviderReasoningDetail` (`text` / `summary` / `encrypted`), emitting `web-search-done` / `provider-tool-done` chunks and `ProviderResponse.providerTools` for `server_tool_use` / `web_search_tool_result` blocks, capturing `message_start.message.id` / SSE `event.id` into the attempt-local carrier, and mapping `stop_reason` (`end_turn`, `max_tokens`, `tool_use`, `stop_sequence`, `refusal`) to `ProviderFinishReason`. Section 6 records the evidentiary limit of scripted HTTP witnesses for Anthropic native wire details (`web_search_20250305`, `signature_delta`, `anthropic-version`).
     - **Catalogs, icons, inspection, and server tools:**
       - `getTools(modelId?)`: returns `{ web_search: defineTool({ description: ..., executionMode: "provider", executionProvider: "anthropic", args: z.object({ ... }), execute: async () => ... }) }`.
       - `supportsModel(modelId)` (sync): recognizes Anthropic model IDs (`claude-*` or custom configured pattern).
       - `getIcon(modelId?)` (sync): returns Anthropic SVG data URI.
       - `getModels(filter?)` / `getModelsPage(query?)`: fetches `GET ${baseUrl}/models` (with `x-api-key` + `anthropic-version`), mapping Anthropic model objects into `ProviderModelInfo` and paginating cleanly.
       - `inspectRequest(request)`: returns `{ body, messagesPath: "messages", metadata: { endpoint: "${baseUrl}/messages", headers } }` with `x-api-key` and `authorization` omitted and base64 strings truncated.
   - **`openaiCompatible` enhancements:** Retains its existing `NAME = "openai_compatible"`, `configSlots`, and `OPENAI_API_KEY` / `OPENAI_BASE_URL` behavior; adds `defaultHeaders` merge support (already read in `openai-compatible.ts:712`), `inspectRequest`, `getModels` (`GET ${baseUrl}/models`), `getModelsPage`, `supportsModel` (non-empty string), and `getIcon` (OpenAI-compatible SVG data URI).

2. **Provider extensions, config slots, overrides, and example coverage.**
   - `providers/catalog.ts` identifies a provider factory by `factory.providerDefinition?.name` when created via `defineProvider(...)`, falling back to instantiating without state or reading `NAME` (`openai_compatible`, `openrouter`, `anthropic`) for built-ins, never merging a `defineProvider` extension's identity with its `baseProvider` (`infrastructure:providers:a7bed683`, `specification:providers:418c0a3c`).
   - `providers/config.ts` already resolves regions, account IDs, deployment IDs (`47c96c1c`, `e6b3f488`, `5afb96b5`), overridden `apiKey` secret sources vs inherited base `defaultEnv`/`default` (`8a969663`, `9c5f88d3`, `15e04850`, `1dba6d8f`), and nested-map `defaultHeaders` omitting unset leaves (`099bc6aa`, `2c950b6a`). M7-1 adds explicit conformance coverage for every slot form and verifies `defineProvider` overrides composing via `next()` vs replacing without `next()` (`02a0961f`, `1932c6dc`). Note a package behavior in `@standardagents/spec@0.45.13`: `defineProvider` (`index.js:71`) composes overrides with `override(...) ?? next()`, so synchronous `getIcon` returning `undefined` or `getResponseMetadata` returning `null` falls through to `next()` even when `next` is omitted. M7-1 witnesses for `02a0961f` / `1932c6dc` exercise non-nullish replacement values and record this nullish fallthrough in `packages/conformance/DIVERGENCES.md`.
   - Conformance tests verify all nine MAY example providers listed on the Infrastructure Providers page (`3f84bf33` OpenAI, `5c3d58a6` Anthropic, `78a455ea` Google, `b003c14a` OpenRouter, `0da5f168` Cerebras, `d955706d` DeepInfra, `41c38e98` Cloudflare, `50cb89fd` Groq, `e85c2df6` xAI): built-in `openaiCompatible`, `anthropic`, and `openrouter` directly, and `defineProvider` extensions over `openaiCompatible` (with custom `baseUrl`, own `<PROVIDER>_API_KEY`, config slots like `accountId` for Cloudflare, and `Provider specification` contract verification) for the remaining six.

3. **`defineModel` runtime validation (`specification:models:294a7410`).** Both `openrouter.providerOptions` and `anthropic.providerOptions` attach real Zod v4 schemas onto the exported `ProviderFactoryWithOptions` objects, so calling `defineModel({ name, provider: openrouter, model, providerOptions: { ... } })` runs `@standardagents/spec`'s built-in validation immediately at `defineModel()` call time for truthy invalid objects. Note a package disagreement in `@standardagents/spec@0.45.13`: `defineModel` (`index.js:129`) guards `safeParse` with `if (options.provider.providerOptions && options.providerOptions)`, so falsy `providerOptions` (`false`, `0`, `""`, `null`) bypass call-time validation; Spindle's `checkModelProviderOptions` in `registry/check-definition.ts:634` (`model.providerOptions !== undefined`) rejects those falsy values at registry load/validation time. Record this in `packages/conformance/DIVERGENCES.md` and verify both truthy-invalid rejection at `defineModel()` and falsy-invalid rejection at registry load.

4. **Extended thinking budget (`specification:prompts:132940db`).** `assemble.ts` already passes `request.reasoning.maxTokens`. Both `openrouter` (`reasoning.max_tokens`) and `anthropic` (`thinking.budget_tokens`) translate `request.reasoning.maxTokens` into their native wire fields.

5. **Request-scoped vs catalog override context (`infrastructure:providers:e356062e`, `specification:providers:654558e2`).**
   - `providers/catalog.ts` provides:
     - `inspectModelRequest(model, request, state, secrets)`: builds provider with `providerFor(model, state, secrets)` (passing `{ state }` and per-request `createFetch` so request-scoped `inspectRequest` overrides receive `state`), invokes `provider.inspectRequest(request)`, strips any remaining auth header (`authorization`, `x-api-key`, `api-key`), and redacts known `secrets.values` from headers/body.
     - `queryProviderCatalog(factory, definitionConfig?)` helpers (`listModels`, `listModelsPage`, `getModelCapabilities`, `getProviderTools`, `supportsModel`, `getIcon`): resolve config against `instanceEnv` and call `factory(resolved, undefined)` — guaranteeing `context` and `context?.state` are **`undefined`** for all catalog/icon/tool overrides, while `supportsModel` and `getIcon` remain synchronous and `getModels` / `getModelsPage` remain async.

6. **`ResponseSummary.responseId` propagation.**
   - Non-streaming `generate()` populates `ModelResponse.responseId` from string `ProviderResponse.metadata?.responseId ?? ProviderResponse.metadata?.requestId`.
   - Streaming `stream()` uses an explicit attempt-local carrier in `providers/http.ts` (`attachStreamResponseId` / `readStreamResponseId`, backed by a private `Symbol` or `WeakMap<object, string>`, never arbitrary unguarded fields on `ProviderStreamChunk` or mutable state on a shared provider instance). Built-in streaming providers (`openrouter`, `openaiCompatible`, `anthropic`) capture upstream generation/message IDs from any SSE event carrying one (including first chunk `parsed.id`, Anthropic `message_start.message.id`, or SSE `event.id`) in an invocation-local variable and attach it to the yielded `finish` chunk (and/or returned `AsyncIterable`). `execution/call.ts` reads the carrier into an attempt-local variable and passes `{ responseId, model, finishReason, usage }` into `provider.getResponseMetadata(summary, signal)` on the **exact** `provider` instance created for that attempt (preserving per-request `createFetch` and `state` closures). Arbitrary conforming providers supplying no carrier still work cleanly with `responseId: undefined`, and concurrent streams and retries on one shared provider factory/instance never cross-contaminate `responseId`.

## 2. Fallbacks, capabilities, provider tools, durable logs, and pricing

### Data model: `0032_model_calls.ts`

M7-2 adds SQLite migration `0032_model_calls.ts` (and registers `"0032_model_calls"` in `store/sqlite.ts`'s `migrate` record and `ModelCallStore` in `Stores`), creating:

```sql
CREATE TABLE model_calls (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  flow_id TEXT NOT NULL,
  step INTEGER NOT NULL,
  attempt INTEGER NOT NULL,
  candidate_index INTEGER NOT NULL DEFAULT 0,
  model_definition TEXT NOT NULL,
  provider_name TEXT NOT NULL,
  model_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('running', 'succeeded', 'rejected', 'error')),
  finish_reason TEXT,
  prompt_tokens INTEGER,
  completion_tokens INTEGER,
  total_tokens INTEGER,
  reasoning_tokens INTEGER,
  cached_tokens INTEGER,
  cost_usd REAL,
  cost_source TEXT CHECK (cost_source IN ('provider_cost', 'provider_pricing', 'static_model', 'metadata')),
  pricing_json TEXT,
  provider_tools_count INTEGER NOT NULL DEFAULT 0,
  provider_tools_json TEXT,
  images_count INTEGER NOT NULL DEFAULT 0,
  error_json TEXT,
  rejected TEXT,
  metadata_json TEXT,
  metadata_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX model_calls_thread ON model_calls(thread_id, created_at, id);
CREATE INDEX model_calls_flow ON model_calls(flow_id, step, attempt);
```

- `threads(id) ON DELETE CASCADE` removes `model_calls` rows on hard row deletion, while `store/deletion.ts::finish` tombstones an addressed child (`UPDATE threads SET purged_at = ...`) when its parent survives so `ON DELETE CASCADE` never fires. Add `DELETE FROM model_calls WHERE thread_id = ${thread}` inside `purgeMember` in `packages/runtime/src/store/deletion.ts` so both cascading parent purges and child tombstones erase all `model_calls` rows.
- Every persisted string/JSON field (`error_json`, `rejected`, `metadata_json`, `metadata_error`, `provider_tools_json`) is redacted using the run's secret set BEFORE SQLite write (never storing raw secrets in `model_calls`).
- A new `store/ModelCallStore.ts` provides `recordAttempt(entry)`, `settleAttempt(callId, update)`, `updateMetadata(callId, update)`, `listByThread(threadId)`, and `listByFlow(flowId)`. Every write (`recordAttempt`, `settleAttempt`, `updateMetadata`) checks thread liveness (`SELECT 1 FROM threads WHERE id = ? AND deleting_at IS NULL AND purged_at IS NULL`) inside its SQLite write transaction and drops writes to missing, deleting, or purged threads as a clean no-op (never resurrecting rows after deletion mark or purge). `updateMetadata` distinguishes a missing/tombstoned thread (harmless no-op) from an unexpected missing live attempt (logged diagnostic).

### Rules 7–14

7. **Model fallback chains (`execution/model-call.ts`, `3e6f8c47`, `5ff5f282`, `d628ffe5`, `76c78fc5`).**
   - Build the candidate list deterministically starting with `turn.model` (primary), followed by each name in `turn.model.value.fallbacks` in declared order, resolving each in `turn.model`'s namespace and guarding against cycles or duplicate model references via a `visited: Set<string>` of `qualifiedName`.
   - **Deferred provider setup & once-per-step canonical snapshot:** Defer provider instantiation (`providerFor`) into per-candidate execution inside `execution/model-call.ts` (NOT up front in `prepareSide` / `execution/prompt-tool.ts`) so missing primary credentials or primary setup errors fall through cleanly to fallback models (`effect/ExecutionPlan` from `effect@4.2.1` or an equivalent explicit candidate plan loop may express candidate ordering and retry budgets). Request hooks (`after_system_message`, `filter_messages`, `prefilter_llm_history`) execute **once per step**, producing a canonical step snapshot that retains an internal per-message provenance map on surviving messages (original attachment image descriptors plus stored `metadata.reasoning_source` and `metadata.reasoning_details`) without ever restoring messages or content removed by `filter_messages` or `prefilter_llm_history`. Each candidate `(candidateIndex, candidateModel)` then constructs a candidate view on top of that canonical snapshot:
     - instantiates candidate provider config (`providerFor`) and discovers candidate provider tools (`provider.getTools`);
     - checks candidate capabilities (`supportsImages`, `supportsToolCalls`, `supportsJsonMode`, `maxContextTokens`, `maxOutputTokens`);
     - loads/attaches message images iff `(candidateCaps?.supportsImages ?? candidateCaps?.vision) === true`, and includes `reasoningDetails` iff `prompt.reasoning?.include !== false` AND the message's stored `metadata.reasoning_source` matches the **current candidate** (dropping images or non-matching `reasoning_source` blocks on the candidate projection without mutating the canonical snapshot);
       - **Attachment provenance contract across `prefilter_llm_history` (`execution/request-provenance.ts`):** `prefilter_llm_history` clones trusted in-process hook returns with native `structuredClone`. Stored attachment parts retain private `WeakSet`/`WeakMap` identity across assembly, `cloneHistoryWithProvenance`, and hooks (including in-place field or byte edits and moving the object reference between messages), and unmodified deep clones retain provenance via a single linear exact-key multiset pass (`type`, `mediaType`/`data` or `url`, `detail`). A hook that both destroys object identity (e.g., `structuredClone` or `{ ...part }`) and mutates any field on a stored image part (such as `detail`, `data`, or `mediaType`) breaks both identity and exact-key equality and is treated deterministically as a hook-authored image (kept on both blind and vision candidates); if a hook deep-clones stored attachments and also adds a byte-identical hook-authored image with identical fields on a blind candidate in a mixed fallback chain, the multiset pass strips up to the unmodified attachment count rather than running row-context heuristics. Recorded in `packages/conformance/DIVERGENCES.md`.
     - merges 3-tier `providerOptions` (plus `ExecutionOptions.responseFormat`) and candidate `includedProviders`;
     - applies final secret redaction after candidate projection.
   - **Retry vs fallback exhaustion:** Primary runs first with `options.retries ?? 2` retries on retryable `ProviderFailure` (`rate_limit`, `server_error`, `timeout`) and `ResponseRejected`. Each fallback candidate runs with its own retry budget (`options.retries ?? 2`) unless a failure is non-retryable (`auth_error`, `invalid_request`, capability refusal, setup refusal), or `stopped()` is true (user stop, abort, generation handoff, deadline). Once a candidate succeeds, return its response alongside the winning `candidateTurn` so assistant message `metadata.reasoning_source` records the winning model's `{ definition, model }` and `recordStep` fires once. If **all** candidates exhaust retries/fail, propagate the final failure (or stop cleanly if stopped).
   - When `options.provider` is explicitly injected (e.g. test harness mock provider), fallbacks resolve to alternative models unless `options.provider` overrides only the primary provider or is fixed per step — keep `options.provider` overriding candidate provider factories cleanly when specified.

8. **Remaining `ModelCapabilities` (`57723af5`).** Match pinned Models §5.3 defaults explicitly, reading canonical property names with deprecated fallbacks (`supportsImages ?? vision`, `supportsToolCalls ?? functionCalling`, `supportsJsonMode ?? structuredOutputs`):
   - `supportsStreaming` (default `true`): when `=== false`, `execution/call.ts` calls `provider.generate({ ...request, signal })` instead of `provider.stream(...)`, converts `ProviderResponse` into `ModelResponse`, triggers `tool_call_started` hooks for any returned calls before settlement, preserves `response.providerTools` and `response.images`, and closes/succeeds any live attempt draft directly when stored.
   - `supportsToolCalls` (default `true`): when `(caps?.supportsToolCalls ?? caps?.functionCalling) === false`, omit `tools`, `toolChoice`, and `parallelToolCalls` from the candidate's `ProviderRequest`; if `prompt.toolChoice === "required"`, fail that candidate before dispatch with `SetupError` so fallback models supporting tools are tried.
   - `supportsJsonMode` (default **`false`**): when `request.responseFormat?.type === "json"` and `(caps?.supportsJsonMode ?? caps?.structuredOutputs) !== true`, fail that candidate before dispatch with `SetupError` so JSON-capable fallbacks are tried. Add optional `readonly responseFormat?: ProviderRequest["responseFormat"]` to `ExecutionOptions` (validated and persisted alongside `providerOptions` in `execution/tree-settings.ts`), forwarded to `ProviderRequest.responseFormat` as the canonical runtime JSON-mode request source.
   - `maxOutputTokens`: clamp `request.maxOutputTokens` to `Math.min(request.maxOutputTokens, caps.maxOutputTokens)` (or set it to `caps.maxOutputTokens` when undefined and capped).
   - `maxContextTokens`: because `buildRequest` (`assemble.ts:873`) already inserts `{ role: "system", content: system }` into `request.messages`, estimate ONLY over `request.messages` + `request.tools` once (never double-counting `system`), charging text/JSON strings `Math.ceil(utf16Length / 4)` and image parts a fixed `1_024` tokens while excluding base64 `part.data` strings from text char counting. Document this heuristic in `DIVERGENCES.md`. Treat both pre-dispatch lower-bound overflow (`ProviderFailure({ code: "invalid_request" })` before HTTP send) and provider HTTP context-length `invalid_request` refusals as fallback-eligible so fallbacks with larger context windows proceed cleanly.

9. **3-tier `providerOptions`, `responseFormat` durability, & `includedProviders` (`da82bb5b`, `66258b26`).**
   - Add `readonly providerOptions?: Record<string, unknown>` (and `readonly responseFormat?: ProviderRequest["responseFormat"]`) to `ExecutionOptions` (and `--provider-options` / repeatable `--provider-option` on CLI `run`/`send` commands, validated strictly as plain JSON). Add `providerOptions` and `responseFormat` to `DURABLE` in `packages/runtime/src/execution/tree-settings.ts` (validated as plain JSON and secret-screened/redacted on persistence) so queued sends claimed later or across a server restart preserve request-tier overrides (`providerOptions` including explicit `provider.only`, and `responseFormat`).
   - Merge precedence for every candidate request: `{ ...candidateModel.providerOptions, ...turn.prompt.value.providerOptions, ...options.providerOptions }` (`specification:providers:da82bb5b`), without mutating loaded model or prompt definitions so subsequent un-overridden sends see clean definition defaults.
   - Forward `candidateModel.value.includedProviders`: attach via a non-mutating copy when non-empty. Specifically, when constructing `ProviderRequest.providerOptions` for multi-provider gateways (`openrouter` or any provider reading `provider.only`), preserve explicit higher-precedence `provider.only` if set by `prompt.providerOptions` or `options.providerOptions`, and otherwise inject `provider: { ...(existingProvider), only: [...model.includedProviders] }` without mutating the loaded `ModelDefinition` object.

10. **Provider-executed tools (`execution/provider-tools.ts`, `registry/check-definition.ts`, `8b317fb8`, `53ae9744`).**
    - Remove the unconditional refusal in `execution/turn.ts:380`.
    - Static validation (`registry/check-definition.ts::checkPromptTools`): accept nonlocal tool names declared on `prompt.tools` when listed in `model.providerTools` of the primary model OR any transitive fallback model (without making network calls during `spindle validate`; record in `DIVERGENCES.md` that provider tools discovered exclusively at runtime via `provider.getTools(modelId)` without being listed in `model.providerTools` are validated at runtime rather than offline `spindle validate`).
    - Pre-dispatch & response validation: update `execution/turn.ts::requiredToolsProblem` to include candidate provider tools (`executionMode === "provider"`) alongside local tools/relationships so `toolChoice: "required"` with only a provider tool passes pre-dispatch check; update `execution/call.ts::violation` so `response.providerTools.length > 0` satisfies `toolChoice: "required"`, violates `toolChoice: "none"`, and counts as non-empty response content (never rejected as "model returned nothing").
    - During candidate resolution:
      - Collect tool names declared on `model.providerTools` AND any nonlocal names listed in `prompt.tools` resolved via `await provider.getTools?.(model.model)` (failing with `SetupError` if a nonlocal tool name resolves in neither local callables nor candidate provider tools).
      - For every resolved `ToolDefinition` returned by `getTools(model.model)`: read `variables` / `tenvs`, resolve values via `lookupEnv` (checking `required` variables, failing candidate with `SetupError` if missing), and learn all secret values into `secrets`.
      - Convert each resolved provider tool into a `ProviderTool` entry with `executionMode: "provider"`, `executionProvider: toolDef.executionProvider ?? provider.name`, and JSON schema parameters from `toolDef.args`.
    - Never dispatch returned provider-tool results (`ProviderResponse.providerTools`, `web-search-done`, `provider-tool-done`) to local tool handlers; log count + redacted structured `ProviderExecutedToolResult[]` into `model_calls.provider_tools_json`.

11. **Durable logging and async metadata updates (`6eb61992`).**
    - Before dispatching an attempt, `execution/model-call.ts` allocates a unique `callId` (`crypto.randomUUID()`) and inserts the initial redacted `model_calls` row (`status = 'running'`) via `ModelCallStore.recordAttempt` BEFORE launching `fetchMetadata`. When the attempt settles (success, rejection, or provider failure), `ModelCallStore.settleAttempt(callId, ...)` updates status, tokens, finish reason, error/rejection, provider tools, and initial cost: if settled usage carries a finite `usage.cost >= 0` (`cost_source = 'provider_cost'`), it overwrites any earlier `'metadata'` `cost_usd`/`cost_source`; it preserves an already-stored `'metadata'` `cost_usd`/`cost_source` only when settlement carries lower-priority pricing (`'provider_pricing'`, `'static_model'`, or `null`). It also appends the summary to in-memory `thread.modelCalls` (redacted, preserving `RunOutcome.modelCalls` compatibility).
    - Fork `fetchMetadata` (`provider.getResponseMetadata(summary, signal)`) inside supervisor scope (`Effect.forkIn(supervisorScope)`) bounded by its 30 s timeout, thread deletion abort, and transaction-time thread liveness fence, calling `ModelCallStore.updateMetadata(callId, ...)` which always stores redacted `metadata_json` / `metadata_error` and writes `'metadata'` `cost_usd` / `cost_source` atomically inside the SQLite transaction **only when** the row's current `cost_source` is NOT `'provider_cost'`. `stepLog.report` joins pending metadata on normal completion while brief/interrupted outcomes leave bounded background settlement cleanly supervised until shutdown or timeout.

12. **Pricing calculation precedence (`9e204221`, `31f8b939`, `568a917b`, `6c863b89`, `774f9601`).**
    Given finite `usage` (`promptTokens`, `completionTokens`, `cachedTokens ?? 0`, `cost?`, `pricing?`), `metadata`, and `model` (`inputPrice`, `outputPrice`, `cachedPrice`):
    1. If finite `usage.cost >= 0`: `{ costUsd: usage.cost, costSource: "provider_cost" }`.
    2. Else if finite numeric generation cost exists in fetched `metadata` (`metadata.generation_cost ?? metadata.total_cost`, `>= 0`) — applied asynchronously only when `cost_source !== "provider_cost"`: `{ costUsd, costSource: "metadata" }` (higher priority than unit/static pricing, strictly outranked by `provider_cost` regardless of arrival order).
    3. Otherwise compute **per component** (`nonCachedInput = Math.max(0, prompt - cached)`, `cachedInput = Math.min(prompt, cached)`, `output = completion`), resolving each component's finite non-negative USD/1M rate in precedence order:
       - `nonCachedInput`: `usage.pricing?.inputPerMillion` -> `model.inputPrice`
       - `cachedInput`: `usage.pricing?.cachedInputPerMillion` -> `usage.pricing?.inputPerMillion` -> `model.cachedPrice` -> `model.inputPrice`
       - `output`: `usage.pricing?.outputPerMillion` -> `model.outputPrice`
       Zero-token components contribute `0` without requiring a rate. If **any** component with **nonzero** tokens has no finite non-negative rate from either `usage.pricing` or static `model`, return `{ costUsd: null, costSource: null }` (never treating missing rates as `0` and fabricating an artificially low total). Otherwise sum the components divided by `1_000_000` with `costSource = "provider_pricing"` if any nonzero component used `usage.pricing`, or `"static_model"` if only static model prices were used.

13. **Admin-only cost restriction (`b6ce7a54`).**
    - Trust boundary clarification: `ThreadState.loadModel` returns the project's trusted in-process `ModelDefinition` (`AGENTS.md` trust boundary; static prices are definition config), whereas **billed per-call cost and provider-reported pricing/usage totals** (`model_calls`: `costUsd`, `costSource`, `pricing`, `usage.cost`, `usage.pricing`, `metadata.generation_cost` / `metadata.total_cost`) are strictly admin-only — never exposed on Client API routes (`GET /threads`, `GET /threads/{id}`, `GET /threads/{id}/messages`), WebSocket stream frames (`message_data`, `event`), or `ThreadState` methods (`getMessages`, etc.). (`ModelCall` in internal `RunOutcome` never reaches HTTP Client API).
    - Add admin-only route matcher `adminRoute(method, pathname, prefix)` in `packages/runtime/src/server/routes.ts` mounted inside `packages/runtime/src/server/request.ts::locate`'s outside-thread branch (supporting custom `--prefix`), and add `GET {prefix}/admin/threads/{threadId}/model-calls` in `packages/runtime/src/server/api/model-calls.ts`:
      - Lives under `{prefix}/admin/...` (outside `{prefix}/threads/{threadId}/...`) so Client API §2's `reserved()` predicate and all existing thread endpoint conflict/routing rules remain completely intact.
      - Calls `callerOf` BEFORE any thread or `model_calls` database lookup: anonymous callers get `401 unauthenticated` and non-admin callers (`caller.scope !== "admin"`, including `owner` API keys on their own threads) get identical `403 forbidden` responses for both existing and missing thread IDs (no thread-existence oracle).
      - Returns `404 thread_not_found` for missing/purged threads, and `200 { calls: [...] }` (sorted by `created_at ASC, id ASC`, redacted, including `costUsd`, `costSource`, `pricing`, usage, provider, model, status, metadata) for live threads.

14. **Hotspot discipline.** Keep `execution/assemble.ts` focused on assembly primitives (`buildRequest`, hooks, image/redaction passes); move per-step candidate loop orchestration into `execution/model-call.ts` and `execution/provider-tools.ts`, keeping `prompt-tool.ts` delegation thin.

## 3. Agent Skills and hybrid short `scopedEnv` redaction

### Data model: `0033_skills.ts`

M7-3 adds SQLite migration `0033_skills.ts` (and registers `"0033_skills"` in `store/sqlite.ts` and `SkillStore` in `Stores`), creating:

```sql
CREATE TABLE skills (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL CHECK (scope IN ('owner', 'local', 'shared')),
  owner_id TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL,
  description TEXT NOT NULL,
  version TEXT,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  updated_at INTEGER NOT NULL,
  UNIQUE (scope, owner_id, name)
);
CREATE TABLE skill_files (
  skill_id TEXT NOT NULL REFERENCES skills(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  content TEXT NOT NULL,
  PRIMARY KEY (skill_id, path)
);
CREATE INDEX skills_scope_owner ON skills(scope, owner_id, enabled, name);
```

- Using `owner_id TEXT NOT NULL DEFAULT ''` avoids SQLite `NULL` uniqueness pitfalls cleanly under `UNIQUE (scope, owner_id, name)`:
  - Authenticated API-key thread owners (`thread.owner !== null`): `scope = 'owner'`, `owner_id = thread.owner` (must be non-empty).
  - Unauthenticated local/CLI threads (`thread.owner === null`): `scope = 'local'`, `owner_id = ''` — isolated in its own scope, never visible to `'owner'` principals or shared across `'owner'` and `'shared'` scopes!
  - Shared administrator library: `scope = 'shared'`, `owner_id = ''`.

### Rules 15–20

15. **Server-side principal isolation (`specification:threads:97affdf6`, `248c6339`).**
    - Principal mapping for `ThreadState.skills` comes strictly from the thread's immutable `thread.owner`:
      - If `thread.owner !== null`: caller's private library is `(scope = 'owner', owner_id = thread.owner)`.
      - If `thread.owner === null`: caller's private library is `(scope = 'local', owner_id = '')`.
    - For reads (`list`, `get`, `readFile`, ambient disclosure), `SkillStore` resolves private-over-shared lookup **before** filtering `enabled`, so if a `name` exists in the caller's private scope it **shadows** any `'shared'` skill of the same name even when the private copy has `enabled = 0` (hiding the skill for that principal without exposing the underlying shared copy).
    - On a relayed handle (`getChildThread` / `getParentThread`), `ThreadState.skills` operates in the target handle's thread scope (`owner` of the target thread) with transactional origin fencing and secret screening via the relayed bridge (Rule 18). An owner-scoped tenant thread NEVER has access to another owner's private skills or to mutating `'shared'`.

16. **Frontmatter identity & pack validation (`specification:threads:9a403618`).**
    - `SkillFileInput[]` validation runs before any DB write:
      - Must be a non-empty array (max **100** files, max **4 MiB** total UTF-8 byte length across all files; no lone UTF-16 surrogates — fail cleanly with `InvalidArguments`).
      - Normalize each `file.path` (`/` separator, strip optional `./`), rejecting empty paths, POSIX/Windows drive-absolute paths (`/foo`, `C:/foo`), backslashes (`\`), NUL bytes, trailing `/`, `.` or `..` segments, and duplicate normalized paths.
      - Require root `SKILL.md` (exact case).
      - Use `Skill.fromFiles` (`effect/ai/Skill`) and `Yaml.parse` (`effect/encoding/Yaml`) from `effect@4.2.1` layered with Spindle's extra validation checks:
        - Enforce `description` non-empty after `.trim()` (`<= 1024` characters) and optional non-empty string `version` if present (alongside `Skill.Frontmatter`'s kebab-case `name` rule `1 <= length <= 64`, `^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$` without consecutive `--`).
      - Skill identity comes **exclusively** from `SKILL.md`'s frontmatter `name` — `install` takes no name parameter and replaces existing `(scope, owner_id, name)` atomically inside a single SQLite write transaction (preserving `enabled: true` on install/replace, sorted `files: string[]`, Unix seconds `updatedAt`). A failed validation or secret-screening refusal during replacement leaves prior files and `enabled` state untouched.

17. **Mutation authorization & shared library (`specification:threads:d689621f`).**
    - Through `ThreadState.skills` (any prompt, tool, hook, handler, or thread endpoint):
      - `install(files)`: writes ONLY into the calling thread's private scope (`'owner'` or `'local'`), NEVER `'shared'`. Refuses payloads containing held secrets (`SecretInValue` via full transaction-time crossing-secret screening).
      - `setEnabled(name, enabled)` and `remove(name)`: operate ONLY on the caller's private scope (`'owner'` or `'local'`). When `name` exists in the caller's private scope (even if also present in `'shared'`), mutate or delete only that private row and return `true` (removing a shadowing private skill reveals any underlying `'shared'` skill again). When `name` exists ONLY in `'shared'`, reject with `SkillUnauthorized` ("Shared skills can only be modified by an administrator") without mutating the shared row. When `name` does not exist in either visible scope, return `false` (`specification:threads:a22d57c1`).
    - **Administrative shared library interfaces:**
      - CLI: `spindle skill install|list|enable|disable|remove` (`packages/runtime/src/cli/skill.ts`), operating on `--shared` (or `--owner <ownerId>` / `--local`) directly against `SkillStore` with zero multi-tenant exposure.
      - HTTP Admin API (`packages/runtime/src/server/api/skills.ts` mounted under `{prefix}/admin/skills` in `server/request.ts::locate`'s outside-thread branch with `callerOf` check before any DB query, supporting custom `--prefix`):
        - `GET {prefix}/admin/skills` (list shared skills, `?includeDisabled=true`)
        - `POST {prefix}/admin/skills` (install/replace shared skill from `{ files: SkillFileInput[] }`)
        - `PATCH {prefix}/admin/skills/{name}` (`{ enabled: boolean }`)
        - `DELETE {prefix}/admin/skills/{name}`
        - All require authenticated `caller.scope === "admin"` (`401` anonymous, `403` owner-scoped key).

18. **Progressive disclosure, disabled hiding, empty results, & relayed fencing (`8d2240d5`, `7c4efcef`, `a22d57c1`).**
    - `execution/skills.ts` exports `appendAmbientSkills(system, owner, origin)` called in 1 line inside `assembleRequest` immediately after `renderSystemPrompt` (before `after_system_message` and final `redactMessages`), so hooks see the complete ambient block and final redaction covers every skill description while keeping `assemble.ts` changes minimal.
    - When at least one enabled visible skill exists for the thread's principal, append a compact XML-delimited block (`<available_skills>`) containing **only** each enabled skill's `name` and XML-escaped (`<`, `>`, `&`, `"`, `'`) `description` (never the `SKILL.md` body, never bundled files, never disabled skills). When zero enabled skills are visible, append nothing (`system` unchanged).
    - **Empty/missing reads never throw (`a22d57c1`):**
      - `skills.list()` -> `[]`
      - `skills.get(name)` -> `{ metadata, skillMd }` for any installed visible skill (enabled or disabled), or `null` when absent.
      - `skills.readFile(name, path)` -> `null` when the skill or path is missing or invalid.
    - **Relayed transactional fencing (`execution/relayed-gate.ts`):** Do not rely on bare `awaitGate()` + `told(gate)` alone, because pre-query expiry checks race with SQLite commits and leave read values unscreened. Route `skills` reads (`list`, `get`, `readFile`) through `bridge.read(...)` (chain check + returned-value screening) and `skills` mutations (`install`, `setEnabled`, `remove`) through `bridge.run(...)` with SQLite transaction-time origin/chain fencing (`store.fence(origin)`), target principal scope verification, and crossing-secret screening (`holdsSecret` on every `file.path` and `file.content`, including short transfer rules) inside the write transaction before commit. Add a compile-time exhaustiveness table in `execution/relayed-gate.ts` over `keyof SkillsNamespace` alongside `keyof ThreadState` so future nested skill methods cannot bypass gating silently.

19. **Hybrid short `scopedEnv` transferred value redaction (`infrastructure:runtime:021cec7c`, `specification:subagents:149f2374`, `specification:subagents:bf140dbe`).**
    - Ordinary thread/instance secrets keep their 8-Unicode-code-point floor (`docs/design/secrets.md` §1.3 rule 21) so normal words/IDs are not shredded.
    - **Provenance, restarts, & `transferEpoch` (`execution/env.ts`, `store/sealed.ts`, `execution/chunk-redactor.ts`, `execution/current-secrets.ts`):**
      - Track transferred `(name, value)` pairs in `execution/env.ts` (`recordTransfer` / `transferredPairsOf`, fanned out through `LinkedSecrets`, and populated in `currentSecrets` from `thread_env` rows where `transfer = 1`) alongside a monotonic `transferEpoch` incremented whenever any transfer pair is added (so adding a second transfer variable name for an already-known value invalidates cached screens and redactors via `versionOf`).
      - Upgrade sealed classification storage in `store/sealed.ts` with backward-compatible decoding (accepting legacy `string[]` AND v2 `{ v: 2, values: string[], transfers: Array<readonly [name: string, value: string]> }`) so short transferred `(name, value)` pairs survive server restarts and recovery.
      - Update `effectiveSet` in `execution/chunk-redactor.ts` to return `{ values: ReadonlySet<string>, transfers: ReadonlyMap<string, ReadonlySet<string>> }` (merging live + sealed transfers so copying into a new set never drops transfer provenance).
      - **Field-specific `childRows` promotion (`execution/immediate.ts:186`):** Never delete a promoted `(name, value)` from a shared secret or transfer set! Follow `immediate.ts`'s existing `independentOf` pattern: keep the transferred `(name, value)` in the redaction set everywhere EXCEPT the specific designated `nameEnv` / `descriptionEnv` display field on the child registry row (and never exempt bootstrap-POSTed values).
    - **Three-layer matching for non-blank transferred values `v` of length `1..7` Unicode code points (`[...v].length` in `1..7`):**
      - **Layer A — Whole-string / JSON leaf exact match (length `1..7`):** In structured string walking (`mapStrings`, message/metadata fields, request parts, tool results), when an entire string value (or its trimmed/sanitized spelling) equals `v` (or JSON-escaped `v`), replace the whole match with `[redacted]`.
      - **Layer B — Name-anchored structured match (length `1..7`, critical for 1-char values):** When text contains unquoted key/value `NAME=v` or `NAME: v` (where, if the first code point of `NAME` is `[\p{L}\p{N}_]`, the immediately preceding code point is NOT `[\p{L}\p{N}_]`, and if the last code point of unquoted `v` is `[\p{L}\p{N}_]`, the immediately following code point is NOT `[\p{L}\p{N}_]`), quoted `NAME="v"` / `NAME='v'` (left-bounded on `NAME`, delimited by closing quote), or JSON `"NAME":"v"` / `"NAME": "v"` (with optional whitespace around `:`/`=`, exact case matching the transferred `env` variable `NAME`), replace the value occurrence with `[redacted]` while keeping the surrounding key/punctuation intact. This prevents key-suffix false positives like `x=1` matching `box=1` and unquoted value-prefix corruption like `CODE=1` matching `CODE=100`.
      - **Layer C — Unicode token-boundary match (length `2..7`):** Compute non-empty distinct target spellings (`v`, `sanitize(v)`, `JSON.stringify(v).slice(1, -1)`). Match an occurrence at `[start, end)` only if it sits on a clean token boundary: if the first code point of the match is a Unicode identifier/word char (`[\p{L}\p{N}_]`), the immediately preceding code point (if any) must NOT be `[\p{L}\p{N}_]`; similarly for the last code point and immediately following code point. Replace longest matching boundary tokens first! Thus `"us"` in `"region=us"` or `"mode us."` becomes `"region=[redacted]"` / `"mode [redacted]."`, while `"because"`, `"focus"`, `"user"` stay completely uncorrupted.
    - **Stateful incremental `onlineRedactor` (`execution/chunk-redactor.ts`):** Build `onlineRedactor` as a real stateful incremental scanner that preserves UTF-16 surrogate pairs across chunk boundaries, tracks bounded pending `NAME`-anchor matcher state across arbitrary whitespace runs (`NAME   =   value`) and optional quotes, ignores empty sanitized spellings, and retains preceding boundary context plus trailing lookahead of **`longest + 2` UTF-16 code units** (at least one full Unicode code point after the candidate, never flushing a lone trailing high surrogate `0xD800–0xDBFF`) so split tokens (e.g. `"foc"` + `"us"`, astral `[\p{L}\p{N}_]` word characters, or long `NAME   =   v` runs) match batch `redact` identically under differential chunk-split tests.
    - **1-char unanchored prose honesty & `DIVERGENCES.md`:** By operator decision (2026-12-10), hybrid redaction closes `021cec7c`, `149f2374`, and `bf140dbe` for 1–7 cp exact leaves, 1–7 cp `NAME`-anchored structures, and 2–7 cp Unicode token-boundary mentions, while intentionally leaving 1-character unanchored prose words unredacted so normal prose is not shredded. Update `"A transferred value is redacted from text at eight code points"` in `packages/conformance/DIVERGENCES.md` to record this exact hybrid contract and 1-char unanchored prose limit transparently.

20. **Secrets in Skill definitions & relayed error screening.** Installing a skill checks all normalized `file.path` and `file.content` strings against held secrets (`holdsSecret`, including short transfer rules) inside the write transaction, refusing with `SecretInValue` if a caller attempts to leak a secret into a skill store; `appendAmbientSkills` injects skills before `assembleRequest`'s final `redactMessages` pass.

## 4. Optional pluggable `RuntimeStreams` and build-time Type Registry

### Module layout (zero migrations)

M7-4 adds zero SQLite migrations:

- `packages/runtime/src/execution/runtime-streams.ts` — `RuntimeStreamHost` interface, `RuntimeStreamRegistry` (active per-thread stream tracking + shutdown/deletion/termination/disconnect teardown), Web Streams bidirectional wrapper (FIFO order, writable half-close, idempotent `close()`, single-settlement `closed`), timeout enforcement (`30_000` ms default), and `ThreadState.runtimeStreams` factory.
- `packages/runtime/src/registry/typegen.ts` — project type generator (`generateTypes(options)`), AST/schema property extraction for `PromptSchemaRegistry`, atomic `.d.ts` output, and `tsconfig.json` inclusion check.
- `packages/runtime/src/cli/types.ts` — `spindle types` subcommand (`--out`, `--check`, project root argument) registered in `cli/main.ts`.
- Thin wiring in `execution/thread-state.ts`, `execution/relayed-gate.ts`, `execution/ThreadSupervisor.ts`, `execution/deletion.ts`, and `packages/runtime/src/index.ts`.

### Rules 21–26

21. **Optional capability (`specification:threads/runtime-streams:3a404735`).**
    - Add `readonly runtimeStreams?: RuntimeStreamHost` to `LayerOptions` in `ThreadSupervisor.ts` (and re-export `RuntimeStreamHost`, `RuntimeStreamHostOpenRequest`, `RuntimeStreamHostOpenResult` from `packages/runtime/src/index.ts`).
    - Explicitly distinguish omitted supervisor capability from an unavailable configured host:
      - When `runtimeStreams` is NOT configured in the supervisor (the default for CLI commands and standard `spindle serve`), `ThreadState.runtimeStreams` is **`undefined`** (property omitted on `ThreadState` objects, so `'runtimeStreams' in state === false` / `state.runtimeStreams === undefined` — matching §2 "Existing runtimes may omit it and remain conformant, so agent code must feature-detect it").
      - When `runtimeStreams` IS configured, attach `runtimeStreams: { open(request) }` to local and relayed `ThreadState` handles, where a configured host that cannot currently serve the capability returns `{ ok: false, code: "unavailable", error }`.

22. **Opaque capability/metadata & host authorization (`167c7d1d`).**
    - `RuntimeStreamHost.open` receives `{ threadId, owner, capability, metadata, timeoutMs, signal }` where `capability: string` and `metadata?: Record<string, unknown>` are passed **opaquely** (cloned via plain-JSON check / shallow safe clone only if needed, never interpreted, branched on, or enriched based on capability string in Spindle's shared runtime layer).
    - Validate `request`: check caller handle lifetime (`check()` / `awaitGate()`) first so expired handles reject with `HookExpired` / `HandleExpired` as all other `ThreadState` methods do; then return `{ ok: false, code: "refused", error }` without throwing when `request` is not a plain object, `capability` is not a non-empty string, `metadata` is not a plain object (when provided), or `timeoutMs` is not a positive finite number (matching `RuntimeStreamResult` in `@standardagents/spec`).
    - Host returns `{ ok: true, readable, writable, close?, onDisconnect? }` or `{ ok: false, code, error }` (never allocating a stream on refusal/unavailability/timeout).

23. **Stream conformance, half-close, single `closed` settlement, and non-durable teardown (`ad523cec`, `infrastructure:runtime:f891d849`).**
    - **Pending-open fencing (`execution/code-execution.ts` discipline):** Mirror `code-execution.ts` (`linkOwner` + `refusal` + `fence` + `quiesce`):
      1. Register a pending-open slot in `RuntimeStreamRegistry` **before** awaiting `host.open(...)` and synchronously fence new opens on `deleteTree`'s mark, thread termination, or supervisor shutdown.
      2. After `await host.open(...)`, recheck ownership/fencing; if fenced/aborted during open or after timeout (`request.timeoutMs ?? 30_000` ms), return `{ ok: false, code: "timeout" | "refused" | "unavailable", error }` and immediately dispose any late host stream once.
      3. `quiesce(set)` awaits both pending-open slots and active open streams during `deleteTree`.
    - **FIFO byte ordering, half-close, & bidirectional clean `closed` settlement:**
      - Wrap host `readable` (`ReadableStream<Uint8Array>`) and `writable` (`WritableStream<Uint8Array>`) cleanly with FIFO pass-through wrappers that normalize chunks to `Uint8Array`, enqueue strictly in read order, allow `stream.writable.close()` (writable half-close) to forward `hostWritable.close()` WITHOUT closing or cancelling `stream.readable` (so peer replies continue arriving until EOF), and propagate `readable.cancel()` / `writable.abort()` cleanly.
      - `closed` settles **at most once** across both directions: `{ ok: true }` resolves **only** once `readable` reaches clean EOF AND `writable` cleanly closes with zero read/write errors, cancellations, or aborts (so a remote `readable` EOF before a failed final `writable.write()` never misreports `{ ok: true }`). Any abort, read/write error, `close(reason)`, disconnect, timeout, or teardown settles `{ ok: false, error }` immediately and once.
      - Calling `stream.close(reason?)` once marks closed, aborts/cancels wrappers and notifies host `close?.(reason)`, resolves `closed` once (`ok: false, error: reason ?? "Stream closed"` unless already settled clean), and unregisters from `RuntimeStreamRegistry`. Repeated `close()` calls are no-ops.
    - **Non-durable execution-host lifetime & locked disconnect:**
      - Registered in `RuntimeStreamRegistry` keyed by `threadId`. Never persisted to SQLite and never parked across turns or processes.
      - Host disconnect callback (`onDisconnect(reason)`) immediately invokes `close(reason)` (`{ ok: false, error: reason ?? "Execution host disconnected" }`), erroring/cancelling both wrappers even while the caller holds an active reader or writer lock with no pending read/write.
      - Thread termination (`announceTerminated`), deletion (`deleteTree` passing `runtimeStreams.quiesce(set)` alongside `settleSet`, `codeRuns.quiesce`, `streams.quiesce`), `Callback.onEnd` / `state.execution.abortSignal` for execution-bound streams, relayed `onChainAbort`, and `ThreadSupervisor` scope finalization all close active streams and fence pending opens deterministically.
    - **Relayed gating (`relayed-gate.ts`):** When `handle.runtimeStreams` is present on a relayed handle, `gateFirst` wraps `handle.runtimeStreams.open` asynchronously via `awaitGate()` + `told(gate)` (checking chain expiry before entry and screening errors), backed by a compile-time exhaustiveness table over `keyof RuntimeStreams` alongside `keyof ThreadState` and `keyof SkillsNamespace`.

24. **Build-time Type Registry (`registry/typegen.ts`, `cli/types.ts`, `67c0cc66`, `e41adae7`, `0fbc793c`, `4a7f2525`, `51f127a9`, `f4cc29da`).**
    - Exports `generateTypes({ root, out?, check?, projectConfig? })` from `#runtime` and registers `spindle types [dir] [--out <file>] [--check]` in `cli/main.ts`.
    - Loads definitions via `Registry` (scanning conventional `agents/models`, `agents/prompts`, `agents/agents`, `agents/tools`, `agents/handlers`, `agents/hooks`, plus `agents/packed` and `node_modules` packages carrying `"standardagent"`). Refuses to overwrite existing types if loading hits fatal definition load errors (exiting non-zero with diagnostic rather than silently wiping names — except empty directories produce valid empty interfaces cleanly).
    - **Exact visibility & value mapping:**
      - `ModelRegistry`: unpacked project `model` names mapped to `true` (`'name': true;`)
      - `PromptRegistry`: unpacked project `prompt` names mapped to `true`
      - `AgentRegistry`: unpacked project `agent` names PLUS visible packed entry agents (`"<packageId>/<agentName>"`) mapped to `true` (excluding internal non-entry definitions inside packed packages!)
      - `ToolRegistry`: unpacked project `tool` names mapped to `true`
      - `CallableRegistry`: union of all `tool`, `prompt`, and `agent` entries (`ToolRegistry | PromptRegistry | AgentRegistry`) PLUS visible packed entry agents (`"<packageId>/<agentName>"`) mapped to `true` — matching `specification/packaging` visibility and `getAgentNames()`
      - `HookIdRegistry`: `hook` IDs (`defineHook({ id })`) mapped to `true`
      - `HandlerRegistry`: `handler` names mapped to `true`
      - `PromptSchemaRegistry`: for prompts and agents whose side A prompt declares `requiredSchema` as a top-level `ZodObject`, extract sorted static `Object.keys(schema.shape)` string-literal field unions (e.g., `'customer_support': 'limit' | 'query';`, matching `@standardagents/spec@0.45.13`'s `SchemaFields<T>`) rather than `true`!
    - **File structure:**
      - Deterministic header comment (`// Generated by Spindle - do not edit manually.`).
      - `declare global { namespace StandardAgentSpec { ... } }` (`4a7f2525`) with sorted, quoted single-line properties (`'name': true;` for existence registries and `'name': 'fieldA' | 'fieldB';` for `PromptSchemaRegistry`).
      - Ends with `export {}` (`51f127a9`).
      - **Non-additive overwrite (`f4cc29da`):** Always regenerates the complete file atomically from current definitions (deleting any stale/deleted names immediately).
    - `--check`: computes expected output in memory, compares against disk without modifying, AND verifies effective `tsconfig.json` inclusion (Rule 25), exiting non-zero if the generated file is missing, stale, or excluded by `tsconfig.json`.

25. **`tsconfig.json` inclusion (`8ab7a139`).**
    - `registry/typegen.ts` does not import `typescript` at runtime (`typescript` is only a workspace `devDependency` and absent from `packages/runtime`'s runtime dependencies). Instead, `spindle types` / `generateTypes` parses `<root>/tsconfig.json` (and resolves `extends` chains relative to each config file) using `Json5.parse` from `effect/encoding/Json5` (`effect@4.2.1`) plus `include`/`files`/`exclude` path matching, emitting a clear warning diagnostic on generation and failing `--check` when `out` (default `.agents/types.d.ts`) is excluded. In tests (`packages/runtime/test/registry/typegen.test.ts`), real `tsc --noEmit` verifies packed entry acceptance, packed internal + invalid schema-field rejection, and deleted-definition rejection while another entry stays in the registry (avoiding empty-registry `string` fallback).
    - Resolve relative settings and nested bases from the path named in `extends`. Cache effective settings by that path. A shared file can contribute different settings through two aliases. Use the physical directory for cycle detection and normalize separators at the glob boundary. Test both inclusion and exclusion against the compiler. A first write must predict root selection before the output exists, when `tsc --showConfig` can still omit it.
    - Also ensure Spindle's own templates/conformance projects include `.agents/types.d.ts` in `tsconfig.json`.

26. **CLI & package exports.** Add `skillCommand` (`spindle skill ...`) and `typesCommand` (`spindle types ...`) to `cli/main.ts`, and export `openrouter`, `anthropic`, `generateTypes`, and `RuntimeStreamHost` types from `packages/runtime/src/index.ts`.

## 5. Complete M7 ledger mapping (65 IDs)

Every one of the **65** `M7` entries in `packages/conformance/ledger.json` (56 `planned`, 9 `partial`) maps to exactly one pull request below:

- **M7-1 (`m7-1-providers-catalogs`, 28 IDs):**
  - `infrastructure:providers` (21): `3f84bf33`, `5c3d58a6`, `78a455ea`, `b003c14a`, `0da5f168`, `d955706d`, `41c38e98`, `50cb89fd`, `e85c2df6`, `a7bed683`, `33410ffe`, `2026f11f`, `47c96c1c`, `e6b3f488`, `5afb96b5`, `8a969663`, `099bc6aa`, `02a0961f`, `15e04850`, `1dba6d8f`, `e356062e` *(partial -> covered)*
  - `specification:providers` (5): `418c0a3c`, `9c5f88d3`, `2c950b6a`, `1932c6dc`, `654558e2`
  - `specification:models` (1): `294a7410` *(partial -> covered)*
  - `specification:prompts` (1): `132940db` *(partial -> covered)*
- **M7-2 (`m7-2-fallbacks-tools-logs`, 16 IDs):**
  - `specification:models` (13): `3e6f8c47`, `66258b26`, `9e204221`, `31f8b939`, `568a917b`, `57723af5` *(partial -> covered)*, `53ae9744`, `5ff5f282`, `d628ffe5`, `76c78fc5`, `6c863b89`, `774f9601`, `b6ce7a54`
  - `specification:providers` (3): `8b317fb8`, `6eb61992` *(partial -> covered)*, `da82bb5b`
- **M7-3 (`m7-3-skills-and-redaction`, 10 IDs):**
  - `specification:threads` (7): `97affdf6`, `248c6339`, `9a403618`, `d689621f`, `8d2240d5`, `7c4efcef`, `a22d57c1` *(partial -> covered)*
  - `specification:subagents` (2): `149f2374` *(partial -> covered)*, `bf140dbe` *(partial -> covered)*
  - `infrastructure:runtime` (1): `021cec7c` *(partial -> covered)*
- **M7-4 (`m7-4-runtime-streams-typegen`, 11 IDs):**
  - `specification:threads/runtime-streams` (3): `3a404735`, `167c7d1d`, `ad523cec`
  - `infrastructure:runtime` (1): `f891d849`
  - `specification:type-registry` (7): `67c0cc66`, `e41adae7`, `0fbc793c`, `4a7f2525`, `51f127a9`, `8ab7a139`, `f4cc29da`

Check sum: `28 + 16 + 10 + 11 = 65`.

## 6. Hardcoded-test pitfalls, `DIVERGENCES.md`, and non-keyword statements

- **Existing migration-count tests to update:**
  - In **M7-2** (when adding `0032_model_calls.ts`): update `packages/runtime/test/server/lease.test.ts` (two count assertions `31` -> `32` and the `DELETE ... WHERE migration_id = 31` "one migration behind" fixture) and `packages/runtime/test/store/pre-lease.test.ts` (latest migration ID and ordered migration suffix); leave historical 0029/0030 tests (`deletion-migration.test.ts`, `stop-migration.test.ts`) untouched.
  - In **M7-3** (when adding `0033_skills.ts`): update `packages/runtime/test/server/lease.test.ts` (`32` -> `33` and the "one migration behind" fixture) and `packages/runtime/test/store/pre-lease.test.ts`.
- **Candidate `DIVERGENCES.md` entries** (each recorded by the PR that introduces the behavior):
  - `@standardagents/spec@0.45.13` `defineProvider` `override(...) ?? next()` nullish fallthrough (`02a0961f`, `1932c6dc`) and `defineModel` falsy `providerOptions` guard caught at registry load (`checkModelProviderOptions`, `294a7410`) (`M7-1`).
  - Attempt-local `ResponseSummary.responseId` streaming carrier alongside `ProviderResponse.metadata` (`M7-1`).
  - Evidentiary limit of scripted HTTP witnesses for Anthropic native wire details (`web_search_20250305`, `signature_delta`, `anthropic-version`) (`M7-1`).
  - `maxContextTokens` deterministic char/image token estimator (counting `request.messages` + `request.tools` once, excluding base64 `part.data` payloads) and capability/context-length fallback behavior (`M7-2`).
  - Provider tools discovered solely at runtime via `provider.getTools(modelId)` without `model.providerTools` declaration are validated at runtime rather than offline `spindle validate` (`M7-2`).
  - `ThreadState.loadModel` in-process definition access vs strictly admin-only billed cost/pricing records on `{prefix}/admin/threads/{id}/model-calls` (`M7-2`).
  - Admin-only HTTP path convention `{prefix}/admin/threads/{threadId}/model-calls` and `{prefix}/admin/skills` outside Client API §2 reserved thread paths (`M7-2`, `M7-3`).
  - Agent Skills storage limits (`100` files / `4 MiB` per skill), `'local'` scope for CLI ownerless threads vs `'owner'` API-key principals, and empty/refusal semantics for shared-only mutations (`M7-3`).
  - Hybrid 1–7 code point `scopedEnv` transferred value redaction (1–7 cp exact leaf & `NAME`-anchored, 2–7 cp Unicode token-boundary, explicitly noting unanchored 1-char prose remains unredacted) replacing the earlier 8-code-point transferred-value caveat (`M7-3`).
  - Optional `runtimeStreams` open timeout default (`30_000` ms) and validation error envelope (`M7-4`).
- **Non-keyword statements to extract into `packages/conformance/requirements.extra.json`:** Each PR extracts verbatim pinned-spec statements lacking RFC keywords (matching M6 discipline), e.g., capability table defaults (`supportsStreaming` default `true`, `supportsToolCalls` default `true`, `supportsJsonMode` default `false`, `supportsImages` default `false`), Agent Skills `SKILL.md` field contracts, `RuntimeStreams` error codes and `closed` settlement contract, and `Type Registry` `StandardAgentSpec` interface augmentation names (`ModelRegistry`, `PromptRegistry`, `AgentRegistry`, `ToolRegistry`, `CallableRegistry`, `HookIdRegistry`, `HandlerRegistry`, `PromptSchemaRegistry`).

## 7. Decisions

### Decided by the operator on 2026-12-10

1. **Built-in clean-room providers (`openrouter`, `anthropic`) alongside enhanced `openaiCompatible`.** Ensures all provider config/schema/budget/metadata/tool requirements run end-to-end against real clean-room implementations without touching proprietary provider packages.
2. **Hybrid short `scopedEnv` transferred-value redaction.** Exact leaf match (`1–7` cp), name-anchored structured match (`1–7` cp), and Unicode token-boundary match (`2–7` cp), closing the three M7 redaction partials without mangling English prose.
3. **Optional pluggable `RuntimeStreams`.** Configured via `ThreadSupervisor` `LayerOptions.runtimeStreams`; omitted (`undefined`) by default when unconfigured.

### Decided by this note

Each is a two-way door.

- **Admin HTTP routes under `{prefix}/admin/...` (`{prefix}/admin/threads/{id}/model-calls`, `{prefix}/admin/skills`).** Keeps Client API §2's reserved thread subpath predicate clean so package endpoints cannot conflict with admin extensions. *Undo cost:* low (`server/routes.ts`, `server/api/`). *Reopen if:* Client API §2 standardizes top-level admin paths.
- **Deterministic character-based `maxContextTokens` estimator (`Math.ceil(chars / 4) + 1024 / image`).** Counts `request.messages` + `request.tools` once and excludes base64 image payloads; avoids shipping per-model tokenizer weights while catching obvious prompt overflows before billing and triggering larger fallbacks. *Undo cost:* low (`execution/model-call.ts`). *Reopen if:* exact model tokenizers are added later.
- **Skills local scope (`scope = 'local'`) for ownerless CLI threads.** Keeps CLI runs isolated from HTTP API-key owners and shared admin skills while sharing one table constraint. *Undo cost:* low (`0033_skills.ts`, `SkillStore.ts`). *Reopen if:* Users milestone introduces a local system user account.
- **Skill pack caps (`100` files, `4 MiB` total UTF-8 bytes) & `SKILL.md` validation via `effect/ai/Skill` + `effect/encoding/Yaml`.** Reuses Effect 4.2.1's built-in parser with bounded SQLite transactions and layered path/trimming checks. *Undo cost:* low (`execution/skills.ts`). *Reopen if:* larger multi-file skill bundles require streaming storage.
- **Hybrid 1–7 code point rule leaves unanchored 1-char transfers (like `"x"` or `"1"`) unredacted inside free-form prose when not exact-match or `NAME`-anchored.** Avoids turning every occurrence of `"a"` or `"1"` in model replies into `[redacted]`. *Undo cost:* low (`execution/redact.ts`). *Reopen if:* a stricter per-value opt-in flag is desired.
- **`RuntimeStreams` default open timeout `30_000` ms & default typegen output `.agents/types.d.ts`.** Matches existing runtime endpoint timeout and Standard Agents type-registry examples, configurable via `request.timeoutMs` and `--out`. *Undo cost:* trivial.
