#!/usr/bin/env node

import { connect } from "node:net"
import process from "node:process"

// M4-3b fix round 2, F7: the HTTP/1.1 client that fetch cannot be. It writes the base64 bytes it is given on one
// connection at once, so the server reads them as pipelined requests, and prints every byte the server sent, base64
// encoded, once the server closes the connection.
const [port = "", wire = ""] = process.argv.slice(2)
const chunks: Array<Buffer> = []
const socket = connect(Number(port), "127.0.0.1", () => socket.write(Buffer.from(wire, "base64")))
socket.on("data", (chunk) => chunks.push(chunk))
socket.on("close", () => process.stdout.write(`${Buffer.concat(chunks).toString("base64")}\n`))
setTimeout(() => socket.destroy(), 5000).unref()
