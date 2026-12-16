import { describe, expect, it } from "@effect/vitest"
import { parse } from "acorn"
import type { Expression, ObjectExpression, Program } from "acorn"
import { transformSync } from "amaro"
import { Effect, FileSystem, Path } from "effect"
import { PlatformLive } from "#platform"

const parseTsProgram = (source: string, filename: string): Program => {
  const { code } = transformSync(source, { mode: "strip-only", filename })
  return parse(code, { ecmaVersion: "latest", sourceType: "module", allowHashBang: true })
}

const unwrapObject = (expr: Expression): ObjectExpression | undefined => {
  if (expr.type === "ObjectExpression") {
    return expr
  }
  if (expr.type === "CallExpression" && expr.arguments[0]?.type === "ObjectExpression") {
    return expr.arguments[0]
  }
  return undefined
}

const configObject = (program: Program): ObjectExpression | undefined => {
  for (const node of program.body) {
    if (node.type !== "ExportDefaultDeclaration") {
      continue
    }
    const { declaration } = node
    if (
      declaration.type !== "FunctionDeclaration" &&
      declaration.type !== "ClassDeclaration" &&
      declaration.type !== "ObjectExpression"
    ) {
      return unwrapObject(declaration)
    }
    if (declaration.type === "ObjectExpression") {
      return declaration
    }
  }
  return undefined
}

const propertyValue = (obj: ObjectExpression, name: string): Expression | undefined => {
  for (const prop of obj.properties) {
    if (prop.type !== "Property") {
      continue
    }
    let keyName: string | undefined
    if (prop.key.type === "Identifier") {
      keyName = prop.key.name
    } else if (prop.key.type === "Literal") {
      keyName = String(prop.key.value)
    }
    if (keyName === name) {
      return prop.value as Expression
    }
  }
  return undefined
}

const stringList = (expr: Expression | undefined): readonly string[] => {
  if (expr?.type !== "ArrayExpression") {
    return []
  }
  const items: string[] = []
  for (const element of expr.elements) {
    if (element?.type === "Literal" && typeof element.value === "string") {
      items.push(element.value)
    }
  }
  return items
}

const extractVitestIsolation = (source: string) => {
  const root = configObject(parseTsProgram(source, "vitest.config.ts"))
  const testObj = root ? propertyValue(root, "test") : undefined
  const projects = testObj?.type === "ObjectExpression" ? propertyValue(testObj, "projects") : undefined
  if (projects?.type !== "ArrayExpression") {
    return { isolatedInclude: [] as readonly string[], sharedExclude: [] as readonly string[] }
  }
  const isolatedInclude: string[] = []
  const sharedExclude: string[] = []
  for (const entry of projects.elements) {
    if (entry?.type !== "ObjectExpression") {
      continue
    }
    const projectTest = propertyValue(entry, "test")
    if (projectTest?.type !== "ObjectExpression") {
      continue
    }
    const isolateNode = propertyValue(projectTest, "isolate")
    if (isolateNode?.type !== "Literal" || typeof isolateNode.value !== "boolean") {
      continue
    }
    if (isolateNode.value) {
      isolatedInclude.push(...stringList(propertyValue(projectTest, "include")))
    } else {
      sharedExclude.push(...stringList(propertyValue(projectTest, "exclude")))
    }
  }
  return { isolatedInclude, sharedExclude }
}

const extractViMockExemptions = (source: string): readonly string[] => {
  const root = configObject(parseTsProgram(source, "oxlint.config.ts"))
  const overrides = root ? propertyValue(root, "overrides") : undefined
  if (overrides?.type !== "ArrayExpression") {
    return []
  }
  const exempt: string[] = []
  for (const entry of overrides.elements) {
    if (entry?.type !== "ObjectExpression") {
      continue
    }
    const rules = propertyValue(entry, "rules")
    if (rules?.type !== "ObjectExpression") {
      continue
    }
    const ruleSetting = propertyValue(rules, "spindle/no-shared-vi-mock")
    if (ruleSetting?.type === "Literal" && ruleSetting.value === "off") {
      exempt.push(...stringList(propertyValue(entry, "files")))
    }
  }
  return exempt
}

const hasAfterEachRealTimersReset = (source: string): boolean => {
  const program = parseTsProgram(source, "setup.ts")
  for (const node of program.body) {
    if (node.type !== "ExpressionStatement" || node.expression.type !== "CallExpression") {
      continue
    }
    const call = node.expression
    if (call.callee.type !== "Identifier" || call.callee.name !== "afterEach") {
      continue
    }
    const [callback] = call.arguments
    if (callback?.type !== "ArrowFunctionExpression" && callback?.type !== "FunctionExpression") {
      continue
    }
    if (callback.body.type !== "BlockStatement") {
      continue
    }
    for (const stmt of callback.body.body) {
      if (stmt.type !== "ExpressionStatement" || stmt.expression.type !== "CallExpression") {
        continue
      }
      const { callee } = stmt.expression
      if (
        callee.type === "MemberExpression" &&
        !callee.computed &&
        callee.object.type === "Identifier" &&
        callee.object.name === "vi" &&
        callee.property.type === "Identifier" &&
        callee.property.name === "useRealTimers"
      ) {
        return true
      }
    }
  }
  return false
}

describe("vitest shared-worker isolation config", () => {
  it.effect("keeps vitest isolated include and shared exclude lists identical and non-empty", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* path.fromFileUrl(new URL("../../../../", import.meta.url))
      const vitestSource = yield* fs.readFileString(path.join(root, "vitest.config.ts"))
      const { isolatedInclude, sharedExclude } = extractVitestIsolation(vitestSource)

      expect(isolatedInclude.length).toBeGreaterThan(0)
      expect(isolatedInclude.toSorted()).toStrictEqual(sharedExclude.toSorted())
    }).pipe(Effect.provide(PlatformLive)),
  )

  it.effect("keeps oxlint vi.mock exemptions confined to files isolated in vitest.config.ts", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* path.fromFileUrl(new URL("../../../../", import.meta.url))
      const [vitestSource, oxlintSource] = yield* Effect.all(
        [
          fs.readFileString(path.join(root, "vitest.config.ts")),
          fs.readFileString(path.join(root, "oxlint.config.ts")),
        ],
        { concurrency: "unbounded" },
      )
      const { isolatedInclude } = extractVitestIsolation(vitestSource)
      const isolatedSet = new Set(isolatedInclude)
      const exempt = extractViMockExemptions(oxlintSource)

      expect(exempt.length).toBeGreaterThan(0)
      for (const file of exempt) {
        expect(isolatedSet.has(file)).toBe(true)
      }
    }).pipe(Effect.provide(PlatformLive)),
  )

  it.effect("resets fake timers in packages/runtime/test/setup.ts afterEach", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* path.fromFileUrl(new URL("../../../../", import.meta.url))
      const setupSource = yield* fs.readFileString(path.join(root, "packages", "runtime", "test", "setup.ts"))

      expect(hasAfterEachRealTimersReset(setupSource)).toBe(true)
    }).pipe(Effect.provide(PlatformLive)),
  )
})
