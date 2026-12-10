import { MAX_TRANSFER_BYTES, MAX_TRANSFER_DEPTH, MAX_TRANSFER_NODES } from "#runtime/execution/code-protocol.ts"
import type { RunReply, Transfer, WireReply } from "#runtime/execution/code-protocol.ts"
import { SerializationError } from "#runtime/store/model.ts"
import { describeCause, everyIndex } from "#runtime/untrusted.ts"

// Code execution design note rule 15: the transfer encoding. A Transfer's json is [root, node1, node2, ...], where root
// and every value inside a node is a slot:
//   a string, boolean, null, or finite number other than -0, as itself;
//   [0, i] for node i; [1] for undefined; [2, digits] for a bigint; [3, "NaN" | "Infinity" | "-Infinity" | "-0"].
// A node is ["o", 1 if its prototype is null else 0, key, slot, ...], ["a", slot, ...] for an array without holes,
// ["A", length, index, slot, ...] for one with holes, ["m", key slot, value slot, ...], ["s", slot, ...],
// ["d", time slot], ["r", source, flags], ["b", buffer index], ["v", kind, buffer node, byteOffset, byteLength],
// ["f", function index], or ["p", promise index]. A view's buffer node holds only the bytes its caller may see: the whole
// buffer when the buffer itself is in the value, and otherwise each run of overlapping views' bytes.

const VIEWS = new Map<string, readonly [new (buffer: ArrayBuffer, offset: number, length: number) => unknown, number]>([
  ["Int8Array", [Int8Array, 1]],
  ["Uint8Array", [Uint8Array, 1]],
  ["Uint8ClampedArray", [Uint8ClampedArray, 1]],
  ["Int16Array", [Int16Array, 2]],
  ["Uint16Array", [Uint16Array, 2]],
  ["Int32Array", [Int32Array, 4]],
  ["Uint32Array", [Uint32Array, 4]],
  ["Float32Array", [Float32Array, 4]],
  ["Float64Array", [Float64Array, 8]],
  ["BigInt64Array", [BigInt64Array, 8]],
  ["BigUint64Array", [BigUint64Array, 8]],
  ["DataView", [DataView, 1]],
])

const SPECIAL = new Map<unknown, number>([
  ["NaN", Number.NaN],
  ["Infinity", Number.POSITIVE_INFINITY],
  ["-Infinity", Number.NEGATIVE_INFINITY],
  ["-0", -0],
])

const BIGINT = /^-?\d+$/u

// The %TypedArray% brand: the name of a typed array, Buffer included, and undefined for anything else.
const typedArrayName = Object.getOwnPropertyDescriptor(
  Object.getPrototypeOf(Int8Array.prototype),
  Symbol.toStringTag,
)?.get

const refuse = (message: string): never => {
  throw new SerializationError({ message })
}

// Gives each host function and host promise in a value its bridge id.
export interface Bridges {
  readonly fn: (value: unknown) => number
  readonly promise: (value: Promise<unknown>) => number
}

// Gives each bridge id in a transfer its value on this side.
export interface Bridged {
  readonly fn: (id: number) => unknown
  readonly promise: (id: number) => unknown
}

interface ViewEntry {
  readonly node: unknown[]
  readonly buffer: ArrayBuffer
  readonly offset: number
  readonly length: number
  // The view's element size, which its byteOffset must be a multiple of.
  readonly align: number
}

interface Encoder {
  readonly payload: unknown[]
  readonly seen: Map<object, number>
  readonly buffers: ArrayBuffer[]
  readonly fns: number[]
  readonly promises: number[]
  readonly views: ViewEntry[]
  readonly bridges: Bridges | undefined
  // An estimate that never exceeds the encoded size: one per slot, plus strings' UTF-8 bytes and buffer bytes.
  bytes: number
}

const ONE_BYTE = 0x80
const TWO_BYTES = 0x8_00
const THREE_BYTES = 0x1_00_00

// The bytes TextEncoder writes for text, without allocating. A lone surrogate is its own code point here and becomes
// U+FFFD there, three bytes either way.
const utf8Length = (text: string) => {
  let bytes = 0
  for (let at = 0; at < text.length; at++) {
    const point = text.codePointAt(at) ?? 0
    if (point < ONE_BYTE) {
      bytes += 1
    } else if (point < TWO_BYTES) {
      bytes += 2
    } else if (point < THREE_BYTES) {
      bytes += 3
    } else {
      bytes += 4
      at++
    }
  }
  return bytes
}

