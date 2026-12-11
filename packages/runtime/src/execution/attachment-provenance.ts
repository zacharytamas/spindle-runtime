import { Predicate } from "effect"
import type { RequestMessage } from "#runtime/execution/llm-history.ts"
import { someIndex } from "#runtime/untrusted.ts"

interface AttachmentIdentity {
  readonly isAttachment: (part: object) => boolean
  readonly originOf: (item: object) => object
  readonly partOriginOf: (part: object) => object
}

interface Bucket {
  readonly contextKey: string
  readonly partCounts: Map<string, number>
}

interface NonAttachEntry {
  readonly contextCounts: Map<string, number>
  readonly partCounts: Map<string, number>
  detached: boolean
}

interface RowRecord {
  readonly msgOrigin: object
  readonly bucket: Bucket | undefined
  readonly nonAttach: NonAttachEntry | undefined
  readonly attachIndices: ReadonlySet<number>
  readonly nonAttachIndices: ReadonlySet<number>
  readonly signature: string | undefined
  used: boolean
}

interface OriginRef {
  readonly origin: object
  readonly partKey: string | undefined
}

interface Occurrence<Owner> {
  readonly owner: Owner
  readonly partKey: string | undefined
  readonly record: RowRecord
  used: boolean
}

interface Queue<A> {
  readonly items: A[]
  head: number
}

interface PartQueues<Owner> {
  readonly byPart: WeakMap<object, Queue<Occurrence<Owner>>>
  readonly byRow: WeakMap<object, WeakMap<object, Queue<Occurrence<Owner>>>>
}

interface AttachmentState {
  readonly remainingParts: Map<string, number>
  readonly byContextAndPart: Map<string, Map<string, Queue<Bucket>>>
  readonly nonAttachPartsByContext: Map<string, Map<string, number>>
  readonly attach: PartQueues<Bucket>
  readonly nonAttach: PartQueues<NonAttachEntry>
  readonly knownMessages: WeakSet<object>
  readonly rowsByMessage: WeakMap<object, Queue<RowRecord>>
  readonly rowsByOrderedSignature: Map<string, Queue<RowRecord>>
}

const MULTIPLE = Symbol("multiple source rows")

interface CaptureCtx {
  readonly returned: unknown
  readonly materialized: readonly unknown[]
  readonly identity: AttachmentIdentity
  readonly state: AttachmentState
  readonly attachmentsByMsg: (Set<number> | undefined)[]
  readonly handledByMsg: (Set<number> | undefined)[]
  readonly rowOriginRecord: (RowRecord | typeof MULTIPLE | undefined)[]
}

const canonicalArray = (items: readonly unknown[], seen: WeakSet<object>): string => {
  const encoded: string[] = []
  for (const [, item] of items.entries()) {
    encoded.push(canonicalJson(item, seen) ?? "null")
  }
  return `[${encoded.join(",")}]`
}

const canonicalObject = (record: Record<string, unknown>, seen: WeakSet<object>): string => {
  const parts: string[] = []
  for (const key of Object.keys(record).toSorted()) {
    const encoded = canonicalJson(record[key], seen)
    if (encoded !== undefined) {
      parts.push(`${JSON.stringify(key)}:${encoded}`)
    }
  }
  return `{${parts.join(",")}}`
}

export const canonicalJson = (value: unknown, seen = new WeakSet<object>()): string | undefined => {
  const target =
    Predicate.isObjectOrArray(value) && Predicate.isFunction((value as { toJSON?: unknown }).toJSON)
      ? (value as { toJSON: () => unknown }).toJSON()
      : value
  if (!Predicate.isObjectOrArray(target)) {
    return JSON.stringify(target)
  }
  if (seen.has(target)) {
    throw new TypeError("Converting circular structure to JSON")
  }
  seen.add(target)
  try {
    return Array.isArray(target) ? canonicalArray(target, seen) : canonicalObject(target, seen)
  } finally {
    seen.delete(target)
  }
}

