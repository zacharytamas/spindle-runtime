# Build a package API expert agent for coding agents

In this tutorial, you build `package_api_expert`, a Standard Agent Specification 0.2.0 specialist agent that answers TypeScript API questions from the packages installed in any repository's `node_modules`.

Coding agents frequently hit packages whose installed version differs from training weights. Effect 4.2.1 replaces v3 `Context.Tag` with `Context.Service` and folds `@effect/platform` into `effect/http`. Zod 4.6 adds `z.treeifyError` where v3 code used `.format()`. Reading `.d.ts` files inline inside a long coding session dumps tens of kilobytes of declaration text into the main thread and spends frontier-model turns chasing re-exports.

Delegation moves that discovery loop onto a small, cheaper model in a disposable Spindle thread. The specialist inspects `package.json` exports, searches and reads declaration slices, and compiles its proposed example against the real installed `node_modules` with the TypeScript compiler API. Its finishing tool refuses to end the turn until the exact snippet compiles under strict mode with zero diagnostics and every cited declaration line exists. You verify both the normal path and the rejection gate offline, wire the agent into a coding agent through a context-isolating wrapper and `SKILL.md`, benchmark real candidate models, and add a 20-line `effect_v4_expert` specialization that reuses the same tools.

## Prerequisites

- Node 22.19.0 or later with `pnpm`, or Bun 1.4.5.
- `openssl` and `sqlite3` on your `PATH`.
- The `spindle` CLI installed globally on your `PATH`. From a local checkout of this repository, build and install it once:

```sh
pnpm install
pnpm build
npm install -g ./packages/runtime
spindle --version
```

- An OpenRouter API key (`OPENROUTER_API_KEY`) or an OpenAI-compatible endpoint (`OPENAI_BASE_URL` and `OPENAI_API_KEY`) only when you run live model evaluations. Offline steps need no key.

## 1. Create the project layout

Scaffold the project with `spindle init`, then create the helper and evaluation folders. Pass `--provider openai-compatible` or `--provider anthropic` if you do not use OpenRouter.

```sh
spindle init package-api-expert --name package_api_expert
cd package-api-expert
mkdir -p lib eval
```

If you installed Spindle from a local checkout instead of a package registry, point `spindle-runtime` in `package.json` at `"file:/path/to/spindle-runtime/packages/runtime"`. Add `"lib/**/*.ts"` to `include` in `tsconfig.json` so TypeScript checks `lib/package-fs.ts` and `lib/typecheck.ts` alongside `agents/**/*.ts` and `.agents/types.d.ts`.

Install `effect@4.2.1` alongside the starter dependencies (`@standardagents/spec`, `zod`, and `typescript`), then remove the starter `save_note` tool and sample script. Pinning `effect@4.2.1` matches the version and declaration line numbers used in the offline scripts in Step 7.

```sh
pnpm add effect@4.2.1
pnpm install
rm agents/tools/save_note.ts scripts/sample.json
```

## 2. Add declaration lookup and TypeScript compiler helpers

Create two helper modules under `lib/`. Both read `TARGET_REPO` from the environment and fall back to `process.cwd()`. When a coding agent runs this specialist from another repository, the tools automatically inspect that repository's `node_modules`.

Create `lib/package-fs.ts`. It walks up from `TARGET_REPO` to locate `node_modules/<packageName>/package.json`, canonicalizes symlinks with `realpathSync` so pnpm workspaces work safely, blocks path traversal outside the package root, hashes snippets for the verification gate, and extracts import specifiers directly from verified code.

Notice how `listDeclarationFiles` orders results breadth-first, pushes `/internal/` paths to the back, and skips `.d.cts` files when a sibling `.d.ts` file exists. Alphabetical depth-first traversal fails small models on large packages. In `effect@4.2.1`, depth-first traversal fills the first 40 entries with `dist/ai/` files and hides top-level modules such as `dist/Context.d.ts` and `dist/Schema.d.ts`. Deduplicating `.d.cts` cuts redundant matches in dual-module packages such as `zod`.

```ts
import { createHash } from "node:crypto"
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs"
import { dirname, join, relative, resolve, sep } from "node:path"

const PACKAGE_NAME_RE = /^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/i
const DECLARATION_FILE_RE = /\.d\.[cm]?ts$/i
const IMPORT_SPECIFIER_RE = /\b(?:import|export)\b[^"']*?\bfrom\s+["']([^"']+)["']/gu

export interface InstalledPackage {
  readonly name: string
  readonly version: string
  readonly rootDir: string
  readonly packageJson: Record<string, unknown>
}

export const getTargetRepo = (): string => resolve(process.env.TARGET_REPO ?? process.cwd())

export const isValidPackageName = (packageName: string): boolean => PACKAGE_NAME_RE.test(packageName.trim())

export const resolveInstalledPackage = (packageName: string): InstalledPackage | null => {
  const normalized = packageName.trim()
  if (!isValidPackageName(normalized)) {
    return null
  }
  const segments = normalized.split("/")
  let current = getTargetRepo()

  while (true) {
    const candidate = join(current, "node_modules", ...segments)
    const pkgJsonPath = join(candidate, "package.json")
    if (existsSync(pkgJsonPath)) {
      const rootDir = realpathSync(candidate)
      const packageJson = JSON.parse(readFileSync(pkgJsonPath, "utf8")) as Record<string, unknown>
      const version = typeof packageJson.version === "string" ? packageJson.version : "0.0.0"
      return { name: normalized, version, rootDir, packageJson }
    }
    const parent = dirname(current)
    if (parent === current) {
      return null
    }
    current = parent
  }
}

export const listDeclarationFiles = (rootDir: string, limit = Number.POSITIVE_INFINITY): string[] => {
  const all: string[] = []
  const queue: string[] = [rootDir]

  while (queue.length > 0) {
    const dir = queue.shift()
    if (dir === undefined) {
      break
    }
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
    const subdirs: string[] = []
    for (const entry of entries) {
      if (entry.name === "node_modules" || entry.name.startsWith(".")) {
        continue
      }
      const fullPath = join(dir, entry.name)
      if (entry.isDirectory()) {
        subdirs.push(fullPath)
      } else if (entry.isFile() && DECLARATION_FILE_RE.test(entry.name)) {
        all.push(relative(rootDir, fullPath).split(sep).join("/"))
      }
    }
    for (const subdir of subdirs) {
      queue.push(subdir)
    }
  }

  const dtsSet = new Set(all)
  const deduped = all.filter((file) => !file.endsWith(".d.cts") || !dtsSet.has(file.replace(/\.d\.cts$/u, ".d.ts")))

  deduped.sort((a, b) => {
    const internalA = a.includes("/internal/") ? 1 : 0
    const internalB = b.includes("/internal/") ? 1 : 0
    if (internalA !== internalB) {
      return internalA - internalB
    }
    const depthA = a.split("/").length
    const depthB = b.split("/").length
    if (depthA !== depthB) {
      return depthA - depthB
    }
    return a.localeCompare(b)
  })

  return deduped.slice(0, limit)
}

export const resolveDeclarationPath = (rootDir: string, relativePath: string): string | null => {
  const cleaned = relativePath.trim().replaceAll("\\", "/")
  if (cleaned.length === 0 || cleaned.startsWith("/") || cleaned.includes("\0")) {
    return null
  }
  const candidate = resolve(rootDir, cleaned)
  if (!existsSync(candidate)) {
    return null
  }
  const realCandidate = realpathSync(candidate)
  if (realCandidate !== rootDir && !realCandidate.startsWith(`${rootDir}${sep}`)) {
    return null
  }
  if (!lstatSync(realCandidate).isFile()) {
    return null
  }
  if (!DECLARATION_FILE_RE.test(realCandidate) && !realCandidate.endsWith(`${sep}package.json`)) {
    return null
  }
  return realCandidate
}

export const hashSnippet = (code: string): string =>
  createHash("sha256").update(code.trim()).digest("hex").slice(0, 16)

export const extractImportSpecifiers = (code: string): string[] => {
  const seen = new Set<string>()
  for (const match of code.matchAll(IMPORT_SPECIFIER_RE)) {
    const specifier = match[1]?.trim()
    if (specifier) {
      seen.add(specifier)
    }
  }
  return [...seen]
}

export const snippetImportsPackage = (code: string, packageName: string): boolean => {
  const normalized = packageName.trim()
  return extractImportSpecifiers(code).some(
    (specifier) => specifier === normalized || specifier.startsWith(`${normalized}/`),
  )
}
```

