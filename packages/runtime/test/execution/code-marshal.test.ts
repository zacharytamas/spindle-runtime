import { describe, expect, it } from "@effect/vitest"
import type { CodeExecution } from "@standardagents/spec"
import { decode, encode } from "#runtime/execution/code-marshal.ts"
import { useCodeState } from "#runtime/test/execution/code-fixtures.ts"

const withCodeState = useCodeState()

const binary = () => ({
  signed: new Int8Array([-3]),
  unsigned: new Uint8Array([200]),
  clamped: new Uint8ClampedArray([254]),
  int16: new Int16Array([-301]),
  uint16: new Uint16Array([501]),
  int32: new Int32Array([-90_001]),
  uint32: new Uint32Array([90_001]),
  float32: new Float32Array([-1.5]),
  float64: new Float64Array([2.5]),
  bigSigned: new BigInt64Array([-5n]),
  bigUnsigned: new BigUint64Array([12n]),
  buffer: new Uint8Array([1, 8]).buffer,
  view: new DataView(new Uint8Array([2, 9]).buffer),
})

const graph = (buffers: ReturnType<typeof binary>) => {
  const shared = { value: 7 }
  const plain = { branch: shared, ["__proto__"]: { ownData: 3 } }
  const bare = Object.assign(Object.create(null), { branch: shared })
  const slots: unknown[] = []
  slots[1] = shared
  slots[2] = slots
  slots.length = 4
  const map = new Map<unknown, unknown>()
  const set = new Set<unknown>()
  map.set(shared, set)
  map.set(map, slots)
  set.add(map).add(set)
  const cycle: Record<string, unknown> = {}
  cycle.self = cycle
  Object.defineProperty(plain, "hidden", { value: 5 })
  return {
    plain,
    bare,
    slots,
    map,
    set,
    cycle,
    buffers,
    scalars: [5n, -0, Number.NaN, Infinity, -Infinity, null, undefined, true, "s"],
    date: new Date(123),
    invalid: new Date(Number.NaN),
    regex: /a+b/giu,
  }
}

// This self-contained observer runs in both realms, so each boundary is checked before the next copy.
const inspectGraph = (value: ReturnType<typeof graph>) => {
  const { plain, bare, slots, map, set, cycle, scalars, date, invalid, regex, buffers } = value
  return {
    scalars: [scalars[0] === 5n, Object.is(scalars[1], -0), Number.isNaN(scalars[2]), ...scalars.slice(3)],
    shape: [
      Object.getPrototypeOf(plain) === Object.prototype,
      Object.getPrototypeOf(bare) === null,
      Object.hasOwn(plain, "__proto__"),
      Object.getOwnPropertyDescriptor(plain, "__proto__")?.value.ownData,
      "ownData" in Object.prototype,
      "hidden" in plain,
    ],
    links: [
      bare.branch === plain.branch,
      slots[1] === plain.branch,
      slots[2] === slots,
      cycle.self === cycle,
      map.get(plain.branch) === set,
      map.get(map) === slots,
      [...map.keys()][0] === plain.branch,
      [...set][0] === map,
      [...set][1] === set,
    ],
    sparse: [slots.length, 0 in slots, 3 in slots],
    buffers: Object.values(buffers).map((view) => {
      if (view instanceof DataView) {
        return [view.constructor.name, view.getUint8(1)]
      }
      if (view instanceof ArrayBuffer) {
        return [view.constructor.name, ...new Uint8Array(view)]
      }
      return [view.constructor.name, ...view]
    }),
    builtins: [date.getTime(), Number.isNaN(invalid.getTime()), regex.source, regex.flags],
    value: plain.branch.value,
  }
}

const expectedGraph = {
  scalars: [true, true, true, Infinity, -Infinity, null, undefined, true, "s"],
  shape: [true, true, true, 3, false, false],
  links: Array.from({ length: 9 }, () => true),
  sparse: [4, false, false],
  buffers: [
    ["Int8Array", -3],
    ["Uint8Array", 200],
    ["Uint8ClampedArray", 254],
    ["Int16Array", -301],
    ["Uint16Array", 501],
    ["Int32Array", -90_001],
    ["Uint32Array", 90_001],
    ["Float32Array", -1.5],
    ["Float64Array", 2.5],
    ["BigInt64Array", -5n],
    ["BigUint64Array", 12n],
    ["ArrayBuffer", 1, 8],
    ["DataView", 9],
  ],
  builtins: [123, true, "a+b", "giu"],
  value: 7,
}

