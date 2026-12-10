import {
  MAX_LOGS,
  MAX_TRANSFER_BYTES,
  MAX_TRANSFER_DEPTH,
  MAX_TRANSFER_NODES,
} from "#runtime/execution/code-protocol.ts"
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
}

interface Encoder {
  readonly payload: unknown[]
  readonly seen: Map<object, number>
  readonly buffers: ArrayBuffer[]
  readonly fns: number[]
  readonly promises: number[]
  readonly views: ViewEntry[]
  readonly bridges: Bridges | undefined
  // An estimate that never exceeds the encoded size: one per slot, plus string lengths and buffer bytes.
  bytes: number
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
      count(e, value.length)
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
    count(e, key.length)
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
  if (typeof kind !== "string" || !VIEWS.has(kind)) {
    return refuse(`A ${typeof kind === "string" ? kind : "view"} cannot be transferred`)
  }
  const { buffer, byteOffset, byteLength } = value
  if (Object.getPrototypeOf(buffer) !== ArrayBuffer.prototype) {
    return refuse("A view of a SharedArrayBuffer cannot be transferred")
  }
  if (Reflect.get(buffer, "detached") === true) {
    return refuse("A view of a detached ArrayBuffer cannot be transferred")
  }
  const node: unknown[] = ["v", kind, 0, 0, byteLength]
  e.views.push({ node, buffer: buffer as ArrayBuffer, offset: byteOffset, length: byteLength })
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

// Views over a buffer that is not itself in the value: each run of overlapping views gets a copy of only its bytes.
const clusters = (views: readonly ViewEntry[]) => {
  const out: Cluster[] = []
  for (const view of views.toSorted((a, b) => a.offset - b.offset)) {
    const start = view.offset
    const end = start + view.length
    const last = view.length === 0 ? undefined : out.findLast((cluster) => cluster.end > cluster.start)
    if (last !== undefined && start < last.end && last.start < end) {
      last.end = Math.max(last.end, end)
      last.members.push(view)
    } else {
      out.push({ start, end, members: [view] })
    }
  }
  return out
}

const linkViews = (e: Encoder) => {
  const groups = new Map<ArrayBuffer, ViewEntry[]>()
  for (const view of e.views) {
    groups.set(view.buffer, [...(groups.get(view.buffer) ?? []), view])
  }
  for (const [buffer, views] of groups) {
    const whole = e.seen.get(buffer)
    const runs = whole === undefined ? clusters(views) : [{ start: 0, end: buffer.byteLength, members: views }]
    for (const { start, end, members } of runs) {
      const node = whole ?? add(e, undefined, ["b", e.buffers.push(buffer.slice(start, end)) - 1])
      if (whole === undefined) {
        count(e, end - start)
      }
      for (const view of members) {
        view.node[2] = node
        view.node[3] = view.offset - start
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

// The size a transfer counts against a budget: its JSON text, one byte per UTF-16 code unit, and its buffers' bytes.
export const transferBytes = (transfer: Transfer) =>
  transfer.buffers.reduce((total, buffer) => total + buffer.byteLength, transfer.json.length)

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
  for (let queued = d.queue.shift(); queued !== undefined; queued = d.queue.shift()) {
    fill(d, ...queued)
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

// Rule 15: the same encoding inside the sandbox, run before any user code so it keeps the isolate's own intrinsics. It
// reads values only through those intrinsics and index loops, since user code can replace an iterator or a prototype
// method, and it builds every list with defineProperty, so a setter on Array.prototype never sees one. Whatever user code
// still reaches, such as a toJSON, changes only its own value, and the host decodes the result as untrusted input. It
// returns the codec the Worker drives: encode, decode, error, and the sandbox halves of the bridge.
export const SANDBOX_CODEC = String.raw`(() => {
  "use strict"
  const MAX_DEPTH = ${MAX_TRANSFER_DEPTH}, MAX_NODES = ${MAX_TRANSFER_NODES}, MAX_BYTES = ${MAX_TRANSFER_BYTES}
  const MAX_LOGS = ${MAX_LOGS}
  const { create, defineProperty, freeze, getOwnPropertyDescriptor, getPrototypeOf, is, keys } = Object
  const { apply } = Reflect
  const { isArray } = Array
  const { parse, stringify } = JSON
  const { isFinite, isInteger } = Number
  const toText = String, toBigInt = BigInt, NativeArray = Array, NativeMap = Map, NativeSet = Set
  const NativeDate = Date, NativeRegExp = RegExp, NativeBuffer = ArrayBuffer, NativeError = Error, Bytes = Uint8Array
  const NativePromise = Promise
  const getter = (prototype, key) => getOwnPropertyDescriptor(prototype, key).get
  const typed = getPrototypeOf(Int8Array.prototype)
  const intrinsics = {
    object: Object.prototype, map: Map.prototype, set: Set.prototype, date: Date.prototype,
    regexp: RegExp.prototype, buffer: ArrayBuffer.prototype, dataView: DataView.prototype,
    mapGet: Map.prototype.get, mapSet: Map.prototype.set, mapEach: Map.prototype.forEach,
    setAdd: Set.prototype.add, setEach: Set.prototype.forEach, sort: Array.prototype.sort,
    mapSize: getter(Map.prototype, "size"), setSize: getter(Set.prototype, "size"), time: Date.prototype.getTime,
    source: getter(RegExp.prototype, "source"), flags: getter(RegExp.prototype, "flags"),
    bufferLength: getter(ArrayBuffer.prototype, "byteLength"), detached: getter(ArrayBuffer.prototype, "detached"),
    typedName: getter(typed, Symbol.toStringTag), typedBuffer: getter(typed, "buffer"),
    typedOffset: getter(typed, "byteOffset"), typedLength: getter(typed, "byteLength"),
    viewBuffer: getter(DataView.prototype, "buffer"), viewOffset: getter(DataView.prototype, "byteOffset"),
    viewLength: getter(DataView.prototype, "byteLength"), bytesSet: Uint8Array.prototype.set,
    resolve: Promise.resolve, then: Promise.prototype.then,
  }
  const kinds = create(null)
  for (const [View, size] of [[Int8Array, 1], [Uint8Array, 1], [Uint8ClampedArray, 1], [Int16Array, 2],
    [Uint16Array, 2], [Int32Array, 4], [Uint32Array, 4], [Float32Array, 4], [Float64Array, 8], [BigInt64Array, 8],
    [BigUint64Array, 8], [DataView, 1]]) {
    kinds[View.name] = { View, size }
  }
  const specials = create(null)
  specials.NaN = NaN; specials.Infinity = Infinity; specials["-Infinity"] = -Infinity; specials["-0"] = -0
  const errorTypes = create(null)
  for (const type of [Error, EvalError, RangeError, ReferenceError, SyntaxError, TypeError, URIError]) {
    errorTypes[type.name] = type
  }
  const field = (value) => ({ value, writable: true, enumerable: true, configurable: true })
  const put = (list, index, value) => { defineProperty(list, index, field(value)) }
  const push = (list, value) => { put(list, list.length, value) }
  const call = (method, self, ...args) => apply(method, self, args)
  const brand = (method, value) => { try { call(method, value); return true } catch { return false } }

  const makeError = (name, message) => {
    const Type = errorTypes[name] ?? NativeError
    const error = new Type(message)
    if (Type === NativeError && name !== "Error") defineProperty(error, "name", { ...field(name), enumerable: false })
    return error
  }
  const refuse = (what) => { throw makeError("SerializationError", what + " cannot be transferred") }
  const count = (state, bytes) => {
    state.bytes += bytes
    if (state.bytes > MAX_BYTES) refuse("A value larger than " + MAX_BYTES + " bytes")
  }
  const add = (state, value, node) => {
    const index = state.payload.length
    push(state.payload, node)
    if (index > MAX_NODES) refuse("A value with more than " + MAX_NODES + " objects")
    if (value !== undefined) call(intrinsics.mapSet, state.seen, value, index)
    return index
  }
  const copyBytes = (buffer, start, length) => {
    const out = new NativeBuffer(length)
    call(intrinsics.bytesSet, new Bytes(out), new Bytes(buffer, start, length))
    return out
  }
  const isIndex = (key, length) => {
    const index = +key
    return toText(index) === key && isInteger(index) && index >= 0 && index < length
  }

  const encodeValue = (state, value, depth) => {
    count(state, 1)
    const type = typeof value
    if (type === "string") { count(state, value.length); return value }
    if (type === "number") return isFinite(value) && !is(value, -0) ? value : [3, is(value, -0) ? "-0" : toText(value)]
    if (type === "boolean" || value === null) return value
    if (type === "undefined") return [1]
    if (type === "bigint") return [2, toText(value)]
    if (type === "symbol") refuse("A symbol")
    return [0, encodeObject(state, value, depth)]
  }
  const encodeRecord = (state, value, prototype, depth) => {
    const node = ["o", prototype === null ? 1 : 0]
    const index = add(state, value, node)
    const names = keys(value)
    for (let i = 0; i < names.length; i++) {
      const key = names[i]
      count(state, key.length)
      push(node, key)
      push(node, encodeValue(state, value[key], depth + 1))
    }
    return index
  }
  const encodeArray = (state, value, depth) => {
    const { length } = value
    if (!isInteger(length) || length < 0 || length > 4294967295) refuse("An array with an invalid length")
    const names = keys(value)
    let present = 0
    for (let i = 0; i < names.length; i++) if (isIndex(names[i], length)) present++
    const dense = present === length
    const node = dense ? ["a"] : ["A", length]
    const index = add(state, value, node)
    if (dense) {
      for (let i = 0; i < length; i++) push(node, encodeValue(state, value[i], depth + 1))
      return index
    }
    for (let i = 0; i < names.length; i++) {
      const key = names[i]
      if (!isIndex(key, length)) continue
      push(node, +key)
      push(node, encodeValue(state, value[key], depth + 1))
    }
    return index
  }
  const encodeEntries = (state, value, tag, each, depth) => {
    const node = [tag]
    const index = add(state, value, node)
    call(each, value, (entry, key) => {
      if (tag === "m") push(node, encodeValue(state, key, depth + 1))
      push(node, encodeValue(state, entry, depth + 1))
    })
    return index
  }
  const encodeBuffer = (state, value) => {
    if (intrinsics.detached && call(intrinsics.detached, value)) refuse("A detached ArrayBuffer")
    const length = call(intrinsics.bufferLength, value)
    count(state, length)
    push(state.buffers, copyBytes(value, 0, length))
    return add(state, value, ["b", state.buffers.length - 1])
  }
  const viewKind = (value) => {
    const name = call(intrinsics.typedName, value)
    if (name !== undefined) return kinds[name] ? name : refuse("A " + name)
    return getPrototypeOf(value) === intrinsics.dataView && brand(intrinsics.viewLength, value) ? "DataView" : undefined
  }
  const encodeView = (state, value, kind) => {
    const dataView = kind === "DataView"
    const buffer = call(dataView ? intrinsics.viewBuffer : intrinsics.typedBuffer, value)
    if (!brand(intrinsics.bufferLength, buffer)) refuse("A view of a SharedArrayBuffer")
    if (intrinsics.detached && call(intrinsics.detached, buffer)) refuse("A view of a detached ArrayBuffer")
    const offset = call(dataView ? intrinsics.viewOffset : intrinsics.typedOffset, value)
    const length = call(dataView ? intrinsics.viewLength : intrinsics.typedLength, value)
    const node = ["v", kind, 0, 0, length]
    push(state.views, { node, buffer, offset, length })
    return add(state, value, node)
  }
  const encodeBuiltIn = (state, value, prototype, depth) => {
    if (prototype === intrinsics.map && brand(intrinsics.mapSize, value)) {
      return encodeEntries(state, value, "m", intrinsics.mapEach, depth)
    }
    if (prototype === intrinsics.set && brand(intrinsics.setSize, value)) {
      return encodeEntries(state, value, "s", intrinsics.setEach, depth)
    }
    if (prototype === intrinsics.date && brand(intrinsics.time, value)) {
      return add(state, value, ["d", encodeValue(state, call(intrinsics.time, value), depth)])
    }
    if (prototype === intrinsics.regexp && brand(intrinsics.source, value)) {
      const source = call(intrinsics.source, value)
      count(state, source.length)
      return add(state, value, ["r", source, call(intrinsics.flags, value)])
    }
    if (prototype === intrinsics.buffer && brand(intrinsics.bufferLength, value)) return encodeBuffer(state, value)
    const kind = viewKind(value)
    return kind === undefined ? refuse("A class instance") : encodeView(state, value, kind)
  }
  const encodeObject = (state, value, depth) => {
    const known = call(intrinsics.mapGet, state.seen, value)
    if (known !== undefined) return known
    if (depth > MAX_DEPTH) refuse("A value nested deeper than " + MAX_DEPTH + " levels")
    if (typeof value === "function") {
      if (!state.bridges) refuse("A function")
      push(state.fns, value)
      return add(state, value, ["f", state.fns.length - 1])
    }
    if (isArray(value)) return encodeArray(state, value, depth)
    const prototype = getPrototypeOf(value)
    if (prototype === null || prototype === intrinsics.object) return encodeRecord(state, value, prototype, depth)
    return encodeBuiltIn(state, value, prototype, depth)
  }

  const flush = (state, buffer, cluster) => {
    if (cluster === undefined) return
    const length = cluster.end - cluster.start
    count(state, length)
    push(state.buffers, copyBytes(buffer, cluster.start, length))
    const node = add(state, undefined, ["b", state.buffers.length - 1])
    for (let i = 0; i < cluster.members.length; i++) {
      const member = cluster.members[i]
      member.node[2] = node
      member.node[3] = member.offset - cluster.start
    }
  }
  const link = (state, list, buffer) => {
    const whole = call(intrinsics.mapGet, state.seen, buffer)
    if (whole !== undefined) {
      for (let i = 0; i < list.length; i++) { list[i].node[2] = whole; list[i].node[3] = list[i].offset }
      return
    }
    call(intrinsics.sort, list, (a, b) => a.offset - b.offset)
    let cluster
    for (let i = 0; i < list.length; i++) {
      const view = list[i]
      const start = view.offset, end = start + view.length
      if (view.length === 0) {
        flush(state, buffer, { start, end, members: [view] })
      } else if (cluster !== undefined && start < cluster.end && cluster.start < end) {
        if (end > cluster.end) cluster.end = end
        push(cluster.members, view)
      } else {
        flush(state, buffer, cluster)
        cluster = { start, end, members: [view] }
      }
    }
    flush(state, buffer, cluster)
  }
  const linkViews = (state) => {
    const groups = new NativeMap()
    for (let i = 0; i < state.views.length; i++) {
      const view = state.views[i]
      let list = call(intrinsics.mapGet, groups, view.buffer)
      if (list === undefined) { list = []; call(intrinsics.mapSet, groups, view.buffer, list) }
      push(list, view)
    }
    call(intrinsics.mapEach, groups, (list, buffer) => link(state, list, buffer))
  }
  const encode = (value, bridges) => {
    const state = { payload: [0], seen: new NativeMap(), buffers: [], fns: [], views: [], bridges, bytes: 0 }
    state.payload[0] = encodeValue(state, value, 1)
    linkViews(state)
    const json = stringify(state.payload)
    let total = typeof json === "string" ? json.length : 0
    for (let i = 0; i < state.buffers.length; i++) total += call(intrinsics.bufferLength, state.buffers[i])
    if (total > MAX_BYTES) refuse("A value larger than " + MAX_BYTES + " bytes")
    return [json, state.buffers, state.fns]
  }

  const read = (slot, values) => {
    if (slot === null || typeof slot !== "object") return slot
    const tag = slot[0]
    if (tag === 0) return values[slot[1]]
    if (tag === 2) return toBigInt(slot[1])
    return tag === 3 ? specials[slot[1]] : undefined
  }
  const shell = (node, buffers, fns, promises, values) => {
    const tag = node[0]
    if (tag === "o") return node[1] === 1 ? create(null) : {}
    if (tag === "a") return new NativeArray(node.length - 1)
    if (tag === "A") return new NativeArray(node[1])
    if (tag === "m") return new NativeMap()
    if (tag === "s") return new NativeSet()
    if (tag === "d") return new NativeDate(read(node[1], values))
    if (tag === "r") return new NativeRegExp(node[1], node[2])
    if (tag === "b") return buffers[node[1]]
    if (tag === "f") return fns[node[1]]
    return tag === "p" ? promises[node[1]] : undefined
  }
  const fill = (node, target, values) => {
    const tag = node[0]
    if (tag === "o" || tag === "A") {
      for (let i = 2; i < node.length; i += 2) defineProperty(target, node[i], field(read(node[i + 1], values)))
    } else if (tag === "a") {
      for (let i = 1; i < node.length; i++) defineProperty(target, i - 1, field(read(node[i], values)))
    } else if (tag === "m") {
      for (let i = 1; i < node.length; i += 2) call(intrinsics.mapSet, target, read(node[i], values), read(node[i + 1], values))
    } else if (tag === "s") {
      for (let i = 1; i < node.length; i++) call(intrinsics.setAdd, target, read(node[i], values))
    }
  }
  const decode = (json, buffers, fns, promises) => {
    const payload = parse(json)
    const values = new NativeArray(payload.length)
    for (let i = 1; i < payload.length; i++) put(values, i, shell(payload[i], buffers, fns, promises, values))
    for (let i = 1; i < payload.length; i++) {
      const node = payload[i]
      if (node[0] !== "v") continue
      const { View, size } = kinds[node[1]]
      put(values, i, new View(values[node[2]], node[3], node[4] / size))
    }
    for (let i = 1; i < payload.length; i++) fill(payload[i], values[i], values)
    return read(payload[0], values)
  }

  const describe = (error) => {
    let name = "Error", message
    try { const read = error?.name; if (typeof read === "string") name = read } catch {}
    try { const read = error?.message; message = typeof read === "string" ? read : toText(error) } catch {
      message = "The thrown value cannot be printed."
    }
    return [name, message]
  }
  const format = (value) => { try { return toText(value) } catch { return "[unprintable]" } }
  const encodeLogged = (value) => {
    try { return encode(value, false) } catch {}
    try { return encode(format(value), false) } catch { return encode("[unprintable]", false) }
  }
  return freeze({
    encode, decode, error: makeError,
    hostFunction: (native, id) => (...args) => native(id, encode(args, true)),
    report: (native) => (value) => { native(encode(value, false)) },
    console: (native) => {
      let logged = 0
      const method = (level) => (...args) => {
        if (logged >= MAX_LOGS) return
        logged++
        const encoded = []
        for (let i = 0; i < args.length; i++) push(encoded, encodeLogged(args[i]))
        native(level, encoded)
      }
      return freeze({ log: method("log"), info: method("info"), warn: method("warn"), error: method("error"),
        debug: method("debug") })
    },
    invoke: (native, id, fn, args) => {
      const fail = (error) => { native(id, false, describe(error)) }
      const succeed = (value) => {
        let encoded
        try { encoded = encode(value, true) } catch (error) { fail(error); return }
        native(id, true, encoded)
      }
      try {
        call(intrinsics.then, call(intrinsics.resolve, NativePromise, apply(fn, undefined, args)), succeed, fail)
      } catch (error) { fail(error) }
    },
    carrier: (globals, imports, report, console) => {
      const scope = globals ?? create(null)
      if (report !== undefined) defineProperty(scope, "report", field(report))
      if (console !== undefined) defineProperty(scope, "console", field(console))
      return freeze({ globals: scope, imports })
    },
  })
})()`
