import { parentPort, workerData } from "node:worker_threads"
import { Effect } from "effect"
import { PlatformLive } from "#platform"
import type { Rendered } from "#runtime/platform/typegen-host.ts"
import { renderTypes } from "#runtime/registry/typegen-render.ts"

// M7-4b fix round 1: one generateTypes call's definition load, in a thread whose module graph starts empty. What the
// definitions print goes to the thread's stdout and stderr, apart from the reply on the port.
const { root, seconds }: { readonly root: string; readonly seconds: number } = workerData
const reply: Rendered = await Effect.runPromise(
  renderTypes(root, seconds).pipe(
    Effect.match({ onFailure: ({ message }) => ({ failure: message }), onSuccess: (content) => ({ content }) }),
    Effect.provide(PlatformLive),
  ),
)
// oxlint-disable-next-line unicorn/require-post-message-target-origin -- A Worker port takes no target origin.
parentPort?.postMessage(reply)
