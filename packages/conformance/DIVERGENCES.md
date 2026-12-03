# Divergences

This file lists each place where the spec text and `@standardagents/spec` disagree. The spec text decides behavior. The package decides signatures. The operator decides which entries to report upstream.

Add one section per disagreement, with these lines:

- **Spec.** The page, the section, and the requirement id from `requirements.json`.
- **Package.** The symbol in `@standardagents/spec` and its version.
- **Disagreement.** What each side says.
- **Spindle.** What Spindle does, and the test that shows it.

M1-1 uses one symbol from the package, `SPEC_VERSION`, and its value `0.2.0` matches the version folder that `spec.lock.json` pins.

Some sections record a point that the spec text leaves open. Spindle takes the stricter reading there and reports an issue, so that a later spec answer can only relax the check.

## User hook types

- **Spec.** Hooks section 1.2, `specification:hooks:de7e582d`. The `hook` property must name one of the 14 types in section 1.1.
- **Package.** `defineHook` in `@standardagents/spec` 0.45.13 also accepts `user_client_attached`, `user_client_detached`, and `user_value_changed`.
- **Disagreement.** The three user hook types come from the Users page, which is a Draft in 0.2.0. Section 1.1 does not list them.
- **Spindle.** A hook with one of these types gets `hook_type_invalid`. The `hook-fields` case in `packages/runtime/test/registry/validate.test.ts` shows it with `agents/hooks/user_value.ts`.

## Environment parts in a structured prompt

- **Spec.** Prompts sections 2.3 and 9.1, `specification:prompts:eb5bda3e`. A structured prompt holds text parts and include parts.
- **Package.** `PromptPart` in `@standardagents/spec` 0.45.13 also has `PromptEnvPart`, `{ type: 'env', property }`.
- **Disagreement.** The spec text names two part types. The package type names three.
- **Spindle.** The part union is a signature, so Spindle accepts an env part with a non-empty `property`. Any other part type gets `prompt_content_invalid`, as the `prompt-required-fields` case in `packages/runtime/test/registry/validate.test.ts` shows.

## Model names with spaces

- **Spec.** Models section 6, `specification:models:debf8c4d`. A model name must not contain spaces.
- **Package.** `defineModel` in `@standardagents/spec` 0.45.13 checks only that the name is a non-empty string.
- **Disagreement.** The package accepts `"spaced name"`. The spec rejects it.
- **Spindle.** A name with white space gets `model_name_invalid`. The `model-fields` case in `packages/runtime/test/registry/validate.test.ts` shows it.

## Which packed agents are entry points

- **Spec.** Packaging, PackedMeta and Visibility Rules, `distribution:packaging:e20305eb`. `__meta.entryAgents` lists the agents visible from outside the package.
- **Package.** The doc comment on `isVisibleInNamespace` in `@standardagents/spec` 0.45.13 says that its `isEntryPoint` argument means an agent with `exposeAsTool: true`.
- **Disagreement.** The spec ties visibility to `entryAgents`. The package comment ties it to `exposeAsTool`.
- **Spindle.** `resolve` passes `isEntryPoint` as true when the package's `__meta.entryAgents` lists the agent. `packages/runtime/test/registry/resolve.test.ts` shows it.

## A definition's identifier and its file name

- **Spec.** Agents section 2.1 and Prompts section 1.1 call `name` the unique identifier of an agent and of a prompt. Models section 3.2 says a fallback names another model "by their `name` property", and Prompts section 8 says "Hook IDs reference the `id` property from `defineHook({ hook, id, execute })`". Effects section 1.3 says "Effect names are file-based". Tools and handlers have no identifier field, and the Packaging example names them by their export keys.
- **Package.** No symbol covers it.
- **Disagreement.** The spec gives no rule for an identifier field that differs from the file name or from the packed export key.
- **Spindle.** The registry finds an agent, a prompt, or a model by its `name` and a hook by its `id`. It finds a tool, a handler, or an effect by its file name, or by its export key in a package. A `name` or `id` that differs from the file name or export key is legal, so it gets the warning `definition_name_mismatch` and never an error. Two definitions of one kind that declare the same identifier in one namespace get `definition_name_duplicate`, whatever their file names. The first owner of M1-2 used the file name for every kind and made a differing field an error. That rule rejected a hook that a prompt named by its `id`, which Prompts section 8 allows. The `name-mismatch`, `hook-fields`, and `duplicate-name` cases in `packages/runtime/test/registry/validate.test.ts` show the current rule.

## An agent in a prompt's tools without exposeAsTool

- **Spec.** Agents section 5 and Tools section 1. An agent with `exposeAsTool: true` that a prompt names in `tools` is a handoff. No page says what happens when the agent does not set `exposeAsTool`.
- **Package.** No symbol covers it.
- **Disagreement.** The spec leaves the point open.
- **Spindle.** A prompt `tools` entry that resolves to an agent without `exposeAsTool: true` gets `prompt_tool_agent_not_exposed`. The `agent-tool-not-exposed` case in `packages/runtime/test/registry/validate.test.ts` shows it.

## Message fields that the spec requires and the package marks optional

- **Spec.** `specification/threads/messages.md`, section 1, Message Structure. The table types `name`, `tool_calls`, `tool_call_id`, `tool_status`, `status`, `attachments`, `reasoning_content`, `reasoning_details`, `prompt`, `parent_id`, and the nine `subagent_*` fields as `T | null`, and `depth`, `silent`, and `metadata` as plain types, so each field is always present. Requirement ids include `specification:threads/messages:968989f2` (`name`), `specification:threads/messages:41278e5e` (`tool_call_id`), and `specification:threads/messages:e551bf33` (`depth`).
- **Package.** `Message` in `@standardagents/spec` 0.45.13 declares each of those fields optional, as in `name?: string | null` and `depth?: number`.
- **Disagreement.** The spec says a reader can rely on each field. The package lets a runtime leave it out.
- **Spindle.** The store returns every field of the spec's table on every message, with `null` for an absent value, `0` for `depth`, `false` for `silent`, and `{}` for `metadata`. The nine `subagent_*` fields are always `null` until M3 adds the child registry they project from. That record satisfies both types. `packages/runtime/test/store/contract.test.ts > ThreadStore > messages > appendMessages returns the stored records and getMessage reads each one back` asserts the full record.

## Stream chunks that only the package declares

- **Spec.** Providers section 6 lists the stream chunks, and its `finish` chunk carries `finishReason` and `usage` only. Messages section 1.3, `specification:threads/messages:7abccc72`, still requires the runtime to persist provider-specific reasoning data.
- **Package.** `ProviderStreamChunk` in `@standardagents/spec` 0.45.13 adds `reasoningDetails` to `finish`, `extraContent` to `tool-call-start` and `tool-call-done`, and the chunks `web-search-done` and `provider-tool-done`.
- **Disagreement.** Without the package's `reasoningDetails`, a streamed response has no way to carry the reasoning data that the spec requires Spindle to persist.
- **Spindle.** The chunk union is a signature, so Spindle reads all of them. Scenario S09 checks that Spindle stores `finish.reasoningDetails` as `reasoning_details`. Scenario S27 checks that it counts the two provider-executed chunks without running anything locally. `packages/runtime/test/providers/openai-compatible.test.ts > openaiCompatible extra_content > carries extra_content from a streamed response to the next request through a run` checks that Spindle stores `extraContent` in `metadata.tool_call_extra` and sends it back on the same call.

## invokeTool and a target outside uses

- **Spec.** Tools section 2.1, `specification:tools:a403d2a5`. "`invokeTool()` returns an error result for an undeclared target."
- **Package.** The doc comment on `DefineToolOptions.uses` in `@standardagents/spec` 0.45.13 says "At runtime, attempts to call unlisted items will throw an error."
- **Disagreement.** The spec text returns an error result. The package comment throws.
- **Spindle.** `invokeTool` returns `{ status: "error" }` for a target outside a supplied `uses` list and never throws for it, and `queueTool` throws, as both sides agree. `S16 answers a call to an unoffered or unknown tool with an error result and enforces uses in invokeTool` and `Q10 lets queueTool and invokeTool reach a target an omitted or listing uses allows, and refuses an empty or other list` show it.

