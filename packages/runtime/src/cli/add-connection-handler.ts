import { Effect, Option, Stdio } from "effect"
import { Prompt } from "effect/cli"
import type { OperatorFile } from "#runtime/operator/config.ts"
import type { SourceProvider } from "#runtime/providers/connection.ts"

export interface ConnectionFlags {
  readonly connection: Option.Option<string>
  readonly baseUrl: Option.Option<string>
  readonly apiKeyEnv: Option.Option<string>
}

// A connection to route through. table is present when the operator file has to gain it.
export interface ChosenConnection {
  readonly name: string
  readonly table?: Readonly<Record<string, string>>
}

const interactive = Effect.gen(function* () {
  const stdio = yield* Stdio.Stdio
  return (yield* stdio.stdinIsTerminal) && (yield* stdio.stdoutIsTerminal)
})

const ask = <A>(prompt: Prompt.Prompt<A>) => Prompt.run(prompt).pipe(Effect.mapError(() => "Cancelled."))

const newConnection = Effect.fnUntraced(function* (type: string, name: string, flags: ConnectionFlags) {
  const prompts = yield* interactive
  let baseUrl = Option.getOrUndefined(flags.baseUrl)
  let apiKeyEnv = Option.getOrUndefined(flags.apiKeyEnv)
  // The other protocols have a public endpoint and a usual key variable, which a connection without fields uses.
  if (type === "openai-compatible") {
    if (baseUrl === undefined) {
      if (!prompts) {
        return yield* Effect.fail(
          "The agent's model needs an OpenAI-compatible endpoint. Pass --base-url, and --api-key-env with the name of the environment variable that holds its key.",
        )
      }
      baseUrl = (yield* ask(Prompt.String({ message: "Base URL of your OpenAI-compatible endpoint" }))).trim()
    }
    if (apiKeyEnv === undefined && prompts) {
      const message = "Name of the environment variable that holds its API key (empty if it needs none)"
      apiKeyEnv = (yield* ask(Prompt.String({ message }))).trim() || undefined
    }
  }
  const table = {
    type,
    ...(baseUrl !== undefined && { base_url: baseUrl }),
    ...(apiKeyEnv !== undefined && { api_key_env: apiKeyEnv }),
  }
  return { name, table } satisfies ChosenConnection
})

export const chooseConnection = Effect.fnUntraced(function* (
  protocol: SourceProvider,
  { connections }: Pick<OperatorFile, "connections">,
  flags: ConnectionFlags,
) {
  const type = protocol.replace("_", "-")
  const describesNew = Option.isSome(flags.baseUrl) || Option.isSome(flags.apiKeyEnv)
  if (Option.isSome(flags.connection)) {
    const name = flags.connection.value
    const existing = connections.get(name)
    if (existing === undefined) {
      return yield* newConnection(type, name, flags)
    }
    if (existing.protocol !== protocol) {
      return yield* Effect.fail(`The connection ${name} does not speak the ${type} protocol the agent's model needs.`)
    }
    if (describesNew) {
      return yield* Effect.fail(`The connection ${name} already exists. Omit --base-url and --api-key-env to use it.`)
    }
    return { name } satisfies ChosenConnection
  }
  const suitable = [...connections].filter(([, item]) => item.protocol === protocol).map(([name]) => name)
  const [first] = suitable
  if (describesNew || first === undefined) {
    if (connections.has(type)) {
      return yield* Effect.fail(`A connection named ${type} already exists. Name the new one with --connection.`)
    }
    return yield* newConnection(type, type, flags)
  }
  if (suitable.length === 1) {
    return { name: first } satisfies ChosenConnection
  }
  if (!(yield* interactive)) {
    return yield* Effect.fail(
      `Several connections can serve the agent's model: ${suitable.join(", ")}. Pass --connection.`,
    )
  }
  const choices = suitable.map((name) => ({ title: name, value: name }))
  const name = yield* ask(Prompt.Select({ message: "Connection for the agent's model", choices }))
  return { name } satisfies ChosenConnection
})
