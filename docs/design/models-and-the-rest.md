# Models and runtime services

Spindle provides `openaiCompatible`, `openrouter`, and `anthropic` implementations. This note covers model selection, provider requests, pricing, skills, transferred values, optional runtime streams, and type generation. Section 7 records the design decisions.

## 1. Providers, extensions, config slots, and catalogs

### Data model and module layout

Providers require zero SQLite migrations. All built-in provider HTTP logic shares one clean-room transport helper so request timeouts, `Retry-After` parsing, error mapping, and streaming SSE framing stay in one place:

- `packages/runtime/src/providers/http.ts`. Shared HTTP POST and GET transport, `AbortSignal` composition, timeout and cause classification (`isTimeout`, `providerErrorCode`), `retryAfterSeconds`, `httpError`, JSON error extraction, SSE framing built on `Sse.makeParser` from `effect/encoding/Sse` (`effect@4.2.1`, enforcing `maxEventSize` and decoding typed `event`, `id`, and `data` frames for `openaiCompatible`, `openrouter`, and `anthropic`), an attempt-local streaming `responseId` carrier (`attachStreamResponseId`, `readStreamResponseId`), base64 URL truncation for request inspection, and SVG-to-data-URI encoding.
- `packages/runtime/src/providers/openai-compatible.ts`. Built on `providers/http.ts`. Keeps `configSlots` (`apiKey`, `baseUrl`, `timeout`) and `defaultHeaders`, and provides `inspectRequest`, `getModels`, `getModelsPage`, `supportsModel`, `getIcon`, and `getTools`.
- `packages/runtime/src/providers/openrouter.ts`. Clean-room OpenRouter factory exported from `packages/runtime/src/index.ts`.
- `packages/runtime/src/providers/anthropic.ts`. Clean-room Anthropic Messages API (`/v1/messages`) factory exported from `packages/runtime/src/index.ts`.
- `packages/runtime/src/providers/catalog.ts`. Runtime helper API for provider identity, request inspection, and catalog and tool queries, enforcing Rule 5's `state` distinction.

### Rules 1–6

1. **Built-in clean-room providers (`openrouter`, `anthropic`, `openaiCompatible`).**
   - **`openrouter` (`packages/runtime/src/providers/openrouter.ts`).**
     - **Config slots.** `apiKey` (`type: "secret"`, `required: true`, `defaultEnv: "OPENROUTER_API_KEY"`), `baseUrl` (`type: "url"`, `required: false`, `default: "https://openrouter.ai/api/v1"`, `defaultEnv: "OPENROUTER_BASE_URL"`), `timeout` (`type: "number"`, `required: false`), and optional `httpReferer` (`defaultEnv: "OPENROUTER_HTTP_REFERER"`) and `appTitle` (`defaultEnv: "OPENROUTER_APP_TITLE"`) mapped to `HTTP-Referer` and `X-Title` headers alongside resolved `defaultHeaders`.
     - **Zod `providerOptions` schema.** Attached at `openrouter.providerOptions` (`ZodTypeAny`), validating documented OpenRouter request fields (such as the `provider` routing object `{ order?, allow_fallbacks?, require_parameters?, data_collection?, only?, ignore?, quantizations?, sort? }`, `transforms?`, `models?`, `route?`, `reasoning?`, `plugins?`, and `metadata?`) while allowing pass-through options via `.loose()` or `.catchall(z.unknown())` and rejecting invalid field types so `defineModel` validates bad shapes at definition time (for example, `provider: { only: "not-an-array" }`).
     - **Request mapping.** Translates `ProviderRequest` to OpenRouter Chat Completions (`POST ${baseUrl}/chat/completions`). Maps `request.user` (`user`), `request.reasoning` (`reasoning: { effort?, max_tokens?, exclude? }` from `mapReasoningLevel` and `request.reasoning.maxTokens`), and optional `includedProviders` forwarded via `request.providerOptions` or direct routing without overwriting explicit request-tier `provider.only`. Maps OpenRouter's `usage.cost`, `usage.pricing` (`prompt`, `completion`, `input_cache_read`, or `inputPerMillion`, `outputPerMillion`, `cachedInputPerMillion`), and upstream `provider` string onto `ProviderUsage`. Captures the upstream generation ID from `body.id` (non-streaming) or any SSE event carrying an ID (first chunk `parsed.id` or SSE `event.id`, streaming) into an invocation-local variable attached via `attachStreamResponseId`.
     - **Response metadata and catalogs.**
       - `getResponseMetadata(summary, signal)`: returns `null` when `summary.responseId` is absent. Otherwise fetches `GET ${baseUrl}/generation?id=${encodeURIComponent(summary.responseId)}` and returns the normalized `data` record, mapping numeric `total_cost` to `generation_cost` when reported.
       - `getModels(filter?)`: fetches `GET ${baseUrl}/models` and parses `{ data: [...] }` into `ProviderModelInfo[]` (`id`, `name`, `description`, `contextLength`, `iconId` derived from model lab prefix, `slug`, normalized USD per-1M `inputPrice`, `outputPrice`, and `cachedPrice`, and `capabilities`), filtered case-insensitively by `filter`.
       - `getModelsPage(query?)`: slices filtered results by 1-based `page` and `perPage`, returning `{ models, hasNextPage }`.
       - `getModelCapabilities(modelId)`: looks up the model in `getModels()` and returns `ModelCapabilities | null`.
       - `supportsModel(modelId)` (sync): returns `typeof modelId === "string" && modelId.trim().length > 0`. OpenRouter accepts multi-lab `<provider>/<model>` IDs and suffix tags such as `:free` and `:online`.
       - `getIcon(modelId?)` (sync): returns an SVG `data:image/svg+xml,...` URI for known model lab prefixes (`anthropic/...`, `openai/...`, `google/...`, `meta-llama/...`, `deepseek/...`) when `modelId` matches, or OpenRouter's SVG data URI otherwise.
       - `inspectRequest(request)`: returns `InspectedRequest` (`{ body, messagesPath: "messages", metadata: { endpoint: "${baseUrl}/chat/completions", headers } }`), omitting auth headers and truncating base64 data URLs.
   - **`anthropic` (`packages/runtime/src/providers/anthropic.ts`).**
     - **Config slots.** `apiKey` (`type: "secret"`, `required: true`, `defaultEnv: "ANTHROPIC_API_KEY"`), `baseUrl` (`type: "url"`, `required: false`, `default: "https://api.anthropic.com/v1"`, `defaultEnv: "ANTHROPIC_BASE_URL"`), and `timeout` (`type: "number"`, `required: false`).
     - **Zod `providerOptions` schema.** Attached at `anthropic.providerOptions` (`ZodObject` validating `thinking`, `metadata`, `betas`, `service_tier`, and `top_k`) so `defineModel({ provider: anthropic, providerOptions })` enforces schema types at runtime.
     - **Request mapping (`POST ${baseUrl}/messages`).**
       - Headers include `x-api-key` (never sent as Bearer unless explicitly overridden via `defaultHeaders`), `anthropic-version: "2023-06-01"`, `content-type: "application/json"`, and optional `anthropic-beta` when `providerOptions.betas` is supplied.
       - Translates `system` messages into top-level `system: string`, and consecutive or interleaved `user`, `assistant`, and `tool` messages into Anthropic content blocks (`text`, `image` base64 source parsed strictly via `parsedDataUrl`, `document` for PDF and files, `tool_use`, `tool_result` with `is_error`, and `thinking` and `redacted_thinking` blocks mapped deterministically from `ProviderMessage.reasoningDetails`). Ensures valid `max_tokens` from `request.maxOutputTokens`, falling back to `4096` because the Anthropic Messages API requires `max_tokens`.
       - Maps `request.reasoning`. If `request.reasoning.maxTokens` is positive (and not mapped to `null` by `levels`), Spindle clamps `budget_tokens = Math.max(1024, Math.trunc(request.reasoning.maxTokens))` (the Anthropic Messages API minimum) and raises `max_tokens = Math.max(max_tokens, budget_tokens + 1)` whether `max_tokens` came from `request.maxOutputTokens` or the `4096` fallback. If `level` maps to `'enabled'` without `maxTokens`, it defaults `budget_tokens: 1024` and ensures `max_tokens = Math.max(max_tokens, 1025)`. If mapped to `null`, it omits `thinking`.
       - Maps local function tools (`executionMode !== "provider"`) into Anthropic `{ name, description, input_schema }` definitions, and maps Anthropic server tools (`executionMode: "provider"`, such as `web_search` to `{ type: "web_search_20250305", name: "web_search", ... }`).
       - Parses Anthropic JSON responses (`generate`) and SSE events (`stream` via `Sse.makeParser`: `message_start`, `content_block_start`, `content_block_delta` with `text_delta`, `thinking_delta`, `signature_delta`, and `input_json_delta`, `content_block_stop`, `message_delta`, `message_stop`, and `error`) into canonical `ProviderResponse` and `ProviderStreamChunk` streams. Round-trips `thinking`, `signature_delta`, and `redacted_thinking` through canonical `ProviderReasoningDetail` (`text`, `summary`, `encrypted`). Emits `web-search-done` and `provider-tool-done` chunks and `ProviderResponse.providerTools` for `server_tool_use` and `web_search_tool_result` blocks. Captures `message_start.message.id` or SSE `event.id` into the attempt-local carrier, and maps `stop_reason` (`end_turn`, `max_tokens`, `tool_use`, `stop_sequence`, `refusal`) to `ProviderFinishReason`. [DIVERGENCES.md](../../packages/conformance/DIVERGENCES.md) records the evidentiary limit of scripted HTTP witnesses for Anthropic native wire details (`web_search_20250305`, `signature_delta`, `anthropic-version`).
     - **Catalogs, icons, inspection, and server tools.**
       - `getTools(modelId?)`: returns `{ web_search: defineTool({ description, executionMode: "provider", executionProvider: "anthropic", args, execute }) }`.
       - `supportsModel(modelId)` (sync): recognizes Anthropic model IDs (`claude-*` or a custom configured pattern).
       - `getIcon(modelId?)` (sync): returns the Anthropic SVG data URI.
       - `getModels(filter?)` and `getModelsPage(query?)`: fetch `GET ${baseUrl}/models` (with `x-api-key` and `anthropic-version`), mapping Anthropic model objects into `ProviderModelInfo` and paginating them.
       - `inspectRequest(request)`: returns `{ body, messagesPath: "messages", metadata: { endpoint: "${baseUrl}/messages", headers } }` with `x-api-key` and `authorization` omitted and base64 strings truncated.
   - **`openaiCompatible`.** Retains `NAME = "openai_compatible"`, `configSlots`, and `OPENAI_API_KEY` and `OPENAI_BASE_URL` behavior, with `defaultHeaders` merge support, `inspectRequest`, `getModels` (`GET ${baseUrl}/models`), `getModelsPage`, `supportsModel` (non-empty string), and `getIcon` (OpenAI-compatible SVG data URI).