const count = (e: Encoder, bytes: number) => {
  e.bytes += bytes
  if (e.bytes > MAX_TRANSFER_BYTES) {
    refuse(`A value larger than ${MAX_TRANSFER_BYTES} bytes cannot be transferred`)
  }
}

const add = (e: Encoder, value: object | undefined, node: unknown[]) => {
  const index = e.payload.length
  e.payload.push(node)
  if (index > MAX_TRANSFER_NODES) {
    refuse(`A value with more than ${MAX_TRANSFER_NODES} objects cannot be transferred`)
  }
  if (value !== undefined) {
    e.seen.set(value, index)
  }
  return index
}

const special = (value: number) => (Object.is(value, -0) ? "-0" : String(value))

const encodeValue = (e: Encoder, value: unknown, depth: number): unknown => {
  count(e, 1)
  switch (typeof value) {
    case "string": {
      count(e, utf8Length(value))
      return value
    }
    case "number": {
      return Number.isFinite(value) && !Object.is(value, -0) ? value : [3, special(value)]
    }
    case "boolean": {
      return value
    }
    case "undefined": {
      return [1]
    }
    case "bigint": {
      return [2, String(value)]
    }
    case "symbol": {
      return refuse("A symbol cannot be transferred")
    }
    default: {
      return value === null ? null : [0, encodeObject(e, value as object, depth)]
    }
  }
}

const isIndex = (key: string, length: number) => {
  const index = Number(key)
  return String(index) === key && Number.isInteger(index) && index >= 0 && index < length
}

const encodeArray = (e: Encoder, value: readonly unknown[], depth: number) => {
  const keys = Object.keys(value).filter((key) => isIndex(key, value.length))
  const dense = keys.length === value.length
  const node: unknown[] = dense ? ["a"] : ["A", value.length]
  const index = add(e, value, node)
  for (const key of dense ? value.keys() : keys.map(Number)) {
    node.push(...(dense ? [] : [key]), encodeValue(e, value[key], depth + 1))
  }
  return index
}

const encodeRecord = (e: Encoder, value: object, depth: number) => {
  const node: unknown[] = ["o", Object.getPrototypeOf(value) === null ? 1 : 0]
  const index = add(e, value, node)
  for (const key of Object.keys(value)) {
    count(e, utf8Length(key))
    node.push(key, encodeValue(e, Reflect.get(value, key), depth + 1))
  }
  return index
}

const encodeBuffer = (e: Encoder, value: ArrayBuffer) => {
  if (Reflect.get(value, "detached") === true) {
    refuse("A detached ArrayBuffer cannot be transferred")
  }
  count(e, value.byteLength)
  e.buffers.push(value.slice(0, value.byteLength))
  return add(e, value, ["b", e.buffers.length - 1])
}

const encodeView = (e: Encoder, value: ArrayBufferView) => {
  const kind = value instanceof DataView ? "DataView" : typedArrayName?.call(value)
  const entry = typeof kind === "string" ? VIEWS.get(kind) : undefined
  if (entry === undefined) {
    return refuse(`A ${typeof kind === "string" ? kind : "view"} cannot be transferred`)
  }
  // A detached DataView throws on byteOffset, so its buffer is checked first.
  const { buffer } = value
  if (Object.getPrototypeOf(buffer) !== ArrayBuffer.prototype) {
    return refuse("A view of a SharedArrayBuffer cannot be transferred")
  }
  if (Reflect.get(buffer, "detached") === true) {
    return refuse("A view of a detached ArrayBuffer cannot be transferred")
  }
  const { byteOffset, byteLength } = value
  const node: unknown[] = ["v", kind, 0, 0, byteLength]
  e.views.push({ node, buffer: buffer as ArrayBuffer, offset: byteOffset, length: byteLength, align: entry[1] })
  return add(e, value, node)
}

const encodeEntries = (e: Encoder, value: object, tag: string, entries: Iterable<unknown>, depth: number) => {
  const node: unknown[] = [tag]
  const index = add(e, value, node)
  for (const entry of entries) {
    node.push(encodeValue(e, entry, depth + 1))
  }
  return index
}