Create `lib/typecheck.ts`. It compiles a virtual `.mts` file rooted at `TARGET_REPO` using the `typescript` package already installed by `spindle init`. Using `.mts` forces ES module resolution under `NodeNext` even when `TARGET_REPO` is a CommonJS repository. It also rejects TypeScript suppression comments and any AST `AnyKeyword` node (`: any`, `as any`, `Array<any>`, `type X = any`) without false positives in comments or strings.

```ts
import { join, normalize } from "node:path"
import ts from "typescript"
import { getTargetRepo, hashSnippet } from "./package-fs.ts"

const SUPPRESSION_RE = /@ts-(?:ignore|expect-error|nocheck)\b/u

export interface TypecheckDiagnostic {
  readonly line: number
  readonly column: number
  readonly code: number
  readonly message: string
}

export interface TypecheckResult {
  readonly ok: boolean
  readonly snippetHash: string
  readonly diagnostics: readonly TypecheckDiagnostic[]
}

const findAnyKeyword = (sourceFile: ts.SourceFile): TypecheckDiagnostic | null => {
  let found: TypecheckDiagnostic | null = null
  const visit = (node: ts.Node): void => {
    if (found !== null) {
      return
    }
    if (node.kind === ts.SyntaxKind.AnyKeyword) {
      const pos = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile))
      found = {
        line: pos.line + 1,
        column: pos.character + 1,
        code: 0,
        message: "Explicit `any` types are not allowed.",
      }
      return
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  return found
}

export const typecheckSnippet = (code: string): TypecheckResult => {
  const snippetHash = hashSnippet(code)

  if (SUPPRESSION_RE.test(code)) {
    return {
      ok: false,
      snippetHash,
      diagnostics: [{ line: 1, column: 1, code: 0, message: "TypeScript suppression comments are not allowed." }],
    }
  }

  const targetRepo = getTargetRepo()
  const virtualFile = normalize(join(targetRepo, "__spindle_api_check__.mts"))
  const parsedSource = ts.createSourceFile(virtualFile, code, ts.ScriptTarget.ES2022, true)
  const anyDiagnostic = findAnyKeyword(parsedSource)
  if (anyDiagnostic !== null) {
    return {
      ok: false,
      snippetHash,
      diagnostics: [anyDiagnostic],
    }
  }

  const compilerOptions: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    strict: true,
    noEmit: true,
    skipLibCheck: true,
    esModuleInterop: true,
  }

  const host = ts.createCompilerHost(compilerOptions)
  const originalGetSourceFile = host.getSourceFile.bind(host)
  const originalFileExists = host.fileExists.bind(host)
  const originalReadFile = host.readFile.bind(host)

  host.getCurrentDirectory = () => targetRepo
  host.fileExists = (fileName) => normalize(fileName) === virtualFile || originalFileExists(fileName)
  host.readFile = (fileName) => (normalize(fileName) === virtualFile ? code : originalReadFile(fileName))
  host.getSourceFile = (fileName, languageVersion, onError, shouldCreateNewSourceFile) => {
    if (normalize(fileName) === virtualFile) {
      return ts.createSourceFile(fileName, code, languageVersion, true)
    }
    return originalGetSourceFile(fileName, languageVersion, onError, shouldCreateNewSourceFile)
  }

  const program = ts.createProgram([virtualFile], compilerOptions, host)
  const sourceFile = program.getSourceFile(virtualFile)
  const rawDiagnostics = sourceFile ? ts.getPreEmitDiagnostics(program, sourceFile) : ts.getPreEmitDiagnostics(program)

  const diagnostics: TypecheckDiagnostic[] = rawDiagnostics.map((diag) => {
    const pos = diag.file && diag.start !== undefined ? diag.file.getLineAndCharacterOfPosition(diag.start) : null
    return {
      line: pos ? pos.line + 1 : 1,
      column: pos ? pos.character + 1 : 1,
      code: diag.code,
      message: ts.flattenDiagnosticMessageText(diag.messageText, " "),
    }
  })

  return {
    ok: diagnostics.length === 0,
    snippetHash,
    diagnostics,
  }
}
```

## 3. Configure the model

`spindle init` created `agents/models/default.ts` wired to `openrouter` (or your chosen `--provider`) and reading `MODEL_ID`, `MODEL_INPUT_PRICE`, `MODEL_OUTPUT_PRICE`, and `MODEL_CACHED_PRICE` from the environment. Leave `agents/models/default.ts` untouched during evaluation so `eval/run.mjs` can swap candidate models without masking failures behind a fallback. See [Models and runtime services](../design/models-and-the-rest.md) for pricing precedence and provider options.

## 4. Define the tools

The specialist uses five generic tools: three read-only declaration tools, one TypeScript compiler tool, and one verification-gated answer tool. Every tool works on any npm package installed in `TARGET_REPO`.

Create `agents/tools/inspect_package.ts`.

```ts
import { defineTool } from "@standardagents/spec"
import { z } from "zod"
import { listDeclarationFiles, resolveInstalledPackage } from "../../lib/package-fs.ts"

export default defineTool({
  description: "Inspect an installed package version, exports map, and sample TypeScript declaration files.",
  args: z.object({
    packageName: z.string().describe("Installed npm package name such as effect, zod, or @standardagents/spec"),
  }),
  execute: async (_state, { packageName }) => {
    const pkg = resolveInstalledPackage(packageName)
    if (pkg === null) {
      return { status: "error", result: `Package ${packageName} is not installed in the target repository.` }
    }
    const rawExports = pkg.packageJson.exports
    const exportKeys =
      rawExports !== null && typeof rawExports === "object" && !Array.isArray(rawExports)
        ? Object.keys(rawExports as Record<string, unknown>).slice(0, 60)
        : []
    const declarationFiles = listDeclarationFiles(pkg.rootDir, 40)
    return {
      status: "success",
      result: JSON.stringify({
        packageName: pkg.name,
        version: pkg.version,
        types: typeof pkg.packageJson.types === "string" ? pkg.packageJson.types : null,
        exportKeys,
        sampleDeclarationFiles: declarationFiles,
      }),
    }
  },
})
```

Create `agents/tools/search_declarations.ts`. It searches top-level public declaration files first, prioritizes `export` lines over JSDoc comments, limits matches to five per file during multi-file searches so one large file does not hide other exports, and records returned bytes in `declaration_bytes_read`. Without export-first ranking, a search for `"Effect.gen"` or `"Service"` fills all 30 match slots with JSDoc examples before reaching the actual declaration.

