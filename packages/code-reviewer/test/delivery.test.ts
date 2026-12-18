import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import type { ThreadState } from "@standardagents/spec"
import { expect, test } from "vitest"
import askHost from "#code-reviewer/agents/tools/ask_host.ts"
import stopReview from "#code-reviewer/agents/tools/stop_review.ts"
import { changedSince, deliver, endIncomplete, MAX_RESULT_BYTES } from "#code-reviewer/delivery.ts"
import * as git from "#code-reviewer/git.ts"
import type { Finding, Review } from "#code-reviewer/review.ts"
import { STATE_KEY } from "#code-reviewer/review.ts"
import { repository } from "#code-reviewer/test/fixture.ts"

interface Stopped {
  readonly result?: string
}

const temporary = () => mkdtempSync(path.join(tmpdir(), "reviewer-delivery-"))

const fakeState = (
  stop: (options: Stopped) => Promise<void> = async () => undefined,
  getMessages: () => Promise<unknown> = async () => ({ messages: [], hasMore: false }),
) => {
  const values = new Map<string, unknown>()
  const stopped: Stopped[] = []
  const state = {
    getValue: async (key: string) => values.get(key),
    setValue: async (key: string, value: unknown) => {
      values.set(key, value)
    },
    getMessages: async () => await getMessages(),
    stopSession: async (options: Stopped = {}) => {
      stopped.push(options)
      await stop(options)
    },
  }
  return { state: state as unknown as ThreadState, stopped }
}

const reviewAt = (store: string): Review => ({
  snapshot: {
    target: { kind: "commit", commit: "HEAD" },
    root: "/repo",
    repoDir: "/repo/.git",
    base: "base",
    head: "head",
    store,
    files: [],
    renamed: {},
    filtered: {},
    withheld: [],
    unsupported: [],
  },
  coverage: { complete: [], partial: [] },
  methodologies: [],
  rounds: [],
})

const pendingReview = (store: string): Review => ({
  ...reviewAt(store),
  assessment: {
    summary: "Adds half.",
    findings: [
      {
        id: "F1",
        origin: "independent",
        severity: "high",
        category: "defect",
        title: "average of an empty list is NaN",
        location: { path: "src/average.js", start: 1, end: 1 },
        claim: "average([]) divides 0 by 0 and returns NaN",
        evidence: "reduce starts at 0 and xs.length is 0",
      },
    ],
    skipped: [],
    unverified: ["Callers."],
  },
  rounds: [
    {
      questions: [{ id: "host-1", audience: "host", prompt: "Must average accept an empty list?", affects: ["F1"] }],
      asked: true,
    },
  ],
})

