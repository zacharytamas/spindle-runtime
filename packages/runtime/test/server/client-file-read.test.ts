import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { appLayer, text } from "#runtime/test/server/app.ts"
import { classify, client, terminate, writeFile } from "#runtime/test/server/message-file-fixtures.ts"

describe("client file read", () => {
  it.effect("returns stored binary bytes across a chunk boundary unchanged after classification", () =>
    Effect.gen(function* () {
      const { id, request } = yield* client()
      const secret = "classified-file-bytes"
      const boundary = 1024 * 1024
      const bytes = new Uint8Array(boundary + 53)
      for (let i = 0; i < bytes.length; i++) bytes[i] = i % 251
      bytes.set(new TextEncoder().encode(secret), boundary - 5)
      yield* writeFile(id, "/data.bin", bytes.buffer, "application/x-test-bytes")
      yield* classify(id, secret)
      const r = yield* request("fs/data.bin")
      expect(r.status).toBe(200)
      expect(r.headers.get("content-type")).toBe("application/x-test-bytes")
      expect(r.headers.get("x-content-type-options")).toBe("nosniff")
      expect(r.headers.get("content-security-policy")).toBe("sandbox")
      const received = new Uint8Array(yield* Effect.promise(() => r.arrayBuffer()))
      expect(received.length).toBe(bytes.length)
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
        for (const path of ["fs/a%2Fb", "fs/bad%ZZ", "fs/bad%"])
          expect.soft((yield* request(path)).status, path).toBe(400)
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
        if (mime === "text/plain") expect.soft(disposition, mime).not.toBe("attachment")
        else expect.soft(disposition, mime).toBe("attachment")
        yield* text(r)
      }
    }).pipe(Effect.provide(appLayer())),
  )

  it.effect("replaces a currently classified file MIME type with application/octet-stream", () =>
    Effect.gen(function* () {
      const { id, request } = yield* client()
      const marker = "private-subtype"
      yield* writeFile(id, "/doc", "contents", "application/" + marker)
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
      for (const path of ["fs/notes", "fs/notes/missing"]) expect.soft((yield* request(path)).status, path).toBe(404)
      const r = yield* request("fs/notes/entry")
      expect([r.status, yield* text(r)]).toEqual([200, "kept"])
    }).pipe(Effect.provide(appLayer())),
  )
})