const makeViews = () => {
  const slab = new ArrayBuffer(8192)
  new Uint8Array(slab).fill(199)
  const small = new Uint8Array(slab, 128, 5)
  small.set([1, 2, 3, 4, 5])
  const backing = new ArrayBuffer(32)
  const overlap = new Uint8Array(backing, 8, 6)
  const words = new Int32Array(backing, 12, 2)
  const left = new Uint8Array(backing, 0, 4)
  const right = new Uint8Array(backing, 4, 4)
  const explicit = new ArrayBuffer(24)
  new Uint8Array(explicit)[23] = 77
  return { small, overlap, words, left, right, wholeView: new DataView(explicit, 7, 2), explicit }
}

const inspectViews = ({ small, overlap, words, left, right, wholeView, explicit }: ReturnType<typeof makeViews>) => {
  words[0] = -1
  return {
    small: [small.byteOffset, small.buffer.byteLength, ...new Uint8Array(small.buffer)],
    overlap: [
      overlap.buffer === words.buffer,
      overlap.byteOffset,
      words.byteOffset,
      words.buffer.byteLength,
      overlap[4],
    ],
    adjacent: [
      left.buffer === right.buffer,
      right.buffer === overlap.buffer,
      left.buffer === overlap.buffer,
      left.byteOffset,
      right.byteOffset,
      left.buffer.byteLength,
      right.buffer.byteLength,
    ],
    explicit: [
      wholeView.buffer === explicit,
      wholeView.byteOffset,
      wholeView.byteLength,
      explicit.byteLength,
      new Uint8Array(explicit)[23],
    ],
  }
}

const expectedViews = {
  small: [0, 5, 1, 2, 3, 4, 5],
  overlap: [true, 0, 4, 12, 255],
  adjacent: [false, false, false, 0, 0, 4, 4],
  explicit: [true, 7, 2, 24, 77],
}

// Two overlapping views over bytes 1 to 8 of a buffer whose bytes 0 and 8, outside both views, hold 0xee.
const makeAligned = () => {
  const buffer = new ArrayBuffer(12)
  const bytes = new Uint8Array(buffer)
  bytes[0] = 0xee
  bytes[1] = 7
  bytes[8] = 0xee
  return { bytes: new Uint8Array(buffer, 1, 7), word: new Uint32Array(buffer, 4, 1) }
}

const inspectAligned = ({ bytes, word }: ReturnType<typeof makeAligned>) => {
  word[0] = 0x01_02_03_04
  const copy = new Uint8Array(bytes.buffer)
  return [bytes.buffer === word.buffer, bytes.byteOffset, word.byteOffset, copy.length, copy[0], bytes[0], bytes[3]]
}

const expectedAligned = [true, 1, 4, 8, 0, 7, 4]

const detached = () => {
  const buffer = new ArrayBuffer(2)
  structuredClone(buffer, { transfer: [buffer] })
  return buffer
}

// Terminate an accidentally admitted run so the next case gets the same starting state.
const admissionOutcome = (start: () => CodeExecution) => {
  try {
    start().terminate()
    return "admitted"
  } catch (error) {
    return typeof error === "object" && error !== null && "name" in error ? error.name : "unnamed rejection"
  }
}

const deep = () => {
  let value: unknown = 0
  for (let i = 0; i < 258; i++) {
    value = { value }
  }
  return value
}

