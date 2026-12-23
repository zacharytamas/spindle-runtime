import type { Message, ThreadStatus } from "@standardagents/spec"
import { Duration, Effect, Latch, Semaphore } from "effect"
import type { Context } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { onlineRedactor } from "#runtime/execution/chunk-redactor.ts"
import type { Screen } from "#runtime/execution/chunk-redactor.ts"
import { isHook } from "#runtime/execution/hooks.ts"
import type { Channel, LiveEvent, LiveFrame, LiveSink } from "#runtime/execution/live.ts"
import { threadProjector } from "#runtime/execution/projection.ts"
import { mapStrings, REDACTED, redactor } from "#runtime/execution/redact.ts"
import { Registry } from "#runtime/registry/service.ts"
import { microseconds, milliseconds } from "#runtime/server/time.ts"
import { childFrameColumns, childOf, newestFrame, setWatched } from "#runtime/store/capture.ts"
import type { ChildFrame } from "#runtime/store/capture.ts"
import { onCommit } from "#runtime/store/database.ts"
import { messageColumns, runReasonColumn, toMessage, toStatus } from "#runtime/store/schema.ts"
import type { MessageRow, ThreadRow } from "#runtime/store/schema.ts"
import { subagentFields } from "#runtime/store/SubagentStore.ts"
import { someIndex } from "#runtime/untrusted.ts"

// Client API design note rules 30 and 33 to 36: one hub per server delivers captured changes and live frames to each
// stream connection, through that connection's filter, in commit order.

// Rule 34: the backstop for a commit that no store transaction announced.
const BACKSTOP = Duration.millis(100)

// Rule 36 (B14): a create hook is the only writer that can make a stored record silent, and a handoff or a queued agent
// entry can give a thread any agent before its send drains. So a project that defines any before_create_message hook
// could hide any client send's record, a definition fact read once.
export const projectCreateHooked = Effect.gen(function* () {
  const { definitions } = yield* Registry
  return someIndex(
    definitions,
    (definition) =>
      definition.kind === "hook" && isHook(definition.value) && definition.value.hook === "before_create_message",
  )
})

// Client API section 16: what a connection's query asked for.
export interface Filter {
  readonly depth: number
  readonly includeSilent: boolean
  readonly reasoning: boolean
}

// A frame serialized once. A message frame keeps its record for the filters, and a chunk keeps its draft's. Owed B6: an
// event an opening connection buffered is screened again when it leaves, and dropped when that answers undefined. A
// chunk keeps its released text and its run's screen, which screens it again on the connection.
interface Frame {
  readonly kind: "status" | "message" | "draft" | "chunk" | "event"
  readonly message?: Message
  readonly channel?: Channel
  readonly text: string
  readonly rescreen?: Effect.Effect<string | undefined>
  readonly chunk?: { readonly text: string; readonly joins: boolean; readonly screen: Screen }
}

// Owed B6: the online redactor a connection screens one message and channel with once a replay began it. M7-3b fix
// round 1, finding 3: it is the redactor live delivery runs, with every rule and its scanner state across chunks.
interface Held {
  readonly message: Message
  readonly channel: Channel
  readonly redactor: ReturnType<typeof onlineRedactor>
}

// Rule 30: an opening connection buffers what arrives for it, and an open one writes it at once.
export interface Connection {
  readonly threadId: string
  readonly filter: Filter
  buffer: Frame[]
  readonly held: Map<string, Held>
  send?: (text: string) => Effect.Effect<void>
}

type FrameRow = MessageRow & {
  readonly seq: number
  readonly kind: "status" | "message" | "draft"
  readonly thread_id: string
} & Pick<ThreadRow, "run_state" | "run_since" | "run_reason"> &
  ChildFrame

type BoundaryRow = Pick<ThreadRow, "run_state" | "run_since" | "run_reason" | "deleting_at">

// Rule 35 and Client API section 16.2 items 5 to 8, 15 and 16: a chunk is filtered by depth and the reasoning opt-in
// only. Rule 36 (B14): a draft that a create hook could make silent reaches only a connection that set includeSilent.
const admits = (filter: Filter, frame: Frame, createHooked: boolean) => {
  const { message } = frame
  if (message === undefined) {
    return true
  }
  if ((message.depth ?? 0) > filter.depth || (frame.channel === "reasoning_chunk" && !filter.reasoning)) {
    return false
  }
  return frame.kind === "chunk" || filter.includeSilent || !(message.silent || (frame.kind === "draft" && createHooked))
}

