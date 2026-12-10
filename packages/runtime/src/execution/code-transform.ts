import type { CodeExecutionError } from "@standardagents/spec"
import { parse } from "acorn"
import type { AnyNode } from "acorn"
import { transformSync } from "amaro"
import { Predicate } from "effect"
import { moduleBindings } from "#runtime/execution/code-exports.ts"
import type { ModuleEdge, ModuleExport } from "#runtime/execution/code-exports.ts"
import { segments } from "#runtime/execution/code-paths.ts"
import { moduleScope } from "#runtime/execution/code-scope.ts"
import { describeCause } from "#runtime/untrusted.ts"

const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
const VLQ_SHIFT = 5
const VLQ_CONTINUE = 32
const ACORN_LOCATION = / \(\d+:\d+\)$/u

// One source map v3 segment field list: generated column, source index, source line, source column, and name.
const decodeSegment = (segment: string) => {
  const fields: number[] = []
  let value = 0
  let shift = 0
  for (const char of segment) {
    const digit = BASE64.indexOf(char)
    value += (digit % VLQ_CONTINUE) * 2 ** shift
    if (digit >= VLQ_CONTINUE) {
      shift += VLQ_SHIFT
      continue
    }
    fields.push(value % 2 === 1 ? -Math.floor(value / 2) : Math.floor(value / 2))
    value = 0
    shift = 0
  }
  return fields
}

const BLANK = /\s/u

// The column in the original line that the generated text from a segment to the error reaches. Amaro may rewrite the
// whitespace between tokens, so only non-blank characters are matched, and a mismatch keeps the segment's column.
const walk = (source: string, from: number, between: string) => {
  let at = from
  const skipBlanks = () => {
    while (at < source.length && BLANK.test(source.charAt(at))) {
      at++
    }
  }
  for (const char of between) {
    if (BLANK.test(char)) {
      continue
    }
    skipBlanks()
    if (!source.startsWith(char, at)) {
      return from
    }
    at += char.length
  }
  skipBlanks()
  return at
}

// Rule 10: maps a 1-based line and 0-based column of the erased JavaScript back to the TypeScript the caller wrote.
const original = (erased: { code: string; mappings: string; source: string }, line: number, column: number) => {
  const state = [0, 0, 0, 0]
  let found: { line: number; column: number; generated: number } | undefined
  for (const [index, text] of erased.mappings.split(";").entries()) {
    state[0] = 0
    for (const segment of text.split(",").filter(Boolean)) {
      const fields = decodeSegment(segment)
      for (const [at, delta] of fields.slice(0, 4).entries()) {
        state[at] = (state[at] ?? 0) + delta
      }
      const [generated = 0, , sourceLine = 0, sourceColumn = 0] = state
      if (index === line - 1 && fields.length >= 4 && generated <= column) {
        found = { line: sourceLine + 1, column: sourceColumn, generated }
      }
    }
    if (index === line - 1) {
      break
    }
  }
  if (found === undefined) {
    return undefined
  }
  const between = (erased.code.split("\n")[line - 1] ?? "").slice(found.generated, column)
  const sourceLine = erased.source.split("\n")[found.line - 1] ?? ""
  return { line: found.line, column: walk(sourceLine, found.column, between) }
}

// column is 1-based, as CodeExecutionError reports it.
const syntaxError = (message: string, filename: string, at?: { line: number; column: number }): CodeExecutionError => ({
  name: "SyntaxError",
  message,
  filename,
  ...(at && { line: at.line, column: at.column }),
})

interface Erased {
  readonly code: string
  readonly source: string
  readonly mappings: string
}

const field = (error: unknown, key: string): unknown =>
  Predicate.isObject(error) ? Reflect.get(error, key) : undefined

// Anything but printable ASCII and a carriage return.
const WIDE = /[^ -~\r]/u
const WIDE_ALL = /[^ -~\r]/gu

