import { someIndex } from "#runtime/untrusted.ts"

export const REDACTED = "[redacted]"

const SHORT = 8
const eligible = (secret: string) => secret.trim() !== "" && [...secret].length >= SHORT

// M7 design note rule 19: a transferred (name, value) pair rides in a secret set as one member, so every copy of the set,
// every linked set and every sealed classification that carries the value carries its name too.
const TRANSFER = "\u0000spindle/transfer\u0000"
export const transferMarker = (name: string, value: string) => `${TRANSFER}${JSON.stringify([name, value])}`

// What transferred (name, value) pairs add to a secret set: each value, and its pair, so rule 19 redacts a short one.
export const transferMembers = (pairs: Iterable<readonly [name: string, value: string]>) =>
  [...pairs].flatMap(([name, value]) => [value, transferMarker(name, value)])
export const transferRows = (rows: readonly { readonly name: string; readonly value: string }[]) =>
  transferMembers(rows.map(({ name, value }) => [name, value] as const))

// The pair a member marks. A member that only looks like a marker is an ordinary value.
export const transferOf = (member: string): readonly [name: string, value: string] | undefined => {
  if (!member.startsWith(TRANSFER)) {
    return undefined
  }
  try {
    const pair: unknown = JSON.parse(member.slice(TRANSFER.length))
    return Array.isArray(pair) && pair.length === 2 && typeof pair[0] === "string" && typeof pair[1] === "string"
      ? [pair[0], pair[1]]
      : undefined
  } catch {
    return undefined
  }
}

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
    if (!eligible(secret) || transferOf(secret) !== undefined) {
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

const WORD = /[\p{L}\p{N}_]/u
const SPACE = /\s/u
const QUOTES: ReadonlySet<string> = new Set(['"', "'"])
const SEPARATORS: ReadonlySet<string> = new Set(["=", ":"])

const isWord = (point: number | undefined) => point !== undefined && WORD.test(String.fromCodePoint(point))
const BMP = 0xff_ff

// The code point that ends at end, a surrogate pair read whole.
export const pointBefore = (text: string, end: number) => {
  const pair = text.codePointAt(end - 2)
  return pair !== undefined && pair > BMP ? pair : text.codePointAt(end - 1)
}

const leftBounded = (spelling: string, prev: number | undefined) => !isWord(spelling.codePointAt(0)) || !isWord(prev)
const rightBounded = (spelling: string, text: string, end: number) =>
  !isWord(pointBefore(spelling, spelling.length)) || !isWord(text.codePointAt(end))

export interface ShortRules {
  // Layer A: every spelling of a short transferred value, which a whole string or its trimmed text may equal.
  readonly whole: ReadonlySet<string>
  readonly longestWhole: number
  // Layer C: the spellings of 2 or more code points of values of 2 to 7, longest first.
  readonly tokens: readonly string[]
  // Layer B: the spellings of each name's values, longest first, and the names, longest first.
  readonly anchors: ReadonlyMap<string, readonly string[]>
  readonly names: readonly string[]
  // The first unit of every token and name, and how many units past a position its decision reads.
  readonly starts: ReadonlySet<number | undefined>
  readonly lookahead: number
}

const longestFirst = (items: Iterable<string>) => [...items].toSorted((a, b) => b.length - a.length)
const longest = (items: Iterable<string>) => {
  let length = 0
  for (const item of items) {
    length = Math.max(length, item.length)
  }
  return length
}

// A short value as it is and sanitized, each as secretPatterns spells it, none of them empty.
const shortSpellings = (value: string) =>
  new Set([value, sanitize(value)].flatMap(spellings).filter((spelling) => spelling !== ""))

// Rule 19: the rules of the set's transferred values of 1 to 7 code points with a non-space, or undefined for none.
export const shortRules = (secrets: ReadonlySet<string>): ShortRules | undefined => {
  const anchors = new Map<string, Set<string>>()
  const tokens = new Set<string>()
  for (const member of secrets) {
    const [name, value] = transferOf(member) ?? ["", ""]
    const points = [...value].length
    if (value.trim() === "" || points >= SHORT) {
      continue
    }
    const values = anchors.get(name) ?? new Set<string>()
    anchors.set(name, values)
    for (const spelling of shortSpellings(value)) {
      values.add(spelling)
      // The one-character limit: no 1-character value, and no spelling that sanitizing shrank to one, matches in prose.
      if (points > 1 && [...spelling].length > 1) {
        tokens.add(spelling)
      }
    }
  }
  if (anchors.size === 0) {
    return undefined
  }
  const whole = new Set([...anchors.values()].flatMap((values) => [...values]))
  const names = longestFirst([...anchors.keys()].filter((name) => name !== ""))
  const sorted = longestFirst(tokens)
  return {
    whole,
    longestWhole: longest(whole),
    tokens: sorted,
    anchors: new Map([...anchors].map(([name, values]) => [name, longestFirst(values)])),
    names,
    starts: new Set([...sorted, ...names].map((text) => text.codePointAt(0))),
    lookahead: 2 + Math.max(longest(whole), longest(names)),
  }
}

// Layer B: how far the text after a transferred name has come toward its value. key is just past the name, sep before
// = or :, after past it, and quoted past an opening quote.
interface Zone {
  readonly name: string
  readonly phase: "key" | "sep" | "after" | "quoted"
  readonly keyQuote: string | undefined
  readonly quote?: string
}

// What the text before a position leaves the scan: its last code point and any open zone.
export interface ShortState {
  prev: number | undefined
  zone: Zone | undefined
}

export const shortState = (): ShortState => ({ prev: undefined, zone: undefined })

interface Move {
  readonly length: number
  readonly redact: boolean
  readonly zone?: Zone
}

const PLAIN_UNIT: Move = { length: 1, redact: false }
const PLAIN_PAIR: Move = { length: 2, redact: false }

// One more unit of the punctuation between a name and its value, or undefined when the unit ends the zone.
const zoneAfter = (zone: Zone, unit: string): Zone | undefined => {
  if (zone.phase === "key" && unit === zone.keyQuote) {
    return { ...zone, phase: "sep" }
  }
  if (SPACE.test(unit)) {
    return zone.phase === "key" ? { ...zone, phase: "sep" } : zone
  }
  if (zone.phase !== "after" && SEPARATORS.has(unit)) {
    return { ...zone, phase: "after" }
  }
  return zone.phase === "after" && QUOTES.has(unit) ? { ...zone, phase: "quoted", quote: unit } : undefined
}

// Layer B at a position of an open zone: its value redacted, a unit of its punctuation, or undefined when it ends here.
const anchoredMove = (rules: ShortRules, zone: Zone, text: string, at: number): Move | undefined => {
  const unit = text[at] ?? ""
  if (zone.phase !== "quoted" && (zone.phase !== "after" || SPACE.test(unit) || QUOTES.has(unit))) {
    const next = zoneAfter(zone, unit)
    return next && { length: 1, redact: false, zone: next }
  }
  const { quote } = zone
  const value = rules.anchors
    .get(zone.name)
    ?.find(
      (spelling) =>
        text.startsWith(spelling, at) &&
        (quote === undefined
          ? rightBounded(spelling, text, at + spelling.length)
          : text[at + spelling.length] === quote),
    )
  return value === undefined ? undefined : { length: value.length, redact: true }
}

const quoteOf = (point: number | undefined) => {
  const unit = point === undefined ? "" : String.fromCodePoint(point)
  return QUOTES.has(unit) ? unit : undefined
}

// The scan's step at a position: an open zone's value, then a bounded token, then a bounded name, then one code point.
const moveAt = (rules: ShortRules, state: ShortState, text: string, at: number): Move => {
  const anchored = state.zone && anchoredMove(rules, state.zone, text, at)
  if (anchored !== undefined) {
    return anchored
  }
  const point = text.codePointAt(at)
  if (rules.starts.has(point)) {
    const { prev } = state
    const token = rules.tokens.find(
      (spelling) =>
        text.startsWith(spelling, at) &&
        leftBounded(spelling, prev) &&
        rightBounded(spelling, text, at + spelling.length),
    )
    if (token !== undefined) {
      return { length: token.length, redact: true }
    }
    const name = rules.names.find((spelling) => text.startsWith(spelling, at) && leftBounded(spelling, prev))
    if (name !== undefined) {
      return { length: name.length, redact: false, zone: { name, phase: "key", keyQuote: quoteOf(prev) } }
    }
  }
  return point !== undefined && point > BMP ? PLAIN_PAIR : PLAIN_UNIT
}

// Layers B and C over text that follows what left state. Short of the end, a position is decided only once the
// lookahead its rules read has arrived, so a stream split anywhere decides each position as the whole text does. The
// text before skip has already left, so it is read but not returned, and a match that ends past it redacts the rest. When
// joined, that text ended with a marker, which then covers the rest too. crossed tells whether
// a match reached from that text into the rest.
export const scanShort = (
  rules: ShortRules,
  state: ShortState,
  text: string,
  final: boolean,
  skip = 0,
  joined = false,
) => {
  let out = ""
  let crossed = false
  let copied = skip
  let at = 0
  const stop = final ? text.length : text.length - rules.lookahead + 1
  while (at < stop) {
    const move = moveAt(rules, state, text, at)
    const end = at + move.length
    state.zone = move.zone
    if (move.redact) {
      const name = text.slice(at, end)
      if (rules.anchors.has(name) && leftBounded(name, state.prev)) {
        state.zone = { name, phase: "key", keyQuote: quoteOf(state.prev) }
      }
      if (end > skip) {
        out += text.slice(copied, at) + (joined && at < skip ? "" : REDACTED)
        crossed ||= at < skip
        copied = end
      }
    }
    at = end
    state.prev = pointBefore(text, at)
  }
  return { out: out + text.slice(copied, at), rest: text.slice(at), crossed }
}

// Rule 19, layer A first: a whole string that is a short value, or trims to one, is redacted whole.
const redactShort = (rules: ShortRules, text: string) =>
  rules.whole.has(text) || rules.whole.has(text.trim()) ? REDACTED : scanShort(rules, shortState(), text, true).out

// The Knuth-Morris-Pratt algorithm keeps the longest prefix that is still a possible match, including after a full
// match. A repeated secret can overlap itself at every character. Restarting there makes the scan quadratic.
const matchStarts = (text: string, pattern: string, mark: (start: number, end: number) => void) => {
  const fallback = new Uint32Array(Math.min(pattern.length, text.length))
  const advance = (prefix: number, unit: string | undefined) => {
    let matched = prefix
    while (matched > 0 && pattern[matched] !== unit) {
      matched = fallback[matched - 1] ?? 0
    }
    return pattern[matched] === unit ? matched + 1 : matched
  }
  for (let i = 1; i < fallback.length; i++) {
    fallback[i] = advance(fallback[i - 1] ?? 0, pattern[i])
  }
  let matched = 0
  for (let i = 0; i < text.length; i++) {
    matched = advance(matched, text[i])
    if (matched === pattern.length) {
      mark(i + 1 - matched, i + 1)
      matched = fallback[matched - 1] ?? 0
    }
  }
  return matched
}

// The union of overlapping matches, which one marker covers. shown tells whether that marker has already left.
export interface Range {
  readonly start: number
  readonly end: number
  readonly shown: boolean
}

// The masked ranges that start before stop, in order. Short of the end, a partial match holds everything from its start,
// including any part that an earlier range covers, so a range can end past stop. masks are ranges known beforehand.
export const scanLong = (
  patterns: readonly string[],
  text: string,
  final: boolean,
  masks: readonly Range[] = [],
): { readonly ranges: readonly Range[]; readonly stop: number } => {
  let ends: Uint32Array | undefined
  const mark = (start: number, end: number) => {
    ends ??= new Uint32Array(text.length)
    ends[start] = Math.max(ends[start] ?? 0, end)
  }
  let stop = text.length
  for (const pattern of patterns) {
    const partial = matchStarts(text, pattern, mark)
    if (!final) {
      stop = Math.min(stop, text.length - partial)
    }
  }
  for (const mask of masks) {
    if (mask.start < text.length) {
      mark(mask.start, mask.end)
    }
  }
  const ranges: { start: number; end: number; shown: boolean }[] = []
  const found = ends ?? new Uint32Array(0)
  for (let at = 0; at < Math.min(stop, found.length); at++) {
    const until = found[at] ?? 0
    const last = ranges.at(-1)
    if (last !== undefined && at < last.end) {
      last.end = Math.max(last.end, until)
    } else if (until > 0) {
      ranges.push({ start: at, end: until, shown: false })
    }
  }
  // A mask joins the range it overlaps even when it starts past stop.
  for (const mask of masks) {
    const joined = ranges.find((range) => mask.start >= range.start && mask.start < range.end)
    if (joined !== undefined) {
      joined.end = Math.max(joined.end, mask.end)
      joined.shown ||= mask.shown
    }
  }
  return { ranges, stop }
}

const QUICK_PREFIX_UNITS = 16
const QUICK_SOURCE_LIMIT = 4096
const LONE_SURROGATE = /[\uD800-\uDFFF]/u

const escapeRegex = (text: string) => text.replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&")

const quickPrefix = (pattern: string) => {
  if (pattern.length <= QUICK_PREFIX_UNITS) {
    return pattern
  }
  const last = pattern.codePointAt(QUICK_PREFIX_UNITS - 1)
  const end = last !== undefined && last > BMP ? QUICK_PREFIX_UNITS + 1 : QUICK_PREFIX_UNITS
  return pattern.slice(0, end)
}

const compileQuick = (patterns: readonly string[]): RegExp | undefined => {
  if (patterns.length === 0) {
    return undefined
  }
  const prefixes = new Set<string>()
  const parts: string[] = []
  let sourceLength = 0
  for (const pattern of patterns) {
    const prefix = quickPrefix(pattern)
    if (LONE_SURROGATE.test(prefix)) {
      return undefined
    }
    if (prefixes.has(prefix)) {
      continue
    }
    const escaped = escapeRegex(prefix)
    sourceLength += escaped.length + (parts.length === 0 ? 0 : 1)
    if (sourceLength > QUICK_SOURCE_LIMIT) {
      return undefined
    }
    prefixes.add(prefix)
    parts.push(escaped)
  }
  return new RegExp(parts.join("|"), "u")
}

export interface CompiledRules {
  readonly snapshot: readonly string[]
  readonly patterns: readonly string[]
  readonly short: ShortRules | undefined
  readonly quick: RegExp | undefined
}

export const sameMembers = (secrets: ReadonlySet<string>, snapshot: readonly string[]) => {
  if (secrets.size !== snapshot.length) {
    return false
  }
  for (const value of snapshot) {
    if (!secrets.has(value)) {
      return false
    }
  }
  return true
}

const rulesCache = new WeakMap<ReadonlySet<string>, CompiledRules>()
const redactorSources = new WeakMap<(input: string) => string, ReadonlySet<string>>()

export const compiledRules = (secrets: ReadonlySet<string>): CompiledRules => {
  const cached = rulesCache.get(secrets)
  if (cached !== undefined && sameMembers(secrets, cached.snapshot)) {
    return cached
  }
  const snapshot = [...secrets]
  const patterns = secretPatterns(secrets)
  const short = shortRules(secrets)
  const compiled: CompiledRules = { snapshot, patterns, short, quick: compileQuick(patterns) }
  rulesCache.set(secrets, compiled)
  return compiled
}

const hasLongMatch = (text: string, patterns: readonly string[], quick: RegExp | undefined) =>
  patterns.length > 0 &&
  (quick === undefined || quick.test(text)) &&
  someIndex(patterns, (pattern) => text.includes(pattern))

const redactText = (input: string, { patterns, short, quick }: CompiledRules) => {
  if (patterns.length === 0 || (quick !== undefined && !quick.test(input))) {
    return short === undefined ? input : redactShort(short, input)
  }
  const matches = patterns.filter((pattern) => input.includes(pattern))
  if (matches.length === 0) {
    return short === undefined ? input : redactShort(short, input)
  }
  const render = (span: string) => (short === undefined ? span : scanShort(short, shortState(), span, true).out)
  let out = ""
  let from = 0
  for (const { start, end } of scanLong(matches, input, true).ranges) {
    out += render(input.slice(from, start)) + REDACTED
    from = end
  }
  return out + render(input.slice(from))
}

export const redactor = (secrets: ReadonlySet<string>) => {
  const fn = (input: string) => redactText(input, compiledRules(secrets))
  redactorSources.set(fn, secrets)
  return fn
}

const identity = (input: string) => input

export const freezeRedactor = (redact: (text: string) => string): ((text: string) => string) => {
  const secrets = redactorSources.get(redact)
  if (secrets === undefined) {
    return redact
  }
  const rules = compiledRules(secrets)
  if (rules.patterns.length === 0 && rules.short === undefined) {
    return identity
  }
  return (input: string) => redactText(input, rules)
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
  checks?: { readonly onCollision: () => void; readonly onLiteral?: (value: number | boolean | null) => void },
): A => {
  const mapText = freezeRedactor(map)
  const mapProp = mapKey === map ? mapText : freezeRedactor(mapKey)
  const walk = (item: unknown, ancestors: Set<object>): unknown => {
    if (typeof item === "string") {
      return mapText(item)
    }
    if (checks?.onLiteral && (typeof item === "number" || typeof item === "boolean" || item === null)) {
      checks.onLiteral(item)
    }
    if (typeof item !== "object" || item === null || ancestors.has(item) || !isPlain(item)) {
      return item
    }
    ancestors.add(item)
    let copy: object
    if (Array.isArray(item)) {
      copy = item.map((member) => walk(member, ancestors))
    } else {
      const entries = Object.entries(item)
      copy = Object.fromEntries(entries.map(([key, member]) => [mapProp(key), walk(member, ancestors)]))
      if (checks && Object.keys(copy).length !== entries.length) {
        checks.onCollision()
      }
    }
    ancestors.delete(item)
    return copy
  }
  return walk(value, new Set()) as A
}

export const screenJson = <A>(value: A, secrets: ReadonlySet<string>): A | undefined => {
  const rules = compiledRules(secrets)
  if (rules.patterns.length === 0 && rules.short === undefined) {
    return value
  }
  const redact = (text: string) => redactText(text, rules)
  let unsafe = false
  const screened = mapStrings(value, redact, redact, {
    onCollision: () => {
      unsafe = true
    },
    onLiteral: (literal) => {
      const text = String(literal)
      unsafe ||= redact(text) !== text
    },
  })
  return unsafe ? undefined : screened
}

// M4-5 fix rounds 1 to 3, F4: a text that contains an eligible value of the set, or that is a nonblank value of the set
// itself whatever its length. Only the echo its position allows is exempt from the exact match. M7-3b fix round 1,
// finding 4: or a text that rule 19 redacts, which the same echo exempts.
export const classifiedText = (secrets: ReadonlySet<string>) => {
  const { patterns, short, quick } = compiledRules(secrets)
  return (text: string, echoed?: Pick<ReadonlySet<string>, "has">) =>
    hasLongMatch(text, patterns, quick) ||
    (echoed?.has(text) !== true &&
      ((secrets.has(text) && text.trim() !== "") || (short !== undefined && redactShort(short, text) !== text)))
}

// True when any of the texts, or any string or key inside the plain value, contains a value of the set.
export const holdsSecret = (secrets: ReadonlySet<string>, plain: unknown, ...texts: readonly string[]) => {
  const { patterns, short, quick } = compiledRules(secrets)
  if (!patterns.length && short === undefined) {
    return false
  }
  let found = false
  const check = (text: string) => {
    if (!found && (hasLongMatch(text, patterns, quick) || (short !== undefined && redactShort(short, text) !== text))) {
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