## Members of a provider request and a prompt that only the package declares

- **Spec.** Providers section 2 lists the fields of `ProviderRequest`, and Prompts section 1.2 lists the optional properties of a prompt.
- **Package.** `ProviderRequest` in `@standardagents/spec` 0.45.13 adds `reasoning.levels` and `user`, and `PromptDefinition` adds `historyLimit` and `providerOptions`.
- **Disagreement.** The spec text has none of the four, although Providers section 2.1 merges `prompt.providerOptions`.
- **Spindle.** A request carries `reasoning.levels` from the model's `capabilities.reasoningLevels` whenever the prompt sets a level, because Providers section 2.2 maps a level to the model's declared levels. Spindle merges `prompt.providerOptions` after the model's. It sends no `user` and ignores `historyLimit`, which would window the execution history that Execution State section 2.2 requires in full. `filter_messages` also gets the whole snapshot, not the newest window that the package's doc comment for it describes. `S06a merges provider options from the model and then the prompt, later keys winning` and `S06b carries the prompt's reasoning level, token limit, and exclusion with the model's declared levels` show the first two.

## The name of a message that prefilter_llm_history returns

- **Spec.** Hooks section 3.3, `specification:hooks:5cf7c4b6`, says that the array `prefilter_llm_history` returns must be the provider request history. Hooks section 6.4 gives `LLMMessage` an optional `name` and any other key.
- **Package.** `ProviderSystemMessage`, `ProviderUserMessage`, and `ProviderAssistantMessage` in `@standardagents/spec` 0.45.13 have no `name` and no other extra key. Only `ProviderToolMessage` has `toolName`.
- **Disagreement.** The spec lets a hook name the speaker of a message, and the provider types that every provider receives have no place for it.
- **Spindle.** The provider message types are a signature, so Spindle sends every field they hold and drops `name` on a system, user, or assistant message, and every key that no provider message type has. `H11b sends every field of the array prefilter_llm_history returns that a provider message can hold` shows the fields that are kept.

## Execution state in a hook at rest

- **Spec.** Hooks section 2.1 says `execution` is "Always present in hooks", and section 2.2 says `state.execution` is always available. Execution State section 1, `specification:threads/execution-state:048a4525`, makes it null at rest, and Messages section 3.1, `specification:threads/messages:a63f8e52`, runs the create hooks for an injection at rest.
- **Package.** `ThreadState.execution` in `@standardagents/spec` 0.45.13 is `ExecutionState | null`, and the doc comment of `HookContext` checks `if (state.execution)` before it reads the step count.
- **Disagreement.** Hooks section 2 says that every hook sees an execution. Execution State section 1 and the package let a hook at rest see null.
- **Spindle.** A hook that runs during an execution sees that execution. A hook at rest sees `execution` as null. That covers `after_thread_created` and the create and update hooks of a write outside an execution. The create hooks of an inbound message, the human's included, run inside the execution that delivers it and see that execution. The example in Hooks section 8.6 reads `state.execution.flowId`, so it throws at rest, and Spindle logs the failure and goes on. `M2 runs the agent's create hooks for a message injected at rest and makes it readable before any run` and `H21 calls each of the thirteen hook types with ThreadState first, its own arguments, and the context last` show it.

## The message that a create hook receives

- **Spec.** Hooks section 6.1 gives `HookMessage` ten fields. Hooks section 4.1 types `before_create_message` with `Message`, and Messages section 1 lists the whole record.
- **Package.** `HookMessage` in `@standardagents/spec` 0.45.13 is `Message`.
- **Disagreement.** Section 6.1 shows fewer fields than the type that the hook gets.
- **Spindle.** Every hook that gets a message gets the whole `Message`, with the `id` and `created_at` that the store will keep. `H21 calls each of the thirteen hook types with ThreadState first, its own arguments, and the context last` shows the fields, and `M1 runs each create hook once for a message a tool injects, and later tools and hooks see the stored row` shows that the id and the time match the stored row.

## Metadata written as JSON text

- **Spec.** Messages section 1 types `metadata` as `Record<string, unknown>`. The example in Hooks section 8.6 returns `metadata: JSON.stringify({ ... })`.
- **Package.** `Message.metadata` in `@standardagents/spec` 0.45.13 is `Record<string, unknown>`.
- **Disagreement.** The spec's own example writes a string where the table and the type ask for an object.
- **Spindle.** A create or update hook may return `metadata` as a string that holds a JSON object, and Spindle stores that object. Any other string makes the return invalid. `H9b stores a hook's own id, time, and JSON metadata text, and refuses an id another message holds or an update key it adds` shows it.

## Keys that a before_update_message hook adds

- **Spec.** Hooks section 4.3 types the updates as `Record<string, unknown>` and says that the returned object must be used for the update. Messages section 5 updates `content` and `metadata`.
- **Package.** `MessageUpdates` in `@standardagents/spec` 0.45.13 holds `content` and `metadata`. The doc comment of `before_update_message` gives an example that returns `{ ...updates, updated_at: Date.now() }`.
- **Disagreement.** The package's example adds a key that `MessageUpdates` has no place for.
- **Spindle.** A returned key other than `content` and `metadata` that the hook added or changed makes the return invalid, so the hook fails and `updateMessage` rejects with no change. Storing the update without that key would report a change that never happened. A key that the caller passed and the hook kept as it was is ignored, as it is without hooks. `H9b stores a hook's own id, time, and JSON metadata text, and refuses an id another message holds or an update key it adds` shows both cases.

## The arguments of queueTool

- **Spec.** Threads section 1.2.2, `specification:threads:304b015d`, lists `queueTool(toolName, args)`.
- **Package.** `ThreadState.queueTool` in `@standardagents/spec` 0.45.13 requires `args`, and `UsesConstrainedState.queueTool` and `invokeTool` make it optional.
- **Disagreement.** The package's two types for one method disagree about the second argument.
- **Spindle.** `queueTool` treats missing arguments as `{}` and throws `InvalidArguments` for arguments that are not an object. It throws for a name that resolves to no function tool too, so that nothing waits in the queue that could never run. `Q08 runs a tool queued to an idle thread with no model call asking for it, then the model sees the call and result` shows the call.

## invokeTool at rest

- **Spec.** Threads section 3.2, `specification:threads:a1ac0a36`, says only "Invoke a tool and wait for the result".
- **Package.** The doc comment of `ThreadState.invokeTool` in `@standardagents/spec` 0.45.13 says that a thread that is not executing gets "a minimal execution context for the tool".
- **Disagreement.** The package describes a behavior at rest that the spec text does not require.
- **Spindle.** A hook in an execution invokes a tool in the same flow. On a handle at rest, including an at-rest hook, Spindle recovers a lost execution and claims the thread for the duration of the call. A running thread rejects the claim with `ThreadBusy`. A terminated thread rejects it with `ThreadTerminated`. The tool sees the agent environment, an empty prompt path, and the thread's live history. Work admitted above the claim's pending queue watermark wakes a separate execution after settlement.

## runAgent on a thread

- **Package.** `@standardagents/spec` 0.45.13 declares `ThreadState.runAgent(agentName: string): Promise<void>`. Standard Agent Specification 0.2.0 leaves this method unspecified.
- **Spindle.** The caller resolves the agent in its namespace and awaits durable FIFO admission. Admission starts a background execution on an idle or failed thread. When the entry reaches the head, the execution uses that agent's first prompt side, or its handlers for subsequent messages. The override lasts for the flow. The thread keeps its stored agent. Termination refuses admission.

## The reason of a running thread

- **Spec.** Execution State section 4.1, `specification:threads/execution-state:a46f561c` and `:ce0b6d35`, says that `reason` is `null` while a thread runs and for a thread that never ran.
- **Package.** `ThreadStatus.reason` in `@standardagents/spec` 0.45.13 is optional, `reason?: string | null`.
- **Disagreement.** The package lets a runtime leave the field out where the spec gives it a value.
- **Spindle.** `status()` always returns `reason`, as `null` in those two cases. `R15 reads the run status at rest, inside a run, after success and failure, and from another session` shows it.

## Limits that Spindle sets where the spec allows one

