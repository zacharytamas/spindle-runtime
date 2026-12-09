#!/usr/bin/env node

import { connect } from "node:net"
import process from "node:process"
import { createInterface } from "node:readline"

// M5-1: the WebSocket client that a test drives and the global WebSocket cannot be. It can write any bytes, and it can
// stop reading, so the server's buffer fills. It reads one command per line of standard input:
//   {"op":"write","bytes":base64} writes the bytes as they are, such as a handshake.
//   {"op":"text","data":string} writes one masked text frame, of less than 64 KiB.
//   {"op":"pause"} stops reading the connection and prints paused, and {"op":"resume"} reads it again.
//   {"op":"count"} prints count with the bytes taken from the kernel so far, including any not yet read.
// It prints one event per line: connected with its local port, head with the response head, frame with each frame's
// opcode and its text or close code, and closed with the bytes after a head other than 101.
const [port = "", limitMs = "20000"] = process.argv.slice(2)
const print = (event: object) => process.stdout.write(`${JSON.stringify(event)}\n`)

const frame = (payload: Buffer) => {
  const mask = Buffer.from([0x5a, 0x17, 0xc3, 0x81])
  const size =
    payload.length < 126
      ? Buffer.from([0x80 | payload.length])
      : Buffer.from([0x80 | 126, payload.length >> 8, payload.length & 0xff])
  const masked = payload.map((byte, at) => byte ^ (mask[at % 4] ?? 0))
  return Buffer.concat([Buffer.from([0x81]), size, mask, masked])
}

let received = Buffer.alloc(0)
let head: string | undefined
// Reads every whole frame in received. A server frame is never masked.
const readFrames = () => {
  for (;;) {
    if (received.length < 2) {
      return
    }
    const opcode = (received[0] ?? 0) & 0x0f
    let size = (received[1] ?? 0) & 0x7f
    let start = 2
    if (size === 126) {
      ;[size, start] = [received.length < 4 ? Infinity : received.readUInt16BE(2), 4]
    } else if (size === 127) {
      ;[size, start] = [received.length < 10 ? Infinity : Number(received.readBigUInt64BE(2)), 10]
    }
    if (received.length < start + size) {
      return
    }
    const payload = received.subarray(start, start + size)
    received = received.subarray(start + size)
    if (opcode === 8) {
      print({ op: "frame", opcode, code: payload.length >= 2 ? payload.readUInt16BE(0) : null })
    } else {
      print({ op: "frame", opcode, text: payload.toString("utf8") })
    }
  }
}

const socket = connect(Number(port), "127.0.0.1", () => print({ op: "connected", port: socket.localPort }))
socket.on("data", (chunk) => {
  received = Buffer.concat([received, chunk])
  if (head === undefined) {
    const end = received.indexOf("\r\n\r\n")
    if (end === -1) {
      return
    }
    head = received.subarray(0, end).toString("latin1")
    received = received.subarray(end + 4)
    print({ op: "head", head })
  }
  if (head.startsWith("HTTP/1.1 101 ")) {
    readFrames()
  }
})
socket.on("error", () => {
  // The close event that follows reports the disconnect.
})
socket.on("close", () => {
  print({ op: "closed", rest: head?.startsWith("HTTP/1.1 101 ") ? "" : received.toString("latin1") })
  // Exiting would drop output that a pipe has not taken yet, so the process ends once nothing holds it.
  commands.close()
  process.stdin.destroy()
})

const commands = createInterface({ input: process.stdin })
commands.on("line", (line) => {
  const command = JSON.parse(line)
  if (command.op === "write") {
    socket.write(Buffer.from(command.bytes, "base64"))
  } else if (command.op === "text") {
    socket.write(frame(Buffer.from(command.data, "utf8")))
  } else if (command.op === "pause") {
    socket.pause()
    print({ op: "paused" })
  } else if (command.op === "resume") {
    socket.resume()
  } else if (command.op === "count") {
    print({ op: "count", bytes: socket.bytesRead })
  }
})
process.stdin.on("end", () => socket.destroy())
setTimeout(() => socket.destroy(), Number(limitMs)).unref()
