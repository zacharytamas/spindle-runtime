import { describe, expect } from "@effect/vitest"
import { Context, Duration, Effect } from "effect"
import { database } from "#runtime/store/database.ts"
import { makeInvocationRounds } from "#runtime/store/invocation-rounds.ts"
import { sealClassified, sealEnv } from "#runtime/store/sealed.ts"
import { SubagentStore } from "#runtime/store/SubagentStore.ts"
import { waits } from "#runtime/store/waits.ts"
import { exists, touch, until } from "#runtime/test/cli/processes.ts"
import { receipt } from "#runtime/test/server/client-send-fixtures.ts"
import { deleted, gone, purgeServer, responseBody, seedNote, tree } from "#runtime/test/server/purge-fixtures.ts"
import { streamTest } from "#runtime/test/server/stream-fixtures.ts"

describe("thread purge storage", () => {
  streamTest(
    "tombstones the addressed child and preserves its outside parent's registry entry and blocking answer",
    Effect.gen(function* () {
      const s = yield* purgeServer()
      yield* tree(s)
      const children = Context.get(s.stores, SubagentStore)
      yield* touch(s.files.at("hold-model"))
      yield* Effect.addFinalizer(() => Effect.ignore(touch(s.files.at("release-model"))))
      yield* receipt(
        yield* s.request("threads/P/messages", "POST", s.owner, {
          role: "user",
          content: "keep the parent flow current",
        }),
      )
      yield* until("the outside parent to enter its provider", exists(s.files.at(`model-entered-${s.cli.pid}-1`)))
      const [parent] = yield* s.sql<{
        flow: string
      }>`SELECT flow_id AS flow FROM threads WHERE id='P' AND run_state='running'`
      expect.assert(parent?.flow)
      yield* s.sql`UPDATE threads SET arguments='{"input":"private"}',creation_arguments='{"initial":true}',
      settings_seq=77,settings_json='{"stored":true}',tags='["discard"]',classified=${sealClassified(s.sql, "C", ["marker"])}
      WHERE id='C'`
      const [call] = yield* s.sql<{
        seq: number
      }>`INSERT INTO messages(id,thread_id,role,tool_calls,flow_id,created_at,status)
        VALUES ('caller','P','assistant','[{"id":"blocking","type":"function","function":{"name":"subagent_create","arguments":"{}"}}]',
        ${parent.flow},3,'completed') RETURNING seq`
      expect.assert(call)
      yield* s.sql`INSERT INTO subagent_waits(wait_id,child,origin_flow,origin_call,origin_seq,entry_seq,secret_names,session_id)
        VALUES ('outside','C',${parent.flow},'blocking',${call.seq},1,'[]','child-session'),
               ('stale','C','expired-parent-flow',NULL,NULL,2,'[]','past-session')`
      const expected = { outcome: "success", result: "answer committed before deletion" } as const
      yield* waits(s.sql).answerSession("C", "child-session", expected)
      expect((yield* children.waitSnapshot("outside", "C"))?.answer).toMatchObject(expected)
      expect(yield* responseBody(yield* s.request("threads/P/children"), 200)).toEqual(["C"])

      yield* deleted(yield* s.remove("C"), ["C", "G"])
      expect(
        yield* s.sql`SELECT purged_at,arguments,creation_arguments,settings_json,settings_seq,classified,tags
      FROM threads WHERE id='C'`,
      ).toEqual([
        {
          purged_at: expect.any(Number),
          arguments: "{}",
          creation_arguments: expect.toBeOneOf([null, "{}"]),
          settings_json: expect.toBeOneOf([null, "{}"]),
          settings_seq: null,
          classified: null,
          tags: "[]",
        },
      ])
      expect(yield* s.sql`SELECT id FROM threads WHERE id='G'`).toEqual([])
      expect(yield* responseBody(yield* s.request("threads/P/children"), 200)).toEqual(["C"])
      expect((yield* children.waitSnapshot("outside", "C"))?.answer).toMatchObject(expected)
      expect(yield* s.sql`SELECT wait_id,origin_flow FROM subagent_waits`).toEqual([
        { wait_id: "outside", origin_flow: parent.flow },
      ])
      yield* gone(s, "C")
      // Settlement repairs the parent's stored tool call with the answer its child committed.
      expect(yield* responseBody(yield* s.request("threads/P/stop", "POST"), 200)).toEqual({ status: "stopped" })
      yield* until(
        "the outside parent to finish its blocking call",
        Effect.map(
          s.sql`SELECT id FROM messages WHERE thread_id='P' AND caller_seq=${call.seq}`,
          (rows) => rows.length > 0,
        ),
      )
      expect(yield* responseBody(yield* s.request("threads/P/messages"), 200)).toMatchObject({
        messages: expect.arrayContaining([
          expect.objectContaining({
            role: "tool",
            tool_call_id: "blocking",
            tool_status: "success",
            content: expected.result,
          }),
        ]),
      })
    }),
  )

  streamTest(
    "purges populated references from every SQLite foreign key to threads with enforcement enabled",
    Effect.gen(function* () {
      const s = yield* purgeServer()
      yield* tree(s)
      const { sql } = s
      yield* seedNote(s, "G")
      yield* sql`INSERT INTO messages(id,thread_id,role,content,created_at,subagent_id) VALUES ('record','C','user','record',1,'G')`
      yield* sql`INSERT INTO queue(thread_id,kind,payload,queued_at,disposition)
      VALUES ('G','message','{"role":"user","content":"queued"}',1,'failed_delivery')`
      yield* sql`INSERT INTO waiting_senders(seq,thread_id,holder_id)
      SELECT q.seq,'G',h.id FROM queue q,holders h WHERE h.pid=${s.cli.pid} AND q.thread_id='G'`
      expect(yield* sql`SELECT thread_id FROM waiting_senders`).toEqual([{ thread_id: "G" }])
      yield* sql`INSERT INTO kv(thread_id,key,value) VALUES ('G','value','42')`
      yield* sql`INSERT INTO thread_env(thread_id,name,sealed,type) VALUES ('G','VALUE',${sealEnv(sql, "G", "VALUE", "private")},'text')`
      yield* sql`INSERT INTO effects(id,thread_id,name,target,args,scheduled_at,created_at)
      VALUES ('later','G','later','tool','{}',9000000000000000,1)`
      yield* sql`INSERT INTO env_requests(id,parent_id,owner_agent,side,relationship,target,scope_json,sealed_input,sealed_validated,status,created_at,expires_at)
      VALUES ('request','C','assistant','a','worker','assistant','{}','','','consumed',1,2)`
      yield* sql`INSERT INTO subagent_waits(wait_id,child,origin_flow,entry_seq,secret_names) VALUES ('wait','G','old-flow',1,'[]')`
      yield* sql`INSERT INTO model_calls(id,thread_id,flow_id,step,attempt,model_definition,provider_name,model_id,status,created_at,updated_at)
      VALUES ('call','G','old-flow',1,1,'model','provider','native','running',1,1)`
      yield* sql`UPDATE threads SET session_id='session', session_due='b' WHERE id='P'`
      const rounds = makeInvocationRounds(database(sql))({ store: "store", digest: "registration", agent: "assistant" })
      yield* rounds.start(
        "P",
        { stopTool: "ask_caller", stopToolResponseProperty: "turn" },
        { id: "round", questionIds: ["target"] },
        Duration.minutes(1),
      )

      // SQLite reports all columns, including a future second reference in an already-covered table.
      const references = yield* sql<{ name: string; column_name: string }>`SELECT t.name,f."from" AS column_name
      FROM sqlite_schema t, pragma_foreign_key_list(t.name) f WHERE t.type='table' AND f."table"='threads'`
      expect(references).toEqual(
        expect.arrayContaining([
          { name: "env_requests", column_name: "parent_id" },
          { name: "subagent_waits", column_name: "child" },
        ]),
      )
      for (const { name, column_name } of references) {
        expect(
          yield* sql`SELECT 1 AS hits FROM ${sql(name)} WHERE ${sql(column_name)} IN ('P','C','G') LIMIT 1`,
          `fixture must populate ${name}.${column_name}`,
        ).toEqual([{ hits: 1 }])
      }
      // This guard runs on the HTTP server's connection, whose pragmas are independent of the test connection.
      yield* sql`CREATE TRIGGER require_fks BEFORE DELETE ON threads WHEN (SELECT foreign_keys FROM pragma_foreign_keys) <> 1
      BEGIN SELECT RAISE(ABORT,'thread deletion disabled foreign keys'); END`
      yield* deleted(yield* s.remove("P"), ["P", "C", "G"])
      expect(yield* sql`SELECT id FROM threads`).toEqual([])
      expect(yield* sql`PRAGMA foreign_key_check`).toEqual([])
      expect(yield* sql`SELECT seq FROM waiting_senders`).toEqual([])
      expect(yield* sql`SELECT content_id FROM file_chunks`).toEqual([])
      expect(yield* sql`SELECT id FROM invocation_conversation`).toEqual([])
      expect(yield* sql`SELECT id FROM invocation_rounds`).toEqual([])
    }),
  )
})
