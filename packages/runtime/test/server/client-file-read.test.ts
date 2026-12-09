import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { FileStore } from "#runtime/store/FileStore.ts"
import { appLayer, body, json, text } from "#runtime/test/server/app.ts"
import { classify, client, terminate, writeFile } from "#runtime/test/server/message-file-fixtures.ts"

describe("client file read", () => {
  it.effect("returns stored binary bytes across a chunk boundary unchanged after classification", () =>
    Effect.gen(function* () {
      const { id, request } = yield* client()
      const secret = "classified-file-bytes"
      const boundary = 1024 * 1024
      const bytes = new Uint8Array(boundary + 53)
      for (let i = 0; i < bytes.length; i++) {
        bytes[i] = i % 251
      }
      bytes.set(new TextEncoder().encode(secret), boundary - 5)
      yield* writeFile(id, "/data.bin", bytes.buffer, "application/x-test-bytes")
      yield* classify(id, secret)
      const r = yield* request("fs/data.bin")
      expect(r.status).toBe(200)
      expect(r.headers.get("content-type")).toBe("application/x-test-bytes")
      expect(r.headers.get("x-content-type-options")).toBe("nosniff")
      expect(r.headers.get("content-security-policy")).toBe("sandbox")
      const received = new Uint8Array(yield* Effect.promise(() => r.arrayBuffer()))
      expect(received).toHaveLength(bytes.length)
      expect(
        received.findIndex((byte, i) => byte !== bytes[i]),
        "first differing byte",
      ).toBe(-1)
    }).pipe(Effect.provide(appLayer())),
  )

  it.effect(
    "decodes each file segment once, accepts a backslash and refuses encoded slashes or malformed escapes",
    () =>
      Effect.gen(function* () {
        const { id, request } = yield* client()
        yield* writeFile(id, "/a\\b", "backslash", "text/plain")
        yield* writeFile(id, "/literal%2F", "percent sign", "text/plain")
        for (const path of ["fs/a%2Fb", "fs/bad%ZZ", "fs/bad%"]) {
          expect.soft((yield* request(path)).status, path).toBe(400)
        }
        for (const [path, contents] of [
          ["fs/a%5Cb", "backslash"],
          ["fs/literal%252F", "percent sign"],
        ] as const) {
          const r = yield* request(path)
          expect([r.status, yield* text(r)], path).toEqual([200, contents])
        }
      }).pipe(Effect.provide(appLayer())),
  )

  it.effect("sets attachment disposition for HTML, SVG and XHTML by MIME essence and leaves plain text inline", () =>
    Effect.gen(function* () {
      const { id, request } = yield* client()
      for (const mime of ["text/html; charset=utf-8", "IMAGE/SVG+XML", "application/xhtml+xml", "text/plain"]) {
        yield* writeFile(id, "/document", "content", mime)
        const r = yield* request("fs/document")
        expect.soft(r.status, mime).toBe(200)
        const disposition = r.headers.get("content-disposition")?.split(";")[0]?.trim().toLowerCase()
        if (mime === "text/plain") {
          expect.soft(disposition, mime).not.toBe("attachment")
        } else {
          expect.soft(disposition, mime).toBe("attachment")
        }
        yield* text(r)
      }
    }).pipe(Effect.provide(appLayer())),
  )

  it.effect("replaces a currently classified file MIME type with application/octet-stream", () =>
    Effect.gen(function* () {
      const { id, request } = yield* client()
      const marker = "private-subtype"
      yield* writeFile(id, "/doc", "contents", `application/${marker}`)
      yield* classify(id, marker)
      const r = yield* request("fs/doc")
      expect([r.status, r.headers.get("content-type"), yield* text(r)]).toEqual([
        200,
        "application/octet-stream",
        "contents",
      ])
    }).pipe(Effect.provide(appLayer())),
  )

  it.effect("reads a nested file on a terminated thread and returns 404 for its directory and a missing file", () =>
    Effect.gen(function* () {
      const { id, request } = yield* client()
      yield* writeFile(id, "/notes/entry", "kept", "text/plain")
      yield* terminate(id)
      for (const path of ["fs/notes", "fs/notes/missing"]) {
        expect.soft((yield* request(path)).status, path).toBe(404)
      }
      const r = yield* request("fs/notes/entry")
      expect([r.status, yield* text(r)]).toEqual([200, "kept"])
    }).pipe(Effect.provide(appLayer())),
  )

  it.effect("refuses dot, empty and trailing segments in the raw file path even when the resolved file exists", () =>
    Effect.gen(function* () {
      const { id, raw } = yield* client()
      yield* writeFile(id, "/entry", "entry", "text/plain")
      yield* writeFile(id, "/nest/inner", "inner", "text/plain")
      const kept = yield* raw("fs/entry")
      expect([kept.status, yield* text(kept)]).toEqual([200, "entry"])
      for (const path of [
        "fs/..",
        "fs/%2e%2e",
        "fs/nest/../entry",
        "fs/nest/%2e%2e/entry",
        "fs/nest/%2E%2e/entry",
        "fs/./entry",
        "fs/%2e/entry",
        "fs/entry/",
        "fs//entry",
        "nest/../fs/entry",
      ]) {
        const r = yield* raw(path)
        expect.soft([r.status, yield* json(r)], path).toEqual([400, body("invalid_path", "Invalid thread path.")])
      }
    }).pipe(Effect.provide(appLayer())),
  )

  it.effect("returns 404 file_not_found for the root directory at fs and fs/", () =>
    Effect.gen(function* () {
      const { request, raw } = yield* client()
      for (const send of [request, raw]) {
        for (const path of ["fs", "fs/"]) {
          const r = yield* send(path)
          expect.soft([r.status, yield* json(r)], path).toEqual([404, body("file_not_found", "File not found.")])
        }
      }
    }).pipe(Effect.provide(appLayer())),
  )

  it.live("ends a download incomplete when a chunk read settles after the request deadline", () => {
    const logs: string[] = []
    return Effect.gen(function* () {
      const { id, request } = yield* client({ endpointTimeoutMs: 100 })
      yield* writeFile(id, "/slow", "slow bytes", "text/plain")
      const r = yield* request("fs/slow")
      expect(r.status).toBe(200)
      const ended = yield* Effect.promise(() =>
        r.text().then(
          (received) => `done: ${received}`,
          () => "incomplete",
        ),
      )
      expect([ended, logs.some((line) => line.includes(`thread ${id} status 200 endpoint_timeout`))]).toEqual([
        "incomplete",
        true,
      ])
    }).pipe(
      Effect.updateService(FileStore, (files) => ({
        ...files,
        readChunk: (...args: Parameters<typeof files.readChunk>) =>
          Effect.delay(files.readChunk(...args), "300 millis"),
      })),
      Effect.provide(appLayer(logs)),
    )
  })
})
