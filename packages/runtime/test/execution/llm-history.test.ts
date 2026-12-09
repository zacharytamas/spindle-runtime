import { describe, expect, it } from "@effect/vitest"
import type { ContentPart } from "@standardagents/spec"
import { projectPart } from "#runtime/execution/llm-history.ts"

const secret = "fragment-secret-124"
const payload = "c2VjcmV0LXBheWxvYWQtYnl0ZXM="
const inPayload = payload.slice(4, 18)
const redact = (text: string) => text.replaceAll(secret, "[redacted]").replaceAll(inPayload, "[redacted]")
const urlOf = (url: string) => {
  const part = projectPart({ type: "image_url", image_url: { url } }, redact)
  expect.assert(part.type === "image_url")
  return part.image_url.url
}
const dataOf = (data: string) => {
  const part = projectPart({ type: "image", data, mediaType: "image/png" } satisfies ContentPart, redact)
  expect.assert(part.type === "image")
  return part.data
}

describe("Projection of a data URL for the final check (rule 31)", () => {
  const projections = [
    { label: "an image_url", project: urlOf },
    { label: "an image's data", project: dataOf },
  ] as const

  it.each(projections)("rule 31: $label keeps its payload and has a secret in its fragment redacted", ({ project }) => {
    const url = project(`data:image/png;base64,${payload}#${secret}`)
    expect(url).not.toContain(secret)
    expect(url).toContain(`,${payload}`)
  })

  it.each(projections)(
    "rule 31: $label whose fragment holds the comma has the whole fragment redacted",
    ({ project }) => {
      expect(project(`data:image/png;base64#${secret},${payload}`)).not.toContain(secret)
    },
  )

  it.each(projections)(
    "rule 31: $label with spaces around it or a tab or newline in its scheme keeps its payload",
    ({ project }) => {
      for (const url of [` data:image/png;base64,${payload} `, `da\tta:image/png;base\n64,${payload}`]) {
        expect(project(url)).toContain(payload)
        expect(project(url)).not.toContain("[redacted]")
      }
    },
  )
})
