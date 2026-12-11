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
  readonly bucket: Bucket | undefined
  readonly nonAttach: NonAttachEntry | undefined
  readonly attachIndices: readonly number[]
  readonly nonAttachIndices: readonly number[]
  used: boolean
}

interface Queue<A> {
  readonly items: A[]
  head: number
}

interface AttachmentState {
  readonly remainingParts: Map<string, number>
  readonly byContextAndPart: Map<string, Map<string, Queue<Bucket>>>
  readonly nonAttachPartsByContext: Map<string, Map<string, number>>
  readonly attachMeta: WeakMap<object, { readonly bucket: Bucket; readonly partKey: string | undefined }>
  readonly nonAttachMeta: WeakMap<object, { readonly nonAttach: NonAttachEntry; readonly partKey: string | undefined }>
  readonly knownMessages: WeakSet<object>
  readonly rowByMessage: WeakMap<object, RowRecord>
  readonly rowsByOrderedSignature: Map<string, Queue<RowRecord>>
}

interface CaptureCtx {
  readonly returned: unknown
  readonly materialized: readonly unknown[]
  readonly identity: AttachmentIdentity
  readonly state: AttachmentState
  readonly attachmentsByMsg: (Set<number> | undefined)[]
  readonly handledByMsg: (Set<number> | undefined)[]
}

const canonicalArray = (items: readonly unknown[], seen: WeakSet<object>): string =>
  `[${items.map((item) => canonicalJson(item, seen) ?? "null").join(",")}]`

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

const ensureMap = <V>(map: Map<string, V>, key: string, create: () => V): V => {
  let value = map.get(key)
  if (value === undefined) {
    value = create()
    map.set(key, value)
  }
  return value
}