type Projector = Effect.Success<ReturnType<typeof threadProjector>>

const chunkText = (message: Message, channel: Channel, chunk: string) =>
  JSON.stringify({ type: channel, message_id: message.id, depth: message.depth, chunk })

const heldKey = (message: Message, channel: Channel) => JSON.stringify([message.id, channel])

// When a chunk continues a value whose start left before the value was classified, a connection sends none of the
// message's text it still holds, since the start is in it. One marker stands for that text, and the stored record that
// ends the message has all of it. This needs no guess of where in the text the value starts.
const markerFirst = (text: string) => (text.startsWith(REDACTED) ? text : REDACTED + text)

const hold = (connection: Connection, frame: Frame) => {
  const { message, channel, chunk } = frame
  if (!chunk?.joins) {
    connection.buffer.push(frame)
    return
  }
  const held = connection.buffer.length
  connection.buffer = connection.buffer.filter(
    (earlier) => earlier.message?.id !== message?.id || earlier.channel !== channel,
  )
  const dropped = connection.buffer.length < held
  connection.buffer.push(dropped ? { ...frame, chunk: { ...chunk, text: markerFirst(chunk.text) } } : frame)
}

// Owed B6 (M5-11 fix round 1, finding 1): a chunk an opening connection replays, and each later chunk of that message
// and channel until the message ends, goes through one online redactor per connection, message and channel. So a value
// classified before the connection opened is caught even when it spans chunks the run already released.
const screenChunk = (
  connection: Connection,
  send: (text: string) => Effect.Effect<void>,
  { message, channel }: Pick<Held, "message" | "channel">,
  chunk: NonNullable<Frame["chunk"]>,
) =>
  Effect.gen(function* () {
    const key = heldKey(message, channel)
    const held = connection.held.get(key) ?? { message, channel, redactor: onlineRedactor(chunk.screen) }
    connection.held.set(key, held)
    const dropped = chunk.joins && held.redactor.drop()
    const out = yield* held.redactor.push(dropped ? markerFirst(chunk.text) : chunk.text)
    if (out !== "") {
      yield* send(chunkText(message, channel, out))
    }
  })

// Server design note rule 15: a message's end, its stored record or its failed draft, flushes what the connection holds
// of its chunks, redacted, before that record goes out.
const releaseHeld = (connection: Connection, send: (text: string) => Effect.Effect<void>, messageId: string) =>
  Effect.forEach(
    [...connection.held].filter(([, held]) => held.message.id === messageId),
    ([key, held]) =>
      Effect.gen(function* () {
        connection.held.delete(key)
        const out = yield* held.redactor.flush
        if (out !== "") {
          yield* send(chunkText(held.message, held.channel, out))
        }
      }),
    { concurrency: 1, discard: true },
  )

const statusText = (project: Projector, { state, since, reason }: ThreadStatus) => {
  const status = { state, since: microseconds(since), reason: typeof reason === "string" ? project.text(reason) : null }
  return JSON.stringify({ type: "thread_status", status })
}

// Client API section 16.1 item 2 and design note rule 13: a run status, projected with the thread's current secret set.
export const statusFrame = (threadId: string, status: ThreadStatus) =>
  Effect.map(threadProjector(threadId), (project) => statusText(project, status))

// Rule 34 and section 16.1 items 3, 4 and 8: a message record built as a read builds it, with the child facts captured
// at that change. A record whose id holds a classified value is refused, as a read refuses its page, so no frame
// carries it.
const messageFrame = (row: FrameRow, project: Projector): Frame | undefined => {
  const child = childOf(row)
  const data = project.message(child ? { ...toMessage(row), ...subagentFields(child) } : toMessage(row))
  if (data === undefined) {
    return undefined
  }
  const frame = { type: "message_data", message_id: data.id, depth: data.depth, data }
  return { kind: row.kind, message: data, text: JSON.stringify(frame) }
}

