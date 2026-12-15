import { describe, expect, it } from "@effect/vitest"
import { Effect, FileSystem, Path } from "effect"
import { PlatformLive, readRegularFile } from "#platform"
import { resolveWorkspace } from "#runtime/invocation/workspace.ts"

const expert = { configId: "acme.expert" }
const header = '[agents."acme.expert"]'
const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped()
  const file = path.join(root, "agents.toml")
  const write = (text: string) => fs.writeFileString(file, text)
  return { fs, path, root, file, write }
})

describe("invocation workspace", () => {
  it.effect("canonicalizes a relative workspace once and never searches its parents", () =>
    Effect.gen(function* () {
      const { fs, root, path, write } = yield* fixture
      yield* write("invalid TOML")
      const child = path.join(root, "child")
      yield* fs.makeDirectory(child)
      const link = path.join(root, "link")
      yield* fs.symlink(child, link)
      const current = yield* resolveWorkspace()
      expect(current.root).toBe(yield* fs.realPath(path.resolve(".")))
      const workspace = yield* resolveWorkspace(path.relative(path.resolve("."), link))
      yield* fs.remove(link)
      expect(workspace.root).toBe(yield* fs.realPath(child))
      expect(yield* workspace.settingsFor(expert)).toStrictEqual({})
      expect((yield* resolveWorkspace()).root).toBe(current.root)
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )

  it.effect("rejects missing directories, empty paths and regular files as roots", () =>
    Effect.gen(function* () {
      const { file, write } = yield* fixture
      expect(yield* Effect.flip(resolveWorkspace(file))).toMatch(/workspace/u)
      yield* write("")
      expect(yield* Effect.flip(resolveWorkspace(file))).toMatch(/directory/u)
      expect(yield* Effect.flip(resolveWorkspace(""))).toMatch(/workspace/u)
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )

  it.effect("isolates concurrent workspaces and takes a fresh snapshot per call", () =>
    Effect.gen(function* () {
      const left = yield* fixture
      const right = yield* fixture
      const a = yield* resolveWorkspace(left.root)
      const b = yield* resolveWorkspace(right.root)
      yield* left.write(`${header}\nformat = "brief"`)
      yield* right.write(`${header}\nformat = "explained"`)
      const snapshots = yield* Effect.all([a.settingsFor(expert), b.settingsFor(expert)], { concurrency: 2 })
      const replacement = left.path.join(left.root, "new.toml")
      yield* left.fs.writeFileString(replacement, `${header}\nformat = "updated"`)
      yield* left.fs.rename(replacement, left.file)
      expect(yield* a.settingsFor(expert)).toStrictEqual({ format: "updated" })
      expect(snapshots).toStrictEqual([{ format: "brief" }, { format: "explained" }])
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )

  it.effect("matches the exact quoted ID and keeps scalar and array values literal", () =>
    Effect.gen(function* () {
      const { root, write } = yield* fixture
      const workspace = yield* resolveWorkspace(root)
      yield* write(`[agents.other]
nested = { date = 2026-01-01 }
${header}
format = "$HOME"
enabled = false
limits = [-9007199254740991, 0, 9007199254740991]
mixed = ["", true, 1]
empty = []`)
      expect(yield* workspace.settingsFor(expert)).toStrictEqual({
        format: "$HOME",
        enabled: false,
        limits: [Number.MIN_SAFE_INTEGER, 0, Number.MAX_SAFE_INTEGER],
        mixed: ["", true, 1],
        empty: [],
      })
      expect(yield* workspace.settingsFor({ configId: "acme.Expert" })).toStrictEqual({})
      expect(yield* workspace.settingsFor({ configId: "toString" })).toStrictEqual({})
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )

  it.effect("skips invalid UTF-8 without config_id and rejects it for opted-in tools", () =>
    Effect.gen(function* () {
      const { fs, file, root } = yield* fixture
      const workspace = yield* resolveWorkspace(root)
      yield* fs.writeFile(file, new Uint8Array([0xff]))
      expect(yield* workspace.settingsFor({})).toBeUndefined()
      expect(yield* Effect.flip(workspace.settingsFor(expert))).toMatch(/UTF-8/u)
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )

  it.effect("distinguishes a missing file from a workspace that has disappeared", () =>
    Effect.gen(function* () {
      const { fs, root, path } = yield* fixture
      const child = path.join(root, "child")
      yield* fs.makeDirectory(child)
      const workspace = yield* resolveWorkspace(child)
      yield* fs.remove(child, { recursive: true })
      expect(yield* Effect.flip(workspace.settingsFor(expert))).toMatch(/workspace/u)
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )

  it.effect("never switches to a replacement workspace occupying the original path", () =>
    Effect.gen(function* () {
      const { fs, path, root } = yield* fixture
      const first = path.join(root, "first")
      const second = path.join(root, "second")
      yield* fs.makeDirectory(first)
      yield* fs.makeDirectory(second)
      yield* fs.writeFileString(path.join(second, "agents.toml"), `${header}\nformat = "wrong project"`)
      const workspace = yield* resolveWorkspace(first)
      yield* fs.rename(first, path.join(root, "saved"))
      yield* fs.rename(second, first)
      expect(yield* Effect.flip(workspace.settingsFor(expert))).toMatch(/workspace/u)
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )

  it.effect("accepts exactly 1 MiB and refuses a larger settings file", () =>
    Effect.gen(function* () {
      const { root, write } = yield* fixture
      const workspace = yield* resolveWorkspace(root)
      const text = `${header}\ncount = 3\n#`.padEnd(1024 * 1024, "x")
      yield* write(text)
      expect(yield* workspace.settingsFor(expert)).toStrictEqual({ count: 3 })
      yield* write(`${text}x`)
      expect(yield* Effect.flip(workspace.settingsFor(expert))).toMatch(/1 MiB/u)
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )

  it.effect("refuses a different file swapped in after inspection, even with the same size", () =>
    Effect.gen(function* () {
      const { fs, file, write, root, path } = yield* fixture
      yield* write("first")
      const info = yield* fs.lstat(file)
      yield* fs.rename(file, path.join(root, "old"))
      yield* write("other")
      expect(yield* Effect.flip(readRegularFile(file, info))).toMatch(/regular file/u)
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )

  it.effect("refuses directories and both live and dangling symlinks", () =>
    Effect.gen(function* () {
      const { fs, file, root, path } = yield* fixture
      const workspace = yield* resolveWorkspace(root)
      const target = path.join(root, "other")
      yield* fs.symlink(target, file)
      expect(yield* Effect.flip(workspace.settingsFor(expert))).toMatch(/regular file/u)
      yield* fs.writeFileString(target, "")
      expect(yield* Effect.flip(workspace.settingsFor(expert))).toMatch(/regular file/u)
      yield* fs.remove(file)
      yield* fs.makeDirectory(file)
      expect(yield* Effect.flip(workspace.settingsFor(expert))).toMatch(/regular file/u)
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )

  it.effect.each([
    ["an operator section", "[providers.work]", /providers/u],
    ["a scalar agents section", "agents = true", /agents must be a table/u],
    ["a non-table for another ID", 'agents.other = "hidden"', /other/u],
    ["a malformed document", 'agents = "hidden', /line/u],
    ["duplicate fields", `${header}\nx = 1\nx = "hidden"`, /line/u],
    ["a date", `${header}\nx = 2026-01-01`, /"acme.expert".*x/u],
    ["a nested table", `${header}\nx.value = "hidden"`, /"acme.expert".*x/u],
    ["a nested array", `${header}\nx = [["hidden"]]`, /"acme.expert".*x/u],
    ["an unsafe integer", `${header}\nx = 9007199254740992`, /"acme.expert".*x/u],
    ["a rounded float", `${header}\nx = [1.00000000000000001]`, /"acme.expert".*x/u],
  ] as const)("rejects %s without printing values", ([, text, pattern]) =>
    Effect.gen(function* () {
      const { root, write } = yield* fixture
      yield* write(text)
      const workspace = yield* resolveWorkspace(root)
      const error = yield* Effect.flip(workspace.settingsFor(expert))
      expect(error).toMatch(pattern)
      expect(error).toContain("agents.toml")
      expect(error).not.toContain("hidden")
    }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )
})