Runtime section 14.2 lets a runtime cap key length, value size, and the number of keys, and asks that each cap be documented with the runtime. Threads section 2.3 says that secret values should be redacted from tool output and logs, and leaves the method to the runtime. This section records the limits of both. It is not a disagreement between the spec and the package.

- **Keys must be well-formed Unicode.** A key that holds a lone UTF-16 surrogate, such as `"\ud800"`, fails `setValue` and `getValue` with `KeyNotWellFormed`. SQLite stores a key as UTF-8, and UTF-8 has no encoding for a lone surrogate. Both drivers write U+FFFD in its place, so the keys `"\ud800"` and `"\ud801"` would read and overwrite each other. `packages/runtime/test/store/contract.test.ts > ThreadStore > key-value store > a key that is not well-formed Unicode fails with KeyNotWellFormed and never aliases another key` shows it.
- **A value may nest at most 1000 levels.** `setValue`, message `metadata` and `attachments`, thread `arguments`, and queue entries fail with `ValueNotJson` when an object or array sits inside more than 1000 others. Without the cap, a deeper value overflowed the stack with a raw `RangeError` at about 5,000 levels on Node and 20,000 on Bun. `packages/runtime/test/store/contract.test.ts > ThreadStore > key-value store > setValue fails with ValueNotJson, not a thrown error, for a getter that throws or a value nested too deep` shows it.
- **Text is stored as well-formed Unicode.** A lone UTF-16 surrogate in a message's text fields, a thread's agent name, or a run status reason is replaced with U+FFFD when the record is written, and the write returns the replaced text. UTF-8 has no encoding for a lone surrogate, so the database could not hold it, and a write that returned the original would disagree with every later read. Key-value keys are stricter and fail, because two replaced keys would collide.
- **A value must be plain JSON data.** An object is accepted when it has no prototype or when its prototype has none itself, which covers an object literal from any JavaScript realm. A `Date`, a `Map`, a class instance, or any object that has a `toJSON` method, its own or inherited, fails with `ValueNotJson`, and so does `NaN`, `Infinity`, a `BigInt`, a function, or `undefined` inside an array. Runtime section 14.1 lets a runtime reject a value that JSON cannot represent. `JSON.stringify` would accept these values and store something different from what the caller passed, so a later read would not return the value that was written. A member whose key is a symbol is left out, as `JSON.stringify` leaves it out.
- **Thread environment values persist in plain text.** Threads section 2.3 (`specification:threads:274ed7a7`) and Tools section 3 (`specification:tools:462ec47b`) recommend encryption when encrypted storage is available. Spindle stores both classifications in the local SQLite `thread_env` table. The host protects that file. Encryption is deferred until Spindle has an external key boundary. The migration and database reopen tests in `packages/runtime/test/store/thread-env.test.ts` exercise the storage format.
- **Classification of definition defaults.** For Threads section 2.3 and `ThreadState.envType` in `@standardagents/spec` 0.45.13, Spindle reports `secret` for every non-thread or unknown name. A definition default declared as `text` can still be displayed and interpolated if no active declaration or provider configuration marks that name secret. A thread row uses its stored classification with the same secret override. An instance value always counts as secret. Scenario S26 and the precedence and classification tests in `packages/runtime/test/execution/thread-env.test.ts` exercise these distinctions.
- **Redaction uses the current registry, not just the current owner.** Threads section 2.3 leaves the redaction method to the runtime. Spindle learns secret values from all registered definitions, including handoff entry defaults classified by the target. Canonical history is not rewritten. If a definition disappears or its credential changes, a later execution can replay the old bytes unless they are still known from another source, such as a durable `thread_env` row. This limit applies even to a thread that never changed owners.
- **Secret classification looks one level into offered prompts.** Threads section 2.3 leaves the redaction method to the runtime, and `docs/design/secrets.md` §1.4 rule 17b records the depth. Spindle reads the declarations of each prompt an active prompt offers, but not of a prompt that an offered prompt offers in turn. Suppose a handoff entry sets `NAME`, the target's prompt declares `NAME` as text, and only a prompt two levels below declares it secret. The value then counts as text until that deeper prompt starts, so it can reach a request or a printed line in plain text before then. Execution start, a handoff, the registry scan, and the CLI before it prints all stop at the same depth.
- **Substring redaction starts at eight Unicode code points.** A stored secret must include at least one non-whitespace character. Spindle replaces its literal and once-JSON-escaped spellings, longest matches first. It also matches a distinct spelling after normalizing CRLF and CR to LF and stripping the ASCII controls and bidirectional formatting characters listed in `docs/design/secrets.md` §2.1 rule 9, provided that spelling also meets the floor. A direct `{ type: 'env', property }` prompt part rejects secret variables at every length. The redactor tests, S26b, and the rule 22 interpolation test exercise these boundaries.
- **Redaction replaces a secret wherever a tool or a hook writes it.** The result text, the error text, `error_data`, the name and description of an attachment, and the content and metadata of a message that a tool or a hook injects or edits each lose every eligible secret as written and JSON-escaped, with a plain replacement over the whole text. Property names are not an exception, so `{"<secret>":true}` is stored as `{"[redacted]":true}`. Two metadata keys that differ only in a secret become one key, and the later value wins. Redaction runs after Spindle joins the error text, the result text, and its own notes into the stored content, so a secret that is a word of a note is removed too. The runtime reads what it needs from a tool result before redaction: the value that `stopToolResponseProperty` names is found even when a secret is part of the property name, and the run outcome reports that value redacted. The fields that the runtime reads back as identifiers keep their values: the tool status, the call id, the tool name, `error_code`, and the path of an attachment. A path is never redacted, so a reference whose path holds a secret is dropped instead, and the stored content gains a note that names it, redacted with the rest. A MIME type that holds a secret becomes `application/octet-stream`, because the client API sends it as `Content-Type` and `[redacted]` is not a media type. A secret in a number or a boolean stays, because redaction changes text only. `S18b reads the stop property before redaction, so a secret inside the property name cannot hide it`, `S26g replaces a secret wherever a tool writes it, in property names and in nested JSON text alike`, `S26h redacts a stored result after Spindle adds its own note, so a secret that is a word of the note is removed`, and `S26i redacts a secret that a tool or a hook writes as a property name, in a result, an injection, and an edit`, and `H22b redacts a write with the secrets that its hooks learned before the write was stored` show it.
- **A message that a tool or a hook writes is tool output.** When a tool or a hook calls `injectMessage` or `updateMessage`, the content and the metadata, its keys included, lose every eligible secret before the message is stored. Redaction runs after the create or update hooks of that write, with every secret the execution knows by then, so a value that a hook learns to be secret while the write is in flight is removed too. The keys `error_code` and `error_data`, under which Spindle stores a tool error, keep their names. The human's messages and the model's responses are stored as written, and a field that a hook changes on them is redacted like tool output. Attachments are the exception on every message. Their names and descriptions are redacted, a MIME type that holds a secret becomes `application/octet-stream`, and a reference whose path holds a secret is dropped, with the content and Spindle's note about it redacted. `S26f redacts the text a tool writes into the thread and keeps what the human and the model wrote` shows it.
- **The model's response is stored as returned.** Its text, reasoning text, reasoning details, and tool calls are not redacted, because the stored arguments are what the model sent and the model request receives a redacted copy. The tool gets the arguments after its schema validates them, so a schema that transforms a value, such as `z.string().trim()`, gives the tool a value that differs from the stored one. `spindle run` redacts each line when it prints it, so a printed line redacts eligible known secrets. `S26c stores the model's reply as returned and runs the tool with the arguments it stored` shows it.
- **A tool call's arguments pass through JavaScript numbers.** The package's chunk type gives a call's arguments as an object, so `openaiCompatible` parses the argument text with `JSON.parse`, and the loop stores that object with `JSON.stringify`. An integer beyond 2 to the power of 53, such as `9007199254740993`, loses precision, so the stored arguments, the value the tool gets, and the next request all hold `9007199254740992`. A tool that needs a large identifier takes it as a string.
- **Direct interpolation enforces classification.** A declared text variable that resolves from the instance environment still fails assembly. Eligible secret literals already present in system text are redacted after all request hooks finish. Scenarios S26d, S26e, H22d, and I6 exercise the difference.
- **A hook call has a time limit.** Hooks section 1.2 asks for a timeout and names none. One hook call may run for 30 seconds. `spindle run --hook-timeout <seconds>` or the `HookTimeout` reference sets another limit. A hook past its limit counts as a failed hook of its type, and Spindle discards what it returns, even when it blocked the thread and returned before the timer fired. Spindle cannot stop user code, but every later call through the hook's ThreadState rejects with `HookExpired`, which says that the hook's time limit passed. The log line says that Spindle cannot undo anything else the hook does. The log line holds the hook's id, its type, and what Spindle did, and never the hook's arguments or the text of its error. `H15 goes on without a hook that does not settle in time and logs only its id, never its error text`, `H15b discards a return that comes after the time limit and refuses later calls from that hook's state`, and `packages/runtime/test/cli/run.test.ts > spindle run > goes on after --hook-timeout and prints the hook's id on standard error without the message` show it.
- **Nested hook writes have a depth limit.** Hooks section 3.4 runs the create hooks for a message that a hook injects, so a `before_create_message` hook that injects runs again for its own message, and nothing in the spec bounds the chain. A write that the loop, a tool, or a caller at rest makes has depth 0, and a write from the ThreadState of a hook that a write of depth d called has depth d + 1. A write deeper than 8 fails with `NestedWriteTooDeep`, which names the hook, and the `NestedWriteLimit` reference sets another limit. `H15c refuses a write nested deeper than the limit and names the hook that made it` shows it.
- **A prefilter_llm_history hook returns messages that provider messages can hold.** The package types `LLMMessage.role` as any string and `content` as a string, null, or any array. A provider request holds the four provider message types, so Spindle checks each returned message against the one its role names. A system message has string content. A user message has string content or content parts of the package's `ContentPart` union. An assistant message has string or null content, tool calls whose arguments are a JSON object or the text of one, and reasoning, with each reasoning detail in the package's `ProviderReasoningDetail` shape. An array with a hole in it is not a list of messages, parts, calls, or details. A tool message has a call id and string content or content parts, also when its `tool_status` is `"error"`, and then the text parts joined by newlines are the error. A message that breaks one of these rules, such as an assistant message whose content is an array with an image, makes the return invalid, and Spindle keeps the array that the hook was given rather than flatten or drop part of it. The final check applies to the resulting provider messages. The hook sees a tool error as a tool message with `tool_status: "error"`, the field that a stored tool message uses, and Spindle reads it back the same way. An error whose result has images reaches the hook as content parts, the error text first and then the images. `H11b sends every field of the array prefilter_llm_history returns that a provider message can hold` and `H12 runs started and done once per call, the success or the failure branch by outcome, and before-store on both` show it.
- **One execution per thread.** Each claim identifies a process by its holder record and process id. Recovery checks that process under the SQLite writer lock. A nonpositive process id or an unregistered holder with the observer's own process id identifies a dead holder. A missing process or holder settles the execution as failed with `execution_lost`. For other process ids a live process or an inconclusive probe keeps the claim. The supervisor polls for external termination and recovery every 250 ms. Elapsed time cannot displace a holder. The operator can use `spindle recover <thread>` to repair a dead holder and add `--force` to displace a frozen process or a reused process id.
- **Callback lifetime.** An abort waits for live callbacks. A hook that already timed out has an expired handle and does not hold the claim. Even an interrupt before the first step settles the claim. Queued work resumes after cleanup. Termination, orderly process exit, and forced recovery end that wait. A tool or hook handle expires when its callback returns, rejects, times out, or is aborted. Each write checks the flow and handle inside its transaction.
- **Call identity.** Messages carry a runtime-owned `flow_id`. A tool result also carries `caller_seq`, the sequence of its caller. Recovery, request assembly, and deletion use this link. A caller with open calls in a running flow cannot be deleted. A stop that prevents a tool from starting stores its error directly and skips `after_tool_call_failure` and `before_store_tool_result`.
- **A lost execution leaves the queue for the next trigger.** Recovery keeps every accepted queue entry and every committed message, and runs nothing again. Each call of the lost run that has no stored result gets an error result with this text. "Spindle lost the execution before it stored a result for this call. It does not know whether the tool ran, and it did not run the tool again." Recovery cannot tell whether a call without a result had started, because the runtime keeps no durable record of dispatch. A run that fails, is aborted, or is terminated closes its open calls the same way, with a text that names the cause. These results go straight to the store without hooks, because the execution that owned the hooks has ended. `a process killed in a tool leaves the response and the first result, an error result for the open call, and the queue` shows it.
- **Queued input is not a message until the drain stores it.** Messages section 1 says that a message is `pending` while it is queued. Spindle keeps queued input in its queue, outside the message list, and the drain stores each entry as a `completed` message in the transaction that removes it from the queue. `getMessages` never lists queued input, and no stored message is `pending`.
- **Queued tools belong to a side.** An executing side records its identity when it queues a tool. For tools queued at rest and older entries without an owner, the first prompt side in A, B order owns the call. If neither is a prompt, the first handler owns it. The drain stores a synthetic caller in the owner's role with `metadata.queued` and a `queued-` call ID. Prompt owners run their tool hooks, attribute the result to their prompt, and take a model step. Handler owners run the agent hooks with agent environment scope, store the caller and result with `prompt: null`, and can park with `handler_idle` without invoking either side.
- **Work queued inside a nested prompt goes to the thread.** Threads section 1.2.2 says `queueMessage` will "Queue a message for delivery on next step" (`specification:threads:b7c8285e`) and lists `queueTool` (`specification:threads:304b015d`), and no page says which history a nested prompt's queued work enters. The queue belongs to the thread and a queued tool belongs to a side. A nested prompt is a tool call, not a side, and `parent_id` scopes its history to its caller. So a message or tool that a tool inside a nested prompt queues waits in the thread's queue, and the top-level loop delivers it after the outer step into the owning side's history at depth 0, never into the sub-prompt's history. `a message a tool queues inside a nested prompt is stored after the outer tool result at depth 0` shows it.
- **Execution turn limit.** When the agent omits `maxSessionTurns`, Spindle caps each execution at `turnCap` completed turns (default 1000). Prompt and handler turns each count once. At the cap, the run settles idle with `max_total_turns` and preserves the session count and queued entries.
- **Direct tool completion.** A minimal execution settles idle with the runtime reason `direct_tool` when the invoked tool returns a result, including an error result. It adds zero steps and zero session turns.
- **Handler failure.** A handler that throws consumes its inbound message and counts as a completed turn. The run records the runtime-origin error, continues through remaining peer messages and queued work, and settles failed with `handler_error` if its final handler invocation failed. The session stays open and retains its turn count.
- **Queued work.** Admission reads tool arguments into plain data and refuses a secret known to the calling handle in any key or string value. It redacts queued attachment names and descriptions. The drain keeps an unreadable entry with its original sequence and payload, marks it `failed_delivery`, and continues with pending entries. At the step cap, work that would otherwise extend the execution stays queued for the next trigger and the run settles with `max_total_steps`. With an empty queue, ordinary stop precedence applies. The human's message through `send` is stored as written.
- **queueMessage stores a new file with its queue entry.** Threads section 1.2.2 says `queueMessage` queues a message for delivery on the next step (`specification:threads:b7c8285e`), and the package's `QueueMessageInput.attachments` holds new files and references. Spindle decodes each new file when `queueMessage` is called and writes it at `/attachments/<uuid>` in the transaction that inserts the queue entry. The entry holds only references. Data that is not valid base64 rejects the call, and nothing is written. A queued message that is never delivered leaves its file in the thread. `packages/runtime/test/execution/new-attachments.test.ts > New file attachments > rule 23: queueMessage commits files with the queue row, delivers references, and rejects invalid data atomically` shows it.
- **injectMessage starts nothing.** Runtime section 2 calls a new message a trigger. Spindle reads a message from the human side, delivered through `send`, `spindle send`, or `spindle run`, as that trigger. `injectMessage` writes history without starting an execution. After termination only an external handle made after termination can inject. Updates, deletes, and key-value writes are refused. Older handles can repeat termination and read the thread. Their other writes are refused.
- **A waiting sender runs its own message.** When the run that a sender queued behind stops or fails and leaves the sender's message queued, the sender claims the thread and runs it, because the message is the sender's own request. After a lost run, the waiting command reports when its message is still queued for the next run. `queueMessage` does not wait, so its entry waits for the next trigger after a stop or a failure.
- **An image part holds 1 byte to 5 MiB, and one request holds at most 20 MiB of images.** Runtime section 4 and Prompts section 7 name no size, and an endpoint refuses an empty or oversized image on every request until its message ages out of `recentImageThreshold`. A file outside that range keeps its description. Newest first, an image joins the request while the images sent hold at most 20 MiB, and every older reference keeps its description. `packages/runtime/test/execution/image-context.test.ts > Images in requests > rule 26: invalid references, unsupported records and out-of-range sizes keep their descriptions`, `... > rule 26: the newest five four-MiB images share the twenty-MiB request budget`, and `... > rule 26: six references to one four-MiB image count each image sent toward the budget` show it.
- **A file is stored in chunks of 1 MiB.** The File System page says large files are chunked and names no threshold, and the package's comment on `writeFile` says files over 1.75 MB are chunked. Spindle stores every file as 1 MiB chunks in SQLite, with the rest in the last one, and `readFileStream` yields one `FileChunk` per stored chunk, so a file under 1 MiB yields one chunk. `packages/runtime/test/execution/thread-files.test.ts > Thread file streams at rest > rule 10: five MiB arrive in five ordered chunks with exact bytes` shows it.
- **One transaction writes at most 256 MiB of new file bytes.** A write holds SQLite's write lock for its whole transaction, and 256 MiB takes about a second to write (`docs/design/thread-files.md` section 1). `writeFile` refuses a larger file before it takes the lock, and writes nothing. `packages/runtime/test/store/files.test.ts > Thread file lock boundaries > storage rule 1 (256 MiB limit): an oversized write is refused before taking the write lock` shows it.

## Optional tool deadlines

Standard Agent Specification 0.2.0 defines no tool deadline. Spindle adds an operator setting on `run`, `send` and `chat`. A top-level tool call has no timer by default. Nested hooks and tools inherit the earlier of their parent’s monotonic deadline and their own configured deadline. Queued work starts with a fresh budget. `--tool-timeout 60` sets a general limit in seconds, and `--tool-timeout lookup=10` overrides it for the tool listed as `lookup`. An expired call gives the ordinary failure hooks a timeout error. Its thread handle expires, the execution stops waiting for it, and the run continues. Tools section 8 reserves annotations for information that leaves execution and results unchanged.

## Identifying effects and hooks made by their definition helpers

- **Spec.** Effects §1.2 requires the default export to be made by `defineEffect` (`specification:effects:b7593fb4`). Hooks §1.2 requires `defineHook`, a recognized hook position, and a unique snake_case id (`specification:hooks:f3dc7790`, `specification:hooks:ebcb97e7`).
- **Package.** In `@standardagents/spec` 0.45.13, `defineEffect` returns a tuple and `defineHook` returns an object containing `hook`, `id`, and `execute`.
- **Disagreement.** Both helpers return unbranded values. A loader cannot distinguish an author-written equivalent from a helper's return value.
- **Spindle.** The loader validates the observable export. The malformed-effect, invalid-hook and duplicate-name cases in `packages/runtime/test/registry/validate.test.ts` exercise those checks.

## User-value reads through a thread without a user

- **Spec.** Threads §2 and §7 describe `user()` and the thread key-value store. They do not describe an account key-value API on the thread. Users §1 makes user capabilities unavailable on a user-less thread.
- **Package.** `ThreadState` in `@standardagents/spec` 0.45.13 additionally declares `getUserValue`, `listUserValues`, and `setUserValue`.
- **Disagreement.** The package specifies a null lookup and an empty list on a user-less thread, even though the spec does not define these two reads.
- **Spindle.** `user()` resolves to null. The package-only user-value operations reject pending the Users milestone. The `ThreadState` member test checks the signatures' names, and the empty-root-thread test checks `user()`.

## Packed invocation dependencies

Packaging §1 assigns dependency inclusion to the packer. Under the Visibility Rules, packed code can reference its own definitions and another package's entry agents. Spindle rejects a packed agent whose handler is missing and a packed tool whose `uses` target cannot resolve within that visibility.

## Session bindings and invalid arguments

Agents §3–4 and Runtime §5–6 specify ordered calls and terminal binding precedence. Tools §9 requires argument validation and a stored tool error. The specification leaves open whether a schema error suppresses a lifecycle binding. Spindle matches a complete call to an offered tool by name, including when its Zod schema rejects the arguments. The tool body is skipped and its error result is persisted. Malformed JSON and siblings skipped after a handoff produce no lifecycle action. An earlier terminal binding prevents a later handoff from transferring ownership, while ordinary sibling calls finish before stop evaluation.

## An agent's session turn limit

Agents section 2 types `maxSessionTurns` as an optional number.
`validateAgentDefinition` in `@standardagents/spec` 0.45.13 also accepts null.
Spindle follows the spec text. An agent can omit the limit, and an explicit null is a validation error.

## What starts an execution when a message is added

- **Spec.** Runtime section 2 lists "User message: A new message is injected into the thread" among the triggers of an execution (`infrastructure:runtime:6e443a4c`). Messages section 3 says `injectMessage()` "creates a persisted conversation message", and its conformance table says a message injected at rest "is available through thread message APIs before the next execution starts". Messages section 4 says of `queueMessage()` that "if the thread is idle, queueing forces a new turn".
- **Ambiguity.** The trigger row uses the word "injected" and does not name `injectMessage()`, while the rows beside it name their call. It can be read as a user's message arriving, or as a call to `injectMessage()` with a user role.
- **Spindle.** It reads the row as a user's message arriving. A send starts an execution on an idle thread. `injectMessage()` stores its message, runs the create hooks, and starts no execution, at rest and during a run. `queueMessage()` is the call that adds a message and starts a run. Spindle adds no option to `injectMessage()` for this, because an agent that relied on one would run on another runtime without the run starting. The operator decided this on 2026-11-27. `M2 runs the agent's create hooks for a message injected at rest and makes it readable before any run` shows the injection, and issue #31 holds the question of reporting the wording.