export const ownValue = (target: unknown, key: string | number): unknown => {
  if (typeof target !== "object" || target === null) {
    return undefined
  }
  const desc = Object.getOwnPropertyDescriptor(target, key)
  return desc !== undefined && "value" in desc ? desc.value : undefined
}

const isImagePart = (part: unknown): part is Record<string, unknown> => {
  if (!Predicate.isObject(part)) {
    return false
  }
  if (part.type === "image" && typeof part.mediaType === "string" && typeof part.data === "string") {
    return true
  }
  return part.type === "image_url" && Predicate.isObject(part.image_url) && typeof part.image_url.url === "string"
}

const isUserOrTool = (item: unknown): item is Record<string, unknown> =>
  Predicate.isObject(item) && (item.role === "user" || item.role === "tool")

const isArrayRow = (item: unknown): item is Record<string, unknown> & { content: readonly unknown[] } =>
  isUserOrTool(item) && Array.isArray(item.content)

const imagePartKey = (part: unknown): string | undefined => {
  if (!isImagePart(part)) {
    return undefined
  }
  try {
    return canonicalJson(part)
  } catch {
    return undefined
  }
}

const serializeRow = (item: Record<string, unknown>, parts: unknown[]): string | undefined => {
  const base: Record<string, unknown> = { role: item.role, parts }
  if (item.role === "tool") {
    base.tool_call_id = item.tool_call_id ?? null
    base.name = item.name ?? null
    base.tool_status = item.tool_status ?? null
  }
  try {
    return canonicalJson(base)
  } catch {
    return undefined
  }
}

const rowContextKey = (item: Record<string, unknown>): string => {
  if (!Array.isArray(item.content)) {
    return ""
  }
  const nonImageParts: unknown[] = []
  for (const part of item.content) {
    if (!isImagePart(part)) {
      nonImageParts.push(part)
    }
  }
  return serializeRow(item, nonImageParts) ?? ""
}

const orderedRowSignature = (item: Record<string, unknown>): string | undefined =>
  Array.isArray(item.content) && someIndex(item.content, isImagePart) ? serializeRow(item, item.content) : undefined

const adjustCount = (counts: Map<string, number> | undefined, key: string | undefined, delta: number) => {
  if (counts === undefined || key === undefined || delta === 0) {
    return
  }
  const next = (counts.get(key) ?? 0) + delta
  if (next <= 0) {
    counts.delete(key)
  } else {
    counts.set(key, next)
  }
}

interface Store<K, V> {
  readonly get: (key: K) => V | undefined
  readonly set: (key: K, value: V) => unknown
}

const ensure = <K, V>(store: Store<K, V>, key: K, create: () => V): V => {
  let value = store.get(key)
  if (value === undefined) {
    value = create()
    store.set(key, value)
  }
  return value
}

const pushQueue = <K, A>(queues: Store<K, Queue<A>>, key: K, item: A) => {
  ensure(queues, key, () => ({ items: [], head: 0 })).items.push(item)
}

const nextInQueue = <A>(queue: Queue<A> | undefined, ok: (item: A) => boolean, consume: boolean): A | undefined => {
  if (queue === undefined) {
    return undefined
  }
  while (queue.head < queue.items.length) {
    const item = queue.items[queue.head]
    if (item !== undefined && ok(item)) {
      if (consume) {
        queue.head += 1
      }
      return item
    }
    queue.head += 1
  }
  return undefined
}

const takeOccurrence = <A extends { used: boolean }>(
  queues: { readonly byPart: WeakMap<object, Queue<A>>; readonly byRow: WeakMap<object, WeakMap<object, Queue<A>>> },
  msgOrigin: object | undefined,
  partOrigin: object,
): A | undefined => {
  const rowQueue = msgOrigin === undefined ? undefined : queues.byRow.get(msgOrigin)?.get(partOrigin)
  const occ =
    nextInQueue(rowQueue, (item) => !item.used, true) ??
    nextInQueue(queues.byPart.get(partOrigin), (item) => !item.used, true)
  if (occ !== undefined) {
    occ.used = true
  }
  return occ
}

