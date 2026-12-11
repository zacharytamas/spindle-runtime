import { expect, it } from "@effect/vitest"
import { Effect, FileSystem } from "effect"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { PlatformLive } from "#platform"
import { stateAtRest } from "#runtime/execution/trigger.ts"
import { query, setupWithPrefix, spindle } from "#runtime/test/cli/processes.ts"
import { pack } from "#runtime/test/execution/skill-fixtures.ts"
import { seed } from "#runtime/test/server/live.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"

it.live(
  "spindle skill manages shared packs by frontmatter name and keeps owner and local copies independent",
  () =>
    Effect.gen(function* () {
      const f = yield* setupWithPrefix("spindle-m73a-cli-")
      const fs = yield* FileSystem.FileSystem
      const dir = f.at("unrelated-directory-name")
      const name = "review-guide"
      yield* fs.makeDirectory(`${dir}/references`, { recursive: true })
      for (const file of pack(name)) {
        yield* fs.writeFileString(`${dir}/${file.path}`, file.content)
      }
      const run = Effect.fn(function* (...args: string[]) {
        const cli = yield* spindle(f.gate, ["skill", ...args, "--db", f.db])
        const code = yield* cli.exit.pipe(Effect.timeout("5 seconds"))
        expect(code, cli.err.join("\n")).toBe(0)
        return cli.out.join("\n")
      })
      for (const scope of [["--shared"], ["--owner", "key:alice"]]) {
        yield* run("install", dir, ...scope)
        expect(yield* run("list", ...scope)).toContain(name)
      }
      const sharedOnly = f.at("shared-only")
      yield* fs.makeDirectory(sharedOnly)
      yield* fs.writeFileString(`${sharedOnly}/SKILL.md`, pack("handbook")[0].content)
      yield* run("install", sharedOnly, "--shared")
      expect(yield* run("list", "--shared")).toContain("handbook")
      expect(yield* run("list", "--owner", "key:alice")).not.toContain("handbook")
      const cliThread = yield* seed(f)
      const localList = Effect.gen(function* () {
        const { skills } = yield* stateAtRest(cliThread)
        return yield* Effect.promise(() => skills.list())
      }).pipe(Effect.provide(makeLayer({ provider: new ScriptedProvider([]) }, { filename: f.db })))
      expect(yield* localList).toEqual([])
      yield* run("install", dir, "--local")
      expect(yield* localList).toMatchObject([{ name }])
      const rows = query(f.db, "SELECT scope,owner_id,enabled FROM skills WHERE name=? ORDER BY scope", [name])
      const privateRows = [
        { scope: "local", owner_id: "", enabled: 1 },
        { scope: "owner", owner_id: "key:alice", enabled: 1 },
      ]
      yield* run("disable", name, "--shared")
      expect(yield* rows).toEqual([...privateRows, { scope: "shared", owner_id: "", enabled: 0 }])
      yield* run("enable", name, "--shared")
      expect(yield* rows).toEqual([...privateRows, { scope: "shared", owner_id: "", enabled: 1 }])
      yield* run("remove", name, "--shared")
      expect(yield* rows).toEqual(privateRows)
    }).pipe(Effect.timeout("40 seconds"), Effect.scoped, Effect.provide(PlatformLive)),
  45_000,
)

it.live(
  "spindle skill install refuses invalid UTF-8 or a link in the pack and keeps the prior skill",
  () =>
    Effect.gen(function* () {
      const f = yield* setupWithPrefix("spindle-m73a-cli-refuse-")
      const fs = yield* FileSystem.FileSystem
      const dir = f.at("pack")
      const [skillMd, example] = pack("review-guide")
      yield* fs.makeDirectory(`${dir}/references`, { recursive: true })
      for (const file of [skillMd, example]) {
        yield* fs.writeFileString(`${dir}/${file.path}`, file.content)
      }
      const install = Effect.gen(function* () {
        const cli = yield* spindle(f.gate, ["skill", "install", dir, "--shared", "--db", f.db])
        const code = yield* cli.exit.pipe(Effect.timeout("5 seconds"))
        return { code, said: [...cli.out, ...cli.err].join("\n") }
      })
      expect(yield* install).toMatchObject({ code: 0 })
      const files = query(f.db, "SELECT path, content FROM skill_files ORDER BY path")
      const before = yield* files
      expect(before).toEqual([skillMd, example])
      yield* fs.writeFile(`${dir}/${example.path}`, new Uint8Array([0x66, 0xff, 0x6f]))
      const invalid = yield* install
      expect(invalid.code, invalid.said).not.toBe(0)
      expect(invalid.said).toContain("is not valid UTF-8")
      expect(yield* files).toEqual(before)
      yield* fs.writeFileString(`${dir}/${example.path}`, example.content)
      yield* fs.symlink(`${dir}/SKILL.md`, `${dir}/references/link.md`)
      const linked = yield* install
      expect(linked.code, linked.said).not.toBe(0)
      expect(linked.said).toContain("references/link.md is a SymbolicLink")
      expect(yield* files).toEqual(before)
    }).pipe(Effect.timeout("40 seconds"), Effect.scoped, Effect.provide(PlatformLive)),
  45_000,
)