// One drain projects each thread's frames with the secret set it read once. A frame that cannot be built is skipped and
// the rest still go out (section 16.2 item 9).
const framesOf = () => {
  const projectors = new Map<string, Projector>()
  const projectorOf = (threadId: string) => {
    const known = projectors.get(threadId)
    return known
      ? Effect.succeed(known)
      : Effect.tap(threadProjector(threadId), (project) => Effect.sync(() => projectors.set(threadId, project)))
  }
  return (row: FrameRow) =>
    Effect.flatMap(projectorOf(row.thread_id), (project) =>
      row.kind === "status"
        ? Effect.succeed<Frame | undefined>({ kind: "status", text: statusText(project, toStatus(row)) })
        : Effect.sync(() => messageFrame(row, project)),
    ).pipe(
      Effect.catch(() => Effect.as(Effect.logWarning("the stream hub could not build a frame"), undefined)),
      Effect.catchDefect(() => Effect.as(Effect.logWarning("a stream frame held a classified identifier"), undefined)),
    )
}

const readFrames = (sql: SqlClient) =>
  Effect.gen(function* () {
    const rows = yield* sql<FrameRow>`SELECT kind, thread_id, ${sql.literal(messageColumns)}, run_state, run_since,
      ${sql.literal(runReasonColumn)}, ${sql.literal(childFrameColumns)} FROM temp.frames ORDER BY seq`
    if (rows.length > 0) {
      yield* sql`DELETE FROM temp.frames`
    }
    return rows
  })

const readBoundary = (sql: SqlClient, threadId: string) =>
  Effect.map(
    sql<BoundaryRow>`SELECT run_state, run_since, ${sql.literal(runReasonColumn)}, deleting_at FROM threads
      WHERE id = ${threadId}`,
    ([row]) => row,
  )

// A live frame that cannot be built is skipped, as a captured one is (section 16.2 item 9).
const skipped =
  (warning: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.catch(() => Effect.as(Effect.logWarning(warning), undefined)),
      Effect.catchDefect(() => Effect.as(Effect.logWarning(warning), undefined)),
    )

