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

const detailsSignature = (details: unknown) => {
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
    if (source.role === "assistant" && target.role === "assistant") {
      carryDetailSource(source.reasoning_details, target.reasoning_details)
    }
    if ((source.role === "user" || source.role === "tool") && Array.isArray(source.content)) {
      carryContentParts(source.content, target.content, true)
    }
  }
  return cloned
}

const defineOwnData = (target: object, key: string | number, value: unknown) => {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true })
}

const isSnapshotRecord = (value: unknown): value is Record<string, unknown> => {
  if (!Predicate.isObject(value)) {
    return false
  }
  const proto: unknown = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null || Object.prototype.toString.call(value) === "[object Object]"
}

const makeSnapshotTarget = (source: object): object => {
  if (!Array.isArray(source)) {
    return {}
  }
  const copy: unknown[] = []
  copy.length = source.length
  return copy
}

type SnapshotFrame =
  | {
      readonly kind: "object"
      readonly source: object
      readonly target: object
      readonly keys: readonly string[]
      index: number
    }
  | {
      readonly kind: "map"
      readonly target: Map<unknown, unknown>
      readonly entries: Iterator<[unknown, unknown]>
      pending?: { readonly key: unknown; readonly rawValue: unknown } | undefined
    }
  | { readonly kind: "set"; readonly target: Set<unknown>; readonly values: Iterator<unknown> }

interface SnapshotState {
  readonly seen: Map<object, object>
  readonly buffers: Map<ArrayBufferLike, ArrayBufferLike>
  readonly stack: SnapshotFrame[]
}

const cloneTypedView = (view: ArrayBufferView, buffers: Map<ArrayBufferLike, ArrayBufferLike>): ArrayBufferView => {
  if (!(view.buffer instanceof ArrayBuffer)) {
    return structuredClone(view)
  }
  const existing = buffers.get(view.buffer)
  const sample = structuredClone(view)
  if (existing === undefined) {
    buffers.set(view.buffer, sample.buffer)
    return sample
  }
  const ctor: unknown = Object.getPrototypeOf(sample)?.constructor
  if (typeof ctor !== "function") {
    return sample
  }
  if (sample instanceof DataView) {
    return Reflect.construct(ctor, [existing, view.byteOffset, view.byteLength])
  }
  const bpe =
    "BYTES_PER_ELEMENT" in sample && typeof sample.BYTES_PER_ELEMENT === "number" ? sample.BYTES_PER_ELEMENT : 1
  return Reflect.construct(ctor, [existing, view.byteOffset, view.byteLength / bpe])
}

const cloneBuiltInLeaf = (value: object, buffers: Map<ArrayBufferLike, ArrayBufferLike>): object | undefined => {
  if (value instanceof Date || value instanceof RegExp) {
    return structuredClone(value)
  }
  if (value instanceof ArrayBuffer) {
    const existing = buffers.get(value)
    if (existing !== undefined) {
      return existing
    }
    const copy = structuredClone(value)
    buffers.set(value, copy)
    return copy
  }
  return ArrayBuffer.isView(value) ? cloneTypedView(value, buffers) : undefined
}

const snapshotChild = (value: unknown, state: SnapshotState): unknown => {
  if (typeof value !== "object" || value === null) {
    return value
  }
  if (state.seen.has(value)) {
    return state.seen.get(value)
  }
  if (value instanceof Map) {
    const target = new Map()
    state.seen.set(value, target)
    state.stack.push({ kind: "map", target, entries: value.entries() })
    return target
  }
  if (value instanceof Set) {
    const target = new Set()
    state.seen.set(value, target)
    state.stack.push({ kind: "set", target, values: value.values() })
    return target
  }
  if (Array.isArray(value) || isSnapshotRecord(value)) {
    const next = makeSnapshotTarget(value)
    state.seen.set(value, next)
    clonedMessages.set(next, originOf(value))
    carryAttachmentPart(value, next)
    clonedParts.set(next, partOriginOf(value))
    if (detailSources.has(value)) {
      detailSources.set(next, detailSources.get(value))
    }
    state.stack.push({ kind: "object", source: value, target: next, keys: Object.keys(value), index: 0 })
    return next
  }
  const builtIn = cloneBuiltInLeaf(value, state.buffers)
  if (builtIn !== undefined) {
    state.seen.set(value, builtIn)
    return builtIn
  }
  return value
}

