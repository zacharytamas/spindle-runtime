import { expect } from "@effect/vitest"
import type { ProviderStreamChunk } from "@standardagents/spec"
import { Effect } from "effect"
import { vi } from "vitest"
import { z } from "zod"
import { gate, project } from "#conformance/scenarios/harness.ts"
import type { Setup } from "#conformance/scenarios/harness.ts"
import * as cli from "#runtime/cli/shared.ts"
import * as connections from "#runtime/server/connections.ts"
import { receipt } from "#runtime/test/server/client-send-fixtures.ts"
import { writeBody } from "#runtime/test/server/client-write-fixtures.ts"
import { frameServer, nextFrame } from "#runtime/test/server/durable-frame-fixtures.ts"
import type { Peer } from "#runtime/test/server/socket.ts"
import { bearer, prefix } from "#runtime/test/server/stream-fixtures.ts"
import { registryOf } from "#runtime/test/spindle-driver.ts"

export const liveServer = Effect.fn(function* (setup: Setup) {
  const registry = registryOf(project(setup))
  const spy = vi.spyOn(cli, "commandRegistry").mockReturnValueOnce(registry)
  yield* Effect.addFinalizer(() => Effect.sync(() => spy.mockRestore()))
  const s = yield* frameServer()
  const post = (role: "user" | "assistant" = "user") =>
    s
      .request(`${prefix}/threads/mine/messages`, writeBody("POST", { role, content: "go" }, bearer(s.key)))
      .pipe(Effect.flatMap(receipt))
  return { ...s, post }
})

export const finish = {
  type: "finish",
  finishReason: "stop",
  usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
} as const satisfies ProviderStreamChunk
export const content = (delta: string) => ({ type: "content-delta", delta }) as const
export const reasoning = (delta: string) => ({ type: "reasoning-delta", delta }) as const

export const pause = () => {
  const entered = gate()
  const resume = gate()
  return {
    wait: async () => {
      entered.release()
      await resume.opened
    },
    entered: Effect.promise(() => entered.opened).pipe(Effect.timeout("3 seconds")),
    release: resume.release,
  }
}

const envelope = { message_id: z.string(), depth: z.number() }
const record = z.looseObject({ id: z.string(), role: z.string(), content: z.string().nullable(), status: z.string() })
const wire = z.discriminatedUnion("type", [
  z.object({ type: z.literal("message_data"), ...envelope, data: record }),
  z.object({ type: z.literal("message_chunk"), ...envelope, chunk: z.string() }),
  z.object({ type: z.literal("reasoning_chunk"), ...envelope, chunk: z.string() }),
  z.object({ type: z.literal("event"), eventType: z.string(), timestamp: z.number(), data: z.unknown() }),
  z.object({ type: z.literal("thread_status"), status: z.object({ state: z.string() }) }),
])
export type Wire = z.infer<typeof wire>
const readWire = (peer: Peer, label: string) =>
  Effect.map(nextFrame(peer, label), (raw) => {
    const frame = wire.parse(raw)
    if (frame.type === "message_data") {
      expect(frame.message_id).toBe(frame.data.id)
    }
    return frame
  })

// The run's final status bounds negative assertions on the socket, including withheld chunks.
export const transcript = Effect.fn(function* (peer: Peer, inbound: string) {
  const frames: Wire[] = []
  let frame = yield* readWire(peer, "run frames")
  while (frame.type !== "thread_status" || frame.status.state === "running") {
    if (!("message_id" in frame && frame.message_id === inbound)) {
      frames.push(frame)
    }
    frame = yield* readWire(peer, "run settlement")
  }
  expect(frame.status.state).toBe("idle")
  return frames
})
export const records = (frames: Wire[]) => frames.filter((f) => f.type === "message_data")
export const chunks = (frames: Wire[], channel: "message_chunk" | "reasoning_chunk") =>
  frames.flatMap((frame) => (frame.type === channel ? [frame.chunk] : [])).join("")

// Hold one connection after its snapshot, before its buffered frames reach the real socket.
export const heldOpening = Effect.fn(function* () {
  const hold = pause()
  let armed = false
  const make = connections.makeStreams
  const spy = vi.spyOn(connections, "makeStreams").mockImplementationOnce((...args) => {
    const streams = make(...args)
    const { open } = streams.hub
    return {
      ...streams,
      hub: {
        ...streams.hub,
        open: (...opening) => {
          if (!armed) {
            return open(...opening)
          }
          armed = false
          return Effect.promise(hold.wait).pipe(Effect.andThen(open(...opening)))
        },
      },
    }
  })
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      hold.release()
      spy.mockRestore()
    }),
  )
  return {
    ...hold,
    arm: () => {
      armed = true
    },
  }
})

export const through = Effect.fn(function* (peer: Peer, label: string, found: (frame: Wire) => boolean) {
  const frames: Wire[] = []
  while (true) {
    const frame = yield* readWire(peer, label)
    frames.push(frame)
    if (found(frame)) {
      return frames
    }
  }
})