```ts
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { defineTool } from "@standardagents/spec"
import { z } from "zod"
import { listDeclarationFiles, resolveInstalledPackage } from "../../lib/package-fs.ts"

const MAX_MATCHES = 30
const MAX_PER_FILE_MULTI = 5
const MAX_LINE_CHARS = 180
const EXPORT_LINE_RE = /^\s*export\b/u

interface MatchEntry {
  readonly file: string
  readonly line: number
  readonly text: string
}

export default defineTool({
  description:
    "Search TypeScript declaration files inside an installed package. Prioritizes top-level export declarations over comments and internal files.",
  args: z.object({
    packageName: z.string().describe("Installed npm package name"),
    query: z.string().min(1).describe("Case-insensitive symbol name or substring to search for"),
    pathPrefix: z
      .string()
      .optional()
      .describe("Optional relative file or folder prefix such as dist/Effect.d.ts or dist/http. Omit to search across the package."),
  }),
  execute: async (state, { packageName, query, pathPrefix }) => {
    const pkg = resolveInstalledPackage(packageName)
    if (pkg === null) {
      return { status: "error", result: `Package ${packageName} is not installed in the target repository.` }
    }
    const needle = query.toLowerCase()
    const prefix = pathPrefix?.trim().replaceAll("\\", "/")
    const files = listDeclarationFiles(pkg.rootDir).filter((file) => !prefix || file.startsWith(prefix))
    const singleFile = files.length === 1
    const perFileCap = singleFile ? MAX_MATCHES : MAX_PER_FILE_MULTI

    const exportMatches: MatchEntry[] = []
    const otherMatches: MatchEntry[] = []
    let dropped = false

    for (const file of files) {
      if (exportMatches.length >= MAX_MATCHES && dropped) {
        break
      }
      const lines = readFileSync(join(pkg.rootDir, file), "utf8").split("\n")
      let fileExports = 0
      let fileOthers = 0
      for (let index = 0; index < lines.length; index += 1) {
        const lineText = lines[index] ?? ""
        if (!lineText.toLowerCase().includes(needle)) {
          continue
        }
        const entry: MatchEntry = {
          file,
          line: index + 1,
          text: lineText.trim().slice(0, MAX_LINE_CHARS),
        }
        if (EXPORT_LINE_RE.test(lineText)) {
          if (fileExports < perFileCap && exportMatches.length < MAX_MATCHES) {
            exportMatches.push(entry)
            fileExports += 1
          } else {
            dropped = true
          }
        } else if (fileOthers < perFileCap && otherMatches.length < MAX_MATCHES) {
          otherMatches.push(entry)
          fileOthers += 1
        } else {
          dropped = true
        }
      }
    }

    const combined = [...exportMatches, ...otherMatches].slice(0, MAX_MATCHES)
    const truncated = dropped || exportMatches.length + otherMatches.length > MAX_MATCHES
    const payload = JSON.stringify({
      packageName: pkg.name,
      version: pkg.version,
      truncated,
      matches: combined,
    })

    const previousBytes = await state.getValue<number>("declaration_bytes_read")
    await state.setValue("declaration_bytes_read", (previousBytes ?? 0) + Buffer.byteLength(payload, "utf8"))

    return {
      status: "success",
      result: payload,
    }
  },
})
```

Create `agents/tools/read_declaration.ts`. It reads numbered windows of up to 150 lines and records `declaration_bytes_read` in thread `kv` so the evaluation script can compare declaration bytes kept inside the specialist thread against the compact brief returned to the caller.

```ts
import { readFileSync } from "node:fs"
import { defineTool } from "@standardagents/spec"
import { z } from "zod"
import { resolveDeclarationPath, resolveInstalledPackage } from "../../lib/package-fs.ts"

const MAX_WINDOW = 150

export default defineTool({
  description: "Read a numbered slice of a TypeScript declaration file inside an installed package.",
  args: z.object({
    packageName: z.string().describe("Installed npm package name"),
    relativePath: z.string().describe("Relative declaration path such as dist/index.d.ts"),
    startLine: z.number().int().min(1).optional().describe("1-based starting line number (default 1)"),
    endLine: z.number().int().min(1).optional().describe("1-based inclusive ending line number (max 150 lines)"),
  }),
  execute: async (state, { packageName, relativePath, startLine = 1, endLine }) => {
    const pkg = resolveInstalledPackage(packageName)
    if (pkg === null) {
      return { status: "error", result: `Package ${packageName} is not installed in the target repository.` }
    }
    const fullPath = resolveDeclarationPath(pkg.rootDir, relativePath)
    if (fullPath === null) {
      return { status: "error", result: `Declaration file ${relativePath} was not found inside ${pkg.name}.` }
    }
    const lines = readFileSync(fullPath, "utf8").split("\n")
    const clampedStart = Math.min(startLine, Math.max(1, lines.length))
    const clampedEnd = Math.min(endLine ?? clampedStart + MAX_WINDOW - 1, clampedStart + MAX_WINDOW - 1, lines.length)
    const slice = lines
      .slice(clampedStart - 1, clampedEnd)
      .map((line, offset) => `${clampedStart + offset}: ${line}`)
      .join("\n")

    const previousBytes = await state.getValue<number>("declaration_bytes_read")
    await state.setValue("declaration_bytes_read", (previousBytes ?? 0) + Buffer.byteLength(slice, "utf8"))

    return {
      status: "success",
      result: JSON.stringify({
        packageName: pkg.name,
        relativePath,
        startLine: clampedStart,
        endLine: clampedEnd,
        totalLines: lines.length,
        content: slice,
      }),
    }
  },
})
```

Create `agents/tools/verify_snippet.ts`. On zero TypeScript diagnostics, it stores the snippet's SHA-256 hash in `verified_hashes` inside SQLite `kv`.

```ts
import { defineTool } from "@standardagents/spec"
import { z } from "zod"
import { typecheckSnippet } from "../../lib/typecheck.ts"

export default defineTool({
  description: "Typecheck a TypeScript usage snippet against the installed node_modules of the target repository.",
  args: z.object({
    code: z.string().min(1).describe("Complete TypeScript snippet to compile with strict mode"),
  }),
  execute: async (state, { code }) => {
    const check = typecheckSnippet(code)
    if (!check.ok) {
      return {
        status: "error",
        result: JSON.stringify({
          verified: false,
          snippetHash: check.snippetHash,
          diagnostics: check.diagnostics,
        }),
      }
    }
    const existing = (await state.getValue<string[]>("verified_hashes")) ?? []
    if (!existing.includes(check.snippetHash)) {
      await state.setValue("verified_hashes", [...existing, check.snippetHash])
    }
    return {
      status: "success",
      result: JSON.stringify({
        verified: true,
        snippetHash: check.snippetHash,
      }),
    }
  },
})
```

Create `agents/tools/answer_api_question.ts`. Two design choices here come directly from live model testing:

- **Turn control via `forceTurn("b")`, not `stopTool`.** In Standard Agent Specification 0.2.0, configuring `stopTool` ends side A's turn whenever the model invokes that tool, even if the tool returns `{ status: "error" }`. Leaving `stopTool` unset with `stopOnResponse: false` keeps side A inside the same turn with full tool history when validation rejects a bad snippet or citation, so the model sees the exact error and corrects itself. Once every check passes, the tool writes `answer` to `kv` and calls `state.execution?.forceTurn("b")` to hand control back to the human side and stop cleanly. See [Sides and turns](../design/sides-and-turns.md) for turn-control rules.
- **Deterministic import extraction.** The tool does not ask the model to supply an `imports` array. In early live tests, small and mid-sized models repeatedly passed full import statements (`import { Context } from "effect"`) instead of module specifiers (`"effect"`), causing 9 of 14 baseline failures. Computing `imports` directly from the verified snippet with `extractImportSpecifiers` removes that formatting error completely and guarantees the brief matches the compiled code.