## M2b-2 prompt assembly and message ownership

- Hooks section 3.3 gives the provider the history returned by `prefilter_llm_history`. Decision 2 applies eligible-secret redaction to that history and the leading system prompt after the last request hook. Canonical human and assistant rows retain their original content. Call identities and binary payloads retain their provider meaning.
- The Hooks introduction describes hook failures as nonfatal. Decision 4 refuses dispatch when the resulting provider history contains an incomplete or invalid tool group. The top-level execution settles with `fatal_error`.
- Hooks section 4.1 prescribes insertion of the returned message. Decision 3 reserves `parent_id` and `depth` for the runtime. Omitted fields retain the draft values. A conflicting return is discarded on essential writes and vetoes an injection. Only declared attachment reference fields reach storage.
- Prompts use the package's existing `{ type: "env", property }` part for validated thread arguments. Side A validates creation input when backed by a prompt with a required schema. Rendering validates the original JSON again and interpolates sanitized top-level output fields across includes. Secret names remain barred.

## Prompt tools

- Prompts §2 lists `ZodSchema` for `requiredSchema`. The public signature in `@standardagents/spec` 0.45.13 constrains it to `ToolArgs`, a root Zod object. Spindle validates that public shape and generates the provider signature from its input schema.
- Spindle limits prompt nesting to eight levels by default. The outer prompt is at depth zero. A call past the configured `MaxPromptDepth` returns an error result to its caller.
- `initAttachmentsProperty` resolves each path through the thread's file system, and the reference comes from the file's record. A missing path or a directory makes the outer call an error result that names the path, and a handoff entry that names one refuses the handoff, so the thread keeps its owner. The M2b fallback that made an `application/octet-stream` reference for an unknown path is gone. `packages/runtime/test/execution/prompt-tools.test.ts > Prompt tools and requiredSchema (M2b-3) > rule 24: a missing or directory initAttachmentsProperty makes the outer prompt call an error naming the path` shows it.
- A model or queued invocation has a persisted caller, and its function tools can invoke a prompt using that caller as the parent. An invocation originating from a hook or an at-rest handle lacks this parent, even through a function tool. Spindle returns a caller diagnostic. Follow-up: define a durable caller representation for these direct invocations.