describe("runCode marshaling", () => {
  for (const route of ["globals", "imports", "execute.args"] as const) {
    it.effect(`copies graphs through ${route} and the final result`, () =>
      withCodeState(async (state) => {
        const input = graph(binary())
        const options = {
          globals: { globals: { value: input } },
          imports: { imports: { pkg: { value: input } } },
          "execute.args": { execute: { args: [input] } },
        }
        const start = route === "imports" ? 'import { value } from "pkg"' : ""
        const argument = route === "execute.args" ? "value" : ""
        const run = state.runCode(
          `${start}
          export default (${argument}) => {
            const observation = (${inspectGraph.toString()})(value)
            const frozen = [value, value.plain, value.slots].map(Object.isFrozen)
            ${route === "imports" ? "" : "value.plain.branch.value = 9"}
            return { observation, value, frozen }
          }`,
          { ...options[route], language: "javascript" },
        )
        input.plain.branch.value = 8
        const result = await run
        expect(result.status, result.error?.message).toBe("success")
        const copy = result.result as { observation: unknown; value: ReturnType<typeof graph>; frozen: boolean[] }
        expect(copy.observation).toStrictEqual(expectedGraph)
        expect(copy.frozen).toEqual(Array.from({ length: 3 }, () => route === "imports"))
        expect(inspectGraph(copy.value)).toStrictEqual({ ...expectedGraph, value: route === "imports" ? 7 : 9 })
        copy.value.plain.branch.value = 10
        expect(input.plain.branch.value).toBe(8)
      }),
    )
  }

  it.effect("freezes plain objects inside imported Map keys, Map values and Set members in every module", () =>
    withCodeState(async (state) => {
      const pkg = { map: new Map([[{ key: 1 }, { value: 2 }]]), set: new Set([{ member: 3 }]) }
      const observe = `import { map, set } from "pkg"
        const attempt = (o) => { try { o.n = 1; return "mutated" } catch (e) { return e.name } }
        const [[key, value]] = map
        const [member] = set
        export const outcomes = [attempt(key), attempt(value), attempt(member)]`
      const result = await state.runCode(
        `${observe}\nimport { outcomes as dep } from "./dep.js"\nexport default [outcomes, dep]`,
        { imports: { pkg }, modules: { "./dep.js": observe }, language: "javascript" },
      )
      const frozen = ["TypeError", "TypeError", "TypeError"]
      expect(result).toMatchObject({ status: "success", result: [frozen, frozen] })
    }),
  )

  it.effect("returns a guest-created cyclic graph with native host brands and identities", () =>
    withCodeState(async (state) => {
      const result = await state.runCode(`export default (${graph.toString()})((${binary.toString()})())`, {
        language: "javascript",
      })
      expect(result.status, result.error?.message).toBe("success")
      expect(result.result).toBeTypeOf("object")
      expect(inspectGraph(result.result as ReturnType<typeof graph>)).toStrictEqual(expectedGraph)
    }),
  )

  it.effect("preserves guest graphs in reports, sink deliveries and console arguments", () =>
    withCodeState(async (state) => {
      const received: unknown[] = []
      const result = await state.runCode(
        `
        const value = (${graph.toString()})((${binary.toString()})())
        report(value); console.info(value); value.plain.branch.value = 99
        export default 1`,
        {
          language: "javascript",
          report: (value) => {
            const copy = value as ReturnType<typeof graph>
            received.push(inspectGraph(copy))
            copy.plain.branch.value = 88
          },
        },
      )
      expect(result.status, result.error?.message).toBe("success")
      expect(received).toStrictEqual([expectedGraph])
      expect(result.reports.map((v) => inspectGraph(v as ReturnType<typeof graph>))).toStrictEqual([expectedGraph])
      expect(result.logs.map((log) => log.args.map((v) => inspectGraph(v as ReturnType<typeof graph>)))).toStrictEqual([
        [expectedGraph],
      ])
    }),
  )

  it.effect("copies graphs independently for call arguments and synchronous returns", () =>
    withCodeState(async (state) => {
      const observed: unknown[] = []
      let hostCopy: ReturnType<typeof graph> | undefined
      const result = await state.runCode(
        `const original = (${graph.toString()})((${binary.toString()})())
        const copy = exchange(original)
        const observation = (${inspectGraph.toString()})(copy)
        copy.plain.branch.value = 12
        export default [original.plain.branch.value, observation]`,
        {
          language: "javascript",
          globals: {
            exchange(value: ReturnType<typeof graph>) {
              observed.push(inspectGraph(value))
              hostCopy = value
              value.plain.branch.value = 11
              return value
            },
          },
        },
      )
      expect(result).toMatchObject({ status: "success", result: [7, { ...expectedGraph, value: 11 }] })
      expect(observed).toStrictEqual([expectedGraph])
      expect(hostCopy?.plain.branch.value).toBe(11)
    }),
  )

  it.effect("preserves the brands and bytes of every portable binary type", () =>
    withCodeState(async (state) => {
      const input = binary()
      const result = await state.runCode(
        `
        const describe = v => v instanceof DataView ? [v.constructor.name, v.getUint8(1)]
          : [v.constructor.name, ...(v instanceof ArrayBuffer ? new Uint8Array(v) : v)]
        export default { observed: Object.values(input).map(describe), copy: input }`,
        { globals: { input } },
      )
      expect(result.status, result.error?.message).toBe("success")
      const copy = result.result as { observed: unknown; copy: ReturnType<typeof binary> }
      expect(copy.observed).toEqual(expectedGraph.buffers)
      expect(copy.copy).toStrictEqual(input)
      copy.copy.view.setUint8(1, 19)
      expect(input.view.getUint8(1)).toBe(9)
    }),
  )

  it.effect("preserves only the authorized view intervals in each direction", () =>
    withCodeState(async (state) => {
      const views = makeViews()
      const result = await state.runCode(
        `
        export default { inbound: (${inspectViews.toString()})(views), outbound: (${makeViews.toString()})() }`,
        { globals: { views }, language: "javascript" },
      )
      expect(result.status, result.error?.message).toBe("success")
      const copy = result.result as { inbound: unknown; outbound: ReturnType<typeof makeViews> }
      expect(copy.inbound).toStrictEqual(expectedViews)
      expect(inspectViews(copy.outbound)).toStrictEqual(expectedViews)
      expect(views.words[0]).toBe(0)
    }),
  )

  it.effect("keeps partially copied views aligned in each direction without other bytes", () =>
    withCodeState(async (state) => {
      const views = makeAligned()
      const result = await state.runCode(
        `export default { inbound: (${inspectAligned.toString()})(views), outbound: (${makeAligned.toString()})() }`,
        { globals: { views }, language: "javascript" },
      )
      expect(result.status, result.error?.message).toBe("success")
      const copy = result.result as { inbound: unknown; outbound: ReturnType<typeof makeAligned> }
      expect(copy.inbound).toStrictEqual(expectedAligned)
      expect(inspectAligned(copy.outbound)).toStrictEqual(expectedAligned)
      expect(views.word[0]).toBe(0)
    }),
  )

  it.effect("refuses a detached DataView with SerializationError in each direction", () =>
    withCodeState(async (state) => {
      const buffer = new ArrayBuffer(2)
      const view = new DataView(buffer)
      structuredClone(buffer, { transfer: [buffer] })
      const admission = admissionOutcome(() => state.runCode("export default 1", { globals: { view } }))
      const result = await state.runCode(
        "const b = new ArrayBuffer(2); const v = new DataView(b); b.transfer(); export default () => v",
      )
      expect([admission, result.status, result.error?.name]).toEqual([
        "SerializationError",
        "error",
        "SerializationError",
      ])
    }),
  )

  it.effect("refuses unsupported host values synchronously without consuming run slots", () =>
    withCodeState(async (state) => {
      const unsupported: unknown[] = [
        new (class Example {
          value = 1
        })(),
        Reflect.construct(Number, [1]),
        new Error("data"),
        new WeakMap(),
        new WeakSet(),
        new WeakRef({}),
        new FinalizationRegistry(() => {}),
        detached(),
        Symbol("data"),
      ]
      const Float16Array = Reflect.get(globalThis, "Float16Array")
      if (typeof Float16Array === "function") {
        unsupported.push(new Float16Array(1))
      }
      if (typeof SharedArrayBuffer !== "undefined") {
        const shared = new SharedArrayBuffer(8)
        unsupported.push(shared, new Uint8Array(shared))
      }
      const failures: unknown[] = []
      for (const value of unsupported) {
        for (const options of [
          { globals: { value } },
          { imports: { pkg: { value } } },
          { execute: { args: [value] } },
        ]) {
          const name = admissionOutcome(() => state.runCode("export default 1", options))
          if (name !== "SerializationError") {
            failures.push([Object.prototype.toString.call(value), Object.keys(options)[0], name])
          }
        }
      }
      await expect(state.runCode("export default 7")).resolves.toMatchObject({ status: "success", result: 7 })
      expect(failures).toEqual([])
    }),
  )

  it.effect("settles unsupported guest results with SerializationError", () =>
    withCodeState(async (state) => {
      const features = await state.runCode(
        "export default [typeof Float16Array, typeof ArrayBuffer.prototype.transfer, typeof SharedArrayBuffer, typeof WeakRef, typeof FinalizationRegistry]",
      )
      expect(features.status).toBe("success")
      const [half, transfer, shared, weakRef, registry] = features.result as string[]
      const values = [
        "new (class Example {})()",
        "new Number(1)",
        "new Error('data')",
        "new WeakMap()",
        "new WeakSet()",
        "Symbol('data')",
        "() => 1",
        "{ nested: [Promise.resolve(1)] }",
      ]
      if (half === "function") {
        values.push("new Float16Array(1)")
      }
      if (weakRef === "function") {
        values.push("new WeakRef({})")
      }
      if (registry === "function") {
        values.push("new FinalizationRegistry(() => {})")
      }
      if (transfer === "function") {
        values.push("(() => { const b = new ArrayBuffer(2); b.transfer(); return b })()")
      }
      if (shared === "function") {
        values.push("new SharedArrayBuffer(8)", "new Uint8Array(new SharedArrayBuffer(8))")
      }
      const outcomes = []
      for (const value of values) {
        const result = await state.runCode(`export default () => (${value})`)
        outcomes.push([value, result.status, result.error?.name])
      }
      expect(outcomes).toEqual(values.map((value) => [value, "error", "SerializationError"]))
    }),
  )

  for (const [limit, hostValue, guestValue] of [
    ["depth", deep, `(${deep.toString()})()`],
    ["nodes", () => Array.from({ length: 100_001 }, () => ({})), "Array.from({length:100001}, () => ({}))"],
    ["bytes", () => "x".repeat(16_777_217), "'x'.repeat(16777217)"],
    // 5,600,000 code units of three UTF-8 bytes each: under 16 MiB as UTF-16, over it as UTF-8.
    ["UTF-8 bytes", () => "中".repeat(5_600_000), "'中'.repeat(5600000)"],
  ] as const) {
    it.effect(
      `enforces the ${limit} budget on admission and final results`,
      () =>
        withCodeState(async (state) => {
          const input = hostValue()
          const result = await state.runCode(`export default () => ${guestValue}`, {
            memoryLimitBytes: 268_435_456,
            language: "javascript",
          })
          const admission = admissionOutcome(() => state.runCode("export default 0", { execute: { args: [input] } }))
          await expect(state.runCode("export default 1")).resolves.toMatchObject({ status: "success", result: 1 })
          expect([admission, result.status, result.error?.name]).toEqual([
            "SerializationError",
            "error",
            "SerializationError",
          ])
        }),
      30_000,
    )
  }

  it("aligns large overlapping view clusters without spreading arguments", () => {
    const buffer = new ArrayBuffer(16)
    const bytes = new Uint8Array(buffer)
    bytes[0] = 0xee
    bytes[1] = 7
    bytes[8] = 0xee
    const views = [...Array.from({ length: 70_000 }, () => new Uint8Array(buffer, 1, 7)), new Uint32Array(buffer, 4, 1)]
    const decoded = decode(encode(views)) as unknown[]
    const first = decoded[0] as Uint8Array
    const word = decoded[70_000] as Uint32Array
    word[0] = 0x01_02_03_04
    const copy = new Uint8Array(first.buffer)
    expect([
      decoded.length,
      first.buffer === word.buffer,
      first.byteOffset,
      word.byteOffset,
      copy.length,
      copy[0],
      first[0],
      first[3],
    ]).toEqual([70_001, true, 1, 4, 8, 0, 7, 4])
  }, 30_000)
})
