#!/usr/bin/env node

import { spawn } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import process from "node:process"
import { DatabaseSync } from "node:sqlite"
import { isDeepStrictEqual } from "node:util"
import type { Message, QueueMessageInput } from "@standardagents/spec"
import { Effect, Function, Layer } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import * as Statement from "effect/sql/Statement"
import { PlatformLive, platformName, SqliteLive } from "#platform"
import { crossedMessage } from "#runtime/execution/crossing-files.ts"
import { CLOSING } from "#runtime/execution/run-status.ts"
import { setEnvInherited } from "#runtime/execution/scoped-env.ts"
import { layer as supervisorLayer, ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { sendMessage, createThread as startThread } from "#runtime/execution/trigger.ts"
import { decodeScript, scriptedProvider } from "#runtime/providers/script.ts"
import { Registry } from "#runtime/registry/Registry.ts"
import {
  admitEntry,
  appendMessages,
  drainEntries,
  settingsStores,
  settleRun,
  startRun,
} from "#runtime/scripts/store-fixtures.ts"
import { startObligation } from "#runtime/store/database.ts"
import { parseFilePath } from "#runtime/store/file-path.ts"
import { FileStore } from "#runtime/store/FileStore.ts"
import { MessageStore } from "#runtime/store/MessageStore.ts"
import { external, tookThread } from "#runtime/store/model.ts"
import type { NewMessage, WriteOrigin } from "#runtime/store/model.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import type { Stores } from "#runtime/store/sqlite.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"

const USAGE = `Usage: store-probe <command> --db <file> [options]

Live lanes:
  roundtrip            write three messages, then read them back from a second process
  kill-after-append    SIGKILL a process after its append resolves, then read from a new process
  kill-mid-transaction SIGKILL a process inside a step transaction [--rounds <n> random kills]
  kv-roundtrip         set an object, read it, set null, read it again
  kv-isolation         write one key on a parent, a child, and a sibling thread
  kv-non-json          set a BigInt value
  queue-fifo           enqueue 100 entries in one process and dequeue them in another
  status-since         set the same status twice, then a new reason
  silent-reads         read a visible and a silent message with and without includeSilent
  cross-runtime        write on Node and read on Bun, then the reverse
  files-roundtrip      write 3 files in one process, then read and stream them in a second
  files-kill-mid-write SIGKILL a process inside a 100 MiB file write [--rounds <n>, default 1]
  files-kill-mid-result SIGKILL a run storing a tool result with a 100 MiB attachment, once inside its chunk writes and
                       once just before its message insert [--rounds <n>, default 1]
  files-cross-runtime  write files on Node and read them on Bun, then the reverse
  files-fence          write files from a flow after another holder took the thread over

Perf:
  bench                --appends <n> --reads <n>, time single appends and reads of 1,000 messages
  bench-interleaved    --rounds <n>, run bench on Node and on Bun in alternating order
  files-bench          --rounds <n> --mib <n>, time writing and reading one file of 100 MiB by default

Helpers that the lanes spawn:
  read --thread <id>, write, kv-write, append --thread <id> [--hold], step --thread <id> [--hold | --loop],
  enqueue --count <n>, dequeue --thread <id>, files-write, files-read --thread <id>,
  files-hold --thread <id> --after <chunks> [--corrupt-seed], files-count --thread <id>,
  result-hold --cut chunks --after <chunks> | --cut insert,
  create-hold --cut <before-commit | after-commit | after-claim> [--thread <lead>]

Subagents (M3b-1, lane 9):
  subagent-kill-mid-create --rounds <n> [--cut <before-commit | after-commit | after-claim>] SIGKILL a lead that is
                       creating a child at the cut, which cycles when --cut is absent, then open the tree with
                       spindle send in a new process and check that the child took its first entry exactly once

Subagents (M3b-2, lane 10):
  close-hold --cut <in-settlement | after-commit> [--thread <lead>] park the lead in its own run, let its finisher
                       close, and hold the close inside its settlement or after its commit
  subagent-kill-mid-close --rounds <n> [--cut <in-settlement | after-commit>] SIGKILL a finisher's close at the cut,
                       which cycles when --cut is absent, then run spindle status on the child and spindle send on the
                       lead, and check that the lead holds exactly one entry from the child

Subagents (M3b-3, lane 10):
  wait-hold --cut <waiting | answered> start a lead that blocks on approver, and hold it while it waits on the parked
                       approver, or after the approver's close committed the answer and before the lead stores it
  subagent-kill-mid-wait --rounds <n> [--cut <waiting | answered>] SIGKILL the lead at the cut, which cycles when
                       --cut is absent, then run spindle send on the lead, answer a parked approver with a second send,
                       and check that the call holds the unknown-outcome error for waiting and the child's answer for
                       answered, that no wait is left, and that the lead holds exactly one entry from the child

Subagents (M3b-4a and M3b-4b, lane 10 and perf):
  copy-hold --cut <copy | immediate | immediate-start> [--mib <n>] for copy, write a file of 100 MiB by default in a
                       new lead, create researcher with it as an attachment, and hold the create's transaction after its
                       copy and before its first entry. For immediate, create hub and hold its transaction after its
                       first immediate child's registry row. For immediate-start, hold hub at its first start claim
                       after the tree commits
  subagent-kill-mid-copy --rounds <n> [--cut <copy | immediate | immediate-start>] [--mib <n>] SIGKILL the holder at the
                       cut, which cycles when --cut is absent. For copy, check that no thread, registry row, or files
                       row was added and that the lead's file reads back with its sha256. For immediate, check that no
                       thread, registry row or thread_env row was added. For immediate-start, check that hub's three
                       children wait uninitialized with no entry, then run spindle send on hub twice and check that each
                       child ran after_thread_created exactly once, with no turn, entry or message
  copy-bench --rounds <n> after one untimed copy, alternate copying a 1 MiB and a 100 MiB attachment into a child, and
                       report each size's median and the file_chunks count before and after
  set-env-bench --rounds <n> build trees of 10 and 100 live descendants, each with a tenth as many terminated, and after
                       one untimed write to each, alternate one setEnv on each root through the runtime's walk. Report
                       each size's median, the rows written, and the slope per descendant`

const [command = "help", ...args] = process.argv.slice(2)
const option = (name: string): string | undefined => {
  const index = args.indexOf(`--${name}`)
  return index === -1 ? undefined : args[index + 1]
}
const required = (name: string): string => option(name) ?? fail(`--${name} is required`)
const has = (name: string) => args.includes(`--${name}`)
// Review finding 7: a lane refuses a round count that is not a positive integer, so it never passes with no rounds. Fix
// round 2: a supplied flag needs a value, and the value must be a safe integer.
const roundsOption = (fallback: number) => {
  if (!has("rounds")) {
    return fallback
  }
  const given = option("rounds")
  const rounds = given !== undefined && /^[1-9]\d*$/u.test(given) ? Number(given) : Number.NaN
  return Number.isSafeInteger(rounds) ? rounds : fail("--rounds takes a positive integer")
}
const fail = (message: string): never => {
  console.error(`store-probe ${command}: ${message}`)
  process.exit(1)
}

const print = (value: unknown) => console.log(JSON.stringify(value, (_, v) => (typeof v === "bigint" ? `${v}n` : v)))

const newClaim = () => ({ holder: crypto.randomUUID(), flowId: crypto.randomUUID() })
const withStore = <A, E>(filename: string, use: Effect.Effect<A, E, Stores | SqlClient>) =>
  Effect.runPromise(Effect.provide(use, Layer.provideMerge(settingsStores(filename), SqliteLive({ filename }))))

const runtimeCommand = (runtime: "node" | "bun") => (runtime === platformName ? process.execPath : runtime)

interface Child {
  readonly pid: number | undefined
  readonly lines: string[]
  readonly waitForLine: (predicate: (line: string) => boolean) => Promise<string>
  readonly exited: Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }>
  readonly kill: (signal: NodeJS.Signals) => void
}

const spawnProbe = (
  subcommand: string,
  flags: string[],
  runtime = platformName,
  script = import.meta.filename,
  // A fixture's tools write into SPINDLE_GATE_DIR, so a lane gives each child a directory of its own.
  gate?: string,
): Child => {
  const child = spawn(runtimeCommand(runtime), ["--conditions=spindle-source", script, subcommand, ...flags], {
    stdio: ["ignore", "pipe", "pipe"],
    ...(gate !== undefined && { cwd: gate, env: { ...process.env, SPINDLE_GATE_DIR: gate } }),
  })
  const lines: string[] = []
  const waiters: (() => void)[] = []
  let buffer = ""
  let stderr = ""
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    buffer += chunk
    const parts = buffer.split("\n")
    buffer = parts.pop() ?? ""
    lines.push(...parts.filter((line) => line !== ""))
    for (const wake of waiters.splice(0)) {
      wake()
    }
  })
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk
  })
  let done = false
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.on("exit", (code, signal) => {
      done = true
      for (const wake of waiters.splice(0)) {
        wake()
      }
      const problems = stderr
        .split("\n")
        .filter((line) => line.trim() !== "" && !/ExperimentalWarning|--trace-warnings/u.test(line))
      if (problems.length > 0) {
        console.error(`[${runtime} ${subcommand} stderr] ${problems.join("\n")}`)
      }
      resolve({ code, signal })
    })
  })
  const waitForLine = async (predicate: (line: string) => boolean): Promise<string> => {
    for (;;) {
      const found = lines.find(predicate)
      if (found !== undefined) {
        return found
      }
      if (done) {
        throw new Error(`${subcommand} exited before it printed the expected line`)
      }
      await new Promise<void>((resolve) => {
        waiters.push(resolve)
      })
    }
  }
  return { pid: child.pid, lines, waitForLine, exited, kill: (signal) => child.kill(signal) }
}

const runProbe = async (subcommand: string, flags: string[], runtime = platformName) => {
  const child = spawnProbe(subcommand, flags, runtime)
  const exit = await child.exited
  if (exit.code !== 0) {
    fail(`${runtime} ${subcommand} exited with ${exit.code ?? exit.signal}`)
  }
  const last = child.lines.at(-1)
  if (last === undefined) {
    return fail(`${runtime} ${subcommand} printed nothing`)
  }
  return { pid: child.pid, output: JSON.parse(last) }
}

// Bun exits once no timer or handle is left, even while a promise is pending, so a held child needs a timer.
const stayAlive = () => setInterval(Function.constVoid, 60_000)

const killedBySignal = (exit: { readonly code: number | null; readonly signal: NodeJS.Signals | null }) => {
  if (exit.signal !== "SIGKILL") {
    fail(`the child exited with ${JSON.stringify(exit)} instead of dying from SIGKILL`)
  }
}

const sleep = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms)
  })

const toolCalls = (name: string, ...ids: string[]) =>
  JSON.stringify(ids.map((id) => ({ id, type: "function", function: { name, arguments: "{}" } })))

