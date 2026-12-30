import { setFlagsFromString } from "node:v8"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { lazySqlite } from "#runtime/platform/Platform.ts"
import type { Platform } from "#runtime/platform/Platform.ts"

export * from "#runtime/platform/shared.ts"

// Node 24's V8 can abort the process when it frees WebAssembly code while Workers start and end. Node's TypeScript
// loader and the code sandbox both run WebAssembly in Workers. https://github.com/nodejs/node/issues/66366
// shortcut: V8 keeps replaced WebAssembly code until its module goes, remove this when Node 24 ships the V8 fix.
if (process.versions.v8.startsWith("13.6.")) {
  setFlagsFromString("--no-wasm-code-gc")
}

export const platformName: Platform["platformName"] = "node"
export const PlatformLive = NodeServices.layer
export const SqliteLive = lazySqlite(() => import("@effect/sql-sqlite-node"))
