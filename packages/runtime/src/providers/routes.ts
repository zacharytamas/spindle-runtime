import { Config, Effect, FileSystem, Option, Path, Predicate } from "effect"
import { parse, TomlError } from "smol-toml"
import { routeKey, OPENROUTER_URL, OPENROUTER_KEY_ENV } from "#runtime/providers/connection.ts"
import type { SourceProvider } from "#runtime/providers/connection.ts"

const HAIKU = "anthropic/claude-haiku-4.5"

export interface Route {
  readonly remoteModel?: typeof HAIKU
  readonly provider: SourceProvider
  readonly model: string
  readonly via: string
  // Absent: the provider's default URL, and its default key name unless apiKeyEnv is set.
  readonly baseUrl?: string
  // Absent beside a custom baseUrl: send no credential. Only openai_compatible allows that.
  readonly apiKeyEnv?: string
}

export type Routes = ReadonlyMap<string, Route>

// Connection types use the CLI spelling. Routes preserve the declared protocol.
const PROTOCOL: Readonly<Record<string, SourceProvider>> = {
  "openai-compatible": "openai_compatible",
  anthropic: "anthropic",
  openrouter: "openrouter",
}
const SOURCES: ReadonlySet<string> = new Set(Object.values(PROTOCOL))
const RESERVED: ReadonlySet<string> = new Set([
  "SPINDLE_ENCRYPTION_KEY",
  "SPINDLE_ENCRYPTION_KEY_FILE",
  "SPINDLE_CONFIG",
])
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u
const LOOPBACK: ReadonlySet<string> = new Set(["localhost", "[::1]"])
const LOOPBACK_V4 = /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/u
const TOP_FIELDS: ReadonlySet<string> = new Set(["providers", "routes"])
const CONNECTION_FIELDS: ReadonlySet<string> = new Set(["type", "base_url", "api_key_env"])
const ROUTE_FIELDS: ReadonlySet<string> = new Set(["provider", "model", "via", "remote_model"])

interface Connection {
  readonly protocol: SourceProvider
  readonly baseUrl?: string
  readonly apiKeyEnv?: string
}

const isTable = (value: unknown): value is Record<string, unknown> =>
  Predicate.isObject(value) && !Array.isArray(value) && !(value instanceof Date)

const env = (name: string) =>
  Config.option(Config.String(name)).pipe(
    Effect.map(Option.getOrUndefined),
    Effect.mapError(() => `Could not read ${name} from the environment`),
  )

const unknownField = (where: string, table: Record<string, unknown>, allowed: ReadonlySet<string>) => {
  const extra = Object.keys(table).find((key) => !allowed.has(key))
  return extra === undefined ? Effect.void : Effect.fail(`${where}: unknown field ${JSON.stringify(extra)}`)
}

// Keep endpoint URLs and credential values out of configuration errors.
const checkUrl = (where: string, raw: unknown) => {
  if (typeof raw !== "string") {
    return Effect.fail(`${where}: base_url must be a string`)
  }
  // `new URL` drops an empty query or fragment, so check the raw text too.
  const url = URL.canParse(raw) ? new URL(raw) : undefined
  if (url === undefined) {
    return Effect.fail(`${where}: base_url is not a valid URL`)
  }
  if (url.username !== "" || url.password !== "" || raw.includes("?") || raw.includes("#")) {
    return Effect.fail(`${where}: base_url must not hold credentials, a query, or a fragment`)
  }
  const loopback = LOOPBACK.has(url.hostname) || LOOPBACK_V4.test(url.hostname)
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    return Effect.fail(`${where}: base_url must use https, or http on a loopback host`)
  }
  return Effect.succeed(raw)
}

const checkKeyName = (where: string, raw: unknown) => {
  if (typeof raw !== "string" || !ENV_NAME.test(raw)) {
    return Effect.fail(`${where}: api_key_env must be an environment variable name`)
  }
  if (RESERVED.has(raw)) {
    return Effect.fail(`${where}: api_key_env must not name a Spindle setting`)
  }
  return Effect.succeed(raw)
}

const connectionOf = Effect.fnUntraced(function* (name: string, raw: unknown) {
  const where = `providers.${name}`
  if (!isTable(raw)) {
    return yield* Effect.fail(`${where} must be a table`)
  }
  yield* unknownField(where, raw, CONNECTION_FIELDS)
  const protocol = typeof raw.type === "string" && Object.hasOwn(PROTOCOL, raw.type) ? PROTOCOL[raw.type] : undefined
  if (protocol === undefined) {
    return yield* Effect.fail(`${where}: type must be openai-compatible, anthropic, or openrouter`)
  }
  const baseUrl = raw.base_url === undefined ? undefined : yield* checkUrl(where, raw.base_url)
  const apiKeyEnv = raw.api_key_env === undefined ? undefined : yield* checkKeyName(where, raw.api_key_env)
  if (baseUrl !== undefined && apiKeyEnv === undefined && protocol !== "openai_compatible") {
    return yield* Effect.fail(`${where}: a custom base_url for ${raw.type} needs api_key_env`)
  }
  const connection: Connection = {
    protocol,
    ...(baseUrl === undefined ? {} : { baseUrl }),
    ...(apiKeyEnv === undefined ? {} : { apiKeyEnv }),
  }
  return connection
})

