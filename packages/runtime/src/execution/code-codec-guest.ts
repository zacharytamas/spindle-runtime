import {
  MAX_LOG_BYTES,
  MAX_LOGS,
  MAX_TRANSFER_BYTES,
  MAX_TRANSFER_DEPTH,
  MAX_TRANSFER_NODES,
} from "#runtime/execution/code-protocol.ts"

// Code execution design note rule 15: the encoding code-marshal.ts defines, inside the sandbox. It runs before any user
// code so it keeps the isolate's own intrinsics. It reads values only through those intrinsics and index loops, since
// user code can replace an iterator or a prototype method, and it builds every list with defineProperty, so a setter on
// Array.prototype never sees one. Whatever user code still reaches, such as a toJSON, changes only its own value, and
// the host decodes the result as untrusted input. It returns the codec the Worker drives: encode, decode, error, and the
// sandbox halves of the bridge.
export const SANDBOX_CODEC = String.raw`(() => {
  "use strict"
  const MAX_DEPTH = ${MAX_TRANSFER_DEPTH}, MAX_NODES = ${MAX_TRANSFER_NODES}, MAX_BYTES = ${MAX_TRANSFER_BYTES}
  const MAX_LOGS = ${MAX_LOGS}, MAX_LOG_BYTES = ${MAX_LOG_BYTES}
  const { create, defineProperty, freeze, getOwnPropertyDescriptor, getPrototypeOf, is, keys } = Object
  const TOO_LARGE = create(null)
  const { apply } = Reflect
  const { isArray } = Array
  const { parse, stringify } = JSON
  const { isFinite, isInteger } = Number
  const toText = String, toBigInt = BigInt, NativeArray = Array, NativeMap = Map, NativeSet = Set
  const NativeDate = Date, NativeRegExp = RegExp, NativeBuffer = ArrayBuffer, NativeError = Error, Bytes = Uint8Array
  const NativePromise = Promise
  const ignore = () => {}
  const getter = (prototype, key) => getOwnPropertyDescriptor(prototype, key).get
  const typed = getPrototypeOf(Int8Array.prototype)
  const intrinsics = {
    object: Object.prototype, promise: Promise.prototype, map: Map.prototype, set: Set.prototype, date: Date.prototype,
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
    resolve: Promise.resolve, then: Promise.prototype.then, indexOf: String.prototype.indexOf,
    slice: String.prototype.slice, includes: String.prototype.includes, join: Array.prototype.join,
  }
  const charCodeAt = Function.prototype.call.bind(String.prototype.charCodeAt)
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

  // A stack without the lines of frames in this script.
  const withoutLockdown = (stack) => {
    const kept = []
    for (let from = 0; from <= stack.length;) {
      let end = call(intrinsics.indexOf, stack, "\n", from)
      if (end === -1) end = stack.length
      const line = call(intrinsics.slice, stack, from, end)
      if (!call(intrinsics.includes, line, "<lockdown>")) push(kept, line)
      from = end + 1
    }
    return call(intrinsics.join, kept, "\n")
  }
  const makeError = (name, message) => {
    const Type = errorTypes[name] ?? NativeError
    const error = new Type(message)
    if (Type === NativeError && name !== "Error") defineProperty(error, "name", { ...field(name), enumerable: false })
    const { stack } = error
    if (typeof stack === "string") defineProperty(error, "stack", { ...field(withoutLockdown(stack)), enumerable: false })
    return error
  }
  const refuse = (what) => { throw makeError("SerializationError", what + " cannot be transferred") }
  const count = (state, bytes) => {
    state.bytes += bytes
    if (state.bytes > state.limit) {
      if (state.tooLarge !== undefined) throw state.tooLarge
      refuse("A value larger than " + state.limit + " bytes")
    }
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
  // The bytes TextEncoder writes for text: a lone surrogate becomes U+FFFD, three bytes.
  const utf8 = (text, limit) => {
    let bytes = 0
    for (let i = 0; i < text.length; i++) {
      const unit = charCodeAt(text, i)
      if (unit < 0x80) bytes += 1
      else if (unit < 0x800) bytes += 2
      else if (unit >= 0xd800 && unit < 0xdc00 && i + 1 < text.length && (charCodeAt(text, i + 1) & 0xfc00) === 0xdc00) {
        bytes += 4
        i++
      } else bytes += 3
      if (bytes > limit) return bytes
    }
    return bytes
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
    return getPrototypeOf(value) === intrinsics.dataView && brand(intrinsics.viewBuffer, value) ? "DataView" : undefined
  }
  const encodeView = (state, value, kind) => {
    const dataView = kind === "DataView"
    const buffer = call(dataView ? intrinsics.viewBuffer : intrinsics.typedBuffer, value)
    if (!brand(intrinsics.bufferLength, buffer)) refuse("A view of a SharedArrayBuffer")
    if (intrinsics.detached && call(intrinsics.detached, buffer)) refuse("A view of a detached ArrayBuffer")
    const offset = call(dataView ? intrinsics.viewOffset : intrinsics.typedOffset, value)
    const length = call(dataView ? intrinsics.viewLength : intrinsics.typedLength, value)
    const node = ["v", kind, 0, 0, length]
    push(state.views, { node, buffer, offset, length, align: kinds[kind].size })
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
    if (getPrototypeOf(value) === intrinsics.promise) {
      if (!state.bridges) refuse("A promise")
      try { call(intrinsics.then, value, ignore, ignore) } catch { refuse("A class instance") }
      push(state.promises, value)
      return add(state, value, ["p", state.promises.length - 1])
    }
    if (isArray(value)) return encodeArray(state, value, depth)
    const prototype = getPrototypeOf(value)
    if (prototype === null || prototype === intrinsics.object) return encodeRecord(state, value, prototype, depth)
    return encodeBuiltIn(state, value, prototype, depth)
  }

  // A run's copy starts with zeros up to its start modulo its widest element, so every view's offset stays aligned.
  const flush = (state, buffer, cluster) => {
    if (cluster === undefined) return
    const { start, members } = cluster, length = cluster.end - start
    let align = 1
    for (let i = 0; i < members.length; i++) if (members[i].align > align) align = members[i].align
    const pad = start % align
    count(state, pad + length)
    const copy = new NativeBuffer(pad + length)
    call(intrinsics.bytesSet, new Bytes(copy), new Bytes(buffer, start, length), pad)
    push(state.buffers, copy)
    const node = add(state, undefined, ["b", state.buffers.length - 1])
    for (let i = 0; i < members.length; i++) {
      members[i].node[2] = node
      members[i].node[3] = members[i].offset - start + pad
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
  // Rule 16: a sandbox promise keeps one id for the run. It is watched only once a value transfer succeeds, and its
  // settlement goes to promised, the native bridge callback passed to watchPromises.
  const promiseIds = new NativeMap()
  let nextPromise = 0
  const answer = (native, id) => [
    (value) => {
      let encoded
      try { encoded = encode(value, true) } catch (error) { native(id, false, describe(error)); return }
      native(id, true, encoded)
    },
    (error) => { native(id, false, describe(error)) },
  ]
  const promiseIdsOf = (promises, promised) => {
    const ids = []
    for (let i = 0; i < promises.length; i++) {
      let id = call(intrinsics.mapGet, promiseIds, promises[i])
      if (id === undefined) {
        id = nextPromise++
        call(intrinsics.mapSet, promiseIds, promises[i], id)
        const [succeed, fail] = answer(promised, id)
        call(intrinsics.then, promises[i], succeed, fail)
      }
      push(ids, id)
    }
    return ids
  }
  const encodeWith = (value, bridges, limit, tooLarge) => {
    const state = {
      payload: [0], seen: new NativeMap(), buffers: [], fns: [], promises: [], views: [], bridges, bytes: 0,
      limit, tooLarge,
    }
    state.payload[0] = encodeValue(state, value, 1)
    linkViews(state)
    const json = stringify(state.payload)
    let total = 0
    for (let i = 0; i < state.buffers.length; i++) total += call(intrinsics.bufferLength, state.buffers[i])
    // Each UTF-16 code unit is one to three UTF-8 bytes, so only text that could be too large is counted exactly.
    const units = typeof json === "string" ? json.length : 0
    if (total + units * 3 > limit) total += units > limit - total ? units : utf8(json, limit - total)
    if (total > limit) {
      if (tooLarge !== undefined) throw tooLarge
      refuse("A value larger than " + limit + " bytes")
    }
    return [json, state.buffers, state.fns, state.promises]
  }
  const encode = (value, bridges) => encodeWith(value, bridges, MAX_BYTES, undefined)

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
  const transferSize = (encoded, limit) => {
    const [json, buffers] = encoded
    let total = 0
    for (let i = 0; i < buffers.length; i++) total += call(intrinsics.bufferLength, buffers[i])
    if (total > limit) return total
    const units = typeof json === "string" ? json.length : 0
    return total + (units > limit - total ? units : utf8(json, limit - total))
  }
  // Each encoded log part is a list of consecutive arguments: all of them, so shared references survive, or one.
  const encodeLogged = (value, limit) => {
    let encoded
    try { encoded = encodeWith([value], false, limit, TOO_LARGE) } catch (error) {
      if (error === TOO_LARGE) return undefined
    }
    if (encoded === undefined) {
      try { encoded = encodeWith([format(value)], false, limit, TOO_LARGE) } catch { return undefined }
    }
    const size = transferSize(encoded, limit)
    return size > limit ? undefined : [encoded, size]
  }
  return freeze({
    encode, decode, error: makeError, watchPromises: promiseIdsOf,
    hostFunction: (native, id) => (...args) => native(id, encode(args, true)),
    report: (native) => (value) => { native(encode(value, false)) },
    console: (native) => {
      let logged = 0
      let loggedBytes = 0
      const method = (level) => (...args) => {
        const remaining = MAX_LOG_BYTES - loggedBytes
        if (logged >= MAX_LOGS || remaining <= 0) return
        const encoded = []
        let size = 0
        let whole
        try { whole = encodeWith(args, false, remaining, TOO_LARGE) } catch (error) {
          if (error === TOO_LARGE) return
        }
        if (whole !== undefined) {
          size = transferSize(whole, remaining)
          if (size > remaining) return
          push(encoded, whole)
        } else {
          for (let i = 0; i < args.length; i++) {
            const part = encodeLogged(args[i], remaining - size)
            if (part === undefined) return
            push(encoded, part[0])
            size += part[1]
          }
        }
        logged++
        loggedBytes += size
        native(level, encoded)
      }
      return freeze({ log: method("log"), info: method("info"), warn: method("warn"), error: method("error"),
        debug: method("debug") })
    },
    invoke: (native, id, fn, args) => {
      const [succeed, fail] = answer(native, id)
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
