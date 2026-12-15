import type { AgentDefinition, AttachmentRef, SubpromptConfig } from "@standardagents/spec"
import { Duration, Effect, Result } from "effect"
import { validatedArguments } from "#runtime/execution/arguments.ts"
import { renderSystemPrompt } from "#runtime/execution/assemble.ts"
import { declareFor, within } from "#runtime/execution/call-context.ts"
import { Callback } from "#runtime/execution/callback.ts"
import { newSecrets } from "#runtime/execution/env.ts"
import { agentHooks, turnHooks } from "#runtime/execution/hooks.ts"
import { preflightModels } from "#runtime/execution/model-preflight.ts"
import { preflightParentHooks } from "#runtime/execution/parent-hooks.ts"
import { prepareSides, promptSecrets } from "#runtime/execution/prepare-sides.ts"
import { handoffToolProblem } from "#runtime/execution/provider-tools.ts"
import { redactor } from "#runtime/execution/redact.ts"
import { contextOrigin, toolFailure } from "#runtime/execution/tools.ts"
import type { ToolContext, ToolOutcome } from "#runtime/execution/tools.ts"
import { handoffFromThread, SetupError } from "#runtime/execution/turn.ts"
import type { Loaded, ToolEntry } from "#runtime/execution/turn.ts"
import { providerConfig } from "#runtime/providers/config.ts"
import { toFilePath } from "#runtime/store/file-path.ts"
import { FileStore } from "#runtime/store/FileStore.ts"
import { toJson } from "#runtime/store/json.ts"
import { FileRefused } from "#runtime/store/model.ts"
import type { WriteOrigin } from "#runtime/store/model.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"

// Rule 24: each path that initAttachmentsProperty names resolves through the store, and its reference comes from the
// file's record. A missing path or a directory refuses the call by its path.
export const attachmentRefs = Effect.fnUntraced(function* (
  threadId: string,
  origin: WriteOrigin,
  entry: SubpromptConfig | undefined,
  input: Readonly<Record<string, unknown>>,
) {
  const refs: AttachmentRef[] = []
  if (entry?.initAttachmentsProperty === undefined) {
    return refs
  }
  const value = input[entry.initAttachmentsProperty]
  const files = yield* FileStore
  for (const path of Array.isArray(value) ? value : [value]) {
    if (typeof path !== "string" || path === "") {
      continue
    }
    const parsed = toFilePath(path)
    if (Result.isFailure(parsed)) {
      return yield* new FileRefused({ path, reason: "is not a well-formed file path" })
    }
    refs.push(yield* files.attachmentRef(threadId, parsed.success, origin))
  }
  return refs
})

