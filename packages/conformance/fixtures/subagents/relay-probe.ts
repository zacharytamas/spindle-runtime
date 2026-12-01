import type { ThreadState } from "@standardagents/spec"

const probes = new Map<string, { entered: () => void; release: () => void; afterHook: Promise<void> }>()

export async function startProbe(parent: ThreadState) {
  const entry = parent.children[0]
  const child = entry && (await parent.getChildThread(entry.reference))
  if (!child) throw new Error("Create a child before probing its handle")
  const started = Promise.withResolvers<void>()
  const after = Promise.withResolvers<void>()
  probes.set(child.threadId, { entered: started.resolve, release: after.resolve, afterHook: after.promise })
  try {
    const result = child.invokeTool("after_expiry", {})
    await Promise.race([
      started.promise,
      result.then((value) => {
        throw new Error(value.error ?? "Child tool returned before entering")
      }),
    ])
    await child.queueMessage({ role: "user", content: "admitted before hook expiry" })
  } catch (error) {
    after.resolve()
    probes.delete(child.threadId)
    throw error
  }
}

export function releaseProbe(parent: ThreadState) {
  const entry = parent.children[0]
  if (entry) probes.get(entry.reference)?.release()
}

export async function writeAfterHook(child: ThreadState) {
  const probe = probes.get(child.threadId)
  if (!probe) throw new Error("Start the relay probe from the parent")
  probe.entered()
  try {
    await probe.afterHook
    await child.setValue("expired_write", "committed")
  } finally {
    probes.delete(child.threadId)
  }
}
