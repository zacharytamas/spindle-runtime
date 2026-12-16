import { describe, expect, it } from "@effect/vitest"
import { parse } from "acorn"
import { transformSync } from "amaro"
import { Effect, FileSystem, Path } from "effect"
import { PlatformLive } from "#platform"

const PLATFORM_SHORTHANDS = new Set(["#platform"])
const RUNTIME_PREFIX = "#runtime/"

const BLOCKED_EXTERNAL_EXACT = new Set(["@effect/platform-node", "@effect/platform-bun"])

const BLOCKED_EXTERNAL_PREFIXES = [
  "@effect/sql-sqlite-node",
  "@effect/sql-sqlite-bun",
  "@modelcontextprotocol/sdk",
  "quickjs-emscripten-core",
  "@jitl/quickjs-ng-wasmfile-release-sync",
  "acorn",
  "amaro",
  "zod",
  "smol-toml",
]

const ALLOWED_LOCAL_SRC = new Set(["store/model.ts", "server/defaults.ts", "execution/command-environment.ts"])

const BLOCKED_LOCAL_EXACT = new Set([
  "cli/shared.ts",
  "cli/database.ts",
  "cli/human-answer.ts",
  "cli/route-report.ts",
  "cli/tool-input.ts",
  "cli/validate-package.ts",
])

const BLOCKED_LOCAL_PREFIXES = [
  "registry/",
  "providers/",
  "server/",
  "store/",
  "execution/",
  "invocation/",
  "operator/",
]

const staticSpecifiers = (source: string, filename = "module.ts"): readonly string[] => {
  const { code } = transformSync(source, { mode: "strip-only", filename })
  const program = parse(code, { ecmaVersion: "latest", sourceType: "module", allowHashBang: true })
  const found: string[] = []
  for (const node of program.body) {
    if (node.type === "ImportDeclaration" && typeof node.source.value === "string") {
      found.push(node.source.value)
    } else if (
      (node.type === "ExportNamedDeclaration" || node.type === "ExportAllDeclaration") &&
      node.source &&
      typeof node.source.value === "string"
    ) {
      found.push(node.source.value)
    }
  }
  return found
}

const isBlockedExternal = (specifier: string) => {
  if (BLOCKED_EXTERNAL_EXACT.has(specifier)) {
    return true
  }
  for (const prefix of BLOCKED_EXTERNAL_PREFIXES) {
    if (specifier === prefix || specifier.startsWith(`${prefix}/`)) {
      return true
    }
  }
  return false
}

const isBlockedLocal = (targetSrc: string) => {
  if (ALLOWED_LOCAL_SRC.has(targetSrc)) {
    return false
  }
  if (BLOCKED_LOCAL_EXACT.has(targetSrc)) {
    return true
  }
  if (targetSrc.startsWith("cli/") && targetSrc.endsWith("-handler.ts")) {
    return true
  }
  for (const prefix of BLOCKED_LOCAL_PREFIXES) {
    if (targetSrc.startsWith(prefix)) {
      return true
    }
  }
  return false
}

const resolveRuntimeTargets = (specifier: string): readonly string[] => {
  if (PLATFORM_SHORTHANDS.has(specifier)) {
    return ["platform/node.ts", "platform/bun.ts"]
  }
  if (specifier.startsWith(RUNTIME_PREFIX)) {
    return [specifier.slice(RUNTIME_PREFIX.length)]
  }
  return []
}

const checkHeavySpecifier = (fromSrc: string, specifier: string): string | undefined => {
  if (isBlockedExternal(specifier)) {
    return `${fromSrc} statically imports heavy dependency "${specifier}"`
  }
  for (const target of resolveRuntimeTargets(specifier)) {
    if (isBlockedLocal(target)) {
      return `${fromSrc} statically imports heavy module "${specifier}"`
    }
  }
  return undefined
}

describe("CLI startup module closure", () => {
  it("collects static imports and re-exports while ignoring type-only and dynamic imports", () => {
    const sample = [
      "#!/usr/bin/env node",
      'import { Command } from "effect/cli"',
      'import type { Thread } from "#runtime/store/sqlite.ts"',
      'export { platformName } from "#platform"',
      'export * from "#runtime/cli/flags.ts"',
      'export type { Execution } from "#runtime/execution/Execution.ts"',
      'const lazy = () => import("#runtime/cli/run-handler.ts")',
    ].join("\n")

    expect(staticSpecifiers(sample, "main.ts")).toStrictEqual(["effect/cli", "#platform", "#runtime/cli/flags.ts"])
  })

  it("flags blocked external and local targets while permitting lazy and shared light modules", () => {
    expect(checkHeavySpecifier("platform/shared.ts", "@effect/platform-node")).toBeDefined()
    expect(checkHeavySpecifier("platform/node.ts", "@effect/sql-sqlite-node")).toBeDefined()
    expect(checkHeavySpecifier("cli/serve.ts", "#runtime/cli/serve-handler.ts")).toBeDefined()
    expect(checkHeavySpecifier("cli/validate.ts", "#runtime/registry/validate.ts")).toBeDefined()
    expect(checkHeavySpecifier("platform/node.ts", "@effect/platform-node/NodeServices")).toBeUndefined()
    expect(checkHeavySpecifier("cli/serve.ts", "#runtime/server/defaults.ts")).toBeUndefined()
    expect(checkHeavySpecifier("cli/flags.ts", "#runtime/store/model.ts")).toBeUndefined()
    expect(checkHeavySpecifier("cli/main.ts", "#runtime/execution/command-environment.ts")).toBeUndefined()
  })

  it.effect("keeps main.ts static closure free of handlers, database drivers, and heavyweight parsers", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* path.fromFileUrl(new URL("../../../../", import.meta.url))
      const srcRoot = path.join(root, "packages", "runtime", "src")

      const visited = new Set<string>()
      const pending = ["cli/main.ts"]
      const findings: string[] = []

      while (pending.length > 0) {
        const current = pending.shift()
        if (current === undefined || visited.has(current)) {
          continue
        }
        visited.add(current)
        const source = yield* fs.readFileString(path.join(srcRoot, current))
        for (const specifier of staticSpecifiers(source, current)) {
          const finding = checkHeavySpecifier(current, specifier)
          if (finding !== undefined) {
            findings.push(finding)
          }
          for (const target of resolveRuntimeTargets(specifier)) {
            if (!visited.has(target)) {
              pending.push(target)
            }
          }
        }
      }

      expect([...visited]).toContain("platform/node.ts")
      expect([...visited]).toContain("platform/bun.ts")
      expect([...visited]).toContain("platform/shared.ts")
      expect(findings).toStrictEqual([])
    }).pipe(Effect.provide(PlatformLive)),
  )
})