const bindRoute = Effect.fnUntraced(function* (
  where: string,
  provider: string,
  model: string,
  via: string,
  connection: Connection,
  remoteModel: unknown,
) {
  const { protocol: _, ...settings } = connection
  if (provider === "anthropic" && connection.protocol === "openrouter" && model === "claude-haiku-4-5") {
    if (remoteModel !== HAIKU) {
      return yield* Effect.fail(`${where}: OpenRouter requires remote_model = "${HAIKU}" for claude-haiku-4-5`)
    }
    return {
      provider,
      model,
      via,
      remoteModel: HAIKU,
      baseUrl: settings.baseUrl ?? OPENROUTER_URL,
      apiKeyEnv: settings.apiKeyEnv ?? OPENROUTER_KEY_ENV,
    } as const
  }
  if (remoteModel !== undefined) {
    return yield* Effect.fail(`${where}: remote_model is not supported for this route`)
  }
  if (connection.protocol !== provider) {
    return yield* Effect.fail(`${where}: providers.${via} does not speak the ${provider} protocol`)
  }
  return { provider: connection.protocol, model, via, ...settings }
})

const routesOf = Effect.fnUntraced(function* (document: Record<string, unknown>) {
  yield* unknownField("config", document, TOP_FIELDS)
  const providers = document.providers ?? {}
  if (!isTable(providers)) {
    return yield* Effect.fail("providers must be a table")
  }
  const connections = new Map<string, Connection>()
  for (const [name, raw] of Object.entries(providers)) {
    connections.set(name, yield* connectionOf(name, raw))
  }
  const rows = document.routes ?? []
  if (!Array.isArray(rows)) {
    return yield* Effect.fail("routes must be an array of tables")
  }
  const routes = new Map<string, Route>()
  for (const [index, row] of rows.entries()) {
    const where = `routes[${index}]`
    if (!isTable(row)) {
      return yield* Effect.fail(`${where} must be a table`)
    }
    yield* unknownField(where, row, ROUTE_FIELDS)
    const { provider, model, via } = row
    if (typeof provider !== "string" || !SOURCES.has(provider)) {
      return yield* Effect.fail(`${where}: provider must be openai_compatible, anthropic, or openrouter`)
    }
    if (typeof model !== "string" || model === "") {
      return yield* Effect.fail(`${where}: model must be a non-empty string`)
    }
    const connection = typeof via === "string" ? connections.get(via) : undefined
    if (typeof via !== "string" || connection === undefined) {
      return yield* Effect.fail(`${where}: via must name a table under providers`)
    }
    const route = yield* bindRoute(where, provider, model, via, connection, row.remote_model)
    const key = routeKey(route.provider, route.model)
    if (routes.has(key)) {
      return yield* Effect.fail(`${where}: a route for ${provider} model ${JSON.stringify(model)} already exists`)
    }
    routes.set(key, route)
  }
  return routes
})

// An explicit absolute SPINDLE_CONFIG, then an absolute XDG_CONFIG_HOME, then the home directory. Never the project.
const locate = Effect.fnUntraced(function* (path: Path.Path) {
  const explicit = yield* env("SPINDLE_CONFIG")
  if (explicit !== undefined) {
    if (!path.isAbsolute(explicit)) {
      return yield* Effect.fail("SPINDLE_CONFIG must be an absolute path")
    }
    return { file: explicit, required: true }
  }
  const xdg = yield* env("XDG_CONFIG_HOME")
  if (xdg !== undefined && path.isAbsolute(xdg)) {
    return { file: path.join(xdg, "spindle", "config.toml"), required: false }
  }
  const home = (yield* env("HOME")) ?? (yield* env("USERPROFILE"))
  if (home !== undefined && path.isAbsolute(home)) {
    return { file: path.join(home, ".config", "spindle", "config.toml"), required: false }
  }
  return undefined
})

const parseToml = (text: string, file: string) =>
  Effect.try({
    try: () => parse(text),
    catch: (cause) =>
      cause instanceof TomlError
        ? `Malformed TOML in ${file} at line ${cause.line}, column ${cause.column}`
        : `Malformed TOML in ${file}`,
  })

export const loadRoutes: Effect.Effect<Routes, string, FileSystem.FileSystem | Path.Path> = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const location = yield* locate(path)
  if (location === undefined) {
    return new Map<string, Route>()
  }
  const { file, required } = location
  const text = yield* fs.readFileString(file).pipe(
    Effect.map((value): string | undefined => value),
    Effect.catchTag("PlatformError", (error) =>
      !required && error.reason._tag === "NotFound"
        ? Effect.undefined
        : Effect.fail(`Could not read the Spindle configuration ${file}`),
    ),
  )
  if (text === undefined) {
    return new Map<string, Route>()
  }
  const document = yield* parseToml(text, file)
  return yield* routesOf(document).pipe(
    Effect.mapError((message) => `Invalid Spindle configuration ${file}: ${message}`),
  )
})
