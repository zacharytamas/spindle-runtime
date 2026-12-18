import { describe, expect, it } from "vitest"
import {
  approvalGap,
  assessmentGap,
  deliverPage,
  deliverWhole,
  DIFF_PAGE_CHARS,
  NO_COVERAGE,
  paginate,
  readableFiles,
  report,
  uncovered,
} from "#code-reviewer/coverage.ts"
import type { Coverage, Snapshot } from "#code-reviewer/review.ts"

const snapshot = (changes: Partial<Snapshot> = {}): Snapshot => ({
  target: { kind: "uncommitted" },
  root: "/repo",
  repoDir: "/repo/.git",
  base: "base",
  head: "head",
  files: [],
  renamed: {},
  filtered: {},
  withheld: [],
  unsupported: [],
  ...changes,
})

const hasLoneSurrogate = (text: string) => {
  for (let index = 0; index < text.length; index++) {
    const point = text.codePointAt(index)
    if (point !== undefined && point > 0xff_ff) {
      index += 1
    } else if (point !== undefined && point >= 0xd8_00 && point <= 0xdf_ff) {
      return true
    }
  }
  return false
}

describe("paginate", () => {
  it("defaults to DIFF_PAGE_CHARS and leaves an empty text as one empty page", () => {
    expect(DIFF_PAGE_CHARS).toBe(50_000)
    expect(paginate("")).toEqual([""])
    expect(paginate("short")).toEqual(["short"])
  })

  it.each([
    ["a".repeat(35), 10],
    ["line one\nline two\nline three\n", 12],
    ["no newline ".repeat(20), 17],
    ["abc", 3],
  ])("round trips %j at page size %i", (text, size) => {
    const pages = paginate(text, size)
    expect(pages.join("")).toBe(text)
    for (const page of pages) {
      expect(page.length).toBeLessThanOrEqual(size)
    }
  })

  it("breaks just after a newline when the page holds one", () => {
    expect(paginate("aaa\nbbbbbbbb", 6)).toEqual(["aaa\n", "bbbbbb", "bb"])
    expect(paginate("abc\ndef", 4)).toEqual(["abc\n", "def"])
    expect(paginate("aa\nbb\ncc", 6)).toEqual(["aa\nbb\n", "cc"])
  })

  it("splits a single line longer than a page by characters", () => {
    const text = "x".repeat(25)
    expect(paginate(text, 10)).toEqual(["x".repeat(10), "x".repeat(10), "x".repeat(5)])
  })

  it("never splits a UTF-16 surrogate pair", () => {
    expect(paginate("a😀b", 2)).toEqual(["a", "😀", "b"])
    expect(paginate("😀😀", 3)).toEqual(["😀", "😀"])
    const text = `x${"😀".repeat(8)}y`
    const pages = paginate(text, 5)
    expect(pages.join("")).toBe(text)
    for (const page of pages) {
      expect(page.length).toBeLessThanOrEqual(5)
      expect(hasLoneSurrogate(page)).toBe(false)
    }
  })
})

describe("deliverWhole", () => {
  it("marks paths complete, sorted, without touching the input or NO_COVERAGE", () => {
    const before: Coverage = {
      complete: ["b.ts"],
      partial: [
        { path: "a.ts", pages: 2, read: [1] },
        { path: "c.ts", pages: 3, read: [2] },
      ],
    }
    expect(deliverWhole(before, ["c.ts", "a.ts", "c.ts"])).toEqual({
      complete: ["a.ts", "b.ts", "c.ts"],
      partial: [],
    })
    expect(before).toEqual({
      complete: ["b.ts"],
      partial: [
        { path: "a.ts", pages: 2, read: [1] },
        { path: "c.ts", pages: 3, read: [2] },
      ],
    })
    expect(deliverWhole(NO_COVERAGE, ["a.ts"])).toEqual({ complete: ["a.ts"], partial: [] })
    expect(NO_COVERAGE).toEqual({ complete: [], partial: [] })
  })

  it("returns the input object when every path is already complete", () => {
    const done = deliverWhole(NO_COVERAGE, ["a.ts"])
    expect(deliverWhole(done, ["a.ts"])).toBe(done)
    expect(deliverWhole(done, ["a.ts", "a.ts"])).toBe(done)
    expect(deliverWhole(done, [])).toBe(done)
    expect(deliverWhole(NO_COVERAGE, [])).toBe(NO_COVERAGE)
  })
})

