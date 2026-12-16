import * as NodeServices from "@effect/platform-node/NodeServices"
import { lazySqlite } from "#runtime/platform/Platform.ts"
import type { Platform } from "#runtime/platform/Platform.ts"

export * from "#runtime/platform/shared.ts"

export const platformName: Platform["platformName"] = "node"
export const PlatformLive = NodeServices.layer
export const SqliteLive = lazySqlite(() => import("@effect/sql-sqlite-node"))
