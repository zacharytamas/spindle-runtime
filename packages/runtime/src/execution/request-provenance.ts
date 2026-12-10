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
const detailSources = new WeakMap<object, unknown>()
const attachmentParts = new WeakSet<object>()
const liftedUserMessages = new WeakSet<object>()
const liftedLabels = new WeakSet<object>()

export const noteReasoningSource = <A extends object>(details: A, message: Message): A => {
  detailSources.set(details, message.metadata?.reasoning_source)
  return details
}

export const carryDetailSource = <A extends object>(from: object | undefined, to: A): A => {
  if (from !== undefined && detailSources.has(from)) {
    detailSources.set(to, detailSources.get(from))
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
  try {
    return JSON.stringify(source) ?? ""
  } catch {
    return ""
  }
}

const setReasoningSource = (target: object, details: unknown, source: unknown) => {
  detailSources.set(target, source)
  if (!Array.isArray(details)) {
    return
  }
  detailSources.set(details, source)
  for (const item of details) {
    if (Predicate.isObject(item)) {
      detailSources.set(item, source)
    }
  }
}

const sourceOfDetails = (holder: object, details: unknown): unknown => {
  if (Array.isArray(details) && detailSources.has(details)) {
    return detailSources.get(details)
  }
  if (detailSources.has(holder)) {
    return detailSources.get(holder)
  }
  if (!Array.isArray(details)) {
    return undefined
  }
  let found: unknown
  let hasFound = false
  for (const item of details) {
    if (!Predicate.isObject(item) || !detailSources.has(item)) {
      return undefined
    }
    const itemSource = detailSources.get(item)
    if (!hasFound) {
      found = itemSource
      hasFound = true
    } else if (sourceKey(found) !== sourceKey(itemSource)) {
      return AMBIGUOUS
    }
  }
  return hasFound ? found : undefined
}

const attachmentIndices = (content: unknown): ReadonlySet<number> | undefined => {
  if (!Array.isArray(content)) {
    return undefined
  }
  const indices = new Set<number>()
  for (const [index, part] of content.entries()) {
    if (Predicate.isObject(part) && attachmentParts.has(part)) {
      indices.add(index)
    }
  }
  return indices.size > 0 ? indices : undefined
}

const detailsSignature = (details: unknown) => {
  try {
    return JSON.stringify(details)
  } catch {
    return undefined
  }
}

export const tagLLMMessage = (from: AssembledMessage, to: RequestMessage): RequestMessage => {
  if (from.role === "assistant" && to.role === "assistant" && from.reasoningDetails !== undefined) {
    const source = detailSources.get(from.reasoningDetails)
    if (source !== undefined) {
      setReasoningSource(to, to.reasoning_details, source)
    }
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
    if (source.role === "assistant" && target.role === "assistant") {
      const origin = sourceOfDetails(source, source.reasoning_details)
      if (origin !== undefined) {
        setReasoningSource(target, target.reasoning_details, origin)
      }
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
  const bySignature = new Map<string, unknown>()
  for (const message of current) {
    if (message.role !== "assistant" || !Array.isArray(message.reasoning_details)) {
      continue
    }
    const source = sourceOfDetails(message, message.reasoning_details)
    const signature = detailsSignature(message.reasoning_details)
    if (source === undefined || signature === undefined) {
      continue
    }
    const existing = bySignature.get(signature)
    if (!bySignature.has(signature)) {
      bySignature.set(signature, source)
    } else if (sourceKey(existing) !== sourceKey(source)) {
      bySignature.set(signature, AMBIGUOUS)
    }
  }
  return bySignature
}

export const captureHistoryProvenance = (returned: unknown, current: readonly RequestMessage[]) => {
  if (!Array.isArray(returned)) {
    return undefined
  }
  const bySignature = currentDetailsIndex(current)
  return returned.map((item, index) => {
    if (!Predicate.isObject(item)) {
      return { source: undefined, attachments: undefined }
    }
    const attachments = attachmentIndices(item.content)
    if (item.role !== "assistant" || !Array.isArray(item.reasoning_details)) {
      return { source: undefined, attachments }
    }
    let source = sourceOfDetails(item, item.reasoning_details)
    if (source === undefined) {
      const signature = detailsSignature(item.reasoning_details)
      if (signature !== undefined && bySignature.has(signature)) {
        const known = bySignature.get(signature)
        if (known === AMBIGUOUS) {
          const sameIndex = current[index]
          source =
            sameIndex?.role === "assistant" &&
            Array.isArray(sameIndex.reasoning_details) &&
            detailsSignature(sameIndex.reasoning_details) === signature
              ? sourceOfDetails(sameIndex, sameIndex.reasoning_details)
              : AMBIGUOUS
        } else {
          source = known
        }
      }
    }
    return { source, attachments }
  })
}

export const restoreHistoryProvenance = (
  cloned: RequestMessage[],
  provenance: readonly { readonly source: unknown; readonly attachments: ReadonlySet<number> | undefined }[],
): RequestMessage[] => {
  for (const [index, message] of cloned.entries()) {
    const entry = provenance[index]
    if (entry === undefined) {
      continue
    }
    if (message.role === "assistant" && entry.source !== undefined) {
      setReasoningSource(message, message.reasoning_details, entry.source)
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
  if (from.role === "assistant" && to.role === "assistant" && to.reasoningDetails !== undefined) {
    const source = sourceOfDetails(from, from.reasoning_details)
    if (source !== undefined) {
      detailSources.set(to.reasoningDetails, source)
    }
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
      const source = message.reasoningDetails ? detailSources.get(message.reasoningDetails) : undefined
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