const BUILT_INS = new Map<object, (e: Encoder, value: object, depth: number) => number>([
  [
    Map.prototype,
    (e, value, depth) => encodeEntries(e, value, "m", [...(value as Map<unknown, unknown>)].flat(), depth),
  ],
  [Set.prototype, (e, value, depth) => encodeEntries(e, value, "s", value as Set<unknown>, depth)],
  [Date.prototype, (e, value, depth) => add(e, value, ["d", encodeValue(e, (value as Date).getTime(), depth)])],
  [RegExp.prototype, (e, value) => add(e, value, ["r", (value as RegExp).source, (value as RegExp).flags])],
  [ArrayBuffer.prototype, (e, value) => encodeBuffer(e, value as ArrayBuffer)],
])

const encodeObject = (e: Encoder, value: object, depth: number): number => {
  const known = e.seen.get(value)
  if (known !== undefined) {
    return known
  }
  if (depth > MAX_TRANSFER_DEPTH) {
    return refuse(`A value nested deeper than ${MAX_TRANSFER_DEPTH} levels cannot be transferred`)
  }
  if (typeof value === "function" || value instanceof Promise) {
    const { bridges } = e
    if (bridges === undefined) {
      return refuse(`A ${typeof value === "function" ? "function" : "promise"} cannot be transferred here`)
    }
    const list = typeof value === "function" ? e.fns : e.promises
    list.push(typeof value === "function" ? bridges.fn(value) : bridges.promise(value as Promise<unknown>))
    return add(e, value, [typeof value === "function" ? "f" : "p", list.length - 1])
  }
  if (Array.isArray(value)) {
    return encodeArray(e, value, depth)
  }
  const prototype: unknown = Object.getPrototypeOf(value)
  if (prototype === null || prototype === Object.prototype) {
    return encodeRecord(e, value, depth)
  }
  const builtIn = typeof prototype === "object" ? BUILT_INS.get(prototype) : undefined
  if (builtIn !== undefined) {
    return builtIn(e, value, depth)
  }
  return ArrayBuffer.isView(value) ? encodeView(e, value) : refuse("A class instance cannot be transferred")
}

interface Cluster {
  readonly start: number
  end: number
  readonly members: ViewEntry[]
}

const maxAlign = (members: readonly ViewEntry[]) => {
  let align = 1
  for (const view of members) {
    if (view.align > align) {
      align = view.align
    }
  }
  return align
}

// Views over a buffer that is not itself in the value: each run of overlapping views gets a copy of only its bytes.
// The copy starts with zeros up to the run's start modulo its widest element, so every view's offset stays aligned.
const clusters = (views: readonly ViewEntry[]) => {
  const out: Cluster[] = []
  let last: Cluster | undefined
  for (const view of views.toSorted((a, b) => a.offset - b.offset)) {
    const start = view.offset
    const end = start + view.length
    if (view.length > 0 && last !== undefined && start < last.end && last.start < end) {
      last.end = Math.max(last.end, end)
      last.members.push(view)
    } else {
      const cluster = { start, end, members: [view] }
      out.push(cluster)
      if (view.length > 0) {
        last = cluster
      }
    }
  }
  return out
}

const linkViews = (e: Encoder) => {
  const groups = new Map<ArrayBuffer, ViewEntry[]>()
  for (const view of e.views) {
    let entries = groups.get(view.buffer)
    if (entries === undefined) {
      entries = []
      groups.set(view.buffer, entries)
    }
    entries.push(view)
  }
  for (const [buffer, views] of groups) {
    const whole = e.seen.get(buffer)
    const runs = whole === undefined ? clusters(views) : [{ start: 0, end: buffer.byteLength, members: views }]
    for (const { start, end, members } of runs) {
      const pad = whole === undefined ? start % maxAlign(members) : 0
      let node = whole
      if (node === undefined) {
        const copy = new ArrayBuffer(pad + end - start)
        new Uint8Array(copy, pad).set(new Uint8Array(buffer, start, end - start))
        count(e, copy.byteLength)
        node = add(e, undefined, ["b", e.buffers.push(copy) - 1])
      }
      for (const view of members) {
        view.node[2] = node
        view.node[3] = view.offset - start + pad
      }
    }
  }
}

