import { Effect } from "effect"
import { describeCause } from "#runtime/untrusted.ts"

export const processAlive = (pid: number) =>
  Effect.suspend(() => {
    try {
      process.kill(pid, 0)
      return Effect.succeed(true)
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