## Handoff entry env across executions

- **Spec.** Prompts section 1.2 types a `tools` entry as `PromptToolConfig`, whose `env` supplies values to the tool it names (`specification:prompts:59cc8ad5`). Agents section 5 says a handoff "transfers control of the *same thread* to the target agent, preserving history" (`specification:agents:5585bfa6`).
- **Ambiguity.** The spec does not say whether an entry's `env` still applies after the handoff, in a later execution of the target, or whether a later edit to the entry reaches an open thread.
- **Spindle.** A handoff through an entry with `env` stores a reference to that entry on the thread (`threads.handoff_entry`), never its values. Every later run of the target re-reads the entry's `env` from the current definition, so an edit applies to open threads, including non-secret routing values. If the prompt or its entry is removed, or the entry no longer names the thread's owner, the next run fails with `fatal_error` and "Thread <id> was handed off by <prompt>'s entry for <tool>, which no longer exists". The operator chose this binding on 2026-11-29. `packages/runtime/test/execution/handoff-entry-ref.test.ts` shows it.

## moveFile and renameFile

- **Spec.** The File System page, section 5, describes `moveFile` and `renameFile` (`specification:threads/filesystem:d68feaee`, `specification:threads/filesystem:8d80337e`). Threads section 1.2.2 lists twelve file methods and leaves both out of its method table and its `ThreadState` listing.
- **Package.** `ThreadState.moveFile` and `ThreadState.renameFile` in `@standardagents/spec` 0.45.13.
- **Disagreement.** Two pages of the spec disagree on the file methods of a thread. The package declares both.
- **Spindle.** It implements both, as the File System page and the package describe them. `packages/runtime/test/execution/thread-files.test.ts > Thread file mutations at rest > rules 13, 14: move and rename a subtree, creating parents and returning the new root record` shows it.