const stepRecords = (step: number): NewMessage[] => [
  { role: "assistant", content: null, tool_calls: toolCalls("lookup", `s${step}-a`, `s${step}-b`), metadata: { step } },
  {
    role: "tool",
    content: "a",
    name: "lookup",
    tool_call_id: `s${step}-a`,
    tool_status: "success",
    metadata: { step },
  },
  {
    role: "tool",
    content: "b",
    name: "lookup",
    tool_call_id: `s${step}-b`,
    tool_status: "success",
    metadata: { step },
  },
]

const createThread = (filename: string) =>
  withStore(
    filename,
    ThreadStore.use((store) => store.createThread({ agentId: "probe" })),
  )

const readThread = (threadId: string) =>
  Effect.gen(function* () {
    const store = yield* MessageStore
    return (yield* store.getMessages(threadId, { order: "asc", includeSilent: true })).messages
  })

const median = (values: readonly number[]) => {
  const sorted = [...values].toSorted((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1
    ? (sorted[middle] ?? Number.NaN)
    : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2
}
const quantile = (values: readonly number[], q: number) => {
  const sorted = [...values].toSorted((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? Number.NaN
}
const round = (ms: number) => Math.round(ms * 1000) / 1000

const MiB = 1024 * 1024
const sha256 = (bytes: Uint8Array | ArrayBuffer) =>
  createHash("sha256")
    .update(bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : bytes)
    .digest("hex")

// Three files: a small text, a binary of several chunks, and an image record with dimensions.
const probeFiles = [
  { path: "/notes/a.txt", mimeType: "text/plain", bytes: () => new TextEncoder().encode("hello") },
  {
    path: "/data/blob.bin",
    mimeType: "application/octet-stream",
    bytes: () => new Uint8Array(randomBytes(3 * MiB + 17)),
  },
  {
    path: "/images/pixel.png",
    mimeType: "image/png",
    bytes: () => new Uint8Array(randomBytes(333)),
    width: 1,
    height: 1,
  },
]

const writeProbeFiles = Effect.gen(function* () {
  const files = yield* FileStore
  const thread = yield* ThreadStore.use((store) => store.createThread({ agentId: `files-by-${platformName}` }))
  const written = []
  for (const { path, mimeType, bytes, ...dimensions } of probeFiles) {
    const data = bytes()
    const options = "width" in dimensions ? { ...dimensions, metadata: { probe: path } } : undefined
    const record = yield* files.writeFile(thread.id, parseFilePath(path), data, mimeType, options, external)
    written.push({ record, sha256: sha256(data) })
  }
  return { thread: thread.id, files: written }
})

const readProbeFiles = (threadId: string) =>
  Effect.gen(function* () {
    const files = yield* FileStore
    const read = []
    for (const { path } of probeFiles) {
      const at = parseFilePath(path)
      const bytes = yield* files.readFile(threadId, at, external)
      const stream = yield* files.openStream(threadId, at, external)
      const hash = createHash("sha256")
      if (stream !== null) {
        for (let index = 0; index < stream.totalChunks; index++) {
          hash.update(yield* files.readChunk(threadId, at, stream.contentId, index, external))
        }
      }
      read.push({
        record: yield* files.statFile(threadId, at, external),
        readSha256: bytes && sha256(bytes),
        streamSha256: hash.digest("hex"),
        chunks: stream?.totalChunks ?? 0,
      })
    }
    return read
  })

// Writes the probe files in one process and reads them in another, then compares what each printed.
const filesAcross = async (db: string, writer: "node" | "bun", reader: "node" | "bun") => {
  const written = await runProbe("files-write", ["--db", db], writer)
  const read = await runProbe("files-read", ["--db", db, "--thread", written.output.thread], reader)
  print(written.output)
  print(read.output)
  const files = probeFiles.map(({ path }, index) => {
    const sent = written.output.files[index]
    const got = read.output.files[index]
    return {
      path,
      writerSha256: sent.sha256,
      readerSha256: got.readSha256,
      streamSha256: got.streamSha256,
      chunks: got.chunks,
      equalBytes: got.readSha256 === sent.sha256 && got.streamSha256 === sent.sha256,
      equalRecord: isDeepStrictEqual(got.record, sent.record),
    }
  })
  for (const file of files) {
    print({ writer, reader, ...file })
  }
  return { writer, reader, writerPid: written.pid, readerPid: read.pid, files }
}

// Holds a 100 MiB write open after its first chunks, so the parent can kill the process inside the transaction.
const holdAfterChunks = (after: number): Statement.Transformer => {
  let inserted = 0
  return (statement) => {
    if (!/\binsert\b[\s\S]*?\bfile_chunks\b/iu.test(statement.compile()[0]) || ++inserted <= after) {
      return Effect.succeed(statement)
    }
    stayAlive()
    print({ runtime: platformName, pid: process.pid, insideTransaction: true, chunksWritten: after })
    return Effect.never
  }
}

// Holds the tool result's message insert after every chunk of its new file, so the parent can kill the process between
// the last file write and the insert, inside the result's transaction.
const holdBeforeResultInsert = (): Statement.Transformer => {
  let chunks = 0
  return (statement) => {
    const [text] = statement.compile()
    if (/\binsert\b[\s\S]*?\bfile_chunks\b/iu.test(text)) {
      chunks++
    }
    if (chunks === 0 || !/^\s*insert\s+into\s+messages\b/iu.test(text)) {
      return Effect.succeed(statement)
    }
    stayAlive()
    print({ runtime: platformName, pid: process.pid, insideTransaction: true, chunksWritten: chunks })
    return Effect.never
  }
}

// Hidden: --separate-file-commit commits a result's new files in a transaction of their own before the result's
// transaction opens, as a wrong implementation would, so the lane must report failure at the insert cut point.
const separateFileCommit = Layer.effect(
  MessageStore,
  Effect.gen(function* () {
    const messages = yield* MessageStore
    const files = yield* FileStore
    const insertMessage: typeof messages.insertMessage = (threadId, message, origin, link = {}) =>
      Effect.gen(function* () {
        for (const file of link.files ?? []) {
          yield* files.writeFile(threadId, file.path, file.bytes, file.mimeType, undefined, origin).pipe(Effect.orDie)
        }
        return yield* messages.insertMessage(threadId, message, origin, { ...link, files: undefined })
      })
    return { ...messages, insertMessage }
  }),
)

// Kills one result-hold child at a cut point. True when the database kept no result, no new file, and every old file.
const killMidResult = async (db: string, round: number, cut: "chunks" | "insert", mutations: string[]) => {
  // Files and chunks are counted before the child starts, so a file committed outside the result's transaction shows.
  const baseline = databaseSnapshot(db)
  // A 100 MiB file has 100 chunks. The first round kills after 50, later rounds after a random count.
  const after = round === 1 ? 50 : 1 + Math.floor(Math.random() * 99)
  const hold = cut === "chunks" ? ["--after", String(after)] : []
  const child = spawnProbe("result-hold", ["--db", db, "--cut", cut, ...hold, ...mutations])
  const thread = JSON.parse(await child.waitForLine((line) => line.includes('"thread"'))).thread as string
  const inside = JSON.parse(await child.waitForLine((line) => line.includes('"insideTransaction"')))
  // The child commits the thread, its user message and the call before the result's transaction opens.
  const { messages: messagesBefore } = databaseSnapshot(db, thread)
  child.kill("SIGKILL")
  const exit = await child.exited
  killedBySignal(exit)
  const { sha256: hashes, ...read } = databaseSnapshot(db, thread)
  const changedFiles = Object.keys(baseline.sha256).filter((key) => hashes[key] !== baseline.sha256[key])
  const unchanged =
    read.messages === messagesBefore &&
    read.files === baseline.files &&
    read.chunks === baseline.chunks &&
    read.resultRows === 0 &&
    read.orphanChunks === 0 &&
    read.integrity === "ok" &&
    changedFiles.length === 0
  print({
    round,
    cut,
    child: child.pid,
    thread,
    killedAfterChunks: inside.chunksWritten,
    exit,
    messagesBefore,
    filesBefore: baseline.files,
    chunksBefore: baseline.chunks,
    ...read,
    preexistingFiles: Object.keys(baseline.sha256).length,
    changedFiles,
    unchanged,
  })
  return unchanged
}

const fileRows = (threadId: string) =>
  SqlClient.use((sql) =>
    Effect.map(
      sql<{ path: string; content_id: string | null; updated_at: number }>`
        SELECT path, content_id, updated_at FROM files WHERE thread_id = ${threadId} ORDER BY path`,
      (rows) => rows.map((row) => ({ ...row })),
    ),
  )

// Every file in the database, keyed by thread and path, with the sha256 of the bytes that it reads back as.
const fileHashes = Effect.gen(function* () {
  const sql = yield* SqlClient
  const files = yield* FileStore
  const rows = yield* sql<{ thread_id: string; path: string }>`
    SELECT thread_id, path FROM files WHERE is_directory = 0 ORDER BY thread_id, path`
  const hashes: Record<string, string | null> = {}
  for (const { thread_id, path } of rows) {
    const bytes = yield* files.readFile(thread_id, parseFilePath(path), external)
    hashes[`${thread_id} ${path}`] = bytes && sha256(bytes)
  }
  return hashes
})

// The database-wide counts, the thread's tool results, and the sha256 of every file, read through node:sqlite
// read-only, as the lane rules ask.
const databaseSnapshot = (db: string, thread = "") => {
  const sqlite = new DatabaseSync(db, { readOnly: true })
  try {
    // node:sqlite types a row as a record of SQL values, so the column names below fix its shape.
    const counts = sqlite
      .prepare(`SELECT (SELECT count(*) FROM messages) AS messages, (SELECT count(*) FROM files) AS files,
        (SELECT count(*) FROM file_chunks) AS chunks,
        (SELECT count(*) FROM messages WHERE thread_id = ? AND role = 'tool') AS resultRows,
        (SELECT count(*) FROM file_chunks AS c WHERE NOT EXISTS
          (SELECT 1 FROM files AS f WHERE f.content_id = c.content_id)) AS orphanChunks,
        (SELECT integrity_check FROM pragma_integrity_check) AS integrity`)
      .get(thread) as {
      messages: number
      files: number
      chunks: number
      resultRows: number
      orphanChunks: number
      integrity: string
    }
    const hashes: Record<string, string> = {}
    let key: string | undefined
    let hash = createHash("sha256")
    const chunks = sqlite.prepare(`SELECT f.thread_id, f.path, c.data FROM files AS f
      JOIN file_chunks AS c ON c.content_id = f.content_id WHERE f.is_directory = 0 ORDER BY f.thread_id, f.path, c.idx`)
    for (const row of chunks.iterate() as Iterable<{ thread_id: string; path: string; data: Uint8Array }>) {
      const next = `${row.thread_id} ${row.path}`
      if (next !== key) {
        if (key !== undefined) {
          hashes[key] = hash.digest("hex")
        }
        key = next
        hash = createHash("sha256")
      }
      hash.update(row.data)
    }
    if (key !== undefined) {
      hashes[key] = hash.digest("hex")
    }
    return { ...counts, sha256: hashes }
  } finally {
    sqlite.close()
  }
}

const filesProject = path.join(import.meta.dirname, "../../conformance/fixtures/files")
const subagentsProject = path.join(import.meta.dirname, "../../conformance/fixtures/subagents")
const cliMain = path.join(import.meta.dirname, "../src/cli/main.ts")
const subagentScript = (name: string) => path.join(subagentsProject, "scripts", name)
const createCuts = ["before-commit", "after-commit", "after-claim"] as const

// Holds a lead's subagent_create at one cut: inside the create's transaction, after it commits and before this process
// claims the child, or after the claim and before the child's initialization is recorded.
const holdCreate = (cut: string): Statement.Transformer => {
  let created = false
  const held = () => {
    stayAlive()
    console.log(`held ${cut}`)
    return Effect.never
  }
  return (statement) => {
    const [text] = statement.compile()
    if (/^\s*insert\s+into\s+subagents\b/iu.test(text)) {
      created = true
      if (cut === "before-commit") {
        return held()
      }
    }
    if (cut === "after-commit" && created && /^\s*update\s+threads\s+set\s+run_state\b/iu.test(text)) {
      return held()
    }
    if (cut === "after-claim" && /^\s*update\s+threads\s+set\s+initialized_at\b/iu.test(text)) {
      return held()
    }
    return Effect.succeed(statement)
  }
}

// Lane 9's predicate over one round, read through node:sqlite read-only.
const createRound = (db: string, lead: string, cut: string) => {
  const sqlite = new DatabaseSync(db, { readOnly: true })
  try {
    const children = sqlite
      .prepare(`SELECT t.id, t.initialized_at, (SELECT count(*) FROM subagents WHERE reference = t.id) AS registry,
        (SELECT count(*) FROM messages WHERE thread_id = t.id AND admission_seq IS NOT NULL AND role = 'user') AS taken,
        (SELECT min(created_at) FROM messages WHERE thread_id = t.id) AS first_message,
        (SELECT count(*) FROM queue WHERE thread_id = t.id) AS queued
        FROM threads t WHERE t.parent_id = ?`)
      .all(lead) as {
      id: string
      initialized_at: number | null
      registry: number
      taken: number
      first_message: number | null
      queued: number
    }[]
    const { obligations, integrity } = sqlite
      .prepare(`SELECT (SELECT count(*) FROM threads t WHERE (t.id = ? OR t.parent_id = ?) AND ${startObligation("t")})
        AS obligations, (SELECT integrity_check FROM pragma_integrity_check) AS integrity`)
      .get(lead, lead) as { obligations: number; integrity: string }
    const [child] = children
    const created =
      child !== undefined &&
      child.registry === 1 &&
      child.taken === 1 &&
      child.queued === 0 &&
      child.initialized_at !== null &&
      child.first_message !== null &&
      child.initialized_at <= child.first_message
    const passed =
      (cut === "before-commit" ? children.length === 0 : children.length === 1 && created) &&
      obligations === 0 &&
      integrity === "ok"
    return { children: children.length, child, obligations, integrity, passed }
  } finally {
    sqlite.close()
  }
}

// One lane 9 round: the holder creates the lead when needed, dies at the cut, and a new process opens the tree.
const killMidCreate = async (db: string, round: number, cut: string) => {
  const holder = spawnProbe("create-hold", ["--db", db, "--cut", cut])
  const lead = JSON.parse(await holder.waitForLine((line) => line.includes('"thread"'))).thread as string
  await holder.waitForLine((line) => line === `held ${cut}`)
  holder.kill("SIGKILL")
  killedBySignal(await holder.exited)
  const flags = ["--db", db, "--dir", subagentsProject, "--script", subagentScript("09-takeover.json")]
  const opener = spawnProbe("send", [lead, "-m", "tick", ...flags], platformName, cliMain)
  const exit = await opener.exited
  const checked = createRound(db, lead, cut)
  print({ round, cut, holder: holder.pid, lead, opener: exit, ...checked })
  return exit.code === 0 && checked.passed
}

const scripted = (text: string) => scriptedProvider(Effect.runSync(decodeScript(text)))

const closeCuts = ["in-settlement", "after-commit"] as const
const LOST = "Spindle lost the child's run before it settled, so it does not know the outcome."

// What a second connection sees of a finisher and of the lead's entries from it.
const closeState = (db: string, child: string) => {
  const sqlite = new DatabaseSync(db, { readOnly: true })
  try {
    const row = sqlite.prepare("SELECT parent_id, run_state, run_reason FROM threads WHERE id = ?").get(child) as {
      parent_id: string
      run_state: string
      run_reason: string | null
    }
    const entries = sqlite
      .prepare(`SELECT json_extract(payload, '$.content') AS content FROM queue
        WHERE thread_id = ? AND json_extract(payload, '$.subagent_id') = ?`)
      .all(row.parent_id, child) as { content: string }[]
    const messages = sqlite
      .prepare("SELECT content FROM messages WHERE thread_id = ? AND subagent_id = ?")
      .all(row.parent_id, child) as { content: string }[]
    const { integrity } = sqlite.prepare("SELECT integrity_check AS integrity FROM pragma_integrity_check").get() as {
      integrity: string
    }
    return { ...row, entries: entries.map((e) => e.content), messages: messages.map((m) => m.content), integrity }
  } finally {
    sqlite.close()
  }
}

// Holds a finisher's close at one cut: on its upward entry's insert inside the settlement's transaction, or on the
// finisher's own claimStart read, the first statement after the commit and before this process claims the lead.
const holdClose = (db: string, cut: string): Statement.Transformer => {
  let child: string | undefined
  const held = (finisher: string) => {
    const seen = closeState(db, finisher)
    const ready =
      cut === "in-settlement"
        ? seen.run_state === "running"
        : seen.run_state === "idle" && seen.run_reason === "session_stop" && seen.entries.length === 1
    if (!ready) {
      fail(`a second connection saw ${JSON.stringify(seen)} at the ${cut} cut`)
    }
    stayAlive()
    console.log(`held ${cut}`)
    return Effect.never
  }
  return (statement) => {
    const [text, params] = statement.compile()
    if (child === undefined && /^\s*insert\s+into\s+queue\b/iu.test(text)) {
      const payload = params.find((param) => typeof param === "string" && param.includes('"subagent_id"'))
      child = typeof payload === "string" ? (JSON.parse(payload) as { subagent_id: string }).subagent_id : undefined
      if (child !== undefined && cut === "in-settlement") {
        return held(child)
      }
    }
    if (
      cut === "after-commit" &&
      child !== undefined &&
      /run_state <> 'running'/u.test(text) &&
      params.includes(child)
    ) {
      return held(child)
    }
    return Effect.succeed(statement)
  }
}

// One lane 10 round: the holder dies at the cut, a status read recovers the child, and a send drains the lead.
const killMidClose = async (db: string, round: number, cut: string, gate: string) => {
  const holder = spawnProbe("close-hold", ["--db", db, "--cut", cut], platformName, import.meta.filename, gate)
  const lead = JSON.parse(await holder.waitForLine((line) => line.includes('"thread"'))).thread as string
  await holder.waitForLine((line) => line === `held ${cut}`)
  const sqlite = new DatabaseSync(db, { readOnly: true })
  const finisher = (
    sqlite
      .prepare("SELECT t.id FROM threads t JOIN subagents s ON s.reference = t.id WHERE t.parent_id = ?")
      .get(lead) as { id: string } | undefined
  )?.id
  sqlite.close()
  holder.kill("SIGKILL")
  killedBySignal(await holder.exited)
  if (finisher === undefined) {
    return fail(`round ${round} found no finisher under lead ${lead}`)
  }
  const status = await spawnProbe("status", [finisher, "--db", db], platformName, cliMain, gate).exited
  const flags = ["--db", db, "--dir", subagentsProject, "--script", subagentScript("09-takeover.json")]
  const send = await spawnProbe("send", [lead, "-m", "tick", ...flags], platformName, cliMain, gate).exited
  const seen = closeState(db, finisher)
  const delivered = [...seen.entries, ...seen.messages]
  const lost = cut === "in-settlement"
  const header = `Subagent (reference: ${finisher})`
  const message = lost ? `${header} failed:\n\n${LOST}` : `${header} has returned the following result:\n\ndone`
  const settled = lost
    ? seen.run_state === "failed" && seen.run_reason === "execution_lost"
    : seen.run_state === "idle" && seen.run_reason === "session_stop"
  const exact = delivered.length === 1 && delivered[0] === message
  const passed = status.code === 0 && send.code === 0 && exact && settled && seen.integrity === "ok"
  print({ round, cut, holder: holder.pid, lead, finisher, status, send, ...seen, passed })
  return passed
}

// M3b-3 lane 10: a lead blocks on approver. The approver parks for the waiting cut and finishes for the answered cut.
const waitCuts = ["waiting", "answered"] as const
const call = (name: string, args: Record<string, unknown>) => ({ toolCalls: [{ name, arguments: args }] })
const waitScript = (cut: string) =>
  JSON.stringify({
    responses: [{ text: "lead settled" }],
    repeat: true,
    byModel: {
      lead: { responses: [call("subagent_create", { agent: "approver", name: "gate" }), { text: "lead settled" }] },
      approver: {
        responses: [cut === "answered" ? call("finish", { result: "original answer" }) : { text: "Approve?" }],
      },
    },
  })
const resumeScript = JSON.stringify({
  responses: [{ text: "resumed" }],
  repeat: true,
  byModel: { approver: { responses: [call("finish", { result: "later close" })] } },
})

// Holds the lead's subagent_create result insert, which follows the approver's committed close.
const holdWaitResult = (): Statement.Transformer => (statement) => {
  const [text, params] = statement.compile()
  if (
    !/^\s*insert\s+into\s+messages\b/iu.test(text) ||
    !params.includes("subagent_create") ||
    !params.includes("tool")
  ) {
    return Effect.succeed(statement)
  }
  stayAlive()
  console.log("held answered")
  return Effect.never
}

// What a second connection sees of the lead's call, its waits, and what the approver delivered to it.
const waitState = (db: string, lead: string) => {
  const sqlite = new DatabaseSync(db, { readOnly: true })
  try {
    const child = (sqlite.prepare("SELECT id FROM threads WHERE parent_id = ?").get(lead) as { id: string } | undefined)
      ?.id
    const results = sqlite
      .prepare("SELECT tool_status, content FROM messages WHERE thread_id = ? AND role = 'tool' AND name = ?")
      .all(lead, "subagent_create") as { tool_status: string; content: string }[]
    const { waits, integrity } = sqlite
      .prepare(`SELECT (SELECT count(*) FROM subagent_waits) AS waits,
        (SELECT integrity_check FROM pragma_integrity_check) AS integrity`)
      .get() as { waits: number; integrity: string }
    const delivered = sqlite
      .prepare(`SELECT content FROM messages WHERE thread_id = ? AND subagent_id = ? UNION ALL
        SELECT json_extract(payload, '$.content') FROM queue WHERE thread_id = ? AND json_extract(payload, '$.subagent_id') = ?`)
      .all(lead, child ?? "", lead, child ?? "") as { content: string }[]
    return { child, results, waits, delivered: delivered.map((row) => row.content), integrity }
  } finally {
    sqlite.close()
  }
}

// One lane 10 round: the lead dies at the cut, a send opens it, and a waiting round answers the approver afterwards.
const killMidWait = async (db: string, round: number, cut: string, gate: string) => {
  const holder = spawnProbe("wait-hold", ["--db", db, "--cut", cut], platformName, import.meta.filename, gate)
  const lead = JSON.parse(await holder.waitForLine((line) => line.includes('"thread"'))).thread as string
  await holder.waitForLine((line) => line === `held ${cut}`)
  holder.kill("SIGKILL")
  killedBySignal(await holder.exited)
  const before = waitState(db, lead)
  const script = path.join(gate, "resume.json")
  fs.writeFileSync(script, resumeScript)
  const flags = ["--db", db, "--dir", subagentsProject, "--script", script]
  const send = await spawnProbe("send", [lead, "-m", "recover", ...flags], platformName, cliMain, gate).exited
  const answer =
    cut === "waiting" && before.child !== undefined
      ? await spawnProbe("send", [before.child, "-m", "answer", ...flags], platformName, cliMain, gate).exited
      : undefined
  const seen = waitState(db, lead)
  const waiting = cut === "waiting"
  const stored = waiting
    ? { tool_status: "error", content: CLOSING.lost }
    : { tool_status: "success", content: "original answer" }
  // node:sqlite rows have no prototype, so the fields are compared one by one.
  const [result] = seen.results
  const exactResult =
    seen.results.length === 1 && result?.tool_status === stored.tool_status && result.content === stored.content
  const once = seen.delivered.length === 1 && seen.delivered[0]?.includes(waiting ? "later close" : "original answer")
  const exits = send.code === 0 && (answer === undefined || answer.code === 0)
  const passed =
    exits && before.waits === 1 && exactResult && once === true && seen.waits === 0 && seen.integrity === "ok"
  print({ round, cut, holder: holder.pid, lead, send, answer, waitsAtCut: before.waits, ...seen, passed })
  return passed
}

const copyCuts = ["copy", "immediate", "immediate-start"] as const
const copySource = "/notes/brief.bin"
const mibOption = () => {
  const given = option("mib") ?? "100"
  return /^[1-9]\d*$/u.test(given) ? Number(given) : fail("--mib takes a positive integer")
}

// Lane 10's cut copy: holds the create's transaction at the statement after its attachment copy, so the copied row is
// written and nothing of the create has committed.
const holdCopy = (): Statement.Transformer => {
  let copied = false
  return (statement) => {
    if (copied) {
      stayAlive()
      console.log("held copy")
      return Effect.never
    }
    copied = /^\s*insert\s+into\s+files\b[\s\S]*\bselect\b/iu.test(statement.compile()[0])
    return Effect.succeed(statement)
  }
}

// The counts a killed create must leave as they were, and the sha256 of the lead's source file.
const copyState = (db: string, lead: string) => {
  const sqlite = new DatabaseSync(db, { readOnly: true })
  try {
    const counts = sqlite
      .prepare(`SELECT (SELECT count(*) FROM threads) AS threads, (SELECT count(*) FROM subagents) AS registry,
        (SELECT count(*) FROM files) AS files, (SELECT count(*) FROM threads WHERE parent_id = ?) AS children,
        (SELECT integrity_check FROM pragma_integrity_check) AS integrity`)
      .get(lead) as { threads: number; registry: number; files: number; children: number; integrity: string }
    const hash = createHash("sha256")
    const chunks = sqlite.prepare(`SELECT c.data FROM files AS f JOIN file_chunks AS c ON c.content_id = f.content_id
      WHERE f.thread_id = ? AND f.path = ? ORDER BY c.idx`)
    for (const row of chunks.iterate(lead, copySource) as Iterable<{ data: Uint8Array }>) {
      hash.update(row.data)
    }
    return { ...counts, sha256: hash.digest("hex") }
  } finally {
    sqlite.close()
  }
}

// One lane 10 round: the holder writes the lead's file, reports what the database holds, and dies inside the copy.
const killMidCopy = async (db: string, round: number) => {
  const holder = spawnProbe("copy-hold", ["--db", db, "--cut", "copy", "--mib", String(mibOption())])
  const baseline = JSON.parse(await holder.waitForLine((line) => line.includes('"thread"')))
  await holder.waitForLine((line) => line === "held copy")
  holder.kill("SIGKILL")
  killedBySignal(await holder.exited)
  const after = copyState(db, baseline.thread)
  const passed =
    after.threads === baseline.threads &&
    after.registry === baseline.registry &&
    after.files === baseline.files &&
    after.children === 0 &&
    after.sha256 === baseline.sha256 &&
    after.integrity === "ok"
  print({ round, cut: "copy", holder: holder.pid, lead: baseline.thread, baseline, after, passed })
  return passed
}

// M3b-4b lane 10's immediate cuts: inside hub's creation transaction, at the statement after its first immediate
// registry row, or at the first start claim after the tree commits.
const holdSpawn = (cut: string): Statement.Transformer => {
  let inserted = false
  return (statement) => {
    const [text] = statement.compile()
    if (inserted && (cut === "immediate" || /^\s*update\s+["`]?threads["`]?\s+set\s+["`]?run_state\b/iu.test(text))) {
      stayAlive()
      console.log(`held ${cut}`)
      return Effect.never
    }
    if (/^\s*insert\s+into\s+["`]?subagents\b/iu.test(text)) {
      inserted = true
    }
    return Effect.succeed(statement)
  }
}

interface SpawnedChild {
  readonly id: string
  readonly initialized_at: number | null
  readonly session_turns: number
  readonly starts: string | null
  readonly queued: number
  readonly messages: number
}

// What a killed creation must leave, and the newest hub's descendants with their start evidence.
const spawnState = (db: string) => {
  const sqlite = new DatabaseSync(db, { readOnly: true })
  try {
    const counts = sqlite
      .prepare(`SELECT (SELECT count(*) FROM threads) AS threads, (SELECT count(*) FROM subagents) AS registry,
        (SELECT count(*) FROM thread_env) AS env, (SELECT integrity_check FROM pragma_integrity_check) AS integrity`)
      .get() as { threads: number; registry: number; env: number; integrity: string }
    const hub = (
      sqlite.prepare("SELECT id FROM threads WHERE agent_id = 'hub' ORDER BY rowid DESC LIMIT 1").get() as
        | { id: string }
        | undefined
    )?.id
    const children = sqlite
      .prepare(`WITH RECURSIVE tree(id) AS (SELECT id FROM threads WHERE parent_id = ?
          UNION ALL SELECT t.id FROM threads t JOIN tree ON t.parent_id = tree.id)
        SELECT t.id, t.initialized_at, t.session_turns, (SELECT value FROM kv WHERE thread_id = t.id AND key = 'starts')
          AS starts, (SELECT count(*) FROM queue WHERE thread_id = t.id) AS queued,
          (SELECT count(*) FROM messages WHERE thread_id = t.id) AS messages
        FROM tree JOIN threads t ON t.id = tree.id ORDER BY t.rowid`)
      .all(hub ?? null) as unknown as SpawnedChild[]
    return { ...counts, hub, children }
  } finally {
    sqlite.close()
  }
}

const startedOnce = (children: readonly SpawnedChild[]) =>
  children.length === 3 &&
  children.every(
    (child) =>
      child.starts === JSON.stringify([child.id]) &&
      child.initialized_at !== null &&
      child.session_turns === 0 &&
      child.queued === 0 &&
      child.messages === 0,
  )

// After a kill between commit and claim, two sends to hub each take the tree over. Ownership decision 7: each child
// runs after_thread_created once, and the second send finds nothing left to start.
const reopenSpawned = async (db: string, hub: string, gate: string) => {
  const script = path.join(gate, "quiet.json")
  fs.writeFileSync(script, JSON.stringify({ responses: [{ text: "quiet" }], repeat: true }))
  const flags = ["--db", db, "--dir", subagentsProject, "--script", script]
  const sends: (number | null)[] = []
  const once: boolean[] = []
  for (const message of ["take over", "reopen"]) {
    sends.push((await spawnProbe("send", [hub, "-m", message, ...flags], platformName, cliMain, gate).exited).code)
    once.push(startedOnce(spawnState(db).children))
  }
  return { sends, once }
}

// One M3b-4b lane 10 round: the holder creates hub, dies at the cut, and the database holds all of the tree or none.
const killMidSpawn = async (db: string, round: number, cut: string, gate: string) => {
  const holder = spawnProbe("copy-hold", ["--db", db, "--cut", cut])
  const baseline = JSON.parse(await holder.waitForLine((line) => line.includes('"threads"')))
  await holder.waitForLine((line) => line === `held ${cut}`)
  holder.kill("SIGKILL")
  killedBySignal(await holder.exited)
  const atCut = spawnState(db)
  if (cut === "immediate") {
    const passed =
      atCut.threads === baseline.threads &&
      atCut.registry === baseline.registry &&
      atCut.env === baseline.env &&
      atCut.integrity === "ok"
    print({ round, cut, holder: holder.pid, baseline, after: atCut, passed })
    return passed
  }
  const waiting =
    atCut.children.length === 3 &&
    atCut.children.every((child) => child.initialized_at === null && child.starts === null && child.queued === 0)
  const { sends, once } = atCut.hub === undefined ? { sends: [], once: [] } : await reopenSpawned(db, atCut.hub, gate)
  const { integrity } = spawnState(db)
  const passed = waiting && sends.length === 2 && sends.every((code) => code === 0) && once.every(Boolean)
  print({ round, cut, holder: holder.pid, hub: atCut.hub, waiting, sends, once, integrity, passed })
  return passed && integrity === "ok"
}

// The holder of the immediate cuts reports the counts before it creates hub.
const holdImmediate = (db: string, cut: string) =>
  Effect.runPromise(
    Effect.gen(function* () {
      print({ runtime: platformName, pid: process.pid, ...spawnState(db), children: undefined })
      yield* startThread("hub").pipe(Effect.provideService(Statement.CurrentTransformer, holdSpawn(cut)))
      fail(`hub's creation finished without reaching the ${cut} cut`)
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Registry.layer(subagentsProject),
          Layer.provideMerge(supervisorLayer(), Layer.provide(settingsStores(db), SqliteLive({ filename: db }))),
        ).pipe(Layer.provide(PlatformLive)),
      ),
    ),
  )

// The setEnv perf rule: a tree whose levels have these widths, all of agent hub_leaf, and a tenth as many terminated
// leaves under its root.
const benchTree = (widths: readonly number[]) =>
  Effect.gen(function* () {
    const threads = yield* ThreadStore
    const sql = yield* SqlClient
    const root = (yield* threads.createThread({ agentId: "hub_leaf" })).id
    let level = [root]
    for (const width of widths) {
      const next: string[] = []
      for (let i = 0; i < width; i++) {
        next.push((yield* threads.createThread({ agentId: "hub_leaf", parentId: level[i % level.length] ?? root })).id)
      }
      level = next
    }
    const live = widths.reduce((sum, width) => sum + width, 0)
    for (let i = 0; i < live / 10; i++) {
      const dead = (yield* threads.createThread({ agentId: "hub_leaf", parentId: root })).id
      yield* sql`UPDATE threads SET terminated_at = 1 WHERE id = ${dead}`
    }
    return { root, live }
  })

// One setEnv's whole transaction, from BEGIN IMMEDIATE through COMMIT, through the runtime's walk and its index.
const setEnvBench = (rounds: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient
    const trees = [yield* benchTree([2, 4, 4]), yield* benchTree([5, 25, 70])]
    for (const { root } of trees) {
      yield* setEnvInherited(root, "BENCH_WARM", "warm", "text", external)
    }
    const measured = new Map(trees.map(({ live }) => [live, [] as number[]]))
    for (let n = 0; n < rounds; n++) {
      for (const { root, live } of trees) {
        const start = performance.now()
        yield* setEnvInherited(root, `BENCH_${n}`, `value-${n}`, "text", external)
        measured.get(live)?.push(performance.now() - start)
      }
    }
    const written = new Map<number, number>()
    for (const { root, live } of trees) {
      const [row] = yield* sql<{ n: number }>`WITH RECURSIVE tree(id) AS (SELECT ${root}
          UNION ALL SELECT t.id FROM threads t JOIN tree ON t.parent_id = tree.id)
        SELECT count(*) AS n FROM thread_env WHERE name = 'BENCH_0' AND thread_id IN (SELECT id FROM tree)`
      written.set(live, row?.n ?? 0)
    }
    return { measured, written }
  })

// The perf metric: one crossing's whole transaction, from BEGIN IMMEDIATE through COMMIT, through the runtime's copy.
const copyBench = (rounds: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient
    const files = yield* FileStore
    const threads = yield* ThreadStore
    const parent = (yield* threads.createThread({ agentId: "copy-bench" })).id
    const child = (yield* threads.createThread({ agentId: "copy-bench", parentId: parent })).id
    const sizes = [1, 100] as const
    const hashes = new Map<number, string>()
    for (const mib of sizes) {
      const bytes = new Uint8Array(randomBytes(mib * MiB))
      yield* files.writeFile(
        parent,
        parseFilePath(`/bench/${mib}.bin`),
        bytes,
        "application/octet-stream",
        undefined,
        external,
      )
      hashes.set(mib, sha256(bytes))
    }
    const secrets = { values: new Set<string>(), names: new Set<string>() }
    const message: QueueMessageInput = { role: "user", content: "bench" }
    const copy = (mib: number) =>
      sql.withTransaction(
        Effect.flatMap(
          crossedMessage(sql, message, { source: parent, items: [`/bench/${mib}.bin`], secrets }),
          (write) => write(child),
        ),
      )
    const chunks = Effect.map(sql<{ n: number }>`SELECT count(*) AS n FROM file_chunks`, ([row]) => row?.n ?? 0)
    yield* copy(1)
    const before = yield* chunks
    const measured = new Map<number, number[]>(sizes.map((mib) => [mib, []]))
    const copies: { readonly mib: number; readonly path: string | undefined }[] = []
    for (let n = 0; n < rounds; n++) {
      for (const mib of sizes) {
        const start = performance.now()
        const crossed = yield* copy(mib)
        measured.get(mib)?.push(performance.now() - start)
        const copied = crossed.attachments?.[0]
        copies.push({ mib, path: copied && "path" in copied ? copied.path : undefined })
      }
    }
    // Read back after the timed rounds, so a 100 MiB read does not run between two timed copies.
    const sameBytes = new Map<number, boolean>()
    for (const { mib, path } of copies) {
      const bytes = path === undefined ? null : yield* files.readFile(child, parseFilePath(path), external)
      sameBytes.set(mib, (sameBytes.get(mib) ?? true) && bytes !== null && sha256(bytes) === hashes.get(mib))
    }
    return { measured, before, after: yield* chunks, sameBytes }
  })

const commands: Record<string, () => Promise<void>> = {
  read: async () => {
    const messages = await withStore(required("db"), readThread(required("thread")))
    print({ runtime: platformName, pid: process.pid, thread: required("thread"), messages })
  },

  write: async () => {
    const db = required("db")
    const written = await withStore(
      db,
      Effect.gen(function* () {
        const store = yield* ThreadStore
        const thread = yield* store.createThread({ agentId: `written-by-${platformName}` })
        const messages = yield* appendMessages(thread.id, [
          { role: "user", content: `hello from ${platformName}` },
          {
            role: "assistant",
            content: null,
            tool_calls: toolCalls("lookup", "call-1"),
            reasoning_content: "look it up",
          },
          { role: "tool", content: "42", name: "lookup", tool_call_id: "call-1", tool_status: "success" },
        ])
        return { thread: thread.id, messages }
      }),
    )
    print({ runtime: platformName, pid: process.pid, ...written })
  },

  roundtrip: async () => {
    const db = required("db")
    const written = await withStore(
      db,
      Effect.gen(function* () {
        const store = yield* ThreadStore
        const thread = yield* store.createThread({ agentId: "roundtrip" })
        yield* appendMessages(thread.id, [{ role: "user", content: "What is 6 times 7?" }])
        yield* appendMessages(thread.id, [
          { role: "assistant", content: null, tool_calls: toolCalls("multiply", "call-1") },
          { role: "tool", content: "42", name: "multiply", tool_call_id: "call-1", tool_status: "success" },
        ])
        return { thread: thread.id, messages: yield* readThread(thread.id) }
      }),
    )
    print({ runtime: platformName, pid: process.pid, ...written })
    const second = await runProbe("read", ["--db", db, "--thread", written.thread])
    print(second.output)
    print({
      secondProcessPid: second.pid,
      sameRecordsInSameOrder: isDeepStrictEqual(second.output.messages, written.messages),
    })
  },

  append: async () => {
    const [message] = await withStore(
      required("db"),
      appendMessages(required("thread"), [{ role: "user", content: option("content") ?? "appended" }]),
    )
    print({ runtime: platformName, pid: process.pid, appended: message })
    if (has("hold")) {
      stayAlive()
    }
  },

  "kill-after-append": async () => {
    const db = required("db")
    const thread = await createThread(db)
    const child = spawnProbe("append", ["--db", db, "--thread", thread.id, "--content", "survives SIGKILL", "--hold"])
    const appended = JSON.parse(await child.waitForLine((line) => line.includes('"appended"'))).appended as Message
    child.kill("SIGKILL")
    const exit = await child.exited
    print({ child: child.pid, printed: "appended", appendedId: appended.id, exit })
    killedBySignal(exit)
    const after = await runProbe("read", ["--db", db, "--thread", thread.id])
    print({
      reader: after.pid,
      messageIds: after.output.messages.map((m: Message) => m.id),
      present: after.output.messages.some((m: Message) => isDeepStrictEqual(m, appended)),
    })
  },

  step: async () => {
    const db = required("db")
    const threadId = required("thread")
    await withStore(
      db,
      Effect.gen(function* () {
        const store = yield* ThreadStore
        const oneStep = (step: number, hold: boolean) =>
          store.transaction(
            Effect.gen(function* () {
              const [assistant, ...results] = stepRecords(step)
              yield* appendMessages(threadId, assistant === undefined ? [] : [assistant])
              yield* appendMessages(threadId, results)
              if (hold) {
                stayAlive()
                print({ runtime: platformName, pid: process.pid, insideTransaction: true, written: 3, step })
                return yield* Effect.never
              }
            }),
          )
        if (has("loop")) {
          for (let step = 1; ; step++) {
            yield* oneStep(step, false)
            if (step === 1) {
              print({ runtime: platformName, pid: process.pid, looping: true })
            }
          }
        }
        yield* oneStep(1, has("hold"))
        print({ runtime: platformName, pid: process.pid, committed: 1 })
      }),
    )
  },

  "kill-mid-transaction": async () => {
    const db = required("db")
    const rounds = roundsOption(0)
    const thread = await createThread(db)
    const child = spawnProbe("step", ["--db", db, "--thread", thread.id, "--hold"])
    await child.waitForLine((line) => line.includes('"insideTransaction"'))
    child.kill("SIGKILL")
    const exit = await child.exited
    const after = await runProbe("read", ["--db", db, "--thread", thread.id])
    const found = after.output.messages.length
    print({ child: child.pid, killedInside: "a transaction that wrote 3 records", exit, recordsFound: found })
    killedBySignal(exit)
    const randomRounds = []
    for (let n = 0; n < rounds; n++) {
      const looped = await createThread(db)
      const looping = spawnProbe("step", ["--db", db, "--thread", looped.id, "--loop"])
      await looping.waitForLine((line) => line.includes('"looping"'))
      await sleep(Math.floor(Math.random() * 200))
      looping.kill("SIGKILL")
      killedBySignal(await looping.exited)
      const read = await runProbe("read", ["--db", db, "--thread", looped.id])
      const perStep = new Map<number, number>()
      for (const m of read.output.messages as Message[]) {
        const step = Number(m.metadata?.step)
        perStep.set(step, (perStep.get(step) ?? 0) + 1)
      }
      randomRounds.push({
        steps: perStep.size,
        incompleteSteps: [...perStep.values()].filter((count) => count !== 3).length,
      })
    }
    print({
      allOrNone: found === 0 || found === 3,
      ...(rounds > 0
        ? {
            randomKillRounds: rounds,
            committedSteps: randomRounds.reduce((sum, r) => sum + r.steps, 0),
            incompleteSteps: randomRounds.reduce((sum, r) => sum + r.incompleteSteps, 0),
          }
        : {}),
    })
  },

  "kv-write": async () => {
    const result = await withStore(
      required("db"),
      Effect.gen(function* () {
        const store = yield* ThreadStore
        const thread = yield* store.createThread({ agentId: "kv" })
        const value = { theme: "dark", locale: "en-US" }
        yield* store.setValue(thread.id, "preferences", value, external)
        return { thread: thread.id, key: "preferences", value }
      }),
    )
    print({ runtime: platformName, pid: process.pid, ...result })
  },

  "kv-roundtrip": async () => {
    const result = await withStore(
      required("db"),
      Effect.gen(function* () {
        const store = yield* ThreadStore
        const thread = yield* store.createThread({ agentId: "kv" })
        const value = { theme: "dark", locale: "en-US", recent: [1, 2, 3], nested: { on: true, none: null } }
        yield* store.setValue(thread.id, "preferences", value, external)
        const first = yield* store.getValue(thread.id, "preferences")
        yield* store.setValue(thread.id, "preferences", null, external)
        const second = yield* store.getValue(thread.id, "preferences")
        return { thread: thread.id, set: value, firstRead: first, secondRead: second }
      }),
    )
    print({ ...result, firstEqualsSet: isDeepStrictEqual(result.firstRead, result.set) })
  },

  "kv-isolation": async () => {
    const result = await withStore(
      required("db"),
      Effect.gen(function* () {
        const store = yield* ThreadStore
        const parent = yield* store.createThread({ agentId: "parent" })
        const child = yield* store.createThread({ agentId: "child", parentId: parent.id })
        const sibling = yield* store.createThread({ agentId: "sibling", parentId: parent.id })
        const threads = { parent, child, sibling }
        for (const [name, thread] of Object.entries(threads)) {
          yield* store.setValue(thread.id, "shared_key", `${name} value`, external)
        }
        const reads: Record<string, unknown> = {}
        for (const [name, thread] of Object.entries(threads)) {
          reads[name] = yield* store.getValue(thread.id, "shared_key")
        }
        return { threads: Object.fromEntries(Object.entries(threads).map(([k, t]) => [k, t.id])), reads }
      }),
    )
    print({ ...result, eachReadsOwn: Object.entries(result.reads).every(([name, value]) => value === `${name} value`) })
  },

  "kv-non-json": async () => {
    const result = await withStore(
      required("db"),
      Effect.gen(function* () {
        const store = yield* ThreadStore
        const sql = yield* SqlClient
        const thread = yield* store.createThread({ agentId: "kv" })
        const error = yield* Effect.flip(store.setValue(thread.id, "big_number", 12_345_678_901_234_567_890n, external))
        const rows = yield* sql<{
          n: number
        }>`SELECT count(*) AS n FROM kv WHERE thread_id = ${thread.id} AND key = 'big_number'`
        return {
          thread: thread.id,
          error: { tag: error._tag, message: error.message },
          kvRowsForKey: rows[0]?.n,
          getValue: yield* store.getValue(thread.id, "big_number"),
        }
      }),
    )
    print(result)
  },

  enqueue: async () => {
    const claim = newClaim()
    const count = Number(option("count") ?? 100)
    const result = await withStore(
      required("db"),
      Effect.gen(function* () {
        const store = yield* ThreadStore
        const thread = yield* store.createThread({ agentId: "queue" })
        const labels: string[] = []
        for (let n = 0; n < count; n++) {
          if (n % 3 === 2) {
            yield* admitEntry(thread.id, { kind: "tool", toolName: "lookup", args: { n } }, claim)
            labels.push(`tool:${n}`)
          } else {
            yield* admitEntry(thread.id, { kind: "message", message: { role: "user", content: `message ${n}` } }, claim)
            labels.push(`message:${n}`)
          }
        }
        return { thread: thread.id, enqueued: labels }
      }),
    )
    print({ runtime: platformName, pid: process.pid, ...result })
  },

  dequeue: async () => {
    const claim = newClaim()
    const taken = await withStore(
      required("db"),
      RunStore.use((store) =>
        Effect.gen(function* () {
          const threadId = required("thread")
          yield* store.recoverLost(threadId)
          if (!tookThread(yield* store.claim(threadId, claim))) {
            return []
          }
          const taken = yield* drainEntries(threadId, claim.flowId)
          yield* settleRun(threadId, claim, { state: "idle", reason: "awaiting_human" })
          return taken
        }),
      ),
    )
    const dequeued = taken.map((entry) =>
      entry.kind === "tool" ? `tool:${entry.args.n}` : `message:${entry.message.content.replace("message ", "")}`,
    )
    print({ runtime: platformName, pid: process.pid, dequeued })
  },

  "queue-fifo": async () => {
    const db = required("db")
    const writer = await runProbe("enqueue", ["--db", db, "--count", "100"])
    const reader = await runProbe("dequeue", ["--db", db, "--thread", writer.output.thread])
    print(writer.output)
    print(reader.output)
    print({
      enqueuedBy: writer.pid,
      dequeuedBy: reader.pid,
      count: reader.output.dequeued.length,
      dequeueOrderEqualsEnqueueOrder: isDeepStrictEqual(reader.output.dequeued, writer.output.enqueued),
    })
  },

  "status-since": async () => {
    const claim = newClaim()
    const result = await withStore(
      required("db"),
      Effect.gen(function* () {
        const store = yield* ThreadStore
        const thread = yield* store.createThread({ agentId: "status" })
        const initial = (yield* store.getThread(thread.id)).status
        yield* startRun(thread.id, claim)
        const first = yield* settleRun(thread.id, claim, { state: "idle", reason: "stop_on_response" })
        yield* Effect.sleep("5 millis")
        const second = yield* settleRun(thread.id, claim, { state: "idle", reason: "stop_on_response" })
        yield* Effect.sleep("5 millis")
        yield* startRun(thread.id, claim)
        const third = yield* settleRun(thread.id, claim, { state: "idle", reason: "stop_tool" })
        return { thread: thread.id, initial, first, second, third }
      }),
    )
    print({
      ...result,
      sinceUnchangedAfterSecond: result.second.since === result.first.since,
      sinceChangedAfterThird: result.third.since !== result.second.since,
    })
  },

  "silent-reads": async () => {
    const result = await withStore(
      required("db"),
      Effect.gen(function* () {
        const threadStore = yield* ThreadStore
        const messageStore = yield* MessageStore
        const thread = yield* threadStore.createThread({ agentId: "silent" })
        yield* appendMessages(thread.id, [{ role: "user", content: "visible" }])
        yield* appendMessages(thread.id, [{ role: "user", content: "silent", silent: true }])
        const ordinary = yield* messageStore.getMessages(thread.id)
        const all = yield* messageStore.getMessages(thread.id, { includeSilent: true })
        return {
          thread: thread.id,
          defaultRead: ordinary.messages.map((m) => m.content),
          includeSilentRead: all.messages.map((m) => m.content),
        }
      }),
    )
    print({ ...result, defaultCount: result.defaultRead.length, includeSilentCount: result.includeSilentRead.length })
  },

  "cross-runtime": async () => {
    const db = required("db")
    const results = []
    for (const [writer, reader] of [
      ["node", "bun"],
      ["bun", "node"],
    ] as const) {
      const written = await runProbe("write", ["--db", db], writer)
      const read = await runProbe("read", ["--db", db, "--thread", written.output.thread], reader)
      print(written.output)
      print(read.output)
      results.push({
        writer: written.output.runtime,
        reader: read.output.runtime,
        thread: written.output.thread,
        readerSawWriterRecords: isDeepStrictEqual(read.output.messages, written.output.messages),
      })
    }
    print({ results })
  },

  bench: async () => {
    const appends = Number(option("appends") ?? 2000)
    const reads = Number(option("reads") ?? 50)
    const result = await withStore(
      required("db"),
      Effect.gen(function* () {
        const threadStore = yield* ThreadStore
        const messageStore = yield* MessageStore
        const sql = yield* SqlClient
        const [info] = yield* sql<{ version: string; journal: string; synchronous: number }>`
          SELECT sqlite_version() AS version,
            (SELECT journal_mode FROM pragma_journal_mode) AS journal,
            (SELECT synchronous FROM pragma_synchronous) AS synchronous`
        const thread = yield* threadStore.createThread({ agentId: "bench" })
        const appendMs: number[] = []
        for (let n = 0; n < appends; n++) {
          const message: NewMessage = { role: n % 2 === 0 ? "user" : "assistant", content: `message ${n} `.repeat(8) }
          const start = performance.now()
          yield* appendMessages(thread.id, [message])
          appendMs.push(performance.now() - start)
        }
        const readMs: number[] = []
        let returned = 0
        for (let n = 0; n < reads; n++) {
          const start = performance.now()
          const page = yield* messageStore.getMessages(thread.id, { limit: 1000, order: "asc" })
          readMs.push(performance.now() - start)
          returned = page.messages.length
        }
        const [stored] = yield* sql<{ n: number }>`SELECT count(*) AS n FROM messages WHERE thread_id = ${thread.id}`
        return {
          runtime: platformName,
          runtimeVersion: process.versions.bun ?? process.versions.node,
          sqliteVersion: info?.version,
          journalMode: info?.journal,
          synchronous: info?.synchronous,
          appends,
          rowsStored: stored?.n,
          appendMedianMs: round(median(appendMs)),
          appendP95Ms: round(quantile(appendMs, 0.95)),
          reads,
          messagesPerRead: returned,
          read1000MedianMs: round(median(readMs)),
          read1000P95Ms: round(quantile(readMs, 0.95)),
        }
      }),
    )
    print(result)
  },

  "bench-interleaved": async () => {
    const rounds = roundsOption(10)
    const dir = option("dir") ?? fs.mkdtempSync(path.join(os.tmpdir(), "spindle-bench-"))
    const flags = ["--appends", option("appends") ?? "2000", "--reads", option("reads") ?? "50"]
    const results: Record<"node" | "bun", { appendMedianMs: number; read1000MedianMs: number }[]> = {
      node: [],
      bun: [],
    }
    for (let n = 0; n < rounds; n++) {
      const order = n % 2 === 0 ? (["node", "bun"] as const) : (["bun", "node"] as const)
      for (const runtime of order) {
        const run = await runProbe("bench", ["--db", path.join(dir, `${runtime}-${n}.db`), ...flags], runtime)
        print({ round: n + 1, ...run.output })
        results[runtime].push(run.output)
      }
    }
    const summary = (runs: (typeof results)["node"]) => ({
      rounds: runs.length,
      appendMedianMs: round(median(runs.map((r) => r.appendMedianMs))),
      appendRangeMs: [
        round(Math.min(...runs.map((r) => r.appendMedianMs))),
        round(Math.max(...runs.map((r) => r.appendMedianMs))),
      ],
      read1000MedianMs: round(median(runs.map((r) => r.read1000MedianMs))),
      read1000RangeMs: [
        round(Math.min(...runs.map((r) => r.read1000MedianMs))),
        round(Math.max(...runs.map((r) => r.read1000MedianMs))),
      ],
    })
    print({ dir, node: summary(results.node), bun: summary(results.bun) })
  },

  "files-write": async () => {
    const written = await withStore(required("db"), writeProbeFiles)
    print({ runtime: platformName, pid: process.pid, ...written })
  },

  "files-read": async () => {
    const files = await withStore(required("db"), readProbeFiles(required("thread")))
    print({ runtime: platformName, pid: process.pid, thread: required("thread"), files })
  },

  "files-roundtrip": async () => {
    const result = await filesAcross(required("db"), platformName, platformName)
    print({
      writerPid: result.writerPid,
      readerPid: result.readerPid,
      everyReaderSha256EqualsWriter: result.files.every((file) => file.equalBytes),
      everyRecordEqual: result.files.every((file) => file.equalRecord),
    })
  },

  "files-cross-runtime": async () => {
    const db = required("db")
    const results = []
    for (const [writer, reader] of [
      ["node", "bun"],
      ["bun", "node"],
    ] as const) {
      const result = await filesAcross(db, writer, reader)
      results.push({
        writer,
        reader,
        equalBytes: result.files.every((file) => file.equalBytes),
        equalRecords: result.files.every((file) => file.equalRecord),
      })
    }
    print({ results })
  },

  "files-hold": async () => {
    const threadId = required("thread")
    const bytes = new Uint8Array(randomBytes(100 * MiB))
    await withStore(
      required("db"),
      Effect.gen(function* () {
        // The mutation that files-kill-mid-write --corrupt-seed runs: a committed change to data that was there before.
        if (has("corrupt-seed")) {
          const sql = yield* SqlClient
          const deleted = yield* sql`DELETE FROM file_chunks
            WHERE rowid = (SELECT min(rowid) FROM file_chunks) RETURNING content_id`
          if (deleted.length === 0) {
            fail("--corrupt-seed found no chunk to delete")
          }
        }
        yield* FileStore.use((files) =>
          files.writeFile(
            threadId,
            parseFilePath("/killed/large.bin"),
            bytes,
            "application/octet-stream",
            undefined,
            external,
          ),
        ).pipe(Effect.provideService(Statement.CurrentTransformer, holdAfterChunks(Number(required("after")))))
      }),
    )
  },

  "files-count": async () => {
    const threadId = required("thread")
    const snapshot = await withStore(
      required("db"),
      Effect.gen(function* () {
        const sql = yield* SqlClient
        const [counts] = yield* sql<{
          threadFiles: number
          files: number
          chunks: number
          orphanChunks: number
          integrity: string
        }>`SELECT
            (SELECT count(*) FROM files WHERE thread_id = ${threadId}) AS threadFiles,
            (SELECT count(*) FROM files) AS files,
            (SELECT count(*) FROM file_chunks) AS chunks,
            (SELECT count(*) FROM file_chunks AS c WHERE NOT EXISTS
              (SELECT 1 FROM files AS f WHERE f.content_id = c.content_id)) AS orphanChunks,
            (SELECT integrity_check FROM pragma_integrity_check) AS integrity`
        return { ...counts, sha256: yield* fileHashes }
      }),
    )
    print({ runtime: platformName, pid: process.pid, thread: threadId, ...snapshot })
  },

  "files-kill-mid-write": async () => {
    const db = required("db")
    const rounds = roundsOption(1)
    // Hidden: --corrupt-seed makes each killed child delete one existing chunk first, so the lane must report failure.
    const corrupt = has("corrupt-seed") ? ["--corrupt-seed"] : []
    const results = []
    for (let n = 0; n < rounds; n++) {
      const thread = await createThread(db)
      // The database may already hold valid files. The killed write must leave every one of them as it was.
      const before = (await runProbe("files-count", ["--db", db, "--thread", thread.id])).output
      // A 100 MiB file has 100 chunks. The first round kills after 50, later rounds after a random count.
      const after = n === 0 ? 50 : 1 + Math.floor(Math.random() * 99)
      const flags = ["--db", db, "--thread", thread.id, "--after", String(after), ...corrupt]
      const child = spawnProbe("files-hold", flags)
      await child.waitForLine((line) => line.includes('"insideTransaction"'))
      child.kill("SIGKILL")
      const exit = await child.exited
      killedBySignal(exit)
      const read = await runProbe("files-count", ["--db", db, "--thread", thread.id])
      const { threadFiles, files, chunks, orphanChunks, integrity, sha256: hashes } = read.output
      const changedFiles = Object.keys(before.sha256).filter((key) => hashes[key] !== before.sha256[key])
      const unchanged =
        threadFiles === 0 &&
        files === before.files &&
        chunks === before.chunks &&
        orphanChunks === 0 &&
        integrity === "ok" &&
        changedFiles.length === 0
      print({
        round: n + 1,
        child: child.pid,
        killedAfterChunks: after,
        exit,
        reader: read.pid,
        threadFiles,
        filesBefore: before.files,
        files,
        chunksBefore: before.chunks,
        chunks,
        orphanChunks,
        integrity,
        changedFiles,
        unchanged,
      })
      results.push(unchanged)
    }
    print({ rounds, everyRoundLeftDatabaseUnchanged: results.every(Boolean) })
  },

  // Runs the files fixture's new_attachment tool with a 100 MiB attachment and holds the result's transaction open at
  // the cut point, after some chunks or just before the message insert, so the parent can kill the run there.
  "result-hold": async () => {
    process.env.SPINDLE_ATTACHMENT_MIB = "100"
    const script = fs.readFileSync(path.join(filesProject, "scripts/new_attachment.json"), "utf8")
    const stores = Layer.provide(settingsStores(required("db")), SqliteLive({ filename: required("db") }))
    // Server rule 23: a local provider is this process's, so every run it claims in the tree uses it.
    const provider = scripted(script)
    await Effect.runPromise(
      Effect.gen(function* () {
        const thread = yield* startThread("assistant")
        print({ runtime: platformName, pid: process.pid, thread: thread.id })
        // Hidden: --precommit-file commits a file of the attachment's size in its own transaction before the result's
        // transaction opens, as a wrong implementation would, so the lane must report failure.
        if (has("precommit-file")) {
          yield* FileStore.use((files) =>
            files.writeFile(
              thread.id,
              parseFilePath(`/attachments/${crypto.randomUUID()}`),
              new Uint8Array(randomBytes(100 * MiB)),
              "image/png",
              undefined,
              external,
            ),
          )
        }
        const cut = required("cut")
        const hold = cut === "insert" ? holdBeforeResultInsert() : holdAfterChunks(Number(required("after")))
        yield* sendMessage(thread.id, "go").pipe(Effect.provideService(Statement.CurrentTransformer, hold))
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            Registry.layer(filesProject),
            Layer.provideMerge(
              supervisorLayer({ provider }),
              has("separate-file-commit") ? Layer.provideMerge(separateFileCommit, stores) : stores,
            ),
          ).pipe(Layer.provide(PlatformLive)),
        ),
      ),
    )
  },

  // Sends to a lead whose script creates a researcher, and holds the create at the cut until the parent kills it.
  "create-hold": async () => {
    const cut = required("cut")
    const script = fs.readFileSync(subagentScript("01-spawn.json"), "utf8")
    const stores = Layer.provide(settingsStores(required("db")), SqliteLive({ filename: required("db") }))
    // Server rule 23: a local provider is this process's, so every run it claims in the tree uses it.
    const provider = scripted(script)
    await Effect.runPromise(
      Effect.gen(function* () {
        const lead = option("thread") ?? (yield* startThread("lead")).id
        print({ runtime: platformName, pid: process.pid, thread: lead })
        // The child runs beside the lead, so the probe waits for the lead's subtree, not only for the lead.
        yield* Effect.andThen(
          sendMessage(lead, "create"),
          ThreadSupervisor.use((supervisor) => supervisor.awaitQuiet(lead)),
        ).pipe(Effect.provideService(Statement.CurrentTransformer, holdCreate(cut)))
        fail(`the create finished without reaching the ${cut} cut`)
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            Registry.layer(subagentsProject),
            Layer.provideMerge(supervisorLayer({ provider }), stores),
          ).pipe(Layer.provide(PlatformLive)),
        ),
      ),
    )
  },

  "close-hold": async () => {
    const cut = required("cut")
    if (!closeCuts.some((known) => known === cut)) {
      fail(`--cut takes ${closeCuts.join(", ")}`)
    }
    const db = required("db")
    const script = fs.readFileSync(subagentScript("m3b2-10-kill-mid-close.json"), "utf8")
    const stores = Layer.provide(settingsStores(db), SqliteLive({ filename: db }))
    // Server rule 23: a local provider is this process's, so every run it claims in the tree uses it.
    const provider = scripted(script)
    await Effect.runPromise(
      Effect.gen(function* () {
        const lead = option("thread") ?? (yield* startThread("lead")).id
        print({ runtime: platformName, pid: process.pid, thread: lead })
        // The lead parks in its hold, so the probe waits for the lead's subtree, where the finisher closes.
        yield* Effect.andThen(
          sendMessage(lead, "close"),
          ThreadSupervisor.use((supervisor) => supervisor.awaitQuiet(lead)),
        ).pipe(Effect.provideService(Statement.CurrentTransformer, holdClose(db, cut)))
        fail(`the close finished without reaching the ${cut} cut`)
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            Registry.layer(subagentsProject),
            Layer.provideMerge(supervisorLayer({ provider }), stores),
          ).pipe(Layer.provide(PlatformLive)),
        ),
      ),
    )
  },

  "subagent-kill-mid-close": async () => {
    // Fix round 2: each round runs in its own directory, so a relative path is resolved against the caller's first.
    const db = path.resolve(required("db"))
    const rounds = roundsOption(1)
    const fixed = option("cut")
    if (fixed !== undefined && !closeCuts.some((cut) => cut === fixed)) {
      fail(`--cut takes ${closeCuts.join(", ")}`)
    }
    const results = []
    // Review finding 2: each round's fixture writes go to its own directory under the lane's scratch directory.
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "spindle-kill-mid-close-"))
    try {
      for (let round = 1; round <= rounds; round++) {
        const gate = path.join(scratch, `round-${round}`)
        fs.mkdirSync(gate)
        const cut = fixed ?? closeCuts[(round - 1) % closeCuts.length] ?? "in-settlement"
        results.push(await killMidClose(db, round, cut, gate))
      }
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true })
    }
    print({ rounds, everyRoundPassed: results.every(Boolean) })
    if (!results.every(Boolean)) {
      process.exitCode = 1
    }
  },

  "wait-hold": async () => {
    const cut = required("cut")
    if (!waitCuts.some((known) => known === cut)) {
      fail(`--cut takes ${waitCuts.join(", ")}`)
    }
    const db = required("db")
    const stores = Layer.provideMerge(settingsStores(db), SqliteLive({ filename: db }))
    // Server rule 23: a local provider is this process's, so every run it claims in the tree uses it.
    const provider = scripted(waitScript(cut))
    await Effect.runPromise(
      Effect.gen(function* () {
        const lead = (yield* startThread("lead")).id
        print({ runtime: platformName, pid: process.pid, thread: lead })
        const send = sendMessage(lead, "wait")
        if (cut === "answered") {
          yield* send.pipe(Effect.provideService(Statement.CurrentTransformer, holdWaitResult()))
          return fail("the call stored its result without reaching the answered cut")
        }
        // The lead observes its wait while the approver awaits a human, which is the waiting cut.
        yield* Effect.forkChild(send)
        const parked = SqlClient.use(
          (sql) => sql`SELECT 1 FROM subagent_waits w JOIN threads t ON t.id = w.child
          WHERE t.parent_id = ${lead} AND t.session_due = 'b' AND w.session_id = t.session_id`,
        )
        while ((yield* parked).length === 0) {
          yield* Effect.sleep("20 millis")
        }
        stayAlive()
        console.log("held waiting")
        return yield* Effect.never
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            Registry.layer(subagentsProject),
            Layer.provideMerge(supervisorLayer({ provider }), stores),
          ).pipe(Layer.provide(PlatformLive)),
        ),
      ),
    )
  },

  "subagent-kill-mid-wait": async () => {
    const db = path.resolve(required("db"))
    const rounds = roundsOption(1)
    const fixed = option("cut")
    if (fixed !== undefined && !waitCuts.some((cut) => cut === fixed)) {
      fail(`--cut takes ${waitCuts.join(", ")}`)
    }
    const results = []
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "spindle-kill-mid-wait-"))
    try {
      for (let round = 1; round <= rounds; round++) {
        const gate = path.join(scratch, `round-${round}`)
        fs.mkdirSync(gate)
        results.push(await killMidWait(db, round, fixed ?? waitCuts[(round - 1) % waitCuts.length] ?? "waiting", gate))
      }
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true })
    }
    print({ rounds, everyRoundPassed: results.every(Boolean) })
    if (!results.every(Boolean)) {
      process.exitCode = 1
    }
  },

  "subagent-kill-mid-create": async () => {
    const db = required("db")
    const rounds = roundsOption(1)
    const fixed = option("cut")
    if (fixed !== undefined && !createCuts.some((cut) => cut === fixed)) {
      fail(`--cut takes ${createCuts.join(", ")}`)
    }
    const results = []
    for (let round = 1; round <= rounds; round++) {
      results.push(
        await killMidCreate(db, round, fixed ?? createCuts[(round - 1) % createCuts.length] ?? "after-claim"),
      )
    }
    print({ rounds, everyRoundPassed: results.every(Boolean) })
    if (!results.every(Boolean)) {
      process.exitCode = 1
    }
  },

  "files-kill-mid-result": async () => {
    const db = required("db")
    const rounds = roundsOption(1)
    const mutations = ["precommit-file", "separate-file-commit"].filter(has).map((name) => `--${name}`)
    const results = []
    for (let round = 1; round <= rounds; round++) {
      for (const cut of ["chunks", "insert"] as const) {
        results.push(await killMidResult(db, round, cut, mutations))
      }
    }
    print({ rounds, kills: results.length, everyRoundLeftNoResultAndNoFile: results.every(Boolean) })
    if (!results.every(Boolean)) {
      process.exitCode = 1
    }
  },

  "files-fence": async () => {
    const first = newClaim()
    const second = newClaim()
    const result = await withStore(
      required("db"),
      Effect.gen(function* () {
        const files = yield* FileStore
        const thread = yield* ThreadStore.use((store) => store.createThread({ agentId: "fence" }))
        yield* startRun(thread.id, first)
        const stale: WriteOrigin = { kind: "flow", flowId: first.flowId }
        const kept = yield* files.writeFile(
          thread.id,
          parseFilePath("/kept.txt"),
          Uint8Array.of(1),
          "text/plain",
          undefined,
          stale,
        )
        // Another holder takes the thread over, as `spindle recover --force` and a new claim do.
        yield* RunStore.use((store) => store.recoverThread(thread.id, true))
        yield* startRun(thread.id, second)
        const before = yield* fileRows(thread.id)
        const attempts = []
        for (const [operation, write] of [
          [
            "writeFile new",
            files.writeFile(thread.id, parseFilePath("/stale.txt"), Uint8Array.of(2), "text/plain", undefined, stale),
          ],
          [
            "writeFile replace",
            files.writeFile(thread.id, parseFilePath("/kept.txt"), Uint8Array.of(3), "text/plain", undefined, stale),
          ],
          ["unlinkFile", files.unlinkFile(thread.id, parseFilePath("/kept.txt"), stale)],
          ["moveFile", files.moveFile(thread.id, parseFilePath("/kept.txt"), parseFilePath("/moved.txt"), stale)],
          ["mkdirFile", files.mkdirFile(thread.id, parseFilePath("/dir"), stale)],
        ] as const) {
          const error = yield* Effect.flip(write as Effect.Effect<unknown, { _tag: string; message: string }>)
          attempts.push({ operation, tag: error._tag, message: error.message })
        }
        const after = yield* fileRows(thread.id)
        return { thread: thread.id, firstFlow: first.flowId, secondFlow: second.flowId, kept, attempts, before, after }
      }),
    )
    for (const attempt of result.attempts) {
      print({ thread: result.thread, staleFlow: result.firstFlow, ...attempt })
    }
    print({
      thread: result.thread,
      everyWriteFlowEnded: result.attempts.every((attempt) => attempt.tag === "FlowEnded"),
      rowsUnchanged: isDeepStrictEqual(result.before, result.after),
      rows: result.after,
    })
  },

  "copy-hold": async () => {
    const cut = required("cut")
    if (!copyCuts.some((known) => known === cut)) {
      fail(`--cut takes ${copyCuts.join(", ")}`)
    }
    if (cut !== "copy") {
      return holdImmediate(required("db"), cut)
    }
    const mib = mibOption()
    const script = JSON.stringify({
      responses: [{ text: "Lead settled." }],
      repeat: true,
      byModel: {
        lead: {
          responses: [
            {
              toolCalls: [
                {
                  name: "subagent_create",
                  arguments: { agent: "researcher", name: "copy", arguments: { topic: "copy", files: [copySource] } },
                },
              ],
            },
          ],
        },
      },
    })
    const db = required("db")
    const stores = Layer.provide(settingsStores(db), SqliteLive({ filename: db }))
    // Server rule 23: a local provider is this process's, so every run it claims in the tree uses it.
    const provider = scripted(script)
    await Effect.runPromise(
      Effect.gen(function* () {
        const lead = (yield* startThread("lead")).id
        const bytes = new Uint8Array(randomBytes(mib * MiB))
        yield* FileStore.use((store) =>
          store.writeFile(lead, parseFilePath(copySource), bytes, "application/octet-stream", undefined, external),
        )
        print({ runtime: platformName, pid: process.pid, thread: lead, ...copyState(db, lead) })
        yield* sendMessage(lead, "copy").pipe(Effect.provideService(Statement.CurrentTransformer, holdCopy()))
        fail("the create finished without reaching the copy cut")
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            Registry.layer(subagentsProject),
            Layer.provideMerge(supervisorLayer({ provider }), stores),
          ).pipe(Layer.provide(PlatformLive)),
        ),
      ),
    )
  },
  "subagent-kill-mid-copy": async () => {
    const db = path.resolve(required("db"))
    const rounds = roundsOption(1)
    const fixed = option("cut")
    if (fixed !== undefined && !copyCuts.some((cut) => cut === fixed)) {
      fail(`--cut takes ${copyCuts.join(", ")}`)
    }
    const results = []
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "spindle-kill-mid-copy-"))
    try {
      for (let round = 1; round <= rounds; round++) {
        const cut = fixed ?? copyCuts[(round - 1) % copyCuts.length] ?? "copy"
        const gate = path.join(scratch, `round-${round}`)
        fs.mkdirSync(gate)
        results.push(cut === "copy" ? await killMidCopy(db, round) : await killMidSpawn(db, round, cut, gate))
      }
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true })
    }
    print({ rounds, everyRoundPassed: results.every(Boolean) })
    if (!results.every(Boolean)) {
      process.exitCode = 1
    }
  },
  "copy-bench": async () => {
    const rounds = roundsOption(5)
    const { measured, before, after, sameBytes } = await withStore(required("db"), copyBench(rounds))
    for (const [mib, times] of measured) {
      print({
        runtime: platformName,
        runtimeVersion: process.versions.bun ?? process.versions.node,
        mib,
        rounds,
        medianMs: round(median(times)),
        minMs: round(Math.min(...times)),
        maxMs: round(Math.max(...times)),
        sameBytes: sameBytes.get(mib) ?? false,
      })
    }
    print({ runtime: platformName, chunksBefore: before, chunksAfter: after, noChunkWritten: before === after })
    if (before !== after || [...sameBytes.values()].some((same) => !same)) {
      process.exitCode = 1
    }
  },
  "set-env-bench": async () => {
    const rounds = roundsOption(5)
    const { measured, written } = await Effect.runPromise(
      setEnvBench(rounds).pipe(
        Effect.provide(
          Layer.mergeAll(
            Registry.layer(subagentsProject),
            Layer.provideMerge(settingsStores(required("db")), SqliteLive({ filename: required("db") })),
          ).pipe(Layer.provide(PlatformLive)),
        ),
      ),
    )
    const medians = new Map([...measured].map(([live, times]) => [live, median(times)]))
    for (const [live, times] of measured) {
      print({
        runtime: platformName,
        runtimeVersion: process.versions.bun ?? process.versions.node,
        liveDescendants: live,
        rounds,
        medianMs: round(medians.get(live) ?? Number.NaN),
        minMs: round(Math.min(...times)),
        maxMs: round(Math.max(...times)),
        rowsWritten: written.get(live),
      })
    }
    const slope = ((medians.get(100) ?? Number.NaN) - (medians.get(10) ?? Number.NaN)) / 90
    print({ runtime: platformName, slopeUsPerDescendant: round(slope * 1000) })
    if ([...written].some(([live, rows]) => rows !== live + 1)) {
      process.exitCode = 1
    }
  },
  "files-bench": async () => {
    const rounds = roundsOption(3)
    const mib = Number(option("mib") ?? 100)
    const runs = await withStore(
      required("db"),
      Effect.gen(function* () {
        const files = yield* FileStore
        const measured = []
        for (let n = 0; n < rounds; n++) {
          const thread = yield* ThreadStore.use((store) => store.createThread({ agentId: "files-bench" }))
          const at = parseFilePath(`/bench/${n}.bin`)
          const bytes = new Uint8Array(randomBytes(mib * MiB))
          let start = performance.now()
          yield* files.writeFile(thread.id, at, bytes, "application/octet-stream", undefined, external)
          const writeMs = performance.now() - start
          start = performance.now()
          const read = yield* files.readFile(thread.id, at, external)
          const readMs = performance.now() - start
          const round_ = { round: n + 1, writeMs: round(writeMs), readMs: round(readMs) }
          print({ runtime: platformName, mib, ...round_, sameBytes: read !== null && sha256(read) === sha256(bytes) })
          measured.push(round_)
        }
        return measured
      }),
    )
    print({
      runtime: platformName,
      runtimeVersion: process.versions.bun ?? process.versions.node,
      mib,
      rounds,
      writeMedianMs: round(median(runs.map((r) => r.writeMs))),
      readMedianMs: round(median(runs.map((r) => r.readMs))),
    })
  },
}

const run = commands[command]
if (run === undefined) {
  console.log(USAGE)
  process.exit(command === "help" || command === "--help" ? 0 : 2)
} else {
  run().catch((error: unknown) => fail(error instanceof Error ? (error.stack ?? error.message) : String(error)))
}