describe("deliverPage", () => {
  it("collects pages idempotently and in any order until all are read", () => {
    const third = deliverPage(NO_COVERAGE, "src/a.ts", 3, 3)
    expect(third).toEqual({ complete: [], partial: [{ path: "src/a.ts", pages: 3, read: [3] }] })
    const repeated = deliverPage(third, "src/a.ts", 3, 3)
    expect(repeated).toBe(third)
    const first = deliverPage(repeated, "src/a.ts", 1, 3)
    expect(first).toEqual({ complete: [], partial: [{ path: "src/a.ts", pages: 3, read: [1, 3] }] })
    expect(deliverPage(first, "src/a.ts", 3, 3)).toBe(first)
    const done = deliverPage(first, "src/a.ts", 2, 3)
    expect(done).toEqual({ complete: ["src/a.ts"], partial: [] })
    let ordered = NO_COVERAGE
    for (const page of [1, 2, 3]) {
      ordered = deliverPage(ordered, "src/a.ts", page, 3)
    }
    expect(done).toEqual(ordered)
  })

  it("treats one page as a whole read and keeps a complete path complete", () => {
    expect(deliverPage(NO_COVERAGE, "a.ts", 1, 1)).toEqual(deliverWhole(NO_COVERAGE, ["a.ts"]))
    const complete = deliverWhole(NO_COVERAGE, ["a.ts"])
    expect(deliverPage(complete, "a.ts", 1, 3)).toBe(complete)
    expect(deliverPage(complete, "a.ts", 1, 1)).toBe(complete)
  })

  it("replaces a partial when the page count changes", () => {
    const old = deliverPage(NO_COVERAGE, "a.ts", 2, 4)
    const replaced = deliverPage(old, "a.ts", 1, 3)
    expect(replaced).not.toBe(old)
    expect(replaced).toEqual({ complete: [], partial: [{ path: "a.ts", pages: 3, read: [1] }] })
    const done = deliverPage(deliverPage(replaced, "a.ts", 3, 3), "a.ts", 2, 3)
    expect(done).toEqual({ complete: ["a.ts"], partial: [] })
  })

  it("throws for a page outside 1..pages", () => {
    expect(() => deliverPage(NO_COVERAGE, "a.ts", 0, 2)).toThrow("Page 0 of a.ts is outside 1..2.")
    expect(() => deliverPage(NO_COVERAGE, "a.ts", 3, 2)).toThrow("Page 3 of a.ts is outside 1..2.")
    expect(() => deliverPage(NO_COVERAGE, "a.ts", 1, 0)).toThrow("Page 1 of a.ts is outside 1..0.")
  })

  it("keeps complete and partial sorted and disjoint across paths", () => {
    let coverage = deliverWhole(NO_COVERAGE, ["z.ts", "m.ts"])
    coverage = deliverPage(coverage, "b.ts", 2, 2)
    coverage = deliverPage(coverage, "a.ts", 1, 2)
    coverage = deliverPage(coverage, "z.ts", 1, 2)
    expect(coverage.complete).toEqual(["m.ts", "z.ts"])
    expect(coverage.partial).toEqual([
      { path: "a.ts", pages: 2, read: [1] },
      { path: "b.ts", pages: 2, read: [2] },
    ])
  })
})

