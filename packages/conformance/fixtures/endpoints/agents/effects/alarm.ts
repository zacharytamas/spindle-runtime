import { appendFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { defineEffect } from "@standardagents/spec"
import type { ThreadState } from "@standardagents/spec"
import { z } from "zod"
import { mark, wait } from "../../gate.ts"

export default defineEffect(
  "Record an external action",
  z.object({ key: z.string().uuid(), hold: z.union([z.boolean(), z.literal("forever")]).optional() }),
  async (state: ThreadState, { key, hold }) => {
    const flow = state.execution?.flowId
    if (!flow) {
      throw new Error("Missing execution on alarm")
    }
    const dir = process.env.SPINDLE_GATE_DIR ?? "."
    await appendFile(path.join(dir, "attempts"), `${JSON.stringify({ key, flow, pid: process.pid })}\n`)
    // The application supplies the idempotency key. A replay enters the callback again.
    try {
      await writeFile(path.join(dir, key), flow, { flag: "wx" })
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) {
        throw error
      }
    }
    await mark(`acted-${process.pid}`, flow)
    if (hold === "forever") {
      await new Promise<void>(() => {})
    }
    if (hold === true) {
      await wait(`finish-${process.pid}`)
      await mark(`returned-${process.pid}`)
    }
  },
)
