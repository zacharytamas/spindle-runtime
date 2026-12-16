import { Effect, Stdio, Stream } from "effect"
import { maxInputBytes, snapshotObject } from "#runtime/invocation/input.ts"
import { parseJson } from "#runtime/store/json.ts"

// A pipe can stay open after crossing the limit. Stop on that chunk, without waiting for EOF.
const stdin = Effect.gen(function* () {
  const bytes = new Uint8Array(maxInputBytes)
  let length = 0
  yield* Stream.runForEach((yield* Stdio.Stdio).stdin, (chunk) => {
    if (length + chunk.byteLength > maxInputBytes) {
      return Effect.fail("Input exceeds 1 MiB.")
    }
    bytes.set(chunk, length)
    length += chunk.byteLength
    return Effect.void
  })
  return yield* Effect.try({
    try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length)),
    catch: () => "Expected UTF-8 on stdin.",
  })
})

export const readToolInput = Effect.fnUntraced(function* (value: string) {
  if (value !== "-" && new TextEncoder().encode(value).byteLength > maxInputBytes) {
    return yield* Effect.fail("Input exceeds 1 MiB.")
  }
  const text = value === "-" ? yield* stdin : value
  const snapshot = snapshotObject(parseJson(text))
  if (!snapshot) {
    return yield* Effect.fail("Expected a JSON object up to 1 MiB with safe integers.")
  }
  return snapshot.input
})