const detachNonAttach = (entry: NonAttachEntry | undefined) => {
  if (entry === undefined || entry.detached) {
    return
  }
  entry.detached = true
  for (const [key, count] of entry.partCounts) {
    adjustCount(entry.contextCounts, key, -count)
  }
}

const debitNonAttach = (entry: NonAttachEntry, partKey: string | undefined) => {
  adjustCount(entry.partCounts, partKey, -1)
  if (!entry.detached) {
    adjustCount(entry.contextCounts, partKey, -1)
  }
}

const debitAttach = (state: AttachmentState, bucket: Bucket | undefined, partKey: string | undefined) => {
  adjustCount(state.remainingParts, partKey, -1)
  adjustCount(bucket?.partCounts, partKey, -1)
}

interface IndexedRow {
  readonly record: RowRecord
  readonly attachRefs: readonly OriginRef[]
  readonly nonAttachRefs: readonly OriginRef[]
}

const indexRowParts = (
  state: AttachmentState,
  identity: AttachmentIdentity,
  content: readonly unknown[],
  message: Record<string, unknown>,
  msgOrigin: object,
): IndexedRow | undefined => {
  const contextKey = rowContextKey(message)
  const attachIndices = new Set<number>()
  const nonAttachIndices = new Set<number>()
  const attachRefs: OriginRef[] = []
  const nonAttachRefs: OriginRef[] = []
  let bucket: Bucket | undefined
  let nonAttach: NonAttachEntry | undefined
  for (const [partIndex, part] of content.entries()) {
    if (!Predicate.isObject(part)) {
      continue
    }
    const partKey = imagePartKey(part)
    if (identity.isAttachment(part)) {
      bucket ??= { contextKey, partCounts: new Map() }
      attachIndices.add(partIndex)
      attachRefs.push({ origin: identity.partOriginOf(part), partKey })
      adjustCount(bucket.partCounts, partKey, 1)
      adjustCount(state.remainingParts, partKey, 1)
    } else if (partKey !== undefined) {
      nonAttach ??= {
        contextCounts: ensure(state.nonAttachPartsByContext, contextKey, () => new Map()),
        partCounts: new Map(),
        detached: false,
      }
      nonAttachIndices.add(partIndex)
      nonAttachRefs.push({ origin: identity.partOriginOf(part), partKey })
      adjustCount(nonAttach.partCounts, partKey, 1)
      adjustCount(nonAttach.contextCounts, partKey, 1)
    }
  }
  if (bucket === undefined && nonAttach === undefined) {
    return undefined
  }
  const record: RowRecord = {
    msgOrigin,
    bucket,
    nonAttach,
    attachIndices,
    nonAttachIndices,
    signature: orderedRowSignature(message),
    used: false,
  }
  return { record, attachRefs, nonAttachRefs }
}

const pushOccurrences = <Owner>(
  queues: PartQueues<Owner>,
  refs: readonly OriginRef[],
  create: (partKey: string | undefined) => Occurrence<Owner>,
  msgOrigin: object,
) => {
  const perRow = ensure(queues.byRow, msgOrigin, () => new WeakMap())
  for (const ref of refs) {
    const occ = create(ref.partKey)
    pushQueue(queues.byPart, ref.origin, occ)
    pushQueue(perRow, ref.origin, occ)
  }
}

const registerOccurrences = (
  state: AttachmentState,
  msgOrigin: object,
  { record, attachRefs, nonAttachRefs }: IndexedRow,
) => {
  if (record.bucket !== undefined) {
    const { bucket } = record
    pushOccurrences(state.attach, attachRefs, (k) => ({ owner: bucket, partKey: k, record, used: false }), msgOrigin)
  }
  if (record.nonAttach !== undefined) {
    const { nonAttach } = record
    pushOccurrences(
      state.nonAttach,
      nonAttachRefs,
      (k) => ({ owner: nonAttach, partKey: k, record, used: false }),
      msgOrigin,
    )
  }
}

