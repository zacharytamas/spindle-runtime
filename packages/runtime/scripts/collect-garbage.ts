import { setFlagsFromString } from "node:v8"
import { runInNewContext } from "node:vm"

// A full collection, for tests that check through a WeakRef what a finished run leaves reachable. Node exposes gc only
// behind a flag, which a running process can still set. Bun collects on request.
export const collectGarbage = () => {
  if (typeof Bun !== "undefined") {
    return void Bun.gc(true)
  }
  setFlagsFromString("--expose-gc")
  runInNewContext("gc")()
}
