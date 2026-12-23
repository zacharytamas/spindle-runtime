import { expect, it } from "@effect/vitest"
import type { Message } from "@standardagents/spec"
import { Effect, Scheduler } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import * as Statement from "effect/sql/Statement"
import { parseFilePath } from "#runtime/store/file-path.ts"
import { FileStore } from "#runtime/store/FileStore.ts"
import { MessageStore } from "#runtime/store/MessageStore.ts"
import { external } from "#runtime/store/model.ts"
import type { WriteOrigin } from "#runtime/store/model.ts"
import { ModelCallStore } from "#runtime/store/ModelCallStore.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import { shared, SkillStore } from "#runtime/store/SkillStore.ts"
import type { Stores } from "#runtime/store/sqlite.ts"
import { SubagentStore } from "#runtime/store/SubagentStore.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { claim, inMemory } from "#runtime/test/store/contract-fixtures.ts"

it.effect("every store operation prevents scheduler yields while using the connection", () =>
  Effect.gen(function* () {
    const threads = yield* ThreadStore
    const messages = yield* MessageStore
    const runs = yield* RunStore
    const files = yield* FileStore
    const subagents = yield* SubagentStore
    const modelCalls = yield* ModelCallStore
    const skills = yield* SkillStore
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
    const fileThread = yield* threads.createThread({ agentId: "assistant" })
    const doomed = yield* threads.createThread({ agentId: "assistant" })
    const sampleBytes = new TextEncoder().encode("hello")
    yield* files.writeFile(fileThread.id, parseFilePath("/seed.txt"), sampleBytes, "text/plain", undefined, external)
    const stream = yield* files.openStream(fileThread.id, parseFilePath("/seed.txt"), external)
    if (stream === null) {
      return yield* Effect.die("expected seeded file stream")
    }
    type Calls<Service> = Record<keyof Service, Effect.Effect<unknown, unknown>>
    type AllStoreOperations = { readonly [S in Stores as S["key"]]: Calls<S["Service"]> }
    const operations = {
      "spindle/ThreadStore": {
        transaction: threads.transaction(sql`SELECT 1`),
        createThread: threads.createThread({ agentId: "assistant" }),
        getThread: threads.getThread(id),
        setTags: threads.setTags(id, ["tag"]),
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
        classify: threads.classify(id, new Set(["classified value"])),
        classified: threads.classified(id),
        deletionRoot: threads.deletionRoot(doomed.id),
        markDeletion: threads.markDeletion(doomed.id, Effect.void),
        unfinishedDeletion: threads.unfinishedDeletion(doomed.id),
        purgeDeletion: threads.purgeDeletion(doomed.id, [doomed.id]),
      },
      "spindle/MessageStore": {
        insertMessage: messages.insertMessage(id, { id: "m", role: "user", created_at: 1 }, external),
        updateMessage: messages.updateMessage(id, "m", { content: "edited" }, external),
        getMessage: messages.getMessage(id, "m"),
        messageAt: messages.messageAt(id, 1),
        getMessages: messages.getMessages(id),
        page: messages.page(id, { limit: 100, offset: 0, order: "desc", includeSilent: false, depth: 0 }),
        latestMessageSeq: messages.latestMessageSeq(id),
        messagesAfter: messages.messagesAfter(id, 0),
        history: messages.history(id),
        revision: messages.revision(id),
        messageIdTaken: messages.messageIdTaken("m"),
        deleteMessage: messages.deleteMessage(id, "m", external),
        project: messages.project([{ id: "m", role: "assistant", subagent_id: "missing" } as Message]),
      },
      "spindle/RunStore": {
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
        endedAs: runs.endedAs(id, claim.flowId, "terminated"),
        queueLength: runs.queueLength(id),
        hasHolder: runs.hasHolder(claim.holder),
        holderOf: runs.holderOf(id),
        owned: runs.owned(claim.holder),
        settle: runs.settle(id, claim, { state: "idle", reason: "aborted" }, { continueIfQueued: false, closing: "" }),
        stop: runs.stop(id, { at: 2n ** 62n, late: () => "late" as const }),
        claim: runs.claim(id, claim),
        pruneHolders: runs.pruneHolders(),
        recoverLost: runs.recoverLost(id),
        treeRoot: runs.treeRoot(id),
        treeHasQueue: runs.treeHasQueue(id),
        recoverThread: runs.recoverThread(id, true),
        terminate: runs.terminate(id, external),
        claimStart: runs.claimStart(id, claim),
        treeObligations: runs.treeObligations(id),
        holdTrees: runs.holdTrees([id]),
        readGate: runs.readGate(id, external),
        live: runs.live(id, external),
        refuseHeld: runs.refuseHeld(crossing, "name"),
        precheck: runs.precheck(direct.id, crossing),
        fullSet: runs.fullSet(crossing),
        returnResult: runs.returnResult({ status: "success", result: "done" }, direct.id, id, crossing, claim.flowId),
        subtreeBusy: runs.subtreeBusy(id),
        scheduleEffect: runs.scheduleEffect(
          fileThread.id,
          { name: "alarm", target: "alarm", args: {}, delay: 0 },
          external,
          { values: new Set(), names: new Set() },
        ),
        scheduledEffects: runs.scheduledEffects(fileThread.id, undefined, external, {
          values: new Set(),
          names: new Set(),
        }),
        removeScheduledEffect: runs.removeScheduledEffect(fileThread.id, "missing", external),
        dueEffects: runs.dueEffects(null),
        claimEffect: runs.claimEffect(fileThread.id, claim),
        effectReceipt: runs.effectReceipt(
          fileThread.id,
          "missing",
          claim.flowId,
          { values: new Set(), names: new Set() },
          "Effect alarm threw.",
        ),
        markInitialized: runs.markInitialized(agentRun.id, { kind: "flow", flowId: claim.flowId }),
        notifyParent: runs.notifyParent(direct.id, "note", external, { values: new Set(), names: new Set() }),
      },
      "spindle/FileStore": {
        writeFile: files.writeFile(
          fileThread.id,
          parseFilePath("/note.txt"),
          sampleBytes,
          "text/plain",
          undefined,
          external,
        ),
        mkdirFile: files.mkdirFile(fileThread.id, parseFilePath("/empty"), external),
        statFile: files.statFile(fileThread.id, parseFilePath("/note.txt"), external),
        readFile: files.readFile(fileThread.id, parseFilePath("/note.txt"), external),
        attachmentRef: files.attachmentRef(fileThread.id, parseFilePath("/note.txt"), external),
        readdirFile: files.readdirFile(fileThread.id, parseFilePath("/"), external),
        imageBytes: files.imageBytes(
          fileThread.id,
          [{ path: parseFilePath("/seed.txt"), id: stream.contentId }],
          external,
        ),
        openStream: files.openStream(fileThread.id, parseFilePath("/seed.txt"), external),
        readChunk: files.readChunk(fileThread.id, parseFilePath("/seed.txt"), stream.contentId, 0, external),
        findFiles: files.findFiles(fileThread.id, /.*/u, external),
        grepFiles: files.grepFiles(fileThread.id, /hello/u, external),
        getFileStats: files.getFileStats(fileThread.id, external),
        moveFile: files.moveFile(fileThread.id, parseFilePath("/note.txt"), parseFilePath("/moved.txt"), external),
        unlinkFile: files.unlinkFile(fileThread.id, parseFilePath("/moved.txt"), external),
        rmdirFile: files.rmdirFile(fileThread.id, parseFilePath("/empty"), external),
      },
      "spindle/SubagentStore": {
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
        askedOf: subagents.askedOf(id, "b"),
        readRequest: subagents.readRequest(id, "missing"),
        describeRequest: subagents.describeRequest(id, "missing", undefined),
        bootRequest: subagents.bootRequest(id, "missing", undefined, undefined),
        expireRequests: subagents.expireRequests(),
      },
      "spindle/ModelCallStore": {
        recordAttempt: modelCalls.recordAttempt({
          id: "call-1",
          threadId: id,
          flowId: claim.flowId,
          step: 1,
          attempt: 1,
          modelDefinition: "default",
          providerName: "mock",
          modelId: "mock-1",
        }),
        settleAttempt: modelCalls.settleAttempt("call-1", { status: "succeeded", finishReason: "stop" }),
        updateMetadata: modelCalls.updateMetadata("call-1", { metadata: { generation_cost: 0.01 } }),
        listByThread: modelCalls.listByThread(id),
        listByFlow: modelCalls.listByFlow(claim.flowId),
      },
      "spindle/SkillStore": {
        list: skills.list(shared, true),
        listOwn: skills.listOwn(shared),
        get: skills.get(shared, "guide"),
        readFile: skills.readFile(shared, "guide", "SKILL.md"),
        install: skills.install(shared, {
          name: "guide",
          description: "Guide",
          version: undefined,
          files: [{ path: "SKILL.md", content: "---\nname: guide\ndescription: Guide\n---\n" }],
        }),
        setEnabled: skills.setEnabled(shared, "guide", false),
        remove: skills.remove(shared, "guide"),
      },
    } satisfies AllStoreOperations

    for (const [service, methods] of Object.entries(operations)) {
      for (const [name, operation] of Object.entries(methods)) {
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
        expect(guarded.length, `${service}.${name}`).toBeGreaterThan(0)
        expect(guarded, `${service}.${name}`).not.toContain(false)
      }
    }
  }).pipe(Effect.provide(inMemory)),
)