const pushQueue = <A>(queues: Map<string, Queue<A>>, key: string, item: A) => {
  ensureMap(queues, key, () => ({ items: [], head: 0 })).items.push(item)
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

const isLiveOrderedRow = (record: RowRecord) =>
  !record.used && ((record.bucket?.partCounts.size ?? 0) > 0 || (record.nonAttach?.partCounts.size ?? 0) > 0)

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

const indexRowParts = (
  state: AttachmentState,
  identity: AttachmentIdentity,
  content: readonly unknown[],
  contextKey: string,
): RowRecord | undefined => {
  const attachIndices: number[] = []
  const nonAttachIndices: number[] = []
  let bucket: Bucket | undefined
  let nonAttach: NonAttachEntry | undefined
  for (const [partIndex, part] of content.entries()) {
    if (!Predicate.isObject(part)) {
      continue
    }
    const partKey = imagePartKey(part)
    if (identity.isAttachment(part)) {
      bucket ??= { contextKey, partCounts: new Map() }
      attachIndices.push(partIndex)
      state.attachMeta.set(identity.partOriginOf(part), { bucket, partKey })
      adjustCount(bucket.partCounts, partKey, 1)
      adjustCount(state.remainingParts, partKey, 1)
    } else if (partKey !== undefined) {
      nonAttach ??= {
        contextCounts: ensureMap(state.nonAttachPartsByContext, contextKey, () => new Map()),
        partCounts: new Map(),
        detached: false,
      }
      nonAttachIndices.push(partIndex)
      state.nonAttachMeta.set(identity.partOriginOf(part), { nonAttach, partKey })
      adjustCount(nonAttach.partCounts, partKey, 1)
      adjustCount(nonAttach.contextCounts, partKey, 1)
    }
  }
  return bucket === undefined && nonAttach === undefined
    ? undefined
    : { bucket, nonAttach, attachIndices, nonAttachIndices, used: false }
}

const indexCurrentMessage = (state: AttachmentState, identity: AttachmentIdentity, message: RequestMessage) => {
  if (!isUserOrTool(message)) {
    return
  }
  const msgOrigin = identity.originOf(message)
  state.knownMessages.add(msgOrigin)
  const record = Array.isArray(message.content)
    ? indexRowParts(state, identity, message.content, rowContextKey(message))
    : undefined
  if (record === undefined) {
    return
  }
  if (record.bucket !== undefined) {
    const byPart = ensureMap(state.byContextAndPart, record.bucket.contextKey, () => new Map())
    for (const partKey of record.bucket.partCounts.keys()) {
      pushQueue(byPart, partKey, record.bucket)
    }
  }
  if (!state.rowByMessage.has(msgOrigin)) {
    state.rowByMessage.set(msgOrigin, record)
  }
  const signature = orderedRowSignature(message)
  if (signature !== undefined) {
    pushQueue(state.rowsByOrderedSignature, signature, record)
  }
}

const buildAttachmentState = (current: readonly RequestMessage[], identity: AttachmentIdentity): AttachmentState => {
  const state: AttachmentState = {
    remainingParts: new Map(),
    byContextAndPart: new Map(),
    nonAttachPartsByContext: new Map(),
    attachMeta: new WeakMap(),
    nonAttachMeta: new WeakMap(),
    knownMessages: new WeakSet(),
    rowByMessage: new WeakMap(),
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
  if (!isUserOrTool(item) || !Array.isArray(item.content)) {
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
) => {
  for (const [partIndex, matPart] of content.entries()) {
    const partKey = isHandled(ctx, msgIndex, partIndex) ? undefined : imagePartKey(matPart)
    if (partKey !== undefined) {
      visit(partIndex, partKey)
    }
  }
}

const matchIdPart = (
  ctx: CaptureCtx,
  msgIndex: number,
  partIndex: number,
  origPart: object,
  debitedAttach: WeakSet<object>,
  debitedNonAttach: WeakSet<object>,
) => {
  const origin = ctx.identity.partOriginOf(origPart)
  if (ctx.identity.isAttachment(origPart)) {
    mark(ctx, msgIndex, partIndex)
    if (!debitedAttach.has(origin)) {
      debitedAttach.add(origin)
      const meta = ctx.state.attachMeta.get(origin)
      if (meta !== undefined) {
        debitAttach(ctx.state, meta.bucket, meta.partKey)
      }
    }
    return
  }
  const meta = ctx.state.nonAttachMeta.get(origin)
  if (meta !== undefined) {
    protect(ctx, msgIndex, partIndex)
    if (!debitedNonAttach.has(origin)) {
      debitedNonAttach.add(origin)
      debitNonAttach(meta.nonAttach, meta.partKey)
    }
  }
}

const matchByPartIdentity = (ctx: CaptureCtx) => {
  const debitedAttach = new WeakSet<object>()
  const debitedNonAttach = new WeakSet<object>()
  for (const [msgIndex, matItem] of ctx.materialized.entries()) {
    if (!isUserOrTool(matItem) || !Array.isArray(matItem.content)) {
      continue
    }
    const origContent = ownValue(ownValue(ctx.returned, msgIndex), "content")
    if (!Array.isArray(origContent)) {
      continue
    }
    for (const [partIndex, matPart] of matItem.content.entries()) {
      const origPart = Predicate.isObject(matPart) ? ownValue(origContent, partIndex) : undefined
      if (Predicate.isObject(origPart)) {
        matchIdPart(ctx, msgIndex, partIndex, origPart, debitedAttach, debitedNonAttach)
      }
    }
  }
}

const matchKnownRow = (ctx: CaptureCtx, msgIndex: number, content: readonly unknown[], record: RowRecord) => {
  const { nonAttach, bucket } = record
  if (nonAttach !== undefined && nonAttach.partCounts.size > 0) {
    scanContent(ctx, msgIndex, content, (partIndex, partKey) => {
      tryProtect(ctx, msgIndex, partIndex, partKey, nonAttach.partCounts)
    })
  }
  if (bucket !== undefined && bucket.partCounts.size > 0 && ctx.state.remainingParts.size > 0) {
    scanContent(ctx, msgIndex, content, (partIndex, partKey) => {
      tryMark(ctx, msgIndex, partIndex, partKey, bucket)
    })
  }
}

const matchKnownMessages = (ctx: CaptureCtx) => {
  const knownRows: { readonly msgIndex: number; readonly content: readonly unknown[]; readonly record: RowRecord }[] =
    []
  for (const [msgIndex, matItem] of ctx.materialized.entries()) {
    if (!isUserOrTool(matItem)) {
      continue
    }
    const origItem = ownValue(ctx.returned, msgIndex)
    const record = Predicate.isObject(origItem)
      ? ctx.state.rowByMessage.get(ctx.identity.originOf(origItem))
      : undefined
    if (record === undefined) {
      continue
    }
    record.used = true
    detachNonAttach(record.nonAttach)
    if (Array.isArray(matItem.content)) {
      knownRows.push({ msgIndex, content: matItem.content, record })
    }
  }
  for (const row of knownRows) {
    matchKnownRow(ctx, row.msgIndex, row.content, row.record)
  }
}

const applyOrderedRow = (ctx: CaptureCtx, msgIndex: number, content: readonly unknown[], record: RowRecord) => {
  record.used = true
  const { nonAttach, bucket } = record
  if (nonAttach !== undefined) {
    for (const partIndex of record.nonAttachIndices) {
      const partKey = imagePartKey(content[partIndex])
      if (partKey !== undefined) {
        tryProtect(ctx, msgIndex, partIndex, partKey, nonAttach.partCounts, nonAttach)
      }
    }
    detachNonAttach(nonAttach)
  }
  if (bucket !== undefined) {
    for (const partIndex of record.attachIndices) {
      const partKey = imagePartKey(content[partIndex])
      if (partKey !== undefined) {
        tryMark(ctx, msgIndex, partIndex, partKey, bucket)
      }
    }
  }
}

const matchOrderedClonedRows = (ctx: CaptureCtx) => {
  if (ctx.state.rowsByOrderedSignature.size === 0) {
    return
  }
  for (const [msgIndex, matItem] of ctx.materialized.entries()) {
    if (!isUnknownArrayRow(ctx, msgIndex, matItem) || (ctx.handledByMsg[msgIndex]?.size ?? 0) > 0) {
      continue
    }
    const signature = orderedRowSignature(matItem)
    const record =
      signature === undefined
        ? undefined
        : nextInQueue(ctx.state.rowsByOrderedSignature.get(signature), isLiveOrderedRow, true)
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
    if (!isUserOrTool(matItem) || !Array.isArray(matItem.content)) {
      continue
    }
    for (const [partIndex, matPart] of matItem.content.entries()) {
      const partKey = isHandled(ctx, msgIndex, partIndex) ? undefined : imagePartKey(matPart)
      if (
        partKey !== undefined &&
        tryMark(ctx, msgIndex, partIndex, partKey, undefined) &&
        ctx.state.remainingParts.size === 0
      ) {
        return
      }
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
  }
  matchByPartIdentity(ctx)
  matchKnownMessages(ctx)
  matchOrderedClonedRows(ctx)
  matchByContext(ctx)
  matchRemainingExactParts(ctx)
  return ctx.attachmentsByMsg
}