```ts
import { readFileSync } from "node:fs"
import { defineTool } from "@standardagents/spec"
import { z } from "zod"
import {
  extractImportSpecifiers,
  hashSnippet,
  resolveDeclarationPath,
  resolveInstalledPackage,
  snippetImportsPackage,
} from "../../lib/package-fs.ts"

export default defineTool({
  description: "Return the verified API answer and end the turn. Requires prior verify_snippet success and real citations.",
  args: z.object({
    packageName: z.string().describe("Installed npm package name"),
    packageVersion: z.string().describe("Installed package version from inspect_package"),
    symbols: z.array(z.string().min(1)).min(1).describe("Exported symbol names demonstrated"),
    citations: z
      .array(
        z.object({
          file: z.string().describe("Relative path inside the package such as dist/index.d.ts"),
          line: z.number().int().min(1).describe("1-based line number in the declaration file"),
          note: z.string().describe("What this declaration line defines"),
        }),
      )
      .min(1),
    snippet: z.string().min(1).describe("Exact TypeScript snippet that passed verify_snippet"),
    explanation: z.string().min(1).describe("Short guidance for the calling coding agent"),
  }),
  execute: async (state, args) => {
    const reject = (reason: string) => ({ status: "error" as const, result: reason })

    const pkg = resolveInstalledPackage(args.packageName)
    if (pkg === null) {
      return reject(`Package ${args.packageName} is not installed in the target repository.`)
    }
    if (args.packageVersion.trim() !== pkg.version) {
      return reject(`Expected packageVersion ${pkg.version} for ${pkg.name}, got ${args.packageVersion}.`)
    }
    if (!snippetImportsPackage(args.snippet, pkg.name)) {
      return reject(`Snippet must import from ${pkg.name} or one of its subpaths.`)
    }

    const verifiedHashes = (await state.getValue<string[]>("verified_hashes")) ?? []
    const snippetHash = hashSnippet(args.snippet)
    if (!verifiedHashes.includes(snippetHash)) {
      return reject("Run verify_snippet on this exact snippet and fix all TypeScript diagnostics before answering.")
    }

    for (const citation of args.citations) {
      const fullPath = resolveDeclarationPath(pkg.rootDir, citation.file)
      if (fullPath === null) {
        return reject(`Citation file ${citation.file} does not exist inside ${pkg.name}.`)
      }
      const lineCount = readFileSync(fullPath, "utf8").split("\n").length
      if (citation.line > lineCount) {
        return reject(`Citation ${citation.file}:${citation.line} exceeds line count (${lineCount}).`)
      }
    }

    const imports = extractImportSpecifiers(args.snippet)
    const brief = [
      `${pkg.name}@${pkg.version}`,
      `Imports: ${imports.join(", ")}`,
      `Symbols: ${args.symbols.join(", ")}`,
      `Citations: ${args.citations.map((c) => `${c.file}:${c.line}`).join(", ")}`,
      "",
      args.explanation,
      "",
      "```ts",
      args.snippet.trim(),
      "```",
    ].join("\n")

    const answer = {
      packageName: pkg.name,
      packageVersion: pkg.version,
      imports,
      symbols: args.symbols,
      citations: args.citations,
      snippet: args.snippet,
      explanation: args.explanation,
      brief,
    }
    await state.setValue("answer", answer)
    state.execution?.forceTurn("b")

    return {
      status: "success",
      result: brief,
    }
  },
})
```

## 5. Define the prompts and agent

Place the shared discovery and verification procedure in its own prompt so specialized agents in Step 10 can include it without duplicating instructions.

Create `agents/prompts/package_api_rules.ts`.

```ts
import { definePrompt } from "@standardagents/spec"

export default definePrompt({
  name: "package_api_rules",
  toolDescription: "Verification workflow for inspecting installed npm TypeScript declarations",
  model: "default",
  prompt: [
    "Follow this workflow for every API question:",
    "1. Call inspect_package first to read the installed version, exports map, and top-level declaration files.",
    "2. Call search_declarations with the exact symbol name (leave pathPrefix omitted first, or pass one specific file such as dist/Effect.d.ts). When you need more context, call read_declaration in one 100-to-150-line window rather than many small slices.",
    "3. Aim to call verify_snippet by step 4 with a concise TypeScript usage snippet, then use any compiler diagnostic to refine it until verified: true.",
    "4. Call answer_api_question with the exact verified snippet, the exact installed packageVersion, real declaration file:line citations, and a brief explanation.",
    "5. Never use @ts-ignore, @ts-expect-error, @ts-nocheck, or any in your snippet.",
  ].join("\n"),
})
```

Replace `agents/prompts/package_api_expert.ts`. Setting `toolChoice: "required"` forces every step to invoke a tool.

```ts
import { definePrompt } from "@standardagents/spec"

export default definePrompt({
  name: "package_api_expert",
  toolDescription: "Answer API questions from installed node_modules declarations with typechecked examples",
  model: "default",
  prompt: [
    {
      type: "text",
      content:
        "You are a TypeScript package API specialist helping a coding agent use the exact package version installed in the current repository.\n\n",
    },
    { type: "include", prompt: "package_api_rules" },
  ],
  tools: [
    "inspect_package",
    "search_declarations",
    "read_declaration",
    "verify_snippet",
    "answer_api_question",
  ],
  toolChoice: "required",
  includeChat: true,
})
```

Replace `agents/agents/package_api_expert.ts`. Setting `stopOnResponse: false` and `maxSteps: 16` keeps side A running until `answer_api_question` validates the answer and calls `forceTurn("b")`. In live runs on large single-file packages such as `@standardagents/spec` (6,531 declaration lines), a cap of 12 steps was tight enough to cut off valid runs that needed an extra `verify_snippet` retry. Sixteen steps plus the prompt instruction to read 100-to-150-line windows gives small models enough room without allowing runaway loops.

```ts
import { defineAgent } from "@standardagents/spec"

export default defineAgent({
  name: "package_api_expert",
  sideA: {
    prompt: "package_api_expert",
    stopOnResponse: false,
    maxSteps: 16,
  },
  sideB: { human: true },
})
```

## 6. Validate definitions and generate types

Validate every definition, generate `.agents/types.d.ts`, and run TypeScript across `agents/` and `lib/`.

```sh
spindle validate . --list
spindle types .
spindle types . --check
pnpm exec tsc --noEmit
```

You should see nine global definitions (`package_api_expert` agent, `package_api_expert` and `package_api_rules` prompts, five tools, and the `default` model) followed by `0 errors, 0 warnings`, `.agents/types.d.ts is current`, and zero TypeScript errors.

## 7. Verify the loop and rejection gate offline

Before calling live models, test both the happy path and the self-correcting verification gate against the real tools and TypeScript compiler.

Create `scripts/effect-context-service.json`.

```json
{
  "responses": [
    {
      "toolCalls": [
        {
          "name": "inspect_package",
          "arguments": { "packageName": "effect" }
        }
      ]
    },
    {
      "toolCalls": [
        {
          "name": "read_declaration",
          "arguments": {
            "packageName": "effect",
            "relativePath": "dist/Context.d.ts",
            "startLine": 185,
            "endLine": 230
          }
        }
      ]
    },
    {
      "toolCalls": [
        {
          "name": "verify_snippet",
          "arguments": {
            "code": "import { Context, Effect } from \"effect\"\n\nclass Greeter extends Context.Service<Greeter, { readonly greet: (name: string) => string }>()(\"Greeter\") {}\n\nexport const program = Effect.gen(function* () {\n  const greeter = yield* Greeter\n  return greeter.greet(\"world\")\n})"
          }
        }
      ]
    },
    {
      "toolCalls": [
        {
          "name": "answer_api_question",
          "arguments": {
            "packageName": "effect",
            "packageVersion": "4.2.1",
            "symbols": ["Context.Service", "Effect.gen"],
            "citations": [
              {
                "file": "dist/Context.d.ts",
                "line": 196,
                "note": "Defines Context.Service for creating required service keys in Effect v4."
              }
            ],
            "snippet": "import { Context, Effect } from \"effect\"\n\nclass Greeter extends Context.Service<Greeter, { readonly greet: (name: string) => string }>()(\"Greeter\") {}\n\nexport const program = Effect.gen(function* () {\n  const greeter = yield* Greeter\n  return greeter.greet(\"world\")\n})",
            "explanation": "Effect 4.2.1 replaces v3 Context.Tag with Context.Service. Extend Context.Service<Self, Shape>()(\"TagName\") and yield the class inside Effect.gen."
          }
        }
      ]
    }
  ]
}
```

Create `scripts/reject-unverified-then-fix.json`. Step 1 attempts to finish with an unverified v3 `Context.Tag` snippet. `answer_api_question` rejects it without ending the turn, step 2 runs `verify_snippet` on the valid v4 snippet, and step 3 finishes cleanly.

```json
{
  "responses": [
    {
      "toolCalls": [
        {
          "name": "answer_api_question",
          "arguments": {
            "packageName": "effect",
            "packageVersion": "4.2.1",
            "symbols": ["Context.Tag"],
            "citations": [
              {
                "file": "dist/Context.d.ts",
                "line": 196,
                "note": "Wrong v3 assumption without verification."
              }
            ],
            "snippet": "import { Context } from \"effect\"\nclass Greeter extends Context.Tag(\"Greeter\")<Greeter, { readonly greet: () => string }>() {}",
            "explanation": "Unverified v3 guess."
          }
        }
      ]
    },
    {
      "toolCalls": [
        {
          "name": "verify_snippet",
          "arguments": {
            "code": "import { Context, Effect } from \"effect\"\n\nclass Greeter extends Context.Service<Greeter, { readonly greet: (name: string) => string }>()(\"Greeter\") {}\n\nexport const program = Effect.gen(function* () {\n  const greeter = yield* Greeter\n  return greeter.greet(\"world\")\n})"
          }
        }
      ]
    },
    {
      "toolCalls": [
        {
          "name": "answer_api_question",
          "arguments": {
            "packageName": "effect",
            "packageVersion": "4.2.1",
            "symbols": ["Context.Service", "Effect.gen"],
            "citations": [
              {
                "file": "dist/Context.d.ts",
                "line": 196,
                "note": "Defines Context.Service in Effect v4."
              }
            ],
            "snippet": "import { Context, Effect } from \"effect\"\n\nclass Greeter extends Context.Service<Greeter, { readonly greet: (name: string) => string }>()(\"Greeter\") {}\n\nexport const program = Effect.gen(function* () {\n  const greeter = yield* Greeter\n  return greeter.greet(\"world\")\n})",
            "explanation": "Use Context.Service in Effect 4.2.1."
          }
        }
      ]
    }
  ]
}
```

Run both scripts against a disposable SQLite database with `--trace`.

```sh
demo=$(mktemp -d)
export SPINDLE_ENCRYPTION_KEY_FILE="$demo/key"
(umask 077 && openssl rand -base64 32 > "$SPINDLE_ENCRYPTION_KEY_FILE")

