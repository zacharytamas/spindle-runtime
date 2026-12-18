import { describe, expect, it } from "vitest"
import type { ChangedFile } from "#code-reviewer/git.ts"
import { credentialReason, withhold } from "#code-reviewer/withheld.ts"

const changed = (file: string, overrides: Partial<ChangedFile> = {}): ChangedFile => ({
  path: file,
  status: "modified",
  added: 1,
  removed: 0,
  ...overrides,
})

describe("credentialReason", () => {
  it.each([
    ".env",
    ".env.local",
    ".ENV",
    "nested/dir/.env.production",
    ".netrc",
    ".npmrc",
    ".pypirc",
    ".git-credentials",
    "credentials",
    "credentials.json",
    "id_rsa",
    "id_ed25519",
    "server.pem",
    "tls.key",
    "store.p12",
    "a.pfx",
    "a.jks",
    "a.keystore",
  ])("withholds %s", (name) => {
    const reason = credentialReason(name)
    expect(reason).toBeTypeOf("string")
    expect(reason?.trim()).not.toBe("")
  })

  it.each([
    ".env.example",
    ".env.sample",
    ".env.template",
    ".env.defaults",
    "environment.ts",
    "key.ts",
    "id_rsa.pub",
    "src/keys.js",
    "credentials.md",
  ])("does not withhold %s", (name) => {
    expect(credentialReason(name)).toBeUndefined()
  })
})

describe("withhold", () => {
  it("withholds both names of a rename from a credential file", () => {
    const rename = changed(".env.example", {
      status: "renamed",
      from: ".env",
      added: 0,
      removed: 0,
    })
    const result = withhold([rename])
    expect(result.files).toStrictEqual([])
    expect(result.withheld).toStrictEqual([
      { path: ".env", reason: expect.stringContaining("environment file") },
      { path: ".env.example", reason: expect.stringMatching(/from \.env\b/u) },
    ])
  })

  it("passes an ordinary file through", () => {
    const file = changed("src/average.js")
    const result = withhold([file])
    expect(result.files).toStrictEqual([file])
    expect(result.withheld).toStrictEqual([])
  })

  it("withholds a deleted source renamed on disk to a withheld name", () => {
    const deleted = changed("config.txt", { status: "deleted", added: 0, removed: 3 })
    const result = withhold([deleted], ["credentials.json"], { "config.txt": "credentials.json" })
    expect(result.files).toStrictEqual([])
    expect(result.withheld).toStrictEqual([
      { path: "config.txt", reason: expect.stringContaining("credentials.json") },
      { path: "credentials.json", reason: expect.stringContaining("left out of the snapshot") },
    ])
  })

  it("lists unread working-copy files as withheld", () => {
    const result = withhold([], [".env", "secrets/id_rsa"])
    expect(result.files).toStrictEqual([])
    expect(result.withheld.map((item) => item.path)).toStrictEqual([".env", "secrets/id_rsa"])
    for (const { reason } of result.withheld) {
      expect(reason).toContain("left out of the snapshot")
    }
  })

  it("keeps one entry when an unread path is already withheld by a change", () => {
    const file = changed(".env")
    const result = withhold([file], [".env"])
    expect(result.files).toStrictEqual([])
    expect(result.withheld).toStrictEqual([{ path: ".env", reason: credentialReason(".env") }])
  })
})
