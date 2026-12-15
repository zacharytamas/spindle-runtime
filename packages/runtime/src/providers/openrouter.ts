import { ProviderError } from "@standardagents/spec"
import type {
  LLMProviderInterface,
  ModelCapabilities,
  ProviderConfigSlots,
  ProviderFactoryConfig,
  ProviderFactoryWithOptions,
  ProviderModelInfo,
  ProviderRequest,
  ProviderUsage,
  ProviderUsagePricing,
  ResponseSummary,
} from "@standardagents/spec"
import { Predicate } from "effect"
import { z } from "zod"
import { identifyBuiltin } from "#runtime/providers/connection.ts"
import {
  connectionSlots,
  endpointOf,
  numeric,
  filterModels,
  getJson,
  listOf,
  mergeHeaders,
  modelsPage,
  optional,
  svgToDataUri,
} from "#runtime/providers/http.ts"
import type { Endpoint, Json } from "#runtime/providers/http.ts"
import {
  bearerHeaders,
  chatCompletions,
  reasoningEffort,
  requestBody,
  usageOf,
} from "#runtime/providers/openai-compatible.ts"
import type { ChatDialect } from "#runtime/providers/openai-compatible.ts"

const NAME = "openrouter"
const ORIGIN = `provider:${NAME}` as const
const DEFAULT_BASE_URL = "https://openrouter.ai/api/v1"

const strings = z.array(z.string())

const options = z
  .object({
    provider: z
      .object({
        order: strings.optional(),
        allow_fallbacks: z.boolean().optional(),
        require_parameters: z.boolean().optional(),
        data_collection: z.enum(["allow", "deny"]).optional(),
        only: strings.optional(),
        ignore: strings.optional(),
        quantizations: strings.optional(),
        sort: z.union([z.string(), z.record(z.string(), z.unknown())]).optional(),
      })
      .loose()
      .optional(),
    transforms: strings.optional(),
    models: strings.optional(),
    route: z.string().optional(),
    reasoning: z
      .object({
        effort: z.string().optional(),
        max_tokens: z.number().optional(),
        exclude: z.boolean().optional(),
        enabled: z.boolean().optional(),
      })
      .loose()
      .optional(),
    plugins: z.array(z.object({ id: z.string() }).loose()).optional(),
    metadata: z.record(z.string(), z.string()).optional(),
  })
  .loose()

// Prompts section 6.3: a level picks the effort, maxTokens caps the reasoning tokens, and exclude hides the reasoning.
// A level that maps to null turns reasoning off, whatever else the request asks for.
const routerBody = (request: ProviderRequest, stream: boolean): Json => {
  const body = requestBody(request, stream)
  const { reasoning } = request
  if (reasoning === undefined) {
    return body
  }
  const effort = reasoningEffort(request)
  if (effort.set) {
    delete body.reasoning_effort
    if (effort.value === undefined) {
      delete body.reasoning
      return body
    }
  }
  const native: Json = {
    ...(Predicate.isObject(body.reasoning) ? body.reasoning : {}),
    ...optional("effort", effort.value),
    ...(typeof reasoning.maxTokens === "number" && Number.isFinite(reasoning.maxTokens) && reasoning.maxTokens > 0
      ? { max_tokens: reasoning.maxTokens }
      : {}),
    ...(typeof reasoning.exclude === "boolean" ? { exclude: reasoning.exclude } : {}),
  }
  if (Object.keys(native).length > 0) {
    body.reasoning = native
  }
  return body
}

const DECIMAL = /^[+]?(?<mantissa>\d+(?:\.\d*)?|\.\d+)(?:[eE](?<exp>[+-]?\d+))?$/u

// OpenRouter states unit prices in USD per token, often as decimal strings. Scaling by shifting the base-10 exponent
// avoids binary multiplication noise and preserves arbitrarily small positive prices.
const perMillion = (value: unknown): number | undefined => {
  let text = ""
  if (typeof value === "string") {
    text = value.trim()
  } else if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    text = String(value)
  }
  const match = DECIMAL.exec(text)
  if (match?.groups === undefined) {
    return undefined
  }
  const scaled = Number(`${match.groups.mantissa}e${Number(match.groups.exp ?? "0") + 6}`)
  return Number.isFinite(scaled) && scaled >= 0 ? scaled : undefined
}

const direct = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined

const pricingOf = (value: unknown): ProviderUsagePricing | undefined => {
  if (!Predicate.isObject(value)) {
    return undefined
  }
  const pricing: ProviderUsagePricing = {}
  const input = direct(value.inputPerMillion) ?? perMillion(value.prompt)
  const output = direct(value.outputPerMillion) ?? perMillion(value.completion)
  const cached = direct(value.cachedInputPerMillion) ?? perMillion(value.input_cache_read)
  if (input !== undefined) {
    pricing.inputPerMillion = input
  }
  if (output !== undefined) {
    pricing.outputPerMillion = output
  }
  if (cached !== undefined) {
    pricing.cachedInputPerMillion = cached
  }
  return Object.keys(pricing).length === 0 ? undefined : pricing
}

const routerUsage = (holder: Json): ProviderUsage => {
  const usage = usageOf(holder.usage)
  const pricing = pricingOf(Predicate.isObject(holder.usage) ? holder.usage.pricing : undefined)
  return {
    ...usage,
    ...(typeof holder.provider === "string" && holder.provider !== "" ? { provider: holder.provider } : {}),
    ...(pricing === undefined ? {} : { pricing }),
  }
}

const textsOf = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []

