import { existsSync, readFileSync } from "node:fs"
import path from "node:path"

interface LedgerEntry {
  readonly status: "covered" | "partial" | "deferred" | "not-testable" | "planned"
}

interface SpecLock {
  readonly commit: string
  readonly path: string
}

interface PackageManifest {
  readonly version?: string
  readonly engines?: { readonly node?: string }
  readonly devDependencies?: Readonly<Record<string, string>>
}

const findRepoRoot = (): string => {
  let current = import.meta.dirname
  while (true) {
    if (existsSync(path.join(current, "packages", "conformance", "spec.lock.json"))) {
      return current
    }
    const parent = path.dirname(current)
    if (parent === current) {
      throw new Error(`Could not locate repository root above ${import.meta.url}`)
    }
    current = parent
  }
}

const REPO_ROOT = findRepoRoot()

const readJson = <T>(relativePath: string): T =>
  JSON.parse(readFileSync(path.join(REPO_ROOT, relativePath), "utf8")) as T

const specLock = readJson<SpecLock>("packages/conformance/spec.lock.json")
const runtimeManifest = readJson<PackageManifest>("packages/runtime/package.json")
const rootManifest = readJson<PackageManifest>("package.json")
const ledger = readJson<Record<string, LedgerEntry>>("packages/conformance/ledger.json")

export const SPEC_VERSION = specLock.path.replace(/^content\//u, "")
export const SPEC_COMMIT = specLock.commit
export const SPEC_REPO_URL = "https://standardagentspec.org/"

export const RUNTIME_VERSION = runtimeManifest.version ?? "0.2.0"
export const NODE_MIN = (runtimeManifest.engines?.node ?? ">=22.19.0").replace(/^>=\s*/u, "")
export const BUN_TESTED = (rootManifest.devDependencies?.["@types/bun"] ?? "1.4.5").replace(/^[\^~]/u, "")

const counts = { covered: 0, partial: 0, deferred: 0, notTestable: 0, planned: 0 }
for (const entry of Object.values(ledger)) {
  if (entry.status === "not-testable") {
    counts.notTestable += 1
  } else if (entry.status === "covered") {
    counts.covered += 1
  } else if (entry.status === "partial") {
    counts.partial += 1
  } else if (entry.status === "deferred") {
    counts.deferred += 1
  } else if (entry.status === "planned") {
    counts.planned += 1
  }
}

const total = Object.keys(ledger).length
const testableNonDraft = counts.covered + counts.partial + counts.planned

export const LEDGER = {
  ...counts,
  total,
  testableNonDraft,
  coveredTestablePercent: testableNonDraft === 0 ? "0.0" : ((counts.covered / testableNonDraft) * 100).toFixed(1),
} as const
