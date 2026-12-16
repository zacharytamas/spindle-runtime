import type { ContentPart, Message, ProviderMessage, ProviderRequest, ProviderToolCallPart } from "@standardagents/spec"
import {
  Cause,
  Console,
  Data,
  Effect,
  FileSystem,
  Layer,
  Logger,
  Option,
  Path,
  Predicate,
  Result,
  Runtime,
  Schema,
} from "effect"
import { Flag } from "effect/cli"
import type { SqlClient } from "effect/sql/SqlClient"
import type { SqlError } from "effect/sql/SqlError"
import { isolateDefinitionLoads, SqliteLive } from "#platform"
import { takeSnapshot } from "#runtime/execution/config-snapshot.ts"
import type { Configuration } from "#runtime/execution/config-snapshot.ts"
import { loadThreadSecrets, newSecrets } from "#runtime/execution/env.ts"
import type { Secrets } from "#runtime/execution/env.ts"
import { handoffEntryEnv, prepareSides } from "#runtime/execution/prepare-sides.ts"
import { redactor } from "#runtime/execution/redact.ts"
import { learnRegistrySecrets } from "#runtime/execution/registry-secrets.ts"
import type { ExecutionEvent, ExecutionOptions } from "#runtime/execution/step.ts"
import { layer as supervisorLayer } from "#runtime/execution/ThreadSupervisor.ts"
import type { ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import {
  assignedAgent,
  isAgentTool,
  loadAgent,
  lookup,
  otherSide,
  roleOf,
  senderSide,
} from "#runtime/execution/turn.ts"
import { loadOperatorConfig } from "#runtime/operator/config.ts"
import { parsedDataUrl } from "#runtime/providers/openai-compatible.ts"
import { decodeScript, scriptedProvider } from "#runtime/providers/script.ts"
import { issue } from "#runtime/registry/definition.ts"
import type { PublicationTarget } from "#runtime/registry/load-packages.ts"
import { Registry } from "#runtime/registry/Registry.ts"
import { validate } from "#runtime/registry/validate.ts"
import { ThreadTerminated } from "#runtime/store/model.ts"
import type { Thread } from "#runtime/store/model.ts"
import { databaseKey } from "#runtime/store/sealed.ts"
import { ProjectBinding, sealedLayer } from "#runtime/store/sqlite.ts"
import type { Stores } from "#runtime/store/sqlite.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { describeCause } from "#runtime/untrusted.ts"

// A hook always has a time limit. A tool has one only when the operator sets it. The kind is read before the
// operation is redacted, because a secret can be the word that names the kind.
export const holdNote = (threadId: string, operation: string, clean: (text: string) => string, exit: string) => {
  if (operation.startsWith("handler ")) {
    return `${clean(operation)} has not returned. Thread ${threadId} stays held until it returns. Press Ctrl-C twice to ${exit}.`
  }
  if (operation.startsWith("tool ")) {
    return `${clean(operation)} has not returned. Thread ${threadId} stays held until it returns. Press Ctrl-C twice to ${exit}. Use --tool-timeout to bound tool calls.`
  }
  return `${clean(operation)} has not returned. Thread ${threadId} stays held until it returns or reaches its time limit. Press Ctrl-C twice to ${exit}.`
}

export const note = (text: string) => Console.error(`spindle: ${text}`)

// Server rule 23: what the first Ctrl-C does to the tree, which every command's stop and leftover work report.
const HELD = "The tree stays held until the next send to it."

// Fix round 1, item 6: the first Ctrl-C says the tree is held only once its hold committed. When the hold could not be
// written, the runs still stop, and the note says that the tree's queued work can still start.
export const firstStop = (supervisor: ThreadSupervisor["Service"]) =>
  Effect.map(Effect.result(supervisor.stopAll), (stop) =>
    Result.isSuccess(stop)
      ? { stopped: stop.success, held: HELD }
      : {
          stopped: stop.failure.stopped,
          held: `Spindle could not hold the tree (${stop.failure.reason}), so its queued work can still start.`,
        },
  )

// Ownership decision 5 and brief answer 6: a command returns once the addressed thread's subtree is quiet, and says when
// a Ctrl-C left queued work in the held tree.
export const quietTree = (supervisor: ThreadSupervisor["Service"], threadId: string) =>
  Effect.flatMap(supervisor.awaitQuiet(threadId), (left) =>
    left > 0 ? note(`queued work remains on ${left} thread(s). ${HELD}`) : Effect.void,
  )
export const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`
export const toolCallLine = (call: ProviderToolCallPart, redact: (text: string) => string) =>
  `[tool call] ${redact(call.name)} ${JSON.stringify(call.arguments)}`

// Rule 32: a dump prints how many octets a payload decodes to, never the payload. A data URL keeps its header. As
// Fetch's data: URL processor does, a payload is percent-decoded, then base64-decoded when the header ends in base64,
// where ASCII whitespace and up to two trailing = signs carry no data.
const ESCAPE = /%(?<hex>[\da-f]{2})/giu
const base64Size = (text: string) =>
  Math.floor((text.replaceAll(/[\t\n\f\r ]/gu, "").replace(/[=]{1,2}$/u, "").length * 3) / 4)
// Each escape stands for one octet, and so does the one ASCII character that replaces it.
const payloadSize = (payload: string, base64: boolean) =>
  base64
    ? base64Size(payload.replaceAll(ESCAPE, (_, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16))))
    : new TextEncoder().encode(payload.replaceAll(ESCAPE, "%")).length
const printedData = (data: string) => {
  const url = parsedDataUrl(data)
  if (url === undefined) {
    return `<${base64Size(data)} bytes>`
  }
  if (url.payload === undefined) {
    return url.header
  }
  return `${url.header},<${payloadSize(url.payload, /;\s*base64\s*$/iu.test(url.header))} bytes>`
}
const printedPart = (part: ContentPart): ContentPart => {
  if (part.type === "image" || part.type === "file") {
    return { ...part, data: printedData(part.data) }
  }
  if (part.type === "image_url" && parsedDataUrl(part.image_url.url) !== undefined) {
    return { ...part, image_url: { ...part.image_url, url: printedData(part.image_url.url) } }
  }
  return part
}
const printedMessage = (message: ProviderMessage): ProviderMessage =>
  (message.role === "user" || message.role === "tool") && Array.isArray(message.content)
    ? { ...message, content: message.content.map(printedPart) }
    : message
export const requestText = ({ signal: _, ...request }: ProviderRequest) =>
  JSON.stringify({ ...request, messages: request.messages.map(printedMessage) }, null, 2)

export class CommandFailed extends Data.TaggedError("CommandFailed") {
  override readonly [Runtime.errorReported] = false
}

export const fail = (message: string, print = note) => Effect.andThen(print(message), new CommandFailed())

export const commandErrors =
  (identify = note) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.catchCause(effect, (cause): Effect.Effect<never, E | CommandFailed> => {
      const error = Cause.squash(cause)
      if (error instanceof CommandFailed || Cause.hasInterruptsOnly(cause)) {
        return Effect.failCause(cause)
      }
      return error instanceof ThreadTerminated ? fail(error.message, identify) : fail(describeCause(error))
    })

interface Output {
  secrets: Set<string>
  clean: (text: string) => string
  printMessage: typeof note
  identify: typeof note
}

export const withOutput = <A, E, R>(body: (output: Output) => Effect.Effect<A, E, R>, escapeText = (s: string) => s) =>
  Console.consoleWith((current) => {
    const secrets = new Set<string>()
    const redact = redactor(secrets)
    const clean = (text: string) => escapeText(redact(text))
    const parts = (args: readonly unknown[]) => args.map((part) => (typeof part === "string" ? clean(part) : part))
    const console: Console.Console = Object.assign(Object.create(current), {
      log: (...args: readonly unknown[]) => current.log(...parts(args)),
      error: (...args: readonly unknown[]) => current.error(...parts(args)),
    })
    // Identifiers generated by the runtime must survive even a one-character secret.
    const identify = (text: string) => Effect.sync(() => current.error(`spindle: ${text}`))
    const logger = Logger.make(({ message }) =>
      console.error(`spindle: ${Array.isArray(message) ? message.join(" ") : message}`),
    )
    const printMessage = (text: string) => Effect.sync(() => current.log(escapeText(text)))
    return body({ secrets, clean, identify, printMessage }).pipe(
      commandErrors(identify),
      Effect.provide(Logger.layer([logger])),
      Effect.provideService(Console.Console, console),
    )
  })

// echo is false while a named thread's stored secrets are unknown: the message then names the flag and echoes nothing.
const loadScript = (file: string, echo: boolean) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const text = yield* fs
      .readFileString(file)
      .pipe(
        Effect.catch((error) =>
          fail(echo ? `cannot read the script ${file}: ${error.message}` : "cannot read the --script file"),
        ),
      )
    const script = yield* decodeScript(text).pipe(
      Effect.catch((error) =>
        fail(
          echo
            ? `${file} is not a valid script: ${error.message.replaceAll(/\s*\n\s*/gu, " ")}`
            : "the --script file is not a valid script",
        ),
      ),
    )
    return scriptedProvider(script)
  })

// SQLite says only that it cannot open the file, so the command names a missing directory or a directory first. Design
// note rule 33: the key comes from the settings record a registry-backed command took at startup. A command without a
// registry reads the two settings here, once.
const databaseLayers = (filename: string, settings?: Configuration["settings"], projectRoot?: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const problem = (cause: string) => fail(`cannot open the database ${filename}: ${cause}`)
    if (filename !== ":memory:") {
      const info = yield* Effect.option(fs.stat(filename))
      if (Option.isSome(info) && info.value.type === "Directory") {
        return yield* problem("it is a directory")
      }
      const directory = path.dirname(filename)
      if (!(yield* fs.exists(directory))) {
        return yield* problem(`the directory ${directory} does not exist`)
      }
    }
    const key = yield* databaseKey(filename, settings ?? (yield* takeSnapshot([])).settings)
    // Server rule 23: an in-memory database belongs to no project.
    const project = filename === ":memory:" ? undefined : projectRoot
    // Audit finding 10: the stores switch the file to WAL after the open is admitted.
    const refused = (error: SqlError) => problem(describeCause(error.cause.cause ?? error))
    return { sealed: sealedLayer(key, project), sqlite: SqliteLive({ filename, disableWAL: true }), refused }
  })

export const openDatabase = (filename: string, settings?: Configuration["settings"], projectRoot?: string) =>
  Layer.unwrap(
    Effect.map(databaseLayers(filename, settings, projectRoot), ({ sealed, sqlite, refused }) =>
      Layer.provide(sealed, sqlite).pipe(
        Layer.catchTag("SqlError", (error) =>
          Layer.effectContext<Stores | ProjectBinding, CommandFailed, never>(refused(error)),
        ),
      ),
    ),
  )

// The server and spindle key read api_keys through the stores' keyed client. recover reads the server lease through it
// (client API design note rule 2). Other commands never hold it.
export const openKeyedDatabase = (filename: string, settings?: Configuration["settings"], projectRoot?: string) =>
  Layer.unwrap(
    Effect.map(databaseLayers(filename, settings, projectRoot), ({ sealed, sqlite, refused }) =>
      Layer.provideMerge(sealed, sqlite).pipe(
        Layer.catchTag("SqlError", (error) =>
          Layer.effectContext<Stores | ProjectBinding | SqlClient, CommandFailed, never>(refused(error)),
        ),
      ),
    ),
  )

// M4-3b fix round 2: a flag's seconds as whole milliseconds, rounded once, so every limit or deadline built from a
// duration flag holds an integer. 1.001 seconds is 1000.9999999999999 milliseconds in floating point.
export const millisOf = (seconds: number) => Math.round(seconds * 1000)

// M4-3b fix round 3: every duration flag refuses a value under 1 ms, which would end each call before its code runs, or
// past the milliseconds a deadline counts exactly, before the command starts. M4-3b fix round 4: the minimum is exact,
// so 0.0005 is refused although it rounds to 1 ms, and an accepted value is whole milliseconds from then on, so a
// definition load waits as long as a hook, a tool or a request does for the same value.
const countable = (seconds: number) => seconds >= 0.001 && Number.isSafeInteger(millisOf(seconds))
const secondsRange = (flag: string) => `${flag} takes a number of seconds from 0.001 to 9007199254740`
export const secondsFlag = (name: string) =>
  Flag.Finite(name).pipe(
    Flag.filter(countable, () => secondsRange(`--${name}`)),
    Flag.map((seconds) => millisOf(seconds) / 1000),
  )

export const loadTimeoutFlag = secondsFlag("load-timeout").pipe(
  Flag.withDescription("Seconds one definition file or package loader may take. The default is 30."),
  Flag.withDefault(30),
)

export const commandRegistry = (root: string, seconds: number, publicationTarget?: PublicationTarget) =>
  Layer.effect(
    Registry,
    Effect.flatMap(loadOperatorConfig, ({ routes }) =>
      isolateDefinitionLoads(
        seconds,
        Effect.provide(Registry, Registry.layer(root, routes, publicationTarget)),
        describeCause,
      ),
    ).pipe(
      Effect.map(({ value, faults }) => ({
        ...value,
        issues: [
          ...value.issues,
          ...faults.map(({ file, reason }) => issue("definition_load_failed", file, "", reason)),
        ],
      })),
    ),
  )

export const deliveryFlags = {
  loadTimeout: loadTimeoutFlag,
  message: Flag.String("message").pipe(Flag.withAlias("m"), Flag.withDescription("The message from the human side")),
  dir: Flag.String("dir").pipe(Flag.withDescription("The project directory that holds agents/"), Flag.withDefault(".")),
  script: Flag.String("script").pipe(
    Flag.withDescription("Answer from a JSON script of responses instead of calling the model's provider"),
    Flag.optional,
  ),
  trace: Flag.Boolean("trace").pipe(Flag.withDescription("Print each phase of each step"), Flag.withDefault(false)),
  dumpRequests: Flag.Boolean("dump-requests").pipe(
    Flag.withDescription("Print each provider request as JSON, with secret values redacted"),
    Flag.withDefault(false),
  ),
  toolTimeout: Flag.String("tool-timeout").pipe(
    Flag.withDescription(
      "Set a tool call limit in seconds. Repeat with NAME=SECONDS for a named tool. Defaults to no limit.",
    ),
    Flag.atLeast(0),
  ),
  hookTimeout: secondsFlag("hook-timeout").pipe(
    Flag.withDescription("Seconds one hook call may run before the run goes on without it. The default is 30."),
    Flag.optional,
  ),
  providerOptions: Flag.String("provider-options").pipe(
    Flag.withDescription("A JSON object of provider options for this send, over the model's and the prompt's"),
    Flag.optional,
  ),
  providerOption: Flag.String("provider-option").pipe(
    Flag.withDescription("One provider option as KEY=JSON, over --provider-options. Repeat for more keys."),
    Flag.atLeast(0),
  ),
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  Predicate.isObject(value) && !Array.isArray(value)

const parsedJson = (text: string): { readonly value: unknown } | undefined => {
  try {
    return { value: JSON.parse(text) }
  } catch {
    return undefined
  }
}

// Rule 9: the request tier of providerOptions. Each value is plain JSON, and the flag text is never echoed, because
// it may hold a credential.
export const requestProviderOptions = Effect.fnUntraced(function* (
  json: Option.Option<string>,
  pairs: readonly string[],
) {
  if (Option.isNone(json) && pairs.length === 0) {
    return undefined
  }
  const base = Option.isSome(json) ? parsedJson(json.value) : { value: {} }
  if (base === undefined || !isPlainObject(base.value)) {
    return yield* fail("--provider-options must be a JSON object")
  }
  const options: Record<string, unknown> = {}
  for (const key of Object.keys(base.value)) {
    Object.defineProperty(options, key, {
      value: base.value[key],
      enumerable: true,
      writable: true,
      configurable: true,
    })
  }
  for (const [index, pair] of pairs.entries()) {
    const at = pair.indexOf("=")
    const value = at > 0 ? parsedJson(pair.slice(at + 1)) : undefined
    if (value === undefined) {
      return yield* fail(`--provider-option ${index + 1} must be KEY=JSON`)
    }
    // A key such as __proto__ stays an own property, as JSON.parse would make it.
    Object.defineProperty(options, pair.slice(0, at), {
      value: value.value,
      enumerable: true,
      writable: true,
      configurable: true,
    })
  }
  return options
})

const toolTimeoutFor = Effect.fnUntraced(function* (values: readonly string[], echo: boolean) {
  if (values.length === 0) {
    return undefined
  }
  const { definitions } = yield* Registry
  // Server rule 40: an effect is named by its qualified name too.
  const names = new Set(
    definitions
      .filter(
        (d) =>
          d.kind === "tool" ||
          d.kind === "prompt" ||
          d.kind === "effect" ||
          (isAgentTool(d) && d.value.exposeAsTool === true),
      )
      .map((d) => d.qualifiedName),
  )
  const named: Record<string, number> = {}
  let all: number | undefined
  for (const value of values) {
    const parts = value.split("=")
    const name = parts.length === 1 ? undefined : parts[0]
    if (parts.length > 2 || name === "" || parts.at(-1) === "") {
      return yield* fail("--tool-timeout takes SECONDS or NAME=SECONDS")
    }
    const seconds = Number(parts.at(-1))
    if (!countable(seconds)) {
      return yield* fail(secondsRange("--tool-timeout"))
    }
    const millis = millisOf(seconds)
    if (name === undefined) {
      all = millis
    } else {
      const label = JSON.stringify(name)
      if (!names.has(name)) {
        return yield* fail(`--tool-timeout names no tool in this project${echo ? ` called ${label}` : ""}`)
      }
      if (Object.hasOwn(named, name)) {
        return yield* fail(`--tool-timeout sets the limit for ${echo ? label : "a tool"} twice`)
      }
      named[name] = millis
    }
  }
  // Server rule 23: the limits a send stores on its tree's root, in milliseconds.
  return { named, ...(all !== undefined && { all }) }
})

export const isModelMessage = (message: Message, initialModelRole: Message["role"]) =>
  message.role === initialModelRole ||
  Predicate.isNotNullish(message.prompt) ||
  (message.metadata?.queued === true && Predicate.isNotNullish(message.tool_calls))

// Whether spindle run and spindle chat print a message event of the run: a tool result, a handler's reply, or a model's
// message. Both commands decide from these fields alone.
export const printsEvent = (
  event: { readonly message: Message; readonly handlerOutput?: boolean | undefined },
  modelRole: Message["role"],
) => event.message.role === "tool" || event.handlerOutput === true || isModelMessage(event.message, modelRole)

// Design note rule 33: a registry-backed command's key comes from the startup record its registry took, so the command
// reads neither setting again.
// Server rule 23: the project is its root's canonical path, so a symlink to it opens the same database.
export const registryDatabase = <A, E, R>(
  filename: string,
  root: string,
  open: (filename: string, settings: Configuration["settings"], projectRoot: string) => Layer.Layer<A, E, R>,
) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const { configuration } = yield* Registry
      // Audit finding 9: a root that cannot be resolved opens nothing, so no other path is ever recorded.
      const canonical = yield* Effect.flatMap(FileSystem.FileSystem, (fs) => fs.realPath(root)).pipe(
        Effect.catch((error) => fail(`cannot resolve the project directory ${root}: ${describeCause(error)}`)),
      )
      return open(filename, configuration.settings, canonical)
    }),
  )

const ownerSides = (owner: Parameters<typeof prepareSides>[0], stored: Thread | undefined, known: Secrets) =>
  Effect.ignore(
    Effect.flatMap(
      stored ? Effect.orElseSucceed(handoffEntryEnv(stored, stored.agentId), () => undefined) : Effect.undefined,
      (env) => prepareSides(owner, known, env),
    ),
  )

export const definitionErrors = (root: string) =>
  Effect.gen(function* () {
    const { issues } = yield* validate
    const errors = issues.filter((entry) => entry.severity === "error")
    for (const entry of errors) {
      yield* Console.error(`${entry.code} ${entry.file}${entry.path === "" ? "" : `:${entry.path}`} ${entry.message}`)
    }
    if (errors.length) {
      return yield* fail(`${root} has ${plural(errors.length, "definition error")}`)
    }
  })

// Server rule 23: what this process prints and notes for every run it claims, whichever send's tree it belongs to, and
// --hook-timeout in seconds, which a send stores on its tree's root with the tool limits.
interface ProcessOptions {
  readonly observe?: (role: Message["role"]) => (event: ExecutionEvent) => Effect.Effect<void>
  readonly onHold?: ExecutionOptions["onHold"]
  readonly hookTimeout?: number | undefined
}

// The supervisor's defaults that every run this process claims uses: its observer, its hold note, its local provider,
// and the limits its sends store on their trees' roots (server rule 23).
const processDefaults = (
  own: ProcessOptions,
  role: Message["role"],
  toolLimits: ExecutionOptions["toolLimits"],
  provider: ExecutionOptions["provider"],
): ExecutionOptions => ({
  ...(toolLimits && { toolLimits }),
  ...(own.hookTimeout !== undefined && { hookLimit: millisOf(own.hookTimeout) }),
  ...(own.observe && { observe: own.observe(role) }),
  ...(own.onHold && { onHold: own.onHold }),
  ...(provider && { provider }),
})

export const withProject = <A, E, R>(
  dir: string,
  db: string,
  target: { agent: string; resume?: string | undefined } | { thread: string },
  script: Option.Option<string>,
  toolTimeouts: readonly string[],
  loadTimeout: number,
  secrets: Set<string>,
  body: (role: Message["role"], filename: string, known: Secrets) => Effect.Effect<A, E, R>,
  own: ProcessOptions = {},
) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const root = path.resolve(dir)
    const filename = db === ":memory:" ? db : path.resolve(db)
    if ("agent" in target && target.resume !== undefined && filename === ":memory:") {
      return yield* fail("--thread needs --db")
    }
    const threadId = "agent" in target ? target.resume : target.thread
    let known = newSecrets(secrets)
    // Quality review, finding 7: the command opens its database once, at its first use, and every later step uses it.
    const built = yield* Effect.cached(Layer.build(registryDatabase(filename, root, openDatabase)))
    // M4-3b fix round 4: a thread lives only in a database that already exists, so a command that names one creates none.
    const prepareDatabase = Effect.gen(function* () {
      if (threadId === undefined) {
        return
      }
      const exists = (yield* FileSystem.FileSystem).exists(filename).pipe(Effect.orElseSucceed(() => true))
      if (!(yield* exists)) {
        return yield* fail(`no thread ${threadId} in ${filename}`)
      }
      known = yield* loadThreadSecrets(threadId, known).pipe(Effect.provide(yield* built))
    })
    const ownerOf = Effect.fnUntraced(function* (id: string) {
      const owner = ThreadStore.use((store) => store.getThread(id)).pipe(Effect.provide(yield* built))
      return yield* Effect.catchTag(owner, "ThreadNotFound", () => fail(`no thread ${id} in ${filename}`))
    })
    return yield* Effect.gen(function* () {
      yield* learnRegistrySecrets(known)
      const requested = "agent" in target ? yield* lookup("agent", target.agent, undefined) : undefined
      // M4-3b final check: the flags are checked before the database opens, because opening it migrates a legacy file
      // and binds it to this command's key, which a refused command must never do. A named thread's stored secrets are
      // not known yet, so its command's messages echo none of the caller's text (rule 17).
      const echo = threadId === undefined
      const toolLimits = yield* toolTimeoutFor(toolTimeouts, echo)
      const provider = Option.isSome(script) ? yield* loadScript(path.resolve(script.value), echo) : undefined
      yield* prepareDatabase
      const { agent, stored } =
        "agent" in target
          ? { agent: target.agent, stored: target.resume === undefined ? undefined : yield* ownerOf(target.resume) }
          : yield* Effect.map(ownerOf(target.thread), (thread) => ({ agent: thread.agentId, stored: thread }))
      const owner = stored?.agentId
      const ownerDefinition = owner === undefined ? requested : yield* assignedAgent(owner)
      if (ownerDefinition) {
        yield* ownerSides(ownerDefinition, stored, known)
      }
      const assigned = !("agent" in target) || (!requested && owner === agent)
      yield* definitionErrors(root)
      // Audit finding 9: the project has loaded, so an unbound file records it before the command writes anything.
      yield* Effect.flatMap(ProjectBinding, (binding) => binding.bind).pipe(Effect.provide(yield* built))
      const side = otherSide(senderSide(yield* loadAgent(agent, assigned)))
      const role = roleOf(side)
      const supervisor = supervisorLayer({ secrets, ...processDefaults(own, role, toolLimits, provider) })
      const stores = Layer.succeedContext(yield* built)
      return yield* body(role, filename, known).pipe(Effect.provide(Layer.provideMerge(supervisor, stores)))
    }).pipe(Effect.provide(commandRegistry(root, loadTimeout)))
  }).pipe(Effect.scoped)

const PackageJson = Schema.fromJsonString(Schema.Struct({ version: Schema.String }))

export const packageVersion = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const file = yield* path.fromFileUrl(new URL("../../package.json", import.meta.url))
  const { version } = yield* Schema.decodeEffect(PackageJson)(yield* fs.readFileString(file))
  return version
})
