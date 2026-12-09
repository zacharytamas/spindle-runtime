import { describe, expect, it } from "vitest"
import { everyIndex, someIndex } from "#runtime/untrusted.ts"

const growing = (start: number) => {
  let reads = 0
  return new Proxy(new Array<string>(start).fill("x"), {
    get: (target, key, receiver) => (key === "length" ? start + reads++ : Reflect.get(target, key, receiver)),
  })
}

const shrinking = () => {
  const list = ["a", "b", "c"]
  Object.defineProperty(list, 0, {
    get: () => {
      list.length = 1
      return "a"
    },
  })
  return list
}

describe("index checks", () => {
  it("visits only the indices the array had when the check started", () => {
    const visited: number[] = []
    everyIndex(growing(3), (_, index) => {
      visited.push(index)
      return visited.length < 10
    })
    expect(visited).toStrictEqual([0, 1, 2])
    expect(someIndex(growing(3), (_, index) => index >= 3)).toBe(false)
  })

  it("checks the indices an element getter removed while the check ran", () => {
    expect(everyIndex(shrinking(), (item) => typeof item === "string")).toBe(false)
    expect(someIndex(shrinking(), (item) => item === undefined)).toBe(true)
  })
})
