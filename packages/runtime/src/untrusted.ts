// User code can throw anything. String throws for a value with no prototype, and a message getter or a proxy trap can
// throw, so every read of the thrown value stays inside the try.
export const describeCause = (cause: unknown, fallback = "The thrown value cannot be printed."): string => {
  try {
    const message = typeof cause === "object" && cause !== null ? Reflect.get(cause, "message") : undefined
    return typeof message === "string" ? message : String(cause)
  } catch {
    return fallback
  }
}

// every and some skip the holes of a sparse array, so a check on an array that user code returned could pass with an
// element missing. These visit each index below the length the array had at the start, as every and some do, and a
// hole reaches the check as undefined.
export function everyIndex<A, B extends A>(
  list: Array<A>,
  check: (value: A, index: number) => value is B,
): list is Array<B>
export function everyIndex<A, B extends A>(
  list: ReadonlyArray<A>,
  check: (value: A, index: number) => value is B,
): list is ReadonlyArray<B>
export function everyIndex<A>(list: ReadonlyArray<A>, check: (value: A, index: number) => boolean): boolean
export function everyIndex<A>(list: ReadonlyArray<A>, check: (value: A, index: number) => boolean): boolean {
  const length = list.length
  for (let i = 0; i < length; i++) {
    if (!check(list[i] as A, i)) return false
  }
  return true
}

export const someIndex = <A>(list: ReadonlyArray<A>, check: (value: A, index: number) => boolean): boolean => {
  const length = list.length
  for (let i = 0; i < length; i++) {
    if (check(list[i] as A, i)) return true
  }
  return false
}