// amaro counts a syntax error's column in display cells. A line with a tab or a wider character is narrowed to ASCII of
// the same UTF-16 length and erased again, and the column of the same error there is the UTF-16 one.
const utf16SyntaxColumn = (
  source: string,
  filename: string,
  error: { line: number; column: number; message: unknown },
) => {
  const lines = source.split("\n")
  const text = lines[error.line - 1]
  if (text === undefined || !WIDE.test(text)) {
    return error.column
  }
  lines[error.line - 1] = text.replaceAll(WIDE_ALL, (char) => (BLANK.test(char) ? " " : "a".repeat(char.length)))
  try {
    transformSync(lines.join("\n"), { mode: "transform", filename })
  } catch (error_) {
    const column = field(error_, "startColumn")
    const same = field(error_, "startLine") === error.line && field(error_, "message") === error.message
    return same && typeof column === "number" ? column : error.column
  }
  return error.column
}

// amaro throws a plain object with the location of a TypeScript syntax error, its column 0-based.
const erase = (source: string, filename: string): Erased | CodeExecutionError => {
  try {
    const { code, map } = transformSync(source, { mode: "transform", sourceMap: true, filename })
    const parsed: unknown = map === undefined ? undefined : JSON.parse(map)
    const mappings = Predicate.isObject(parsed) ? Reflect.get(parsed, "mappings") : undefined
    return { code, source, mappings: typeof mappings === "string" ? mappings : "" }
  } catch (error) {
    const line = field(error, "startLine")
    const column = field(error, "startColumn")
    const message = field(error, "message")
    const at =
      typeof line === "number" && typeof column === "number"
        ? { line, column: utf16SyntaxColumn(source, filename, { line, column, message }) + 1 }
        : undefined
    return syntaxError(typeof message === "string" ? message : "Invalid TypeScript syntax", filename, at)
  }
}

// Code execution design note rule 12: every module name and identifier the runtime generates starts with this, and
// a run's generated modules live under __spindle_<32 hex digits>/, a prefix drawn fresh for each run.
const INTERNAL = "__spindle_"
const NONCE_BYTES = 16
const NAME_BYTES = 4
const RELATIVE = /^\.\.?\//u

const randomHex = (bytes: number) =>
  Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (byte) => byte.toString(16).padStart(2, "0")).join("")

// imports maps each options.imports specifier to an object with one own key per export name; linking reads only the
// keys, and the values reach the isolate through the carrier. globals names each module-scope global.
export interface ModuleGraph {
  readonly prefix: string
  readonly filename: string
  readonly language: "typescript" | "javascript"
  readonly modules: Readonly<Record<string, string>>
  readonly imports: Readonly<Record<string, Readonly<Record<string, unknown>>>>
  readonly globals: readonly string[]
}

export const moduleGraph = (request: Omit<ModuleGraph, "prefix">): ModuleGraph => ({
  prefix: `${INTERNAL}${randomHex(NONCE_BYTES)}/`,
  filename: request.filename,
  language: request.language,
  modules: request.modules,
  imports: request.imports,
  globals: request.globals,
})

export const metaName = (graph: ModuleGraph) => `${graph.prefix}meta`
export const globalsName = (graph: ModuleGraph) => `${graph.prefix}globals`
const entryName = (graph: ModuleGraph) => `${graph.prefix}entry`
export const runnerName = (graph: ModuleGraph) => `${graph.prefix}run`

// Rule 13: the module the host evaluates. Its namespace has only namespace, so a then the entry exports is never called
// when module evaluation settles with the namespace.
export const runnerModule = (graph: ModuleGraph) =>
  `import * as ns from ${JSON.stringify(entryName(graph))}\nexport const namespace = ns`
const importName = (graph: ModuleGraph, index: number) => `${graph.prefix}import/${index}`

