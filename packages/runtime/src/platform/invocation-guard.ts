import { Socket } from "node:net"

// The host holds the other end of this pipe for the worker's whole life, so its end means that the host is gone. The
// guard runs on its own thread because definition code can block the main one, where no IPC event would ever arrive.
const HOST_PIPE = 3

const end = () => {
  try {
    // The worker leads its own process group on POSIX, so this ends the processes its tools started too.
    process.kill(-process.pid, "SIGKILL")
  } catch {
    process.kill(process.pid, "SIGKILL")
  }
}

new Socket({ fd: HOST_PIPE }).on("close", end).on("error", end).resume()