spindle run package_api_expert \
  --dir . \
  --db "$demo/eval.sqlite" \
  --script scripts/effect-context-service.json \
  --trace \
  -m "How do I define a service and yield it in Effect.gen in effect?"

spindle run package_api_expert \
  --dir . \
  --db "$demo/eval.sqlite" \
  --script scripts/reject-unverified-then-fix.json \
  --trace \
  -m "How do I define a service and yield it in Effect.gen in effect?"

sqlite3 "$demo/eval.sqlite" "SELECT key, substr(value, 1, 80) FROM kv;"
rm -rf "$demo"
unset SPINDLE_ENCRYPTION_KEY_FILE
```

The first trace finishes with `step 4 stop forced_human_turn` and `idle (forced_human_turn) after 4 steps`. In the second trace, step 1 prints `[tool result] answer_api_question error: Run verify_snippet on this exact snippet...` followed by `step 1 stop continue`, step 2 dispatches all prior messages including that error, and step 3 ends with `idle (forced_human_turn) after 3 steps`.

## 8. Wire the agent into your coding agent

`spindle run` prints intermediate `[tool call]` and `[tool result]` lines to stdout. If a coding agent called `spindle run` directly, all of the `.d.ts` slices from `read_declaration` would enter its context window. Add a small wrapper script that runs Spindle in a temporary SQLite database and writes only the verified `brief` from `kv` to stdout.

Create `scripts/ask.mjs`.

```js
import { spawnSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { fileURLToPath } from "node:url"

const args = process.argv.slice(2)
let agentName = "package_api_expert"
let scriptPath = undefined
const messageParts = []

for (let index = 0; index < args.length; index += 1) {
  const token = args[index]
  if (token === "--agent" && args[index + 1]) {
    agentName = args[index + 1]
    index += 1
  } else if (token === "--script" && args[index + 1]) {
    scriptPath = resolve(args[index + 1])
    index += 1
  } else {
    messageParts.push(token)
  }
}

const question = messageParts.join(" ").trim()
if (question.length === 0) {
  console.error("Usage: node scripts/ask.mjs [--agent package_api_expert] [--script path] <question>")
  process.exit(1)
}

const projectDir = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const targetRepo = resolve(process.env.TARGET_REPO ?? process.cwd())
const spindleBin = process.env.SPINDLE_BIN ?? "spindle"

const workDir = mkdtempSync(join(tmpdir(), "spindle-api-ask-"))
const keyFile = join(workDir, "key")
const dbPath = join(workDir, "ask.sqlite")
writeFileSync(keyFile, `${randomBytes(32).toString("base64")}\n`, { mode: 0o600 })

const runAsk = () => {
  const cliArgs = ["run", agentName, "--dir", projectDir, "--db", dbPath, "-m", question]
  if (scriptPath) {
    cliArgs.push("--script", scriptPath)
  }
  const env = {
    ...process.env,
    TARGET_REPO: targetRepo,
    SPINDLE_ENCRYPTION_KEY_FILE: keyFile,
  }
  delete env.SPINDLE_ENCRYPTION_KEY

  const proc = spawnSync(spindleBin, cliArgs, { env, encoding: "utf8" })
  const threadMatch = /^spindle: thread (\S+)/m.exec(proc.stderr ?? "")
  if (proc.status !== 0 || !threadMatch) {
    console.error(proc.stderr?.trim() || "spindle run failed")
    return proc.status || 1
  }

  let row
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    row = db.prepare("SELECT value FROM kv WHERE thread_id = ? AND key = 'answer'").get(threadMatch[1])
  } finally {
    db.close()
  }

  if (!row) {
    console.error("Agent finished without producing a verified answer.")
    return 1
  }

  const answer = JSON.parse(row.value)
  process.stdout.write(`${answer.brief}\n`)
  return 0
}

try {
  process.exitCode = runAsk()
} finally {
  rmSync(workDir, { recursive: true, force: true })
}
```

Test the wrapper offline.

```sh
node scripts/ask.mjs \
  --script scripts/effect-context-service.json \
  "How do I define a service and yield it in Effect.gen in effect?"