export const executeHandoff = Effect.fn("executeHandoff")(function* (
  context: ToolContext,
  target: Loaded<AgentDefinition>,
  entry: ToolEntry | undefined,
  input: unknown,
  onExecute?: () => void,
) {
  const run = context.execution
  if (run.waitingOn !== undefined) {
    return undefined
  }
  const problem = yield* handoffFromThread(context.thread.agentId, context.turn.agent, target)
  if (problem) {
    return toolFailure(problem)
  }
  const encoded = toJson(input)
  if (typeof encoded !== "string" || !encoded.startsWith("{")) {
    return toolFailure("Handoff arguments must be a JSON object")
  }
  const args: Record<string, unknown> = JSON.parse(encoded)
  const callback = new Callback(context.deadlineNanos)
  const expired = () =>
    !!(
      callback.pastDeadline ||
      context.expired?.() ||
      run.ended ||
      run.waitingOn !== undefined ||
      run.signal.aborted ||
      run.stopAtBoundary() ||
      run.turns.sessionTerminal ||
      context.generation !== run.turns.generation
    )
  if (run.turns.sessionTerminal) {
    return toolFailure("The session is ending before this handoff.")
  }
  const secrets = {
    ...newSecrets(new Set(context.secrets.values)),
    transferred: context.secrets.transferred,
    threadEnv: context.secrets.threadEnv,
  }
  const work = Effect.gen(function* () {
    const sides = yield* prepareSides(target, secrets, entry?.env)
    yield* agentHooks(target)
    const active = sides.a.kind === "human" ? sides.b : sides.a
    if (active.kind === "human") {
      return toolFailure("Handoff needs an automated side")
    }
    yield* preflightParentHooks(sides, active, secrets, context.thread.id)
    // Rule C42 and fix round 1, B10: the recipient's schema is a callback, so an abort keeps the claim until it settles.
    const operation = context.crossing?.label ?? `tool ${target.qualifiedName}`
    const validated =
      active.kind === "prompt"
        ? yield* validatedArguments(active.prompt, args, { call: (parse) => run.call(callback, operation, parse) })
        : undefined
    if (active.kind === "prompt") {
      // An injected provider bypasses credential lookup. The recipient still needs a compatible model.
      yield* preflightModels(active, context.responseFormat, (model) => {
        const unavailable = handoffToolProblem(active, model, context.providerOverride)
        if (unavailable) {
          return Effect.fail(unavailable)
        }
        return context.providerOverride ? Effect.void : providerConfig(model, secrets)
      })
      yield* turnHooks(active)
      const creation = context.thread.creationArguments
      yield* renderSystemPrompt(
        active,
        promptSecrets(active, secrets),
        creation ? { ...(validated ?? args), ...creation } : validated,
      )
    }
    const attachments = yield* attachmentRefs(
      context.thread.id,
      { kind: "flow", flowId: run.flowId },
      entry,
      validated ?? args,
    )
    if (expired()) {
      return undefined
    }
    const store = yield* ThreadStore
    const reference =
      entry?.env && context.turn.kind === "prompt"
        ? { prompt: context.turn.prompt.qualifiedName, tool: entry.name }
        : null
    const origin = contextOrigin(context, expired)
    const commit = store.setAgent(context.thread.id, target.qualifiedName, args, origin, reference)
    // Design note rules C40 and C41: a direct run on another thread checks the original arguments it stores in the
    // commit's transaction, with the declarations of the recipient that commit makes the thread's agent.
    const { crossing } = context
    if (crossing) {
      yield* declareFor(crossing.call, context.thread.id, { agentId: target.qualifiedName, handoffEntry: reference })
    }
    const committed = crossing
      ? within(
          crossing.call,
          store.transaction(
            Effect.flatMap(crossing.stores(args), (allowed) =>
              allowed ? Effect.as(commit, true) : Effect.succeed(false),
            ),
          ),
        )
      : Effect.as(commit, true)
    const done = yield* committed.pipe(
      Effect.tap((allowed) =>
        Effect.sync(() => {
          if (!allowed) {
            return
          }
          for (const value of secrets.values) {
            context.secrets.values.add(value)
          }
          run.turns.handoff = {
            sides,
            secrets: { ...secrets, values: context.secrets.values },
            args: validated ?? args,
            entry,
            attachments,
            previous: run.turns.retire(),
          }
          onExecute?.()
        }),
      ),
      Effect.uninterruptible,
      run.turns.transferLock.withPermits(1),
    )
    if (!done) {
      return undefined
    }
    return {
      originalStatus: "success",
      result: { status: "success", result: `Transferred to ${target.qualifiedName}` },
    } satisfies ToolOutcome
  })
  const outcome = yield* Effect.result(
    callback.within(
      work,
      context.toolTimeout?.(target.qualifiedName) ?? Duration.infinity,
      () => new SetupError({ message: `Handoff to ${target.qualifiedName} timed out` }),
      context.scope,
    ),
  )
  if (Result.isSuccess(outcome)) {
    return outcome.success
  }
  const error = outcome.failure
  if (
    error._tag === "FlowEnded" ||
    error._tag === "ThreadTerminated" ||
    error._tag === "ThreadNotFound" ||
    error._tag === "SqlError"
  ) {
    run.failPrompt(error)
    return yield* error
  }
  return toolFailure(redactor(secrets.values)(error.message))
})
