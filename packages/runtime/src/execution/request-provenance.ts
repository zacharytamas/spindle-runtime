import type { ContentPart, Message, ModelDefinition, ProviderMessage } from "@standardagents/spec"
import { Predicate } from "effect"
import { canonicalJson, captureAttachments, ownValue } from "#runtime/execution/attachment-provenance.ts"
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

const originContentParts = (content: unknown): readonly unknown[] | undefined => {
  if (Array.isArray(content)) {
    return content
  }
  return Predicate.isObject(content) && "parts" in content && Array.isArray(content.parts) ? content.parts : undefined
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
  const originParts = Array.isArray(to.content) ? originContentParts(from.content) : undefined
  if (Array.isArray(to.content) && originParts !== undefined) {
    for (const [index, part] of to.content.entries()) {
      const originPart = originParts[index]
      if (Predicate.isObject(originPart) && Predicate.isObject(part)) {
        carryAttachmentPart(originPart, part)
      }
    }
  }
  return to
}

const clonedMessages = new WeakMap<object, object>()
const originOf = (item: object): object => clonedMessages.get(item) ?? item
const clonedParts = new WeakMap<object, object>()
const partOriginOf = (part: object): object => clonedParts.get(part) ?? part

const cloneMessageContent = (source: RequestMessage, target: RequestMessage) => {
  if (
    (source.role !== "user" && source.role !== "tool") ||
    !Array.isArray(source.content) ||
    !Array.isArray(target.content)
  ) {
    return
  }
  for (const [partIndex, part] of source.content.entries()) {
    const targetPart = target.content[partIndex]
    if (Predicate.isObject(part) && Predicate.isObject(targetPart)) {
      carryAttachmentPart(part, targetPart)
      clonedParts.set(targetPart, partOriginOf(part))
    }
  }
}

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
    cloneMessageContent(source, target)
  }
  return cloned
}

const defineOwnData = (target: object, key: string | number, value: unknown) => {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true })
}

const copyArrayShallow = (source: readonly unknown[], seenArrays: Map<object, unknown[]>): unknown[] => {
  const cached = seenArrays.get(source)
  if (cached !== undefined) {
    return cached
  }
  const copy: unknown[] = []
  copy.length = source.length
  seenArrays.set(source, copy)
  for (const key of Object.keys(source)) {
    defineOwnData(copy, key, Reflect.get(source, key, source))
  }
  return copy
}

const isSnapshotRecord = (value: unknown): value is Record<string, unknown> =>
  Predicate.isObject(value) && Object.prototype.toString.call(value) === "[object Object]"

const snapshotMessage = (
  source: Record<string, unknown>,
  seenRows: Map<object, Record<string, unknown>>,
  seenArrays: Map<object, unknown[]>,
): Record<string, unknown> => {
  const cached = seenRows.get(source)
  if (cached !== undefined) {
    return cached
  }
  const copy: Record<string, unknown> = {}
  seenRows.set(source, copy)
  clonedMessages.set(copy, originOf(source))
  for (const key of Object.keys(source)) {
    const propVal = Reflect.get(source, key, source)
    if (key === "content" && Array.isArray(propVal)) {
      defineOwnData(copy, key, copyArrayShallow(propVal, seenArrays))
      continue
    }
    if (key === "reasoning_details" && Array.isArray(propVal)) {
      const flatDetails = copyArrayShallow(propVal, seenArrays)
      if (propVal.length === 0 && detailSources.has(propVal)) {
        detailSources.set(flatDetails, detailSources.get(propVal))
      }
      defineOwnData(copy, key, flatDetails)
      continue
    }
    defineOwnData(copy, key, Predicate.isObject(propVal) ? (seenArrays.get(propVal) ?? propVal) : propVal)
  }
  return copy
}

