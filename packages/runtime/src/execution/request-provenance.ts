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

const currentDetailsIndex = (current: readonly RequestMessage[]) => {
  const byElement = new Map<string, unknown>()
  for (const message of current) {
    if (message.role !== "assistant" || !Array.isArray(message.reasoning_details)) {
      continue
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
      if (!byElement.has(signature)) {
        byElement.set(signature, source)
      } else if (sourceKey(byElement.get(signature)) !== sourceKey(source)) {
        byElement.set(signature, AMBIGUOUS)
      }
    }
  }
  return byElement
}

interface AttachmentBucket {
  readonly contextKey: string
  readonly counts: Map<string, number>
  total: number
}

interface BucketQueue {
  readonly items: AttachmentBucket[]
  head: number
}

interface AttachmentState {
  readonly remaining: Map<string, number>
  readonly byContextAndImage: Map<string, Map<string, BucketQueue>>
  readonly partBucket: WeakMap<object, AttachmentBucket>
  readonly messageBucket: WeakMap<object, AttachmentBucket>
}

const decrement = (counts: Map<string, number>, key: string | undefined) => {
  if (key === undefined) {
    return
  }
  const count = counts.get(key) ?? 0
  if (count > 0) {
    counts.set(key, count - 1)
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

const indexBucket = (byContextAndImage: Map<string, Map<string, BucketQueue>>, bucket: AttachmentBucket) => {
  let byImage = byContextAndImage.get(bucket.contextKey)
  if (byImage === undefined) {
    byImage = new Map()
    byContextAndImage.set(bucket.contextKey, byImage)
  }
  for (const key of bucket.counts.keys()) {
    let queue = byImage.get(key)
    if (queue === undefined) {
      queue = { items: [], head: 0 }
      byImage.set(key, queue)
    }
    queue.items.push(bucket)
  }
}

const buildAttachmentState = (current: readonly RequestMessage[]): AttachmentState => {
  const remaining = new Map<string, number>()
  const byContextAndImage = new Map<string, Map<string, BucketQueue>>()
  const partBucket = new WeakMap<object, AttachmentBucket>()
  const messageBucket = new WeakMap<object, AttachmentBucket>()
  for (const message of current) {
    if ((message.role !== "user" && message.role !== "tool") || !Array.isArray(message.content)) {
      continue
    }
    const counts = new Map<string, number>()
    let total = 0
    const bucket: AttachmentBucket = { contextKey: messageContextKey(message), counts, total: 0 }
    for (const part of message.content) {
      if (!Predicate.isObject(part) || !attachmentParts.has(part)) {
        continue
      }
      partBucket.set(partOriginOf(part), bucket)
      const key = imageKey(part)
      if (key !== undefined) {
        counts.set(key, (counts.get(key) ?? 0) + 1)
        remaining.set(key, (remaining.get(key) ?? 0) + 1)
        total += 1
      }
    }
    if (total > 0) {
      bucket.total = total
      indexBucket(byContextAndImage, bucket)
      messageBucket.set(originOf(message), bucket)
    }
  }
  return { remaining, byContextAndImage, partBucket, messageBucket }
}

const nextBucket = (queue: BucketQueue, key: string) => {
  while (queue.head < queue.items.length) {
    const candidate = queue.items[queue.head]
    if (candidate !== undefined && candidate.total > 0 && (candidate.counts.get(key) ?? 0) > 0) {
      return candidate
    }
    queue.head += 1
  }
  return undefined
}

const pickContextBucket = (
  content: readonly unknown[],
  byImage: ReadonlyMap<string, BucketQueue>,
  msgIndex: number,
  isMarked: (msgIndex: number, partIndex: number) => boolean,
) => {
  for (const [partIndex, part] of content.entries()) {
    if (isMarked(msgIndex, partIndex)) {
      continue
    }
    const key = imageKey(part)
    const queue = key === undefined ? undefined : byImage.get(key)
    if (key === undefined || queue === undefined) {
      continue
    }
    const bucket = nextBucket(queue, key)
    if (bucket !== undefined) {
      return bucket
    }
  }
  return undefined
}

const consumeBucket = (
  msgIndex: number,
  content: readonly unknown[],
  bucket: AttachmentBucket,
  remaining: ReadonlyMap<string, number>,
  isMarked: (msgIndex: number, partIndex: number) => boolean,
  mark: (msgIndex: number, partIndex: number, key: string | undefined, bucket?: AttachmentBucket) => void,
) => {
  for (const [partIndex, part] of content.entries()) {
    if (isMarked(msgIndex, partIndex)) {
      continue
    }
    const key = imageKey(part)
    if (key !== undefined && (remaining.get(key) ?? 0) > 0 && (bucket.counts.get(key) ?? 0) > 0) {
      mark(msgIndex, partIndex, key, bucket)
    }
  }
}

const materializedContent = (matItem: unknown, fallback: readonly unknown[]) =>
  Predicate.isObject(matItem) && Array.isArray(matItem.content) ? matItem.content : fallback

const matchByMessageIdentity = (
  returned: readonly unknown[],
  materialized: readonly unknown[],
  state: AttachmentState,
  isMarked: (msgIndex: number, partIndex: number) => boolean,
  mark: (msgIndex: number, partIndex: number, key: string | undefined, bucket?: AttachmentBucket) => void,
) => {
  for (const [msgIndex, item] of returned.entries()) {
    if (!Predicate.isObject(item) || !Array.isArray(item.content)) {
      continue
    }
    const bucket = state.messageBucket.get(originOf(item))
    if (bucket !== undefined && bucket.total > 0) {
      consumeBucket(
        msgIndex,
        materializedContent(materialized[msgIndex], item.content),
        bucket,
        state.remaining,
        isMarked,
        mark,
      )
    }
  }
}

const matchByMessageContext = (
  returned: readonly unknown[],
  materialized: readonly unknown[],
  state: AttachmentState,
  isMarked: (msgIndex: number, partIndex: number) => boolean,
  mark: (msgIndex: number, partIndex: number, key: string | undefined, bucket?: AttachmentBucket) => void,
) => {
  for (const [msgIndex, item] of returned.entries()) {
    if (!Predicate.isObject(item) || (item.role !== "user" && item.role !== "tool") || !Array.isArray(item.content)) {
      continue
    }
    if (state.messageBucket.has(originOf(item))) {
      continue
    }
    const rawMat = materialized[msgIndex]
    const matItem = Predicate.isObject(rawMat) ? rawMat : item
    const byImage = state.byContextAndImage.get(messageContextKey(matItem))
    if (byImage === undefined) {
      continue
    }
    const content = materializedContent(rawMat, item.content)
    const bucket = pickContextBucket(content, byImage, msgIndex, isMarked)
    if (bucket !== undefined) {
      consumeBucket(msgIndex, content, bucket, state.remaining, isMarked, mark)
    }
  }
}

export interface CapturedProvenance {
  readonly elementSources: readonly unknown[] | undefined
  readonly arraySource: unknown
  readonly attachments: ReadonlySet<number> | undefined
}

const forEachAttachmentCandidate = (
  returned: readonly unknown[],
  materialized: readonly unknown[],
  visit: (msgIndex: number, partIndex: number, origPart: unknown, matPart: unknown) => void,
) => {
  for (const [msgIndex, item] of returned.entries()) {
    if (!Predicate.isObject(item) || (item.role !== "user" && item.role !== "tool") || !Array.isArray(item.content)) {
      continue
    }
    const matParts = materializedContent(materialized[msgIndex], item.content)
    for (const [partIndex, part] of item.content.entries()) {
      visit(msgIndex, partIndex, part, matParts[partIndex])
    }
  }
}

const capturedAttachments = (
  returned: readonly unknown[],
  current: readonly RequestMessage[],
  materialized: readonly unknown[],
) => {
  const state = buildAttachmentState(current)
  const attachmentsByMsg: (Set<number> | undefined)[] = returned.map(() => undefined)
  const isMarked = (msgIndex: number, partIndex: number) => attachmentsByMsg[msgIndex]?.has(partIndex) ?? false
  const mark = (msgIndex: number, partIndex: number, key: string | undefined, bucket?: AttachmentBucket) => {
    const existing = attachmentsByMsg[msgIndex]
    if (existing === undefined) {
      attachmentsByMsg[msgIndex] = new Set([partIndex])
    } else {
      existing.add(partIndex)
    }
    decrement(state.remaining, key)
    if (bucket !== undefined && key !== undefined && (bucket.counts.get(key) ?? 0) > 0) {
      decrement(bucket.counts, key)
      bucket.total -= 1
    }
  }
  // Pass 1: preserve direct object identity on surviving stored attachments and debit their originating buckets.
  forEachAttachmentCandidate(returned, materialized, (msgIndex, partIndex, origPart, matPart) => {
    if (Predicate.isObject(origPart) && attachmentParts.has(origPart)) {
      mark(msgIndex, partIndex, imageKey(matPart), state.partBucket.get(partOriginOf(origPart)))
    }
  })
  // Pass 1.25: match surviving message objects before falling back to cloned context.
  matchByMessageIdentity(returned, materialized, state, isMarked, mark)
  // Pass 1.5: match cloned stored messages by role, tool link, and non-image content before global fallback.
  matchByMessageContext(returned, materialized, state, isMarked, mark)
  // Pass 2: match copied attachment parts by image payload up to the remaining stored multiset count.
  forEachAttachmentCandidate(returned, materialized, (msgIndex, partIndex, _origPart, matPart) => {
    if (isMarked(msgIndex, partIndex)) {
      return
    }
    const key = imageKey(matPart)
    if (key !== undefined && (state.remaining.get(key) ?? 0) > 0) {
      mark(msgIndex, partIndex, key)
    }
  })
  return attachmentsByMsg
}

const capturedReasoning = (item: unknown, matItem: unknown, byElement: ReadonlyMap<string, unknown>) => {
  if (!Predicate.isObject(item) || item.role !== "assistant" || !Array.isArray(item.reasoning_details)) {
    return { elementSources: undefined, arraySource: undefined }
  }
  if (item.reasoning_details.length === 0) {
    return { elementSources: undefined, arraySource: detailSources.get(item.reasoning_details) }
  }
  const matDetails =
    Predicate.isObject(matItem) && Array.isArray(matItem.reasoning_details) ? matItem.reasoning_details : undefined
  const elementSources = item.reasoning_details.map((el, elIndex) => {
    if (!Predicate.isObject(el)) {
      return undefined
    }
    if (detailSources.has(el)) {
      return detailSources.get(el)
    }
    const matEl = matDetails === undefined ? el : matDetails[elIndex]
    const signature = detailsSignature(matEl)
    const bySig = signature === undefined ? undefined : byElement.get(signature)
    return bySig === UNTRACKED ? undefined : bySig
  })
  return { elementSources, arraySource: undefined }
}

export const captureHistoryProvenance = (
  returned: unknown,
  current: readonly RequestMessage[],
  materialized?: readonly unknown[],
): CapturedProvenance[] | undefined => {
  if (!Array.isArray(returned)) {
    return undefined
  }
  const mat = materialized ?? returned
  const byElement = currentDetailsIndex(current)
  const attachmentsByMsg = capturedAttachments(returned, current, mat)
  return returned.map((item, index): CapturedProvenance => ({
    ...capturedReasoning(item, mat[index], byElement),
    attachments: attachmentsByMsg[index],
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
