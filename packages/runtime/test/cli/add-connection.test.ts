import { describe, expect, it } from "@effect/vitest"
import { Effect, Layer, Option, Stdio } from "effect"
import { PlatformLive } from "#platform"
import { chooseConnection } from "#runtime/cli/add-connection-handler.ts"
import type { Connection } from "#runtime/providers/routes.ts"

const unattended = Layer.merge(
  PlatformLive,
  Stdio.layerTest({ stdinIsTerminal: Effect.succeed(false), stdoutIsTerminal: Effect.succeed(false) }),
)
const work: Connection = { protocol: "openai_compatible", baseUrl: "https://work.example.com/v1" }
const home: Connection = { protocol: "openai_compatible", baseUrl: "https://home.example.com/v1" }
const direct: Connection = { protocol: "anthropic" }

const choose = (
  connections: Readonly<Record<string, Connection>>,
  flags: { readonly connection?: string; readonly baseUrl?: string; readonly apiKeyEnv?: string } = {},
  protocol: Connection["protocol"] = "openai_compatible",
) =>
  chooseConnection(
    protocol,
    { connections: new Map(Object.entries(connections)) },
    {
      connection: Option.fromNullishOr(flags.connection),
      baseUrl: Option.fromNullishOr(flags.baseUrl),
      apiKeyEnv: Option.fromNullishOr(flags.apiKeyEnv),
    },
  ).pipe(Effect.provide(unattended))

const url = "https://new.example.com/v1"

describe("the connection spindle add routes through", () => {
  it.effect.each([
    ["the only suitable connection", choose({ work, direct }), { name: "work" }],
    ["the named one of several", choose({ work, home }, { connection: "home" }), { name: "home" }],
    [
      "a new one beside a suitable one when flags describe it",
      choose({ work }, { baseUrl: url, apiKeyEnv: "NEW_KEY" }),
      { name: "openai-compatible", table: { type: "openai-compatible", base_url: url, api_key_env: "NEW_KEY" } },
    ],
    [
      "a new one with the provider's own endpoint",
      choose({ work }, {}, "anthropic"),
      { name: "anthropic", table: { type: "anthropic" } },
    ],
  ] as const)("uses %s", ([, chosen, expected]) =>
    Effect.gen(function* () {
      expect(yield* chosen).toStrictEqual(expected)
    }),
  )

  it.effect.each([
    ["several could serve", choose({ work, home }), "Several connections can serve the agent's model: work, home"],
    ["the named one speaks another protocol", choose({ direct }, { connection: "direct" }), "does not speak"],
    ["flags would redefine one", choose({ work }, { connection: "work", baseUrl: url }), "work already exists"],
    [
      "the default name is taken",
      choose({ "openai-compatible": work }, { baseUrl: url }),
      "Name the new one with --connection",
    ],
    ["no endpoint is known", choose({ direct }), "Pass --base-url"],
  ] as const)("refuses when %s", ([, chosen, message]) =>
    Effect.gen(function* () {
      expect(yield* Effect.flip(chosen)).toContain(message)
    }),
  )
})