2. **Provider extensions, config slots, overrides, and example coverage.**
   - `providers/catalog.ts` identifies a provider factory by `factory.providerDefinition?.name` when created via `defineProvider(...)`, falling back to instantiating without state or reading `NAME` (`openai_compatible`, `openrouter`, `anthropic`) for built-ins. It never merges a `defineProvider` extension's identity with its `baseProvider` (`infrastructure:providers:a7bed683`, `specification:providers:418c0a3c`).
   - `providers/config.ts` resolves regions, account IDs, and deployment IDs (`47c96c1c`, `e6b3f488`, `5afb96b5`), overridden `apiKey` secret sources vs inherited base `defaultEnv` and `default` (`8a969663`, `9c5f88d3`, `15e04850`, `1dba6d8f`), and nested-map `defaultHeaders` omitting unset leaves (`099bc6aa`, `2c950b6a`). Conformance tests cover every slot form and verify `defineProvider` overrides composing via `next()` vs replacing without `next()` (`02a0961f`, `1932c6dc`). In `@standardagents/spec@0.45.13`, `defineProvider` (`index.js:71`) composes overrides with `override(...) ?? next()`, so synchronous `getIcon` returning `undefined` or synchronous `getResponseMetadata` returning `null` falls through to `next()` even when `next` is omitted. [DIVERGENCES.md](../../packages/conformance/DIVERGENCES.md) records this nullish fallthrough.
   - Conformance tests cover all nine optional example providers listed on the Infrastructure Providers page (`3f84bf33` OpenAI, `5c3d58a6` Anthropic, `78a455ea` Google, `b003c14a` OpenRouter, `0da5f168` Cerebras, `d955706d` DeepInfra, `41c38e98` Cloudflare, `50cb89fd` Groq, `e85c2df6` xAI): built-in `openaiCompatible`, `anthropic`, and `openrouter` directly, and `defineProvider` extensions over `openaiCompatible` (with custom `baseUrl`, own `<PROVIDER>_API_KEY`, config slots such as `accountId` for Cloudflare, and provider contract verification) for the other six.

3. **`defineModel` runtime validation (`specification:models:294a7410`).** Both `openrouter.providerOptions` and `anthropic.providerOptions` attach Zod v4 schemas onto the exported `ProviderFactoryWithOptions` objects, so `defineModel({ name, provider, model, providerOptions })` runs `@standardagents/spec`'s validation at call time for truthy invalid objects. In `@standardagents/spec@0.45.13`, `defineModel` (`index.js:129`) guards `safeParse` with `if (options.provider.providerOptions && options.providerOptions)`, so falsy `providerOptions` (`false`, `0`, `""`, `null`) bypass call-time validation. Spindle's `checkModelProviderOptions` in `registry/check-definition.ts` (`model.providerOptions !== undefined`) rejects those falsy values at registry load and validation time. [DIVERGENCES.md](../../packages/conformance/DIVERGENCES.md) records this disagreement.

4. **Extended thinking budget (`specification:prompts:132940db`).** `assemble.ts` passes `request.reasoning.maxTokens`. Both `openrouter` (`reasoning.max_tokens`) and `anthropic` (`thinking.budget_tokens`) translate `request.reasoning.maxTokens` into their native wire fields.

5. **Request-scoped vs catalog override context (`infrastructure:providers:e356062e`, `specification:providers:654558e2`).**
   - `providers/catalog.ts` provides two paths:
     - `inspectModelRequest(model, request, state, secrets)` builds the provider with `providerFor(model, state, secrets)` (passing `{ state }` and per-request `createFetch` so request-scoped `inspectRequest` overrides receive `state`), invokes `provider.inspectRequest(request)`, strips any remaining auth header (`authorization`, `x-api-key`, `api-key`), and redacts known `secrets.values` from headers and body.
     - `queryProviderCatalog(factory, definitionConfig?)` helpers (`listModels`, `listModelsPage`, `getModelCapabilities`, `getProviderTools`, `supportsModel`, `getIcon`) resolve config against `instanceEnv` and call `factory(resolved, undefined)`. That guarantees `context` and `context?.state` are `undefined` for all catalog, icon, and tool overrides, while `supportsModel` and `getIcon` stay synchronous and `getModels` and `getModelsPage` stay asynchronous.

