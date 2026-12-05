import { expect, it } from "@effect/vitest"
import type { Message } from "@standardagents/spec"
import { Effect, Scheduler } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import * as Statement from "effect/sql/Statement"
import { MessageStore } from "#runtime/store/MessageStore.ts"
import { external, type WriteOrigin } from "#runtime/store/model.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import { SubagentStore } from "#runtime/store/SubagentStore.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { claim, inMemory } from "#runtime/test/store/contract-fixtures.ts"

it.effect("every store operation prevents scheduler yields while using the connection", () =>
  Effect.gen(function* () {
    const threads = yield* ThreadStore
    const messages = yield* MessageStore
    const runs = yield* RunStore
    const subagents = yield* SubagentStore
    const sql = yield* SqlClient
    const { id } = yield* threads.createThread({ agentId: "assistant" })
    const crossing: WriteOrigin = {
      kind: "handle",
      flowId: null,
      terminated: null,
      expired: () => false,
      fullSet: (sql) => Effect.as(sql`SELECT 1`, new Set<string>()),
    }
    const direct = yield* threads.createThread({ agentId: "assistant" })
    const agentRun = yield* threads.createThread({ agentId: "assistant" })
    const { queued } = yield* runs.admit(agentRun.id, { kind: "agent", agentName: "assistant" }, claim, external)
    type Calls<Service> = Record<keyof Service, Effect.Effect<unknown, unknown>>
    const operations = [
      {
        transaction: threads.transaction(sql`SELECT 1`),
        createThread: threads.createThread({ agentId: "assistant" }),
        getThread: threads.getThread(id),
        setAgent: threads.setAgent(
          agentRun.id,
          "target",
          {},
          { kind: "handle", flowId: claim.flowId, terminated: null, expired: () => false },
          null,
        ),
        setEnv: threads.setEnv(id, "MODE", "testing", "text", external),
        getEnv: threads.getEnv(id, "MODE"),
        listEnv: threads.listEnv(id),
        setValue: threads.setValue(id, "key", 1, external),
        getValue: threads.getValue(id, "key"),
      } satisfies Calls<typeof threads>,
      {
        insertMessage: messages.insertMessage(id, { id: "m", role: "user", created_at: 1 }, external),
        updateMessage: messages.updateMessage(id, "m", { content: "edited" }, external),
        getMessage: messages.getMessage(id, "m"),
        messageAt: messages.messageAt(id, 1),
        getMessages: messages.getMessages(id),
        latestMessageSeq: messages.latestMessageSeq(id),
        messagesAfter: messages.messagesAfter(id, 0),
        history: messages.history(id),
        revision: messages.revision(id),
        messageIdTaken: messages.messageIdTaken("m"),
        deleteMessage: messages.deleteMessage(id, "m", external),
        project: messages.project([{ id: "m", role: "assistant", subagent_id: "missing" } as Message]),
      } satisfies Calls<typeof messages>,
      {
        acquireHolder: Effect.scoped(runs.acquireHolder({ id: claim.holder, pid: 0 })),
        admit: runs.admit(id, { kind: "message", message: { role: "user", content: "go" } }, claim, external),
        claimDirect: runs.claimDirect(direct.id, claim),
        consumeQueued: runs.consumeQueued(agentRun.id, queued.seq, claim),
        advanceDelivery: runs.advanceDelivery(id, claim.flowId, "a", 1),
        completeTurn: runs.completeTurn(id, claim.flowId),
        failedDeliveries: runs.failedDeliveries(id),
        discardFailed: runs.discardFailed(id, "2"),
        releaseSender: runs.releaseSender(1, claim.holder),
        queueDisposition: runs.queueDisposition(id, 1),
        isQueued: runs.isQueued(id, 1),
        nextQueued: runs.nextQueued(id, claim),
        senderState: runs.senderState(id, 1),
        queueLength: runs.queueLength(id),
        holderOf: runs.holderOf(id),
        owned: runs.owned(claim.holder),
        settle: runs.settle(id, claim, { state: "idle", reason: "aborted" }, { continueIfQueued: false, closing: "" }),
        claim: runs.claim(id, claim),
        pruneHolders: runs.pruneHolders(),
        recoverLost: runs.recoverLost(id),
        recoverThread: runs.recoverThread(id, true),
        terminate: runs.terminate(id, external),
        claimStart: runs.claimStart(id, claim),
        treeObligations: runs.treeObligations(id),
        rootOf: runs.rootOf(id),
        readGate: runs.readGate(id, external),
        refuseHeld: runs.refuseHeld(crossing, "name"),
        precheck: runs.precheck(direct.id, crossing),
        fullSet: runs.fullSet(crossing),
        returnResult: runs.returnResult({ status: "success", result: "done" }, direct.id, id, crossing, claim.flowId),
        subtreeBusy: runs.subtreeBusy(id),
        markInitialized: runs.markInitialized(agentRun.id, { kind: "flow", flowId: claim.flowId }),
        notifyParent: runs.notifyParent(direct.id, "note", external, { values: new Set(), names: new Set() }),
      } satisfies Calls<typeof runs>,
      {
        create: subagents.create(
          direct.id,
          {
            side: "a",
            relationship: "notes",
            agentId: "notes",
            title: null,
            description: "Notes",
            blocking: 0,
            threadName: "notes",
            parentCommunication: "implicit",
            maxInstances: 1,
            creationArguments: {},
            firstMessage: { role: "user", content: "{}" },
          },
          external,
        ),
        list: subagents.list(id),
        get: subagents.get(id, "missing"),
        isChild: subagents.isChild(id, "missing"),
        setStatusText: subagents.setStatusText(direct.id, "label", external, { values: new Set(), names: new Set() }),
        waitSnapshot: subagents.waitSnapshot("missing", id),
        acknowledgeWait: subagents.acknowledgeWait("missing", id, claim.flowId),
        parkedHumans: subagents.parkedHumans([id], true),
      } satisfies Calls<typeof subagents>,
    ]

    for (const [name, operation] of operations.flatMap((service) => Object.entries(service))) {
      const guarded: boolean[] = []
      const observe: Statement.Transformer = (statement, _sql, fiber) => {
        guarded.push(fiber.getRef(Scheduler.PreventSchedulerYield))
        return Effect.succeed(statement)
      }
      const call: Effect.Effect<unknown, unknown> = operation
      yield* call.pipe(
        Effect.provideService(Statement.CurrentTransformer, observe),
        Effect.provideService(Scheduler.PreventSchedulerYield, false),
      )
      expect(guarded.length, name).toBeGreaterThan(0)
      expect(guarded, name).not.toContain(false)
    }
  }).pipe(Effect.provide(inMemory)),
)
