import { defineTool } from "@standardagents/spec"

// Lane 7. Each call must be refused with an error that names the path rule.
const attempts: readonly (readonly [
  string,
  (state: Parameters<Parameters<typeof defineTool>[0]["execute"]>[0]) => Promise<unknown>,
])[] = [
  ["../x", (state) => state.writeFile("../x", "x", "text/plain")],
  ["/a/./b", (state) => state.writeFile("/a/./b", "x", "text/plain")],
  ["NUL", (state) => state.writeFile("/a\u0000b", "x", "text/plain")],
  [
    "4097 bytes",
    (state) => state.writeFile(`/${Array.from({ length: 17 }, () => "x".repeat(240)).join("/")}`, "x", "text/plain"),
  ],
  ["rename a/b", (state) => state.renameFile("/notes", "a/b")],
]

export default defineTool({
  description: "Try paths that must be refused",
  execute: async (state) => {
    await state.mkdirFile("/notes")
    const results: Record<string, string> = {}
    for (const [label, attempt] of attempts) {
      try {
        await attempt(state)
        results[label] = "ACCEPTED"
      } catch (error) {
        results[label] = error instanceof Error ? error.message : String(error)
      }
    }
    return { status: "success", result: JSON.stringify(results) }
  },
})
