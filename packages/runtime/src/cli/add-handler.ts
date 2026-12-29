import { Console, Effect, FileSystem, Option, Path, Predicate, Result } from "effect"
import { Base64 } from "effect/encoding"
import { stringify } from "smol-toml"
import { chooseConnection } from "#runtime/cli/add-connection-handler.ts"
import type { ChosenConnection, ConnectionFlags } from "#runtime/cli/add-connection-handler.ts"
import { commandErrors, note } from "#runtime/cli/flags.ts"
import { commandRegistry } from "#runtime/cli/shared.ts"
import { installPackage } from "#runtime/cli/validate-package.ts"
import { isDeclaredModel } from "#runtime/execution/turn.ts"
import { describeTool } from "#runtime/invocation/describe.ts"
import { answerName } from "#runtime/invocation/interactive-result.ts"
import { checkSessionDirectory } from "#runtime/invocation/session-store.ts"
import { env, parseOperatorConfig, readOperatorFile } from "#runtime/operator/config.ts"
import type { OperatorFile } from "#runtime/operator/config.ts"
import { isTable } from "#runtime/operator/table.ts"
import { toolsOf } from "#runtime/operator/tools.ts"
import type { ToolRegistration } from "#runtime/operator/tools.ts"
import { builtinName, routeKey } from "#runtime/providers/connection.ts"
import type { SourceProvider } from "#runtime/providers/connection.ts"
import type { Route, Routes } from "#runtime/providers/routes.ts"
import { Registry } from "#runtime/registry/service.ts"
import { validate } from "#runtime/registry/validate.ts"
import { fileKey } from "#runtime/store/sealed.ts"
import { someIndex } from "#runtime/untrusted.ts"

interface AddFlags extends ConnectionFlags {
  readonly spec: string
  readonly alias: Option.Option<string>
  readonly dryRun: boolean
}

