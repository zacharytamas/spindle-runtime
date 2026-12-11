import type { ContentPart, Message, ModelDefinition, ProviderMessage } from "@standardagents/spec"
import { Predicate } from "effect"
import type { AssembledMessage, RequestMessage } from "#runtime/execution/llm-history.ts"
import type { Loaded } from "#runtime/execution/turn.ts"
import { someIndex } from "#runtime/untrusted.ts"

type Model = Loaded<ModelDefinition>

export const imageCapable = (model: Model) => {
  const caps = model.value.capabilities
  return (caps?.supportsImages ?? caps?.vision) === true
}

const sameSource = (stored: unknown, model: Model) =>
  Predicate.isObject(stored) && stored.definition === model.qualifiedName && stored.model === model.value.model

// Messages section 1.3: a candidate gets reasoning details only from its own definition and native model.
export const acceptsDetailsOf = (candidates: readonly Model[]) => (message: Message) =>
  someIndex(candidates, (model) => sameSource(message.metadata?.reasoning_source, model))

// Rule 7: WeakMap/WeakSet provenance carried across hook clones and redaction without relying on content hashes.
const AMBIGUOUS = Symbol("ambiguous reasoning source")
const UNTRACKED = Symbol("untracked reasoning source")
const detailSources = new WeakMap<object, unknown>()
const attachmentParts = new WeakSet<object>()
const liftedUserMessages = new WeakSet<object>()
const liftedLabels = new WeakSet<object>()

const setReasoningElements = (details: object, source: unknown) => {
  if (!Array.isArray(details)) {
    detailSources.set(details, source)
    return
  }
  if (details.length === 0) {
    detailSources.set(details, source)
    return
  }
  for (const item of details) {
    if (Predicate.isObject(item)) {
      detailSources.set(item, source)
    }
  }
}

export const noteReasoningSource = <A extends object>(details: A, message: Message): A => {
  const source = message.metadata?.reasoning_source
  if (source !== undefined) {
    setReasoningElements(details, source)
  }
  return details
}

export const carryDetailSource = <A extends object>(from: object | undefined, to: A): A => {
  if (from === undefined) {
    return to
  }
  if (!Array.isArray(from) || !Array.isArray(to)) {
    if (detailSources.has(from)) {
      detailSources.set(to, detailSources.get(from))
    }
    return to
  }
  if (from.length === 0 && to.length === 0 && detailSources.has(from)) {
    detailSources.set(to, detailSources.get(from))
    return to
  }
  for (const [index, item] of from.entries()) {
    const target = to[index]
    if (Predicate.isObject(item) && Predicate.isObject(target) && detailSources.has(item)) {
      detailSources.set(target, detailSources.get(item))
    }
  }
  return to
}

export const markAttachmentPart = <A extends object>(part: A): A => {
  attachmentParts.add(part)
  return part
}

export const carryAttachmentPart = <A extends object>(from: object, to: A): A => {
  if (attachmentParts.has(from)) {
    attachmentParts.add(to)
  }
  return to
}

export const markLiftedMessage = <A extends object>(message: A): A => {
  liftedUserMessages.add(message)
  return message
}

export const carryLiftedMessage = <A extends object>(from: object, to: A): A => {
  if (liftedUserMessages.has(from)) {
    liftedUserMessages.add(to)
  }
  return to
}

export const markLiftedLabel = <A extends object>(part: A): A => {
  liftedLabels.add(part)
  return part
}

