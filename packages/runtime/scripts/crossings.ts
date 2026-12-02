#!/usr/bin/env node

import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import process from "node:process"

const USAGE = `Usage: crossings [--all] [<source dir>]

Lists the sites in the runtime's source that build or pass a fact a thread crossing must keep: a write origin or its
chain, a secret set, a deadline, or the execution settings a run reports with, or that hand one of them to a control
or a handle on another thread. A site is a crossing when the expression around it names another thread, a chain, a
relayed handle, or the settings of a tree, or when it sits inside a ThreadState or ThreadControl member that a relayed
handle shares. A crossing is refused when that member is one a relayed handle refuses, and allowed otherwise. Prints
one line per crossing site, labelled allowed or refused, then the counts. With --all it prints the local sites too.
The source dir defaults to packages/runtime/src.

Design note: docs/design/subagents.md section 6a. This is a dev probe. It reads text, not types, so a site it cannot
see is one that does not spell a fact by these names, and review has to catch that.`

// Each fact and the spellings that build it or pass it on. A line that only declares a type is not a site.
const FACTS: ReadonlyArray<readonly [string, RegExp]> = [
  [
    "origin",
    /kind: "(?:handle|flow)"|:\s*WriteOrigin\s*=|\bcontextOrigin\(|[(,]\s*external\s*[,)]|(?:^\s*|,\s*)\{\s*flowId(?::\s*[\w.]+)?\s*\}|[(,]\s*origin\s*\)/,
  ],
  ["chain", /\bchain\??:\s*[a-z[(]|:\s*Chain\s*=|\bchainOf\(|\bwithInitialization\(|[(,]\s*[\w.?]*\.chain\s*[,)]/],
  [
    "secrets",
    /\bnewSecrets\(|\bloadThreadSecrets\(|\bsecrets\??:\s*[a-z[{(.]|\bsourceSecrets\b|[(,]\s*[\w.?]*\.secrets(?:\??\.values)?\s*[,)]|[(,]\s*secrets\s*,/,
  ],
  ["deadline", /\bnew Callback\(|\bdeadlineNanos\??:\s*[a-z(]|[(,]\s*[\w.?]*deadlineNanos\s*[,)]|^\s*deadlineNanos,/],
  ["settings", /\bchildOutput\(|\btree\.(?:open|wake)\(|\bopened\.set\(|\bthreadControl\(|\battach\(|\bclaimWith\(/],
  ["handle", /\b[a-z][\w.]*\.of\(|\brelayedState\(|\.direct\(|\.queueMessage\(|\.queueTool\(|\.runAgent\(/],
  // A write context carries the secret set and the origin into another thread's write pipeline.
  ["write", /\b(?:injectMessage|updateMessage|commitMessage)\(\s*write\b/],
]

// Words that name another thread, a handle on one, or the tree's settings.
const CROSSING =
  /\.of\(|\brelayedState\(|\.direct\(|\bgetChildThread\b|\bgetParentThread\b|\bchain\b|\bchainOf\b|(?<!\.\.)\.source\b|\bsourceSecrets\b|\breference\b|\bparentId\b|\bcall\.(?:secrets|chain|deadlineNanos)\b|\bchildOutput\(|\btree\.|\bopened\b|\bwithInitialization\(|\bthreadControl\(|\brelayed\b|\bdirect(?:Watermark|Execution)\b|\bdirect:/

// Design note rule C1: the members a relayed handle refuses, and the control method and the run that only a refused
// invokeTool reaches from a handle. A relayed handle is made by the same makeThreadState as a local one, so a site
// inside any of these members is reached by a relayed handle, which refuses before it gets there. Rule 28's stopSession
// and notifyParent are refused today and pass no fact.
const REFUSED = new Set([
  "invokeTool",
  "injectMessage",
  "updateMessage",
  "deleteMessage",
  "setEnv",
  "writeFile",
  "unlinkFile",
  "mkdirFile",
  "rmdirFile",
  "moveFile",
  "renameFile",
  "runAgent",
  "direct",
  "directExecution",
])

// The members a relayed handle keeps that pass a fact, and the admission they and the lifecycle calls share. A site
// inside one of them is an allowed crossing even when the text around it names no other thread, as in
// state.control.queueMessage.
const ALLOWED = new Set([
  "queueMessage",
  "queueTool",
  "terminate",
  "setValue",
  "env",
  "envType",
  "instanceEnv",
  "readFile",
  "readFileStream",
  "statFile",
  "readdirFile",
  "getFileStats",
  "grepFiles",
  "findFiles",
  "getFileThumbnail",
  "admit",
])

const MEMBER = /^\s*(?:async\s+)?([\w$]+)\s*(?::|\()/

const DECLARATION = [
  /^\s*(?:export\s+)?(?:const|let|function\*?|class)\s+([\w$]+)/,
  /^\s*(?:get\s+)?([\w$]+)\s*:\s*(?:async\s+)?(?:\(|Effect\.fn|[\w$]+\s*=>|function)/,
  /^\s*(?:async\s+|get\s+)?([\w$]+)\s*\([^)]*\)\s*(?::[^{]*)?\{\s*$/,
]

const isTypeOnly = (line: string) =>
  /^\s*(?:readonly\s+)?[\w$]+\??\s*:\s*(?:[A-Z"]|bigint\b|string\b|number\b|boolean\b)[^(=]*$/.test(line)

const isSkipped = (line: string) =>
  /^\s*(?:\/\/|\*|\/\*|\||import\b|export\s+type\b|type\b)/.test(line) || isTypeOnly(line)

// One line without its comment and its string contents, so an apostrophe in a comment cannot open a string.
const withoutStrings = (line: string) =>
  /^\s*(?:\/\/|\*|\/\*)/.test(line)
    ? ""
    : line.replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`/g, '""').replace(/\/\/.*$/, "")

const indent = (line: string) => line.length - line.trimStart().length

// The expression around a line: back to the bracket that holds it, and on until the brackets close again. Twelve lines
// before it are context, where a handle or a target thread is usually named.
const expressionAround = (lines: ReadonlyArray<string>, index: number) => {
  let start = index
  let depth = 0
  search: for (let i = index - 1; i >= Math.max(0, index - 15); i--) {
    const text = withoutStrings(lines[i] ?? "")
    for (let c = text.length - 1; c >= 0; c--) {
      const ch = text[c]
      if (ch === ")" || ch === "]" || ch === "}") depth++
      else if (ch === "(" || ch === "[" || ch === "{") {
        if (depth === 0) {
          start = i
          break search
        }
        depth--
      }
    }
  }
  let open = 0
  let end = index
  for (let i = start; i < Math.min(lines.length, index + 15); i++) {
    for (const ch of withoutStrings(lines[i] ?? "")) {
      if (ch === "(" || ch === "[" || ch === "{") open++
      else if (ch === ")" || ch === "]" || ch === "}") open--
    }
    end = i
    if (i >= index && open <= 0) break
  }
  return lines
    .slice(Math.max(0, start - 12), end + 1)
    .map(withoutStrings)
    .join("\n")
}

const declared = (line: string) => {
  for (const pattern of DECLARATION) {
    const name = pattern.exec(line)?.[1]
    if (name !== undefined) return name
  }
}

// The nearest declaration that holds the line, or the line's own declaration at the top level.
const enclosingName = (lines: ReadonlyArray<string>, index: number) => {
  const own = indent(lines[index] ?? "")
  for (let i = index - 1; i >= 0; i--) {
    const line = lines[i] ?? ""
    const name = indent(line) < own ? declared(line) : undefined
    if (name !== undefined) return name
  }
  return declared(lines[index] ?? "") ?? "(module)"
}

const memberIn = (line: string) => {
  const name = declared(line) ?? MEMBER.exec(line)?.[1]
  return name !== undefined && (REFUSED.has(name) || ALLOWED.has(name)) ? name : undefined
}

// The member or declaration of REFUSED or ALLOWED that the line opens, or else the nearest one whose body holds it,
// walking out through each enclosing scope.
const enclosingMember = (lines: ReadonlyArray<string>, index: number) => {
  const own = memberIn(lines[index] ?? "")
  if (own !== undefined) return own
  let limit = indent(lines[index] ?? "")
  for (let i = index - 1; i >= 0 && limit > 0; i--) {
    const line = lines[i] ?? ""
    // A line that opens with a closing bracket ends a parameter list or a block, so it holds no scope of its own.
    if (line.trim() === "" || /^\s*[)\]}]/.test(line) || indent(line) >= limit) continue
    limit = indent(line)
    const name = memberIn(line)
    if (name !== undefined) return name
  }
}

interface Site {
  readonly file: string
  readonly line: number
  readonly facts: ReadonlyArray<string>
  readonly name: string
  readonly crossing: boolean
  readonly refused: boolean
  readonly code: string
}

const sitesIn = (file: string, lines: ReadonlyArray<string>): Array<Site> => {
  const sites: Array<Site> = []
  lines.forEach((line, index) => {
    if (isSkipped(line)) return
    const facts = FACTS.filter(([, pattern]) => pattern.test(line)).map(([fact]) => fact)
    if (facts.length === 0) return
    const member = enclosingMember(lines, index)
    sites.push({
      file,
      line: index + 1,
      facts,
      name: member ?? enclosingName(lines, index),
      crossing: member !== undefined || CROSSING.test(expressionAround(lines, index)),
      refused: member !== undefined && REFUSED.has(member),
      code: line.trim(),
    })
  })
  return sites
}

// The scanner's own check: three known lines and how it must read them.
const selfCheck = () => {
  const relay = sitesIn("a.ts", [
    "const relay = (target: Thread) =>",
    "  relayedState(target, chain, state.control.of(target.id), threadId, state.secrets.values)",
  ])
  assert.deepEqual(relay[0]?.facts, ["secrets", "handle"])
  assert.equal(relay[0]?.crossing, true)
  const local = sitesIn("b.ts", [
    "export const prepareSteps = Effect.fnUntraced(function* (threadId: string, options: ExecutionOptions) {",
    "  const secrets = newSecrets(options.secrets)",
  ])
  assert.deepEqual(local[0]?.facts, ["secrets"])
  assert.equal(local[0]?.crossing, false)
  assert.equal(local[0]?.name, "prepareSteps")
  assert.equal(sitesIn("c.ts", ["  readonly deadlineNanos?: bigint | undefined"]).length, 0)
  const commented = sitesIn("d.ts", [
    "function relay() {",
    "  // the caller's chain",
    "  const origin: WriteOrigin = {",
    '    kind: "handle",',
    "  }",
    "  control.of(reference).queueMessage(message, secrets, origin)",
    "}",
  ])
  assert.equal(commented[0]?.crossing, true)
  assert.equal(commented[0]?.refused, false)
  // Design review note 17: a member that a relayed handle shares is a crossing even when its text names no other thread.
  const members = sitesIn("e.ts", [
    "  return {",
    "    runAgent: async (name) => {",
    "      return run(state.control.runAgent(agent.qualifiedName, origin))",
    "    },",
    "    queueMessage: (input) =>",
    "      run(state.control.queueMessage(input, state.secrets, origin)),",
    "  }",
  ])
  assert.deepEqual(
    members.map((site) => [site.name, site.crossing, site.refused]),
    [
      ["runAgent", true, true],
      ["queueMessage", true, false],
    ],
  )
}

const filesUnder = (dir: string): Array<string> =>
  fs
    .readdirSync(dir, { withFileTypes: true })
    .flatMap((entry) => {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) return entry.name === "platform" ? [] : filesUnder(full)
      return entry.name.endsWith(".ts") ? [full] : []
    })
    .sort()

const format = (site: Site) =>
  `${site.file}:${site.line}  ${site.facts.join(",")}  ${site.name}  ${site.code.length > 110 ? `${site.code.slice(0, 107)}...` : site.code}`

const main = () => {
  const args = process.argv.slice(2)
  if (args.includes("--help") || args.includes("-h")) {
    console.log(USAGE)
    return
  }
  selfCheck()
  const all = args.includes("--all")
  const root = path.resolve(args.find((arg) => !arg.startsWith("--")) ?? path.join(import.meta.dirname, "..", "src"))
  const sites = filesUnder(root).flatMap((file) =>
    sitesIn(path.relative(root, file), fs.readFileSync(file, "utf8").split("\n")),
  )
  const crossing = sites.filter((site) => site.crossing)
  for (const site of crossing) console.log(`${site.refused ? "refused" : "allowed"}  ${format(site)}`)
  const refused = crossing.filter((site) => site.refused).length
  console.log(
    `\n${crossing.length - refused} allowed crossing sites, ${refused} refused crossing sites, ${sites.length - crossing.length} local sites`,
  )
  if (all) for (const site of sites.filter((site) => !site.crossing)) console.log(`local  ${format(site)}`)
}

main()
