import { someIndex } from "#runtime/untrusted.ts"

export const REDACTED = "[redacted]"

const eligible = (secret: string) => secret.trim() !== "" && [...secret].length >= 8

// Preserve tab, LF and non-ASCII controls. Remove DEL and the bidirectional formatting characters.
export const sanitize = (value: string) => {
  let clean = ""
  for (const ch of value.replaceAll(/\r\n?/gu, "\n")) {
    if ((ch < " " && ch !== "\t" && ch !== "\n") || /[\u007F\u200E\u200F\u202A-\u202E\u2066-\u2069]/u.test(ch)) {
      continue
    }
    clean += ch
  }
  return clean
}

const XML: Readonly<Record<string, string>> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" }
export const escapeXml = (text: string) => text.replaceAll(/[&<>"']/gu, (char) => XML[char] ?? char)

// A value as it is, inside a JSON string, and as XML text, which is how the ambient skills block spells it (M7 design
// note rule 18), so the final pass finds it in each.
const spellings = (value: string) => [value, JSON.stringify(value).slice(1, -1), escapeXml(value)]

export const secretPatterns = (secrets: ReadonlySet<string>): readonly string[] => {
  const patterns = new Set<string>()
  for (const secret of secrets) {
    if (!eligible(secret)) {
      continue
    }
    const sanitized = sanitize(secret)
    const values = sanitized !== secret && eligible(sanitized) ? [secret, sanitized] : [secret]
    for (const pattern of values.flatMap(spellings)) {
      patterns.add(pattern)
    }
  }
  return [...patterns].toSorted((a, b) => b.length - a.length)
}

export const redactor = (secrets: ReadonlySet<string>) => (input: string) => {
  let text = input
  for (const pattern of secretPatterns(secrets)) {
    text = text.replaceAll(pattern, REDACTED)
  }
  return text
}

export const isPlain = (value: object) => {
  const prototype = Object.getPrototypeOf(value)
  return Array.isArray(value) || prototype === null || Object.getPrototypeOf(prototype) === null
}

// Rewrites every string in plain data. Keys change only when mapKey is given. Anything but plain data, a cycle
// included, is kept as it is, so that the store still rejects what JSON cannot represent.
export const mapStrings = <A>(
  value: A,
  map: (text: string) => string,
  mapKey: (key: string) => string = (key) => key,
): A => {
  const walk = (item: unknown, ancestors: Set<object>): unknown => {
    if (typeof item === "string") {
      return map(item)
    }
    if (typeof item !== "object" || item === null || ancestors.has(item) || !isPlain(item)) {
      return item
    }
    ancestors.add(item)
    const copy = Array.isArray(item)
      ? item.map((member) => walk(member, ancestors))
      : Object.fromEntries(Object.entries(item).map(([key, member]) => [mapKey(key), walk(member, ancestors)]))
    ancestors.delete(item)
    return copy
  }
  return walk(value, new Set()) as A
}

// M4-5 fix rounds 1 to 3, F4: a text that contains an eligible value of the set, or that is a nonblank value of the set
// itself whatever its length. Only the echo its position allows is exempt from the exact match.
export const classifiedText = (secrets: ReadonlySet<string>) => {
  const patterns = secretPatterns(secrets)
  return (text: string, echoed?: Pick<ReadonlySet<string>, "has">) =>
    (secrets.has(text) && text.trim() !== "" && echoed?.has(text) !== true) ||
    someIndex(patterns, (pattern) => text.includes(pattern))
}

// True when any of the texts, or any string or key inside the plain value, contains a value of the set.
export const holdsSecret = (secrets: ReadonlySet<string>, plain: unknown, ...texts: readonly string[]) => {
  const patterns = secretPatterns(secrets)
  if (!patterns.length) {
    return false
  }
  let found = false
  const check = (text: string) => {
    if (!found && someIndex(patterns, (pattern) => text.includes(pattern))) {
      found = true
    }
    return text
  }
  for (const text of texts) {
    check(text)
  }
  mapStrings(plain, check, check)
  return found
}