6. **`ResponseSummary.responseId` propagation.**
   - Non-streaming `generate()` populates `ModelResponse.responseId` from string `ProviderResponse.metadata?.responseId ?? ProviderResponse.metadata?.requestId`.
   - Streaming `stream()` uses an attempt-local carrier in `providers/http.ts` (`attachStreamResponseId` and `readStreamResponseId`, backed by a private `WeakMap`, never enumerable keys on `ProviderStreamChunk` or mutable state on a shared provider instance). Built-in streaming providers (`openrouter`, `openaiCompatible`, `anthropic`) capture upstream generation or message IDs from any SSE event carrying one (first chunk `parsed.id`, Anthropic `message_start.message.id`, or SSE `event.id`) in an invocation-local variable and attach it to the yielded `finish` chunk and returned `AsyncIterable`. `execution/call.ts` reads the carrier into an attempt-local variable and passes `{ responseId, model, finishReason, usage }` to `provider.getResponseMetadata(summary, signal)` on the exact `provider` instance created for that attempt, preserving per-request `createFetch` and `state` closures. Third-party providers without the carrier receive `responseId: undefined`, and concurrent streams and retries on one shared provider instance never cross-contaminate `responseId`.

## 2. Fallbacks, capabilities, provider tools, durable logs, and pricing

### Data model: `0032_model_calls.ts`

SQLite migration `0032_model_calls.ts` (registered in `store/sqlite.ts` and exposed through `ModelCallStore` in `Stores`) defines the `model_calls` table:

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

- `threads(id) ON DELETE CASCADE` removes `model_calls` rows on hard deletion. Because `store/deletion.ts` tombstones an addressed child (`UPDATE threads SET purged_at = ...`) when its parent survives, `purgeMember` also runs `DELETE FROM model_calls WHERE thread_id = ${thread}` so both cascading purges and child tombstones erase all `model_calls` rows.
- Every persisted string and JSON field (`error_json`, `rejected`, `metadata_json`, `metadata_error`, `provider_tools_json`) is redacted with the run's secret set before SQLite write.
- `store/ModelCallStore.ts` provides `recordAttempt(entry)`, `settleAttempt(callId, update)`, `updateMetadata(callId, update)`, `listByThread(threadId)`, and `listByFlow(flowId)`. Every write checks thread liveness (`SELECT 1 FROM threads WHERE id = ? AND deleting_at IS NULL AND purged_at IS NULL`) inside its SQLite write transaction and drops writes to missing, deleting, or purged threads as a no-op so rows never resurrect after deletion mark or purge. `updateMetadata` distinguishes a missing or tombstoned thread (harmless no-op) from an unexpected missing live attempt (logged diagnostic).

### Rules 7–14

7. **Model fallback chains (`execution/model-call.ts`, `3e6f8c47`, `5ff5f282`, `d628ffe5`, `76c78fc5`).**
   - Spindle builds the candidate list deterministically starting with `turn.model` (primary), followed by each name in `turn.model.value.fallbacks` in declared order. Each name resolves in `turn.model`'s namespace, guarding against cycles and duplicate model references with a `visited: Set<string>` of `qualifiedName`.
   - **Deferred provider setup and once-per-step canonical snapshot.** Provider instantiation (`providerFor`) runs per candidate inside `execution/model-call.ts`, not up front in `prepareSide` or `execution/prompt-tool.ts`, so missing primary credentials or primary setup errors fall through cleanly to fallback models. Request hooks (`after_system_message`, `filter_messages`, `prefilter_llm_history`) run **once per step**, producing a canonical step snapshot that keeps an internal per-message provenance map on surviving messages (original attachment image descriptors plus stored `metadata.reasoning_source` and `metadata.reasoning_details`) without restoring messages or content removed by `filter_messages` or `prefilter_llm_history`. Each candidate `(candidateIndex, candidateModel)` builds a candidate view on top of that snapshot:
     - instantiates candidate provider config (`providerFor`) and discovers candidate provider tools (`provider.getTools`);
     - checks candidate capabilities (`supportsImages`, `supportsToolCalls`, `supportsJsonMode`, `maxContextTokens`, `maxOutputTokens`);
     - loads and attaches message images if and only if `(candidateCaps?.supportsImages ?? candidateCaps?.vision) === true`, and includes `reasoningDetails` if and only if `prompt.reasoning?.include !== false` and the message's stored `metadata.reasoning_source` matches the current candidate, dropping images or non-matching `reasoning_source` blocks on the candidate projection without mutating the canonical snapshot;
       - **Attachment provenance contract across `prefilter_llm_history` (`execution/request-provenance.ts`).** `prefilter_llm_history` clones trusted in-process hook returns with native `structuredClone`. Stored attachment parts keep private `WeakSet` and `WeakMap` identity across assembly, `cloneHistoryWithProvenance`, and hooks (including in-place field or byte edits and moving the object reference between messages). Unmodified deep clones keep provenance via a single linear exact-key multiset pass (`type`, `mediaType` and `data` or `url`, and `detail`). A hook that both destroys object identity (such as `structuredClone` or object spread) and mutates any field on a stored image part breaks both identity and exact-key equality and is treated deterministically as a hook-authored image kept on both blind and vision candidates. If a hook deep-clones stored attachments and adds a byte-identical hook-authored image with identical fields on a blind candidate in a mixed fallback chain, the multiset pass strips up to the unmodified attachment count rather than running row-context heuristics. Recorded in [DIVERGENCES.md](../../packages/conformance/DIVERGENCES.md).
     - merges 3-tier `providerOptions` (plus `ExecutionOptions.responseFormat`) and candidate `includedProviders`;
     - applies final secret redaction after candidate projection.
   - **Retry vs fallback exhaustion.** Primary runs first with `options.retries ?? 2` retries on retryable `ProviderFailure` (`rate_limit`, `server_error`, `timeout`) and `ResponseRejected`. Each fallback candidate runs with its own retry budget (`options.retries ?? 2`) unless a failure is non-retryable (`auth_error`, `invalid_request`, capability refusal, setup refusal) or `stopped()` is true (user stop, abort, generation handoff, deadline). Once a candidate succeeds, `model-call.ts` returns its response alongside the winning `candidateTurn` so assistant message `metadata.reasoning_source` records the winning model's `{ definition, model }` and `recordStep` fires once. If all candidates fail or exhaust retries, Spindle propagates the final failure (or stops cleanly if stopped).
   - When `options.provider` is explicitly injected (such as a test mock provider), it overrides candidate provider factories cleanly.