const stepObjectFrame = (frame: Extract<SnapshotFrame, { readonly kind: "object" }>, state: SnapshotState) => {
  if (frame.index >= frame.keys.length) {
    state.stack.pop()
    return
  }
  const key = frame.keys[frame.index]
  frame.index += 1
  if (key !== undefined && Object.prototype.propertyIsEnumerable.call(frame.source, key)) {
    defineOwnData(frame.target, key, snapshotChild(Reflect.get(frame.source, key, frame.source), state))
  }
}

const stepMapFrame = (frame: Extract<SnapshotFrame, { readonly kind: "map" }>, state: SnapshotState) => {
  if (frame.pending !== undefined) {
    const { key, rawValue } = frame.pending
    frame.pending = undefined
    frame.target.set(key, snapshotChild(rawValue, state))
    return
  }
  const next = frame.entries.next()
  if (next.done) {
    state.stack.pop()
    return
  }
  const [rawKey, rawValue] = next.value
  frame.pending = { key: snapshotChild(rawKey, state), rawValue }
}

const stepSetFrame = (frame: Extract<SnapshotFrame, { readonly kind: "set" }>, state: SnapshotState) => {
  const next = frame.values.next()
  if (next.done) {
    state.stack.pop()
    return
  }
  frame.target.add(snapshotChild(next.value, state))
}

export const snapshotHistoryForClone = (returned: readonly unknown[]): unknown[] => {
  const root: unknown[] = []
  root.length = returned.length
  const state: SnapshotState = {
    seen: new Map([[returned, root]]),
    buffers: new Map(),
    stack: [{ kind: "object", source: returned, target: root, keys: Object.keys(returned), index: 0 }],
  }
  while (state.stack.length > 0) {
    const frame = state.stack.at(-1)
    if (frame === undefined) {
      break
    }
    if (frame.kind === "object") {
      stepObjectFrame(frame, state)
    } else if (frame.kind === "map") {
      stepMapFrame(frame, state)
    } else {
      stepSetFrame(frame, state)
    }
  }
  return root
}

interface DetailsIndex {
  readonly byMessage: WeakMap<object, Map<string, unknown>>
  readonly emptyByMessage: WeakMap<object, unknown>
  readonly emptyByRow: ReadonlyMap<string, unknown>
  readonly byElement: ReadonlyMap<string, unknown>
}