export const makeHub = (createHooked: boolean) => {
  const threads = new Map<string, Set<Connection>>()
  const pending = new Map<string, LiveEvent[]>()
  const lock = Semaphore.makeUnsafe(1)
  const wake = Latch.makeUnsafe(false)
  // One frame to one connection, through its filter. A frame a buffer releases is screened again (owed B6).
  const write = (
    connection: Connection,
    send: (text: string) => Effect.Effect<void>,
    frame: Frame,
    replay: boolean,
  ) => {
    const { message, channel, chunk } = frame
    const admitted = admits(connection.filter, frame, createHooked)
    if (message !== undefined && channel !== undefined && chunk !== undefined) {
      if (!admitted) {
        return Effect.void
      }
      if (replay || connection.held.has(heldKey(message, channel))) {
        return screenChunk(connection, send, { message, channel }, chunk)
      }
      // The live connections saw the marker that this chunk continues.
      return chunk.text === "" ? Effect.void : send(frame.text)
    }
    const ended =
      message !== undefined && connection.held.size > 0 ? releaseHeld(connection, send, message.id) : Effect.void
    if (!admitted) {
      return ended
    }
    const text = replay && frame.rescreen ? frame.rescreen : Effect.succeed(frame.text)
    return ended.pipe(
      Effect.andThen(text),
      Effect.flatMap((out) => (out === undefined ? Effect.void : send(out))),
    )
  }
  // An opening connection buffers every frame, so a message's end reaches it even when its filter withholds the record.
  // One connection's send failure never aborts delivery to other connections or drops subsequent drained rows.
  const deliver = (threadId: string, frame: Frame, only?: ReadonlySet<Connection>) =>
    Effect.forEach(
      [...(threads.get(threadId) ?? [])].filter((connection) => only === undefined || only.has(connection)),
      (connection) =>
        connection.send
          ? write(connection, connection.send, frame, false).pipe(
              Effect.ignore,
              // A failed send drops what the connection held of the message and channel, and keeps screening the rest.
              Effect.catchDefect(() =>
                Effect.sync(() => {
                  const { message, channel, chunk } = frame
                  if (message !== undefined && channel !== undefined && chunk !== undefined) {
                    const key = heldKey(message, channel)
                    if (connection.held.has(key)) {
                      connection.held.set(key, { message, channel, redactor: onlineRedactor(chunk.screen) })
                    }
                  }
                }),
              ),
            )
          : Effect.sync(() => hold(connection, frame)),
      { concurrency: 1, discard: true },
    )
  // B18 and rule 38: a live event reaches every connection of its thread, buffered while one opens. It is screened at
  // delivery, and again when a buffer releases it.
  const eventText = (event: LiveEvent) =>
    Effect.map(event.screen, (set) => {
      if (set === undefined) {
        return
      }
      const redact = redactor(set)
      const data = mapStrings(event.data, redact, redact)
      // Rule 13: an event's name is text it carries, as its data's keys are.
      return JSON.stringify({
        type: "event",
        eventType: redact(event.eventType),
        data,
        timestamp: milliseconds(event.timestamp),
      })
    }).pipe(skipped("the stream hub could not screen an event"))
  const deliverEvent = (threadId: string, event: LiveEvent, only?: ReadonlySet<Connection>) =>
    Effect.flatMap(eventText(event), (text) =>
      text === undefined ? Effect.void : deliver(threadId, { kind: "event", text, rescreen: eventText(event) }, only),
    )
  const flushPending = (threadId: string) =>
    Effect.suspend(() => {
      const queued = pending.get(threadId)
      if (queued === undefined) {
        return Effect.void
      }
      pending.delete(threadId)
      return Effect.forEach(queued, (event) => deliverEvent(threadId, event), { concurrency: 1, discard: true })
    })
  interface Registration {
    state: "pending" | "failed" | { readonly joined: Connection }
  }
  interface QueuedEvent {
    readonly threadId: string
    readonly event: LiveEvent
    // The last frame committed when the event was emitted, and the transactions that were committing then.
    readonly after: number
    readonly during: readonly { readonly newest: number }[]
    readonly targets: Set<Connection>
    readonly waiters: Set<Registration>
  }
  const registering = new Map<string, Set<Registration>>()
  // Rule 38: what state.emit enqueued, for the hub fiber to deliver in order.
  const events: QueuedEvent[] = []
  // The newest frame known to be committed.
  let committed = 0
  // Each transaction whose commit is under way. Its last frame counts for an event until the commit fails.
  const closing = new Set<{ newest: number }>()
  // Delivers the queued events emitted before the frame numbered before committed.
  const deliverEvents = Effect.fnUntraced(function* (before: number) {
    const batch = events.splice(0)
    const kept: QueuedEvent[] = []
    for (const item of batch) {
      if (Math.max(item.after, ...item.during.map(({ newest }) => newest)) >= before) {
        kept.push(item)
        continue
      }
      for (const reg of item.waiters) {
        if (reg.state === "failed") {
          item.waiters.delete(reg)
        } else if (reg.state !== "pending") {
          item.targets.add(reg.state.joined)
          item.waiters.delete(reg)
        }
      }
      if (item.targets.size > 0) {
        const current = new Set(item.targets)
        item.targets.clear()
        yield* deliverEvent(item.threadId, item.event, current)
      }
      if (item.waiters.size > 0) {
        let settled = false
        for (const reg of item.waiters) {
          if (reg.state !== "pending") {
            if (reg.state !== "failed") {
              item.targets.add(reg.state.joined)
            }
            item.waiters.delete(reg)
            settled = true
          }
        }
        if (item.targets.size > 0 || item.waiters.size > 0) {
          kept.push(item)
          if (settled) {
            wake.openUnsafe()
          }
        }
      }
    }
    if (kept.length > 0) {
      const newer = events.splice(0)
      for (const item of kept) {
        events.push(item)
      }
      for (const item of newer) {
        events.push(item)
      }
    }
  })
  // Rule 30: one transaction drains temp.frames with `also`, an opening connection's boundary read or a registration's
  // watch. Frames go out after it commits, so a failed projection loses only its frame (section 16.2 item 9). Rule 39:
  // the events queued meanwhile go out among the rows, each after the rows that committed before it was emitted. A drain
  // takes rows and events of every thread, so the connection that started it cannot end it halfway.
  const drain = <A, E>(also: (sql: SqlClient) => Effect.Effect<A, E>) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient
      let through = committed
      const [rows, value] = yield* sql.withTransaction(Effect.all([readFrames(sql), also(sql)], { concurrency: 1 }))
      const frameOf = framesOf()
      for (const row of rows) {
        yield* deliverEvents(row.seq)
        if (row.kind === "status") {
          yield* flushPending(row.thread_id)
        }
        const frame = yield* frameOf(row)
        if (frame !== undefined) {
          yield* deliver(row.thread_id, frame)
        }
        through = Math.max(through, row.seq)
      }
      yield* deliverEvents(through + 1)
      return value
    }).pipe(Effect.uninterruptible)
  // M5-2: every live delivery and every change to threads and pending runs under this one lock, so a frame emitted while
  // a connection registers is delivered after it joins, buffered for it. drain, drainQuiet, deliver, and publishUnlocked
  // expect it held. No caller holds a store transaction, so the order is always hub lock, then SqlClient.
  const locked = lock.withPermits(1)
  const drainQuiet = drain(() => Effect.undefined).pipe(
    Effect.catch(() => Effect.logWarning("the stream hub could not drain captured frames")),
  )
  const dropRegistration = (threadId: string, reg: Registration) => {
    const held = registering.get(threadId)
    held?.delete(reg)
    if (held?.size === 0) {
      registering.delete(threadId)
    }
  }
  // Rule 30 and section 16.2 item 9: the transaction that watches the thread is the connection's cutoff. Frames captured
  // before it go to the connections held then, and the connection joins only after they go out (fix round 1, finding 1).
  // M5-2: each registration carries its own identity so queued events track exactly which opening subscribers owe it,
  // and retire failed registrations without leaking events to a later connection.
  const register = (threadId: string, filter: Filter) =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        const reg: Registration = { state: "pending" }
        registering.set(threadId, (registering.get(threadId) ?? new Set()).add(reg))
        return reg
      }),
      (reg) =>
        locked(
          Effect.map(
            drain((sql) => setWatched(sql, threadId, true)),
            () => {
              const connection: Connection = { threadId, filter, buffer: [], held: new Map() }
              threads.set(threadId, (threads.get(threadId) ?? new Set()).add(connection))
              reg.state = { joined: connection }
              dropRegistration(threadId, reg)
              if (events.length > 0) {
                wake.openUnsafe()
              }
              return connection
            },
          ),
        ),
      (reg) =>
        Effect.sync(() => {
          if (reg.state === "pending") {
            reg.state = "failed"
            dropRegistration(threadId, reg)
            if (events.length > 0) {
              wake.openUnsafe()
            }
          }
        }),
    )
  // Rule 30 (B6): watching is set under the lock from the connections held then, so a close and an open of one thread
  // cannot unwatch it.
  const unregister = (connection: Connection) =>
    Effect.ignore(
      locked(
        Effect.suspend(() => {
          const held = threads.get(connection.threadId)
          held?.delete(connection)
          if (held?.size === 0) {
            threads.delete(connection.threadId)
          }
          return SqlClient.use((sql) => setWatched(sql, connection.threadId, threads.has(connection.threadId)))
        }),
      ),
    )
  // Rule 30: the boundary, after the handshake. A status captured before it is in the snapshot, so it leaves the buffer,
  // while a message captured since registration stays for after the snapshot. Undefined for a missing thread.
  const boundary = (connection: Connection) =>
    locked(
      Effect.map(
        drain((sql) => readBoundary(sql, connection.threadId)),
        (row) => {
          connection.buffer = connection.buffer.filter((frame) => frame.kind !== "status")
          return row && { status: toStatus(row), deleting: row.deleting_at !== null }
        },
      ),
    )
  // Rule 30: the buffer goes out after the snapshot, then the connection receives every later frame directly. Owed B6:
  // a live frame is screened again under the classification current as it leaves. A connection that unregistered while
  // it waited for the lock opens nothing.
  const open = (connection: Connection, send: (text: string) => Effect.Effect<void>) =>
    locked(
      Effect.gen(function* () {
        if (!threads.get(connection.threadId)?.has(connection)) {
          return
        }
        for (const frame of connection.buffer.splice(0)) {
          yield* write(connection, send, frame, true)
        }
        connection.send = send
      }),
    )
  const pushEvent = (threadId: string, eventType: string, data: unknown, timestamp: number) =>
    locked(deliverEvent(threadId, { eventType, data, timestamp, screen: Effect.succeed(new Set()) }))
  // Rule 38: state.emit enqueues synchronously, snapshotting current subscribers and pending registrations so an open
  // connection receives immediately, an opening one gets it once registered, and a failed registration retires (M5-2).
  const enqueue = (threadId: string, event: LiveEvent) => {
    const targets = new Set(threads.get(threadId))
    const waiters = new Set(registering.get(threadId))
    if (targets.size === 0 && waiters.size === 0) {
      return
    }
    events.push({ threadId, event, after: committed, during: [...closing], targets, waiters })
    wake.openUnsafe()
  }
  // Rule 34 (M5-11 fix round 1, finding 6): a lifecycle event follows the rows it announces. Its run drains what was
  // captured before it, so a tool result's message_data precedes its tool_call_done even when the hub fiber lags.
  // When beforeStatus is set (interrupted calls whose error rows settlement writes), the event waits for settlement's
  // drain so error rows precede tool_call_done and tool_call_done precedes thread_status: idle.
  const announce = (threadId: string, event: LiveEvent, beforeStatus = false) =>
    locked(
      Effect.suspend(() => {
        if (!threads.has(threadId)) {
          return Effect.void
        }
        if (!beforeStatus) {
          return Effect.andThen(drainQuiet, deliverEvent(threadId, event))
        }
        const queued = pending.get(threadId)
        if (queued === undefined) {
          pending.set(threadId, [event])
        } else {
          queued.push(event)
        }
        return Effect.void
      }),
    )
  const flush = (threadId: string) =>
    locked(
      Effect.suspend(() => (pending.has(threadId) ? Effect.andThen(drainQuiet, flushPending(threadId)) : Effect.void)),
    )
  // Rules 36 and 39: a provider draft, projected as a read would project it, and its screened chunks, written before the
  // message commits.
  const publishUnlocked = (threadId: string, frame: LiveFrame) => {
    if (!threads.has(threadId)) {
      return Effect.void
    }
    if (frame.kind === "draft") {
      const send = Effect.gen(function* () {
        const services = yield* Effect.context<Effect.Services<ReturnType<typeof threadProjector>>>()
        const draftText = Effect.map(threadProjector(threadId), (project) => {
          const data = project.message(frame.message)
          return {
            data,
            text: JSON.stringify({ type: "message_data", message_id: data.id, depth: data.depth, data }),
          }
        })
        const { data, text } = yield* draftText
        const rescreen = Effect.map(draftText, (next) => next.text).pipe(
          Effect.provideContext(services),
          skipped("the stream hub could not build a draft"),
        )
        return yield* deliver(threadId, { kind: "draft", message: data, text, rescreen })
      }).pipe(skipped("the stream hub could not build a draft"))
      // Drain captured rows before opening a new provider draft so stored user/tool messages precede it.
      return frame.message.status === "pending" ? Effect.andThen(drainQuiet, send) : send
    }
    const { message, channel, chunk, joins = false, screen } = frame
    const text = chunkText(message, channel, chunk)
    return deliver(threadId, { kind: "chunk", message, channel, text, chunk: { text: chunk, joins, screen } })
  }
  const publish = (threadId: string, frame: LiveFrame) => locked(Effect.suspend(() => publishUnlocked(threadId, frame)))
  // Rule 34: one fiber drains after each announced commit, and at least every 100 ms while a connection is held.
  const run = Effect.gen(function* () {
    const sql = yield* SqlClient
    onCommit(sql, {
      newest: newestFrame(sql),
      closing: (newest) => {
        const transaction = { newest }
        closing.add(transaction)
        return (done) => {
          closing.delete(transaction)
          if (done) {
            committed = Math.max(committed, newest)
          } else {
            // Its frames never come, so no event waits for them.
            transaction.newest = 0
          }
          wake.openUnsafe()
        }
      },
    })
    return yield* Effect.forever(
      Effect.gen(function* () {
        yield* Effect.timeoutOption(wake.await, BACKSTOP)
        wake.closeUnsafe()
        yield* locked(Effect.suspend(() => (threads.size > 0 ? drainQuiet : deliverEvents(Number.MAX_SAFE_INTEGER))))
      }),
    )
  })
  // Rules 36 to 38: the sink serve's runs write live frames to. A draft is projected with the services serve holds.
  const sink = (
    context: Context.Context<Effect.Services<ReturnType<typeof threadProjector>> | SqlClient>,
  ): LiveSink => ({
    live: true,
    publish: (threadId, frame) => Effect.provideContext(publish(threadId, frame), context),
    event: enqueue,
    announce: (threadId, event, beforeStatus) =>
      Effect.provideContext(announce(threadId, event, beforeStatus), context),
    flush: (threadId) => Effect.provideContext(flush(threadId), context),
  })
  return { register, unregister, boundary, open, pushEvent, sink, run }
}
export type Hub = ReturnType<typeof makeHub>
