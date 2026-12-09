import type { ThreadState } from "@standardagents/spec"

// Lane 7: a parent hook keeps its child handle past its own call. A relayed handle refuses invokeTool (design note rule
// C1), so the late write is a setValue through the kept handle, which the hook's expiry fences.
const kept = new Map<string, ThreadState>()

export const startProbe = async (parent: ThreadState) => {
  const entry = parent.children[0]
  const child = entry && (await parent.getChildThread(entry.reference))
  if (!child) {
    throw new Error("Create a child before probing its handle")
  }
  await child.queueMessage({ role: "user", content: "admitted before hook expiry" })
  kept.set(parent.threadId, child)
}

export const releaseProbe = async (parent: ThreadState) => {
  const child = kept.get(parent.threadId)
  kept.delete(parent.threadId)
  await child?.setValue("expired_write", "committed").catch(() => undefined)
}