const assistantRowSignature = (item: Record<string, unknown>): string | undefined => {
  try {
    return canonicalJson({
      content: item.content ?? null,
      tool_calls: item.tool_calls ?? null,
      reasoning_content: item.reasoning_content ?? null,
    })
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

const reasoningTagKey = (source: unknown) => (source === undefined ? "__NONE__" : sourceKey(source))

const noteTagConflict = <T>(seen: Map<object, T>, conflicts: Set<object>, target: object, tag: T) => {
  if (!seen.has(target)) {
    seen.set(target, tag)
  } else if (seen.get(target) !== tag) {
    conflicts.add(target)
  }
}

interface ConflictScan {
  readonly seenAttachments: Map<object, boolean>
  readonly attachments: Set<object>
  readonly seenReasoning: Map<object, string>
  readonly reasoning: Set<object>
}

const scanTaggedItems = <T>(
  items: readonly unknown[],
  seen: Map<object, T>,
  conflicts: Set<object>,
  tagAt: (index: number) => T,
) => {
  for (const [index, item] of items.entries()) {
    if (Predicate.isObject(item)) {
      noteTagConflict(seen, conflicts, item, tagAt(index))
    }
  }
}

const scanMessageConflicts = (scan: ConflictScan, message: RequestMessage, entry: CapturedProvenance | undefined) => {
  if ((message.role === "user" || message.role === "tool") && Array.isArray(message.content)) {
    scanTaggedItems(message.content, scan.seenAttachments, scan.attachments, (i) => entry?.attachments?.has(i) === true)
    return
  }
  if (message.role !== "assistant" || !Array.isArray(message.reasoning_details)) {
    return
  }
  if (message.reasoning_details.length === 0) {
    noteTagConflict(scan.seenReasoning, scan.reasoning, message.reasoning_details, reasoningTagKey(entry?.arraySource))
    return
  }
  scanTaggedItems(message.reasoning_details, scan.seenReasoning, scan.reasoning, (i) =>
    reasoningTagKey(entry?.elementSources?.[i]),
  )
}

const collectRestoreConflicts = (
  cloned: readonly RequestMessage[],
  provenance: readonly CapturedProvenance[],
): ConflictScan => {
  const scan: ConflictScan = {
    seenAttachments: new Map(),
    attachments: new Set(),
    seenReasoning: new Map(),
    reasoning: new Set(),
  }
  for (const [index, message] of cloned.entries()) {
    scanMessageConflicts(scan, message, provenance[index])
  }
  return scan
}

const dealiasArray = <A>(
  items: readonly A[],
  shouldTag: (index: number) => boolean,
  conflicts: ReadonlySet<object>,
  applyTag: (target: object, index: number) => void,
): A[] | undefined => {
  let changed = false
  const next = items.map((item, index) => {
    if (!Predicate.isObject(item) || !shouldTag(index)) {
      return item
    }
    const target = conflicts.has(item) ? structuredClone(item) : item
    if (target !== item) {
      changed = true
    }
    applyTag(target, index)
    return target
  })
  return changed ? next : undefined
}

const restoreEmptyReasoning = (
  message: Extract<RequestMessage, { readonly role: "assistant" }>,
  details: NonNullable<Extract<RequestMessage, { readonly role: "assistant" }>["reasoning_details"]>,
  arraySource: unknown,
  conflicts: ReadonlySet<object>,
): RequestMessage => {
  if (arraySource === undefined) {
    return message
  }
  if (!conflicts.has(details)) {
    detailSources.set(details, arraySource)
    return message
  }
  const detached: typeof details = []
  detailSources.set(detached, arraySource)
  return { ...message, reasoning_details: detached }
}

const restoreMessageReasoning = (
  message: RequestMessage,
  entry: CapturedProvenance,
  conflicts: ReadonlySet<object>,
): RequestMessage => {
  if (message.role !== "assistant" || !Array.isArray(message.reasoning_details)) {
    return message
  }
  const details = message.reasoning_details
  if (details.length === 0) {
    return restoreEmptyReasoning(message, details, entry.arraySource, conflicts)
  }
  const { elementSources } = entry
  if (elementSources === undefined) {
    return message
  }
  const next = dealiasArray(
    details,
    (i) => elementSources[i] !== undefined,
    conflicts,
    (target, i) => {
      detailSources.set(target, elementSources[i])
    },
  )
  return next === undefined ? message : { ...message, reasoning_details: next }
}

const restoreParts = <P extends ContentPart>(
  parts: readonly P[],
  marked: ReadonlySet<number>,
  conflicts: ReadonlySet<object>,
): P[] | undefined =>
  dealiasArray(
    parts,
    (i) => marked.has(i),
    conflicts,
    (target) => attachmentParts.add(target),
  )

const restoreMessageAttachments = (
  message: RequestMessage,
  entry: CapturedProvenance,
  conflicts: ReadonlySet<object>,
): RequestMessage => {
  if (entry.attachments === undefined) {
    return message
  }
  if (message.role === "user" && Array.isArray(message.content)) {
    const next = restoreParts(message.content, entry.attachments, conflicts)
    return next === undefined ? message : { ...message, content: next }
  }
  if (message.role === "tool" && Array.isArray(message.content)) {
    if (message.tool_status === "error") {
      const next = restoreParts(message.content, entry.attachments, conflicts)
      return next === undefined ? message : { ...message, content: next }
    }
    const next = restoreParts(message.content, entry.attachments, conflicts)
    return next === undefined ? message : { ...message, content: next }
  }
  return message
}

export const restoreHistoryProvenance = (
  cloned: RequestMessage[],
  provenance: readonly CapturedProvenance[],
): RequestMessage[] => {
  const conflicts = collectRestoreConflicts(cloned, provenance)
  for (const [index, message] of cloned.entries()) {
    const entry = provenance[index]
    if (entry !== undefined) {
      cloned[index] = restoreMessageAttachments(
        restoreMessageReasoning(message, entry, conflicts.reasoning),
        entry,
        conflicts.attachments,
      )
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