const capabilitiesOf = (item: Json): ModelCapabilities => {
  const architecture = Predicate.isObject(item.architecture) ? item.architecture : {}
  const parameters = textsOf(item.supported_parameters)
  const top = Predicate.isObject(item.top_provider) ? item.top_provider : {}
  return {
    supportsImages: textsOf(architecture.input_modalities).includes("image"),
    supportsToolCalls: parameters.includes("tools"),
    supportsStreaming: true,
    supportsJsonMode: parameters.includes("response_format") || parameters.includes("structured_outputs"),
    structuredOutputs: parameters.includes("structured_outputs"),
    ...numeric("maxContextTokens", item.context_length),
    ...numeric("maxOutputTokens", top.max_completion_tokens),
  }
}

const labOf = (modelId: string) => {
  const slash = modelId.indexOf("/")
  return slash > 0 ? modelId.slice(0, slash) : undefined
}

const price = (key: string, value: unknown) => {
  const number = perMillion(value)
  return number === undefined ? {} : { [key]: number }
}

const routerModel = (item: unknown): ProviderModelInfo[] => {
  if (!Predicate.isObject(item) || typeof item.id !== "string") {
    return []
  }
  const pricing = Predicate.isObject(item.pricing) ? item.pricing : {}
  const lab = labOf(item.id)
  return [
    {
      id: item.id,
      name: typeof item.name === "string" ? item.name : item.id,
      ...optional("description", item.description),
      ...numeric("contextLength", item.context_length),
      ...optional("slug", item.canonical_slug),
      ...(lab === undefined ? {} : { iconId: lab }),
      ...price("inputPrice", pricing.prompt),
      ...price("outputPrice", pricing.completion),
      ...price("cachedPrice", pricing.input_cache_read),
      capabilities: capabilitiesOf(item),
    },
  ]
}

const monogram = (text: string, color: string) =>
  svgToDataUri(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24" rx="5" fill="${color}"/><text x="12" y="16" font-family="sans-serif" font-size="10" text-anchor="middle" fill="#fff">${text}</text></svg>`,
  )

const ROUTER_ICON = monogram("OR", "#6467f2")

const LAB_ICONS: Readonly<Record<string, string>> = {
  anthropic: monogram("A", "#c96442"),
  openai: monogram("O", "#10a37f"),
  google: monogram("G", "#4285f4"),
  "meta-llama": monogram("M", "#0866ff"),
  deepseek: monogram("D", "#4d6bfe"),
  mistralai: monogram("Mi", "#fa520f"),
  "x-ai": monogram("x", "#000000"),
  qwen: monogram("Q", "#615ced"),
}

const iconFor = (modelId?: string) => {
  const lab = modelId === undefined ? undefined : labOf(modelId)
  return (lab === undefined ? undefined : LAB_ICONS[lab]) ?? ROUTER_ICON
}

const ROUTER: ChatDialect = {
  name: NAME,
  origin: ORIGIN,
  defaultBaseUrl: DEFAULT_BASE_URL,
  headers: (config) =>
    mergeHeaders(
      { ...optional("HTTP-Referer", config.httpReferer), ...optional("X-Title", config.appTitle) },
      bearerHeaders(config),
    ),
  body: routerBody,
  usage: routerUsage,
}

// Infrastructure Providers, response metadata: the generation record holds the billed cost, which arrives after the
// response. A generation not recorded yet is no metadata, not a failure.
const generationLookup =
  (endpoint: Endpoint) =>
  async (summary: ResponseSummary, signal?: AbortSignal): Promise<Record<string, unknown> | null> => {
    if (summary.responseId === undefined || summary.responseId.trim() === "") {
      return null
    }
    let body: unknown
    try {
      body = await getJson(endpoint, `/generation?id=${encodeURIComponent(summary.responseId)}`, signal)
    } catch (error) {
      if (error instanceof ProviderError && error.statusCode === 404) {
        return null
      }
      throw error
    }
    const data = Predicate.isObject(body) && Predicate.isObject(body.data) ? body.data : undefined
    if (data === undefined) {
      return null
    }
    return typeof data.total_cost === "number" ? { ...data, generation_cost: data.total_cost } : data
  }

const routerProvider = (config: ProviderFactoryConfig): LLMProviderInterface => {
  const endpoint = endpointOf(config, ORIGIN, DEFAULT_BASE_URL, ROUTER.headers(config))
  const getModels = async (filter?: string) =>
    filterModels(listOf(await getJson(endpoint, "/models")).flatMap(routerModel), filter)
  return {
    ...chatCompletions(config, ROUTER),
    getModels,
    getModelsPage: async (query) => modelsPage(getModels, query),
    getModelCapabilities: async (modelId) => {
      const models = await getModels()
      return models.find((model) => model.id === modelId)?.capabilities ?? null
    },
    getIcon: iconFor,
    getResponseMetadata: generationLookup(endpoint),
  }
}

export const openrouter: ProviderFactoryWithOptions<typeof options> = Object.assign(routerProvider, {
  providerOptions: options,
  configSlots: {
    ...connectionSlots(
      { env: "OPENROUTER_API_KEY", required: true, description: "OpenRouter API key, sent as a bearer token." },
      {
        url: DEFAULT_BASE_URL,
        env: "OPENROUTER_BASE_URL",
        description: "Base URL of the OpenRouter API, without /chat/completions.",
      },
    ),
    httpReferer: {
      type: "url",
      required: false,
      defaultEnv: "OPENROUTER_HTTP_REFERER",
      description: "Site URL sent as the HTTP-Referer header for OpenRouter attribution.",
    },
    appTitle: {
      type: "text",
      required: false,
      defaultEnv: "OPENROUTER_APP_TITLE",
      description: "Application name sent as the X-Title header for OpenRouter attribution.",
    },
  } satisfies ProviderConfigSlots,
})

identifyBuiltin(openrouter, NAME)
