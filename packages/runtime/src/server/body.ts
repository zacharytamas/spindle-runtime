import { Data, Effect, Schema } from "effect"

// Client API design note rule 9: a route that takes a body decodes it as UTF-8 JSON with one Effect Schema per request
// type, and anything else answers 400 (Client API section 3.2 item 1). An unknown member is ignored, since section 1 item
// 3 only permits extensions. The refusal carries no detail, so no answer echoes what the caller sent.
class InvalidBody extends Data.TaggedError("InvalidBody") {}

// fatal: a malformed sequence is refused, never read as U+FFFD into otherwise valid input.
const utf8 = new TextDecoder("utf-8", { fatal: true })

export const jsonBody = <S extends Schema.ConstraintDecoder<unknown>>(schema: S) => {
  const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(schema))
  return (bytes: Uint8Array) =>
    Effect.try({ try: () => utf8.decode(bytes), catch: () => new InvalidBody() }).pipe(
      Effect.flatMap(decode),
      Effect.mapError(() => new InvalidBody()),
    )
}

// Rule 9: a query count is a decimal safe integer, or 400.
export const queryCount = (text: string) => {
  const count = /^[0-9]+$/u.test(text) ? Number(text) : Number.NaN
  return Number.isSafeInteger(count) ? Effect.succeed(count) : Effect.fail(new InvalidBody())
}

/** @internal */
export type { InvalidBody }
