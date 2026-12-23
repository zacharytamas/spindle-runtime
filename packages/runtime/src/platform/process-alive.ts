import { spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { Effect } from "effect"
import { describeCause } from "#runtime/untrusted.ts"

// /proc/<pid>/stat from the state on. The command before it, in parentheses, can itself hold spaces and parentheses.
const statOf = (pid: number) => {
  const stat = readFileSync(`/proc/${pid}/stat`, "utf8")
  return stat.slice(stat.lastIndexOf(")") + 2)
}

// A process that has exited keeps its pid until its parent collects it, and a container's PID 1 may never do so. Such
// a process runs nothing more. Only Linux has containers, and /proc tells.
const exited = (pid: number) => {
  if (process.platform !== "linux") {
    return false
  }
  try {
    return /^[ZX]/u.test(statOf(pid))
  } catch {
    return false
  }
}

// starttime is field 22 of stat, and the state is field 3.
const LINUX_START = 19

// When the process started, as text that only equality reads: it tells a process from a later one with its PID. Null
// when the platform cannot tell. The fixed zone and locale keep ps from spelling one time two ways.
export const processStarted = (pid: number): string | null => {
  if (process.platform === "darwin") {
    const { stdout } = spawnSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], {
      encoding: "utf8",
      env: { LC_ALL: "C", TZ: "UTC" },
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 1000,
    })
    return stdout?.trim() || null
  }
  if (process.platform !== "linux") {
    return null
  }
  try {
    return statOf(pid).split(" ")[LINUX_START] ?? null
  } catch {
    return null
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