// Rule 15: encodes a host value. Functions and promises cross only when bridges is given, as bridge ids.
export const encode = (value: unknown, bridges?: Bridges): Transfer => {
  const e: Encoder = {
    payload: [undefined],
    seen: new Map(),
    buffers: [],
    fns: [],
    promises: [],
    views: [],
    bridges,
    bytes: 0,
  }
  e.payload[0] = encodeValue(e, value, 1)
  linkViews(e)
  const transfer = { json: JSON.stringify(e.payload), buffers: e.buffers, fns: e.fns, promises: e.promises }
  if (transferBytes(transfer) > MAX_TRANSFER_BYTES) {
    refuse(`A value larger than ${MAX_TRANSFER_BYTES} bytes cannot be transferred`)
  }
  return transfer
}

// The size a transfer counts against a budget: the UTF-8 bytes of its JSON text and its buffers' bytes.
export const transferBytes = (transfer: Transfer) =>
  transfer.buffers.reduce((total, buffer) => total + buffer.byteLength, utf8Length(transfer.json))

const isId = (value: unknown, length: number): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value < length

interface Decoder {
  readonly payload: readonly unknown[]
  readonly values: unknown[]
  readonly transfer: Transfer
  readonly bridged: Bridged | undefined
  readonly queue: [number, number][]
  readonly visited: Set<number>
}

const node = (d: Decoder, index: number): readonly unknown[] => {
  const found = d.payload[index]
  return Array.isArray(found) ? found : refuse("A transfer holds a malformed node")
}

// Reads a slot, queueing each node it reaches for the first time at the depth it is reached.
const read = (d: Decoder, slot: unknown, depth: number): unknown => {
  if (slot === null || typeof slot !== "object") {
    return typeof slot === "symbol" || typeof slot === "function" ? refuse("A transfer holds a malformed slot") : slot
  }
  const [tag, data] = Array.isArray(slot) ? slot : []
  if (tag === 0 && isId(data, d.payload.length) && data > 0) {
    if (!d.visited.has(data)) {
      if (depth > MAX_TRANSFER_DEPTH) {
        refuse(`A value nested deeper than ${MAX_TRANSFER_DEPTH} levels cannot be transferred`)
      }
      d.visited.add(data)
      d.queue.push([data, depth])
    }
    return d.values[data]
  }
  if (tag === 1) {
    return undefined
  }
  if (tag === 2 && typeof data === "string" && BIGINT.test(data)) {
    return BigInt(data)
  }
  return tag === 3 && SPECIAL.has(data) ? SPECIAL.get(data) : refuse("A transfer holds a malformed slot")
}

const bridgedValue = (d: Decoder, kind: "fn" | "promise", local: unknown) => {
  const ids = kind === "fn" ? d.transfer.fns : d.transfer.promises
  const { bridged } = d
  if (bridged === undefined || !isId(local, ids.length)) {
    return refuse(`A ${kind === "fn" ? "function" : "promise"} cannot be transferred here`)
  }
  return bridged[kind](ids[local] ?? 0)
}

const shell = (d: Decoder, [tag, first, second]: readonly unknown[]): unknown => {
  switch (tag) {
    case "o": {
      return first === 1 ? Object.create(null) : {}
    }
    case "a": {
      return []
    }
    case "A": {
      return isId(first, 2 ** 32) ? new Array(first) : refuse("A transfer holds a malformed array")
    }
    case "m": {
      return new Map()
    }
    case "s": {
      return new Set()
    }
    case "d": {
      const time = read(d, first, 0)
      return typeof time === "number" ? new Date(time) : refuse("A transfer holds a malformed date")
    }
    case "r": {
      return typeof first === "string" && typeof second === "string" ? new RegExp(first, second) : refuse("A regexp")
    }
    case "b": {
      const buffer = isId(first, d.transfer.buffers.length) ? d.transfer.buffers[first] : undefined
      return buffer === undefined ? refuse("A transfer holds a malformed buffer") : buffer.slice(0, buffer.byteLength)
    }
    case "f": {
      return bridgedValue(d, "fn", first)
    }
    case "p": {
      return bridgedValue(d, "promise", first)
    }
    case "v": {
      return undefined
    }
    default: {
      return refuse("A transfer holds an unknown node")
    }
  }
}