// A registry name with an optional version, tag or npm source after @. The name also becomes a directory.
const SPEC = /^(?<name>(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*)(?:@.+)?$/u
const LOAD_SECONDS = 30
const SESSION_TTL = "86400"
// A little above Spindle's own 900 seconds, so a call that runs out of time returns Spindle's error.
const CODEX_TIMEOUT = 930
const DEFAULT_KEY: Readonly<Record<SourceProvider, string>> = {
  openai_compatible: "OPENAI_API_KEY",
  anthropic: "ANTHROPIC_API_KEY",
  openrouter: "OPENROUTER_API_KEY",
}

const install = Effect.fnUntraced(function* (root: string, spec: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  // Spindle loads a project from its agents folder, which stays empty here.
  yield* fs.makeDirectory(path.join(root, "agents"), { recursive: true })
  const manifest = path.join(root, "package.json")
  if (!(yield* fs.exists(manifest))) {
    yield* fs.writeFileString(manifest, `${JSON.stringify({ private: true, type: "module" }, null, 2)}\n`)
  }
  yield* installPackage(root, spec)
})

// The package's own spindle.tools table holds the fields of an operator registration, apart from project.
const declaredTools = Effect.fnUntraced(function* (root: string, name: string, alias: Option.Option<string>) {
  const { packages } = yield* Registry
  const found = packages.find((item) => item.manifest.name === name)
  if (found === undefined) {
    return yield* Effect.fail(`${name} is not a Standard Agent package.`)
  }
  const { spindle } = found.manifest
  const tools = isTable(spindle) && isTable(spindle.tools) ? Object.entries(spindle.tools) : []
  if (tools.length === 0) {
    return yield* Effect.fail(
      `${name} ${found.signature.version} declares no spindle.tools in its package.json, so Spindle cannot tell how to register it. Try a newer version, or register the agent by hand.`,
    )
  }
  if (Option.isSome(alias) && tools.length > 1) {
    return yield* Effect.fail(`${name} declares ${tools.length} tools, so --alias cannot name them.`)
  }
  const table: Record<string, unknown> = {}
  for (const [own, raw] of tools) {
    if (!isTable(raw) || typeof raw.agent !== "string" || !found.entryAgents.includes(raw.agent)) {
      return yield* Effect.fail(`${name} must name one of its entry agents in spindle.tools.${own}.agent.`)
    }
    const agent = `${found.signature.packageId}/${raw.agent}`
    table[Option.getOrElse(alias, () => own)] = { ...raw, project: root, agent }
  }
  return yield* toolsOf(yield* Path.Path, table).pipe(
    Effect.mapError((reason) => `${name} declares an invalid tool. ${reason}`),
  )
})

const inspect = (root: string, name: string, alias: Option.Option<string>) =>
  Effect.gen(function* () {
    const { issues } = yield* validate
    const broken = issues.find((item) => item.severity === "error")
    if (broken) {
      return yield* Effect.fail(`${name} does not load. ${broken.message}`)
    }
    const tools = yield* declaredTools(root, name, alias)
    for (const [own, tool] of tools) {
      yield* describeTool(own, tool)
    }
    const models = new Map<string, Pick<Route, "provider" | "model">>()
    for (const definition of (yield* Registry).definitions) {
      if (isDeclaredModel(definition) && typeof definition.value.model === "string") {
        const provider = builtinName(definition.value.provider)
        if (provider !== undefined) {
          models.set(routeKey(provider, definition.value.model), { provider, model: definition.value.model })
        }
      }
    }
    return { tools, models }
  }).pipe(Effect.provide(commandRegistry(root, LOAD_SECONDS)))

const sameTarget = (a: ToolRegistration, b: ToolRegistration) =>
  a.project === b.project &&
  a.agent === b.agent &&
  a.configId === b.configId &&
  a.input === b.input &&
  a.completion === b.completion

const newTools = Effect.fnUntraced(function* (operator: OperatorFile, tools: ReadonlyMap<string, ToolRegistration>) {
  const added: Record<string, Record<string, string>> = {}
  for (const [alias, tool] of tools) {
    if (alias === answerName) {
      return yield* Effect.fail(`Spindle uses the name ${answerName} itself. Pass another --alias.`)
    }
    const existing = operator.tools.get(alias)
    if (existing === undefined) {
      const { project, agent, description, configId, input, completion } = tool
      added[alias] = {
        project,
        agent,
        ...(description !== undefined && { description }),
        ...(configId !== undefined && { config_id: configId }),
        input,
        completion,
      }
    } else if (existing.project === tool.project && !sameTarget(existing, tool)) {
      return yield* Effect.fail(
        `This version registers ${alias} differently from ${operator.file}, so Spindle did not install it. Remove the tools.${alias} table and run this again to use it.`,
      )
    } else if (!sameTarget(existing, tool)) {
      return yield* Effect.fail(
        `${operator.file} already registers ${alias} for ${existing.agent} in ${existing.project}. Pass --alias to register this one under another name, or remove that table first.`,
      )
    }
  }
  return added
})

const newRoutes = Effect.fnUntraced(function* (
  operator: OperatorFile,
  models: ReadonlyMap<string, Pick<Route, "provider" | "model">>,
  flags: ConnectionFlags,
) {
  const missing = [...models].filter(([key]) => !operator.routes.has(key)).map(([, model]) => model)
  const protocols = new Set(missing.map(({ provider }) => provider))
  if (protocols.size > 1) {
    return yield* Effect.fail(
      `The agent's models need several providers: ${[...protocols].join(", ")}. Add their connections and routes to ${operator.file} first, then run this again.`,
    )
  }
  const [protocol] = protocols
  if (protocol === undefined) {
    if (someIndex([flags.connection, flags.baseUrl, flags.apiKeyEnv], Option.isSome)) {
      yield* note(`The agent needs no new route in ${operator.file}, so the connection flags were not used.`)
    }
    return { providers: {}, routes: [] }
  }
  const { name, table }: ChosenConnection = yield* chooseConnection(protocol, operator, flags)
  return {
    providers: table ? { [name]: table } : {},
    routes: missing.map(({ provider, model }) => ({ provider, model, via: name })),
  }
})

const additions = (parts: {
  readonly providers: Record<string, unknown>
  readonly routes: readonly unknown[]
  readonly tools: Record<string, unknown>
}) => {
  const filled = Object.entries(parts).filter(([, value]) => Object.keys(value).length > 0)
  return filled.length === 0 ? "" : stringify(Object.fromEntries(filled)).trimEnd()
}

// Appending keeps the operator's comments, order, symlink and file mode.
const separator = (text: string) => {
  if (text === "") {
    return ""
  }
  return text.endsWith("\n") ? "\n" : "\n\n"
}

const prepareSessions = Effect.fnUntraced(function* (sessions: string, keyFile: string) {
  const fs = yield* FileSystem.FileSystem
  if (!(yield* fs.exists(sessions))) {
    yield* fs.makeDirectory(sessions, { recursive: true, mode: 0o700 })
  }
  yield* checkSessionDirectory(sessions).pipe(
    Effect.mapError(() => `${sessions} must be a private directory you own. Run chmod 700 on it.`),
  )
  if (!(yield* fs.exists(keyFile))) {
    const key = Base64.encode(crypto.getRandomValues(new Uint8Array(32)))
    yield* fs.writeFileString(keyFile, `${key}\n`, { flag: "wx", mode: 0o600 })
  }
  yield* fileKey(new Map([["SPINDLE_ENCRYPTION_KEY_FILE", Result.succeed(keyFile)]])).pipe(
    Effect.mapError((error) => `${keyFile} is not a usable key. ${error.message}`),
  )
})

const keyNames = (routes: Routes) => {
  const names = [...routes.values()].map(
    ({ provider, baseUrl, apiKeyEnv }) => apiKeyEnv ?? (baseUrl === undefined ? DEFAULT_KEY[provider] : undefined),
  )
  return [...new Set(names.filter(Predicate.isNotUndefined))]
}

const quote = (word: string) => (/^[\w./:=@-]+$/u.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`)

const printClients = Effect.fnUntraced(function* (
  serverEnv: Readonly<Record<string, string>>,
  flags: readonly string[],
  keys: readonly string[],
) {
  const args = ["mcp", ...flags]
  const codex = {
    command: "spindle",
    args,
    ...(keys.length > 0 && { env_vars: [...keys] }),
    tool_timeout_sec: CODEX_TIMEOUT,
    ...(Object.keys(serverEnv).length > 0 && { env: serverEnv }),
  }
  const variables = Object.entries(serverEnv).flatMap(([name, value]) => ["-e", `${name}=${value}`])
  const claude = ["claude", "mcp", "add", "--scope", "user", "spindle", ...variables, "--", "spindle", ...args]
  yield* Console.log(`
Connect your coding agent. If it already runs spindle mcp, restart it instead.

Codex: add this to ~/.codex/config.toml.

${stringify({ mcp_servers: { spindle: codex } }).trimEnd()}

Claude Code: run this once.

${claude.map(quote).join(" ")}

Start your client from the root of the repository the agent should work on.`)
  if (keys.length > 0) {
    yield* Console.log(`Export ${keys.join(" and ")} in the shell that starts it.`)
  }
})

export const addPackage = (flags: AddFlags) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const name = SPEC.exec(flags.spec)?.groups?.name
    if (name === undefined) {
      return yield* Effect.fail("Expected an npm package name, such as standardagent-code-reviewer.")
    }
    const home = (yield* env("HOME")) ?? (yield* env("USERPROFILE"))
    const operator = yield* readOperatorFile
    const { file } = operator
    if (home === undefined || !path.isAbsolute(home) || file === undefined) {
      return yield* Effect.fail("Set HOME to an absolute path, so Spindle knows where to install the agent.")
    }
    const project = path.join(home, ".local", "share", "spindle", ...name.split("/"))
    // npm keeps an installed version that satisfies a bare name, so ask for the newest one.
    const spec = flags.spec === name ? `${name}@latest` : flags.spec
    // Every check runs on a copy, so a version that fails one never replaces an agent that works.
    const trial = yield* fs.makeTempDirectoryScoped({ prefix: "spindle-add-" })
    yield* Console.log(`Checking ${flags.spec}`)
    yield* install(trial, spec)

    const { tools: inspected, models } = yield* inspect(trial, name, flags.alias)
    const tools = new Map([...inspected].map(([alias, tool]) => [alias, { ...tool, project }]))
    const added = yield* newTools(operator, tools)
    const block = additions({ ...(yield* newRoutes(operator, models, flags)), tools: added })
    const next = block === "" ? operator.text : `${operator.text}${separator(operator.text)}${block}\n`
    // Check the whole file before writing any of it. An inline tools or routes value cannot be appended to.
    const config = yield* parseOperatorConfig(next, file).pipe(
      Effect.mapError(
        (error) =>
          `${typeof error === "string" ? error : error.message}. Spindle changed nothing in that file. It tried to add:\n\n${block}`,
      ),
    )

    const state = path.join(home, ".local", "state", "spindle")
    const sessions = path.join(state, "sessions")
    const keyFile = path.join(state, "mcp.key")
    const converses = someIndex([...config.tools.values()], (tool) => tool.completion === "interactive")

    if (flags.dryRun) {
      yield* Console.log(`Would install ${flags.spec} in ${project}`)
      if (converses) {
        yield* Console.log(
          `Would keep conversations in ${sessions} and their key in ${keyFile}, creating what is missing`,
        )
      }
      yield* Console.log(block === "" ? `Would leave ${file} as it is` : `Would add to ${file}:\n\n${block}`)
      return
    }
    yield* Console.log(`Installing ${flags.spec} in ${project}`)
    yield* install(project, spec)
    if (converses) {
      yield* prepareSessions(sessions, keyFile)
      yield* Console.log(`Conversations are kept in ${sessions}. Back up their key, ${keyFile}.`)
    }
    if (block === "") {
      yield* Console.log(`${file} already has everything it needs`)
    } else {
      yield* fs.makeDirectory(path.dirname(file), { recursive: true, mode: 0o700 })
      yield* fs.writeFileString(file, `${separator(operator.text)}${block}\n`, { flag: "a", mode: 0o600 })
      yield* Console.log(`Added to ${file}:\n\n${block}`)
    }
    yield* printClients(
      {
        ...(converses && { SPINDLE_ENCRYPTION_KEY_FILE: keyFile }),
        // A client may not pass on the variable that led here, such as XDG_CONFIG_HOME.
        ...(file !== path.join(home, ".config", "spindle", "config.toml") && { SPINDLE_CONFIG: file }),
      },
      converses ? ["--sessions-dir", sessions, "--session-ttl", SESSION_TTL] : [],
      keyNames(config.routes),
    )
  }).pipe(Effect.scoped, commandErrors())