describe("readableFiles and uncovered", () => {
  it("lists readable files in snapshot order without unsupported paths", () => {
    const snap = snapshot({ files: ["b.ts", "logo.png", "a.ts"], unsupported: ["logo.png"] })
    expect(readableFiles(snap)).toEqual(["b.ts", "a.ts"])
    expect(readableFiles(snapshot({ files: ["logo.png"], unsupported: ["logo.png"] }))).toEqual([])
  })

  it("lists readable files without complete coverage in snapshot order", () => {
    const snap = snapshot({ files: ["b.ts", "a.ts", "logo.png", "c.ts"], unsupported: ["logo.png"] })
    const coverage: Coverage = {
      complete: ["b.ts"],
      partial: [{ path: "a.ts", pages: 2, read: [1] }],
    }
    expect(uncovered(snap, coverage)).toEqual(["a.ts", "c.ts"])
  })
})

describe("assessmentGap", () => {
  const skip = (path: string) => ({ path, reason: "Left for later." })
  const allRead = snapshot({
    files: ["src/a.ts", "src/b.ts", "logo.png"],
    unsupported: ["logo.png"],
    filtered: { "lfs.bin": "0123" },
    withheld: [{ path: ".env", reason: "an environment file, which usually holds secrets" }],
  })
  const covered = deliverWhole(NO_COVERAGE, ["src/a.ts", "src/b.ts"])

  it("accepts readable and filtered files in skipped", () => {
    expect(assessmentGap(allRead, covered, [skip("lfs.bin")])).toBeUndefined()
    expect(assessmentGap(allRead, NO_COVERAGE, [skip("src/a.ts"), skip("src/b.ts")])).toBeUndefined()
  })

  it("refuses binary, withheld, unknown and duplicate skips", () => {
    expect(assessmentGap(allRead, covered, [skip("logo.png")])).toBe(
      "logo.png is a binary change with no text diff, nothing to skip.",
    )
    expect(assessmentGap(allRead, covered, [skip(".env")])).toBe(".env is already withheld, nothing to skip.")
    expect(assessmentGap(allRead, covered, [skip("src/nowhere.ts")])).toBe(
      "src/nowhere.ts is not a changed file or a filtered file, so it cannot be skipped.",
    )
    expect(assessmentGap(allRead, covered, [skip("src/a.ts"), skip("src/a.ts")])).toBe(
      "src/a.ts is skipped more than once.",
    )
  })

  it("requires every uncovered readable file to be read or skipped", () => {
    const snap = snapshot({ files: ["src/a.ts", "src/b.ts"] })
    expect(assessmentGap(snap, deliverWhole(NO_COVERAGE, ["src/a.ts"]), [])).toBe(
      "Read these changed files in full with read_diff, or list them in skipped with a reason:\nsrc/b.ts",
    )
  })

  it("names the delivered pages of a partially read file", () => {
    const snap = snapshot({ files: ["src/a.ts"] })
    const partial = deliverPage(deliverPage(NO_COVERAGE, "src/a.ts", 1, 3), "src/a.ts", 3, 3)
    expect(assessmentGap(snap, partial, [])).toBe(
      "Read these changed files in full with read_diff, or list them in skipped with a reason:\nsrc/a.ts (pages 1, 3 of 3 read)",
    )
  })

  it("reports skip problems in input order before the missing list", () => {
    const snap = snapshot({
      files: ["src/a.ts", "src/b.ts", "src/c.ts", "logo.png"],
      unsupported: ["logo.png"],
      filtered: { "lfs.bin": "0123" },
      withheld: [{ path: ".env", reason: "an environment file, which usually holds secrets" }],
    })
    const coverage = deliverPage(
      deliverPage(deliverWhole(NO_COVERAGE, ["src/a.ts"]), "src/c.ts", 1, 3),
      "src/c.ts",
      3,
      3,
    )
    const gap = assessmentGap(snap, coverage, [
      skip("logo.png"),
      skip(".env"),
      skip("src/b.ts"),
      skip("src/b.ts"),
      skip("src/nowhere.ts"),
    ])
    expect(gap).toBe(
      [
        "logo.png is a binary change with no text diff, nothing to skip.",
        ".env is already withheld, nothing to skip.",
        "src/b.ts is skipped more than once.",
        "src/nowhere.ts is not a changed file or a filtered file, so it cannot be skipped.",
        "Read these changed files in full with read_diff, or list them in skipped with a reason:\nsrc/c.ts (pages 1, 3 of 3 read)",
      ].join("\n"),
    )
  })
})