8. **Remaining `ModelCapabilities` (`57723af5`).** Spindle follows pinned Models section 5.3 defaults, reading canonical property names with deprecated fallbacks (`supportsImages ?? vision`, `supportsToolCalls ?? functionCalling`, `supportsJsonMode ?? structuredOutputs`):
   - `supportsStreaming` (default `true`): when `false`, `execution/call.ts` calls `provider.generate({ ...request, signal })` instead of `provider.stream(...)`, converts `ProviderResponse` into `ModelResponse`, fires `tool_call_started` hooks for any returned calls before settlement, preserves `response.providerTools` and `response.images`, and closes any live attempt draft when stored.
   - `supportsToolCalls` (default `true`): when `(caps?.supportsToolCalls ?? caps?.functionCalling) === false`, Spindle omits `tools`, `toolChoice`, and `parallelToolCalls` from the candidate's `ProviderRequest`. If `prompt.toolChoice === "required"`, that candidate fails before dispatch with `SetupError` so fallback models supporting tools can run.
   - `supportsJsonMode` (default `false`): when `request.responseFormat?.type === "json"` and `(caps?.supportsJsonMode ?? caps?.structuredOutputs) !== true`, that candidate fails before dispatch with `SetupError` so JSON-capable fallbacks can run. `ExecutionOptions.responseFormat` (validated and persisted alongside `providerOptions` in `execution/tree-settings.ts`) forwards to `ProviderRequest.responseFormat` as the canonical runtime JSON-mode request source.
   - `maxOutputTokens`: clamps `request.maxOutputTokens` to `Math.min(request.maxOutputTokens, caps.maxOutputTokens)`, or sets it to `caps.maxOutputTokens` when undefined and capped.
   - `maxContextTokens`: because `buildRequest` already inserts `{ role: "system", content: system }` into `request.messages`, Spindle estimates once over `request.messages` and `request.tools` without double-counting `system`. Text and JSON strings count `Math.ceil(utf16Length / 4)` tokens, and image parts count a fixed `1_024` tokens while excluding base64 `part.data` strings from character counting. [DIVERGENCES.md](../../packages/conformance/DIVERGENCES.md) documents this heuristic. Both pre-dispatch lower-bound overflow (`ProviderFailure({ code: "invalid_request" })` before HTTP send) and provider HTTP context-length `invalid_request` refusals are fallback-eligible so fallbacks with larger context windows run.

9. **3-tier `providerOptions`, `responseFormat` durability, and `includedProviders` (`da82bb5b`, `66258b26`).**
   - `ExecutionOptions` accepts `readonly providerOptions?: Record<string, unknown>` and `readonly responseFormat?: ProviderRequest["responseFormat"]`. CLI `run` and `send` expose `--provider-options` and repeatable `--provider-option`, validated strictly as plain JSON. Both `providerOptions` and `responseFormat` are listed in `DURABLE` in `packages/runtime/src/execution/tree-settings.ts` (validated as plain JSON and secret-screened on persistence) so queued sends claimed later or across a server restart keep request-tier overrides, including explicit `provider.only`.
   - Merge precedence for every candidate request is `{ ...candidateModel.providerOptions, ...turn.prompt.value.providerOptions, ...options.providerOptions }` (`specification:providers:da82bb5b`). Merging never mutates loaded model or prompt definitions, so subsequent sends without overrides see clean definition defaults.
   - When `candidateModel.value.includedProviders` is non-empty, Spindle attaches it via a non-mutating copy. When constructing `ProviderRequest.providerOptions` for multi-provider gateways (`openrouter` or any provider reading `provider.only`), explicit higher-precedence `provider.only` from `prompt.providerOptions` or `options.providerOptions` wins; otherwise Spindle injects `provider: { ...existingProvider, only: [...model.includedProviders] }` without mutating the loaded `ModelDefinition`.

10. **Provider-executed tools (`execution/provider-tools.ts`, `registry/check-definition.ts`, `8b317fb8`, `53ae9744`).**
    - Static validation (`registry/check-definition.ts`, `checkPromptTools`) accepts nonlocal tool names declared on `prompt.tools` when listed in `model.providerTools` of the primary model or any transitive fallback model, without making network calls during `spindle validate`. [DIVERGENCES.md](../../packages/conformance/DIVERGENCES.md) records that provider tools discovered only at runtime via `provider.getTools(modelId)` without being listed in `model.providerTools` are validated at runtime rather than offline.
    - `execution/turn.ts` (`requiredToolsProblem`) includes candidate provider tools (`executionMode === "provider"`) alongside local tools and relationships so `toolChoice: "required"` with only a provider tool passes pre-dispatch validation. `execution/call.ts` (`violation`) treats `response.providerTools.length > 0` as satisfying `toolChoice: "required"`, violating `toolChoice: "none"`, and counting as non-empty response content.
    - During candidate resolution:
      - Spindle collects tool names declared on `model.providerTools` and any nonlocal names listed in `prompt.tools` resolved through `await provider.getTools?.(model.model)`. A nonlocal tool name that resolves in neither local callables nor candidate provider tools fails the candidate with `SetupError`.
      - For every resolved `ToolDefinition` returned by `getTools(model.model)`, Spindle reads `variables` and `tenvs`, resolves values via `lookupEnv` (failing the candidate with `SetupError` if a `required` variable is missing), and learns all secret values into `secrets`.
      - Each resolved provider tool converts into a `ProviderTool` entry with `executionMode: "provider"`, `executionProvider: toolDef.executionProvider ?? provider.name`, and JSON schema parameters from `toolDef.args`.
    - Returned provider-tool results (`ProviderResponse.providerTools`, `web-search-done`, `provider-tool-done`) never dispatch to local tool handlers. Spindle records their count and redacted structured `ProviderExecutedToolResult[]` in `model_calls.provider_tools_json`.

11. **Durable logging and async metadata updates (`6eb61992`).**
    - Before dispatching an attempt, `execution/model-call.ts` allocates a unique `callId` (`crypto.randomUUID()`) and inserts the initial redacted `model_calls` row (`status = 'running'`) via `ModelCallStore.recordAttempt` before launching `fetchMetadata`. When the attempt settles (success, rejection, or provider failure), `ModelCallStore.settleAttempt(callId, ...)` updates status, tokens, finish reason, error or rejection, provider tools, and initial cost. If settled usage carries a finite `usage.cost >= 0` (`cost_source = 'provider_cost'`), it overwrites any earlier `'metadata'` `cost_usd` and `cost_source`. It preserves an already-stored `'metadata'` `cost_usd` and `cost_source` only when settlement carries lower-priority pricing (`'provider_pricing'`, `'static_model'`, or `null`). Settlement also appends the redacted summary to in-memory `thread.modelCalls`, preserving `RunOutcome.modelCalls`.
    - `fetchMetadata` (`provider.getResponseMetadata(summary, signal)`) forks inside supervisor scope (`Effect.forkIn(supervisorScope)`) bounded by its 30-second timeout, thread deletion abort, and transaction-time thread liveness fence. It calls `ModelCallStore.updateMetadata(callId, ...)`, which always stores redacted `metadata_json` or `metadata_error` and writes `'metadata'` `cost_usd` and `cost_source` atomically inside SQLite only when the row's current `cost_source` is not `'provider_cost'`. `stepLog.report` joins pending metadata on normal completion, while interrupted outcomes leave bounded background settlement supervised until shutdown or timeout.

12. **Pricing calculation precedence (`9e204221`, `31f8b939`, `568a917b`, `6c863b89`, `774f9601`).**
    Given finite `usage` (`promptTokens`, `completionTokens`, `cachedTokens ?? 0`, `cost?`, `pricing?`), `metadata`, and `model` (`inputPrice`, `outputPrice`, `cachedPrice`):
    1. If finite `usage.cost >= 0`: return `{ costUsd: usage.cost, costSource: "provider_cost" }`.
    2. Else if finite numeric generation cost exists in fetched `metadata` (`metadata.generation_cost ?? metadata.total_cost`, `>= 0`): apply asynchronously only when `cost_source !== "provider_cost"`, yielding `{ costUsd, costSource: "metadata" }`. That outranks unit and static pricing and is strictly outranked by `provider_cost` regardless of arrival order.
    3. Otherwise compute per component (`nonCachedInput = Math.max(0, prompt - cached)`, `cachedInput = Math.min(prompt, cached)`, `output = completion`), resolving each component's finite non-negative USD per-1M rate in precedence order:
       - `nonCachedInput`: `usage.pricing?.inputPerMillion`, then `model.inputPrice`.
       - `cachedInput`: `usage.pricing?.cachedInputPerMillion`, then `usage.pricing?.inputPerMillion`, then `model.cachedPrice`, then `model.inputPrice`.
       - `output`: `usage.pricing?.outputPerMillion`, then `model.outputPrice`.
       Zero-token components contribute `0` without requiring a rate. If any component with nonzero tokens has no finite non-negative rate from either `usage.pricing` or static `model`, return `{ costUsd: null, costSource: null }` rather than treating missing rates as `0`. Otherwise sum the components divided by `1_000_000` with `costSource = "provider_pricing"` if any nonzero component used `usage.pricing`, or `"static_model"` if only static model prices were used.