## The storage of a file

- **Spec.** File System section 9.4 makes `readFileStream` return `null` for a file whose `storage` names an external system (`specification:threads/filesystem:a77524c1`). Section 1 calls `storage` an implementation-defined identifier.
- **Package.** `FileRecord.storage` in `@standardagents/spec` 0.45.13 is a `string`.
- **Disagreement.** None. The point is what Spindle chose where the spec leaves the identifier open.
- **Spindle.** Every file lives in the thread's SQLite database, so `storage` is `"sqlite"` for every record and the external-storage rule never applies. The ledger marks `specification:threads/filesystem:a77524c1` not testable. `packages/runtime/test/execution/thread-files.test.ts > Thread files at rest > rules 1–6: creation, replacement, metadata, missing parents and directory collisions` shows the value.

## getFileThumbnail

- **Spec.** File System section 8 shows `getFileThumbnail(path)` and says nothing about how a thumbnail is made.
- **Package.** `ThreadState.getFileThumbnail` in `@standardagents/spec` 0.45.13 returns `Promise<ArrayBuffer | null>`, and its comment documents `null` as "not available".
- **Disagreement.** None. The spec leaves the thumbnail open.
- **Spindle.** It returns `null` for every path, because Spindle has no image decoder. The client API's upload carries a client-made thumbnail, so M5 can store and return that. `packages/runtime/test/execution/thread-files.test.ts > Thread file searches at rest > rules 17, 18: stats total actual bytes and exclude the root; stored images have no thumbnail` shows it.

## The glob dialect of findFiles

- **Spec.** File System section 6 shows `findFiles('**/*.json')` and defines no glob syntax.
- **Package.** `ThreadState.findFiles(pattern: string)` in `@standardagents/spec` 0.45.13 says "glob pattern" and nothing more.
- **Disagreement.** The spec and the package leave the dialect open, and Node's and Bun's `path.matchesGlob` disagree on whether `*` matches a name that starts with a dot.
- **Spindle.** Its own matcher in `packages/runtime/src/store/file-path.ts` reads `*` and `?` within one segment, `**` across segments, `[...]` and `[!...]` as in a shell, with the POSIX classes `alpha`, `digit`, `alnum`, `upper`, `lower`, `space`, `punct`, and `xdigit` inside brackets, and `{a,b}` as alternatives. As in a shell, a brace without a top-level comma or without a closing brace is literal. A leading `/` is optional, and `*` matches a name that starts with a dot. `findFiles` returns files only, sorted by path. `packages/runtime/test/execution/thread-files.test.ts > Thread file searches at rest > rule 15: glob wildcards, brackets and alternatives match sorted file paths, including dotfiles`, `... > rule 15: braces without a top-level comma and unclosed braces are literal`, and `... > rule 15: shell bracket expressions recognize POSIX character classes` show it.

## writeFile data that is an ArrayBuffer view

- **Spec.** File System section 2 writes a string and an `imageBuffer`. Threads section 1.2.2 lists `writeFile(path, data, mimeType, options?)`.
- **Package.** `ThreadState.writeFile` in `@standardagents/spec` 0.45.13 types `data` as `ArrayBuffer | string`.
- **Disagreement.** The package names only `ArrayBuffer` and string, and the spec's example leaves the buffer's type open.
- **Spindle.** It also accepts any `ArrayBuffer` view, such as a `Uint8Array` slice or a `DataView`, and stores the bytes the view covers. It copies the bytes before it returns its promise, so a caller that reuses its buffer cannot change what is stored. `packages/runtime/test/execution/thread-files.test.ts > Thread files at rest > rules 1, 7; failure 7: copy ArrayBuffer, typed array slices and DataView before returning a promise` shows it.

## Where a new attachment is stored

- **Spec.** Hooks section 6.3 says a tool returns either a new `ToolAttachment`, "binary data to store", or an `AttachmentRef` (`specification:hooks:8e371f2b`). Messages section 1.2 says an attachment is a file in the thread's file system (`specification:threads/messages:fabe486e`). Neither page names a path.
- **Package.** The doc comment of `ToolResult.attachments` in `@standardagents/spec` 0.45.13 says "Implementations MUST store new attachments under /attachments/ directory."
- **Disagreement.** None. The path comes from the package's documentation only.
- **Spindle.** It stores each new file at `/attachments/<uuid>`. The path never holds the attachment's name, because a name can hold a secret and a path is not redacted. The file record's `name` is the UUID, and the message's reference keeps the redacted name. `packages/runtime/test/execution/new-attachments.test.ts > New file attachments > rule 19; failure 11: the secret name never reaches any message or file column` shows it.

## File facts of a new attachment after before_create_message

- **Spec.** Hooks section 4.1 says `before_create_message` may return a changed message, and the store keeps what it returns.
- **Package.** `AttachmentRef` in `@standardagents/spec` 0.45.13 carries `id`, `size`, `mimeType`, `width`, and `height` beside `name` and `description`.
- **Disagreement.** The spec lets a hook rewrite every field of a reference, and a reference to a file the runtime is about to write could then disagree with that file.
- **Spindle.** For a reference whose path names a new file of the same result, it rewrites `id`, `size`, `mimeType`, `width`, and `height` from the bytes after the hook runs, and keeps the hook's `name` and `description`. A new file that no final reference names is not written. `packages/runtime/test/execution/new-attachments.test.ts > New file attachments > rule 20; failure 9: only final paths select pending files; bytes own the facts, the hook owns the label` shows it.

## Images in a request

