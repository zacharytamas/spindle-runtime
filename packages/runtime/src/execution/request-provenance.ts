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

const sourceKey = (source: unknown) => {
  if (source === AMBIGUOUS) {
    return "__AMBIGUOUS__"
  }
  if (source === UNTRACKED) {
    return "__UNTRACKED__"
  }
  try {
    return JSON.stringify(source) ?? ""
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

const detailsSignature = (details: unknown) => {
  try {
    return JSON.stringify(details)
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

export const cloneHistoryWithProvenance = (messages: readonly RequestMessage[]): RequestMessage[] => {
  const cloned = structuredClone(messages) as RequestMessage[]
  for (const [index, source] of messages.entries()) {
    const target = cloned[index]
    if (target === undefined) {
      continue
    }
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

const attachmentCounts = (current: readonly RequestMessage[]) => {
  const remaining = new Map<string, number>()
  for (const message of current) {
    if ((message.role !== "user" && message.role !== "tool") || !Array.isArray(message.content)) {
      continue
    }
    for (const part of message.content) {
      if (!Predicate.isObject(part) || !attachmentParts.has(part)) {
        continue
      }
      const key = imageKey(part)
      if (key !== undefined) {
        remaining.set(key, (remaining.get(key) ?? 0) + 1)
      }
    }
  }
  return remaining
}

export interface CapturedProvenance {
  readonly elementSources: readonly unknown[] | undefined
  readonly arraySource: unknown
  readonly attachments: ReadonlySet<number> | undefined
}

const forEachAttachmentCandidate = (
  returned: readonly unknown[],
  visit: (msgIndex: number, partIndex: number, part: unknown) => void,
) => {
  for (const [msgIndex, item] of returned.entries()) {
    if (!Predicate.isObject(item) || (item.role !== "user" && item.role !== "tool") || !Array.isArray(item.content)) {
      continue
    }
    for (const [partIndex, part] of item.content.entries()) {
      visit(msgIndex, partIndex, part)
    }
  }
}

const capturedAttachments = (returned: readonly unknown[], current: readonly RequestMessage[]) => {
  const remaining = attachmentCounts(current)
  const attachmentsByMsg: (Set<number> | undefined)[] = returned.map(() => undefined)
  const record = (msgIndex: number, partIndex: number, key: string | undefined) => {
    const existing = attachmentsByMsg[msgIndex]
    if (existing === undefined) {
      attachmentsByMsg[msgIndex] = new Set([partIndex])
    } else {
      existing.add(partIndex)
    }
    if (key !== undefined) {
      const count = remaining.get(key) ?? 0
      if (count > 0) {
        remaining.set(key, count - 1)
      }
    }
  }
  // Pass 1: preserve direct object identity on surviving stored attachments.
  forEachAttachmentCandidate(returned, (msgIndex, partIndex, part) => {
    if (Predicate.isObject(part) && attachmentParts.has(part)) {
      record(msgIndex, partIndex, imageKey(part))
    }
  })
  // Pass 2: match copied attachment parts by image payload up to the remaining stored multiset count.
  forEachAttachmentCandidate(returned, (msgIndex, partIndex, part) => {
    if (attachmentsByMsg[msgIndex]?.has(partIndex)) {
      return
    }
    const key = imageKey(part)
    if (key !== undefined && (remaining.get(key) ?? 0) > 0) {
      record(msgIndex, partIndex, key)
    }
  })
  return attachmentsByMsg
}

const capturedReasoning = (item: unknown, byElement: ReadonlyMap<string, unknown>) => {
  if (!Predicate.isObject(item) || item.role !== "assistant" || !Array.isArray(item.reasoning_details)) {
    return { elementSources: undefined, arraySource: undefined }
  }
  if (item.reasoning_details.length === 0) {
    return { elementSources: undefined, arraySource: detailSources.get(item.reasoning_details) }
  }
  const elementSources = item.reasoning_details.map((el) => {
    if (!Predicate.isObject(el)) {
      return undefined
    }
    if (detailSources.has(el)) {
      return detailSources.get(el)
    }
    const signature = detailsSignature(el)
    const bySig = signature === undefined ? undefined : byElement.get(signature)
    return bySig === UNTRACKED ? undefined : bySig
  })
  return { elementSources, arraySource: undefined }
}

export const captureHistoryProvenance = (
  returned: unknown,
  current: readonly RequestMessage[],
): CapturedProvenance[] | undefined => {
  if (!Array.isArray(returned)) {
    return undefined
  }
  const byElement = currentDetailsIndex(current)
  const attachmentsByMsg = capturedAttachments(returned, current)
  return returned.map((item, index): CapturedProvenance => ({
    ...capturedReasoning(item, byElement),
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
