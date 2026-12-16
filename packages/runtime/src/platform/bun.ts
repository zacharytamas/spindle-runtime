import * as BunServices from "@effect/platform-bun/BunServices"
import { lazySqlite } from "#runtime/platform/Platform.ts"
import type { Platform } from "#runtime/platform/Platform.ts"

export * from "#runtime/platform/shared.ts"

export const platformName: Platform["platformName"] = "bun"
export const PlatformLive = BunServices.layer
export const SqliteLive = lazySqlite(() => import("@effect/sql-sqlite-bun"))
