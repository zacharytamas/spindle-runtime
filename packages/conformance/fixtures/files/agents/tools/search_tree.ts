import { defineTool } from "@standardagents/spec"

// Lane 10. Seeds a tree with a dotfile and a binary file, then searches it. README.md lists the expected result.
export default defineTool({
  description: "Seed a tree and search it",
  execute: async (state) => {
    await state.writeFile("/conf/app.json", '{"level":"error"}\n', "application/json")
    await state.writeFile("/conf/.hidden.json", "{}\n", "application/json")
    await state.writeFile("/top.json", "[]\n", "application/json")
    await state.writeFile("/logs/run.log", "ok\r\nerr one\r\nfine\r\nerror two\r\n", "text/plain")
    await state.writeFile("/logs/blob.bin", Uint8Array.of(0xff, 0xfe, 0x65, 0x72, 0x72), "application/octet-stream")
    const report = {
      find: await state.findFiles("**/*.json"),
      grep: await state.grepFiles("err(or)?"),
      stats: await state.getFileStats(),
    }
    return { status: "success", result: JSON.stringify(report) }
  },
})
