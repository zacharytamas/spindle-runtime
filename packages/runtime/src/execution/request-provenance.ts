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

// Rule 7: WeakMap/WeakSet provenance carried across hook clones and redaction, with an exact-key fallback for clones.
const AMBIGUOUS = Symbol("ambiguous reasoning source")
const UNTRACKED = Symbol("untracked reasoning source")
const detailSources = new WeakMap<object, unknown>()
const attachmentParts = new WeakSet<object>()
const liftedUserMessages = new WeakSet<object>()
const liftedLabels = new WeakSet<object>()
const clonedMessages = new WeakMap<object, object>()
const originOf = (item: object): object => clonedMessages.get(item) ?? item
const clonedParts = new WeakMap<object, object>()
const partOriginOf = (part: object): object => clonedParts.get(part) ?? part

const ownValue = (target: unknown, key: string | number): unknown => {
  if (typeof target !== "object" || target === null) {
    return undefined
  }
  const desc = Object.getOwnPropertyDescriptor(target, key)
  return desc !== undefined && "value" in desc ? desc.value : undefined
}

const setReasoningElements = (details: object, source: unknown) => {
  if (!Array.isArray(details) || details.length === 0) {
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

export const carryDetailSource = <A extends object | undefined>(from: object | undefined, to: A): A => {
  if (from === undefined || to === undefined) {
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

const markIn = <A extends object>(set: WeakSet<object>, item: A): A => {
  set.add(item)
  return item
}

const carryIn = <A extends object>(set: WeakSet<object>, from: object, to: A): A => {
  if (set.has(from)) {
    set.add(to)
  }
  return to
}

export const markAttachmentPart = <A extends object>(part: A): A => markIn(attachmentParts, part)
export const carryAttachmentPart = <A extends object>(from: object, to: A): A => carryIn(attachmentParts, from, to)
export const markLiftedMessage = <A extends object>(message: A): A => markIn(liftedUserMessages, message)
export const carryLiftedMessage = <A extends object>(from: object, to: A): A => carryIn(liftedUserMessages, from, to)
export const markLiftedLabel = <A extends object>(part: A): A => markIn(liftedLabels, part)
export const carryLiftedLabel = <A extends object>(from: object, to: A): A => carryIn(liftedLabels, from, to)

const sourceKey = (source: unknown): string => {
  if (source === AMBIGUOUS) {
    return "__AMBIGUOUS__"
  }
  if (source === UNTRACKED) {
    return "__UNTRACKED__"
  }
  try {
    return Predicate.isObject(source) ? JSON.stringify([source.definition ?? null, source.model ?? null]) : ""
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

const detailsSignature = (details: unknown): string | undefined => {
  if (!Predicate.isObject(details)) {
    return undefined
  }
  try {
    return JSON.stringify(
      [details.type, details.id, details.text, details.data, details.format].map((v) =>
        typeof v === "string" ? v : null,
      ),
    )
  } catch {
    return undefined
  }
}

const originContentParts = (content: unknown): readonly unknown[] | undefined => {
  if (Array.isArray(content)) {
    return content
  }
  return Predicate.isObject(content) && "parts" in content && Array.isArray(content.parts) ? content.parts : undefined
}

const carryContentParts = (fromParts: readonly unknown[] | undefined, toParts: unknown, trackOrigin: boolean) => {
  if (fromParts === undefined || !Array.isArray(toParts)) {
    return
  }
  for (const [index, part] of fromParts.entries()) {
    const target = toParts[index]
    if (Predicate.isObject(part) && Predicate.isObject(target)) {
      carryAttachmentPart(part, target)
      if (trackOrigin) {
        clonedParts.set(target, partOriginOf(part))
      }
    }
  }
}

export const tagLLMMessage = (from: AssembledMessage, to: RequestMessage): RequestMessage => {
  if (from.role === "assistant" && to.role === "assistant") {
    carryDetailSource(from.reasoningDetails, to.reasoning_details)
  }
  carryContentParts(Array.isArray(to.content) ? originContentParts(from.content) : undefined, to.content, false)
  return to
}

export const cloneHistoryWithProvenance = (messages: readonly RequestMessage[]): RequestMessage[] => {
  const cloned = structuredClone(messages) as RequestMessage[]
  for (const [index, source] of messages.entries()) {
    const target = cloned[index]
    if (target === undefined) {
      continue
    }
    clonedMessages.set(target, originOf(source))
    if (source.role === "assistant" && target.role === "assistant") {
      carryDetailSource(source.reasoning_details, target.reasoning_details)
    }
    if ((source.role === "user" || source.role === "tool") && Array.isArray(source.content)) {
      carryContentParts(source.content, target.content, true)
    }
  }
  return cloned
}

const hasImageParts = (
  item: unknown,
): item is { readonly role: "user" | "tool"; readonly content: readonly unknown[] } =>
  Predicate.isObject(item) && (item.role === "user" || item.role === "tool") && Array.isArray(item.content)

const imagePartKey = (part: unknown): string | undefined => {
  if (!Predicate.isObject(part)) {
    return undefined
  }
  if (part.type === "image" && typeof part.mediaType === "string" && typeof part.data === "string") {
    const detail = typeof part.detail === "string" ? part.detail : null
    return JSON.stringify(["image", part.mediaType, part.data, detail])
  }
  if (part.type === "image_url" && Predicate.isObject(part.image_url) && typeof part.image_url.url === "string") {
    const detail = typeof part.image_url.detail === "string" ? part.image_url.detail : null
    return JSON.stringify(["image_url", part.image_url.url, detail])
  }
  return undefined
}

const debitKey = (remaining: Map<string, number>, key: string | undefined): boolean => {
  if (key === undefined) {
    return false
  }
  const count = remaining.get(key) ?? 0
  if (count <= 0) {
    return false
  }
  if (count === 1) {
    remaining.delete(key)
  } else {
    remaining.set(key, count - 1)
  }
  return true
}

const indexCurrentAttachments = (current: readonly RequestMessage[]) => {
  const remaining = new Map<string, number>()
  const origKeyByPart = new WeakMap<object, string>()
  for (const message of current) {
    if (!hasImageParts(message)) {
      continue
    }
    for (const part of message.content) {
      if (!Predicate.isObject(part) || !attachmentParts.has(part)) {
        continue
      }
      const key = imagePartKey(part)
      if (key !== undefined) {
        remaining.set(key, (remaining.get(key) ?? 0) + 1)
        origKeyByPart.set(partOriginOf(part), key)
      }
    }
  }
  return { remaining, origKeyByPart }
}

const markAttachmentIndex = (byMsg: (Set<number> | undefined)[], msgIndex: number, partIndex: number) => {
  let set = byMsg[msgIndex]
  if (set === undefined) {
    set = new Set()
    byMsg[msgIndex] = set
  }
  set.add(partIndex)
}

const matchIdentityRow = (
  origContent: unknown,
  matLength: number,
  msgIndex: number,
  byMsg: (Set<number> | undefined)[],
  remaining: Map<string, number>,
  origKeyByPart: WeakMap<object, string>,
) => {
  if (!Array.isArray(origContent)) {
    return
  }
  const limit = Math.min(origContent.length, matLength)
  for (let partIndex = 0; partIndex < limit; partIndex += 1) {
    const origPart = ownValue(origContent, partIndex)
    if (Predicate.isObject(origPart) && attachmentParts.has(origPart)) {
      markAttachmentIndex(byMsg, msgIndex, partIndex)
      debitKey(remaining, origKeyByPart.get(partOriginOf(origPart)))
    }
  }
}

const matchIdentityAttachments = (
  returned: unknown,
  materialized: readonly unknown[],
  byMsg: (Set<number> | undefined)[],
  remaining: Map<string, number>,
  origKeyByPart: WeakMap<object, string>,
) => {
  for (const [msgIndex, matItem] of materialized.entries()) {
    if (!hasImageParts(matItem)) {
      continue
    }
    matchIdentityRow(
      ownValue(ownValue(returned, msgIndex), "content"),
      matItem.content.length,
      msgIndex,
      byMsg,
      remaining,
      origKeyByPart,
    )
  }
}

const matchClonedRow = (
  content: readonly unknown[],
  msgIndex: number,
  byMsg: (Set<number> | undefined)[],
  remaining: Map<string, number>,
) => {
  const marked = byMsg[msgIndex]
  for (const [partIndex, matPart] of content.entries()) {
    if (!marked?.has(partIndex) && debitKey(remaining, imagePartKey(matPart))) {
      markAttachmentIndex(byMsg, msgIndex, partIndex)
      if (remaining.size === 0) {
        return
      }
    }
  }
}

const matchClonedAttachments = (
  materialized: readonly unknown[],
  byMsg: (Set<number> | undefined)[],
  remaining: Map<string, number>,
) => {
  for (const [msgIndex, matItem] of materialized.entries()) {
    if (remaining.size === 0) {
      return
    }
    if (hasImageParts(matItem)) {
      matchClonedRow(matItem.content, msgIndex, byMsg, remaining)
    }
  }
}

const captureAttachments = (
  returned: unknown,
  current: readonly RequestMessage[],
  materialized: readonly unknown[],
): (ReadonlySet<number> | undefined)[] => {
  const { remaining, origKeyByPart } = indexCurrentAttachments(current)
  const byMsg: (Set<number> | undefined)[] = Array.from({ length: materialized.length }, () => undefined)
  matchIdentityAttachments(returned, materialized, byMsg, remaining, origKeyByPart)
  if (remaining.size > 0) {
    matchClonedAttachments(materialized, byMsg, remaining)
  }
  return byMsg
}

interface DetailsIndex {
  readonly byMessage: WeakMap<object, Map<string, unknown>>
  readonly emptyByMessage: WeakMap<object, unknown>
  readonly emptyByRow: ReadonlyMap<string, unknown>
  readonly byElement: ReadonlyMap<string, unknown>
}

const assistantRowSignature = (item: Record<string, unknown>): string | undefined => {
  try {
    return JSON.stringify([item.content ?? null, item.tool_calls ?? null, item.reasoning_content ?? null])
  } catch {
    return undefined
  }
}

const recordSource = <K>(
  store: {
    readonly has: (k: K) => boolean
    readonly get: (k: K) => unknown
    readonly set: (k: K, v: unknown) => unknown
  },
  key: K,
  source: unknown,
) => {
  if (!store.has(key)) {
    store.set(key, source)
  } else if (sourceKey(store.get(key)) !== sourceKey(source)) {
    store.set(key, AMBIGUOUS)
  }
}

const indexEmptyDetails = (
  emptyByMessage: WeakMap<object, unknown>,
  emptyByRow: Map<string, unknown>,
  msgOrigin: object,
  message: RequestMessage,
  details: readonly unknown[],
) => {
  const source = detailSources.has(details) ? detailSources.get(details) : UNTRACKED
  recordSource(emptyByMessage, msgOrigin, source)
  const rowSignature = assistantRowSignature(message)
  if (rowSignature !== undefined) {
    recordSource(emptyByRow, rowSignature, source)
  }
}

const indexDetailElements = (
  byMessage: WeakMap<object, Map<string, unknown>>,
  byElement: Map<string, unknown>,
  msgOrigin: object,
  details: readonly unknown[],
) => {
  let msgMap = byMessage.get(msgOrigin)
  if (msgMap === undefined) {
    msgMap = new Map()
    byMessage.set(msgOrigin, msgMap)
  }
  for (const item of details) {
    const signature = Predicate.isObject(item) ? detailsSignature(item) : undefined
    if (signature !== undefined) {
      const source = Predicate.isObject(item) && detailSources.has(item) ? detailSources.get(item) : UNTRACKED
      recordSource(msgMap, signature, source)
      recordSource(byElement, signature, source)
    }
  }
}

const currentDetailsIndex = (current: readonly RequestMessage[]): DetailsIndex => {
  const byMessage = new WeakMap<object, Map<string, unknown>>()
  const emptyByMessage = new WeakMap<object, unknown>()
  const emptyByRow = new Map<string, unknown>()
  const byElement = new Map<string, unknown>()
  for (const message of current) {
    if (message.role !== "assistant" || !Array.isArray(message.reasoning_details)) {
      continue
    }
    const msgOrigin = originOf(message)
    if (message.reasoning_details.length === 0) {
      indexEmptyDetails(emptyByMessage, emptyByRow, msgOrigin, message, message.reasoning_details)
    } else {
      indexDetailElements(byMessage, byElement, msgOrigin, message.reasoning_details)
    }
  }
  return { byMessage, emptyByMessage, emptyByRow, byElement }
}

export interface CapturedProvenance {
  readonly elementSources: readonly unknown[] | undefined
  readonly arraySource: unknown
  readonly attachments: ReadonlySet<number> | undefined
}

const capturedEmptyReasoning = (
  origItem: unknown,
  origDetails: unknown,
  matItem: Record<string, unknown>,
  index: DetailsIndex,
): unknown => {
  if (Array.isArray(origDetails) && detailSources.has(origDetails)) {
    return detailSources.get(origDetails)
  }
  const byMsg = Predicate.isObject(origItem) ? index.emptyByMessage.get(originOf(origItem)) : undefined
  if (byMsg !== undefined) {
    return byMsg === UNTRACKED ? undefined : byMsg
  }
  const rowSignature = assistantRowSignature(matItem)
  const byRow = rowSignature === undefined ? undefined : index.emptyByRow.get(rowSignature)
  return byRow === UNTRACKED ? undefined : byRow
}

const capturedReasoning = (origItem: unknown, matItem: unknown, index: DetailsIndex) => {
  if (!Predicate.isObject(matItem) || matItem.role !== "assistant" || !Array.isArray(matItem.reasoning_details)) {
    return { elementSources: undefined, arraySource: undefined }
  }
  const origDetails = ownValue(origItem, "reasoning_details")
  if (matItem.reasoning_details.length === 0) {
    return { elementSources: undefined, arraySource: capturedEmptyReasoning(origItem, origDetails, matItem, index) }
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
): CapturedProvenance[] | undefined => {
  const mat = materialized ?? (Array.isArray(returned) ? returned : undefined)
  if (mat === undefined) {
    return undefined
  }
  const index = currentDetailsIndex(current)
  const attachmentsByMsg = captureAttachments(returned, current, mat)
  return mat.map((matItem, msgIndex): CapturedProvenance => ({
    ...capturedReasoning(ownValue(returned, msgIndex), matItem, index),
    attachments: attachmentsByMsg[msgIndex],
  }))
}

const restoreMessageReasoning = (details: unknown[], entry: CapturedProvenance) => {
  if (details.length === 0) {
    if (entry.arraySource !== undefined) {
      detailSources.set(details, entry.arraySource)
    }
    return
  }
  const { elementSources } = entry
  if (elementSources === undefined) {
    return
  }
  for (const [elIndex, el] of details.entries()) {
    const source = elementSources[elIndex]
    if (Predicate.isObject(el) && source !== undefined) {
      detailSources.set(el, source)
    }
  }
}

const restoreMessageAttachments = (content: readonly unknown[], attachments: ReadonlySet<number>) => {
  for (const partIndex of attachments) {
    const part = content[partIndex]
    if (Predicate.isObject(part)) {
      attachmentParts.add(part)
    }
  }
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
      restoreMessageReasoning(message.reasoning_details, entry)
    } else if (
      (message.role === "user" || message.role === "tool") &&
      Array.isArray(message.content) &&
      entry.attachments !== undefined
    ) {
      restoreMessageAttachments(message.content, entry.attachments)
    }
  }
  return cloned
}

export const carryFromLLM = (from: RequestMessage, to: AssembledMessage): AssembledMessage => {
  if (from.role === "assistant" && to.role === "assistant") {
    carryDetailSource(from.reasoning_details, to.reasoningDetails)
  }
  return to
}

const filterLiftedParts = (parts: readonly ContentPart[]): ContentPart[] => {
  const kept: ContentPart[] = []
  let pendingLabel: ContentPart | undefined
  for (const part of parts) {
    if (liftedLabels.has(part)) {
      pendingLabel = part
    } else if (!attachmentParts.has(part)) {
      if (pendingLabel !== undefined) {
        kept.push(pendingLabel)
        pendingLabel = undefined
      }
      kept.push(part)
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