// Rule 12: the module a specifier names from the module base, or undefined when the graph has none. A bare specifier
// names an options.imports entry, and a relative one an options.modules path inside the graph root, resolved from the
// directory of base: the entry filename's, which is the root for <runCode>, or a module path's.
export const resolveModule = (graph: ModuleGraph, base: string, specifier: string): string | undefined => {
  if (specifier.startsWith(graph.prefix)) {
    return specifier === entryName(graph) ? graph.filename : specifier
  }
  if (!RELATIVE.test(specifier)) {
    const index = Object.keys(graph.imports).indexOf(specifier)
    return index === -1 ? undefined : importName(graph, index)
  }
  const path = segments(specifier, (segments(base) ?? []).slice(0, -1))
  const key = path && `./${path.join("/")}`
  return key !== undefined && Object.hasOwn(graph.modules, key) ? key : undefined
}

type Place = (line: number, column: number) => { line: number; column: number }

// One resolved static edge of a module. target is the module name the specifier resolves to.
export interface Link {
  readonly specifier: string
  readonly target: string
  readonly names: readonly string[]
  readonly star: boolean
  readonly at: { readonly line: number; readonly column: number } | undefined
}

// Rules 11 and 12: a static edge to a module the graph lacks fails to link at its opening quote. NUL and the internal
// prefix are refused before QuickJS reads the text, since its C strings end at NUL and generated modules live under the
// prefix.
const linksOf = (graph: ModuleGraph, name: string, edges: readonly ModuleEdge[], place: Place) => {
  const links: Link[] = []
  for (const { source, names, star } of edges) {
    const specifier = String(source.value)
    const at = source.loc ? place(source.loc.start.line, source.loc.start.column) : undefined
    const refused = specifier.includes("\0") || specifier.startsWith(INTERNAL)
    const target = refused ? undefined : resolveModule(graph, name, specifier)
    if (target === undefined) {
      return { name: "Error", message: `Cannot find module '${specifier}'`, specifier, filename: name, ...at }
    }
    links.push({ specifier, target, names, star, at })
  }
  return links
}

// meta replaces an import.meta, load replaces the import keyword of an import(), and importer goes inside its (.
interface Edit {
  readonly start: number
  readonly end: number
  readonly kind: "meta" | "load" | "importer"
}

interface Found {
  readonly code: string
  readonly names: Set<string>
  readonly edits: Edit[]
}

const isNode = (value: unknown): value is AnyNode =>
  Predicate.isObject(value) && typeof Reflect.get(value, "type") === "string"

