// Runs live eval jobs with a few workers. When one job fails, it stops queued and running reviews
// before rethrowing, so no reviewer keeps sending paid requests after the launcher gives up.
import { once } from "node:events"

const running = new Set()

// Collects a child reviewer's stdout and exit code, tracked so a failed run can stop it.
export const collect = async (child) => {
  running.add(child)
  try {
    const closed = once(child, "close")
    let out = ""
    child.stdout.setEncoding("utf8")
    for await (const chunk of child.stdout) {
      out += chunk
    }
    const [code] = await closed
    return { code, out }
  } finally {
    running.delete(child)
  }
}

export const pool = async (jobs, run, width = 4) => {
  let failure
  const drain = async () => {
    while (jobs.length > 0) {
      await run(jobs.shift())
    }
  }
  const worker = async () => {
    try {
      await drain()
    } catch (error) {
      jobs.length = 0
      // Signal once. Cancelled siblings then fail too, and a second signal must not cut their cleanup short.
      if (failure === undefined) {
        failure = error
        // reviewer-eval stops Spindle, removes its trial directory and closes its model proxy on SIGTERM.
        for (const child of running) {
          child.kill("SIGTERM")
        }
      }
    }
  }
  await Promise.all(Array.from({ length: width }, worker))
  if (failure) {
    throw failure
  }
}
