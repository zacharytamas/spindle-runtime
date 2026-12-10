import type { ContentPart, Message, ModelDefinition, ProviderMessage } from "@standardagents/spec"
import { Predicate } from "effect"
import type { AssembledMessage } from "#runtime/execution/llm-history.ts"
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

// Rule 7: the canonical request keeps, by position, which stored source each message's reasoning details came from and
// which messages only carry lifted images, so each candidate drops what it may not see without rerunning a hook.
const detailSources = new WeakMap<object, unknown>()
interface Provenance {
  readonly imagesLoaded: boolean
  readonly sources: readonly unknown[]
  readonly lifted: ReadonlySet<number>
}
const provenances = new WeakMap<readonly ProviderMessage[], Provenance>()

export const noteReasoningSource = <A extends object>(details: A, message: Message): A => {
  detailSources.set(details, message.metadata?.reasoning_source)
  return details
}

// A hook works on copies, so a message it keeps is found again by its text and details. Two stored messages alike in
// both but from different sources send their details to no candidate.
const AMBIGUOUS = Symbol("ambiguous reasoning source")
const detailKey = (content: unknown, details: unknown) => {
  try {
    return JSON.stringify([content ?? null, details])
  } catch {
    return undefined
  }
}

export const reasoningKeys = (messages: readonly AssembledMessage[]) => {
  const keys = new Map<string, unknown>()
  for (const message of messages) {
    if (message.role !== "assistant" || !message.reasoningDetails || !detailSources.has(message.reasoningDetails)) {
      continue
    }
    const key = detailKey(message.content, message.reasoningDetails)
    const source = detailSources.get(message.reasoningDetails)
    if (key !== undefined) {
      keys.set(key, keys.has(key) && detailKey(null, keys.get(key)) !== detailKey(null, source) ? AMBIGUOUS : source)
    }
  }
  return keys
}

export const carryReasoningSource = (keys: ReadonlyMap<string, unknown>, from: object, to: AssembledMessage) => {
  if (to.role !== "assistant" || !to.reasoningDetails) {
    return to
  }
  const key = detailKey(
    "content" in from ? from.content : null,
    "reasoning_details" in from ? from.reasoning_details : undefined,
  )
  if (key !== undefined && keys.has(key)) {
    detailSources.set(to.reasoningDetails, keys.get(key))
  }
  return to
}

export const recordProvenance = (
  before: readonly ProviderMessage[],
  after: readonly ProviderMessage[],
  kept: ReadonlySet<unknown>,
  imagesLoaded: boolean,
) => {
  const lifted = new Set<number>()
  const sources = before.map((message, index) => {
    if (imagesLoaded && message.role === "user" && !kept.has(message)) {
      lifted.add(index)
    }
    return message.role === "assistant" && message.reasoningDetails
      ? detailSources.get(message.reasoningDetails)
      : undefined
  })
  provenances.set(after, { imagesLoaded, sources, lifted })
}

const isImage = (part: ContentPart) => part.type === "image" || part.type === "image_url"

const withoutImages = (message: ProviderMessage): ProviderMessage => {
  if (message.role !== "user" || typeof message.content === "string" || !someIndex(message.content, isImage)) {
    return message
  }
  const parts = message.content.filter((part) => !isImage(part))
  const [only] = parts
  return { ...message, content: parts.length === 1 && only?.type === "text" ? only.text : parts }
}

export const projectMessages = (messages: readonly ProviderMessage[], model: Model): ProviderMessage[] => {
  const provenance = provenances.get(messages)
  if (provenance === undefined) {
    return [...messages]
  }
  const images = !provenance.imagesLoaded || imageCapable(model)
  return messages.flatMap((message, index): ProviderMessage[] => {
    if (!images && provenance.lifted.has(index)) {
      return []
    }
    const source = provenance.sources[index]
    if (message.role === "assistant" && source !== undefined && !sameSource(source, model)) {
      const { reasoningDetails: _, ...rest } = message
      return [rest]
    }
    return [images ? message : withoutImages(message)]
  })
}