const indexCurrentMessage = (state: AttachmentState, identity: AttachmentIdentity, message: RequestMessage) => {
  if (!isUserOrTool(message)) {
    return
  }
  const msgOrigin = identity.originOf(message)
  state.knownMessages.add(msgOrigin)
  const indexed = Array.isArray(message.content)
    ? indexRowParts(state, identity, message.content, message, msgOrigin)
    : undefined
  if (indexed === undefined) {
    return
  }
  registerOccurrences(state, msgOrigin, indexed)
  const { record } = indexed
  if (record.bucket !== undefined) {
    const byPart = ensure(state.byContextAndPart, record.bucket.contextKey, () => new Map())
    for (const partKey of record.bucket.partCounts.keys()) {
      pushQueue(byPart, partKey, record.bucket)
    }
  }
  pushQueue(state.rowsByMessage, msgOrigin, record)
  if (record.signature !== undefined) {
    pushQueue(state.rowsByOrderedSignature, record.signature, record)
  }
}

const makePartQueues = <Owner>(): PartQueues<Owner> => ({ byPart: new WeakMap(), byRow: new WeakMap() })

const buildAttachmentState = (current: readonly RequestMessage[], identity: AttachmentIdentity): AttachmentState => {
  const state: AttachmentState = {
    remainingParts: new Map(),
    byContextAndPart: new Map(),
    nonAttachPartsByContext: new Map(),
    attach: makePartQueues(),
    nonAttach: makePartQueues(),
    knownMessages: new WeakSet(),
    rowsByMessage: new WeakMap(),
    rowsByOrderedSignature: new Map(),
  }
  for (const message of current) {
    indexCurrentMessage(state, identity, message)
  }
  return state
}

const addIndex = (sets: (Set<number> | undefined)[], msgIndex: number, partIndex: number) => {
  let set = sets[msgIndex]
  if (set === undefined) {
    set = new Set()
    sets[msgIndex] = set
  }
  set.add(partIndex)
}

const mark = (ctx: CaptureCtx, msgIndex: number, partIndex: number) => {
  addIndex(ctx.attachmentsByMsg, msgIndex, partIndex)
  addIndex(ctx.handledByMsg, msgIndex, partIndex)
}

const protect = (ctx: CaptureCtx, msgIndex: number, partIndex: number) => {
  addIndex(ctx.handledByMsg, msgIndex, partIndex)
}

const isHandled = (ctx: CaptureCtx, msgIndex: number, partIndex: number) =>
  ctx.handledByMsg[msgIndex]?.has(partIndex) === true

const noteRowOrigin = (ctx: CaptureCtx, msgIndex: number, record: RowRecord) => {
  const existing = ctx.rowOriginRecord[msgIndex]
  if (existing === undefined) {
    ctx.rowOriginRecord[msgIndex] = record
  } else if (existing !== record) {
    ctx.rowOriginRecord[msgIndex] = MULTIPLE
  }
}

const tryProtect = (
  ctx: CaptureCtx,
  msgIndex: number,
  partIndex: number,
  partKey: string,
  counts: Map<string, number>,
  entry?: NonAttachEntry,
): boolean => {
  if ((counts.get(partKey) ?? 0) <= 0) {
    return false
  }
  protect(ctx, msgIndex, partIndex)
  if (entry === undefined) {
    adjustCount(counts, partKey, -1)
  } else {
    debitNonAttach(entry, partKey)
  }
  return true
}

const tryMark = (
  ctx: CaptureCtx,
  msgIndex: number,
  partIndex: number,
  partKey: string,
  bucket: Bucket | undefined,
): boolean => {
  if ((ctx.state.remainingParts.get(partKey) ?? 0) <= 0) {
    return false
  }
  if (bucket !== undefined && (bucket.partCounts.get(partKey) ?? 0) <= 0) {
    return false
  }
  mark(ctx, msgIndex, partIndex)
  debitAttach(ctx.state, bucket, partKey)
  return true
}

const isUnknownArrayRow = (
  ctx: CaptureCtx,
  msgIndex: number,
  item: unknown,
): item is Record<string, unknown> & { content: readonly unknown[] } => {
  if (!isArrayRow(item)) {
    return false
  }
  const origItem = ownValue(ctx.returned, msgIndex)
  return !(Predicate.isObject(origItem) && ctx.state.knownMessages.has(ctx.identity.originOf(origItem)))
}