```

Stdout prints only the package version, imports, symbols, citation, short explanation, and verified TypeScript block, with zero declaration noise.

To let Claude Code, Codex, or Cursor delegate package questions automatically from any repository, install a skill file such as `~/.agents/skills/package-api-expert/SKILL.md` pointing to the absolute path of `scripts/ask.mjs`:

````markdown
---
name: package-api-expert
description: Look up exact TypeScript APIs and typechecked usage snippets from installed node_modules packages. Use before writing code against unfamiliar, fast-moving, or major-version-shifted packages such as effect v4, zod v4, or internal SDKs.
---

# Package API expert

When you need exact imports, signatures, or a verified example for an npm package installed in the current repository, delegate to the local Spindle specialist instead of reading raw `.d.ts` files into this session:

```sh
node /absolute/path/to/package-api-expert/scripts/ask.mjs "<your question naming the package>"
```

Run the command from the repository root so it inspects the repository's own `node_modules`. Pass `--agent effect_v4_expert` for Effect v4 questions.
````

## 9. Evaluate models on pass rate, cost, and context savings

Create `eval/cases.json` with five questions across `effect`, `zod`, and `@standardagents/spec` where older major-version assumptions fail typecheck.

```json
[
  {
    "id": "effect-context-service",
    "packageName": "effect",
    "message": "How do I define a required service key using Context.Service and yield it inside Effect.gen in effect?",
    "expected": {
      "packageName": "effect",
      "requiredImportPrefix": "effect",
      "requiredSnippetTokens": ["Context.Service", "Effect.gen"],
      "forbiddenSnippetTokens": ["Context.Tag", "ServiceMap"]
    }
  },
  {
    "id": "effect-schema-json",
    "packageName": "effect",
    "message": "How do I decode a JSON string into a typed object with Schema.fromJsonString and Schema.Struct in effect?",
    "expected": {
      "packageName": "effect",
      "requiredImportPrefix": "effect",
      "requiredSnippetTokens": ["Schema.fromJsonString", "Schema.Struct"],
      "forbiddenSnippetTokens": ["parseJson"]
    }
  },
  {
    "id": "effect-http-request",
    "packageName": "effect",
    "message": "How do I create an HTTP GET request with an accept header using HttpClientRequest in effect?",
    "expected": {
      "packageName": "effect",
      "requiredImportPrefix": "effect/http",
      "requiredSnippetTokens": ["HttpClientRequest.get"],
      "forbiddenSnippetTokens": ["@effect/platform"]
    }
  },
  {
    "id": "zod-v4-treeify-error",
    "packageName": "zod",
    "message": "How do I validate an object schema with safeParse and format validation errors using z.treeifyError in zod?",
    "expected": {
      "packageName": "zod",
      "requiredImportPrefix": "zod",
      "requiredSnippetTokens": ["safeParse", "treeifyError"],
      "forbiddenSnippetTokens": [".format()"]
    }
  },
  {
    "id": "spec-define-agent",
    "packageName": "@standardagents/spec",
    "message": "How do I define an agent with defineAgent where sideA uses a prompt with stopTool and stopToolResponseProperty and sideB is human in @standardagents/spec?",
    "expected": {
      "packageName": "@standardagents/spec",
      "requiredImportPrefix": "@standardagents/spec",
      "requiredSnippetTokens": ["defineAgent", "stopTool", "stopToolResponseProperty"],
      "forbiddenSnippetTokens": []
    }
  }
]
```

Create `eval/models.json` ordered from smallest and cheapest to larger models.

```json
[
  { "model": "openai/gpt-4.1-nano" },
  { "model": "google/gemini-2.5-flash-lite" },
  { "model": "openai/gpt-4.1-mini" },
  { "model": "anthropic/claude-haiku-4.5" }
]
```

Create `eval/run.mjs`. For each case and candidate model, it runs `spindle run` into a temporary SQLite database and grades three SQLite tables directly:

- `messages` to verify that `read_declaration` or `search_declarations` succeeded for the expected package and `verify_snippet` succeeded before the final `answer_api_question` call.
- `kv` to inspect `answer` and `declaration_bytes_read`, then independently re-run `typecheckSnippet` on the stored snippet and validate every citation path.
- `model_calls` to sum calls, tokens, and `cost_usd`, enriching missing prices from [models.dev](https://models.dev/) (`https://models.dev/api.json`) and showing `n/a` if any attempt lacks a price.