test("deliver keeps the snapshot when stopSession fails and removes it on a later success", async () => {
  const root = temporary()
  const store = path.join(root, "snapshot-store")
  mkdirSync(store)
  try {
    const review = reviewAt(store)
    let fail = true
    const { state, stopped } = fakeState(async () => {
      if (fail) {
        throw new Error("stopSession failed")
      }
    })
    await expect(deliver(state, review, '{"status":"complete"}')).rejects.toThrow("stopSession failed")
    expect(existsSync(store)).toBe(true)
    fail = false
    await deliver(state, review, '{"status":"complete"}')
    expect(existsSync(store)).toBe(false)
    expect(stopped).toHaveLength(2)
    expect(stopped.every((item) => item.result === '{"status":"complete"}')).toBe(true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("changedSince is empty for a commit target without opening the repository", () => {
  expect(changedSince(reviewAt("/does/not/exist"))).toStrictEqual([])
})

test("endIncomplete reports changedSince null when the snapshot is gone and still delivers", async () => {
  const repo = repository({ "src/average.js": "export const average = () => 0\n" })
  const opened = git.openRepo(repo.root)
  const taken = git.snapshot(opened, "uncommitted")
  git.keep(taken.store)
  try {
    const review: Review = {
      snapshot: {
        target: { kind: "uncommitted" },
        root: opened.root,
        repoDir: opened.repoDir,
        base: opened.emptyTree,
        head: taken.tree,
        store: taken.store,
        files: ["src/average.js"],
        renamed: {},
        filtered: taken.excluded,
        withheld: [],
        unsupported: [],
      },
      coverage: { complete: [], partial: [] },
      methodologies: [],
      rounds: [],
    }
    git.removeSnapshot(taken.store)
    const { state, stopped } = fakeState()
    await endIncomplete(state, review, "The snapshot is gone.")
    expect(stopped).toHaveLength(1)
    const result = JSON.parse(stopped[0]?.result ?? "{}") as {
      status: string
      reviewed?: { changedSince: unknown }
    }
    expect(result.status).toBe("incomplete")
    expect(result.reviewed?.changedSince).toBeNull()
    expect(new TextEncoder().encode(stopped[0]?.result ?? "").length).toBeLessThanOrEqual(MAX_RESULT_BYTES)
    expect(existsSync(taken.store)).toBe(false)
  } finally {
    git.removeSnapshot(taken.store)
    git.closeAll()
    rmSync(repo.root, { recursive: true, force: true })
  }
})

test("endIncomplete delivers a minimal result and releases the snapshot when building fails", async () => {
  const root = temporary()
  const store = path.join(root, "snapshot-store")
  mkdirSync(store)
  try {
    const base = reviewAt(store)
    const review: Review = {
      ...base,
      assessment: {
        summary: "Big.",
        findings: [{ claim: 1n } as unknown as Finding],
        skipped: [],
        unverified: [],
      },
    }
    const { state, stopped } = fakeState()
    await endIncomplete(state, review, "Could not build.")
    expect(stopped).toHaveLength(1)
    expect(JSON.parse(stopped[0]?.result ?? "{}")).toStrictEqual({
      status: "incomplete",
      reason: "Could not build.",
    })
    expect(existsSync(store)).toBe(false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("ask_host with nothing staged stops once, keeps the snapshot when the stop fails, and still returns", async () => {
  const root = temporary()
  const store = path.join(root, "snapshot-store")
  mkdirSync(store)
  try {
    const review: Review = {
      ...reviewAt(store),
      assessment: { summary: "Adds half.", findings: [], skipped: [], unverified: ["Callers."] },
    }
    let fail = true
    const { state, stopped } = fakeState(async () => {
      if (fail) {
        throw new Error("stopSession failed")
      }
    })
    await state.setValue(STATE_KEY, review)
    await expect(askHost.execute(state, {})).resolves.toMatchObject({ status: "success" })
    expect(stopped).toHaveLength(1)
    expect(existsSync(store)).toBe(true)
    fail = false
    await expect(askHost.execute(state, {})).resolves.toMatchObject({ status: "success" })
    expect(stopped).toHaveLength(2)
    expect(existsSync(store)).toBe(false)
    expect(JSON.parse(stopped.at(-1)?.result ?? "{}")).toMatchObject({
      status: "incomplete",
      preliminary: { summary: "Adds half.", uncertainties: ["Callers."] },
    })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test.skipIf(process.platform === "win32")(
  "ask_host delivers once with the rich result when snapshot cleanup fails after a successful stop",
  async () => {
    const root = temporary()
    const parent = path.join(root, "locked")
    const store = path.join(parent, "snapshot-store")
    mkdirSync(store, { recursive: true })
    chmodSync(parent, 0o500)
    try {
      const review: Review = {
        ...reviewAt(store),
        assessment: { summary: "Adds half.", findings: [], skipped: [], unverified: ["Callers."] },
      }
      const { state, stopped } = fakeState()
      await state.setValue(STATE_KEY, review)
      await expect(askHost.execute(state, {})).resolves.toMatchObject({
        status: "success",
        result: "The review ended incomplete.",
      })
      expect(stopped).toHaveLength(1)
      expect(JSON.parse(stopped[0]?.result ?? "{}")).toMatchObject({
        status: "incomplete",
        preliminary: { summary: "Adds half.", uncertainties: ["Callers."] },
      })
    } finally {
      chmodSync(parent, 0o700)
      rmSync(root, { recursive: true, force: true })
    }
  },
)

test("stop_review keeps the assessment and interview question when answers cannot be read", async () => {
  const root = temporary()
  const store = path.join(root, "snapshot-store")
  mkdirSync(store)
  try {
    const { state, stopped } = fakeState(undefined, async () => {
      throw new Error("getMessages failed")
    })
    await state.setValue(STATE_KEY, pendingReview(store))
    await expect(stopReview.execute(state, { reason: "The answers cannot be read." })).resolves.toMatchObject({
      status: "success",
    })
    expect(stopped).toHaveLength(1)
    expect(JSON.parse(stopped[0]?.result ?? "{}")).toMatchObject({
      status: "incomplete",
      reason: "The answers cannot be read.",
      preliminary: { summary: "Adds half.", uncertainties: ["Callers."] },
      interview: [{ id: "host-1", answer: null }],
    })
    expect(existsSync(store)).toBe(false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("ask_host keeps the assessment and interview question when answers cannot be read", async () => {
  const root = temporary()
  const store = path.join(root, "snapshot-store")
  mkdirSync(store)
  try {
    const { state, stopped } = fakeState(undefined, async () => {
      throw new Error("getMessages failed")
    })
    await state.setValue(STATE_KEY, pendingReview(store))
    await expect(askHost.execute(state, {})).resolves.toMatchObject({ status: "success" })
    expect(stopped).toHaveLength(1)
    expect(JSON.parse(stopped[0]?.result ?? "{}")).toMatchObject({
      status: "incomplete",
      reason: "ask_host was called with no staged questions.",
      preliminary: { summary: "Adds half.", uncertainties: ["Callers."] },
      interview: [{ id: "host-1", answer: null }],
    })
    expect(existsSync(store)).toBe(false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("stop_review reports a rejected stop as an error and keeps the snapshot", async () => {
  const root = temporary()
  const store = path.join(root, "snapshot-store")
  mkdirSync(store)
  try {
    const { state, stopped } = fakeState(async () => {
      throw new Error("stopSession failed")
    })
    await state.setValue(STATE_KEY, pendingReview(store))
    await expect(stopReview.execute(state, { reason: "The snapshot is gone." })).resolves.toMatchObject({
      status: "error",
      error: "stopSession failed",
    })
    expect(stopped).toHaveLength(1)
    expect(existsSync(store)).toBe(true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
