import { constants } from "node:fs"
import { open } from "node:fs/promises"
import { Effect, Option } from "effect"
import type { FileSystem } from "effect"

// Effect's open flags don't include no-follow or nonblocking. Refuse a link or FIFO swapped in
// after lstat, and check the open file's identity even on platforms without O_NOFOLLOW.
// oxlint-disable-next-line no-bitwise -- combine the operating system's open flags
const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK

export const readRegularFile = (file: string, info: FileSystem.File.Info) =>
  Effect.tryPromise({
    try: async () => {
      const handle = await open(file, flags)
      try {
        const stat = await handle.stat({ bigint: true })
        // FileSystem reports unsigned identifiers even when the native stat returns signed bigints.
        if (
          !stat.isFile() ||
          BigInt.asUintN(64, stat.dev) !== info.dev ||
          BigInt.asUintN(64, stat.ino) !== Option.getOrUndefined(info.ino) ||
          stat.size !== info.size
        ) {
          throw new Error("File changed before reading")
        }
        // Read one extra byte to detect growth without allocating beyond the checked size.
        const bytes = new Uint8Array(Number(stat.size) + 1)
        let offset = 0
        while (offset < bytes.length) {
          // oxlint-disable-next-line no-await-in-loop -- Each read advances by the number of bytes actually received.
          const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, null)
          if (bytesRead === 0) {
            break
          }
          offset += bytesRead
        }
        if (offset !== bytes.length - 1) {
          throw new Error("File changed while reading")
        }
        return bytes.subarray(0, offset)
      } finally {
        await handle.close()
      }
    },
    catch: () => `Could not read regular file ${file}`,
  })
