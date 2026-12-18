import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { describe, expect, it } from "vitest"
import { loadAll, methodologies, parse } from "#code-reviewer/methodologies.ts"

describe("bundled methodologies", () => {
  it("ships exactly the five methodologies with a description and a body", () => {
    expect([...methodologies.keys()].toSorted()).toEqual([
      "concurrency",
      "correctness",
      "security",
      "structure",
      "tests",
    ])
    for (const methodology of methodologies.values()) {
      expect(methodology.description.trim()).not.toBe("")
      expect(methodology.body.trim()).not.toBe("")
      expect(methodology.body.startsWith("---")).toBe(false)
    }
  })

  it("keeps every description on one line", () => {
    for (const methodology of methodologies.values()) {
      expect(methodology.description).not.toMatch(/[\r\n]/u)
      expect(methodology.description.length).toBeLessThan(300)
    }
  })
})

describe("parse", () => {
  it("accepts CRLF line endings", () => {
    const text = "---\r\nname: sample\r\ndescription: a sample\r\n---\r\nBody text.\r\n"
    expect(parse(text)).toStrictEqual({ name: "sample", description: "a sample", body: "Body text." })
  })

  it("refuses a methodology whose name differs from its folder", () => {
    const root = mkdtempSync(path.join(tmpdir(), "methodologies-"))
    mkdirSync(path.join(root, "tests"))
    writeFileSync(path.join(root, "tests", "SKILL.md"), "---\nname: security\ndescription: d\n---\nBody.\n")
    expect(() => loadAll(pathToFileURL(`${root}/`))).toThrow("tests/SKILL.md names security")
    rmSync(root, { recursive: true, force: true })
  })

  it("rejects text missing its name, description or body", () => {
    const message = "A methodology needs a name, a description and a body"
    expect(() => parse("---\ndescription: d\n---\nBody.\n")).toThrow(message)
    expect(() => parse("---\nname: n\n---\nBody.\n")).toThrow(message)
    expect(() => parse("---\nname: n\ndescription: d\n---\n")).toThrow(message)
  })
})