- **Spec.** Runtime section 4 says "When supported by the model, attachments remain multimodal content" (`infrastructure:runtime:a3bd2fbf`). Prompts section 7 keeps images in the most recent `recentImageThreshold` messages as full image content and replaces older images with text descriptions (`specification:prompts:49f402d9`, `specification:prompts:aac9da80`). Providers section 3.2 lets a tool result's content be `ContentPart[]`, images included.
- **Package.** `ProviderAssistantMessage.content` in `@standardagents/spec` 0.45.13 is `string | null`, and `ProviderToolResultContent` allows `ContentPart[]`.
- **Disagreement.** The spec keeps every attachment multimodal, but the package gives an assistant message no content parts, so an attachment on a message in the assistant perspective cannot become an image part. The spec and the package let a tool result hold image parts, and chat completions endpoints take images only in a `user` message.
- **Spindle.** Only a PNG, JPEG, GIF, or WebP file, by the type in its file record, becomes an image part, and every other attachment keeps its text description. A message in the user perspective and a tool result get their text, the description of each attachment, and then their image parts. A message in the assistant perspective keeps its text and descriptions, so the ledger keeps `infrastructure:runtime:a3bd2fbf` and `specification:prompts:49f402d9` partial (operator choice 5 in `docs/design/thread-files.md`). After the last request hook, the image parts of each run of tool results move into one `user` message right after the run, each result's images after the label `[Images from tool call <id> (<name>)]`, so no tool message holds an image part and every provider receives only the package's types. The payload of a data URL is never searched for a secret, and only its header is redacted. `packages/runtime/test/execution/image-context.test.ts > Images in requests > rule 28: the same side A attachment is text to A and a user image to B`, `... > rule 29: sibling results precede their image, the injected note and the next image group`, and `... > rule 29: error images keep the provider error envelope without hooks` show it.

## A child's status and its working label

- **Spec.** Threads section 9 types `SubagentRegistryEntry.status` as a string, and section 9.3 shows `stopSession({ status: 'waiting for clarification' })` reading back as that label. Subagents section 4.2 lists `running`, `idle`, `failed`, `awaiting_human`, `terminated`, or custom text, and section 5 asks `subagents` for "status, working-status text" (`specification:subagents:d5c2f061`).
- **Package.** `SubagentRegistryEntry.status` in `@standardagents/spec` 0.45.13 is one string, documented as a lifecycle state or custom text. The type has no separate field for the label.
- **Disagreement.** One string cannot hold both a lifecycle state that needs attention and a label that a child set. Neither text says which wins.
- **Spindle.** `status` shows the label over `running` and `idle`, and never over `terminated`, `failed`, or `awaiting_human`, so a label never hides a state that needs attention. Every registry entry, in `ThreadState.children` and in the `subagents` result, also carries `statusText`, the raw label or `null` (design note section 1 and section 16 item 1). `packages/runtime/test/store/subagents.test.ts > section 1 lifecycle precedence preserves the raw label over idle, running, parked, failed and terminated states` shows it.

## ThreadState.children is a snapshot

- **Spec.** Threads section 1.2.1 lists `children` as the child subagent registry (`SubagentRegistryEntry[]`, readonly).
- **Package.** `ThreadState.children` in `@standardagents/spec` 0.45.13 is a property, not a method.
- **Disagreement.** The registry changes while a handle lives, and a property cannot query the store on every access.
- **Spindle.** `children` is the registry read once per handle, on its first access. A tool that creates a child after that read sees it only through a handle built later, such as the next tool call's state, `getParentThread()` from the child, or `subagents` through `invokeTool` (design note rule 25 and section 16 item 7). `packages/runtime/test/execution/thread-state-tree.test.ts > rule 25 children stays a snapshot across a tool's create and a later handle sees every registry field` shows it.

## Arguments of a child after a handoff

- **Spec.** Threads section 6.1 says a subagent thread restores the creation-time `subagent_create.arguments` into `ThreadState.arguments` on every run (`specification:threads:ef0531e9`). Agents section 5 makes a handoff transfer the same thread to its target agent, and Threads section 6.1 calls `arguments` the object supplied when the thread was created or invoked (`specification:threads:e6e64d26`), which for a handoff is the handoff tool call's arguments.
- **Package.** `ThreadState.arguments` in `@standardagents/spec` 0.45.13 is one `Record<string, unknown>`.
- **Disagreement.** A handoff inside a child gives the thread new invocation arguments, and the spec also says the child's arguments are its creation arguments for its whole life. One object cannot be both.
- **Spindle.** On a child, `ThreadState.arguments` is always the creation arguments, through every run and every handle. A handoff writes its own arguments to the thread's invocation arguments, which the target's `requiredSchema` validates alone. Both sides and every included prompt render the creation keys over the validated invocation keys, so creation keys win (design note rules 29 and 30, section 16 item 8). `packages/runtime/test/execution/thread-state-tree.test.ts > rules 29 and 30 preserve creation arguments across a compatible handoff and render creation keys ahead of handoff keys` shows it.

## A child's creation arguments lose the parent's secrets

- **Spec.** Threads section 6.1 says a subagent thread restores the creation-time `subagent_create.arguments` object into `ThreadState.arguments` on every run (`specification:threads:ef0531e9`), and Subagents section 5.1 makes those arguments available to the child's prompts. Threads section 2.3 says secret values should be redacted from tool output and logs.
- **Package.** `ThreadState.arguments` and `SubagentRegistryEntry.initialArguments` in `@standardagents/spec` 0.45.13 are plain objects.
- **Disagreement.** The arguments are what the parent's model or code sent, and they can hold a value the parent knows as secret. Restored as sent, that value would be stored in the child's thread and interpolated into the child's requests, so it would reach the child's provider in plain text.
- **Spindle.** A create redacts the arguments with the parent's secrets before it writes anything to the child, so `creation_arguments`, `threads.arguments`, the first message, and `thread_name` all hold `[redacted]` where a secret was. The child, its prompts, `initialArguments`, and `ThreadState.arguments` see the redacted object. Validation against the child's side A `requiredSchema` reads the redacted object, and the create stores the schema's output redacted again, so a key the schema drops is not stored. This is the downward counterpart of design note rule 43, which redacts text leaving a child with the child's secrets. `packages/runtime/test/execution/subagent-tools.test.ts > rule 17 and secrets section 2.1 a create writes the child only values redacted with the parent's secrets` shows it.

## The error code of a create past maxInstances

- **Spec.** Subagents section 1 says a create past `maxInstances` SHOULD return a tool error explaining the cap and suggesting messaging an existing instance (`specification:subagents:fe1c0e17`), and Runtime section 7.2 asks for actionable guidance (`infrastructure:runtime:b987b6e8`). Neither names an error code.
- **Package.** `ToolResult.error_code` in `@standardagents/spec` 0.45.13 is a free string.
- **Disagreement.** None. The code is a Spindle addition, as `subagent_arguments_required` is the spec's own.
- **Spindle.** The refused create returns `error_code` `subagent_max_instances` and `error_data` `{ maxInstances, references }`, and its text names the cap, the live references, and `subagent_message` (design note rule 15, section 16 item 10). `packages/runtime/test/execution/subagent-tools.test.ts > rule 15 refuses a second sibling create past maxInstances and accepts a replacement after termination` shows it.

## A hook's values for the projected subagent fields

- **Spec.** Hooks section 4.1 says the message that `before_create_message` returns MUST be used for insertion (`specification:hooks:41d77a88`). Messages section 1 lists `subagent_id` and eight more `subagent_*` fields that describe the child a message came from.
- **Package.** `Message` in `@standardagents/spec` 0.45.13 carries all nine fields.
- **Disagreement.** The eight fields beside `subagent_id` describe the registry row that `subagent_id` names. A stored copy could disagree with the registry, and a hook could write a child's status or name that no child has.
- **Spindle.** The store keeps a hook's `subagent_id` only when it is null or names a child of the thread written to, and fails the hook otherwise, as it fails a taken message id. It ignores a hook's values for the other eight fields, and every message a caller or a hook receives has them filled from the registry row as of that read: a read, the message a write returns, and an execution's cached history, which holds messages as stored and projects each read (design note rule 24, brief answer 12). `packages/runtime/test/execution/subagent-tools.test.ts > rule 24 a hook may name only a direct child and its eight projected fields always come from the registry` and `packages/runtime/test/execution/thread-state-tree.test.ts > rule 24 every message a caller or a hook receives carries the projection as of that read` show it.

## A relayed handle starts no work on the other thread