```js
import { spawnSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { resolveDeclarationPath, resolveInstalledPackage } from "../lib/package-fs.ts"
import { typecheckSnippet } from "../lib/typecheck.ts"

const MODELS_DEV_URL = "https://models.dev/api.json"
const PREFERRED_PROVIDERS = ["openai", "anthropic", "google", "openrouter"]

const projectDir = resolve(process.argv[2] ?? ".")
const targetRepo = resolve(process.env.TARGET_REPO ?? projectDir)
process.env.TARGET_REPO = targetRepo

const spindleBin = process.env.SPINDLE_BIN ?? "spindle"
const agentName = process.env.EVAL_AGENT ?? "package_api_expert"
const packageFilter = process.env.EVAL_PACKAGE
const scriptPath = process.env.EVAL_SCRIPT ? resolve(process.env.EVAL_SCRIPT) : undefined

const allCases = JSON.parse(readFileSync(join(projectDir, "eval/cases.json"), "utf8"))
const filteredCases = packageFilter ? allCases.filter((item) => item.packageName === packageFilter) : allCases
const rawModels = scriptPath
  ? [{ model: "scripted-dry-run" }]
  : JSON.parse(readFileSync(join(projectDir, "eval/models.json"), "utf8"))

const lookupPricing = (catalog, candidate) => {
  const tryEntry = (providerId, modelId) => {
    const cost = catalog?.[providerId]?.models?.[modelId]?.cost
    if (typeof cost?.input === "number" && typeof cost?.output === "number") {
      return {
        inputPrice: cost.input,
        outputPrice: cost.output,
        cachedPrice: typeof cost.cache_read === "number" ? cost.cache_read : undefined,
      }
    }
    return null
  }

  if (candidate.provider) {
    const direct = tryEntry(candidate.provider, candidate.model)
    if (direct) {
      return direct
    }
  }

  const slash = candidate.model.indexOf("/")
  if (slash !== -1) {
    const prefix = candidate.model.slice(0, slash)
    const suffix = candidate.model.slice(slash + 1)
    return tryEntry("openrouter", candidate.model) ?? tryEntry(prefix, suffix) ?? tryEntry(prefix, candidate.model)
  }

  for (const providerId of PREFERRED_PROVIDERS) {
    const hit = tryEntry(providerId, candidate.model)
    if (hit) {
      return hit
    }
  }

  for (const providerId of Object.keys(catalog ?? {})) {
    const hit = tryEntry(providerId, candidate.model)
    if (hit) {
      return hit
    }
  }
  return null
}

const enrichPricing = async (candidates) => {
  const needsLookup = !scriptPath && candidates.some((c) => c.inputPrice === undefined || c.outputPrice === undefined)
  if (!needsLookup) {
    return candidates
  }
  try {
    const response = await fetch(MODELS_DEV_URL)
    if (!response.ok) {
      console.error(`Warning: ${MODELS_DEV_URL} returned HTTP ${response.status}; using configured prices only.`)
      return candidates
    }
    const catalog = await response.json()
    return candidates.map((candidate) => {
      const found = lookupPricing(catalog, candidate)
      return {
        ...candidate,
        inputPrice: candidate.inputPrice ?? found?.inputPrice,
        outputPrice: candidate.outputPrice ?? found?.outputPrice,
        cachedPrice: candidate.cachedPrice ?? found?.cachedPrice,
      }
    })
  } catch (error) {
    console.error(`Warning: failed to fetch ${MODELS_DEV_URL} (${error.message}); using configured prices only.`)
    return candidates
  }
}

const models = await enrichPricing(rawModels)

const workDir = mkdtempSync(join(tmpdir(), "spindle-api-eval-"))
const keyFile = join(workDir, "key")
const dbPath = join(workDir, "eval.sqlite")
writeFileSync(keyFile, `${randomBytes(32).toString("base64")}\n`, { mode: 0o600 })

const runCase = (candidate, testCase) => {
  const args = ["run", agentName, "--dir", projectDir, "--db", dbPath, "-m", testCase.message]
  if (scriptPath) {
    args.push("--script", scriptPath)
  }
  const env = {
    ...process.env,
    TARGET_REPO: targetRepo,
    SPINDLE_ENCRYPTION_KEY_FILE: keyFile,
    MODEL_ID: candidate.model,
    MODEL_INPUT_PRICE: candidate.inputPrice !== undefined ? String(candidate.inputPrice) : "",
    MODEL_OUTPUT_PRICE: candidate.outputPrice !== undefined ? String(candidate.outputPrice) : "",
    MODEL_CACHED_PRICE: candidate.cachedPrice !== undefined ? String(candidate.cachedPrice) : "",
  }
  delete env.SPINDLE_ENCRYPTION_KEY

  const startedAt = performance.now()
  const proc = spawnSync(spindleBin, args, { env, encoding: "utf8" })
  const elapsedMs = Math.round(performance.now() - startedAt)
  const stderr = proc.stderr ?? ""
  const threadMatch = /^spindle: thread (\S+)/m.exec(stderr)
  return {
    ok: proc.status === 0,
    threadId: threadMatch ? threadMatch[1] : null,
    elapsedMs,
    stderr,
  }
}

const gradeThread = (db, threadId, expected) => {
  const answerRow = db.prepare("SELECT value FROM kv WHERE thread_id = ? AND key = 'answer'").get(threadId)
  const readBytesRow = db
    .prepare("SELECT value FROM kv WHERE thread_id = ? AND key = 'declaration_bytes_read'")
    .get(threadId)
  const answer = answerRow ? JSON.parse(answerRow.value) : null
  const declarationBytes = readBytesRow ? Number(JSON.parse(readBytesRow.value)) : 0
  const briefBytes = answer?.brief ? Buffer.byteLength(answer.brief, "utf8") : 0

  const finalAnswerSeqRow = db
    .prepare(
      `SELECT MAX(caller_seq) AS seq FROM messages
      WHERE thread_id = ? AND role = 'tool' AND name = 'answer_api_question' AND tool_status = 'success'`,
    )
    .get(threadId)
  const finalAnswerSeq = finalAnswerSeqRow?.seq ?? null

  const reads =
    finalAnswerSeq === null
      ? []
      : db
          .prepare(
            `SELECT json_extract(call.value, '$.function.arguments') AS args
            FROM messages AS result
            JOIN messages AS request ON request.seq = result.caller_seq AND request.thread_id = result.thread_id
            JOIN json_each(request.tool_calls) AS call ON json_extract(call.value, '$.id') = result.tool_call_id
            WHERE result.thread_id = ? AND result.role = 'tool'
              AND result.name IN ('read_declaration', 'search_declarations')
              AND result.tool_status = 'success'
              AND request.role = 'assistant'
              AND json_extract(call.value, '$.function.name') IN ('read_declaration', 'search_declarations')
              AND result.seq < ?`,
          )
          .all(threadId, finalAnswerSeq)

  const readExpectedPackage = reads.some(({ args }) => {
    try {
      return JSON.parse(args)?.packageName?.trim() === expected.packageName
    } catch {
      return false
    }
  })

  const verifiedBeforeAnswer =
    finalAnswerSeq !== null &&
    Boolean(
      db
        .prepare(
          `SELECT 1 FROM messages
          WHERE thread_id = ? AND role = 'tool' AND name = 'verify_snippet'
            AND tool_status = 'success' AND seq < ?
          LIMIT 1`,
        )
        .get(threadId, finalAnswerSeq),
    )

  const reasons = []
  if (!readExpectedPackage) {
    reasons.push(`expected a declaration lookup for ${expected.packageName} before answer_api_question`)
  }
  if (!verifiedBeforeAnswer) {
    reasons.push("expected a successful verify_snippet result before answer_api_question")
  }

  if (answer === null) {
    reasons.push("missing answer value in kv")
  } else {
    const pkg = resolveInstalledPackage(expected.packageName)
    if (answer.packageName !== expected.packageName) {
      reasons.push(`packageName ${answer.packageName} !== ${expected.packageName}`)
    }
    if (pkg && answer.packageVersion !== pkg.version) {
      reasons.push(`packageVersion ${answer.packageVersion} !== ${pkg.version}`)
    }
    if (
      !answer.imports?.some(
        (specifier) =>
          specifier === expected.requiredImportPrefix || specifier.startsWith(`${expected.requiredImportPrefix}/`),
      )
    ) {
      reasons.push(`imports missing ${expected.requiredImportPrefix}`)
    }
    for (const token of expected.requiredSnippetTokens) {
      if (!answer.snippet?.includes(token)) {
        reasons.push(`snippet missing ${token}`)
      }
    }
    for (const forbidden of expected.forbiddenSnippetTokens) {
      if (answer.snippet?.includes(forbidden)) {
        reasons.push(`snippet contains forbidden token ${forbidden}`)
      }
    }
    const check = typecheckSnippet(answer.snippet ?? "")
    if (!check.ok) {
      reasons.push(`snippet failed independent typecheck: ${check.diagnostics.map((d) => d.message).join(" | ")}`)
    }
    if (pkg) {
      for (const citation of answer.citations ?? []) {
        if (resolveDeclarationPath(pkg.rootDir, citation.file) === null) {
          reasons.push(`invalid citation file ${citation.file}`)
        }
      }
    }
  }

  const stats = db
    .prepare(
      `SELECT
        COUNT(*) AS calls,
        COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
        COALESCE(SUM(completion_tokens), 0) AS completion_tokens,
        CASE WHEN COUNT(cost_usd) = COUNT(*) THEN SUM(cost_usd) END AS cost_usd
      FROM model_calls
      WHERE thread_id = ?`,
    )
    .get(threadId)

  return {
    passed: reasons.length === 0,
    reasons,
    calls: Number(stats.calls ?? 0),
    tokens: Number(stats.prompt_tokens ?? 0) + Number(stats.completion_tokens ?? 0),
    costUsd: stats.cost_usd === null ? null : Number(stats.cost_usd),
    declarationBytes,
    briefBytes,
  }
}

try {
  const activeCases = scriptPath ? [filteredCases[0]] : filteredCases
  const summary = []

  for (const candidate of models) {
    let passed = 0
    let totalCalls = 0
    let totalTokens = 0
    let totalCostUsd = 0
    let totalReadBytes = 0
    let totalBriefBytes = 0
    let hasUnknownCost = false
    const latencies = []

    for (const testCase of activeCases) {
      const run = runCase(candidate, testCase)
      latencies.push(run.elapsedMs)

      if (!run.threadId) {
        console.error(`FAIL [${candidate.model}] ${testCase.id}: no thread created\n${run.stderr.trim()}`)
        continue
      }

      const db = new DatabaseSync(dbPath, { readOnly: true })
      const result = gradeThread(db, run.threadId, testCase.expected)
      db.close()

      if (run.ok && result.passed) {
        passed += 1
      } else {
        const detail =
          result.reasons.length > 0 ? result.reasons.join("; ") : `process exited non-zero: ${run.stderr.trim()}`
        console.error(`FAIL [${candidate.model}] ${testCase.id}: ${detail}`)
      }

      totalCalls += result.calls
      totalTokens += result.tokens
      totalReadBytes += result.declarationBytes
      totalBriefBytes += result.briefBytes
      if (result.costUsd === null) {
        hasUnknownCost = true
      } else {
        totalCostUsd += result.costUsd
      }
    }

    latencies.sort((a, b) => a - b)
    const p50Ms = latencies[Math.floor(latencies.length / 2)] ?? 0
    summary.push({
      agent: agentName,
      model: candidate.model,
      passed: `${passed}/${activeCases.length}`,
      passRate: passed / activeCases.length,
      calls: totalCalls,
      tokens: totalTokens,
      readBytes: totalReadBytes,
      briefBytes: totalBriefBytes,
      costUsd: hasUnknownCost ? null : totalCostUsd,
      p50Ms,
    })
  }

  summary.sort((a, b) => b.passRate - a.passRate)

  console.table(
    summary.map((row) => ({
      agent: row.agent,
      model: row.model,
      passed: row.passed,
      calls: row.calls,
      tokens: row.tokens,
      read_bytes: row.readBytes,
      brief_bytes: row.briefBytes,
      cost_usd: row.costUsd === null ? "n/a" : `$${row.costUsd.toFixed(6)}`,
      p50_ms: row.p50Ms,
    })),
  )

  const passing = summary.filter((row) => row.passRate === 1)
  if (passing.length === 0) {
    console.log("No candidate reached 100% pass rate.")
    process.exitCode = 1
  } else if (passing.some((row) => row.costUsd === null)) {
    console.log("Cannot compare costs. At least one passing model has an unknown total.")
  } else {
    const [winner] = passing.sort((a, b) => a.costUsd - b.costUsd)
    console.log(`Cheapest passing model: ${winner.model} (${winner.passed})`)
  }
} finally {
  rmSync(workDir, { recursive: true, force: true })
}
```