// The blanks and comments between import and the ( of an import() call. Acorn's node.source leaves out any parentheses
// around the specifier, so the ( is found in the text between the keyword and the specifier.
const IMPORT_HEAD = /^(?:\s|\/\/[^\n\r\u2028\u2029]*|\/\*[\s\S]*?\*\/)*\(/u
const IMPORT_KEYWORD = "import".length

// Collects every identifier name, each import.meta, and each import() call's keyword and opening parenthesis.
const scan = (node: unknown, found: Found): void => {
  if (Array.isArray(node)) {
    for (const item of node) {
      scan(item, found)
    }
    return
  }
  if (!isNode(node)) {
    return
  }
  if (node.type === "Identifier") {
    found.names.add(node.name)
  } else if (node.type === "MetaProperty" && node.meta.name === "import") {
    found.edits.push({ start: node.start, end: node.end, kind: "meta" })
  } else if (node.type === "ImportExpression") {
    const head = node.start + IMPORT_KEYWORD
    const inside = head + (IMPORT_HEAD.exec(found.code.slice(head, node.source.start))?.[0].length ?? 1)
    found.edits.push({ start: node.start, end: head, kind: "load" }, { start: inside, end: inside, kind: "importer" })
  }
  for (const value of Object.values(node)) {
    scan(value, found)
  }
}

const fresh = (kind: string, taken: ReadonlySet<string>) => {
  let name = `${INTERNAL}${kind}_${randomHex(NAME_BYTES)}`
  while (taken.has(name)) {
    name = `${INTERNAL}${kind}_${randomHex(NAME_BYTES)}`
  }
  return name
}

// Rule 11: each import.meta becomes one identifier bound to the module's frozen meta object, and each import(x) becomes
// load((v) => import(v), x), keeping any parentheses and comments around x, so the specifier is checked once coerced while import still resolves from this module.
// The bindings come from import lines appended after the code, which leaves every original line where it was. Rule 17:
// every global the module does not declare at its top level comes from the globals module.
const rewrite = (graph: ModuleGraph, name: string, code: string, found: Found, declared: ReadonlySet<string>) => {
  const meta = fresh("meta", found.names)
  const load = fresh("load", found.names)
  const edits = found.edits
    .toSorted((a, b) => a.start - b.start)
    .map((edit) => ({ ...edit, text: { meta, load, importer: "(v) => import(v), " }[edit.kind] }))
  const parts: string[] = []
  let at = 0
  for (const edit of edits) {
    parts.push(code.slice(at, edit.start), edit.text)
    at = edit.end
  }
  const index = [graph.filename, ...Object.keys(graph.modules)].indexOf(name)
  const globals = graph.globals.filter((global) => !declared.has(global))
  parts.push(
    code.slice(at),
    `\nimport { m${index} as ${meta}, load as ${load} } from ${JSON.stringify(metaName(graph))}\n`,
    globals.length > 0 ? `import { ${globals.join(", ")} } from ${JSON.stringify(globalsName(graph))}\n` : "",
  )
  return { code: parts.join(""), edits }
}

const lineStarts = (text: string) => {
  const starts = [0]
  for (let at = text.indexOf("\n"); at !== -1; at = text.indexOf("\n", at + 1)) {
    starts.push(at + 1)
  }
  return starts
}

// The offset before the rewrite that an offset after it came from. Inserted text maps to the start of what it replaced.
const beforeEdits = (edits: readonly (Edit & { readonly text: string })[], offset: number) => {
  let delta = 0
  for (const edit of edits) {
    const start = edit.start + delta
    if (offset < start) {
      break
    }
    if (offset < start + edit.text.length) {
      return edit.start
    }
    delta += edit.text.length - (edit.end - edit.start)
  }
  return offset - delta
}

export interface PreparedModule {
  readonly code: string
  readonly links: readonly Link[]
  // Each own or re-exported binding of the module, keyed by its exported name.
  readonly exports: ReadonlyMap<string, ModuleExport>
  // Rule 14: a 1-based line and 0-based UTF-16 column of code, mapped to the 1-based line and column the caller wrote.
  readonly locate: (line: number, column: number) => { line: number; column: number } | undefined
}

const UNDEFINED_EXPORT = /^Export '(?<name>.+)' is not defined/u

// Rule 17: a module may export a global it does not declare. Acorn refuses an export with no local binding, so each
// global it names is imported on a line after the code, which leaves every original location in place, and that import
// is dropped from the program the rest of preparation reads.
const parseWithGlobals = (code: string, globals: readonly string[]) => {
  const needed: string[] = []
  for (;;) {
    const text = needed.length === 0 ? code : `${code}\nimport { ${needed.join(", ")} } from ""\n`
    try {
      const program = parse(text, { ecmaVersion: "latest", sourceType: "module", locations: true })
      if (needed.length > 0) {
        program.body.pop()
      }
      return program
    } catch (error) {
      const message = field(error, "message")
      const name = typeof message === "string" ? UNDEFINED_EXPORT.exec(message)?.groups?.name : undefined
      if (name === undefined || !globals.includes(name) || needed.includes(name)) {
        throw error
      }
      needed.push(name)
    }
  }
}

const parseModule = (code: string, filename: string, place: Place, globals: readonly string[]) => {
  try {
    return parseWithGlobals(code, globals)
  } catch (error) {
    const loc: unknown = Predicate.isObject(error) ? Reflect.get(error, "loc") : undefined
    const line = Predicate.isObject(loc) ? Reflect.get(loc, "line") : undefined
    const column = Predicate.isObject(loc) ? Reflect.get(loc, "column") : undefined
    const at = typeof line === "number" && typeof column === "number" ? place(line, column) : undefined
    return syntaxError(describeCause(error, "Invalid JavaScript syntax").replace(ACORN_LOCATION, ""), filename, at)
  }
}

// Rules 10 to 12: erases TypeScript, parses one ES module, resolves its static edges, and rewrites import.meta and
// import(). A failure is a link error at the line and column of the source the caller passed.
export const prepareModule = (
  graph: ModuleGraph,
  name: string,
  source: string,
): PreparedModule | CodeExecutionError => {
  const erased = graph.language === "typescript" ? erase(source, name) : { code: source }
  if (!("code" in erased)) {
    return erased
  }
  const place: Place = (line, column) => {
    const at = ("mappings" in erased ? original(erased, line, column) : undefined) ?? { line, column }
    return { line: at.line, column: at.column + 1 }
  }
  const program = parseModule(erased.code, name, place, graph.globals)
  if (!("body" in program)) {
    return program
  }
  const { edges, exports } = moduleBindings(program)
  const links = linksOf(graph, name, edges, place)
  if (!Array.isArray(links)) {
    return links
  }
  const found: Found = { code: erased.code, names: new Set(), edits: [] }
  scan(program, found)
  const { code, edits } = rewrite(graph, name, erased.code, found, moduleScope(program))
  const after = lineStarts(code)
  const before = lineStarts(erased.code)
  const locate = (line: number, column: number) => {
    const start = after[line - 1]
    const offset = start === undefined ? undefined : beforeEdits(edits, start + column)
    if (offset === undefined || offset > erased.code.length) {
      return undefined
    }
    const index = before.findLastIndex((lineStart) => lineStart <= offset)
    return place(index + 1, offset - (before[index] ?? 0))
  }
  return { code, links, exports, locate }
}

// Rule 11: the meta module runs before any module the caller wrote, since each of them imports it, so it keeps the
// isolate's own intrinsics. It freezes each module's import.meta and each options.imports value, with every object it
// reaches through properties and Map and Set entries, a typed array or DataView's object aside since freezing one with
// elements throws. Its load checks a dynamic specifier once coerced: NUL would cut QuickJS's C string short, and the
// internal prefix is reserved.
const META_PRELUDE = String.raw`const { freeze, getPrototypeOf } = Object
const { apply, deleteProperty, ownKeys } = Reflect
const { includes, startsWith } = String.prototype
const toText = String
const { isView } = ArrayBuffer
const reject = Promise.reject.bind(Promise)
const Refused = TypeError
const MapProto = Map.prototype, SetProto = Set.prototype
const { forEach: mapEach } = MapProto, { forEach: setEach, add: setAdd, has: setHas } = SetProto
const seen = new Set()
const deep = (value) => {
  if ((typeof value !== "object" && typeof value !== "function") || value === null || isView(value) ||
    apply(setHas, seen, [value])) return value
  apply(setAdd, seen, [value])
  freeze(value)
  const keys = ownKeys(value)
  for (let i = 0; i < keys.length; i++) deep(value[keys[i]])
  const prototype = getPrototypeOf(value)
  if (prototype === MapProto) apply(mapEach, value, [(entry, key) => { deep(key); deep(entry) }])
  if (prototype === SetProto) apply(setEach, value, [(entry) => { deep(entry) }])
  return value
}
export const load = (importer, specifier) => {
  let text
  try {
    if (typeof specifier === "symbol") throw new Refused("Cannot convert a Symbol value to a module specifier")
    text = toText(specifier)
  } catch (error) {
    return reject(error)
  }
  if (apply(includes, text, ["\0"]) || apply(startsWith, text, ["__spindle_"])) {
    return reject(new Refused("Cannot import a module with a NUL or reserved specifier"))
  }
  return importer(text)
}`

// carrier names the global the host sets before evaluation to the decoded globals and imports. The meta module reads
// and deletes it, so an error that leaves it set came before any module ran: a link error.
export const metaModule = (graph: ModuleGraph, carrier: string) =>
  [
    META_PRELUDE,
    `const carried = globalThis[${JSON.stringify(carrier)}]`,
    `deleteProperty(globalThis, ${JSON.stringify(carrier)})`,
    "export const g = carried.globals",
    ...[graph.filename, ...Object.keys(graph.modules)].map(
      (name, index) => `export const m${index} = freeze({ url: ${JSON.stringify(`sandbox:${name}`)} })`,
    ),
    ...Object.keys(graph.imports).map(
      (specifier, index) => `export const i${index} = deep(carried.imports[${JSON.stringify(specifier)}])`,
    ),
  ].join("\n")

// Rule 17: each global as a binding of its own. Every global is an identifier that does not start with __spindle_.
export const globalsModule = (graph: ModuleGraph) =>
  [
    `import { g as ${INTERNAL}g } from ${JSON.stringify(metaName(graph))}`,
    ...graph.globals.map((global) => `export const ${global} = ${INTERNAL}g[${JSON.stringify(global)}]`),
  ].join("\n")

// Rule 12: an options.imports entry as an ES module that exports each own enumerable key of its frozen value.
export const importModule = (graph: ModuleGraph, index: number) => {
  const keys = Object.keys(Object.values(graph.imports)[index] ?? {})
  return [
    `import { i${index} as value } from ${JSON.stringify(metaName(graph))}`,
    ...keys.map((key, at) => `const e${at} = value[${JSON.stringify(key)}]`),
    `export { ${keys.map((key, at) => `e${at} as ${JSON.stringify(key)}`).join(", ")} }`,
  ].join("\n")
}

// Rule 14: what a caller must not see in a diagnostic: generated module names and identifiers, the lockdown script,
// and the host's paths and frames. NUL is spelled out first, so a later pattern sees it as text.
const SCRUBBED: readonly (readonly [RegExp, string])[] = [
  [/\0/gu, String.raw`\0`],
  [/__spindle_[\da-f]{32}\/[^\s"'`)]*/giu, "[internal]"],
  [/__spindle_\w*/giu, "[internal]"],
  [/<lockdown>/giu, "[internal]"],
  [/node:internal[^\s"'`)]*/giu, "[internal]"],
  [/file:\/\/\/[^\s"'`)]*/giu, "[path]"],
  [/[a-z]:\\[^\s"'`)]*/giu, "[path]"],
  [/(?<![\w.~-])[/\\](?:Users|home|private|tmp|var|opt)[/\\][^\s"'`)]*/giu, "[path]"],
  [/[^\s"'`(]*node_modules[/\\][^\s"'`)]*/giu, "[path]"],
  [
    /[\w./-]*code-(?:host|execution|links|exports|paths|codec-guest|transform|marshal|scope|worker(?:-host|-bridge)?)\.[cm]?[jt]s(?::\d+)*/giu,
    "[internal]",
  ],
  [/wasm-function\[[^\]]*\]?/giu, "[internal]"],
]

const scrub = (text: string) => {
  let out = text
  for (const [pattern, replacement] of SCRUBBED) {
    out = out.replace(pattern, replacement)
  }
  return out
}

// Rule 14: scrubs every text field of a CodeExecutionError. A specifier that scrubs to nothing becomes a placeholder.
export const sanitizeError = (error: CodeExecutionError): CodeExecutionError => {
  const { name, message, stack, filename, specifier, ...rest } = error
  const shown = specifier === undefined ? undefined : scrub(specifier)
  return {
    ...rest,
    name: scrub(name),
    message: scrub(message),
    ...(stack !== undefined && { stack: scrub(stack) }),
    ...(filename !== undefined && { filename: scrub(filename) }),
    ...(shown !== undefined && { specifier: /\S/u.test(shown) ? shown : "[redacted]" }),
  }
}
