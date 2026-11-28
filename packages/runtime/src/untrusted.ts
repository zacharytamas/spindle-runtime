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