- **Spec.** Threads section 1.2 calls `ThreadState` "the unified interface for all thread operations", and section 9 returns one from `getChildThread` and `getParentThread` (`infrastructure:runtime:fc8cb7d6`). Subagents section 6.4 lets an `explicit` child deliver its results through another channel, and names the parent's key-value store as one. Hooks section 1.1 gives `after_subagent_created` the purpose "Track or initialize child relationships" (`specification:hooks:118d0ec4`).
- **Package.** `ThreadState` in `@standardagents/spec` 0.45.13 declares every method on every handle, and `getChildThread` and `getParentThread` return `Promise<ThreadState | null>`.
- **Disagreement.** None between the two. Both imply that a handle on another thread offers every operation, and Spindle offers fewer in this version.
- **Spindle.** A handle from `getChildThread`, `getParentThread`, or `after_subagent_created` keeps every read, `queueMessage`, `queueTool`, `terminate`, and `setValue`. It refuses `invokeTool`, the lifecycle tools included, `injectMessage`, `updateMessage`, `deleteMessage`, `setEnv`, every file write, and `runAgent`, each with `RelayedHandleUnsupported` and `code: "relayed_handle_unsupported"`, and it refuses `stopSession` and `notifyParent` as before. So forwarding to a child with `queueMessage` works, and so does the key-value pattern of Subagents section 6.4, through `setValue` on the parent's handle, except that a value holding a secret of the writer is refused with `SecretInValue`. An `after_subagent_created` hook can track a child, set its values, and queue its messages and tools, but it cannot seed the child's history or files (design note section 6a, rules C1, C13, and C17, and section 16 item 11). `packages/runtime/test/execution/relayed-handles.test.ts > rules C1 and C13 a relayed injectMessage rejects with relayed_handle_unsupported and writes nothing`, the test of each other refused method beside it, and `packages/runtime/test/execution/relayed-handles.test.ts > rules C7 and C17 a relayed setValue refuses a secret of the source and is fenced on its chain` show it.

## A definition that a thread loads is the registry's

- **Spec.** Threads section 1.2.2 lists `loadModel`, `loadPrompt`, and `loadAgent`, which load a definition. Threads section 11.2 says an implementation MUST NOT expose internal state management. Neither says whether a loaded definition is a copy, or whether a lookup of another thread may read a definition's accessors.
- **Package.** `loadModel`, `loadPrompt`, and `loadAgent` in `@standardagents/spec` 0.45.13 return `Promise<T>`, and `T` defaults to `unknown`.
- **Disagreement.** None between the two. Section 11.2 could be read to forbid returning the object the registry runs, so this entry records the reading Spindle takes.
- **Spindle.** A definition is the project's own code, as its module's top level is. Each loader returns the registry's definition as loaded, so a tool that changes it changes what later runs in the process read. `getChildThread` and `getParentThread` classify the target from its definitions as loaded, so a getter in one may run, with no deadline, during a lookup. No schema is converted on a lookup (design note section 6a, "Known limit: definitions are module code"). `packages/runtime/test/execution/narrow-recheck.test.ts > regression 3 rule C1 a schema loaded through a handle keeps its description in z.toJSONSchema` shows it.

## What a child's close and failed start send its parent

- **Spec.** Subagents section 6.2 gives the message an `implicit` parent receives when a child's session ends through `sessionStop`, and says `sessionFail` "similarly delivers a failure message". It names no message for a session that ends on a step error, a fatal error, a lost run, or `maxSessionTurns`, or for a child that fails to start. Runtime section 8.3 says `state.stopSession()` should be treated "as a successful terminal child run for blocking and non-blocking subagent lifecycle handling" (`infrastructure:runtime:1a18a5ea`).
- **Package.** `StopSessionOptions.result` in `@standardagents/spec` 0.45.13 is documented as "Result text returned to a blocking parent/subagent caller. This does not send a parent message by itself."
- **Disagreement.** The package says `result` alone sends no parent message, and the spec text says a non-blocking parent handles `stopSession` as a successful close, which for `sessionStop` queues the result message. The spec is silent on the other closes and on a failed start.
- **Spindle.** Under `implicit`, a step error, a fatal error, and a lost run queue `Subagent (reference: <uuid>) failed:`, a blank line, and the error text. A lost run's text is the fixed `Spindle lost the child's run before it settled, so it does not know the outcome.`, because its live set died with its process (design note section 18, finding 10). A limit close queues `Subagent (reference: <uuid>) reached its turn limit without returning a result.`, followed by a blank line, `Last reply:`, and the last reply that side A's own prompt wrote in the closing run, which the run records as it stores the reply, and only while that message still holds the text side A wrote. Text that another side or a tool injected in side A's role, or wrote over side A's reply, is never quoted, and a handler-backed side A has no recorded reply (review finding 6). `stopSession({ result })` queues the `sessionStop` message with the result, following Runtime section 8.3 over the package's documentation, and its `notifyParent` is queued first in either mode. A child whose start fails queues `Subagent (reference: <uuid>) failed to start:`, a blank line, and the error text. `explicit` queues none of these (design note rule 38, section 16 item 9). `packages/runtime/test/execution/subagent-delivery.test.ts > rules 5 and 38 a bound failure, a provider error and invalid stored history each deliver a failure`, `> rules 5 and 38 the turn limit quotes only the closing flow's own nonempty side A reply, preserving NUL`, `> rule 38 a nonblocking handler child delivers the result of stopSession`, and `> decision 7 each failed start reports once under implicit, clears the parent's mark and stays silent under explicit` show it.

## ThreadState.children can throw StoreBusy

- **Spec.** Threads section 1 lists `children` as the registry of the thread's child instances. Threads section 11.3 says methods SHOULD NOT throw on missing optional data.
- **Package.** `ThreadState.children` in `@standardagents/spec` 0.45.13 is a `readonly` property of type `SubagentRegistryEntry[]`, so a read cannot wait.
- **Disagreement.** None between the two. A property cannot wait for a connection that another transaction in the process holds, and an empty or stale array would let code that reads `children` to decide whether to create a child create a duplicate.
- **Spindle.** The first read of `children` on a handle that would wait for the connection throws `StoreBusy`, with `code: "store_busy"` and `member: "children"`, and caches nothing, so a read after an await gets the registry. A handle that already read `children` keeps returning its snapshot (design note rule 25, brief answer 1). `packages/runtime/test/execution/thread-state-tree.test.ts > rules 25 and C14 uncached local and relayed children throw StoreBusy under contention and retry without orphan reads` shows it.

## A root accepts an empty notifyParent and setStatus

- **Spec.** Threads section 9.3 says that if a child has no parent thread, `notifyParent()` does not queue anything externally, and that `setStatus()` becomes a no-op when there is no parent registry entry.
- **Package.** `notifyParent` and `setStatus` in `@standardagents/spec` 0.45.13 are documented `@throws If content is empty` and `@throws If status is empty`.
- **Disagreement.** On a thread with no parent, the spec makes both calls no-ops, and the package says an empty value throws.
- **Spindle.** On a child, `notifyParent("")`, `setStatus("")`, and the same empty values as `stopSession`'s `notifyParent` and `status` options reject with `InvalidArguments`. On a root, any string resolves and writes nothing, the empty one included, and a value that is not a string rejects (design note rules 40 and 41, brief answer 2). `packages/runtime/test/execution/subagent-escalation.test.ts > rule 40 rejects invalid child notifications and accepts root strings without a write` and `> rule 42 rejects empty child escalation options, accepts an empty result and accepts empty root notification` show it.

## A limit message can repeat a secret that rotated before the closing run

- **Spec.** Threads section 2.3 says secret values should be redacted from output, and Subagents section 6 sends a child's text to its parent.
- **Package.** No type in `@standardagents/spec` 0.45.13 describes the limit message.
- **Disagreement.** None between the two. This entry records a known limit of Spindle's redaction.
- **Spindle.** A limit close quotes only a reply that the closing run's own side A prompt wrote, redacted with that run's live set at the commit, and never a reply of an earlier run, whose secrets a later run may no longer know (review R1). A value that rotated before the closing run started is still not caught if the closing model repeats it, because the model can read it in the child's history and the closing run's set no longer holds it. The parent's model then receives it. A relayed handle may already read the child's stored messages, which hold the same text, so the limit message adds no new reader of the thread's data, only the parent's model context (brief decision R2). `packages/runtime/test/execution/subagent-secrets.test.ts > rule 43 a second process reaching the cap omits a prior process's reply after its secret rotates` shows the part the rule catches.