describe("approvalGap", () => {
  it("allows approval when every readable file is complete", () => {
    const snap = snapshot({ files: ["a.ts", "logo.png"], unsupported: ["logo.png"] })
    expect(approvalGap(snap, deliverWhole(NO_COVERAGE, ["a.ts"]))).toBeUndefined()
  })

  it("allows approval of a truly empty target", () => {
    expect(approvalGap(snapshot(), NO_COVERAGE)).toBeUndefined()
  })

  const unreadableTargets: [string, Partial<Snapshot>][] = [
    ["withheld-only", { withheld: [{ path: ".env", reason: "an environment file, which usually holds secrets" }] }],
    ["filtered-only", { filtered: { "lfs.bin": "0123" } }],
    ["unsupported-only", { files: ["logo.png"], unsupported: ["logo.png"] }],
  ]

  it.each(unreadableTargets)("refuses approval for a %s target", (_, changes) => {
    const gap = approvalGap(snapshot(changes), NO_COVERAGE)
    expect(gap).toBeDefined()
    expect(gap).toContain("could not be reviewed")
    expect(gap).toContain("inconclusive")
    expect(gap).toContain("request_changes")
  })

  it("names a partial file with its pages and an untouched file", () => {
    const snap = snapshot({ files: ["src/a.ts", "src/b.ts"] })
    const coverage = deliverPage(deliverPage(NO_COVERAGE, "src/a.ts", 1, 4), "src/a.ts", 3, 4)
    const gap = approvalGap(snap, coverage)
    expect(gap).toBeDefined()
    expect(gap).toContain("src/a.ts (pages 1, 3 of 4 read)")
    expect(gap).toContain("src/b.ts")
    expect(gap).toContain("read_diff")
    expect(gap).toContain("record_assessment")
    expect(gap).toContain("approve_with_comments")
    expect(gap).toContain("request_changes")
    expect(gap).toContain("inconclusive")
  })

  it("names an untouched file without naming complete ones", () => {
    const snap = snapshot({ files: ["src/a.ts", "src/b.ts"] })
    const gap = approvalGap(snap, deliverWhole(NO_COVERAGE, ["src/a.ts"]))
    expect(gap).toBeDefined()
    expect(gap).toContain("src/b.ts")
    expect(gap).not.toContain("src/a.ts")
  })
})

describe("report", () => {
  it("counts readable and inspected files and summarizes partial and unsupported files", () => {
    const snap = snapshot({
      files: ["a.ts", "b.ts", "c.ts", "logo.png", "d.ts"],
      unsupported: ["logo.png"],
    })
    let coverage = deliverWhole(NO_COVERAGE, ["c.ts", "a.ts"])
    coverage = deliverPage(deliverPage(coverage, "b.ts", 1, 5), "b.ts", 3, 5)
    expect(report(snap, coverage)).toEqual({
      readable: 4,
      inspected: 2,
      partial: [{ path: "b.ts", read: 2, pages: 5 }],
      unsupported: ["logo.png"],
    })
  })

  it("reports nothing read for an empty coverage", () => {
    const snap = snapshot({ files: ["a.ts"], unsupported: [] })
    expect(report(snap, NO_COVERAGE)).toEqual({ readable: 1, inspected: 0, partial: [], unsupported: [] })
  })
})