const scanContent = (
  ctx: CaptureCtx,
  msgIndex: number,
  content: readonly unknown[],
  visit: (partIndex: number, partKey: string) => void,
  indices: Iterable<number> = content.keys(),
) => {
  for (const partIndex of indices) {
    const partKey = isHandled(ctx, msgIndex, partIndex) ? undefined : imagePartKey(content[partIndex])
    if (partKey !== undefined) {
      visit(partIndex, partKey)
    }
  }
}

const isCompatibleWithRecord = (ctx: CaptureCtx, msgIndex: number, record: RowRecord): boolean => {
  const handled = ctx.handledByMsg[msgIndex]
  if (handled === undefined || handled.size === 0) {
    return true
  }
  const marked = ctx.attachmentsByMsg[msgIndex]
  for (const partIndex of handled) {
    const expected = marked?.has(partIndex) === true ? record.attachIndices : record.nonAttachIndices
    if (!expected.has(partIndex)) {
      return false
    }
  }
  return true
}

const hasUnhandledImage = (ctx: CaptureCtx, msgIndex: number, content: readonly unknown[]) =>
  someIndex(content, (part, partIndex) => !isHandled(ctx, msgIndex, partIndex) && isImagePart(part))

const matchIdPart = (
  ctx: CaptureCtx,
  msgIndex: number,
  partIndex: number,
  origPart: object,
  msgOrigin: object | undefined,
) => {
  const partOrigin = ctx.identity.partOriginOf(origPart)
  if (ctx.identity.isAttachment(origPart)) {
    mark(ctx, msgIndex, partIndex)
    const occ = takeOccurrence(ctx.state.attach, msgOrigin, partOrigin)
    if (occ !== undefined) {
      debitAttach(ctx.state, occ.owner, occ.partKey)
      noteRowOrigin(ctx, msgIndex, occ.record)
    }
    return
  }
  if (ctx.state.nonAttach.byPart.has(partOrigin)) {
    protect(ctx, msgIndex, partIndex)
    const occ = takeOccurrence(ctx.state.nonAttach, msgOrigin, partOrigin)
    if (occ !== undefined) {
      debitNonAttach(occ.owner, occ.partKey)
      noteRowOrigin(ctx, msgIndex, occ.record)
    }
  }
}

const matchRowIdentity = (
  ctx: CaptureCtx,
  msgIndex: number,
  matContent: readonly unknown[],
  origItem: unknown,
  origContent: readonly unknown[],
) => {
  const rawOrigin = Predicate.isObject(origItem) ? ctx.identity.originOf(origItem) : undefined
  const msgOrigin = rawOrigin !== undefined && ctx.state.knownMessages.has(rawOrigin) ? rawOrigin : undefined
  for (const [partIndex, matPart] of matContent.entries()) {
    const origPart = Predicate.isObject(matPart) ? ownValue(origContent, partIndex) : undefined
    if (Predicate.isObject(origPart)) {
      matchIdPart(ctx, msgIndex, partIndex, origPart, msgOrigin)
    }
  }
}

const matchByPartIdentity = (ctx: CaptureCtx) => {
  for (const [msgIndex, matItem] of ctx.materialized.entries()) {
    if (!isArrayRow(matItem)) {
      continue
    }
    const origItem = ownValue(ctx.returned, msgIndex)
    const origContent = ownValue(origItem, "content")
    if (Array.isArray(origContent)) {
      matchRowIdentity(ctx, msgIndex, matItem.content, origItem, origContent)
    }
  }
}

const applyOrderedRow = (ctx: CaptureCtx, msgIndex: number, content: readonly unknown[], record: RowRecord) => {
  record.used = true
  const { nonAttach, bucket } = record
  if (nonAttach !== undefined) {
    const keep = (partIndex: number, partKey: string) => {
      if (!tryProtect(ctx, msgIndex, partIndex, partKey, nonAttach.partCounts, nonAttach)) {
        protect(ctx, msgIndex, partIndex)
      }
    }
    scanContent(ctx, msgIndex, content, keep, record.nonAttachIndices)
    detachNonAttach(nonAttach)
  }
  if (bucket !== undefined) {
    const strip = (partIndex: number, partKey: string) => tryMark(ctx, msgIndex, partIndex, partKey, bucket)
    scanContent(ctx, msgIndex, content, strip, record.attachIndices)
  }
}

