import { describe, expect, it } from "@effect/vitest"
import type { CodeExecutionError } from "@standardagents/spec"
import { useCodeState } from "#runtime/test/execution/code-fixtures.ts"

const withCodeState = useCodeState()

const internalDetail =
  /__spindle_|<lockdown>|node:internal|file:\/\/\/|(?:code-worker(?:-host)?|code-transform)\.[cm]?[jt]s:\d+|node_modules[/\\]|[/\\](?:Users|home|private|tmp|var|opt)[/\\]|[A-Z]:\\|wasm-function\[/iu
const diagnosticText = (error?: CodeExecutionError) =>
  [error?.message, error?.stack, error?.filename, error?.specifier].join("\n")

const forbidden = [
  "./missing.ts",
  "../../outside.ts",
  "/abs.js",
  "https://example.invalid/fixture",
  "file:fixture",
  "data:text/javascript,export default 1",
  "node:path",
  "bad\0name",
  "__spindle_fixture",
]

describe("runCode modules", () => {
  it.effect("imports the default and named values as immutable guest data", () =>
    withCodeState(async (state) => {
      const pkg = { default: { items: [{ label: "first" }] }, x: [2], empty: undefined, enabled: true, nil: null }
      const result = await state.runCode(
        `
        import def, { x } from "pkg"
        import * as ns from "pkg"
        const refused = (change) => {
          try { change(); return false } catch (error) { return error instanceof TypeError }
        }
        export default {
          keys: Object.keys(ns).sort(),
          values: [ns.default === def, ns.x === x, def.items[0].label, x[0], ns.enabled, ns.nil, ns.empty === undefined],
          immutable: [!Object.isExtensible(ns), ...[def, def.items, def.items[0], x].map(Object.isFrozen)],
          refused: [refused(() => { ns.x = 0 }), refused(() => { def.items[0].label = "edited" }),
            refused(() => { x.push(3) })],
          after: [def.items[0].label, x.length]
        }`,
        { imports: { pkg } },
      )
      expect(pkg).toStrictEqual({
        default: { items: [{ label: "first" }] },
        x: [2],
        empty: undefined,
        enabled: true,
        nil: null,
      })
      expect(Object.isFrozen(pkg.default.items[0])).toBe(false)
      expect(result).toMatchObject({
        status: "success",
        result: {
          keys: ["default", "empty", "enabled", "nil", "x"],
          values: [true, true, "first", 2, true, null, true],
          immutable: [true, true, true, true, true],
          refused: [true, true, true],
          after: ["first", 1],
        },
      })
    }),
  )

  it.effect("reports the bare specifier for missing imports and missing exports", () =>
    withCodeState(async (state) => {
      for (const [specifier, binding] of [
        ["unknown", "value"],
        ["pkg", "{ absent }"],
        ["pkg", "value"],
      ] as const) {
        const result = await state.runCode(`import ${binding} from "${specifier}"; export default 1`, {
          language: "javascript",
          imports: { pkg: { present: 1 } },
          modules: { "./unknown": "export default 1" },
        })
        expect(result, `${binding} from ${specifier}`).toMatchObject({ status: "link_error", error: { specifier } })
        expect(diagnosticText(result.error)).not.toMatch(internalDetail)
      }
    }),
  )

  it.effect("resolves sibling and parent imports from the entry and each dependency", () =>
    withCodeState(async (state) => {
      const modules = {
        "./value.ts": "export default 'root'",
        "./src/value.ts": "export default 'src'",
        "./src/lib/read.ts":
          "import here from './value.ts'; import parent from '../value.ts'; export default [here, parent]",
        "./src/lib/value.ts": "export default 'lib'",
      }
      const source = "import value from './value.ts'; export default value"
      await expect(state.runCode(source, { modules })).resolves.toMatchObject({ status: "success", result: "root" })
      const nested = await state.runCode(
        `
        import here from './value.ts'
        import root from '../value.ts'
        import pair from './lib/read.ts'
        export default [here, root, ...pair]`,
        { filename: "src/app.ts", modules },
      )
      expect(nested).toMatchObject({ status: "success", result: ["src", "root", "lib", "src"] })
    }),
  )

  it.effect("links cycles once and preserves live bindings across the cycle", () =>
    withCodeState(async (state) => {
      const result = await state.runCode(
        "import { read, advance } from './a.ts'; export default [read(), advance(), read()]",
        {
          modules: {
            "./a.ts":
              "import { current } from './b.ts'; export let n = 1; export const read = current; export const advance = () => ++n",
            "./b.ts": "import { n } from './a.ts'; export function current() { return n }",
          },
        },
      )
      expect(result).toMatchObject({ status: "success", result: [1, 2, 2] })
    }),
  )

  for (const language of [undefined, "typescript"] as const) {
    it.effect(`erases dependency types and enums in ${language ?? "default"} mode`, () =>
      withCodeState(async (state) => {
        // The host tsconfig sets erasableSyntaxOnly and rewrites relative import extensions.
        const modules = {
          "./answer.ts": `import type { Missing } from './types-only.ts'
            import { Axis } from './axis.ts'
            namespace Box { export const n: Missing = Axis.Y }
            const intentionallyWrong: string = Box.n as number
            export default intentionallyWrong`,
          "./axis.ts": "export enum Axis { X = 3, Y }",
        }
        const result = await state.runCode("export { default } from './answer.ts'", {
          ...(language && { language }),
          modules,
        })
        expect(result).toMatchObject({ status: "success", result: 4 })
      }),
    )
  }

  it.effect("parses dependency source as raw JavaScript in JavaScript mode", () =>
    withCodeState(async (state) => {
      const result = await state.runCode("export { default } from './value.ts'", {
        language: "javascript",
        modules: { "./value.ts": "// source\nconst x: number = 3\nexport default x" },
      })
      expect(result).toMatchObject({ status: "link_error", error: { filename: "./value.ts", line: 2, column: 8 } })
    }),
  )

  it.effect("rejects forbidden static imports and re-exports with a public specifier", () =>
    withCodeState(async (state) => {
      for (const specifier of forbidden) {
        for (const declaration of ["import", "export * from", "export { x } from"]) {
          const result = await state.runCode(`${declaration} ${JSON.stringify(specifier)}; export default 0`, {
            language: "javascript",
            filename: "src/app.js",
          })
          expect(result, `${declaration} ${JSON.stringify(specifier)}`).toMatchObject({
            status: "link_error",
            error: { specifier: expect.stringMatching(/\S/u) },
          })
          expect(diagnosticText(result.error)).not.toMatch(internalDetail)
          if (!specifier.startsWith("__spindle_") && !specifier.includes("\0")) {
            expect(result.error?.specifier).toBe(specifier)
          }
        }
      }
    }),
  )

  it.effect("resolves dynamic bare and relative imports from the importing module", () =>
    withCodeState(async (state) => {
      const result = await state.runCode("export { default } from './lib/load.js'", {
        filename: "src/app.js",
        imports: { pkg: { x: 7 } },
        modules: {
          "./src/mod.ts": "export default 'entry sibling'",
          "./src/lib/mod.ts": "export default 'loader sibling'",
          "./src/lib/load.js": `const local = await import('./mod.ts'); const pkg = await import('pkg');
            export default [local.default, pkg.x]`,
        },
      })
      expect(result).toMatchObject({ status: "success", result: ["loader sibling", 7] })
    }),
  )

  it.effect("settles literal imports against the virtual module graph", () =>
    withCodeState(async (state) => {
      const specifiers = [...forbidden, "./present.ts"]
      const imports = specifiers.map(
        (specifier) => `import(${JSON.stringify(specifier)}).then(ns => ns.default, () => "rejected")`,
      )
      const result = await state.runCode(`export default await Promise.all([${imports.join(",\n")}])`, {
        language: "javascript",
        modules: { "./present.ts": "export default 'present'" },
      })
      expect(result).toMatchObject({ status: "success", result: [...forbidden.map(() => "rejected"), "present"] })
    }),
  )

  it.effect("settles computed imports as promises after coercing the specifier", () =>
    withCodeState(async (state) => {
      const result = await state.runCode(
        `
        const requests = ${JSON.stringify([...forbidden, "pkg"])}
        const outcomes = []
        for (const text of requests) {
          let reads = 0
          const specifier = { toString() { reads++; return text } }
          const outcome = await import(specifier).then(ns => ns.value, () => "rejected")
          outcomes.push([outcome, reads])
        }
        export default outcomes`,
        { language: "javascript", imports: { pkg: { value: "allowed" } } },
      )
      expect(result).toMatchObject({
        status: "success",
        result: [...forbidden.map(() => ["rejected", 1]), ["allowed", 1]],
      })
    }),
  )

  it.effect("keeps ordinary relative filenames containing scheme or reserved text addressable", () =>
    withCodeState(async (state) => {
      const result = await state.runCode(
        `
        import a from './labels/https:example.js'
        import b from './labels/__spindle_fixture.js'
        export default [a,b,(await import('./labels/https:example.js')).default,
          (await import('./labels/__spindle_fixture.js')).default]`,
        {
          modules: {
            "./labels/https:example.js": "export default 3",
            "./labels/__spindle_fixture.js": "export default 4",
          },
        },
      )
      expect(result).toMatchObject({ status: "success", result: [3, 4, 3, 4] })
    }),
  )

  it.effect("gives each module stable frozen import.meta with its own logical URL", () =>
    withCodeState(async (state) => {
      const source = `
        const Object = null
        const obj = { import: { meta: "property" } }
        function annotated() { /* import.meta */ return obj.import.meta }
        export const meta = import.meta
        export default [import.meta.url, meta === import.meta, globalThis.Object.isFrozen(meta),
          'import.meta', annotated(), annotated.toString().includes('/* import.meta */')]`
      const observation = (url: string) => [url, true, true, "import.meta", "property", true]
      await expect(state.runCode(source, { language: "javascript" })).resolves.toMatchObject({
        status: "success",
        result: observation("sandbox:<runCode>"),
      })
      const result = await state.runCode(
        `
        import child, { meta } from './child.js'
        export default [import.meta.url, meta === import.meta, child]`,
        {
          language: "javascript",
          filename: "src/app.ts",
          modules: { "./src/child.js": source },
        },
      )
      expect(result).toMatchObject({
        status: "success",
        result: ["sandbox:src/app.ts", false, observation("sandbox:./src/child.js")],
      })
    }),
  )

  it.effect("keeps parentheses and comments around dynamic import arguments", () =>
    withCodeState(async (state) => {
      const options = {
        language: "javascript",
        imports: { pkg: { x: 6 } },
        modules: { "./m.js": "export default 5", "./name.js": "export default 0" },
      } as const
      for (const [source, expected] of [
        ['export default (await import(("./m.js"))).default', 5],
        ['export default (await import((0, "pkg"))).x', 6],
        ['export default (await import(import("./name.js") && "./m.js")).default', 5],
        ['export default (await import /* ( */\n// (\n  ("./m.js")).default', 5],
      ] as const) {
        await expect(state.runCode(source, options), source).resolves.toMatchObject({
          status: "success",
          result: expected,
        })
      }
      const failing = 'const m = await import(("./m.js")); missingBinding'
      const result = await state.runCode(failing, { ...options, filename: "main.js" })
      expect(result).toMatchObject({
        status: "error",
        error: { filename: "main.js", line: 1, column: failing.indexOf("missingBinding") + 1 },
      })
    }),
  )

  for (const language of ["typescript", "javascript"] as const) {
    it.effect(`reports a missing relative named export at the importing edge in ${language} mode`, () =>
      withCodeState(async (state) => {
        const head = language === "typescript" ? "enum E { A }\n" : "// head\n"
        const modules = {
          "./m.js": "export const present = 1; export * as all from './n.js'",
          "./n.js": "export const n = 1",
          "./s1.js": "export * from './s2.js'; export const one = 1",
          "./s2.js": "export * from './s1.js'; export * from './m.js'; export const two = 2",
          "./parent.js": `${head}export { missing as default } from "./m.js"`,
        }
        const direct = await state.runCode(`${head}import { absent } from "./m.js"\nexport default absent`, {
          language,
          filename: "main.js",
          modules,
        })
        expect(direct).toMatchObject({
          status: "link_error",
          error: { filename: "main.js", line: 2, column: 24, specifier: "./m.js" },
        })
        const chained = await state.runCode('import value from "./parent.js"\nexport default value', {
          language,
          filename: "main.js",
          modules,
        })
        expect(chained).toMatchObject({
          status: "link_error",
          error: { filename: "./parent.js", line: 2, column: 36, specifier: "./m.js" },
        })
        await expect(
          state.runCode('import { present, all, one, two } from "./s1.js"\nexport default [present, all.n, one, two]', {
            language,
            modules,
          }),
        ).resolves.toMatchObject({ status: "success", result: [1, 1, 1, 2] })
      }),
    )

    it.effect(
      `reports an ambiguous chained re-export at the requesting edge while resolving diamond star exports in ${language} mode`,
      () =>
        withCodeState(async (state) => {
          const head = language === "typescript" ? "enum E { A }\n" : "// head\n"
          const parentLine = 'export { color as chosen } from "./names.js"'
          const directLine = 'import { color } from "./names.js"'
          const modules = {
            "./a.js": 'export const color = "red"; export const onlyA = 1',
            "./b.js": 'export const color = "blue"',
            "./names.js": 'export * from "./a.js"; export * from "./b.js"',
            "./parent.js": `${head}${parentLine}`,
            "./shared.js": 'export const tone = "green"',
            "./via-export.js": 'export { tone } from "./shared.js"',
            "./via-star.js": 'export * from "./shared.js"',
            "./diamond.js": 'export * from "./via-export.js"; export * from "./via-star.js"',
            "./shadow.js": 'export const color = "local"; export * from "./names.js"',
          }
          const chained = await state.runCode('import { chosen } from "./parent.js"\nexport default chosen', {
            language,
            filename: "main.js",
            modules,
          })
          expect(chained).toMatchObject({
            status: "link_error",
            error: {
              filename: "./parent.js",
              line: 2,
              column: parentLine.indexOf('"./names.js"') + 1,
              specifier: "./names.js",
            },
          })
          const direct = await state.runCode(`${head}${directLine}\nexport default color`, {
            language,
            filename: "main.js",
            modules,
          })
          expect(direct).toMatchObject({
            status: "link_error",
            error: {
              filename: "main.js",
              line: 2,
              column: directLine.indexOf('"./names.js"') + 1,
              specifier: "./names.js",
            },
          })
          await expect(
            state.runCode(
              'import { tone } from "./diamond.js"; import { color } from "./shadow.js"; import * as ns from "./names.js"\nexport default [tone, color, ns.onlyA, "color" in ns]',
              { language, modules },
            ),
          ).resolves.toMatchObject({ status: "success", result: ["green", "local", 1, false] })
        }),
    )
  }

  it.effect("refuses an entry filename that names a module key once normalized", () =>
    withCodeState(async (state) => {
      expect(() =>
        state.runCode("export default 1", { filename: "src/../a.js", modules: { "./a.js": "export default 1" } }),
      ).toThrow(expect.objectContaining({ _tag: "InvalidArguments" }))
    }),
  )

  it.effect("settles an uncaught dynamic import of a broken module with that module's diagnostic", () =>
    withCodeState(async (state) => {
      for (const [broken, at] of [
        ["// broken\nconst = 1\nexport default 1", { line: 2, column: 7 }],
        ['// broken\nimport "./absent.js"\nexport default 1', { line: 2, column: 8, specifier: "./absent.js" }],
      ] as const) {
        const modules = { "./broken.ts": broken }
        const result = await state.runCode('await import("./broken.ts")\nexport default 1', { modules })
        expect(result, broken).toMatchObject({ status: "error", error: { filename: "./broken.ts", ...at } })
        expect(diagnosticText(result.error)).not.toMatch(internalDetail)
        const caught = await state.runCode('try { await import("./broken.ts") } catch {}\nthrow new Error("after")', {
          modules,
          filename: "main.ts",
        })
        expect(caught, broken).toMatchObject({
          status: "error",
          error: { message: "after", filename: "main.ts", line: 2, column: "throw new ".length + 1 },
        })
        expect(caught.error).not.toHaveProperty("specifier")
      }
    }),
  )
})

const prelude = {
  typescript: [
    "enum Tone {",
    "  Light,",
    "  Dark",
    "}",
    "namespace Palette {",
    "  export const light = Tone.Light",
    "}",
  ],
  javascript: ["// caller source", "const light = 0"],
}

describe("runCode diagnostics", () => {
  for (const language of ["typescript", "javascript"] as const) {
    for (const location of ["entry", "dependency"] as const) {
      for (const failure of ["syntax", "linker", "runtime"] as const) {
        it.effect(`maps and sanitizes a ${language} ${location} ${failure} failure`, () =>
          withCodeState(async (state) => {
            const lines = prelude[language]
            const cases = {
              syntax: {
                line: "void import.meta; export { __spindle_meta_fixture }",
                token: "__spindle_meta_fixture",
                status: "link_error",
              },
              linker: { line: 'void import.meta; import "./absent.js"', token: '"./absent.js"', status: "link_error" },
              runtime: {
                line: 'void import.meta; const load = () => import("./ready.js"); missingBinding',
                token: "missingBinding",
                status: "error",
              },
            }
            const at = cases[failure]
            const source = [...lines, at.line, "export default 1"].join("\n")
            const entry = language === "typescript" ? "src/main.ts" : "src/main.js"
            const dependency = language === "typescript" ? "./src/part.ts" : "./src/part.js"
            const modules = { "./src/ready.js": "export default 1" }
            const options = { language, filename: entry }
            const result =
              location === "entry"
                ? await state.runCode(source, { ...options, modules })
                : await state.runCode(`export { default } from "${dependency.replace("./src/", "./")}"`, {
                    ...options,
                    modules: { ...modules, [dependency]: source },
                  })
            expect(result).toMatchObject({
              status: at.status,
              error: {
                filename: location === "entry" ? entry : dependency,
                line: lines.length + 1,
                column: at.line.indexOf(at.token) + 1,
                ...(failure === "linker" && { specifier: "./absent.js" }),
                ...(failure === "runtime" && {
                  name: "ReferenceError",
                  message: expect.stringContaining("missingBinding"),
                }),
              },
            })
            expect(diagnosticText(result.error)).not.toMatch(internalDetail)
            expect(result).not.toHaveProperty("result")
          }),
        )
      }
    }
  }

  for (const language of ["typescript", "javascript"] as const) {
    it.effect(`reports UTF-16 syntax columns past wide characters and tabs in ${language} mode`, () =>
      withCodeState(async (state) => {
        const lines = prelude[language]
        for (const [source, line, column] of [
          ['void "🍏é中"; const = 4', 1, 20],
          [[...lines, 'void "🍏é中"; const = 4'].join("\n"), lines.length + 1, 20],
          ["a\t; const = 4", 1, 11],
        ] as const) {
          const result = await state.runCode(source, { language, filename: "wide.ts" })
          expect(result, source).toMatchObject({ status: "link_error", error: { filename: "wide.ts", line, column } })
        }
      }),
    )
  }

  it.effect("removes private paths and helper names from caller-visible error fields", () =>
    withCodeState(async (state) => {
      const result = await state.runCode(
        `
        throw new Error("fixture failed: __spindle_meta_fixture /home/fixture/private.ts")`,
        {
          language: "javascript",
          filename: "/home/fixture/src/__spindle_meta_fixture.js",
        },
      )
      expect(result).toMatchObject({ status: "error", error: { message: expect.stringContaining("fixture failed") } })
      expect(diagnosticText(result.error)).not.toMatch(internalDetail)
    }),
  )
})
