import { spawnSync } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { createRequire } from "node:module"
import os from "node:os"
import path from "node:path"
import ts from "typescript"
import { getTargetRepo, hashSnippet } from "./package-fs.ts"

const require = createRequire(import.meta.url)

const SUPPRESSION_RE = /@ts-(?:ignore|expect-error|nocheck)\b/u
const TSC_DIAG_RE = /^.*?\((?<line>\d+),(?<column>\d+)\):\s+error\s+TS(?<code>\d+):\s+(?<message>.+)$/u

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

interface TscCommand {
  readonly command: string
  readonly prefixArgs: readonly string[]
}

const findExplicitAny = (code: string): TypecheckDiagnostic | null => {
  const source = ts.createSourceFile("snippet.mts", code, ts.ScriptTarget.ES2022)
  const visit = (node: ts.Node): ts.Node | undefined => {
    if (node.kind === ts.SyntaxKind.AnyKeyword) {
      return node
    }
    return ts.forEachChild(node, visit)
  }
  const keyword = visit(source)
  if (!keyword) {
    return null
  }
  const { line, character } = source.getLineAndCharacterOfPosition(keyword.getStart(source))
  return {
    line: line + 1,
    column: character + 1,
    code: 0,
    message: "Explicit `any` types are not allowed.",
  }
}

const resolveTscCommand = (targetRepo: string): TscCommand => {
  const binName = os.platform() === "win32" ? "tsc.cmd" : "tsc"
  let current = realpathSync(targetRepo)
  while (true) {
    const candidate = path.join(current, "node_modules", ".bin", binName)
    if (existsSync(candidate)) {
      return { command: candidate, prefixArgs: [] }
    }
    if (existsSync(path.join(current, ".git"))) {
      break
    }
    const parent = path.dirname(current)
    if (parent === current) {
      break
    }
    current = parent
  }

  try {
    const tsPkgDir = path.dirname(require.resolve("typescript/package.json"))
    const bundledTsc = path.join(tsPkgDir, "bin", "tsc")
    if (existsSync(bundledTsc)) {
      return { command: process.execPath, prefixArgs: [bundledTsc] }
    }
  } catch {
    // Fall through to PATH lookup.
  }

  return { command: "tsc", prefixArgs: [] }
}

const linkScopePackages = (scopeDir: string, scopeName: string, destScopeDir: string, linked: Set<string>): void => {
  for (const entry of readdirSync(scopeDir, { withFileTypes: true })) {
    if (entry.name.startsWith(".") || (!entry.isDirectory() && !entry.isSymbolicLink())) {
      continue
    }
    const key = `${scopeName}/${entry.name}`
    if (linked.has(key)) {
      continue
    }
    linked.add(key)
    mkdirSync(destScopeDir, { recursive: true })
    symlinkSync(path.join(scopeDir, entry.name), path.join(destScopeDir, entry.name), "dir")
  }
}

const mirrorNodeModules = (targetRepo: string, destNodeModules: string): void => {
  mkdirSync(destNodeModules, { recursive: true })
  const linked = new Set<string>()
  let current = realpathSync(targetRepo)

  while (true) {
    const candidate = path.join(current, "node_modules")
    if (existsSync(candidate) && statSync(candidate).isDirectory()) {
      for (const entry of readdirSync(candidate, { withFileTypes: true })) {
        if (entry.name.startsWith(".") || (!entry.isDirectory() && !entry.isSymbolicLink())) {
          continue
        }
        const sourcePath = path.join(candidate, entry.name)
        if (entry.name.startsWith("@")) {
          linkScopePackages(sourcePath, entry.name, path.join(destNodeModules, entry.name), linked)
        } else if (!linked.has(entry.name)) {
          linked.add(entry.name)
          symlinkSync(sourcePath, path.join(destNodeModules, entry.name), "dir")
        }
      }
    }
    if (existsSync(path.join(current, ".git"))) {
      return
    }
    const parent = path.dirname(current)
    if (parent === current) {
      return
    }
    current = parent
  }
}

// TypeScript 6 and later include no @types package unless the config names it.
const ambientTypes = (nodeModules: string): string[] => {
  const root = path.join(nodeModules, "@types")
  if (!existsSync(root)) {
    return []
  }
  return readdirSync(root).filter((name) => {
    const manifest = path.join(root, name, "package.json")
    // A package that ships its own types leaves a stub here with "typings": null.
    return existsSync(manifest) && JSON.parse(readFileSync(manifest, "utf8")).typings !== null
  })
}

const parseTscDiagnostics = (output: string): TypecheckDiagnostic[] => {
  const diagnostics: TypecheckDiagnostic[] = []
  for (const line of output.split(/\r?\n/u)) {
    const match = TSC_DIAG_RE.exec(line.trim())
    if (!match) {
      continue
    }
    const { code, column, line: lineNum, message } = match.groups ?? {}
    diagnostics.push({
      line: Number(lineNum ?? 1),
      column: Number(column ?? 1),
      code: Number(code ?? 0),
      message: (message ?? line).trim(),
    })
  }
  return diagnostics
}

export const typecheckSnippet = (code: string, targetRepo: string = getTargetRepo()): TypecheckResult => {
  const snippetHash = hashSnippet(code)

  if (SUPPRESSION_RE.test(code)) {
    return {
      ok: false,
      snippetHash,
      diagnostics: [{ line: 1, column: 1, code: 0, message: "TypeScript suppression comments are not allowed." }],
    }
  }

  const anyDiagnostic = findExplicitAny(code)
  if (anyDiagnostic !== null) {
    return {
      ok: false,
      snippetHash,
      diagnostics: [anyDiagnostic],
    }
  }

  if (!existsSync(targetRepo) || !statSync(targetRepo).isDirectory()) {
    return {
      ok: false,
      snippetHash,
      diagnostics: [
        { line: 1, column: 1, code: 0, message: `Target repository directory does not exist: ${targetRepo}` },
      ],
    }
  }

  const tempDir = mkdtempSync(path.join(os.tmpdir(), "spindle-api-check-"))
  try {
    const nodeModules = path.join(tempDir, "node_modules")
    mirrorNodeModules(targetRepo, nodeModules)
    const tsconfigPath = path.join(tempDir, "tsconfig.json")
    writeFileSync(
      tsconfigPath,
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          strict: true,
          noEmit: true,
          skipLibCheck: true,
          esModuleInterop: true,
          types: ambientTypes(nodeModules),
        },
        files: ["snippet.mts"],
      }),
    )
    writeFileSync(path.join(tempDir, "snippet.mts"), code)

    const tsc = resolveTscCommand(targetRepo)
    const result = spawnSync(tsc.command, [...tsc.prefixArgs, "-p", tsconfigPath, "--pretty", "false"], {
      encoding: "utf8",
    })
    if (result.error) {
      return {
        ok: false,
        snippetHash,
        diagnostics: [{ line: 1, column: 1, code: 0, message: result.error.message }],
      }
    }

    const combined = `${result.stdout}\n${result.stderr}`
    const diagnostics = parseTscDiagnostics(combined)
    if (result.status !== 0 && diagnostics.length === 0) {
      diagnostics.push({
        line: 1,
        column: 1,
        code: 0,
        message: combined.trim() || `tsc exited with status ${result.status}`,
      })
    }

    return {
      ok: result.status === 0 && diagnostics.length === 0,
      snippetHash,
      diagnostics,
    }
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
}