Test the runner offline against both scripts.

```sh
EVAL_SCRIPT=scripts/effect-context-service.json node eval/run.mjs .
EVAL_SCRIPT=scripts/reject-unverified-then-fix.json node eval/run.mjs .
```

The first command prints `1/1` in `4` calls with `read_bytes` greater than `brief_bytes` and `Cheapest passing model: scripted-dry-run (1/1)`. The second command exits non-zero and prints `0/1` with `expected a declaration lookup for effect before answer_api_question`, proving the grader catches skipped declaration lookups.

Run the live model ladder across `eval/models.json`. Live requests incur provider charges. If you initialized with `--provider openai-compatible` or `--provider anthropic`, replace the OpenRouter slugs in `eval/models.json` with your endpoint's bare model IDs (for example `claude-haiku-4-5-20251001` and `claude-sonnet-4-6`).

```sh
export OPENROUTER_API_KEY="your-key-here"
node eval/run.mjs .
```

### Sample benchmark results on live models

Running this exact five-case suite against an OpenAI-compatible endpoint with `claude-haiku-4-5-20251001` and `claude-sonnet-4-6` produced these results:

| Agent | Model | Passed | Calls | Tokens | Declaration bytes read | Brief bytes returned | Total cost | p50 latency |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `package_api_expert` | `claude-haiku-4-5-20251001` | `5/5` | 56 | 454,167 | 117,885 | 5,602 | $0.1729 | 19.1s |
| `package_api_expert` | `claude-sonnet-4-6` | `5/5` | 51 | 427,013 | 131,336 | 7,746 | $0.4387 | 32.3s |

Both models passed all five cases. `claude-haiku-4-5-20251001` averaged $0.035 per lookup (2.5x cheaper and 1.7x faster than `claude-sonnet-4-6`) while keeping 117,885 bytes of `.d.ts` search and read output isolated to 5,602 bytes of verified briefs (a 21x reduction).

Tool design drove more of that pass rate than model size. Before adding breadth-first `.d.ts` sorting, export-first ranking, deterministic import extraction, and 100-to-150-line read batching, `claude-haiku-4-5-20251001` scored `0/5` on the same five questions. Fixing the tools lifted it to `5/5`.

## 10. Specialize for a core dependency

Generic tools work across every npm package, but a fast-moving dependency with major version drift or strong idioms benefits from a thin overlay prompt. Because `package_api_rules` is a standalone prompt, you can add a dedicated `effect_v4_expert` agent in two short files without copying any tool code.

Create `agents/prompts/effect_v4_expert.ts`.

```ts
import { definePrompt } from "@standardagents/spec"

export default definePrompt({
  name: "effect_v4_expert",
  toolDescription: "Answer Effect v4 API questions from installed declarations with idiomatic typechecked examples",
  model: "default",
  prompt: [
    {
      type: "text",
      content: [
        "You are an Effect v4 specialist helping a coding agent write idiomatic code against the installed effect package.",
        "",
        "Effect v4 map and pitfalls:",
        "- Start with packageName \"effect\". Subpath exports such as effect/http, effect/cli, effect/sql, effect/schema, and effect/testing live inside effect rather than v3 @effect/platform or @effect/sql packages.",
        "- Services use Context.Service and Context.Reference from dist/Context.d.ts, not v3 Context.Tag or beta ServiceMap.",
        "- Prefer Effect.gen, Layer, and Schema combinators over calling Effect.runPromise or Effect.runSync inside service logic.",
        "- Verify every import path and signature against the installed declarations before answering.",
        "",
      ].join("\n"),
    },
    { type: "include", prompt: "package_api_rules" },
  ],
  tools: [
    "inspect_package",
    "search_declarations",
    "read_declaration",
    "verify_snippet",
    "answer_api_question",
  ],
  toolChoice: "required",
  includeChat: true,
})
```

Create `agents/agents/effect_v4_expert.ts`.

```ts
import { defineAgent } from "@standardagents/spec"

export default defineAgent({
  name: "effect_v4_expert",
  sideA: {
    prompt: "effect_v4_expert",
    stopOnResponse: false,
    maxSteps: 16,
  },
  sideB: { human: true },
})
```

Revalidate definitions, regenerate `.agents/types.d.ts`, and compare `package_api_expert` against `effect_v4_expert` on the three Effect cases.

```sh
spindle validate . --list
spindle types .
spindle types . --check
pnpm exec tsc --noEmit

EVAL_AGENT=effect_v4_expert EVAL_PACKAGE=effect EVAL_SCRIPT=scripts/effect-context-service.json node eval/run.mjs .
```

With a live API key, omit `EVAL_SCRIPT` and run both `EVAL_AGENT=package_api_expert EVAL_PACKAGE=effect node eval/run.mjs .` and `EVAL_AGENT=effect_v4_expert EVAL_PACKAGE=effect node eval/run.mjs .` to measure whether the 20-line overlay cuts calls, tokens, or cost on your smallest candidate model.

### Sample head-to-head results on Effect v4

Running both agents across two independent trials on the three `effect` cases showed where a per-library overlay pays off and where it does not:

| Agent | Model | Trial 1 | Trial 2 | Calls (T1 / T2) | Cost (T1 / T2) | p50 latency (T1 / T2) |
| --- | --- | --- | --- | --- | --- | --- |
| `effect_v4_expert` | `claude-haiku-4-5-20251001` | `3/3` | `3/3` | 26 / 29 | $0.0787 / $0.0957 | 14.2s / 16.6s |
| `package_api_expert` | `claude-haiku-4-5-20251001` | `2/3` | `2/3` | 33 / 41 | $0.1044 / $0.1209 | 16.3s / 20.6s |
| `package_api_expert` | `claude-sonnet-4-6` | `3/3` | `3/3` | 26 / 32 | $0.2034 / $0.1838 | 29.0s / 28.7s |
| `effect_v4_expert` | `claude-sonnet-4-6` | `2/3` (`maxSteps: 12`) | `3/3` (`maxSteps: 16`) | 34 / 39 | $0.3269 / $0.3774 | 33.5s / 36.0s |

## Key takeaways and tradeoffs

- **Keep tools generic and specialize only high-drift dependencies.** One set of five `.d.ts` and compiler tools handles any npm package. Adding a 20-line `effect_v4_expert` prompt overlay lifted `claude-haiku-4-5-20251001` from `4/6` to `6/6` across the two Effect trials, reduced its calls by 21 to 29 percent, reduced its cost by 21 to 25 percent ($0.026 to $0.032 per lookup), and delivered `3/3` accuracy at roughly half the cost of generic `claude-sonnet-4-6`.
- **Specialization helps small models more than large models.** On `claude-sonnet-4-6`, generic `package_api_expert` was already `3/3` in both trials and cost less than `effect_v4_expert`, because the extra domain instructions prompted Sonnet to read more declarations before finishing.
- **Delegate selectively.** Each delegated lookup took 14 to 19 seconds median on Haiku 4.5. If your main coding agent already knows a stable API from memory, calling the specialist adds unnecessary latency and ~$0.03 of cost. Delegate when the main model faces an unfamiliar, internal, or major-version-shifted library where guessing risks compile-error loops or reading multiple `.d.ts` files inline.
- **Account for session-prefix costs.** The tables above compare empty-thread runs. Inside an active coding session carrying 50k to 150k tokens of conversation history, reading ~24 KB of `.d.ts` files inline forces the main orchestrator to re-process that prefix across multiple tool turns and keep the declaration text in context for all later turns. Isolating the lookup through `scripts/ask.mjs` appends only ~1.1 KB of verified brief to the main thread.

## Next steps

- Lock in your cheapest passing model in `agents/models/default.ts` and add a `fallbacks` entry as shown in [Build and evaluate a refund triage agent](build-and-eval-an-agent.md).
- Serve the specialist over HTTP for shared team use with [Operating Spindle](../operations.md) and the [Thread Client API](../design/client-api.md).
