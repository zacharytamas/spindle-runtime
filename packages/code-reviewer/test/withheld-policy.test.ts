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
    expect(Object.keys(result.withheld).toSorted()).toStrictEqual([".env", ".env.example"])
    expect(result.withheld[".env.example"]).toMatch(/from \.env\b/u)
    expect(result.withheld[".env"]).toContain("environment file")
  })

  it("passes an ordinary file through", () => {
    const file = changed("src/average.js")
    const result = withhold([file])
    expect(result.files).toStrictEqual([file])
    expect(Object.keys(result.withheld)).toStrictEqual([])
  })

  it("lists unread working-copy files as withheld", () => {
    const result = withhold([], [".env", "secrets/id_rsa"])
    expect(result.files).toStrictEqual([])
    expect(Object.keys(result.withheld).toSorted()).toStrictEqual([".env", "secrets/id_rsa"])
    for (const reason of Object.values(result.withheld)) {
      expect(reason).toContain("left out of the snapshot")
    }
  })
})
