import { readFileSync } from "node:fs"
import { Effect } from "effect"
import { describeCause } from "#runtime/untrusted.ts"

// A process that has exited keeps its pid until its parent collects it, and a container's PID 1 may never do so. Such
// a process runs nothing more. Only Linux has containers, and /proc tells: the state follows the last parenthesis.
const exited = (pid: number) => {
  if (process.platform !== "linux") {
    return false
  }
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8")
    return /^[ZX]/u.test(stat.slice(stat.lastIndexOf(")") + 2))
  } catch {
    return false
  }
}

export const processAlive = (pid: number) =>
  Effect.suspend(() => {
    try {
      process.kill(pid, 0)
      return Effect.succeed(!exited(pid))
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException
      if (code === "ESRCH") {
        return Effect.succeed(false)
      }
      if (code === "EPERM") {
        return Effect.succeed(true)
      }
      return Effect.as(Effect.logWarning(`Could not probe process ${pid}: ${describeCause(error)}`), true)
    }
  })