export const carryLiftedLabel = <A extends object>(from: object, to: A): A => {
  if (liftedLabels.has(from)) {
    liftedLabels.add(to)
  }
  return to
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

const canonicalJson = (value: unknown, seen = new WeakSet<object>()): string | undefined => {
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

const sourceKey = (source: unknown) => {
  if (source === AMBIGUOUS) {
    return "__AMBIGUOUS__"
  }
  if (source === UNTRACKED) {
    return "__UNTRACKED__"
  }
  try {
    return canonicalJson(source) ?? ""
  } catch {
    return ""
  }
}

const combineElementSources = (sources: readonly unknown[]): unknown => {
  if (sources.length === 0) {
    return undefined
  }
  let chosen: unknown
  let hasChosen = false
  let sawUntracked = false
  for (const source of sources) {
    if (source === AMBIGUOUS) {
      return AMBIGUOUS
    }
    if (source === undefined || source === UNTRACKED) {
      sawUntracked = true
      continue
    }
    if (!hasChosen) {
      chosen = source
      hasChosen = true
    } else if (sourceKey(chosen) !== sourceKey(source)) {
      return AMBIGUOUS
    }
  }
  if (!hasChosen) {
    return undefined
  }
  return sawUntracked ? AMBIGUOUS : chosen
}

const sourceOfDetails = (details: unknown): unknown => {
  if (typeof details !== "object" || details === null) {
    return undefined
  }
  if (!Array.isArray(details) || details.length === 0) {
    return detailSources.get(details)
  }
  return combineElementSources(details.map((item) => (Predicate.isObject(item) ? detailSources.get(item) : undefined)))
}

const detailField = (value: unknown) => (typeof value === "string" ? value : null)

const detailsSignature = (details: unknown) => {
  if (!Predicate.isObject(details)) {
    return undefined
  }
  try {
    return JSON.stringify([
      detailField(details.type),
      detailField(details.id),
      detailField(details.text),
      detailField(details.data),
      detailField(details.format),
    ])
  } catch {
    return undefined
  }
}

const imageKey = (part: unknown): string | undefined => {
  if (!Predicate.isObject(part)) {
    return undefined
  }
  if (part.type === "image" && typeof part.mediaType === "string" && typeof part.data === "string") {
    return `image:${part.mediaType}:${part.data}`
  }
  if (part.type === "image_url" && Predicate.isObject(part.image_url) && typeof part.image_url.url === "string") {
    return `image_url:${part.image_url.url}`
  }
  return undefined
}

export const tagLLMMessage = (from: AssembledMessage, to: RequestMessage): RequestMessage => {
  if (
    from.role === "assistant" &&
    to.role === "assistant" &&
    from.reasoningDetails !== undefined &&
    to.reasoning_details !== undefined
  ) {
    carryDetailSource(from.reasoningDetails, to.reasoning_details)
  }
  if (Array.isArray(to.content)) {
    let originParts: readonly unknown[] | undefined
    if (Array.isArray(from.content)) {
      originParts = from.content
    } else if (Predicate.isObject(from.content) && "parts" in from.content && Array.isArray(from.content.parts)) {
      originParts = from.content.parts
    }
    if (originParts !== undefined) {
      for (const [index, part] of to.content.entries()) {
        const originPart = originParts[index]
        if (Predicate.isObject(originPart) && Predicate.isObject(part)) {
          carryAttachmentPart(originPart, part)
        }
      }
    }
  }
  return to
}

const clonedMessages = new WeakMap<object, object>()
const originOf = (item: object): object => clonedMessages.get(item) ?? item
const clonedParts = new WeakMap<object, object>()
const partOriginOf = (part: object): object => clonedParts.get(part) ?? part

export const cloneHistoryWithProvenance = (messages: readonly RequestMessage[]): RequestMessage[] => {
  const cloned = structuredClone(messages) as RequestMessage[]
  for (const [index, source] of messages.entries()) {
    const target = cloned[index]
    if (target === undefined) {
      continue
    }
    clonedMessages.set(target, originOf(source))
    if (
      source.role === "assistant" &&
      target.role === "assistant" &&
      source.reasoning_details !== undefined &&
      target.reasoning_details !== undefined
    ) {
      carryDetailSource(source.reasoning_details, target.reasoning_details)
    }
    if (
      (source.role === "user" || source.role === "tool") &&
      Array.isArray(source.content) &&
      Array.isArray(target.content)
    ) {
      for (const [partIndex, part] of source.content.entries()) {
        const targetPart = target.content[partIndex]
        if (Predicate.isObject(part) && Predicate.isObject(targetPart)) {
          carryAttachmentPart(part, targetPart)
          clonedParts.set(targetPart, partOriginOf(part))
        }
      }
    }
  }
  return cloned
}

const ownValue = (target: unknown, key: string | number): unknown => {
  if (typeof target !== "object" || target === null) {
    return undefined
  }
  const desc = Object.getOwnPropertyDescriptor(target, key)
  return desc !== undefined && "value" in desc ? desc.value : undefined
}

interface DetailsIndex {
  readonly byMessage: WeakMap<object, Map<string, unknown>>
  readonly emptyByMessage: WeakMap<object, unknown>
  readonly byElement: ReadonlyMap<string, unknown>
}

const recordSignature = (map: Map<string, unknown>, signature: string, source: unknown) => {
  if (!map.has(signature)) {
    map.set(signature, source)
  } else if (sourceKey(map.get(signature)) !== sourceKey(source)) {
    map.set(signature, AMBIGUOUS)
  }
}

const currentDetailsIndex = (current: readonly RequestMessage[]): DetailsIndex => {
  const byMessage = new WeakMap<object, Map<string, unknown>>()
  const emptyByMessage = new WeakMap<object, unknown>()
  const byElement = new Map<string, unknown>()
  for (const message of current) {
    if (message.role !== "assistant" || !Array.isArray(message.reasoning_details)) {
      continue
    }
    const msgOrigin = originOf(message)
    if (message.reasoning_details.length === 0) {
      const source = detailSources.has(message.reasoning_details)
        ? detailSources.get(message.reasoning_details)
        : UNTRACKED
      if (!emptyByMessage.has(msgOrigin)) {
        emptyByMessage.set(msgOrigin, source)
      } else if (sourceKey(emptyByMessage.get(msgOrigin)) !== sourceKey(source)) {
        emptyByMessage.set(msgOrigin, AMBIGUOUS)
      }
      continue
    }
    let msgMap = byMessage.get(msgOrigin)
    if (msgMap === undefined) {
      msgMap = new Map()
      byMessage.set(msgOrigin, msgMap)
    }
    for (const item of message.reasoning_details) {
      if (!Predicate.isObject(item)) {
        continue
      }
      const signature = detailsSignature(item)
      if (signature === undefined) {
        continue
      }
      const source = detailSources.has(item) ? detailSources.get(item) : UNTRACKED
      recordSignature(msgMap, signature, source)
      recordSignature(byElement, signature, source)
    }
  }
  return { byMessage, emptyByMessage, byElement }
}

interface AttachmentBucket {
  readonly contextKey: string
  readonly counts: Map<string, number>
  readonly partCounts: Map<string, number>
  readonly partCountsByKey: Map<string, Map<string, number>>
  readonly partCursors: Map<string, PartKeyCursor>
  attachSequences: Map<string, SourceKeySequence>
  nonAttach: NonAttachmentMessageEntry | undefined
  total: number
}

interface SourceKeySlot {
  readonly isPreview: boolean
  readonly partKey: string
  used: boolean
}

interface DequeIndices {
  readonly indices: number[]
  head: number
  tail: number
}

interface SourceKeySequence {
  readonly slots: SourceKeySlot[]
  readonly attachByPart: Map<string, DequeIndices>
  readonly attachAll: DequeIndices
  readonly previewByPart: Map<string, DequeIndices>
  readonly previewAll: DequeIndices
  nextAttach: number
  leadingCount: number
}

interface PartMeta {
  readonly bucket: AttachmentBucket
  readonly key: string | undefined
  readonly partKey: string | undefined
  readonly slotIndex: number | undefined
}

interface BucketNode {
  readonly bucket: AttachmentBucket
  next: BucketNode | undefined
}

interface BucketQueue {
  head: BucketNode | undefined
  tail: BucketNode | undefined
}

interface NonAttachmentPartMeta {
  readonly key: string | undefined
  readonly partKey: string | undefined
  readonly msgOrigin: object
  readonly slotIndex: number | undefined
}

interface PartKeyCursor {
  readonly keys: readonly string[]
  head: number
}

interface NonAttachmentMessageEntry {
  readonly contextCounts: Map<string, number>
  readonly counts: Map<string, number>
  readonly contextPartCounts: Map<string, number>
  readonly partCounts: Map<string, number>
  readonly partCountsByKey: Map<string, Map<string, number>>
  readonly partCursors: Map<string, PartKeyCursor>
  readonly sequences: Map<string, SourceKeySequence>
  contextDetached: boolean
}

interface OriginalRowRecord {
  readonly bucket: AttachmentBucket | undefined
  readonly nonAttach: NonAttachmentMessageEntry | undefined
  readonly nonAttachIndices: ReadonlySet<number>
  used: boolean
}

interface RowQueue {
  readonly items: OriginalRowRecord[]
  head: number
}

interface NonAttachmentQueue {
  readonly items: NonAttachmentMessageEntry[]
  head: number
}

interface AttachmentState {
  readonly remaining: Map<string, number>
  readonly remainingParts: Map<string, number>
  readonly byContextAndImage: Map<string, Map<string, BucketQueue>>
  readonly byContextAndPart: Map<string, Map<string, BucketQueue>>
  readonly byPart: Map<string, BucketQueue>
  readonly mixedBuckets: AttachmentBucket[]
  readonly partMeta: WeakMap<object, PartMeta>
  readonly messageBucket: WeakMap<object, AttachmentBucket>
  readonly nonAttachmentParts: WeakMap<object, NonAttachmentPartMeta>
  readonly knownMessages: WeakSet<object>
  readonly rowByMessage: WeakMap<object, OriginalRowRecord>
  readonly rowsByOrderedSignature: Map<string, RowQueue>
  readonly rowsBySignature: Map<string, RowQueue>
  readonly nonAttachmentByContext: Map<string, Map<string, number>>
  readonly nonAttachmentPartsByContext: Map<string, Map<string, number>>
  readonly nonAttachByContextAndPart: Map<string, Map<string, NonAttachmentQueue>>
  readonly nonAttachByPart: Map<string, NonAttachmentQueue>
}

const decrement = (counts: Map<string, number> | undefined, key: string | undefined, amount = 1) => {
  if (counts === undefined || key === undefined || amount <= 0) {
    return
  }
  const count = counts.get(key) ?? 0
  if (count <= amount) {
    counts.delete(key)
  } else {
    counts.set(key, count - amount)
  }
}

const messageContextKey = (item: Record<string, unknown>): string => {
  if (!Array.isArray(item.content)) {
    return ""
  }
  const summary: Record<string, unknown> = {
    role: item.role,
    nonImageParts: item.content.filter((part) => imageKey(part) === undefined),
    ...(item.role === "tool"
      ? {
          tool_call_id: item.tool_call_id ?? null,
          name: item.name ?? null,
          tool_status: item.tool_status ?? null,
        }
      : {}),
  }
  try {
    return canonicalJson(summary) ?? ""
  } catch {
    return ""
  }
}

const pushBucket = (queue: BucketQueue, bucket: AttachmentBucket) => {
  const node: BucketNode = { bucket, next: undefined }
  if (queue.tail === undefined) {
    queue.head = node
  } else {
    queue.tail.next = node
  }
  queue.tail = node
}

const indexGlobalBucketKeys = (byKey: Map<string, BucketQueue>, bucket: AttachmentBucket, keys: Iterable<string>) => {
  for (const key of keys) {
    let queue = byKey.get(key)
    if (queue === undefined) {
      queue = { head: undefined, tail: undefined }
      byKey.set(key, queue)
    }
    pushBucket(queue, bucket)
  }
}

const indexBucketKeys = (
  byContextAndKey: Map<string, Map<string, BucketQueue>>,
  bucket: AttachmentBucket,
  keys: Iterable<string>,
) => {
  let byKey = byContextAndKey.get(bucket.contextKey)
  if (byKey === undefined) {
    byKey = new Map()
    byContextAndKey.set(bucket.contextKey, byKey)
  }
  indexGlobalBucketKeys(byKey, bucket, keys)
}

const imagePartKey = (part: unknown): string | undefined => {
  const key = imageKey(part)
  if (key === undefined) {
    return undefined
  }
  try {
    return canonicalJson(part) ?? key
  } catch {
    return key
  }
}

const orderedRowSignature = (item: Record<string, unknown>): string | undefined => {
  if (!Array.isArray(item.content)) {
    return undefined
  }
  if (!someIndex(item.content, (part) => imageKey(part) !== undefined)) {
    return undefined
  }
  try {
    return canonicalJson({
      role: item.role,
      content: item.content,
      ...(item.role === "tool"
        ? {
            tool_call_id: item.tool_call_id ?? null,
            name: item.name ?? null,
            tool_status: item.tool_status ?? null,
          }
        : {}),
    })
  } catch {
    return undefined
  }
}

const compareKey = ([a]: readonly [string, number], [b]: readonly [string, number]): number => {
  if (a < b) {
    return -1
  }
  return a > b ? 1 : 0
}

const rowSignature = (contextKey: string, counts: ReadonlyMap<string, number>): string | undefined => {
  if (counts.size === 0) {
    return undefined
  }
  const entries = [...counts.entries()].toSorted(compareKey)
  try {
    return canonicalJson([contextKey, entries])
  } catch {
    return undefined
  }
}

const indexRow = (rowsBySignature: Map<string, RowQueue>, signature: string, record: OriginalRowRecord) => {
  let queue = rowsBySignature.get(signature)
  if (queue === undefined) {
    queue = { items: [], head: 0 }
    rowsBySignature.set(signature, queue)
  }
  queue.items.push(record)
}

const addContextCounts = (
  nonAttachmentByContext: Map<string, Map<string, number>>,
  contextKey: string,
  counts: ReadonlyMap<string, number>,
): Map<string, number> => {
  let contextCounts = nonAttachmentByContext.get(contextKey)
  if (contextCounts === undefined) {
    contextCounts = new Map()
    nonAttachmentByContext.set(contextKey, contextCounts)
  }
  for (const [key, count] of counts) {
    contextCounts.set(key, (contextCounts.get(key) ?? 0) + count)
  }
  return contextCounts
}

const addCount = (counts: Map<string, number>, key: string) => {
  counts.set(key, (counts.get(key) ?? 0) + 1)
}

const addPartCountByKey = (partCountsByKey: Map<string, Map<string, number>>, key: string, partKey: string) => {
  let byPart = partCountsByKey.get(key)
  if (byPart === undefined) {
    byPart = new Map()
    partCountsByKey.set(key, byPart)
  }
  addCount(byPart, partKey)
}

const recordCursorInit = (stats: ProvenanceStats | undefined) => {
  if (stats !== undefined && stats.partCursorInits !== undefined) {
    stats.partCursorInits += 1
  }
}

const recordCursorLookup = (stats: ProvenanceStats | undefined) => {
  if (stats !== undefined && stats.partCursorLookups !== undefined) {
    stats.partCursorLookups += 1
  }
}

const recordCursorStep = (stats: ProvenanceStats | undefined) => {
  if (stats !== undefined && stats.partCursorSteps !== undefined) {
    stats.partCursorSteps += 1
  }
}

const nextLiveCursorKey = (
  byPart: ReadonlyMap<string, number>,
  cursor: PartKeyCursor,
  stats?: ProvenanceStats,
): string | undefined => {
  while (cursor.head < cursor.keys.length) {
    recordCursorStep(stats)
    const candidate = cursor.keys[cursor.head]
    if (candidate !== undefined && (byPart.get(candidate) ?? 0) > 0) {
      return candidate
    }
    cursor.head += 1
  }
  return undefined
}

const takeOwnedPartKey = (
  partCountsByKey: ReadonlyMap<string, ReadonlyMap<string, number>>,
  cursors: Map<string, PartKeyCursor>,
  key: string,
  preferredPartKey: string | undefined,
  stats?: ProvenanceStats,
): string | undefined => {
  const byPart = partCountsByKey.get(key)
  if (byPart === undefined) {
    return undefined
  }
  if (preferredPartKey !== undefined && (byPart.get(preferredPartKey) ?? 0) > 0) {
    return preferredPartKey
  }
  recordCursorLookup(stats)
  let cursor = cursors.get(key)
  if (cursor === undefined) {
    recordCursorInit(stats)
    cursor = { keys: [...byPart.keys()], head: 0 }
    cursors.set(key, cursor)
  }
  return nextLiveCursorKey(byPart, cursor, stats)
}

const decrementOwnedPart = (
  partCounts: Map<string, number>,
  partCountsByKey: Map<string, Map<string, number>>,
  key: string,
  ownedPartKey: string | undefined,
) => {
  if (ownedPartKey === undefined) {
    return
  }
  decrement(partCounts, ownedPartKey)
  const byPart = partCountsByKey.get(key)
  if (byPart === undefined) {
    return
  }
  decrement(byPart, ownedPartKey)
  if (byPart.size === 0) {
    partCountsByKey.delete(key)
  }
}

const newDeque = (indices: number[]): DequeIndices => ({
  indices,
  head: 0,
  tail: indices.length - 1,
})

const pushDequeIndex = (byPart: Map<string, number[]>, partKey: string, index: number) => {
  const existing = byPart.get(partKey)
  if (existing === undefined) {
    byPart.set(partKey, [index])
  } else {
    existing.push(index)
  }
}

const advanceNextAttach = (seq: SourceKeySequence) => {
  while (seq.nextAttach < seq.slots.length) {
    const slot = seq.slots[seq.nextAttach]
    if (slot === undefined || slot.used) {
      seq.nextAttach += 1
      continue
    }
    if (slot.isPreview) {
      seq.leadingCount += 1
      seq.nextAttach += 1
      continue
    }
    return
  }
}

const markSlotUsedAt = (seq: SourceKeySequence, index: number) => {
  const slot = seq.slots[index]
  if (slot === undefined || slot.used) {
    return
  }
  slot.used = true
  if (slot.isPreview) {
    if (index < seq.nextAttach) {
      seq.leadingCount -= 1
    }
    return
  }
  if (index === seq.nextAttach) {
    seq.nextAttach += 1
    advanceNextAttach(seq)
  }
}

const peekHeadUnused = (seq: SourceKeySequence, deque: DequeIndices): number | undefined => {
  while (deque.head <= deque.tail) {
    const idx = deque.indices[deque.head]
    if (idx !== undefined && !seq.slots[idx]?.used) {
      return idx
    }
    deque.head += 1
  }
  return undefined
}

const popHeadUnused = (seq: SourceKeySequence, deque: DequeIndices): number | undefined => {
  const idx = peekHeadUnused(seq, deque)
  if (idx !== undefined) {
    deque.head += 1
  }
  return idx
}

const popTailUnused = (seq: SourceKeySequence, deque: DequeIndices, minIndex: number): number | undefined => {
  while (deque.tail >= deque.head) {
    const idx = deque.indices[deque.tail]
    if (idx === undefined || seq.slots[idx]?.used) {
      deque.tail -= 1
      continue
    }
    if (idx < minIndex) {
      return undefined
    }
    deque.tail -= 1
    return idx
  }
  return undefined
}

const hasLeadingPreviewPart = (seq: SourceKeySequence | undefined, partKey: string): boolean => {
  if (seq === undefined || seq.leadingCount <= 0) {
    return false
  }
  const deque = seq.previewByPart.get(partKey)
  const idx = deque === undefined ? undefined : peekHeadUnused(seq, deque)
  return idx !== undefined && idx < seq.nextAttach
}

const consumeAttachSlot = (
  seq: SourceKeySequence,
  partKey: string | undefined,
  slotIndex?: number,
): string | undefined => {
  if (slotIndex !== undefined) {
    const slot = seq.slots[slotIndex]
    if (slot !== undefined && !slot.used && !slot.isPreview) {
      markSlotUsedAt(seq, slotIndex)
      return slot.partKey
    }
  }
  const partDeque = partKey === undefined ? undefined : seq.attachByPart.get(partKey)
  const partIdx = partDeque === undefined ? undefined : popHeadUnused(seq, partDeque)
  const idx = partIdx ?? popHeadUnused(seq, seq.attachAll)
  if (idx === undefined) {
    return undefined
  }
  markSlotUsedAt(seq, idx)
  return seq.slots[idx]?.partKey
}

const popPreviewFromDeque = (
  seq: SourceKeySequence,
  deque: DequeIndices,
  preferLeading: boolean | undefined,
): number | undefined => {
  if (preferLeading === false) {
    return popTailUnused(seq, deque, seq.nextAttach) ?? popTailUnused(seq, deque, 0)
  }
  return popHeadUnused(seq, deque)
}

const consumePreviewSlot = (
  seq: SourceKeySequence,
  partKey: string | undefined,
  preferLeading: boolean | undefined,
  slotIndex?: number,
): string | undefined => {
  if (slotIndex !== undefined) {
    const slot = seq.slots[slotIndex]
    if (slot !== undefined && !slot.used && slot.isPreview) {
      markSlotUsedAt(seq, slotIndex)
      return slot.partKey
    }
  }
  const partDeque = partKey === undefined ? undefined : seq.previewByPart.get(partKey)
  const partIdx = partDeque === undefined ? undefined : popPreviewFromDeque(seq, partDeque, preferLeading)
  const idx = partIdx ?? popPreviewFromDeque(seq, seq.previewAll, preferLeading)
  if (idx === undefined) {
    return undefined
  }
  markSlotUsedAt(seq, idx)
  return seq.slots[idx]?.partKey
}

const debitNonAttachment = (
  msgEntry: NonAttachmentMessageEntry | undefined,
  key: string | undefined,
  partKey: string | undefined,
  isLeading?: boolean,
  slotIndex?: number,
  stats?: ProvenanceStats,
) => {
  if (msgEntry === undefined || key === undefined || (msgEntry.counts.get(key) ?? 0) <= 0) {
    return
  }
  const seq = msgEntry.sequences.get(key)
  const seqPartKey = seq === undefined ? undefined : consumePreviewSlot(seq, partKey, isLeading, slotIndex)
  const ownedPartKey =
    seqPartKey ?? takeOwnedPartKey(msgEntry.partCountsByKey, msgEntry.partCursors, key, partKey, stats)
  decrement(msgEntry.counts, key)
  decrementOwnedPart(msgEntry.partCounts, msgEntry.partCountsByKey, key, ownedPartKey)
  if (!msgEntry.contextDetached) {
    decrement(msgEntry.contextCounts, key)
    decrement(msgEntry.contextPartCounts, ownedPartKey)
  }
}

const subtractContextCounts = (counts: ReadonlyMap<string, number>, contextCounts: Map<string, number>) => {
  for (const [key, remainingCount] of counts) {
    if (remainingCount > 0) {
      decrement(contextCounts, key, remainingCount)
    }
  }
}

const detachNonAttachmentFromContext = (msgEntry: NonAttachmentMessageEntry) => {
  if (msgEntry.contextDetached) {
    return
  }
  msgEntry.contextDetached = true
  subtractContextCounts(msgEntry.counts, msgEntry.contextCounts)
  subtractContextCounts(msgEntry.partCounts, msgEntry.contextPartCounts)
}

const retireNonAttachments = (msgEntry: NonAttachmentMessageEntry) => {
  detachNonAttachmentFromContext(msgEntry)
  msgEntry.counts.clear()
  msgEntry.partCounts.clear()
  msgEntry.partCountsByKey.clear()
  msgEntry.partCursors.clear()
  msgEntry.sequences.clear()
}

const recordImagePart = (
  counts: Map<string, number>,
  partCounts: Map<string, number>,
  partCountsByKey: Map<string, Map<string, number>>,
  allImageKeys: Map<string, number>,
  key: string,
  partKey: string | undefined,
): string => {
  const resolvedPartKey = partKey ?? key
  addCount(counts, key)
  addCount(partCounts, resolvedPartKey)
  addPartCountByKey(partCountsByKey, key, resolvedPartKey)
  addCount(allImageKeys, resolvedPartKey)
  return resolvedPartKey
}

const pushNonAttachmentEntry = (
  byPart: Map<string, NonAttachmentQueue>,
  partKey: string,
  entry: NonAttachmentMessageEntry,
) => {
  let queue = byPart.get(partKey)
  if (queue === undefined) {
    queue = { items: [], head: 0 }
    byPart.set(partKey, queue)
  }
  queue.items.push(entry)
}

const indexNonAttachmentParts = (
  byContextAndPart: Map<string, Map<string, NonAttachmentQueue>>,
  byGlobalPart: Map<string, NonAttachmentQueue>,
  contextKey: string,
  entry: NonAttachmentMessageEntry,
) => {
  let byPart = byContextAndPart.get(contextKey)
  if (byPart === undefined) {
    byPart = new Map()
    byContextAndPart.set(contextKey, byPart)
  }
  for (const partKey of entry.partCounts.keys()) {
    pushNonAttachmentEntry(byPart, partKey, entry)
    pushNonAttachmentEntry(byGlobalPart, partKey, entry)
  }
}

const liveNonAttachmentEntry = (
  queue: NonAttachmentQueue,
  key: string,
  partKey: string,
): NonAttachmentMessageEntry | undefined => {
  while (queue.head < queue.items.length) {
    const entry = queue.items[queue.head]
    if (
      entry !== undefined &&
      !entry.contextDetached &&
      (entry.counts.get(key) ?? 0) > 0 &&
      (entry.partCounts.get(partKey) ?? 0) > 0
    ) {
      return entry
    }
    queue.head += 1
  }
  return undefined
}

const buildNonAttachmentEntry = (
  state: AttachmentState,
  contextKey: string,
  counts: Map<string, number>,
  partCounts: Map<string, number>,
  partCountsByKey: Map<string, Map<string, number>>,
  sequences: Map<string, SourceKeySequence>,
): NonAttachmentMessageEntry | undefined => {
  if (counts.size === 0) {
    return undefined
  }
  const entry: NonAttachmentMessageEntry = {
    contextCounts: addContextCounts(state.nonAttachmentByContext, contextKey, counts),
    counts,
    contextPartCounts: addContextCounts(state.nonAttachmentPartsByContext, contextKey, partCounts),
    partCounts,
    partCountsByKey,
    partCursors: new Map(),
    sequences,
    contextDetached: false,
  }
  indexNonAttachmentParts(state.nonAttachByContextAndPart, state.nonAttachByPart, contextKey, entry)
  return entry
}

const indexMessageRow = (
  state: AttachmentState,
  message: RequestMessage,
  msgOrigin: object,
  contextKey: string,
  allImageKeys: Map<string, number>,
  record: OriginalRowRecord,
) => {
  state.rowByMessage.set(msgOrigin, record)
  const orderedSig = orderedRowSignature(message)
  if (orderedSig !== undefined) {
    indexRow(state.rowsByOrderedSignature, orderedSig, record)
  }
  const sig = rowSignature(contextKey, allImageKeys)
  if (sig !== undefined) {
    indexRow(state.rowsBySignature, sig, record)
  }
}

const toDequeMap = (grouped: Map<string, number[]>): Map<string, DequeIndices> => {
  const result = new Map<string, DequeIndices>()
  for (const [partKey, indices] of grouped) {
    result.set(partKey, newDeque(indices))
  }
  return result
}

const buildKeySequence = (slots: SourceKeySlot[]): SourceKeySequence => {
  const attachIndices: number[] = []
  const previewIndices: number[] = []
  const attachByPart = new Map<string, number[]>()
  const previewByPart = new Map<string, number[]>()
  for (const [index, slot] of slots.entries()) {
    if (slot.isPreview) {
      previewIndices.push(index)
      pushDequeIndex(previewByPart, slot.partKey, index)
    } else {
      attachIndices.push(index)
      pushDequeIndex(attachByPart, slot.partKey, index)
    }
  }
  const seq: SourceKeySequence = {
    slots,
    attachByPart: toDequeMap(attachByPart),
    attachAll: newDeque(attachIndices),
    previewByPart: toDequeMap(previewByPart),
    previewAll: newDeque(previewIndices),
    nextAttach: 0,
    leadingCount: 0,
  }
  advanceNextAttach(seq)
  return seq
}

const buildKeySequences = (
  rawSlotsByKey: ReadonlyMap<string, SourceKeySlot[]>,
  counts: ReadonlyMap<string, number>,
  nonAttachCounts: ReadonlyMap<string, number>,
): {
  readonly attachSequences: Map<string, SourceKeySequence>
  readonly mixedSequences: Map<string, SourceKeySequence>
} => {
  const attachSequences = new Map<string, SourceKeySequence>()
  const mixedSequences = new Map<string, SourceKeySequence>()
  for (const [key, slots] of rawSlotsByKey) {
    if ((counts.get(key) ?? 0) <= 0) {
      continue
    }
    const seq = buildKeySequence(slots)
    attachSequences.set(key, seq)
    if ((nonAttachCounts.get(key) ?? 0) > 0) {
      mixedSequences.set(key, seq)
    }
  }
  return { attachSequences, mixedSequences }
}

const pushSourceSlot = (
  rawSlotsByKey: Map<string, SourceKeySlot[]>,
  key: string,
  partKey: string,
  isPreview: boolean,
): number => {
  let slots = rawSlotsByKey.get(key)
  if (slots === undefined) {
    slots = []
    rawSlotsByKey.set(key, slots)
  }
  const slotIndex = slots.length
  slots.push({ isPreview, partKey, used: false })
  return slotIndex
}

interface MessagePartCounters {
  readonly counts: Map<string, number>
  readonly partCounts: Map<string, number>
  readonly partCountsByKey: Map<string, Map<string, number>>
  readonly rawSlotsByKey: Map<string, SourceKeySlot[]>
  readonly nonAttachImageKeys: Map<string, number>
  readonly nonAttachPartKeys: Map<string, number>
  readonly nonAttachPartCountsByKey: Map<string, Map<string, number>>
  readonly nonAttachIndices: Set<number>
  readonly allImageKeys: Map<string, number>
  total: number
}

const recordRowMessagePart = (
  state: AttachmentState,
  bucket: AttachmentBucket,
  msgOrigin: object,
  partIndex: number,
  part: unknown,
  counters: MessagePartCounters,
) => {
  if (!Predicate.isObject(part)) {
    return
  }
  const key = imageKey(part)
  const partKey = imagePartKey(part)
  if (!attachmentParts.has(part)) {
    const slotIndex =
      key === undefined
        ? undefined
        : pushSourceSlot(
            counters.rawSlotsByKey,
            key,
            recordImagePart(
              counters.nonAttachImageKeys,
              counters.nonAttachPartKeys,
              counters.nonAttachPartCountsByKey,
              counters.allImageKeys,
              key,
              partKey,
            ),
            true,
          )
    state.nonAttachmentParts.set(partOriginOf(part), { key, partKey, msgOrigin, slotIndex })
    if (key !== undefined) {
      counters.nonAttachIndices.add(partIndex)
    }
    return
  }
  let slotIndex: number | undefined
  if (key !== undefined) {
    const resolvedPartKey = recordImagePart(
      counters.counts,
      counters.partCounts,
      counters.partCountsByKey,
      counters.allImageKeys,
      key,
      partKey,
    )
    slotIndex = pushSourceSlot(counters.rawSlotsByKey, key, resolvedPartKey, false)
    addCount(state.remaining, key)
    addCount(state.remainingParts, resolvedPartKey)
    counters.total += 1
  }
  state.partMeta.set(partOriginOf(part), { bucket, key, partKey, slotIndex })
}

const addMessageState = (state: AttachmentState, message: RequestMessage) => {
  const msgOrigin = originOf(message)
  state.knownMessages.add(msgOrigin)
  if ((message.role !== "user" && message.role !== "tool") || !Array.isArray(message.content)) {
    return
  }
  const counts = new Map<string, number>()
  const partCounts = new Map<string, number>()
  const partCountsByKey = new Map<string, Map<string, number>>()
  const rawSlotsByKey = new Map<string, SourceKeySlot[]>()
  const nonAttachImageKeys = new Map<string, number>()
  const nonAttachPartKeys = new Map<string, number>()
  const nonAttachPartCountsByKey = new Map<string, Map<string, number>>()
  const nonAttachIndices = new Set<number>()
  const allImageKeys = new Map<string, number>()
  const counters: MessagePartCounters = {
    counts,
    partCounts,
    partCountsByKey,
    rawSlotsByKey,
    nonAttachImageKeys,
    nonAttachPartKeys,
    nonAttachPartCountsByKey,
    nonAttachIndices,
    allImageKeys,
    total: 0,
  }
  const contextKey = messageContextKey(message)
  const bucket: AttachmentBucket = {
    contextKey,
    counts,
    partCounts,
    partCountsByKey,
    partCursors: new Map(),
    attachSequences: new Map(),
    nonAttach: undefined,
    total: 0,
  }
  for (const [partIndex, part] of message.content.entries()) {
    recordRowMessagePart(state, bucket, msgOrigin, partIndex, part, counters)
  }
  const { total } = counters
  let sequences = new Map<string, SourceKeySequence>()
  if (total > 0) {
    bucket.total = total
    const built = buildKeySequences(rawSlotsByKey, counts, nonAttachImageKeys)
    bucket.attachSequences = built.attachSequences
    sequences = built.mixedSequences
    indexBucketKeys(state.byContextAndImage, bucket, bucket.counts.keys())
    indexBucketKeys(state.byContextAndPart, bucket, bucket.partCounts.keys())
    indexGlobalBucketKeys(state.byPart, bucket, bucket.partCounts.keys())
    state.messageBucket.set(msgOrigin, bucket)
  }
  const nonAttach = buildNonAttachmentEntry(
    state,
    contextKey,
    nonAttachImageKeys,
    nonAttachPartKeys,
    nonAttachPartCountsByKey,
    sequences,
  )
  bucket.nonAttach = nonAttach
  const rowBucket = total > 0 ? bucket : undefined
  if (rowBucket !== undefined && sequences.size > 0) {
    state.mixedBuckets.push(bucket)
  }
  if (rowBucket !== undefined || nonAttach !== undefined) {
    const record: OriginalRowRecord = { bucket: rowBucket, nonAttach, nonAttachIndices, used: false }
    indexMessageRow(state, message, msgOrigin, contextKey, allImageKeys, record)
  }
}

const buildAttachmentState = (current: readonly RequestMessage[]): AttachmentState => {
  const state: AttachmentState = {
    remaining: new Map(),
    remainingParts: new Map(),
    byContextAndImage: new Map(),
    byContextAndPart: new Map(),
    byPart: new Map(),
    mixedBuckets: [],
    partMeta: new WeakMap(),
    messageBucket: new WeakMap(),
    nonAttachmentParts: new WeakMap(),
    knownMessages: new WeakSet(),
    rowByMessage: new WeakMap(),
    rowsByOrderedSignature: new Map(),
    rowsBySignature: new Map(),
    nonAttachmentByContext: new Map(),
    nonAttachmentPartsByContext: new Map(),
    nonAttachByContextAndPart: new Map(),
    nonAttachByPart: new Map(),
  }
  for (const message of current) {
    addMessageState(state, message)
  }
  return state
}

export interface ProvenanceStats {
  queueVisits: number
  fitChecks: number
  skipLimitScans?: number
  descriptorComparisons?: number
  deferredCacheLookups?: number
  deferredCacheMisses?: number
  deferredDescriptorComparisons?: number
  partCursorInits?: number
  partCursorLookups?: number
  partCursorSteps?: number
}

const isLiveBucket = (bucket: AttachmentBucket, key: string, exact: boolean): boolean =>
  bucket.total > 0 && ((exact ? bucket.partCounts.get(key) : bucket.counts.get(key)) ?? 0) > 0

const liveHead = (queue: BucketQueue, key: string, exact: boolean, stats?: ProvenanceStats): BucketNode | undefined => {
  while (queue.head !== undefined && !isLiveBucket(queue.head.bucket, key, exact)) {
    if (stats !== undefined) {
      stats.queueVisits += 1
    }
    queue.head = queue.head.next
  }
  if (queue.head === undefined) {
    queue.tail = undefined
  }
  return queue.head
}

const MAX_BUCKET_SCAN = 32

const unhandledImageCounts = (
  msgIndex: number,
  matContent: readonly unknown[],
  isHandled: (msgIndex: number, partIndex: number) => boolean,
  exact: boolean,
) => {
  const counts = new Map<string, number>()
  let total = 0
  for (const [partIndex, part] of matContent.entries()) {
    if (isHandled(msgIndex, partIndex)) {
      continue
    }
    const key = exact ? imagePartKey(part) : imageKey(part)
    if (key !== undefined) {
      counts.set(key, (counts.get(key) ?? 0) + 1)
      total += 1
    }
  }
  return { counts, total }
}

const bucketFits = (
  bucket: AttachmentBucket,
  unhandled: ReadonlyMap<string, number>,
  totalUnhandled: number,
  exact: boolean,
  stats?: ProvenanceStats,
): boolean => {
  if (bucket.total > totalUnhandled) {
    return false
  }
  for (const [key, need] of exact ? bucket.partCounts : bucket.counts) {
    if (stats !== undefined) {
      stats.fitChecks += 1
    }
    if (need > 0 && (unhandled.get(key) ?? 0) < need) {
      return false
    }
  }
  return true
}

const cachedFits = (
  bucket: AttachmentBucket,
  unhandled: ReadonlyMap<string, number>,
  totalUnhandled: number,
  fitCache: Map<AttachmentBucket, boolean>,
  exact: boolean,
  stats?: ProvenanceStats,
): boolean => {
  const cached = fitCache.get(bucket)
  if (cached !== undefined) {
    return cached
  }
  const fits = bucketFits(bucket, unhandled, totalUnhandled, exact, stats)
  fitCache.set(bucket, fits)
  return fits
}

const findBucket = (
  queue: BucketQueue,
  key: string,
  unhandled: ReadonlyMap<string, number>,
  totalUnhandled: number,
  fitCache: Map<AttachmentBucket, boolean>,
  exact: boolean,
  stats?: ProvenanceStats,
): { readonly fitting: AttachmentBucket | undefined; readonly fallback: AttachmentBucket | undefined } => {
  const head = liveHead(queue, key, exact, stats)
  if (head === undefined) {
    return { fitting: undefined, fallback: undefined }
  }
  if (stats !== undefined) {
    stats.queueVisits += 1
  }
  if (cachedFits(head.bucket, unhandled, totalUnhandled, fitCache, exact, stats)) {
    return { fitting: head.bucket, fallback: head.bucket }
  }
  let prev = head
  let node = head.next
  let live = 0
  while (node !== undefined && live < MAX_BUCKET_SCAN) {
    if (stats !== undefined) {
      stats.queueVisits += 1
    }
    if (!isLiveBucket(node.bucket, key, exact)) {
      prev.next = node.next
      if (node === queue.tail) {
        queue.tail = prev
      }
      node = prev.next
      continue
    }
    live += 1
    if (cachedFits(node.bucket, unhandled, totalUnhandled, fitCache, exact, stats)) {
      return { fitting: node.bucket, fallback: head.bucket }
    }
    prev = node
    node = node.next
  }
  return { fitting: undefined, fallback: head.bucket }
}

const pickContextBucket = (
  matContent: readonly unknown[],
  byKey: ReadonlyMap<string, BucketQueue>,
  msgIndex: number,
  isHandled: (msgIndex: number, partIndex: number) => boolean,
  ctxCounts: ReadonlyMap<string, number> | undefined,
  exact: boolean,
  stats?: ProvenanceStats,
) => {
  const { counts: unhandled, total } = unhandledImageCounts(msgIndex, matContent, isHandled, exact)
  if (total === 0) {
    return undefined
  }
  const fitCache = new Map<AttachmentBucket, boolean>()
  let anyNonPreview: AttachmentBucket | undefined
  let fittingPreview: AttachmentBucket | undefined
  let anyPreview: AttachmentBucket | undefined
  for (const key of unhandled.keys()) {
    const queue = byKey.get(key)
    if (queue === undefined) {
      continue
    }
    const { fitting, fallback } = findBucket(queue, key, unhandled, total, fitCache, exact, stats)
    if (fallback === undefined) {
      continue
    }
    if ((ctxCounts?.get(key) ?? 0) === 0) {
      if (fitting !== undefined) {
        return fitting
      }
      anyNonPreview ??= fallback
    } else {
      fittingPreview ??= fitting
      anyPreview ??= fallback
    }
  }
  return anyNonPreview ?? fittingPreview ?? anyPreview
}

type IsHandled = (msgIndex: number, partIndex: number) => boolean

type ProtectOnly = (msgIndex: number, partIndex: number) => void

type MarkAttachment = (
  msgIndex: number,
  partIndex: number,
  key: string | undefined,
  partKey: string | undefined,
  bucket?: AttachmentBucket,
  slotIndex?: number,
) => void

const shouldSkipContextPart = (
  avoidPartCounts: Map<string, number> | undefined,
  skipped: Map<string, number> | undefined,
  partKey: string | undefined,
): boolean => {
  if (avoidPartCounts === undefined || skipped === undefined || partKey === undefined) {
    return false
  }
  const allowed = avoidPartCounts.get(partKey) ?? 0
  const seen = skipped.get(partKey) ?? 0
  if (seen >= allowed) {
    return false
  }
  skipped.set(partKey, seen + 1)
  return true
}

const consumeBucketExact = (
  msgIndex: number,
  matContent: readonly unknown[],
  bucket: AttachmentBucket,
  state: AttachmentState,
  isHandled: IsHandled,
  mark: MarkAttachment,
): boolean => {
  let consumed = false
  for (const [partIndex, part] of matContent.entries()) {
    if (bucket.total <= 0) {
      return consumed
    }
    if (isHandled(msgIndex, partIndex)) {
      continue
    }
    const key = imageKey(part)
    const partKey = imagePartKey(part)
    if (
      key !== undefined &&
      partKey !== undefined &&
      (state.remaining.get(key) ?? 0) > 0 &&
      (bucket.counts.get(key) ?? 0) > 0 &&
      (state.remainingParts.get(partKey) ?? 0) > 0 &&
      (bucket.partCounts.get(partKey) ?? 0) > 0
    ) {
      mark(msgIndex, partIndex, key, partKey, bucket)
      consumed = true
    }
  }
  return consumed
}

interface PayloadSkipPlan {
  readonly remainingParts: ReadonlyMap<string, number>
  readonly bucketPartCounts: ReadonlyMap<string, number>
  readonly globalExactParts: ReadonlySet<string> | undefined
  readonly globalExactLimitByKey: Map<string, number>
  readonly unmatchedPreviewByKey: Map<string, number>
  readonly sequences: ReadonlyMap<string, SourceKeySequence> | undefined
  readonly remainingByKey: Map<string, number>
  readonly skippedGeByKey: Map<string, number>
  readonly skippedPreviewByKey: Map<string, number>
}

const addPartCountToKey = (byKey: Map<string, Map<string, number>>, key: string, partKey: string) => {
  let byPart = byKey.get(key)
  if (byPart === undefined) {
    byPart = new Map()
    byKey.set(key, byPart)
  }
  addCount(byPart, partKey)
}

const recordDescriptorComparison = (stats: ProvenanceStats | undefined, deferred: boolean) => {
  if (stats === undefined) {
    return
  }
  if (stats.descriptorComparisons !== undefined) {
    stats.descriptorComparisons += 1
  }
  if (deferred && stats.deferredDescriptorComparisons !== undefined) {
    stats.deferredDescriptorComparisons += 1
  }
}

const recordDeferredLookup = (stats: ProvenanceStats | undefined, hit: boolean) => {
  if (stats === undefined) {
    return
  }
  if (stats.deferredCacheLookups !== undefined) {
    stats.deferredCacheLookups += 1
  }
  if (!hit && stats.deferredCacheMisses !== undefined) {
    stats.deferredCacheMisses += 1
  }
}

const exactNonAttachInRow = (
  nonAttach: NonAttachmentMessageEntry,
  key: string,
  unhandledPartsByKey: ReadonlyMap<string, ReadonlyMap<string, number>>,
  stats?: ProvenanceStats,
  deferred = false,
): number => {
  const partMap = nonAttach.partCountsByKey.get(key)
  const rowParts = unhandledPartsByKey.get(key)
  if (partMap === undefined || rowParts === undefined) {
    return 0
  }
  const [smaller, larger] = partMap.size <= rowParts.size ? [partMap, rowParts] : [rowParts, partMap]
  let exactInRow = 0
  for (const [partKey, count] of smaller) {
    recordDescriptorComparison(stats, deferred)
    const other = larger.get(partKey) ?? 0
    if (other > 0) {
      exactInRow += Math.min(count, other)
    }
  }
  return exactInRow
}

const isForeignExactPart = (
  partKey: string,
  remainingParts: ReadonlyMap<string, number>,
  bucketPartCounts: ReadonlyMap<string, number>,
): boolean => (remainingParts.get(partKey) ?? 0) > 0 && (bucketPartCounts.get(partKey) ?? 0) === 0

const isGlobalExactSkipPart = (plan: PayloadSkipPlan, partKey: string): boolean => {
  if (plan.globalExactParts !== undefined && plan.globalExactParts.has(partKey)) {
    return true
  }
  return isForeignExactPart(partKey, plan.remainingParts, plan.bucketPartCounts)
}

const classifyPayloadExactPart = (
  key: string,
  partKey: string,
  bucketPartCounts: ReadonlyMap<string, number>,
  remainingParts: ReadonlyMap<string, number>,
  globalExactParts: ReadonlySet<string> | undefined,
  foreignExactByKey: Map<string, number>,
  markedGlobalExactByKey: Map<string, number>,
) => {
  if (isForeignExactPart(partKey, remainingParts, bucketPartCounts)) {
    addCount(foreignExactByKey, key)
    return
  }
  if (globalExactParts !== undefined && globalExactParts.has(partKey)) {
    addCount(markedGlobalExactByKey, key)
  }
}

const countPayloadRowParts = (
  msgIndex: number,
  matContent: readonly unknown[],
  bucket: AttachmentBucket,
  remainingParts: ReadonlyMap<string, number>,
  globalExactParts: ReadonlySet<string> | undefined,
  isHandled: IsHandled,
) => {
  const remainingByKey = new Map<string, number>()
  const unhandledPartsByKey = new Map<string, Map<string, number>>()
  const foreignExactByKey = new Map<string, number>()
  const markedGlobalExactByKey = new Map<string, number>()
  for (const [partIndex, part] of matContent.entries()) {
    if (isHandled(msgIndex, partIndex)) {
      continue
    }
    const key = imageKey(part)
    if (key === undefined || (bucket.counts.get(key) ?? 0) <= 0) {
      continue
    }
    addCount(remainingByKey, key)
    const partKey = imagePartKey(part)
    if (partKey === undefined) {
      continue
    }
    addPartCountToKey(unhandledPartsByKey, key, partKey)
    classifyPayloadExactPart(
      key,
      partKey,
      bucket.partCounts,
      remainingParts,
      globalExactParts,
      foreignExactByKey,
      markedGlobalExactByKey,
    )
  }
  return { remainingByKey, unhandledPartsByKey, foreignExactByKey, markedGlobalExactByKey }
}

const unmatchedPreviewForKey = (
  nonAttach: NonAttachmentMessageEntry | undefined,
  key: string,
  unhandledPartsByKey: ReadonlyMap<string, ReadonlyMap<string, number>>,
  stats?: ProvenanceStats,
): number => {
  if (nonAttach === undefined) {
    return 0
  }
  const nonAttachCount = nonAttach.counts.get(key) ?? 0
  if (nonAttachCount <= 0) {
    return 0
  }
  return Math.max(0, nonAttachCount - exactNonAttachInRow(nonAttach, key, unhandledPartsByKey, stats))
}

const recordKeySkipLimits = (
  key: string,
  remainingCount: number,
  nonAttach: NonAttachmentMessageEntry | undefined,
  bucket: AttachmentBucket,
  unhandledPartsByKey: ReadonlyMap<string, ReadonlyMap<string, number>>,
  foreignExactByKey: ReadonlyMap<string, number>,
  markedGlobalExactByKey: ReadonlyMap<string, number>,
  globalExactLimitByKey: Map<string, number>,
  unmatchedPreviewByKey: Map<string, number>,
  stats?: ProvenanceStats,
) => {
  const bucketNeed = bucket.counts.get(key) ?? 0
  if (bucketNeed <= 0 || remainingCount <= bucketNeed) {
    return
  }
  const foreignCount = foreignExactByKey.get(key) ?? 0
  const markedCount = markedGlobalExactByKey.get(key) ?? 0
  const nonGeCount = remainingCount - (foreignCount + markedCount)
  const unmatchedPreview = unmatchedPreviewForKey(nonAttach, key, unhandledPartsByKey, stats)
  const markedLimit = nonGeCount > 0 ? Math.min(markedCount, unmatchedPreview) : 0
  const geLimit = foreignCount + markedLimit
  if (geLimit > 0 && remainingCount > geLimit) {
    globalExactLimitByKey.set(key, geLimit)
  }
  const spareNonGe = Math.max(0, nonGeCount - bucketNeed)
  const previewAllowance = Math.min(spareNonGe, Math.max(0, unmatchedPreview - markedLimit))
  if (previewAllowance > 0 && nonAttach !== undefined && nonAttach.sequences.has(key)) {
    unmatchedPreviewByKey.set(key, previewAllowance)
  }
}

const populatePayloadSkipLimits = (
  nonAttach: NonAttachmentMessageEntry | undefined,
  bucket: AttachmentBucket,
  remainingByKey: ReadonlyMap<string, number>,
  unhandledPartsByKey: ReadonlyMap<string, ReadonlyMap<string, number>>,
  foreignExactByKey: ReadonlyMap<string, number>,
  markedGlobalExactByKey: ReadonlyMap<string, number>,
  stats?: ProvenanceStats,
) => {
  const globalExactLimitByKey = new Map<string, number>()
  const unmatchedPreviewByKey = new Map<string, number>()
  for (const [key, remainingCount] of remainingByKey) {
    if (stats !== undefined && stats.skipLimitScans !== undefined) {
      stats.skipLimitScans += 1
    }
    recordKeySkipLimits(
      key,
      remainingCount,
      nonAttach,
      bucket,
      unhandledPartsByKey,
      foreignExactByKey,
      markedGlobalExactByKey,
      globalExactLimitByKey,
      unmatchedPreviewByKey,
      stats,
    )
  }
  return { globalExactLimitByKey, unmatchedPreviewByKey }
}

const resolveSkipNonAttach = (
  bucket: AttachmentBucket,
  allowDetached: boolean,
): NonAttachmentMessageEntry | undefined => {
  const msgEntry = bucket.nonAttach
  if (msgEntry === undefined || msgEntry.counts.size === 0) {
    return undefined
  }
  if (!allowDetached && msgEntry.contextDetached) {
    return undefined
  }
  return msgEntry
}

const buildPayloadSkipPlan = (
  msgIndex: number,
  matContent: readonly unknown[],
  bucket: AttachmentBucket,
  isKnown: boolean,
  allowDetached: boolean,
  remainingParts: ReadonlyMap<string, number>,
  globalExactParts: ReadonlySet<string> | undefined,
  isHandled: IsHandled,
  stats?: ProvenanceStats,
): PayloadSkipPlan | undefined => {
  if (isKnown && !allowDetached) {
    return undefined
  }
  const nonAttach = resolveSkipNonAttach(bucket, allowDetached)
  const hasSequences = nonAttach !== undefined && nonAttach.sequences.size > 0
  if (!hasSequences && remainingParts.size === 0 && (globalExactParts === undefined || globalExactParts.size === 0)) {
    return undefined
  }
  const { remainingByKey, unhandledPartsByKey, foreignExactByKey, markedGlobalExactByKey } = countPayloadRowParts(
    msgIndex,
    matContent,
    bucket,
    remainingParts,
    globalExactParts,
    isHandled,
  )
  const { globalExactLimitByKey, unmatchedPreviewByKey } = populatePayloadSkipLimits(
    nonAttach,
    bucket,
    remainingByKey,
    unhandledPartsByKey,
    foreignExactByKey,
    markedGlobalExactByKey,
    stats,
  )
  if (globalExactLimitByKey.size === 0 && unmatchedPreviewByKey.size === 0) {
    return undefined
  }
  return {
    remainingParts,
    bucketPartCounts: bucket.partCounts,
    globalExactParts,
    globalExactLimitByKey,
    unmatchedPreviewByKey,
    sequences: nonAttach?.sequences,
    remainingByKey,
    skippedGeByKey: new Map(),
    skippedPreviewByKey: new Map(),
  }
}

const trySkipGlobalExact = (plan: PayloadSkipPlan, key: string): boolean => {
  const geLimit = plan.globalExactLimitByKey.get(key) ?? 0
  const geSkipped = plan.skippedGeByKey.get(key) ?? 0
  if (geSkipped >= geLimit) {
    return false
  }
  plan.skippedGeByKey.set(key, geSkipped + 1)
  return true
}

const trySkipLeadingPreview = (plan: PayloadSkipPlan, key: string): boolean => {
  const unmatched = plan.unmatchedPreviewByKey.get(key) ?? 0
  if (unmatched <= 0 || plan.sequences === undefined) {
    return false
  }
  const seq = plan.sequences.get(key)
  const liveLeading = seq === undefined ? 0 : seq.leadingCount
  const previewSkipped = plan.skippedPreviewByKey.get(key) ?? 0
  if (previewSkipped >= Math.min(liveLeading, unmatched)) {
    return false
  }
  plan.skippedPreviewByKey.set(key, previewSkipped + 1)
  return true
}

const shouldSkipPayloadPreview = (
  plan: PayloadSkipPlan | undefined,
  key: string,
  partKey: string | undefined,
  bucketNeed: number,
  skippedByExact: boolean,
): boolean => {
  if (plan === undefined) {
    return false
  }
  const remainingBefore = plan.remainingByKey.get(key) ?? 0
  if (remainingBefore <= 0) {
    return false
  }
  const remainingAfter = remainingBefore - 1
  plan.remainingByKey.set(key, remainingAfter)
  if (skippedByExact || remainingAfter < bucketNeed) {
    return false
  }
  if (partKey !== undefined && isGlobalExactSkipPart(plan, partKey)) {
    return trySkipGlobalExact(plan, key)
  }
  return trySkipLeadingPreview(plan, key)
}

const consumeBucketByPayload = (
  msgIndex: number,
  matContent: readonly unknown[],
  bucket: AttachmentBucket,
  state: AttachmentState,
  isHandled: IsHandled,
  mark: MarkAttachment,
  ctxPartCounts?: Map<string, number>,
  skipped: Map<string, number> | undefined = ctxPartCounts === undefined ? undefined : new Map(),
  payloadSkipPlan?: PayloadSkipPlan,
): boolean => {
  let consumed = false
  for (const [partIndex, part] of matContent.entries()) {
    if (bucket.total <= 0) {
      return consumed
    }
    if (isHandled(msgIndex, partIndex)) {
      continue
    }
    const key = imageKey(part)
    const bucketNeed = key === undefined ? 0 : (bucket.counts.get(key) ?? 0)
    if (key === undefined || (state.remaining.get(key) ?? 0) <= 0 || bucketNeed <= 0) {
      continue
    }
    const partKey = imagePartKey(part)
    const skippedByExact = shouldSkipContextPart(ctxPartCounts, skipped, partKey)
    if (shouldSkipPayloadPreview(payloadSkipPlan, key, partKey, bucketNeed, skippedByExact) || skippedByExact) {
      continue
    }
    mark(msgIndex, partIndex, key, partKey, bucket)
    consumed = true
  }
  return consumed
}

const consumeBucket = (
  msgIndex: number,
  matContent: readonly unknown[],
  bucket: AttachmentBucket,
  state: AttachmentState,
  isHandled: IsHandled,
  mark: MarkAttachment,
) => {
  consumeBucketExact(msgIndex, matContent, bucket, state, isHandled, mark)
  if (bucket.total > 0) {
    consumeBucketByPayload(msgIndex, matContent, bucket, state, isHandled, mark)
  }
}

const isExactLeadingMatch = (
  msgEntry: NonAttachmentMessageEntry,
  key: string,
  partKey: string,
  seenCount: number,
): boolean => {
  const seq = msgEntry.sequences.get(key)
  return seq !== undefined && seenCount < seq.leadingCount && hasLeadingPreviewPart(seq, partKey)
}

const protectMessageNonAttachmentsExact = (
  msgIndex: number,
  matContent: readonly unknown[],
  msgEntry: NonAttachmentMessageEntry,
  isHandled: IsHandled,
  protectOnly: ProtectOnly,
) => {
  const seenByKey = msgEntry.sequences.size > 0 ? new Map<string, number>() : undefined
  for (const [partIndex, matPart] of matContent.entries()) {
    if (msgEntry.counts.size === 0 || msgEntry.partCounts.size === 0) {
      return
    }
    if (isHandled(msgIndex, partIndex)) {
      continue
    }
    const key = imageKey(matPart)
    if (key === undefined) {
      continue
    }
    const partKey = imagePartKey(matPart)
    if (partKey !== undefined && (msgEntry.counts.get(key) ?? 0) > 0 && (msgEntry.partCounts.get(partKey) ?? 0) > 0) {
      const isLeading = isExactLeadingMatch(msgEntry, key, partKey, seenByKey?.get(key) ?? 0)
      debitNonAttachment(msgEntry, key, partKey, isLeading)
      protectOnly(msgIndex, partIndex)
      continue
    }
    if (seenByKey !== undefined) {
      addCount(seenByKey, key)
    }
  }
}

const protectMessageNonAttachmentsByPayload = (
  msgIndex: number,
  matContent: readonly unknown[],
  msgEntry: NonAttachmentMessageEntry,
  isHandled: IsHandled,
  protectOnly: ProtectOnly,
  avoidPartCounts?: Map<string, number>,
) => {
  const skipped = avoidPartCounts === undefined ? undefined : new Map<string, number>()
  for (const [partIndex, matPart] of matContent.entries()) {
    if (msgEntry.counts.size === 0) {
      return
    }
    if (isHandled(msgIndex, partIndex)) {
      continue
    }
    const key = imageKey(matPart)
    if (key === undefined || (msgEntry.counts.get(key) ?? 0) <= 0) {
      continue
    }
    const partKey = imagePartKey(matPart)
    if (shouldSkipContextPart(avoidPartCounts, skipped, partKey)) {
      continue
    }
    debitNonAttachment(msgEntry, key, partKey)
    protectOnly(msgIndex, partIndex)
  }
}

const protectMessageNonAttachments = (
  msgIndex: number,
  matContent: readonly unknown[],
  msgEntry: NonAttachmentMessageEntry,
  isHandled: IsHandled,
  protectOnly: ProtectOnly,
  avoidPartCounts?: Map<string, number>,
) => {
  protectMessageNonAttachmentsExact(msgIndex, matContent, msgEntry, isHandled, protectOnly)
  if (msgEntry.counts.size > 0) {
    protectMessageNonAttachmentsByPayload(msgIndex, matContent, msgEntry, isHandled, protectOnly, avoidPartCounts)
  }
}

interface KnownRowEntry {
  readonly msgIndex: number
  readonly content: readonly unknown[]
  readonly row: OriginalRowRecord
  readonly bucket: AttachmentBucket | undefined
}

interface KnownRowsState {
  readonly entries: KnownRowEntry[]
  readonly byMsg: Map<number, KnownRowEntry>
  readonly survivedNonAttach: Set<NonAttachmentMessageEntry>
}

const prepareKnownMessageRows = (
  returned: unknown,
  materialized: readonly unknown[],
  state: AttachmentState,
  isHandled: IsHandled,
  protectOnly: ProtectOnly,
): KnownRowsState => {
  const entries: KnownRowEntry[] = []
  const byMsg = new Map<number, KnownRowEntry>()
  const survivedNonAttach = new Set<NonAttachmentMessageEntry>()
  for (const [msgIndex, matItem] of materialized.entries()) {
    const origItem = ownValue(returned, msgIndex)
    const row = Predicate.isObject(origItem) ? state.rowByMessage.get(originOf(origItem)) : undefined
    if (row === undefined) {
      continue
    }
    row.used = true
    if (row.nonAttach !== undefined) {
      survivedNonAttach.add(row.nonAttach)
      detachNonAttachmentFromContext(row.nonAttach)
    }
    if (
      !Predicate.isObject(matItem) ||
      (matItem.role !== "user" && matItem.role !== "tool") ||
      !Array.isArray(matItem.content)
    ) {
      continue
    }
    if (row.nonAttach !== undefined && row.nonAttach.counts.size > 0) {
      protectMessageNonAttachmentsExact(msgIndex, matItem.content, row.nonAttach, isHandled, protectOnly)
    }
    const entry: KnownRowEntry = { msgIndex, content: matItem.content, row, bucket: row.bucket }
    entries.push(entry)
    byMsg.set(msgIndex, entry)
  }
  return { entries, byMsg, survivedNonAttach }
}

const nextRow = (queue: RowQueue): OriginalRowRecord | undefined => {
  while (queue.head < queue.items.length) {
    const candidate = queue.items[queue.head]
    queue.head += 1
    if (candidate !== undefined && !candidate.used) {
      candidate.used = true
      return candidate
    }
  }
  return undefined
}

const rowImageCounts = (
  msgIndex: number,
  content: readonly unknown[],
  isHandled: (msgIndex: number, partIndex: number) => boolean,
): Map<string, number> | undefined => {
  const counts = new Map<string, number>()
  let hasUnhandled = false
  for (const [partIndex, part] of content.entries()) {
    const key = imagePartKey(part)
    if (key === undefined) {
      continue
    }
    if (!isHandled(msgIndex, partIndex)) {
      hasUnhandled = true
    }
    addCount(counts, key)
  }
  return hasUnhandled ? counts : undefined
}

const hasUnhandledImage = (
  msgIndex: number,
  content: readonly unknown[],
  isHandled: (msgIndex: number, partIndex: number) => boolean,
): boolean => {
  for (const [partIndex, part] of content.entries()) {
    if (!isHandled(msgIndex, partIndex) && imageKey(part) !== undefined) {
      return true
    }
  }
  return false
}

const protectOrderedNonAttachments = (
  msgIndex: number,
  matContent: readonly unknown[],
  record: OriginalRowRecord,
  isHandled: IsHandled,
  protectOnly: ProtectOnly,
) => {
  if (record.nonAttach === undefined) {
    return
  }
  for (const partIndex of record.nonAttachIndices) {
    if (isHandled(msgIndex, partIndex)) {
      continue
    }
    const part = matContent[partIndex]
    const key = imageKey(part)
    if (key !== undefined && (record.nonAttach.counts.get(key) ?? 0) > 0) {
      debitNonAttachment(record.nonAttach, key, imagePartKey(part))
      protectOnly(msgIndex, partIndex)
    }
  }
  retireNonAttachments(record.nonAttach)
}

const matchByOrderedRow = (
  returned: unknown,
  materialized: readonly unknown[],
  state: AttachmentState,
  isHandled: IsHandled,
  protectOnly: ProtectOnly,
  mark: MarkAttachment,
) => {
  if (state.rowsByOrderedSignature.size === 0) {
    return
  }
  for (const [msgIndex, matItem] of materialized.entries()) {
    if (
      !Predicate.isObject(matItem) ||
      (matItem.role !== "user" && matItem.role !== "tool") ||
      !Array.isArray(matItem.content)
    ) {
      continue
    }
    const origItem = ownValue(returned, msgIndex)
    if (Predicate.isObject(origItem) && state.knownMessages.has(originOf(origItem))) {
      continue
    }
    if (!hasUnhandledImage(msgIndex, matItem.content, isHandled)) {
      continue
    }
    const sig = orderedRowSignature(matItem)
    const queue = sig === undefined ? undefined : state.rowsByOrderedSignature.get(sig)
    const record = queue === undefined ? undefined : nextRow(queue)
    if (record === undefined) {
      continue
    }
    protectOrderedNonAttachments(msgIndex, matItem.content, record, isHandled, protectOnly)
    if (record.bucket !== undefined && record.bucket.total > 0) {
      consumeBucket(msgIndex, matItem.content, record.bucket, state, isHandled, mark)
    }
  }
}

const matchByExactRow = (
  returned: unknown,
  materialized: readonly unknown[],
  state: AttachmentState,
  isHandled: IsHandled,
  protectOnly: ProtectOnly,
  mark: MarkAttachment,
) => {
  if (state.rowsBySignature.size === 0) {
    return
  }
  for (const [msgIndex, matItem] of materialized.entries()) {
    if (
      !Predicate.isObject(matItem) ||
      (matItem.role !== "user" && matItem.role !== "tool") ||
      !Array.isArray(matItem.content)
    ) {
      continue
    }
    const origItem = ownValue(returned, msgIndex)
    if (Predicate.isObject(origItem) && state.knownMessages.has(originOf(origItem))) {
      continue
    }
    const counts = rowImageCounts(msgIndex, matItem.content, isHandled)
    if (counts === undefined) {
      continue
    }
    const sig = rowSignature(messageContextKey(matItem), counts)
    const queue = sig === undefined ? undefined : state.rowsBySignature.get(sig)
    const record = queue === undefined ? undefined : nextRow(queue)
    if (record === undefined) {
      continue
    }
    if (record.nonAttach !== undefined) {
      protectMessageNonAttachments(
        msgIndex,
        matItem.content,
        record.nonAttach,
        isHandled,
        protectOnly,
        record.bucket?.partCounts,
      )
      retireNonAttachments(record.nonAttach)
    }
    if (record.bucket !== undefined && record.bucket.total > 0) {
      consumeBucket(msgIndex, matItem.content, record.bucket, state, isHandled, mark)
    }
  }
}

const matchByMessageIdentityExact = (
  knownRows: KnownRowsState,
  state: AttachmentState,
  isHandled: IsHandled,
  mark: MarkAttachment,
) => {
  for (const entry of knownRows.entries) {
    if (entry.bucket !== undefined && entry.bucket.total > 0) {
      consumeBucketExact(entry.msgIndex, entry.content, entry.bucket, state, isHandled, mark)
    }
  }
}

interface ContextRowCandidate {
  readonly msgIndex: number
  readonly content: readonly unknown[]
  readonly contextKey: string
  readonly isKnown: boolean
  readonly hasOwnBucket: boolean
  readonly byPart: Map<string, BucketQueue> | undefined
  readonly byImage: Map<string, BucketQueue>
  bucket: AttachmentBucket | undefined
  matchedBuckets: Set<AttachmentBucket> | undefined
}

const collectContextCandidates = (
  returned: unknown,
  materialized: readonly unknown[],
  state: AttachmentState,
  isHandled: IsHandled,
): ContextRowCandidate[] => {
  const candidates: ContextRowCandidate[] = []
  for (const [msgIndex, matItem] of materialized.entries()) {
    if (
      !Predicate.isObject(matItem) ||
      (matItem.role !== "user" && matItem.role !== "tool") ||
      !Array.isArray(matItem.content) ||
      !hasUnhandledImage(msgIndex, matItem.content, isHandled)
    ) {
      continue
    }
    const origItem = ownValue(returned, msgIndex)
    const msgOrigin = Predicate.isObject(origItem) ? originOf(origItem) : undefined
    const contextKey = messageContextKey(matItem)
    const byImage = state.byContextAndImage.get(contextKey)
    if (byImage === undefined) {
      continue
    }
    const isKnown = msgOrigin !== undefined && state.knownMessages.has(msgOrigin)
    candidates.push({
      msgIndex,
      content: matItem.content,
      contextKey,
      isKnown,
      hasOwnBucket: msgOrigin !== undefined && state.messageBucket.has(msgOrigin),
      byPart: state.byContextAndPart.get(contextKey),
      byImage,
      bucket: undefined,
      matchedBuckets: undefined,
    })
  }
  return candidates
}

const hasLivePartBucket = (
  byPart: ReadonlyMap<string, BucketQueue> | undefined,
  partKey: string | undefined,
): boolean => {
  if (byPart === undefined || partKey === undefined) {
    return false
  }
  const queue = byPart.get(partKey)
  return queue !== undefined && liveHead(queue, partKey, true) !== undefined
}

const protectBucketNonAttachmentsByPayload = (
  candidate: ContextRowCandidate,
  bucket: AttachmentBucket,
  msgEntry: NonAttachmentMessageEntry,
  state: AttachmentState,
  isHandled: IsHandled,
  protectOnly: ProtectOnly,
  stats?: ProvenanceStats,
) => {
  for (const [partIndex, matPart] of candidate.content.entries()) {
    if (msgEntry.counts.size === 0) {
      return
    }
    if (isHandled(candidate.msgIndex, partIndex)) {
      continue
    }
    const key = imageKey(matPart)
    if (key === undefined || (msgEntry.counts.get(key) ?? 0) <= 0 || (bucket.counts.get(key) ?? 0) > 0) {
      continue
    }
    const partKey = imagePartKey(matPart)
    if (
      hasLivePartBucket(candidate.byPart, partKey) ||
      (partKey !== undefined && (state.remainingParts.get(partKey) ?? 0) > 0)
    ) {
      continue
    }
    debitNonAttachment(msgEntry, key, partKey, undefined, undefined, stats)
    protectOnly(candidate.msgIndex, partIndex)
  }
}

const protectBucketNonAttachments = (
  candidate: ContextRowCandidate,
  bucket: AttachmentBucket,
  state: AttachmentState,
  isHandled: IsHandled,
  protectOnly: ProtectOnly,
  stats?: ProvenanceStats,
) => {
  const msgEntry = bucket.nonAttach
  if (candidate.isKnown || msgEntry === undefined || msgEntry.contextDetached || msgEntry.counts.size === 0) {
    return
  }
  protectMessageNonAttachmentsExact(candidate.msgIndex, candidate.content, msgEntry, isHandled, protectOnly)
  if (msgEntry.counts.size > 0) {
    protectBucketNonAttachmentsByPayload(candidate, bucket, msgEntry, state, isHandled, protectOnly, stats)
  }
}

const recordMatchedBucket = (candidate: ContextRowCandidate, bucket: AttachmentBucket) => {
  if (
    candidate.isKnown ||
    bucket.nonAttach === undefined ||
    bucket.nonAttach.contextDetached ||
    bucket.nonAttach.counts.size === 0
  ) {
    return
  }
  candidate.matchedBuckets ??= new Set()
  candidate.matchedBuckets.add(bucket)
}

const matchContextExact = (
  candidates: readonly ContextRowCandidate[],
  state: AttachmentState,
  isHandled: IsHandled,
  mark: MarkAttachment,
  stats?: ProvenanceStats,
) => {
  for (const candidate of candidates) {
    if (candidate.hasOwnBucket || candidate.byPart === undefined) {
      continue
    }
    const ctxPartCounts = candidate.isKnown ? undefined : state.nonAttachmentPartsByContext.get(candidate.contextKey)
    const bucket = pickContextBucket(
      candidate.content,
      candidate.byPart,
      candidate.msgIndex,
      isHandled,
      ctxPartCounts,
      true,
      stats,
    )
    if (bucket === undefined) {
      continue
    }
    candidate.bucket = bucket
    if (!consumeBucketExact(candidate.msgIndex, candidate.content, bucket, state, isHandled, mark)) {
      continue
    }
    if (!candidate.isKnown && bucket.nonAttach !== undefined && bucket.nonAttach.counts.size > 0) {
      recordMatchedBucket(candidate, bucket)
    }
  }
}

const isImageMessageRow = (
  matItem: unknown,
): matItem is Record<string, unknown> & { readonly content: readonly unknown[] } =>
  Predicate.isObject(matItem) && (matItem.role === "user" || matItem.role === "tool") && Array.isArray(matItem.content)

const protectContextExactNonAttachments = (
  candidates: readonly ContextRowCandidate[],
  state: AttachmentState,
  isHandled: IsHandled,
  protectOnly: ProtectOnly,
) => {
  if (state.nonAttachByContextAndPart.size === 0) {
    return
  }
  for (const candidate of candidates) {
    if (candidate.isKnown) {
      continue
    }
    const byPartNonAttach = state.nonAttachByContextAndPart.get(candidate.contextKey)
    if (byPartNonAttach === undefined) {
      continue
    }
    const seenByKey = new Map<string, number>()
    for (const [partIndex, matPart] of candidate.content.entries()) {
      if (isHandled(candidate.msgIndex, partIndex)) {
        continue
      }
      const key = imageKey(matPart)
      if (key === undefined) {
        continue
      }
      const partKey = imagePartKey(matPart)
      if (partKey === undefined || hasLivePartBucket(candidate.byPart, partKey)) {
        addCount(seenByKey, key)
        continue
      }
      const queue = byPartNonAttach.get(partKey)
      const msgEntry = queue === undefined ? undefined : liveNonAttachmentEntry(queue, key, partKey)
      if (msgEntry === undefined) {
        addCount(seenByKey, key)
        continue
      }
      const isLeading = isExactLeadingMatch(msgEntry, key, partKey, seenByKey.get(key) ?? 0)
      debitNonAttachment(msgEntry, key, partKey, isLeading)
      protectOnly(candidate.msgIndex, partIndex)
    }
  }
}

const protectGlobalExactRow = (
  msgIndex: number,
  content: readonly unknown[],
  state: AttachmentState,
  isHandled: IsHandled,
  protectOnly: ProtectOnly,
) => {
  const seenByKey = new Map<string, number>()
  for (const [partIndex, matPart] of content.entries()) {
    if (isHandled(msgIndex, partIndex)) {
      continue
    }
    const key = imageKey(matPart)
    if (key === undefined) {
      continue
    }
    const partKey = imagePartKey(matPart)
    if (partKey === undefined || (state.remainingParts.get(partKey) ?? 0) > 0) {
      addCount(seenByKey, key)
      continue
    }
    const queue = state.nonAttachByPart.get(partKey)
    const msgEntry = queue === undefined ? undefined : liveNonAttachmentEntry(queue, key, partKey)
    if (msgEntry === undefined) {
      addCount(seenByKey, key)
      continue
    }
    const isLeading = isExactLeadingMatch(msgEntry, key, partKey, seenByKey.get(key) ?? 0)
    debitNonAttachment(msgEntry, key, partKey, isLeading)
    protectOnly(msgIndex, partIndex)
  }
}

const protectGlobalExactNonAttachments = (
  returned: unknown,
  materialized: readonly unknown[],
  state: AttachmentState,
  isHandled: IsHandled,
  protectOnly: ProtectOnly,
) => {
  if (state.nonAttachByPart.size === 0) {
    return
  }
  for (const [msgIndex, matItem] of materialized.entries()) {
    if (!isImageMessageRow(matItem)) {
      continue
    }
    const origItem = ownValue(returned, msgIndex)
    if (Predicate.isObject(origItem) && state.knownMessages.has(originOf(origItem))) {
      continue
    }
    protectGlobalExactRow(msgIndex, matItem.content, state, isHandled, protectOnly)
  }
}

interface UnhandledIndexQueue {
  readonly indices: number[]
  head: number
}

const indexUnhandledPayloadParts = (
  msgIndex: number,
  content: readonly unknown[],
  rowByPart: ReadonlyMap<string, BucketQueue> | undefined,
  remainingParts: ReadonlyMap<string, number>,
  isHandled: IsHandled,
): Map<string, Map<string, UnhandledIndexQueue>> => {
  const byKey = new Map<string, Map<string, UnhandledIndexQueue>>()
  const blockedParts = rowByPart === undefined ? undefined : new Map<string, boolean>()
  for (const [partIndex, matPart] of content.entries()) {
    if (isHandled(msgIndex, partIndex)) {
      continue
    }
    const key = imageKey(matPart)
    if (key === undefined) {
      continue
    }
    const partKey = imagePartKey(matPart) ?? key
    if ((remainingParts.get(partKey) ?? 0) > 0) {
      continue
    }
    if (rowByPart !== undefined && blockedParts !== undefined) {
      let blocked = blockedParts.get(partKey)
      if (blocked === undefined) {
        blocked = hasLivePartBucket(rowByPart, partKey)
        blockedParts.set(partKey, blocked)
      }
      if (blocked) {
        continue
      }
    }
    let byPart = byKey.get(key)
    if (byPart === undefined) {
      byPart = new Map()
      byKey.set(key, byPart)
    }
    let queue = byPart.get(partKey)
    if (queue === undefined) {
      queue = { indices: [], head: 0 }
      byPart.set(partKey, queue)
    }
    queue.indices.push(partIndex)
  }
  return byKey
}

const isLivePayloadBucket = (bucket: AttachmentBucket): boolean =>
  bucket.nonAttach !== undefined && !bucket.nonAttach.contextDetached && bucket.nonAttach.counts.size > 0

const groupEligibleBucketsByContext = (
  buckets: Iterable<AttachmentBucket>,
  rowContextKey: string | undefined,
): Map<string, AttachmentBucket[]> => {
  const grouped = new Map<string, AttachmentBucket[]>()
  if (rowContextKey !== undefined) {
    grouped.set(rowContextKey, [])
  }
  for (const bucket of buckets) {
    if (!isLivePayloadBucket(bucket)) {
      continue
    }
    let list = grouped.get(bucket.contextKey)
    if (list === undefined) {
      list = []
      grouped.set(bucket.contextKey, list)
    }
    list.push(bucket)
  }
  if (rowContextKey !== undefined && grouped.get(rowContextKey)?.length === 0) {
    grouped.delete(rowContextKey)
  }
  return grouped
}

const collectBucketsByKey = (
  ctxBuckets: readonly AttachmentBucket[],
  byKey: ReadonlyMap<string, Map<string, UnhandledIndexQueue>>,
): Map<string, AttachmentBucket[]> => {
  const result = new Map<string, AttachmentBucket[]>()
  for (const bucket of ctxBuckets) {
    const msgEntry = bucket.nonAttach
    if (msgEntry === undefined || msgEntry.contextDetached || msgEntry.counts.size === 0) {
      continue
    }
    const keys = byKey.size < msgEntry.counts.size ? byKey.keys() : msgEntry.counts.keys()
    for (const key of keys) {
      if ((msgEntry.counts.get(key) ?? 0) <= 0 || (bucket.counts.get(key) ?? 0) > 0 || !byKey.has(key)) {
        continue
      }
      let list = result.get(key)
      if (list === undefined) {
        list = []
        result.set(key, list)
      }
      list.push(bucket)
    }
  }
  return result
}

interface UnhandledExactQueue {
  readonly items: { readonly partIndex: number; readonly key: string; readonly posInKey: number }[]
  head: number
}

const indexUnhandledExactParts = (
  msgIndex: number,
  content: readonly unknown[],
  isHandled: IsHandled,
): Map<string, UnhandledExactQueue> => {
  const byPartKey = new Map<string, UnhandledExactQueue>()
  const seenByKey = new Map<string, number>()
  for (const [partIndex, matPart] of content.entries()) {
    if (isHandled(msgIndex, partIndex)) {
      continue
    }
    const key = imageKey(matPart)
    const partKey = imagePartKey(matPart)
    if (key === undefined || partKey === undefined) {
      continue
    }
    const posInKey = seenByKey.get(key) ?? 0
    seenByKey.set(key, posInKey + 1)
    let queue = byPartKey.get(partKey)
    if (queue === undefined) {
      queue = { items: [], head: 0 }
      byPartKey.set(partKey, queue)
    }
    queue.items.push({ partIndex, key, posInKey })
  }
  return byPartKey
}

const consumeUnhandledExactPart = (
  msgIndex: number,
  partKey: string,
  queue: UnhandledExactQueue,
  msgEntry: NonAttachmentMessageEntry,
  isHandled: IsHandled,
  protectOnly: ProtectOnly,
  byPartKey: Map<string, UnhandledExactQueue>,
  debitedLeading: Map<string, number>,
) => {
  while (queue.head < queue.items.length && (msgEntry.partCounts.get(partKey) ?? 0) > 0) {
    const item = queue.items[queue.head]
    queue.head += 1
    if (item === undefined || isHandled(msgIndex, item.partIndex) || (msgEntry.counts.get(item.key) ?? 0) <= 0) {
      continue
    }
    const seq = msgEntry.sequences.get(item.key)
    const remainingLeading = (seq?.leadingCount ?? 0) + (debitedLeading.get(item.key) ?? 0)
    const isLeading = seq !== undefined && item.posInKey < remainingLeading && hasLeadingPreviewPart(seq, partKey)
    debitNonAttachment(msgEntry, item.key, partKey, isLeading)
    if (isLeading) {
      addCount(debitedLeading, item.key)
    }
    protectOnly(msgIndex, item.partIndex)
  }
  if (queue.head >= queue.items.length) {
    byPartKey.delete(partKey)
  }
}

const hasEligibleExactBucket = (buckets: ReadonlySet<AttachmentBucket>): boolean => {
  for (const bucket of buckets) {
    const msgEntry = bucket.nonAttach
    if (
      msgEntry !== undefined &&
      !msgEntry.contextDetached &&
      msgEntry.counts.size > 0 &&
      msgEntry.partCounts.size > 0
    ) {
      return true
    }
  }
  return false
}

const protectRowBucketsExact = (
  msgIndex: number,
  content: readonly unknown[],
  buckets: ReadonlySet<AttachmentBucket>,
  isHandled: IsHandled,
  protectOnly: ProtectOnly,
) => {
  if (!hasEligibleExactBucket(buckets)) {
    return
  }
  const byPartKey = indexUnhandledExactParts(msgIndex, content, isHandled)
  if (byPartKey.size === 0) {
    return
  }
  for (const bucket of buckets) {
    if (byPartKey.size === 0) {
      return
    }
    const msgEntry = bucket.nonAttach
    if (
      msgEntry === undefined ||
      msgEntry.contextDetached ||
      msgEntry.counts.size === 0 ||
      msgEntry.partCounts.size === 0
    ) {
      continue
    }
    const debitedLeading = new Map<string, number>()
    const keys = byPartKey.size < msgEntry.partCounts.size ? byPartKey.keys() : msgEntry.partCounts.keys()
    for (const partKey of keys) {
      const queue = byPartKey.get(partKey)
      if (queue !== undefined && (msgEntry.partCounts.get(partKey) ?? 0) > 0) {
        consumeUnhandledExactPart(msgIndex, partKey, queue, msgEntry, isHandled, protectOnly, byPartKey, debitedLeading)
      }
    }
  }
}

const consumePayloadPartQueue = (
  msgIndex: number,
  key: string,
  partKey: string,
  queue: UnhandledIndexQueue,
  matchingBuckets: readonly AttachmentBucket[],
  startIndex: number,
  isHandled: IsHandled,
  protectOnly: ProtectOnly,
): { readonly bucketIdx: number; readonly protectedAny: boolean } => {
  let bucketIdx = startIndex
  let protectedAny = false
  while (bucketIdx < matchingBuckets.length && queue.head < queue.indices.length) {
    const bucket = matchingBuckets[bucketIdx]
    const msgEntry = bucket?.nonAttach
    if (
      bucket === undefined ||
      msgEntry === undefined ||
      msgEntry.contextDetached ||
      (msgEntry.counts.get(key) ?? 0) <= 0 ||
      (bucket.counts.get(key) ?? 0) > 0
    ) {
      bucketIdx += 1
      continue
    }
    const partIndex = queue.indices[queue.head]
    queue.head += 1
    if (partIndex === undefined || isHandled(msgIndex, partIndex)) {
      continue
    }
    debitNonAttachment(msgEntry, key, partKey)
    protectOnly(msgIndex, partIndex)
    protectedAny = true
  }
  return { bucketIdx, protectedAny }
}

const protectBucketsForKey = (
  msgIndex: number,
  key: string,
  queues: Map<string, UnhandledIndexQueue>,
  matchingBuckets: readonly AttachmentBucket[],
  bucketByPart: ReadonlyMap<string, BucketQueue> | undefined,
  byKey: Map<string, Map<string, UnhandledIndexQueue>>,
  isHandled: IsHandled,
  protectOnly: ProtectOnly,
): boolean => {
  let bucketIdx = 0
  let protectedAny = false
  for (const [partKey, queue] of queues) {
    if (bucketIdx >= matchingBuckets.length) {
      break
    }
    if (bucketByPart !== undefined && hasLivePartBucket(bucketByPart, partKey)) {
      continue
    }
    const step = consumePayloadPartQueue(
      msgIndex,
      key,
      partKey,
      queue,
      matchingBuckets,
      bucketIdx,
      isHandled,
      protectOnly,
    )
    bucketIdx = step.bucketIdx
    if (step.protectedAny) {
      protectedAny = true
    }
    if (queue.head >= queue.indices.length) {
      queues.delete(partKey)
    }
  }
  if (queues.size === 0) {
    byKey.delete(key)
  }
  return protectedAny
}

const protectRowBucketsByPayload = (
  msgIndex: number,
  content: readonly unknown[],
  rowContextKey: string | undefined,
  rowByPart: ReadonlyMap<string, BucketQueue> | undefined,
  buckets: Iterable<AttachmentBucket>,
  state: AttachmentState,
  isHandled: IsHandled,
  protectOnly: ProtectOnly,
): boolean => {
  const byContext = groupEligibleBucketsByContext(buckets, rowContextKey)
  if (byContext.size === 0) {
    return false
  }
  const byKey = indexUnhandledPayloadParts(msgIndex, content, rowByPart, state.remainingParts, isHandled)
  if (byKey.size === 0) {
    return false
  }
  let protectedAny = false
  for (const [bucketContextKey, ctxBuckets] of byContext) {
    if (byKey.size === 0) {
      return protectedAny
    }
    const bucketByPart = bucketContextKey === rowContextKey ? undefined : state.byContextAndPart.get(bucketContextKey)
    const bucketsByKey = collectBucketsByKey(ctxBuckets, byKey)
    for (const [key, matchingBuckets] of bucketsByKey) {
      const queues = byKey.get(key)
      if (
        queues !== undefined &&
        protectBucketsForKey(msgIndex, key, queues, matchingBuckets, bucketByPart, byKey, isHandled, protectOnly)
      ) {
        protectedAny = true
      }
    }
  }
  return protectedAny
}

const collectAllIdentityBuckets = (
  identityBucketsByMsg: ReadonlyMap<number, ReadonlySet<AttachmentBucket>>,
): Set<AttachmentBucket> => {
  const all = new Set<AttachmentBucket>()
  for (const buckets of identityBucketsByMsg.values()) {
    for (const bucket of buckets) {
      all.add(bucket)
    }
  }
  return all
}

const protectIdentityBucketPayloadNonAttachments = (
  returned: unknown,
  materialized: readonly unknown[],
  state: AttachmentState,
  identityBucketsByMsg: ReadonlyMap<number, ReadonlySet<AttachmentBucket>>,
  candidateByMsg: ReadonlyMap<number, ContextRowCandidate> | undefined,
  isHandled: IsHandled,
  protectOnly: ProtectOnly,
): boolean => {
  if (identityBucketsByMsg.size === 0) {
    return false
  }
  let protectedAny = false
  for (const [msgIndex, buckets] of identityBucketsByMsg) {
    const matItem = materialized[msgIndex]
    if (
      !Predicate.isObject(matItem) ||
      (matItem.role !== "user" && matItem.role !== "tool") ||
      !Array.isArray(matItem.content)
    ) {
      continue
    }
    const origItem = ownValue(returned, msgIndex)
    if (Predicate.isObject(origItem) && state.knownMessages.has(originOf(origItem))) {
      continue
    }
    const candidate = candidateByMsg?.get(msgIndex)
    if (
      protectRowBucketsByPayload(
        msgIndex,
        matItem.content,
        candidate?.contextKey,
        candidate?.byPart,
        buckets,
        state,
        isHandled,
        protectOnly,
      )
    ) {
      protectedAny = true
    }
  }
  return protectedAny
}

const protectDeferredExactCandidateBuckets = (
  candidates: readonly ContextRowCandidate[],
  identityBuckets: ReadonlySet<AttachmentBucket>,
  isHandled: IsHandled,
  protectOnly: ProtectOnly,
) => {
  for (const candidate of candidates) {
    if (candidate.isKnown || candidate.matchedBuckets === undefined || candidate.matchedBuckets.size === 0) {
      continue
    }
    let eligible: Set<AttachmentBucket> | undefined
    for (const bucket of candidate.matchedBuckets) {
      const msgEntry = bucket.nonAttach
      if (
        !identityBuckets.has(bucket) &&
        msgEntry !== undefined &&
        !msgEntry.contextDetached &&
        msgEntry.counts.size > 0 &&
        msgEntry.partCounts.size > 0
      ) {
        eligible ??= new Set()
        eligible.add(bucket)
      }
    }
    if (eligible !== undefined) {
      protectRowBucketsExact(candidate.msgIndex, candidate.content, eligible, isHandled, protectOnly)
    }
  }
}

const protectMatchedBucketNonAttachments = (
  returned: unknown,
  materialized: readonly unknown[],
  candidates: readonly ContextRowCandidate[],
  candidateByMsg: ReadonlyMap<number, ContextRowCandidate>,
  state: AttachmentState,
  identityBucketsByMsg: ReadonlyMap<number, ReadonlySet<AttachmentBucket>>,
  identityBuckets: ReadonlySet<AttachmentBucket>,
  isHandled: IsHandled,
  protectOnly: ProtectOnly,
) => {
  // Reserve non-attachment previews on direct-identity rows before context-matched fallback buckets.
  protectIdentityBucketPayloadNonAttachments(
    returned,
    materialized,
    state,
    identityBucketsByMsg,
    candidateByMsg,
    isHandled,
    protectOnly,
  )
  protectDeferredExactCandidateBuckets(candidates, identityBuckets, isHandled, protectOnly)
  for (const candidate of candidates) {
    if (candidate.isKnown || candidate.matchedBuckets === undefined || candidate.matchedBuckets.size === 0) {
      continue
    }
    protectRowBucketsByPayload(
      candidate.msgIndex,
      candidate.content,
      candidate.contextKey,
      candidate.byPart,
      candidate.matchedBuckets,
      state,
      isHandled,
      protectOnly,
    )
  }
}

const sharedSkippedFor = (
  skippedByContext: Map<string, Map<string, number>>,
  contextKey: string,
  ctxPartCounts: Map<string, number> | undefined,
): Map<string, number> | undefined => {
  if (ctxPartCounts === undefined || ctxPartCounts.size === 0) {
    return undefined
  }
  let skipped = skippedByContext.get(contextKey)
  if (skipped === undefined) {
    skipped = new Map()
    skippedByContext.set(contextKey, skipped)
  }
  return skipped
}

const hasExactRemaining = (
  state: AttachmentState,
  key: string | undefined,
  partKey: string | undefined,
): key is string =>
  key !== undefined &&
  partKey !== undefined &&
  (state.remaining.get(key) ?? 0) > 0 &&
  (state.remainingParts.get(partKey) ?? 0) > 0

const consumeContextExactOverflow = (
  candidate: ContextRowCandidate,
  state: AttachmentState,
  isHandled: IsHandled,
  mark: MarkAttachment,
  ctxPartCounts: Map<string, number> | undefined,
  skipped: Map<string, number> | undefined,
  stats?: ProvenanceStats,
): boolean => {
  let marked = false
  for (const [partIndex, part] of candidate.content.entries()) {
    if (isHandled(candidate.msgIndex, partIndex)) {
      continue
    }
    const key = imageKey(part)
    const partKey = imagePartKey(part)
    if (!hasExactRemaining(state, key, partKey) || partKey === undefined) {
      continue
    }
    const queue = candidate.byPart?.get(partKey)
    if (queue === undefined || shouldSkipContextPart(ctxPartCounts, skipped, partKey)) {
      continue
    }
    const head = liveHead(queue, partKey, true, stats)
    if (head === undefined) {
      continue
    }
    mark(candidate.msgIndex, partIndex, key, partKey, head.bucket)
    marked = true
    if (
      head.bucket.total > 0 &&
      !candidate.hasOwnBucket &&
      (candidate.bucket === undefined || candidate.bucket.total <= 0)
    ) {
      candidate.bucket = head.bucket
    }
  }
  return marked
}

const matchContextExactOverflow = (
  candidates: readonly ContextRowCandidate[],
  state: AttachmentState,
  isHandled: IsHandled,
  mark: MarkAttachment,
  stats?: ProvenanceStats,
): boolean => {
  const skippedByContext = new Map<string, Map<string, number>>()
  let marked = false
  for (const candidate of candidates) {
    if (candidate.byPart === undefined || state.remainingParts.size === 0 || state.remaining.size === 0) {
      continue
    }
    const ctxPartCounts = state.nonAttachmentPartsByContext.get(candidate.contextKey)
    const skipped = sharedSkippedFor(skippedByContext, candidate.contextKey, ctxPartCounts)
    if (consumeContextExactOverflow(candidate, state, isHandled, mark, ctxPartCounts, skipped, stats)) {
      marked = true
    }
  }
  return marked
}

const indexSharedPayloadBucketParts = (
  byPart: Map<string, BucketQueue>,
  byPartKeys: Set<string>,
  bucket: AttachmentBucket,
  nonAttachCounts: ReadonlyMap<string, number>,
) => {
  const keys =
    bucket.partCountsByKey.size <= nonAttachCounts.size ? bucket.partCountsByKey.keys() : nonAttachCounts.keys()
  for (const key of keys) {
    if ((nonAttachCounts.get(key) ?? 0) <= 0 || (bucket.counts.get(key) ?? 0) <= 0) {
      continue
    }
    const byKeyParts = bucket.partCountsByKey.get(key)
    if (byKeyParts !== undefined && byKeyParts.size > 0) {
      byPartKeys.add(key)
      indexGlobalBucketKeys(byPart, bucket, byKeyParts.keys())
    }
  }
}

const buildIdentityExactIndex = (
  identityBuckets: ReadonlySet<AttachmentBucket>,
): { readonly byPart: Map<string, BucketQueue>; readonly byPartKeys: Set<string> } => {
  const byPart = new Map<string, BucketQueue>()
  const byPartKeys = new Set<string>()
  for (const bucket of identityBuckets) {
    if (bucket.total <= 0 || bucket.nonAttach === undefined || bucket.nonAttach.counts.size === 0) {
      continue
    }
    indexSharedPayloadBucketParts(byPart, byPartKeys, bucket, bucket.nonAttach.counts)
  }
  return { byPart, byPartKeys }
}

const hasRemainingExact = (state: AttachmentState): boolean => state.remainingParts.size > 0 && state.remaining.size > 0

const candidateReserveBucket = (
  candidate: ContextRowCandidate | undefined,
  knownEntry: KnownRowEntry | undefined,
  key: string,
): AttachmentBucket | undefined => {
  if (knownEntry !== undefined) {
    return knownEntry.bucket !== undefined && knownEntry.bucket.total > 0 ? knownEntry.bucket : undefined
  }
  if (candidate === undefined || candidate.hasOwnBucket) {
    return undefined
  }
  if (candidate.bucket !== undefined) {
    return candidate.bucket.total > 0 ? candidate.bucket : undefined
  }
  const queue = candidate.byImage.get(key)
  return queue === undefined ? undefined : liveHead(queue, key, false)?.bucket
}

interface GlobalExactSkipState {
  resolved: boolean
  contextKey: string | undefined
  ctxCounts: Map<string, number> | undefined
  ctxPartCounts: Map<string, number> | undefined
  skipped: Map<string, number> | undefined
}

const resolveGlobalExactContext = (
  matItem: Record<string, unknown>,
  candidate: ContextRowCandidate | undefined,
  isKnown: boolean,
  hasContextNonAttach: boolean,
  skippedByContext: Map<string, Map<string, number>>,
  skipState: GlobalExactSkipState,
  state: AttachmentState,
) => {
  if (skipState.resolved || isKnown || !hasContextNonAttach) {
    return
  }
  skipState.resolved = true
  const contextKey = candidate?.contextKey ?? messageContextKey(matItem)
  skipState.contextKey = contextKey
  skipState.ctxCounts = state.nonAttachmentByContext.get(contextKey)
  skipState.ctxPartCounts = state.nonAttachmentPartsByContext.get(contextKey)
  skipState.skipped = sharedSkippedFor(skippedByContext, contextKey, skipState.ctxPartCounts)
}

const liveContextPayloadReserve = (
  candidate: ContextRowCandidate | undefined,
  knownEntry: KnownRowEntry | undefined,
  key: string,
): { readonly reserve: number; readonly bucket: AttachmentBucket | undefined } => {
  const bucket = candidateReserveBucket(candidate, knownEntry, key)
  return bucket === undefined ? { reserve: 0, bucket: undefined } : { reserve: bucket.counts.get(key) ?? 0, bucket }
}

const availableContextPreviewReserve = (
  skipState: GlobalExactSkipState,
  reservedPreviewByContext: ReadonlyMap<string, ReadonlyMap<string, number>>,
  key: string,
): number => {
  if (skipState.contextKey === undefined || skipState.ctxCounts === undefined) {
    return 0
  }
  const total = skipState.ctxCounts.get(key) ?? 0
  if (total <= 0) {
    return 0
  }
  const used = reservedPreviewByContext.get(skipState.contextKey)?.get(key) ?? 0
  return Math.max(0, total - used)
}

const destinationPreviewReserve = (
  knownEntry: KnownRowEntry | undefined,
  skipState: GlobalExactSkipState,
  pass: GlobalExactPassState,
  key: string,
  preclaimedRowIndex?: number,
): number => {
  if (knownEntry !== undefined) {
    return knownEntry.row.nonAttach?.counts.get(key) ?? 0
  }
  const available = availableContextPreviewReserve(skipState, pass.reservedPreviewByContext, key)
  const preclaimed =
    preclaimedRowIndex === undefined ? 0 : (pass.preclaimedByRow.get(preclaimedRowIndex)?.get(key) ?? 0)
  return preclaimed + available
}

const globalExactRowReserve = (
  candidate: ContextRowCandidate | undefined,
  knownEntry: KnownRowEntry | undefined,
  skipState: GlobalExactSkipState,
  pass: GlobalExactPassState,
  key: string,
  preclaimedRowIndex?: number,
): { readonly reserve: number; readonly bucket: AttachmentBucket | undefined } => {
  const { reserve, bucket } = liveContextPayloadReserve(candidate, knownEntry, key)
  if (reserve > 0) {
    return { reserve, bucket }
  }
  return {
    reserve: destinationPreviewReserve(knownEntry, skipState, pass, key, preclaimedRowIndex),
    bucket: undefined,
  }
}

const isDeferredExactCandidate = (
  deferredState: DeferredRowState,
  state: AttachmentState,
  key: string | undefined,
  partKey: string | undefined,
): key is string =>
  key !== undefined &&
  partKey !== undefined &&
  deferredState.deferredKeys.has(key) &&
  hasExactRemaining(state, key, partKey)

const addNestedCount = (outer: Map<string, Map<string, number>>, outerKey: string, innerKey: string) => {
  let inner = outer.get(outerKey)
  if (inner === undefined) {
    inner = new Map()
    outer.set(outerKey, inner)
  }
  addCount(inner, innerKey)
}

const addRowCount = (outer: Map<number, Map<string, number>>, rowIndex: number, key: string) => {
  let inner = outer.get(rowIndex)
  if (inner === undefined) {
    inner = new Map()
    outer.set(rowIndex, inner)
  }
  addCount(inner, key)
}

interface GlobalExactPassState {
  readonly hasContextNonAttach: boolean
  readonly skippedByContext: Map<string, Map<string, number>>
  readonly exactClaimedByContext: Map<string, Map<string, number>>
  readonly reservedPreviewByContext: Map<string, Map<string, number>>
  readonly preclaimedByRow: Map<number, Map<string, number>>
  readonly byPart: ReadonlyMap<string, BucketQueue>
  readonly byPartKeys: ReadonlySet<string>
  readonly state: AttachmentState
  readonly globalExactPartsByMsg: Map<number, Set<string>>
  readonly isHandled: IsHandled
  readonly mark: MarkAttachment
  readonly stats: ProvenanceStats | undefined
}

const newGlobalExactSkipState = (): GlobalExactSkipState => ({
  resolved: false,
  contextKey: undefined,
  ctxCounts: undefined,
  ctxPartCounts: undefined,
  skipped: undefined,
})

const commitDeferredPreviewReserves = (
  row: DeferredGlobalExactRow,
  pass: GlobalExactPassState,
  skipState: GlobalExactSkipState,
  deferredState: DeferredRowState,
) => {
  if (row.isKnown || !pass.hasContextNonAttach) {
    return
  }
  resolveGlobalExactContext(
    row.matItem,
    row.candidate,
    false,
    pass.hasContextNonAttach,
    pass.skippedByContext,
    skipState,
    pass.state,
  )
  const { contextKey, ctxCounts } = skipState
  if (contextKey === undefined || ctxCounts === undefined) {
    return
  }
  for (const key of deferredState.deferredKeys) {
    if (liveContextPayloadReserve(row.candidate, row.knownEntry, key).reserve > 0) {
      continue
    }
    const preclaimed = pass.preclaimedByRow.get(row.msgIndex)?.get(key) ?? 0
    const remaining = Math.max(0, (deferredState.unhandledByKey.get(key) ?? 0) - preclaimed)
    const available = availableContextPreviewReserve(skipState, pass.reservedPreviewByContext, key)
    const claimed = Math.min(available, remaining)
    if (claimed <= 0) {
      continue
    }
    let reserved = pass.reservedPreviewByContext.get(contextKey)
    if (reserved === undefined) {
      reserved = new Map()
      pass.reservedPreviewByContext.set(contextKey, reserved)
    }
    reserved.set(key, (reserved.get(key) ?? 0) + claimed)
  }
}

const recordGlobalExactPart = (globalExactPartsByMsg: Map<number, Set<string>>, msgIndex: number, partKey: string) => {
  let parts = globalExactPartsByMsg.get(msgIndex)
  if (parts === undefined) {
    parts = new Set()
    globalExactPartsByMsg.set(msgIndex, parts)
  }
  parts.add(partKey)
}

interface DeferredGlobalExactRow {
  readonly msgIndex: number
  readonly matItem: Record<string, unknown>
  readonly content: readonly unknown[]
  readonly candidate: ContextRowCandidate | undefined
  readonly knownEntry: KnownRowEntry | undefined
  readonly isKnown: boolean
  readonly deferredKeys: Set<string>
}

interface DeferredRowState {
  readonly deferredKeys: ReadonlySet<string>
  readonly unhandledByKey: Map<string, number>
  readonly totalPartsByKey: Map<string, Map<string, number>>
  readonly unhandledByPart: Map<string, number>
  readonly seenByKey: Map<string, number>
  readonly unmatchedPreviewCache: Map<NonAttachmentMessageEntry, Map<string, number>>
}

const countDeferredRowState = (row: DeferredGlobalExactRow, isHandled: IsHandled): DeferredRowState => {
  const unhandledByKey = new Map<string, number>()
  const totalPartsByKey = new Map<string, Map<string, number>>()
  const unhandledByPart = new Map<string, number>()
  for (const [partIndex, part] of row.content.entries()) {
    if (isHandled(row.msgIndex, partIndex)) {
      continue
    }
    const key = imageKey(part)
    if (key !== undefined) {
      addCount(unhandledByKey, key)
    }
    const partKey = imagePartKey(part)
    if (partKey !== undefined) {
      if (key !== undefined) {
        addPartCountToKey(totalPartsByKey, key, partKey)
      }
      addCount(unhandledByPart, partKey)
    }
  }
  return {
    deferredKeys: row.deferredKeys,
    unhandledByKey,
    totalPartsByKey,
    unhandledByPart,
    seenByKey: new Map(),
    unmatchedPreviewCache: new Map(),
  }
}

const cachedUnmatchedPreview = (
  deferredState: DeferredRowState,
  nonAttach: NonAttachmentMessageEntry,
  key: string,
  stats?: ProvenanceStats,
): number => {
  let perEntry = deferredState.unmatchedPreviewCache.get(nonAttach)
  if (perEntry === undefined) {
    perEntry = new Map()
    deferredState.unmatchedPreviewCache.set(nonAttach, perEntry)
  }
  const cached = perEntry.get(key)
  if (cached !== undefined) {
    recordDeferredLookup(stats, true)
    return cached
  }
  recordDeferredLookup(stats, false)
  const exact = exactNonAttachInRow(nonAttach, key, deferredState.totalPartsByKey, stats, true)
  const computed = Math.max(0, (nonAttach.counts.get(key) ?? 0) - exact)
  perEntry.set(key, computed)
  return computed
}

const allowedLeadingForBucket = (
  row: DeferredGlobalExactRow,
  bucket: AttachmentBucket | undefined,
  deferredState: DeferredRowState,
  key: string,
  stats?: ProvenanceStats,
): number => {
  const nonAttach = bucket?.nonAttach
  if (bucket === undefined || nonAttach === undefined) {
    return 0
  }
  if (row.isKnown ? bucket !== row.knownEntry?.bucket : nonAttach.contextDetached) {
    return 0
  }
  const seq = nonAttach.sequences.get(key)
  if (seq === undefined || seq.leadingCount <= 0) {
    return 0
  }
  return Math.min(seq.leadingCount, cachedUnmatchedPreview(deferredState, nonAttach, key, stats))
}

const shouldDeferLeadingExact = (
  deferredState: DeferredRowState,
  row: DeferredGlobalExactRow,
  bucket: AttachmentBucket | undefined,
  key: string,
  partKey: string,
  reserve: number,
  state: AttachmentState,
  posInKey: number,
  remainingSamePart: number,
  stats?: ProvenanceStats,
): boolean => {
  const allowed = allowedLeadingForBucket(row, bucket, deferredState, key, stats)
  if (posInKey >= allowed) {
    return false
  }
  const surplus = (deferredState.unhandledByKey.get(key) ?? 0) - reserve
  const want = Math.min(state.remainingParts.get(partKey) ?? 0, surplus)
  return want > 0 && remainingSamePart >= want
}

const advanceDeferredPartCounts = (
  deferredState: DeferredRowState,
  key: string | undefined,
  partKey: string | undefined,
): { readonly posInKey: number; readonly remainingSamePart: number } => {
  const posInKey = key === undefined ? 0 : (deferredState.seenByKey.get(key) ?? 0)
  if (key !== undefined) {
    deferredState.seenByKey.set(key, posInKey + 1)
  }
  decrement(deferredState.unhandledByPart, partKey)
  const remainingSamePart = partKey === undefined ? 0 : (deferredState.unhandledByPart.get(partKey) ?? 0)
  return { posInKey, remainingSamePart }
}

const isPreclaimedPreviewPart = (
  partKey: string | undefined,
  byPart: ReadonlyMap<string, BucketQueue>,
  ctxPartCounts: Map<string, number> | undefined,
  exactClaimed: Map<string, number> | undefined,
): boolean => {
  if (partKey === undefined || !byPart.has(partKey)) {
    return true
  }
  return shouldSkipContextPart(ctxPartCounts, exactClaimed, partKey)
}

const tryPreclaimPreviewPart = (
  msgIndex: number,
  key: string,
  partKey: string | undefined,
  candidate: ContextRowCandidate | undefined,
  matItem: Record<string, unknown>,
  isKnown: boolean,
  skipState: GlobalExactSkipState,
  pass: GlobalExactPassState,
): { readonly hasCtxPreview: boolean; readonly bucketReserve: number } => {
  if (isKnown || !pass.hasContextNonAttach || !pass.byPartKeys.has(key)) {
    return { hasCtxPreview: false, bucketReserve: 0 }
  }
  resolveGlobalExactContext(
    matItem,
    candidate,
    false,
    pass.hasContextNonAttach,
    pass.skippedByContext,
    skipState,
    pass.state,
  )
  const { contextKey, ctxCounts, ctxPartCounts } = skipState
  if (contextKey === undefined || ctxCounts === undefined || (ctxCounts.get(key) ?? 0) <= 0) {
    return { hasCtxPreview: false, bucketReserve: 0 }
  }
  const bucketReserve = liveContextPayloadReserve(candidate, undefined, key).reserve
  if (bucketReserve > 0) {
    return { hasCtxPreview: false, bucketReserve }
  }
  const exactClaimed = sharedSkippedFor(pass.exactClaimedByContext, contextKey, ctxPartCounts)
  if (isPreclaimedPreviewPart(partKey, pass.byPart, ctxPartCounts, exactClaimed)) {
    addNestedCount(pass.reservedPreviewByContext, contextKey, key)
    addRowCount(pass.preclaimedByRow, msgIndex, key)
  }
  return { hasCtxPreview: true, bucketReserve: 0 }
}

const markRowGlobalExactPart = (
  msgIndex: number,
  partIndex: number,
  part: unknown,
  matItem: Record<string, unknown>,
  candidate: ContextRowCandidate | undefined,
  knownEntry: KnownRowEntry | undefined,
  isKnown: boolean,
  skipState: GlobalExactSkipState,
  pass: GlobalExactPassState,
): { readonly marked: boolean; readonly deferredKey: string | undefined } => {
  if (pass.isHandled(msgIndex, partIndex)) {
    return { marked: false, deferredKey: undefined }
  }
  const key = imageKey(part)
  if (key === undefined) {
    return { marked: false, deferredKey: undefined }
  }
  const partKey = imagePartKey(part)
  const preclaim = tryPreclaimPreviewPart(msgIndex, key, partKey, candidate, matItem, isKnown, skipState, pass)
  if (!hasExactRemaining(pass.state, key, partKey) || partKey === undefined) {
    return { marked: false, deferredKey: undefined }
  }
  const queue = pass.byPart.get(partKey)
  if (queue === undefined) {
    return { marked: false, deferredKey: undefined }
  }
  if (preclaim.hasCtxPreview || preclaim.bucketReserve > 0) {
    return { marked: false, deferredKey: key }
  }
  resolveGlobalExactContext(
    matItem,
    candidate,
    isKnown,
    pass.hasContextNonAttach,
    pass.skippedByContext,
    skipState,
    pass.state,
  )
  const { reserve } = globalExactRowReserve(candidate, knownEntry, skipState, pass, key)
  if (reserve > 0) {
    return { marked: false, deferredKey: key }
  }
  if (shouldSkipContextPart(skipState.ctxPartCounts, skipState.skipped, partKey)) {
    return { marked: false, deferredKey: undefined }
  }
  const head = liveHead(queue, partKey, true)
  if (head === undefined) {
    return { marked: false, deferredKey: undefined }
  }
  pass.mark(msgIndex, partIndex, key, partKey, head.bucket)
  recordGlobalExactPart(pass.globalExactPartsByMsg, msgIndex, partKey)
  return { marked: true, deferredKey: undefined }
}

const markRowGlobalExactAttachments = (
  msgIndex: number,
  matItem: Record<string, unknown>,
  content: readonly unknown[],
  candidate: ContextRowCandidate | undefined,
  knownEntry: KnownRowEntry | undefined,
  isKnown: boolean,
  pass: GlobalExactPassState,
): { readonly marked: boolean; readonly deferredKeys: Set<string> | undefined } => {
  let marked = false
  let deferredKeys: Set<string> | undefined
  const skipState = newGlobalExactSkipState()
  for (const [partIndex, part] of content.entries()) {
    if (!hasRemainingExact(pass.state)) {
      return { marked, deferredKeys }
    }
    const step = markRowGlobalExactPart(
      msgIndex,
      partIndex,
      part,
      matItem,
      candidate,
      knownEntry,
      isKnown,
      skipState,
      pass,
    )
    if (step.marked) {
      marked = true
    }
    if (step.deferredKey !== undefined) {
      deferredKeys ??= new Set()
      deferredKeys.add(step.deferredKey)
    }
  }
  return { marked, deferredKeys }
}

const markDeferredGlobalExactPart = (
  row: DeferredGlobalExactRow,
  partIndex: number,
  part: unknown,
  deferredState: DeferredRowState,
  skipState: GlobalExactSkipState,
  pass: GlobalExactPassState,
): boolean => {
  if (pass.isHandled(row.msgIndex, partIndex)) {
    return false
  }
  const key = imageKey(part)
  const partKey = imagePartKey(part)
  const { posInKey, remainingSamePart } = advanceDeferredPartCounts(deferredState, key, partKey)
  if (!isDeferredExactCandidate(deferredState, pass.state, key, partKey) || partKey === undefined) {
    return false
  }
  const queue = pass.byPart.get(partKey)
  if (queue === undefined) {
    return false
  }
  resolveGlobalExactContext(
    row.matItem,
    row.candidate,
    row.isKnown,
    pass.hasContextNonAttach,
    pass.skippedByContext,
    skipState,
    pass.state,
  )
  if (shouldSkipContextPart(skipState.ctxPartCounts, skipState.skipped, partKey)) {
    return false
  }
  const { reserve, bucket } = globalExactRowReserve(row.candidate, row.knownEntry, skipState, pass, key, row.msgIndex)
  if ((deferredState.unhandledByKey.get(key) ?? 0) <= reserve) {
    return false
  }
  if (
    shouldDeferLeadingExact(
      deferredState,
      row,
      bucket,
      key,
      partKey,
      reserve,
      pass.state,
      posInKey,
      remainingSamePart,
      pass.stats,
    )
  ) {
    return false
  }
  const head = liveHead(queue, partKey, true)
  if (head === undefined) {
    return false
  }
  pass.mark(row.msgIndex, partIndex, key, partKey, head.bucket)
  recordGlobalExactPart(pass.globalExactPartsByMsg, row.msgIndex, partKey)
  decrement(deferredState.unhandledByKey, key)
  return true
}

const markDeferredRowGlobalExactAttachments = (row: DeferredGlobalExactRow, pass: GlobalExactPassState): boolean => {
  let marked = false
  const deferredState = countDeferredRowState(row, pass.isHandled)
  const skipState = newGlobalExactSkipState()
  for (const [partIndex, part] of row.content.entries()) {
    if (!hasRemainingExact(pass.state)) {
      return marked
    }
    if (markDeferredGlobalExactPart(row, partIndex, part, deferredState, skipState, pass)) {
      marked = true
    }
  }
  commitDeferredPreviewReserves(row, pass, skipState, deferredState)
  return marked
}

const markDeferredGlobalExactRows = (
  deferredRows: readonly DeferredGlobalExactRow[],
  pass: GlobalExactPassState,
): boolean => {
  let marked = false
  for (const row of deferredRows) {
    if (!hasRemainingExact(pass.state)) {
      return marked
    }
    if (markDeferredRowGlobalExactAttachments(row, pass)) {
      marked = true
    }
  }
  return marked
}

const markGlobalExactAttachments = (
  returned: unknown,
  materialized: readonly unknown[],
  candidateByMsg: ReadonlyMap<number, ContextRowCandidate>,
  knownByMsg: ReadonlyMap<number, KnownRowEntry>,
  state: AttachmentState,
  identityBuckets: ReadonlySet<AttachmentBucket>,
  globalExactPartsByMsg: Map<number, Set<string>>,
  isHandled: IsHandled,
  mark: MarkAttachment,
  stats?: ProvenanceStats,
): boolean => {
  if (!hasRemainingExact(state) || identityBuckets.size === 0) {
    return false
  }
  const { byPart, byPartKeys } = buildIdentityExactIndex(identityBuckets)
  if (byPart.size === 0) {
    return false
  }
  const pass: GlobalExactPassState = {
    hasContextNonAttach: state.nonAttachmentPartsByContext.size > 0 || state.nonAttachmentByContext.size > 0,
    skippedByContext: new Map(),
    exactClaimedByContext: new Map(),
    reservedPreviewByContext: new Map(),
    preclaimedByRow: new Map(),
    byPart,
    byPartKeys,
    state,
    globalExactPartsByMsg,
    isHandled,
    mark,
    stats,
  }
  const deferredRows: DeferredGlobalExactRow[] = []
  let marked = false
  for (const [msgIndex, matItem] of materialized.entries()) {
    if (!hasRemainingExact(state)) {
      return marked
    }
    if (!isImageMessageRow(matItem)) {
      continue
    }
    const candidate = candidateByMsg.get(msgIndex)
    const knownEntry = knownByMsg.get(msgIndex)
    const origItem = ownValue(returned, msgIndex)
    const isKnown = Predicate.isObject(origItem) && state.knownMessages.has(originOf(origItem))
    const result = markRowGlobalExactAttachments(
      msgIndex,
      matItem,
      matItem.content,
      candidate,
      knownEntry,
      isKnown,
      pass,
    )
    if (result.marked) {
      marked = true
    }
    if (result.deferredKeys !== undefined) {
      deferredRows.push({
        msgIndex,
        matItem,
        content: matItem.content,
        candidate,
        knownEntry,
        isKnown,
        deferredKeys: result.deferredKeys,
      })
    }
  }
  return markDeferredGlobalExactRows(deferredRows, pass) || marked
}

const matchContextByPayload = (
  candidates: readonly ContextRowCandidate[],
  state: AttachmentState,
  globalExactPartsByMsg: ReadonlyMap<number, ReadonlySet<string>>,
  isHandled: IsHandled,
  mark: MarkAttachment,
  stats?: ProvenanceStats,
): { readonly candidate: ContextRowCandidate; readonly bucket: AttachmentBucket }[] => {
  const skippedByContext = new Map<string, Map<string, number>>()
  const matched: { readonly candidate: ContextRowCandidate; readonly bucket: AttachmentBucket }[] = []
  for (const candidate of candidates) {
    if (candidate.hasOwnBucket || (candidate.bucket !== undefined && candidate.bucket.total <= 0)) {
      continue
    }
    const ctxCounts = candidate.isKnown ? undefined : state.nonAttachmentByContext.get(candidate.contextKey)
    const ctxPartCounts = candidate.isKnown ? undefined : state.nonAttachmentPartsByContext.get(candidate.contextKey)
    const bucket =
      candidate.bucket ??
      pickContextBucket(candidate.content, candidate.byImage, candidate.msgIndex, isHandled, ctxCounts, false, stats)
    if (bucket === undefined || bucket.total <= 0) {
      continue
    }
    const skipped = sharedSkippedFor(skippedByContext, candidate.contextKey, ctxPartCounts)
    const payloadSkipPlan = buildPayloadSkipPlan(
      candidate.msgIndex,
      candidate.content,
      bucket,
      candidate.isKnown,
      false,
      state.remainingParts,
      globalExactPartsByMsg.get(candidate.msgIndex),
      isHandled,
      stats,
    )
    if (
      consumeBucketByPayload(
        candidate.msgIndex,
        candidate.content,
        bucket,
        state,
        isHandled,
        mark,
        ctxPartCounts,
        skipped,
        payloadSkipPlan,
      )
    ) {
      matched.push({ candidate, bucket })
    }
  }
  return matched
}

const retryAfterExactMatches = (
  returned: unknown,
  materialized: readonly unknown[],
  candidates: readonly ContextRowCandidate[],
  candidateByMsg: ReadonlyMap<number, ContextRowCandidate>,
  knownByMsg: ReadonlyMap<number, KnownRowEntry>,
  state: AttachmentState,
  identityBucketsByMsg: ReadonlyMap<number, ReadonlySet<AttachmentBucket>>,
  globalExactBuckets: ReadonlySet<AttachmentBucket>,
  globalExactPartsByMsg: Map<number, Set<string>>,
  isHandled: IsHandled,
  protectOnly: ProtectOnly,
  mark: MarkAttachment,
  stats?: ProvenanceStats,
) => {
  protectGlobalExactNonAttachments(returned, materialized, state, isHandled, protectOnly)
  const protectedIdentity = protectIdentityBucketPayloadNonAttachments(
    returned,
    materialized,
    state,
    identityBucketsByMsg,
    candidateByMsg,
    isHandled,
    protectOnly,
  )
  if (!protectedIdentity || state.remainingParts.size === 0 || state.remaining.size === 0) {
    return
  }
  const markedOverflow =
    candidates.length > 0 ? matchContextExactOverflow(candidates, state, isHandled, mark, stats) : false
  const markedGlobal = markGlobalExactAttachments(
    returned,
    materialized,
    candidateByMsg,
    knownByMsg,
    state,
    globalExactBuckets,
    globalExactPartsByMsg,
    isHandled,
    mark,
    stats,
  )
  if (markedOverflow || markedGlobal) {
    protectGlobalExactNonAttachments(returned, materialized, state, isHandled, protectOnly)
    protectIdentityBucketPayloadNonAttachments(
      returned,
      materialized,
      state,
      identityBucketsByMsg,
      candidateByMsg,
      isHandled,
      protectOnly,
    )
  }
}

const matchKnownRowsByPayload = (
  knownRows: KnownRowsState,
  state: AttachmentState,
  globalExactPartsByMsg: ReadonlyMap<number, ReadonlySet<string>>,
  isHandled: IsHandled,
  mark: MarkAttachment,
  stats?: ProvenanceStats,
): boolean => {
  let matchedAny = false
  for (const entry of knownRows.entries) {
    const { bucket } = entry
    if (bucket === undefined || bucket.total <= 0) {
      continue
    }
    const payloadSkipPlan = buildPayloadSkipPlan(
      entry.msgIndex,
      entry.content,
      bucket,
      true,
      true,
      state.remainingParts,
      globalExactPartsByMsg.get(entry.msgIndex),
      isHandled,
      stats,
    )
    if (
      consumeBucketByPayload(
        entry.msgIndex,
        entry.content,
        bucket,
        state,
        isHandled,
        mark,
        undefined,
        undefined,
        payloadSkipPlan,
      )
    ) {
      matchedAny = true
    }
  }
  return matchedAny
}

const canProtectKnownPayloadPart = (
  entry: KnownRowEntry,
  msgEntry: NonAttachmentMessageEntry,
  state: AttachmentState,
  key: string,
  partKey: string | undefined,
): boolean => {
  if ((msgEntry.counts.get(key) ?? 0) <= 0) {
    return false
  }
  if (entry.bucket !== undefined && (entry.bucket.counts.get(key) ?? 0) > 0) {
    return false
  }
  return partKey === undefined || (state.remainingParts.get(partKey) ?? 0) === 0
}

const protectKnownRowPayloadParts = (
  entry: KnownRowEntry,
  msgEntry: NonAttachmentMessageEntry,
  state: AttachmentState,
  isHandled: IsHandled,
  protectOnly: ProtectOnly,
  stats?: ProvenanceStats,
) => {
  for (const [partIndex, matPart] of entry.content.entries()) {
    if (msgEntry.counts.size === 0) {
      return
    }
    if (isHandled(entry.msgIndex, partIndex)) {
      continue
    }
    const key = imageKey(matPart)
    if (key === undefined) {
      continue
    }
    const partKey = imagePartKey(matPart)
    if (!canProtectKnownPayloadPart(entry, msgEntry, state, key, partKey)) {
      continue
    }
    debitNonAttachment(msgEntry, key, partKey, undefined, undefined, stats)
    protectOnly(entry.msgIndex, partIndex)
  }
}

const protectKnownRowsPayloadNonAttachments = (
  entries: readonly KnownRowEntry[],
  state: AttachmentState,
  isHandled: IsHandled,
  protectOnly: ProtectOnly,
  stats?: ProvenanceStats,
) => {
  for (const entry of entries) {
    const msgEntry = entry.row.nonAttach
    if (msgEntry !== undefined && msgEntry.counts.size > 0) {
      protectKnownRowPayloadParts(entry, msgEntry, state, isHandled, protectOnly, stats)
    }
  }
}

const splitPayloadCandidates = (
  candidates: readonly ContextRowCandidate[],
  knownByMsg: ReadonlyMap<number, KnownRowEntry>,
) => {
  const primaryCandidates: ContextRowCandidate[] = []
  const deferredKnownCandidates: ContextRowCandidate[] = []
  for (const candidate of candidates) {
    const knownNonAttach = candidate.isKnown ? knownByMsg.get(candidate.msgIndex)?.row.nonAttach : undefined
    if (
      candidate.isKnown &&
      !candidate.hasOwnBucket &&
      knownNonAttach !== undefined &&
      knownNonAttach.counts.size > 0
    ) {
      deferredKnownCandidates.push(candidate)
    } else {
      primaryCandidates.push(candidate)
    }
  }
  return { primaryCandidates, deferredKnownCandidates }
}

const runContextPayloadPhase = (
  returned: unknown,
  materialized: readonly unknown[],
  candidates: readonly ContextRowCandidate[],
  candidateByMsg: ReadonlyMap<number, ContextRowCandidate>,
  knownRows: KnownRowsState,
  state: AttachmentState,
  identityBucketsByMsg: ReadonlyMap<number, ReadonlySet<AttachmentBucket>>,
  globalExactPartsByMsg: ReadonlyMap<number, ReadonlySet<string>>,
  isHandled: IsHandled,
  protectOnly: ProtectOnly,
  mark: MarkAttachment,
  stats?: ProvenanceStats,
) => {
  const matchedKnown = matchKnownRowsByPayload(knownRows, state, globalExactPartsByMsg, isHandled, mark, stats)
  const { primaryCandidates, deferredKnownCandidates } = splitPayloadCandidates(candidates, knownRows.byMsg)
  const matchedPrimary =
    primaryCandidates.length > 0
      ? matchContextByPayload(primaryCandidates, state, globalExactPartsByMsg, isHandled, mark, stats)
      : []
  protectKnownRowsPayloadNonAttachments(knownRows.entries, state, isHandled, protectOnly, stats)
  const matchedDeferredKnown =
    deferredKnownCandidates.length > 0
      ? matchContextByPayload(deferredKnownCandidates, state, globalExactPartsByMsg, isHandled, mark, stats)
      : []
  if (identityBucketsByMsg.size > 0 && (matchedKnown || matchedPrimary.length > 0 || matchedDeferredKnown.length > 0)) {
    protectIdentityBucketPayloadNonAttachments(
      returned,
      materialized,
      state,
      identityBucketsByMsg,
      candidateByMsg,
      isHandled,
      protectOnly,
    )
  }
  for (const item of matchedPrimary) {
    protectBucketNonAttachments(item.candidate, item.bucket, state, isHandled, protectOnly, stats)
  }
  for (const msgEntry of knownRows.survivedNonAttach) {
    retireNonAttachments(msgEntry)
  }
}

const collectGlobalExactBuckets = (
  identityBuckets: ReadonlySet<AttachmentBucket>,
  knownRows: KnownRowsState,
  mixedBuckets: readonly AttachmentBucket[],
): Set<AttachmentBucket> => {
  const buckets = new Set<AttachmentBucket>()
  for (const bucket of identityBuckets) {
    buckets.add(bucket)
  }
  for (const entry of knownRows.entries) {
    if (entry.bucket !== undefined) {
      buckets.add(entry.bucket)
    }
  }
  for (const bucket of mixedBuckets) {
    buckets.add(bucket)
  }
  return buckets
}

const matchByMessageContext = (
  returned: unknown,
  materialized: readonly unknown[],
  state: AttachmentState,
  identityBucketsByMsg: ReadonlyMap<number, ReadonlySet<AttachmentBucket>>,
  knownRows: KnownRowsState,
  isHandled: IsHandled,
  protectOnly: ProtectOnly,
  mark: MarkAttachment,
  stats?: ProvenanceStats,
) => {
  const candidates =
    state.byContextAndImage.size === 0 ? [] : collectContextCandidates(returned, materialized, state, isHandled)
  const candidateByMsg = new Map<number, ContextRowCandidate>()
  for (const candidate of candidates) {
    candidateByMsg.set(candidate.msgIndex, candidate)
  }
  const identityBuckets = collectAllIdentityBuckets(identityBucketsByMsg)
  const globalExactBuckets = collectGlobalExactBuckets(identityBuckets, knownRows, state.mixedBuckets)
  if (candidates.length > 0) {
    matchContextExact(candidates, state, isHandled, mark, stats)
    protectContextExactNonAttachments(candidates, state, isHandled, protectOnly)
  }
  protectGlobalExactNonAttachments(returned, materialized, state, isHandled, protectOnly)
  protectMatchedBucketNonAttachments(
    returned,
    materialized,
    candidates,
    candidateByMsg,
    state,
    identityBucketsByMsg,
    identityBuckets,
    isHandled,
    protectOnly,
  )
  const markedOverflow =
    candidates.length > 0 ? matchContextExactOverflow(candidates, state, isHandled, mark, stats) : false
  const globalExactPartsByMsg = new Map<number, Set<string>>()
  const markedGlobal = markGlobalExactAttachments(
    returned,
    materialized,
    candidateByMsg,
    knownRows.byMsg,
    state,
    globalExactBuckets,
    globalExactPartsByMsg,
    isHandled,
    mark,
    stats,
  )
  if (markedOverflow || markedGlobal) {
    retryAfterExactMatches(
      returned,
      materialized,
      candidates,
      candidateByMsg,
      knownRows.byMsg,
      state,
      identityBucketsByMsg,
      globalExactBuckets,
      globalExactPartsByMsg,
      isHandled,
      protectOnly,
      mark,
      stats,
    )
  }
  runContextPayloadPhase(
    returned,
    materialized,
    candidates,
    candidateByMsg,
    knownRows,
    state,
    identityBucketsByMsg,
    globalExactPartsByMsg,
    isHandled,
    protectOnly,
    mark,
    stats,
  )
}

export interface CapturedProvenance {
  readonly elementSources: readonly unknown[] | undefined
  readonly arraySource: unknown
  readonly attachments: ReadonlySet<number> | undefined
}

const forEachAttachmentCandidate = (
  returned: unknown,
  materialized: readonly unknown[],
  visit: (msgIndex: number, partIndex: number, origPart: unknown, matPart: unknown) => void,
) => {
  for (const [msgIndex, matItem] of materialized.entries()) {
    if (
      !Predicate.isObject(matItem) ||
      (matItem.role !== "user" && matItem.role !== "tool") ||
      !Array.isArray(matItem.content)
    ) {
      continue
    }
    const origItem = ownValue(returned, msgIndex)
    const origContent = ownValue(origItem, "content")
    for (const [partIndex, matPart] of matItem.content.entries()) {
      const origPart = Array.isArray(origContent) ? ownValue(origContent, partIndex) : undefined
      visit(msgIndex, partIndex, origPart, matPart)
    }
  }
}

const addIndex = (slots: (Set<number> | undefined)[], msgIndex: number, partIndex: number) => {
  const existing = slots[msgIndex]
  if (existing === undefined) {
    slots[msgIndex] = new Set([partIndex])
  } else {
    existing.add(partIndex)
  }
}

interface RemainingRowCandidate {
  readonly msgIndex: number
  readonly content: readonly unknown[]
  readonly ctxCounts: Map<string, number> | undefined
  readonly ctxPartCounts: Map<string, number> | undefined
}

const protectExactRemainingNonAttachments = (
  candidate: RemainingRowCandidate,
  isHandled: IsHandled,
  protectOnly: ProtectOnly,
) => {
  const { ctxCounts, ctxPartCounts } = candidate
  if (ctxPartCounts === undefined || ctxPartCounts.size === 0 || ctxCounts === undefined || ctxCounts.size === 0) {
    return
  }
  for (const [partIndex, matPart] of candidate.content.entries()) {
    if (isHandled(candidate.msgIndex, partIndex)) {
      continue
    }
    const key = imageKey(matPart)
    const partKey = imagePartKey(matPart)
    if (
      key !== undefined &&
      partKey !== undefined &&
      (ctxCounts.get(key) ?? 0) > 0 &&
      (ctxPartCounts.get(partKey) ?? 0) > 0
    ) {
      decrement(ctxCounts, key)
      decrement(ctxPartCounts, partKey)
      protectOnly(candidate.msgIndex, partIndex)
    }
  }
}

const markExactRemainingAttachments = (
  candidate: RemainingRowCandidate,
  state: AttachmentState,
  isHandled: IsHandled,
  mark: MarkAttachment,
): boolean => {
  let marked = false
  for (const [partIndex, matPart] of candidate.content.entries()) {
    if (state.remainingParts.size === 0 || state.remaining.size === 0) {
      return marked
    }
    if (isHandled(candidate.msgIndex, partIndex)) {
      continue
    }
    const key = imageKey(matPart)
    const partKey = imagePartKey(matPart)
    if (
      key !== undefined &&
      partKey !== undefined &&
      (state.remaining.get(key) ?? 0) > 0 &&
      (state.remainingParts.get(partKey) ?? 0) > 0
    ) {
      const queue = state.byPart.get(partKey)
      const head = queue === undefined ? undefined : liveHead(queue, partKey, true)
      mark(candidate.msgIndex, partIndex, key, partKey, head?.bucket)
      marked = true
    }
  }
  return marked
}

const matchRemainingPartsByPayload = (
  candidate: RemainingRowCandidate,
  state: AttachmentState,
  isHandled: IsHandled,
  protectOnly: ProtectOnly,
  mark: MarkAttachment,
) => {
  const { ctxCounts } = candidate
  for (const [partIndex, matPart] of candidate.content.entries()) {
    if (isHandled(candidate.msgIndex, partIndex)) {
      continue
    }
    const key = imageKey(matPart)
    if (key === undefined) {
      continue
    }
    if (ctxCounts !== undefined && (ctxCounts.get(key) ?? 0) > 0) {
      decrement(ctxCounts, key)
      protectOnly(candidate.msgIndex, partIndex)
      continue
    }
    if ((state.remaining.get(key) ?? 0) > 0) {
      mark(candidate.msgIndex, partIndex, key, undefined)
    }
  }
}

const collectRemainingCandidates = (
  returned: unknown,
  materialized: readonly unknown[],
  state: AttachmentState,
  isHandled: IsHandled,
): RemainingRowCandidate[] => {
  const candidates: RemainingRowCandidate[] = []
  const hasContextNonAttach = state.nonAttachmentByContext.size > 0 || state.nonAttachmentPartsByContext.size > 0
  for (const [msgIndex, matItem] of materialized.entries()) {
    if (
      !Predicate.isObject(matItem) ||
      (matItem.role !== "user" && matItem.role !== "tool") ||
      !Array.isArray(matItem.content) ||
      !hasUnhandledImage(msgIndex, matItem.content, isHandled)
    ) {
      continue
    }
    const origItem = ownValue(returned, msgIndex)
    const isKnown = Predicate.isObject(origItem) && state.knownMessages.has(originOf(origItem))
    const contextKey = !isKnown && hasContextNonAttach ? messageContextKey(matItem) : ""
    candidates.push({
      msgIndex,
      content: matItem.content,
      ctxCounts: !isKnown && hasContextNonAttach ? state.nonAttachmentByContext.get(contextKey) : undefined,
      ctxPartCounts: !isKnown && hasContextNonAttach ? state.nonAttachmentPartsByContext.get(contextKey) : undefined,
    })
  }
  return candidates
}

const matchRemainingAttachments = (
  returned: unknown,
  materialized: readonly unknown[],
  state: AttachmentState,
  identityBucketsByMsg: ReadonlyMap<number, ReadonlySet<AttachmentBucket>>,
  isHandled: IsHandled,
  protectOnly: ProtectOnly,
  mark: MarkAttachment,
) => {
  const candidates = collectRemainingCandidates(returned, materialized, state, isHandled)
  if (candidates.length === 0) {
    return
  }
  if (state.nonAttachmentPartsByContext.size > 0) {
    for (const candidate of candidates) {
      protectExactRemainingNonAttachments(candidate, isHandled, protectOnly)
    }
  }
  let markedExact = false
  if (state.remainingParts.size > 0 && state.remaining.size > 0) {
    for (const candidate of candidates) {
      if (markExactRemainingAttachments(candidate, state, isHandled, mark)) {
        markedExact = true
      }
    }
  }
  if (markedExact) {
    protectGlobalExactNonAttachments(returned, materialized, state, isHandled, protectOnly)
    protectIdentityBucketPayloadNonAttachments(
      returned,
      materialized,
      state,
      identityBucketsByMsg,
      undefined,
      isHandled,
      protectOnly,
    )
  }
  for (const candidate of candidates) {
    matchRemainingPartsByPayload(candidate, state, isHandled, protectOnly, mark)
  }
}

const protectIdentityBucketExactNonAttachments = (
  returned: unknown,
  materialized: readonly unknown[],
  state: AttachmentState,
  identityBucketsByMsg: ReadonlyMap<number, ReadonlySet<AttachmentBucket>>,
  isHandled: IsHandled,
  protectOnly: ProtectOnly,
) => {
  if (identityBucketsByMsg.size === 0) {
    return
  }
  for (const [msgIndex, buckets] of identityBucketsByMsg) {
    const matItem = materialized[msgIndex]
    if (
      !Predicate.isObject(matItem) ||
      (matItem.role !== "user" && matItem.role !== "tool") ||
      !Array.isArray(matItem.content)
    ) {
      continue
    }
    const origItem = ownValue(returned, msgIndex)
    if (Predicate.isObject(origItem) && state.knownMessages.has(originOf(origItem))) {
      continue
    }
    protectRowBucketsExact(msgIndex, matItem.content, buckets, isHandled, protectOnly)
  }
}

const capturedAttachments = (
  returned: unknown,
  current: readonly RequestMessage[],
  materialized: readonly unknown[],
  stats?: ProvenanceStats,
) => {
  const state = buildAttachmentState(current)
  const attachmentsByMsg: (Set<number> | undefined)[] = materialized.map(() => undefined)
  const protectedByMsg: (Set<number> | undefined)[] = materialized.map(() => undefined)
  const isMarked = (msgIndex: number, partIndex: number) => attachmentsByMsg[msgIndex]?.has(partIndex) ?? false
  const isProtected = (msgIndex: number, partIndex: number) => protectedByMsg[msgIndex]?.has(partIndex) ?? false
  const isHandled: IsHandled = (msgIndex, partIndex) =>
    isMarked(msgIndex, partIndex) || isProtected(msgIndex, partIndex)
  const markOnly = (msgIndex: number, partIndex: number) => addIndex(attachmentsByMsg, msgIndex, partIndex)
  const protectOnly: ProtectOnly = (msgIndex, partIndex) => addIndex(protectedByMsg, msgIndex, partIndex)
  const mark: MarkAttachment = (msgIndex, partIndex, key, partKey, bucket, slotIndex) => {
    markOnly(msgIndex, partIndex)
    decrement(state.remaining, key)
    if (bucket !== undefined && key !== undefined && (bucket.counts.get(key) ?? 0) > 0) {
      const seq = bucket.attachSequences.get(key)
      const seqPartKey = seq === undefined ? undefined : consumeAttachSlot(seq, partKey, slotIndex)
      const ownedPartKey =
        seqPartKey ?? takeOwnedPartKey(bucket.partCountsByKey, bucket.partCursors, key, partKey, stats)
      decrement(bucket.counts, key)
      decrementOwnedPart(bucket.partCounts, bucket.partCountsByKey, key, ownedPartKey)
      decrement(state.remainingParts, ownedPartKey)
      bucket.total -= 1
      return
    }
    decrement(state.remainingParts, partKey)
  }
  const debitedParts = new WeakSet<object>()
  const identityBucketsByMsg = new Map<number, Set<AttachmentBucket>>()
  // Pass 1: preserve direct object identity on surviving stored attachments and debit their originating key/bucket once.
  forEachAttachmentCandidate(returned, materialized, (msgIndex, partIndex, origPart, matPart) => {
    if (!Predicate.isObject(origPart) || !attachmentParts.has(origPart)) {
      return
    }
    const partOrigin = partOriginOf(origPart)
    const meta = state.partMeta.get(partOrigin)
    if (debitedParts.has(partOrigin)) {
      markOnly(msgIndex, partIndex)
    } else {
      debitedParts.add(partOrigin)
      mark(
        msgIndex,
        partIndex,
        meta === undefined ? imageKey(matPart) : meta.key,
        meta === undefined ? undefined : meta.partKey,
        meta?.bucket,
        meta?.slotIndex,
      )
    }
    if (meta !== undefined && meta.bucket.nonAttach !== undefined) {
      let buckets = identityBucketsByMsg.get(msgIndex)
      if (buckets === undefined) {
        buckets = new Set()
        identityBucketsByMsg.set(msgIndex, buckets)
      }
      buckets.add(meta.bucket)
    }
  })
  // Pass 0.5: protect surviving non-attachment parts by direct identity and debit their originating message/context counts.
  const debitedNonAttach = new WeakSet<object>()
  forEachAttachmentCandidate(returned, materialized, (msgIndex, partIndex, origPart) => {
    if (isMarked(msgIndex, partIndex) || !Predicate.isObject(origPart)) {
      return
    }
    const partOrigin = partOriginOf(origPart)
    const meta = state.nonAttachmentParts.get(partOrigin)
    if (meta === undefined) {
      return
    }
    protectOnly(msgIndex, partIndex)
    if (meta.key !== undefined && !debitedNonAttach.has(partOrigin)) {
      debitedNonAttach.add(partOrigin)
      debitNonAttachment(
        state.rowByMessage.get(meta.msgOrigin)?.nonAttach,
        meta.key,
        meta.partKey,
        undefined,
        meta.slotIndex,
      )
    }
  })
  // Pass 1.1: prepare surviving known messages, protect exact non-attachments, and detach from cross-row context.
  const knownRows = prepareKnownMessageRows(returned, materialized, state, isHandled, protectOnly)
  // Pass 1.15: reserve exact non-attachment previews paired with identity-matched attachments on cloned/new rows.
  protectIdentityBucketExactNonAttachments(returned, materialized, state, identityBucketsByMsg, isHandled, protectOnly)
  // Pass 1.25: match exact attachments on surviving message objects before falling back to cloned/context passes.
  matchByMessageIdentityExact(knownRows, state, isHandled, mark)
  // Pass 1.35: match exact deep-cloned rows with identical part order before multiset row fallback.
  matchByOrderedRow(returned, materialized, state, isHandled, protectOnly, mark)
  // Pass 1.4: match exact deep-cloned rows by caption + complete image multiset before falling back to partial context.
  matchByExactRow(returned, materialized, state, isHandled, protectOnly, mark)
  // Pass 1.5: match known/cloned stored messages across exact, global, and payload passes with shared preview accounting.
  matchByMessageContext(
    returned,
    materialized,
    state,
    identityBucketsByMsg,
    knownRows,
    isHandled,
    protectOnly,
    mark,
    stats,
  )
  // Pass 2: match copied attachment parts by exact canonical part first, then payload fallback.
  matchRemainingAttachments(returned, materialized, state, identityBucketsByMsg, isHandled, protectOnly, mark)
  return attachmentsByMsg
}

const capturedReasoning = (origItem: unknown, matItem: unknown, index: DetailsIndex) => {
  if (!Predicate.isObject(matItem) || matItem.role !== "assistant" || !Array.isArray(matItem.reasoning_details)) {
    return { elementSources: undefined, arraySource: undefined }
  }
  const origDetails = ownValue(origItem, "reasoning_details")
  if (matItem.reasoning_details.length === 0) {
    if (Predicate.isObject(origDetails) && detailSources.has(origDetails)) {
      return { elementSources: undefined, arraySource: detailSources.get(origDetails) }
    }
    const byMsg = Predicate.isObject(origItem) ? index.emptyByMessage.get(originOf(origItem)) : undefined
    return { elementSources: undefined, arraySource: byMsg === UNTRACKED ? undefined : byMsg }
  }
  const elementSources = matItem.reasoning_details.map((matEl, elIndex) => {
    if (!Predicate.isObject(matEl)) {
      return undefined
    }
    const origEl = Array.isArray(origDetails) ? ownValue(origDetails, elIndex) : undefined
    if (Predicate.isObject(origEl) && detailSources.has(origEl)) {
      return detailSources.get(origEl)
    }
    const signature = detailsSignature(matEl)
    if (signature === undefined) {
      return undefined
    }
    const byMsg = Predicate.isObject(origItem) ? index.byMessage.get(originOf(origItem))?.get(signature) : undefined
    if (byMsg !== undefined) {
      return byMsg === UNTRACKED ? undefined : byMsg
    }
    const bySig = index.byElement.get(signature)
    return bySig === UNTRACKED ? undefined : bySig
  })
  return { elementSources, arraySource: undefined }
}

export const captureHistoryProvenance = (
  returned: unknown,
  current: readonly RequestMessage[],
  materialized?: readonly unknown[],
  stats?: ProvenanceStats,
): CapturedProvenance[] | undefined => {
  const mat = materialized ?? (Array.isArray(returned) ? returned : undefined)
  if (mat === undefined) {
    return undefined
  }
  const index = currentDetailsIndex(current)
  const attachmentsByMsg = capturedAttachments(returned, current, mat, stats)
  return mat.map((matItem, msgIndex): CapturedProvenance => ({
    ...capturedReasoning(ownValue(returned, msgIndex), matItem, index),
    attachments: attachmentsByMsg[msgIndex],
  }))
}

export const restoreHistoryProvenance = (
  cloned: RequestMessage[],
  provenance: readonly CapturedProvenance[],
): RequestMessage[] => {
  for (const [index, message] of cloned.entries()) {
    const entry = provenance[index]
    if (entry === undefined) {
      continue
    }
    if (message.role === "assistant" && Array.isArray(message.reasoning_details)) {
      if (message.reasoning_details.length === 0 && entry.arraySource !== undefined) {
        detailSources.set(message.reasoning_details, entry.arraySource)
      } else if (entry.elementSources !== undefined) {
        for (const [elIndex, el] of message.reasoning_details.entries()) {
          const source = entry.elementSources[elIndex]
          if (source !== undefined && Predicate.isObject(el)) {
            detailSources.set(el, source)
          }
        }
      }
    }
    if (
      (message.role === "user" || message.role === "tool") &&
      Array.isArray(message.content) &&
      entry.attachments !== undefined
    ) {
      for (const partIndex of entry.attachments) {
        const part = message.content[partIndex]
        if (Predicate.isObject(part)) {
          attachmentParts.add(part)
        }
      }
    }
  }
  return cloned
}

export const carryFromLLM = (from: RequestMessage, to: AssembledMessage): AssembledMessage => {
  if (
    from.role === "assistant" &&
    to.role === "assistant" &&
    from.reasoning_details !== undefined &&
    to.reasoningDetails !== undefined
  ) {
    carryDetailSource(from.reasoning_details, to.reasoningDetails)
  }
  return to
}

const filterLiftedParts = (parts: readonly ContentPart[]): ContentPart[] => {
  const sections: { label?: ContentPart; items: ContentPart[] }[] = []
  let current: { label?: ContentPart; items: ContentPart[] } = { items: [] }
  for (const part of parts) {
    if (liftedLabels.has(part)) {
      if (current.label !== undefined || current.items.length > 0) {
        sections.push(current)
      }
      current = { label: part, items: [] }
      continue
    }
    if (!attachmentParts.has(part)) {
      current.items.push(part)
    }
  }
  if (current.label !== undefined || current.items.length > 0) {
    sections.push(current)
  }
  const kept: ContentPart[] = []
  for (const section of sections) {
    if (section.items.length === 0) {
      continue
    }
    if (section.label !== undefined) {
      kept.push(section.label)
    }
    for (const item of section.items) {
      kept.push(item)
    }
  }
  return kept
}

const withoutAttachmentImages = (message: ProviderMessage & { readonly role: "user" }): ProviderMessage => {
  if (typeof message.content === "string" || !someIndex(message.content, (part) => attachmentParts.has(part))) {
    return message
  }
  const parts = message.content.filter((part) => !attachmentParts.has(part))
  if (parts.length === 0) {
    return { ...message, content: "" }
  }
  const [only] = parts
  return { ...message, content: parts.length === 1 && only?.type === "text" ? only.text : parts }
}

export const projectMessages = (messages: readonly ProviderMessage[], model: Model): ProviderMessage[] => {
  const keepImages = imageCapable(model)
  return messages.flatMap((message): ProviderMessage[] => {
    if (message.role === "assistant") {
      const source = message.reasoningDetails ? sourceOfDetails(message.reasoningDetails) : undefined
      if (source !== undefined && !sameSource(source, model)) {
        const { reasoningDetails: _, ...rest } = message
        return [rest]
      }
      return [message]
    }
    if (message.role !== "user" || keepImages || typeof message.content === "string") {
      return [message]
    }
    if (liftedUserMessages.has(message)) {
      const remaining = filterLiftedParts(message.content)
      return remaining.length === 0 ? [] : [{ ...message, content: remaining }]
    }
    return [withoutAttachmentImages(message)]
  })
}
