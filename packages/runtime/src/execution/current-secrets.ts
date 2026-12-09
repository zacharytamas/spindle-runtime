import { Effect } from "effect"
import { classify } from "#runtime/execution/call-context.ts"
import { newSecrets } from "#runtime/execution/env.ts"
import { learnRegistrySecrets } from "#runtime/execution/registry-secrets.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"

// Server design note rule 13: a record the runtime returns is one function of the stored row and of the thread's
// secret set when it is read. The set is the thread's classified rows, the registry's declared values, what its tree's
// admissions classified, and the rows its current agent declares secret by name, so a handoff to an agent that declares
// a row's name secret reclassifies that row for reads and frames alike (Client API design note rule 37). A value no
// source classifies any more is not redacted from history that echoed it.
export const currentSecrets = (threadId: string) =>
  Effect.gen(function* () {
    const store = yield* ThreadStore
    const known = newSecrets(new Set(yield* store.classified(threadId)))
    yield* learnRegistrySecrets(known)
    const { secrets } = yield* classify(yield* store.getThread(threadId), known.values)
    return secrets.values
  })