13. **Admin-only cost restriction (`b6ce7a54`).**
    - `ThreadState.loadModel` returns the project's trusted in-process `ModelDefinition` (static prices are definition config under `AGENTS.md`'s trust boundary). Billed per-call cost and provider-reported pricing and usage totals (`model_calls`: `costUsd`, `costSource`, `pricing`, `usage.cost`, `usage.pricing`, `metadata.generation_cost`, `metadata.total_cost`) are strictly admin-only. They never appear on Client API routes (`GET /threads`, `GET /threads/{id}`, `GET /threads/{id}/messages`), WebSocket stream frames (`message_data`, `event`), or `ThreadState` methods (`getMessages`). `ModelCall` in internal `RunOutcome` never reaches the HTTP Client API.
    - `adminRoute(method, pathname, prefix)` in `packages/runtime/src/server/routes.ts` mounts inside `packages/runtime/src/server/request.ts` (`locate`'s outside-thread branch, supporting custom `--prefix`), exposing `GET {prefix}/admin/threads/{threadId}/model-calls` in `packages/runtime/src/server/api/model-calls.ts`:
      - Lives under `{prefix}/admin/...` (outside `{prefix}/threads/{threadId}/...`) so Client API section 2's `reserved()` predicate and all thread endpoint conflict and routing rules stay intact.
      - Calls `callerOf` before any thread or `model_calls` database lookup. Anonymous callers get `401 unauthenticated`, and non-admin callers (`caller.scope !== "admin"`, including `owner` API keys on their own threads) get identical `403 forbidden` responses for both existing and missing thread IDs so no thread-existence oracle exists.
      - Returns `404 thread_not_found` for missing or purged threads, and `200 { calls: [...] }` (sorted by `created_at ASC, id ASC`, redacted, including `costUsd`, `costSource`, `pricing`, usage, provider, model, status, and metadata) for live threads.

14. **Hotspot discipline.** `execution/assemble.ts` stays focused on assembly helpers (`buildRequest`, hooks, image and redaction passes). Per-step candidate loop orchestration lives in `execution/model-call.ts` and `execution/provider-tools.ts`, keeping `prompt-tool.ts` delegation thin.

## 3. Agent Skills and hybrid short `scopedEnv` redaction

### Data model: `0033_skills.ts`

SQLite migration `0033_skills.ts` (registered in `store/sqlite.ts` and exposed through `SkillStore` in `Stores`) defines the `skills` and `skill_files` tables:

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

- Using `owner_id TEXT NOT NULL DEFAULT ''` avoids SQLite `NULL` uniqueness gaps under `UNIQUE (scope, owner_id, name)`:
  - Authenticated API-key thread owners (`thread.owner !== null`): `scope = 'owner'`, `owner_id = thread.owner` (non-empty).
  - Unauthenticated local CLI threads (`thread.owner === null`): `scope = 'local'`, `owner_id = ''`, isolated from `'owner'` principals and `'shared'`.
  - Shared administrator library: `scope = 'shared'`, `owner_id = ''`.

### Rules 15–20

15. **Server-side principal isolation (`specification:threads:97affdf6`, `248c6339`).**
    - Principal mapping for `ThreadState.skills` comes strictly from the thread's immutable `thread.owner`:
      - If `thread.owner !== null`, the caller's private library is `(scope = 'owner', owner_id = thread.owner)`.
      - If `thread.owner === null`, the caller's private library is `(scope = 'local', owner_id = '')`.
    - For reads (`list`, `get`, `readFile`, and ambient disclosure), `SkillStore` resolves private-over-shared lookup **before** filtering `enabled`. If a `name` exists in the caller's private scope, it shadows any `'shared'` skill of the same name even when the private copy has `enabled = 0`, hiding the skill for that principal without exposing the shared copy.
    - On a relayed handle (`getChildThread` or `getParentThread`), `ThreadState.skills` operates in the target handle's thread scope (`owner` of the target thread) with transactional origin fencing and secret screening via the relayed bridge (Rule 18). An owner-scoped tenant thread never accesses another owner's private skills and never mutates `'shared'`.

16. **Frontmatter identity and pack validation (`specification:threads:9a403618`).**
    - `SkillFileInput[]` validation runs before any database write:
      - Must be a non-empty array with at most **100** files, at most **4 MiB** total UTF-8 byte length across all files, and no lone UTF-16 surrogates, or it rejects with `InvalidArguments`.
      - Normalizes each `file.path` (`/` separator, stripping an optional leading `./`), rejecting empty paths, POSIX or Windows drive-absolute paths (`/foo`, `C:/foo`), backslashes (`\`), NUL bytes, trailing `/`, `.` or `..` segments, and duplicate normalized paths.
      - Requires root `SKILL.md` (exact case).
      - Uses `Skill.fromFiles` (`effect/ai/Skill`) and `Yaml.parse` (`effect/encoding/Yaml`) from `effect@4.2.1` layered with Spindle's extra checks: `description` must be non-empty after `.trim()` and at most `1024` characters, optional `version` must be a non-empty string if present, and `Skill.Frontmatter` enforces kebab-case `name` (`1 <= length <= 64`, `^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$` without consecutive `--`).
      - Skill identity comes exclusively from `SKILL.md`'s frontmatter `name`. `install` takes no name parameter and replaces existing `(scope, owner_id, name)` atomically in one SQLite write transaction, setting `enabled: true`, sorted `files: string[]`, and Unix seconds `updatedAt`. A failed validation or secret-screening refusal during replacement leaves prior files and `enabled` state untouched.

17. **Mutation authorization and shared library (`specification:threads:d689621f`).**
    - Through `ThreadState.skills` (any prompt, tool, hook, handler, or thread endpoint):
      - `install(files)` writes only into the calling thread's private scope (`'owner'` or `'local'`), never `'shared'`. It refuses payloads containing held secrets (`SecretInValue` via full transaction-time crossing-secret screening).
      - `setEnabled(name, enabled)` and `remove(name)` operate only on the caller's private scope (`'owner'` or `'local'`). When `name` exists in the caller's private scope (even if also present in `'shared'`), they mutate or delete only that private row and return `true`; removing a shadowing private skill reveals any underlying `'shared'` skill again. When `name` exists only in `'shared'`, they reject with `SkillUnauthorized` ("Shared skills can only be modified by an administrator") without mutating the shared row. When `name` does not exist in either visible scope, they return `false` (`specification:threads:a22d57c1`).
    - **Administrative shared library interfaces.**
      - CLI: `spindle skill install|list|enable|disable|remove` (`packages/runtime/src/cli/skill.ts`), operating on `--shared`, `--owner <ownerId>`, or `--local` directly against `SkillStore`.
      - HTTP Admin API (`packages/runtime/src/server/api/skills.ts`, mounted under `{prefix}/admin/skills` in `server/request.ts`'s outside-thread branch with `callerOf` before any database query, supporting custom `--prefix`):
        - `GET {prefix}/admin/skills` (list shared skills, `?includeDisabled=true`);
        - `POST {prefix}/admin/skills` (install or replace a shared skill from `{ files: SkillFileInput[] }`);
        - `PATCH {prefix}/admin/skills/{name}` (`{ enabled: boolean }`);
        - `DELETE {prefix}/admin/skills/{name}`.
        All four require authenticated `caller.scope === "admin"` (`401` anonymous, `403` owner-scoped key).

18. **Progressive disclosure, disabled hiding, empty results, and relayed fencing (`8d2240d5`, `7c4efcef`, `a22d57c1`).**
    - `execution/skills.ts` exports `appendAmbientSkills(system, owner, origin)`, called in one line inside `assembleRequest` right after `renderSystemPrompt` and before `after_system_message` and final `redactMessages`. Hooks therefore see the complete ambient block and final redaction covers every skill description while keeping `assemble.ts` changes minimal.
    - When at least one enabled visible skill exists for the thread's principal, Spindle appends a compact XML-delimited block (`<available_skills>`) holding **only** each enabled skill's `name` and XML-escaped (`<`, `>`, `&`, `"`, `'`) `description` (never the `SKILL.md` body, bundled files, or disabled skills). When zero enabled skills are visible, `system` stays unchanged.
    - **Empty and missing reads never throw (`a22d57c1`).**
      - `skills.list()` returns `[]`.
      - `skills.get(name)` returns `{ metadata, skillMd }` for any installed visible skill (enabled or disabled), or `null` when absent.
      - `skills.readFile(name, path)` returns `null` when the skill or path is missing or invalid.
    - **Relayed transactional fencing (`execution/relayed-gate.ts`).** Bare `awaitGate()` and `told(gate)` are insufficient because pre-query expiry checks race with SQLite commits and leave read values unscreened. Instead, `skills` reads (`list`, `get`, `readFile`) route through `bridge.read(...)` (chain check and returned-value screening), and `skills` mutations (`install`, `setEnabled`, `remove`) route through `bridge.run(...)` with SQLite transaction-time origin and chain fencing (`store.fence(origin)`), target principal scope verification, and crossing-secret screening (`holdsSecret` on every `file.path` and `file.content`, including short transfer rules) inside the write transaction before commit. A compile-time exhaustiveness table in `execution/relayed-gate.ts` covers `keyof SkillsNamespace` alongside `keyof ThreadState` so future nested skill methods cannot bypass gating silently.

19. **Hybrid short `scopedEnv` transferred value redaction (`infrastructure:runtime:021cec7c`, `specification:subagents:149f2374`, `specification:subagents:bf140dbe`).**
    - Ordinary thread and instance secrets keep their 8-Unicode-code-point floor ([secrets.md section 1.3 rule 21](secrets.md)) so normal words and IDs are not shredded.
    - **Provenance, restarts, and `transferEpoch` (`execution/env.ts`, `store/sealed.ts`, `execution/chunk-redactor.ts`, `execution/current-secrets.ts`).**
      - Transferred `(name, value)` pairs are tracked in `execution/env.ts` (`recordTransfer` and `transferredPairsOf`, fanned out through `LinkedSecrets` and populated in `currentSecrets` from `thread_env` rows where `transfer = 1`) alongside a monotonic `transferEpoch` that increments whenever a transfer pair is added, so adding a second transfer variable name for an already-known value invalidates cached screens and redactors via `versionOf`.
      - Sealed classification storage in `store/sealed.ts` uses backward-compatible decoding, accepting legacy `string[]` and v2 `{ v: 2, values: string[], transfers: Array<readonly [name: string, value: string]> }`, so short transferred `(name, value)` pairs survive server restarts and recovery.
      - `effectiveSet` in `execution/chunk-redactor.ts` returns `{ values: ReadonlySet<string>, transfers: ReadonlyMap<string, ReadonlySet<string>> }`, merging live and sealed transfers so copying into a new set never drops transfer provenance.
      - **Field-specific `childRows` promotion (`execution/immediate.ts`).** A promoted `(name, value)` is never deleted from a shared secret or transfer set. Following `immediate.ts`'s `independentOf` pattern, the transferred `(name, value)` stays in the redaction set everywhere except the designated `nameEnv` or `descriptionEnv` display field on the child registry row. Bootstrap-POSTed values are never exempted.
    - **A marker-shaped secret is not masked.** A secret set stores a transferred pair as a string that starts with a NUL character and a private Spindle prefix (`transferMarker` in `execution/redact.ts`). An ordinary secret with exactly that shape reads as a pair, so its own text is not masked. No environment variable can hold a NUL character, so only code or a client that copies the private format on purpose can store one.
    - **Three-layer matching for non-blank transferred values `v` of length 1 to 7 Unicode code points (`[...v].length` in `1..7`).**
      - **Layer A. Whole-string and JSON leaf exact match (length 1 to 7).** In structured string walking (`mapStrings`, message and metadata fields, request parts, tool results), when an entire string value (or its trimmed or sanitized spelling) equals `v` (or JSON-escaped `v`), replace the whole match with `[redacted]`.
      - **Layer B. Name-anchored structured match (length 1 to 7, critical for 1-char values).** When text contains unquoted key/value `NAME=v` or `NAME: v` (where, if the first code point of `NAME` is `[\p{L}\p{N}_]`, the immediately preceding code point is not `[\p{L}\p{N}_]`, and if the last code point of unquoted `v` is `[\p{L}\p{N}_]`, the immediately following code point is not `[\p{L}\p{N}_]`), quoted `NAME="v"` or `NAME='v'` (left-bounded on `NAME`, delimited by closing quote), or JSON `"NAME":"v"` or `"NAME": "v"` (with optional whitespace around `:` or `=`, exact case matching the transferred `env` variable `NAME`), replace the value occurrence with `[redacted]` while keeping the surrounding key and punctuation intact. This prevents key-suffix false positives such as `x=1` matching `box=1`, and unquoted value-prefix corruption such as `CODE=1` matching `CODE=100`.
      - **Layer C. Unicode token-boundary match (length 2 to 7).** Compute non-empty distinct target spellings (`v`, `sanitize(v)`, `JSON.stringify(v).slice(1, -1)`). Match an occurrence at `[start, end)` only if it sits on a clean token boundary: if the first code point of the match is a Unicode word character (`[\p{L}\p{N}_]`), the immediately preceding code point (if any) must not be `[\p{L}\p{N}_]`, and similarly for the last code point and immediately following code point. Replace longest matching boundary tokens first. `"us"` in `"region=us"` or `"mode us."` becomes `"region=[redacted]"` and `"mode [redacted]."`, while `"because"`, `"focus"`, and `"user"` stay uncorrupted.
    - **Stateful incremental `onlineRedactor` (`execution/chunk-redactor.ts`).** `onlineRedactor` is a stateful incremental scanner that preserves UTF-16 surrogate pairs across chunk boundaries, tracks bounded pending `NAME`-anchor matcher state across arbitrary whitespace runs (`NAME   =   value`) and optional quotes, ignores empty sanitized spellings, and keeps preceding boundary context plus trailing lookahead of **`longest + 2` UTF-16 code units** (at least one full Unicode code point after the candidate, never flushing a lone trailing high surrogate `0xD800` to `0xDBFF`) so split tokens (such as `"foc"` + `"us"`, astral `[\p{L}\p{N}_]` word characters, or long `NAME   =   v` runs) match batch `redact` under differential chunk-split tests.
    - **Rotation during a stream.** Text that left cannot be recalled. A stream keeps the last 4,096 units of the original text that left, or more when a current value or name is longer. When the rules change, both stages read that text again, so what has not left of a match is masked even if its start has left. The stream also keeps the state its short rules had where that text starts, so a name they already matched still finds its value after any run of whitespace. A value classified later is recognized only if it starts inside the kept text.
    - **One-character unanchored prose limit.** By operator decision (2026-12-10), hybrid redaction closes `021cec7c`, `149f2374`, and `bf140dbe` for 1 to 7 code-point exact leaves, 1 to 7 code-point `NAME`-anchored structures, and 2 to 7 code-point Unicode token-boundary mentions, while leaving 1-character unanchored prose words unredacted so normal prose is not shredded. [DIVERGENCES.md](../../packages/conformance/DIVERGENCES.md) records this exact hybrid contract and its 1-character limit.

20. **Secrets in Skill definitions and relayed error screening.** Installing a skill checks all normalized `file.path` and `file.content` strings against held secrets (`holdsSecret`, including short transfer rules) inside the write transaction and refuses with `SecretInValue` if a caller tries to store a secret in a skill library. `appendAmbientSkills` injects skills before `assembleRequest`'s final `redactMessages` pass.

## 4. Optional pluggable `RuntimeStreams` and build-time Type Registry

### Module layout (zero migrations)

Runtime streams and type generation require zero SQLite migrations:

- `packages/runtime/src/execution/runtime-streams.ts`. `RuntimeStreamHost` interface, `RuntimeStreamRegistry` (active per-thread stream tracking plus shutdown, deletion, termination, and disconnect teardown), Web Streams bidirectional wrapper (FIFO order, writable half-close, idempotent `close()`, single-settlement `closed`), timeout enforcement (`30_000` ms default), and `ThreadState.runtimeStreams` factory.
- `packages/runtime/src/registry/typegen.ts`. Project type generator (`generateTypes(options)`), AST and schema property extraction for `PromptSchemaRegistry`, atomic `.d.ts` output, and `tsconfig.json` inclusion check.
- `packages/runtime/src/cli/types.ts`. `spindle types` subcommand (`--out`, `--check`, project root argument) registered in `cli/main.ts`.
- Thin wiring in `execution/thread-state.ts`, `execution/relayed-gate.ts`, `execution/ThreadSupervisor.ts`, `execution/deletion.ts`, and `packages/runtime/src/index.ts`.

### Rules 21–26

21. **Optional capability (`specification:threads/runtime-streams:3a404735`).**
    - `LayerOptions` in `ThreadSupervisor.ts` accepts `readonly runtimeStreams?: RuntimeStreamHost`, and `packages/runtime/src/index.ts` re-exports `RuntimeStreamHost`, `RuntimeStreamHostOpenRequest`, and `RuntimeStreamHostOpenResult`.
    - Spindle distinguishes an omitted supervisor capability from an unavailable configured host:
      - When `runtimeStreams` is not configured in the supervisor (the default for CLI commands and standard `spindle serve`), `ThreadState.runtimeStreams` is `undefined` and the property is omitted on `ThreadState` objects (`'runtimeStreams' in state === false`), matching section 2 ("Existing runtimes may omit it and remain conformant, so agent code must feature-detect it").
      - When `runtimeStreams` is configured, local and relayed `ThreadState` handles expose `runtimeStreams: { open(request) }`, and a configured host that cannot currently serve the capability returns `{ ok: false, code: "unavailable", error }`.

22. **Opaque capability and metadata, plus host authorization (`167c7d1d`).**
    - `RuntimeStreamHost.open` receives `{ threadId, owner, capability, metadata, timeoutMs, signal }`. `capability: string` and `metadata?: Record<string, unknown>` pass opaquely (checked as plain JSON and safely cloned when needed, never interpreted, branched on, or enriched by capability string in Spindle's shared runtime layer).
    - Request validation checks caller handle lifetime (`check()` or `awaitGate()`) first so expired handles reject with `HookExpired` or `HandleExpired` like all other `ThreadState` methods. It then returns `{ ok: false, code: "refused", error }` without throwing when `request` is not a plain object, `capability` is not a non-empty string, `metadata` is not a plain object (when provided), or `timeoutMs` is not a positive finite number, matching `RuntimeStreamResult` in `@standardagents/spec`.
    - The host returns `{ ok: true, readable, writable, close?, onDisconnect? }` or `{ ok: false, code, error }`, never allocating a stream on refusal, unavailability, or timeout.

23. **Stream conformance, half-close, single `closed` settlement, and non-durable teardown (`ad523cec`, `infrastructure:runtime:f891d849`).**
    - **Pending-open fencing (`execution/code-execution.ts` discipline).** Mirrors `code-execution.ts` (`linkOwner`, `refusal`, `fence`, `quiesce`):
      1. Register a pending-open slot in `RuntimeStreamRegistry` before awaiting `host.open(...)` and synchronously fence new opens on `deleteTree`'s mark, thread termination, or supervisor shutdown.
      2. After `await host.open(...)`, recheck ownership and fencing. If fenced or aborted during open or after timeout (`request.timeoutMs ?? 30_000` ms), return `{ ok: false, code: "timeout" | "refused" | "unavailable", error }` and immediately dispose any late host stream once.
      3. `quiesce(set)` awaits both pending-open slots and active open streams during `deleteTree`.
    - **FIFO byte ordering, half-close, and bidirectional clean `closed` settlement.**
      - FIFO pass-through wrappers around host `readable` (`ReadableStream<Uint8Array>`) and `writable` (`WritableStream<Uint8Array>`) normalize chunks to `Uint8Array`, enqueue strictly in read order, allow `stream.writable.close()` (writable half-close) to forward `hostWritable.close()` without closing or cancelling `stream.readable` so peer replies continue arriving until EOF, and propagate `readable.cancel()` and `writable.abort()`.
      - `closed` settles **at most once** across both directions. `{ ok: true }` resolves **only** once `readable` reaches clean EOF and `writable` closes cleanly with zero read or write errors, cancellations, or aborts, so a remote `readable` EOF before a failed final `writable.write()` never misreports `{ ok: true }`. Any abort, read or write error, `close(reason)`, disconnect, timeout, or teardown settles `{ ok: false, error }` immediately and once.
      - Calling `stream.close(reason?)` once marks the stream closed, aborts and cancels wrappers, notifies host `close?.(reason)`, resolves `closed` once (`ok: false, error: reason ?? "Stream closed"` unless already settled clean), and unregisters from `RuntimeStreamRegistry`. Repeated `close()` calls are no-ops.
    - **Non-durable execution-host lifetime and locked disconnect.**
      - Streams live in `RuntimeStreamRegistry` keyed by `threadId`. They are never persisted to SQLite and never parked across turns or processes.
      - Host disconnect callback (`onDisconnect(reason)`) immediately invokes `close(reason)` (`{ ok: false, error: reason ?? "Execution host disconnected" }`), erroring and cancelling both wrappers even while the caller holds an active reader or writer lock with no pending read or write.
      - Thread termination (`announceTerminated`), deletion (`deleteTree` passing `runtimeStreams.quiesce(set)` alongside `settleSet`, `codeRuns.quiesce`, and `streams.quiesce`), `Callback.onEnd` and `state.execution.abortSignal` for execution-bound streams, relayed `onChainAbort`, and `ThreadSupervisor` scope finalization all close active streams and fence pending opens deterministically.
    - **Relayed gating (`relayed-gate.ts`).** When `handle.runtimeStreams` is present on a relayed handle, `gateFirst` wraps `handle.runtimeStreams.open` asynchronously via `awaitGate()` and `told(gate)` (checking chain expiry before entry and screening errors), backed by a compile-time exhaustiveness table over `keyof RuntimeStreams` alongside `keyof ThreadState` and `keyof SkillsNamespace`.

24. **Build-time Type Registry (`registry/typegen.ts`, `cli/types.ts`, `67c0cc66`, `e41adae7`, `0fbc793c`, `4a7f2525`, `51f127a9`, `f4cc29da`).**
    - Exports `generateTypes({ root, out?, check?, projectConfig? })` from `#runtime` and registers `spindle types [dir] [--out <file>] [--check]` in `cli/main.ts`.
    - Loads definitions via `Registry`, scanning `agents/models`, `agents/prompts`, `agents/agents`, `agents/tools`, `agents/handlers`, `agents/hooks`, `agents/packed`, and `node_modules` packages carrying `"standardagent"`. It refuses to overwrite existing types if loading hits fatal definition load errors, exiting non-zero with a diagnostic instead of wiping names. Empty directories produce valid empty interfaces.
    - **Exact visibility and value mapping.**
      - `ModelRegistry`: unpacked project `model` names mapped to `true` (`'name': true;`).
      - `PromptRegistry`: unpacked project `prompt` names mapped to `true`.
      - `AgentRegistry`: unpacked project `agent` names plus visible packed entry agents (`"<packageId>/<agentName>"`) mapped to `true`, excluding internal non-entry definitions inside packed packages.
      - `ToolRegistry`: unpacked project `tool` names mapped to `true`.
      - `CallableRegistry`: union of all `tool`, `prompt`, and `agent` entries (`ToolRegistry | PromptRegistry | AgentRegistry`) plus visible packed entry agents (`"<packageId>/<agentName>"`) mapped to `true`, matching Packaging visibility and `getAgentNames()`.
      - `HookIdRegistry`: `hook` IDs (`defineHook({ id })`) mapped to `true`.
      - `HandlerRegistry`: `handler` names mapped to `true`.
      - `PromptSchemaRegistry`: for prompts and agents whose side A prompt declares `requiredSchema` as a top-level `ZodObject`, sorted static `Object.keys(schema.shape)` string-literal field unions (for example, `'customer_support': 'limit' | 'query';`, matching `@standardagents/spec@0.45.13`'s `SchemaFields<T>`) rather than `true`.
    - **File structure.**
      - Deterministic header comment (`// Generated by Spindle - do not edit manually.`).
      - `declare global { namespace StandardAgentSpec { ... } }` (`4a7f2525`) with sorted, quoted single-line properties (`'name': true;` for existence registries and `'name': 'fieldA' | 'fieldB';` for `PromptSchemaRegistry`).
      - Ends with `export {}` (`51f127a9`).
      - **Non-additive overwrite (`f4cc29da`).** Always regenerates the complete file atomically from current definitions, removing deleted names immediately.
    - `--check` computes expected output in memory, compares it against disk without writing, and verifies effective `tsconfig.json` inclusion (Rule 25). It exits non-zero if the generated file is missing, stale, or excluded by `tsconfig.json`.

25. **`tsconfig.json` inclusion (`8ab7a139`).**
    - `registry/typegen.ts` does not import `typescript` at runtime because `typescript` is only a workspace `devDependency` and absent from `packages/runtime`'s runtime dependencies. Instead, `spindle types` and `generateTypes` parse `<root>/tsconfig.json` (and resolve `extends` chains relative to each config file) using `Json5.parse` from `effect/encoding/Json5` (`effect@4.2.1`) plus `include`, `files`, and `exclude` path matching. They emit a warning on generation and fail `--check` when `out` (default `.agents/types.d.ts`) is excluded. In tests (`packages/runtime/test/registry/typegen.test.ts`), real `tsc --noEmit` verifies packed entry acceptance, packed internal and invalid schema-field rejection, and deleted-definition rejection while another entry stays in the registry (avoiding empty-registry `string` fallback).
    - Relative settings and nested bases resolve from the path named in `extends`, and effective settings are cached by that path because a shared file can contribute different settings through two aliases. Cycle detection uses the physical directory, and separators normalize at the glob boundary. Both inclusion and exclusion are tested against `tsc`. A first write predicts root selection before the output exists, when `tsc --showConfig` can still omit it.
    - Spindle's own templates and conformance projects include `.agents/types.d.ts` in `tsconfig.json`.

26. **CLI and package exports.** `cli/main.ts` registers `skillCommand` (`spindle skill ...`) and `typesCommand` (`spindle types ...`). `packages/runtime/src/index.ts` exports `openrouter`, `anthropic`, `generateTypes`, and the `RuntimeStreamHost` types.

## 5. Conformance

The [ledger](../../packages/conformance/ledger.json) maps requirements to tests. The [divergence register](../../packages/conformance/DIVERGENCES.md) records provider and model definition limits, including nullish overrides and validation of `providerOptions`.

## 6. Maintenance

See [open work](../follow-ups.md) for remaining differences in streaming redaction, host lifecycle, and TypeScript configuration resolution.

## 7. Decisions

### Decided by the operator on 2026-12-10

1. **Built-in clean-room providers (`openrouter`, `anthropic`) alongside enhanced `openaiCompatible`.** Covers provider config, schema, budget, metadata, and tool requirements end to end against clean-room implementations without touching proprietary provider packages.
2. **Hybrid short `scopedEnv` transferred-value redaction.** Exact leaf match (1 to 7 code points), name-anchored structured match (1 to 7 code points), and Unicode token-boundary match (2 to 7 code points), closing the three short-transfer redaction partials without mangling English prose.
3. **Optional pluggable `RuntimeStreams`.** Configured via `ThreadSupervisor` `LayerOptions.runtimeStreams` and omitted (`undefined`) by default when unconfigured.

### Decided by this note

Each choice below is a two-way door.

- **Admin HTTP routes under `{prefix}/admin/...` (`{prefix}/admin/threads/{id}/model-calls`, `{prefix}/admin/skills`).** Keeps Client API section 2's reserved thread subpath predicate clean so package endpoints cannot conflict with admin extensions. *Undo cost:* low (`server/routes.ts`, `server/api/`). *Reopen if:* Client API section 2 standardizes top-level admin paths.
- **Deterministic character-based `maxContextTokens` estimator (`Math.ceil(chars / 4) + 1024 / image`).** Counts `request.messages` and `request.tools` once and excludes base64 image payloads. Avoids shipping per-model tokenizer weights while catching obvious prompt overflows before billing and triggering larger fallbacks. *Undo cost:* low (`execution/model-call.ts`). *Reopen if:* exact model tokenizers are added later.
- **Skills local scope (`scope = 'local'`) for ownerless CLI threads.** Keeps CLI runs isolated from HTTP API-key owners and shared admin skills while sharing one table constraint. *Undo cost:* low (`0033_skills.ts`, `SkillStore.ts`). *Reopen if:* Users support introduces a local system user account.
- **Skill pack caps (`100` files, `4 MiB` total UTF-8 bytes) and `SKILL.md` validation via `effect/ai/Skill` and `effect/encoding/Yaml`.** Reuses Effect 4.2.1's built-in parser with bounded SQLite transactions and layered path and trimming checks. *Undo cost:* low (`execution/skills.ts`). *Reopen if:* larger multi-file skill bundles require streaming storage.
- **Hybrid 1 to 7 code-point rule leaves unanchored 1-char transfers (like `"x"` or `"1"`) unredacted inside free-form prose when not exact-match or `NAME`-anchored.** Avoids turning every occurrence of `"a"` or `"1"` in model replies into `[redacted]`. *Undo cost:* low (`execution/redact.ts`). *Reopen if:* a stricter per-value opt-in flag is needed.
- **`RuntimeStreams` default open timeout `30_000` ms and default typegen output `.agents/types.d.ts`.** Matches the runtime endpoint timeout and Standard Agents type-registry examples, configurable via `request.timeoutMs` and `--out`. *Undo cost:* trivial.