const tryOrderedRow = (
  ctx: CaptureCtx,
  msgIndex: number,
  matItem: Record<string, unknown>,
  content: readonly unknown[],
  record: RowRecord,
): boolean => {
  if (
    record.signature === undefined ||
    orderedRowSignature(matItem) !== record.signature ||
    !isCompatibleWithRecord(ctx, msgIndex, record)
  ) {
    return false
  }
  applyOrderedRow(ctx, msgIndex, content, record)
  return true
}

const matchKnownRow = (
  ctx: CaptureCtx,
  msgIndex: number,
  matItem: Record<string, unknown>,
  content: readonly unknown[],
  record: RowRecord,
) => {
  if (tryOrderedRow(ctx, msgIndex, matItem, content, record)) {
    return
  }
  const { nonAttach, bucket } = record
  if (nonAttach !== undefined && nonAttach.partCounts.size > 0) {
    scanContent(ctx, msgIndex, content, (i, k) => tryProtect(ctx, msgIndex, i, k, nonAttach.partCounts))
  }
  if (bucket !== undefined && bucket.partCounts.size > 0 && ctx.state.remainingParts.size > 0) {
    scanContent(ctx, msgIndex, content, (i, k) => tryMark(ctx, msgIndex, i, k, bucket))
  }
}

const takeKnownRecord = (ctx: CaptureCtx, msgIndex: number, msgOrigin: object): RowRecord | undefined => {
  const queue = ctx.state.rowsByMessage.get(msgOrigin)
  if (queue === undefined) {
    return undefined
  }
  const anchored = ctx.rowOriginRecord[msgIndex]
  if (anchored !== undefined && anchored !== MULTIPLE && !anchored.used && anchored.msgOrigin === msgOrigin) {
    anchored.used = true
    return anchored
  }
  const queued = nextInQueue(queue, (rec) => !rec.used, true)
  if (queued !== undefined) {
    queued.used = true
  }
  return queued
}

type KnownRow = readonly [number, Record<string, unknown>, readonly unknown[], RowRecord]

const matchKnownMessages = (ctx: CaptureCtx) => {
  const knownRows: KnownRow[] = []
  for (const [msgIndex, matItem] of ctx.materialized.entries()) {
    if (!isUserOrTool(matItem)) {
      continue
    }
    const origItem = ownValue(ctx.returned, msgIndex)
    const record = Predicate.isObject(origItem)
      ? takeKnownRecord(ctx, msgIndex, ctx.identity.originOf(origItem))
      : undefined
    if (record === undefined) {
      continue
    }
    detachNonAttach(record.nonAttach)
    if (Array.isArray(matItem.content)) {
      knownRows.push([msgIndex, matItem, matItem.content, record])
    }
  }
  for (const [msgIndex, matItem, content, record] of knownRows) {
    matchKnownRow(ctx, msgIndex, matItem, content, record)
  }
}

const matchIdentityAnchoredOrderedRows = (ctx: CaptureCtx) => {
  for (const [msgIndex, matItem] of ctx.materialized.entries()) {
    if (!isUnknownArrayRow(ctx, msgIndex, matItem)) {
      continue
    }
    const originRecord = ctx.rowOriginRecord[msgIndex]
    if (
      originRecord !== undefined &&
      originRecord !== MULTIPLE &&
      !originRecord.used &&
      hasUnhandledImage(ctx, msgIndex, matItem.content)
    ) {
      tryOrderedRow(ctx, msgIndex, matItem, matItem.content, originRecord)
    }
  }
}