export const snapshotHistoryForClone = (returned: readonly unknown[]): unknown[] => {
  const seenRows = new Map<object, Record<string, unknown>>()
  const seenArrays = new Map<object, unknown[]>()
  const copy: unknown[] = []
  copy.length = returned.length
  for (const key of Object.keys(returned)) {
    const item = Reflect.get(returned, key, returned)
    defineOwnData(copy, key, isSnapshotRecord(item) ? snapshotMessage(item, seenRows, seenArrays) : item)
  }
  return copy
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

const indexEmptyDetails = (
  emptyByMessage: WeakMap<object, unknown>,
  msgOrigin: object,
  details: readonly unknown[],
) => {
  const source = detailSources.has(details) ? detailSources.get(details) : UNTRACKED
  if (!emptyByMessage.has(msgOrigin)) {
    emptyByMessage.set(msgOrigin, source)
  } else if (sourceKey(emptyByMessage.get(msgOrigin)) !== sourceKey(source)) {
    emptyByMessage.set(msgOrigin, AMBIGUOUS)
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
      recordSignature(msgMap, signature, source)
      recordSignature(byElement, signature, source)
    }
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
      indexEmptyDetails(emptyByMessage, msgOrigin, message.reasoning_details)
    } else {
      indexDetailElements(byMessage, byElement, msgOrigin, message.reasoning_details)
    }
  }
  return { byMessage, emptyByMessage, byElement }
}

export interface CapturedProvenance {
  readonly elementSources: readonly unknown[] | undefined
  readonly arraySource: unknown
  readonly attachments: ReadonlySet<number> | undefined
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
): CapturedProvenance[] | undefined => {
  const mat = materialized ?? (Array.isArray(returned) ? returned : undefined)
  if (mat === undefined) {
    return undefined
  }
  const index = currentDetailsIndex(current)
  const attachmentsByMsg = captureAttachments(returned, current, mat, {
    isAttachment: (part) => attachmentParts.has(part),
    originOf,
    partOriginOf,
  })
  return mat.map((matItem, msgIndex): CapturedProvenance => ({
    ...capturedReasoning(ownValue(returned, msgIndex), matItem, index),
    attachments: attachmentsByMsg[msgIndex],
  }))
}

const restoreMessageReasoning = (message: RequestMessage, entry: CapturedProvenance) => {
  if (message.role !== "assistant" || !Array.isArray(message.reasoning_details)) {
    return
  }
  if (message.reasoning_details.length === 0 && entry.arraySource !== undefined) {
    detailSources.set(message.reasoning_details, entry.arraySource)
    return
  }
  if (entry.elementSources === undefined) {
    return
  }
  for (const [elIndex, el] of message.reasoning_details.entries()) {
    const source = entry.elementSources[elIndex]
    if (source !== undefined && Predicate.isObject(el)) {
      detailSources.set(el, source)
    }
  }
}

const restoreMessageAttachments = (message: RequestMessage, entry: CapturedProvenance) => {
  if (
    (message.role !== "user" && message.role !== "tool") ||
    !Array.isArray(message.content) ||
    entry.attachments === undefined
  ) {
    return
  }
  for (const partIndex of entry.attachments) {
    const part = message.content[partIndex]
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
    if (entry !== undefined) {
      restoreMessageReasoning(message, entry)
      restoreMessageAttachments(message, entry)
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

interface LiftedSection {
  readonly label?: ContentPart
  readonly items: ContentPart[]
}

const groupLiftedSections = (parts: readonly ContentPart[]): LiftedSection[] => {
  const sections: LiftedSection[] = []
  let current: LiftedSection = { items: [] }
  for (const part of parts) {
    if (liftedLabels.has(part)) {
      if (current.label !== undefined || current.items.length > 0) {
        sections.push(current)
      }
      current = { label: part, items: [] }
    } else if (!attachmentParts.has(part)) {
      current.items.push(part)
    }
  }
  if (current.label !== undefined || current.items.length > 0) {
    sections.push(current)
  }
  return sections
}

const flattenLiftedSections = (sections: readonly LiftedSection[]): ContentPart[] => {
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

const filterLiftedParts = (parts: readonly ContentPart[]): ContentPart[] =>
  flattenLiftedSections(groupLiftedSections(parts))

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