const view = (d: Decoder, [, kind, buffer, offset, length]: readonly unknown[]) => {
  const entry = typeof kind === "string" ? VIEWS.get(kind) : undefined
  const target = isId(buffer, d.payload.length) && buffer > 0 ? node(d, buffer) : []
  const backing = isId(buffer, d.payload.length) ? d.values[buffer] : undefined
  if (entry === undefined || target[0] !== "b" || !(backing instanceof ArrayBuffer)) {
    return refuse("A transfer holds a malformed view")
  }
  const [View, size] = entry
  if (!isId(offset, 2 ** 53) || !isId(length, 2 ** 53) || length % size !== 0) {
    return refuse("A transfer holds a malformed view")
  }
  return new View(backing, offset, length / size)
}

const pairs = (list: readonly unknown[], from: number, each: (first: unknown, second: unknown) => void) => {
  for (let at = from; at < list.length; at += 2) {
    each(list[at], list[at + 1])
  }
}

const fill = (d: Decoder, index: number, depth: number) => {
  const target = d.values[index]
  const list = node(d, index)
  const child = (slot: unknown) => read(d, slot, depth + 1)
  if (target instanceof Map) {
    pairs(list, 1, (key, slot) => {
      target.set(child(key), child(slot))
    })
  } else if (target instanceof Set) {
    for (const slot of list.slice(1)) {
      target.add(child(slot))
    }
  } else if (Array.isArray(target) && list[0] === "a") {
    for (const slot of list.slice(1)) {
      target.push(child(slot))
    }
  } else if (Array.isArray(target)) {
    pairs(list, 2, (key, slot) => {
      target[isId(key, target.length) ? key : refuse("A transfer holds a malformed index")] = child(slot)
    })
  } else if (list[0] === "o") {
    pairs(list, 2, (key, slot) => {
      const value = child(slot)
      Object.defineProperty(target, typeof key === "string" ? key : refuse("A transfer holds a malformed key"), {
        value,
        writable: true,
        enumerable: true,
        configurable: true,
      })
    })
  }
}

const checkTransfer = (transfer: Transfer) => {
  const ids = (list: unknown) => Array.isArray(list) && everyIndex(list, (id) => isId(id, 2 ** 53))
  const wellFormed =
    typeof transfer.json === "string" &&
    Array.isArray(transfer.buffers) &&
    everyIndex(transfer.buffers, (buffer) => Object.getPrototypeOf(buffer) === ArrayBuffer.prototype) &&
    ids(transfer.fns) &&
    ids(transfer.promises)
  if (!wellFormed) {
    refuse("A transfer is malformed")
  }
  if (transferBytes(transfer) > MAX_TRANSFER_BYTES) {
    refuse(`A value larger than ${MAX_TRANSFER_BYTES} bytes cannot be transferred`)
  }
}

const decodeChecked = (transfer: Transfer, bridged: Bridged | undefined) => {
  checkTransfer(transfer)
  const payload: unknown = JSON.parse(transfer.json)
  if (!Array.isArray(payload) || payload.length === 0 || payload.length - 1 > MAX_TRANSFER_NODES) {
    return refuse("A transfer is malformed or holds too many objects")
  }
  const d: Decoder = { payload, values: [], transfer, bridged, queue: [], visited: new Set() }
  for (let index = 1; index < payload.length; index++) {
    d.values[index] = shell(d, node(d, index))
  }
  for (let index = 1; index < payload.length; index++) {
    if (node(d, index)[0] === "v") {
      d.values[index] = view(d, node(d, index))
    }
  }
  const root = read(d, payload[0], 1)
  let at = 0
  while (at < d.queue.length) {
    const queued = d.queue[at++]
    if (queued !== undefined) {
      fill(d, queued[0], queued[1])
    }
  }
  return root
}

// Rule 15: decodes a transfer into fresh host values, checking it as untrusted input. Each call copies every buffer, so
// two decodes of one transfer share nothing.
export const decode = (transfer: Transfer, bridged?: Bridged): unknown => {
  try {
    return decodeChecked(transfer, bridged)
  } catch (error) {
    if (error instanceof SerializationError) {
      throw error
    }
    throw new SerializationError({ message: `A transfer could not be decoded: ${describeCause(error)}` })
  }
}

// Rule 15: a reply with its result decoded. A result the host cannot decode fails the run.
export const decodeReply = (reply: WireReply): RunReply => {
  if (reply.status !== "success") {
    return reply
  }
  try {
    return { status: "success", result: decode(reply.result) }
  } catch (error) {
    return { status: "error", error: { name: "SerializationError", message: describeCause(error) } }
  }
}