const findOrderedRecord = (
  ctx: CaptureCtx,
  msgIndex: number,
  queue: Queue<RowRecord> | undefined,
): RowRecord | undefined => {
  if (queue === undefined) {
    return undefined
  }
  while (queue.head < queue.items.length && queue.items[queue.head]?.used === true) {
    queue.head += 1
  }
  let index = queue.head
  while (index < queue.items.length) {
    const candidate = queue.items[index]
    if (candidate !== undefined && !candidate.used && isCompatibleWithRecord(ctx, msgIndex, candidate)) {
      return candidate
    }
    index += 1
  }
  return undefined
}

const matchClonedOrderedRows = (ctx: CaptureCtx, hasHandled: boolean) => {
  if (ctx.state.rowsByOrderedSignature.size === 0) {
    return
  }
  for (const [msgIndex, matItem] of ctx.materialized.entries()) {
    const handledCount = ctx.handledByMsg[msgIndex]?.size ?? 0
    const countMatch = hasHandled ? handledCount > 0 : handledCount === 0
    if (
      !isUnknownArrayRow(ctx, msgIndex, matItem) ||
      !countMatch ||
      !hasUnhandledImage(ctx, msgIndex, matItem.content)
    ) {
      continue
    }
    const signature = orderedRowSignature(matItem)
    const record =
      signature === undefined
        ? undefined
        : findOrderedRecord(ctx, msgIndex, ctx.state.rowsByOrderedSignature.get(signature))
    if (record !== undefined) {
      applyOrderedRow(ctx, msgIndex, matItem.content, record)
    }
  }
}

const matchByContext = (ctx: CaptureCtx) => {
  if (ctx.state.remainingParts.size === 0) {
    return
  }
  for (const [msgIndex, matItem] of ctx.materialized.entries()) {
    if (!isUnknownArrayRow(ctx, msgIndex, matItem)) {
      continue
    }
    const contextKey = rowContextKey(matItem)
    const ctxNonAttach = ctx.state.nonAttachPartsByContext.get(contextKey)
    const byPart = ctx.state.byContextAndPart.get(contextKey)
    if (ctxNonAttach === undefined && byPart === undefined) {
      continue
    }
    scanContent(ctx, msgIndex, matItem.content, (partIndex, partKey) => {
      if (ctxNonAttach !== undefined && tryProtect(ctx, msgIndex, partIndex, partKey, ctxNonAttach)) {
        return
      }
      const bucket =
        (ctx.state.remainingParts.get(partKey) ?? 0) > 0
          ? nextInQueue(byPart?.get(partKey), (candidate) => (candidate.partCounts.get(partKey) ?? 0) > 0, false)
          : undefined
      if (bucket !== undefined) {
        tryMark(ctx, msgIndex, partIndex, partKey, bucket)
      }
    })
  }
}

const matchRemainingExactParts = (ctx: CaptureCtx) => {
  for (const [msgIndex, matItem] of ctx.materialized.entries()) {
    if (ctx.state.remainingParts.size === 0) {
      return
    }
    if (isArrayRow(matItem)) {
      scanContent(ctx, msgIndex, matItem.content, (partIndex, partKey) => {
        if (ctx.state.remainingParts.size > 0) {
          tryMark(ctx, msgIndex, partIndex, partKey, undefined)
        }
      })
    }
  }
}

export const captureAttachments = (
  returned: unknown,
  current: readonly RequestMessage[],
  materialized: readonly unknown[],
  identity: AttachmentIdentity,
): (Set<number> | undefined)[] => {
  const ctx: CaptureCtx = {
    returned,
    materialized,
    identity,
    state: buildAttachmentState(current, identity),
    attachmentsByMsg: Array.from({ length: materialized.length }),
    handledByMsg: Array.from({ length: materialized.length }),
    rowOriginRecord: Array.from({ length: materialized.length }),
  }
  matchByPartIdentity(ctx)
  matchKnownMessages(ctx)
  matchIdentityAnchoredOrderedRows(ctx)
  matchClonedOrderedRows(ctx, true)
  matchClonedOrderedRows(ctx, false)
  matchByContext(ctx)
  matchRemainingExactParts(ctx)
  return ctx.attachmentsByMsg
}
