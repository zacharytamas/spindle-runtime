import { BunServices } from "@effect/platform-bun"
import { lazySqlite, type Platform } from "#runtime/platform/Platform.ts"

export * from "#runtime/platform/shared.ts"

export const platformName: Platform["platformName"] = "bun"
export const PlatformLive = BunServices.layer
export const SqliteLive = lazySqlite(() => import("@effect/sql-sqlite-bun"))
