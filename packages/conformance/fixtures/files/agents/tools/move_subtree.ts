import { defineTool } from "@standardagents/spec"

// Lane 6. Moves a subtree, renames its root, and reports what the tree holds afterwards.
export default defineTool({
  description: "Move and rename a directory subtree",
  execute: async (state) => {
    await state.writeFile("/a/b/c.txt", "c", "text/plain")
    await state.writeFile("/a/d.txt", "d", "text/plain")
    await state.moveFile("/a", "/x/y")
    const renamed = await state.renameFile("/x/y", "z")
    const { entries } = await state.readdirFile("/x/z")
    const report = {
      renamedName: renamed.name,
      renamedPath: renamed.path,
      entries: entries.map((entry) => entry.name),
      statName: (await state.statFile("/x/z"))?.name ?? null,
      oldRoot: await state.statFile("/a"),
      nested: new TextDecoder().decode((await state.readFile("/x/z/b/c.txt")) ?? new ArrayBuffer(0)),
    }
    return { status: "success", result: JSON.stringify(report) }
  },
})
