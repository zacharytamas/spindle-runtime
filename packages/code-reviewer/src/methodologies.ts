import { readdirSync, readFileSync } from "node:fs"

// Methodologies use the Agent Skills layout, one folder with a SKILL.md, so a runtime with a skill library can serve the
// same files later.
const root = new URL("../methodologies/", import.meta.url)
const FRONTMATTER = /^---\n(?<yaml>[\s\S]*?)\n---\n(?<body>[\s\S]*)$/u
const FIELD = /^(?<key>name|description):\s*(?<value>.+)$/gmu

export interface Methodology {
  readonly name: string
  readonly description: string
  readonly body: string
}

// A Windows checkout with core.autocrlf stores the bundled files with CRLF.
export const parse = (text: string): Methodology => {
  const match = FRONTMATTER.exec(text.replaceAll("\r\n", "\n"))
  const fields: Record<string, string> = {}
  for (const field of match?.groups?.yaml?.matchAll(FIELD) ?? []) {
    const { key = "", value = "" } = field.groups ?? {}
    fields[key] = value.trim()
  }
  if (!match?.groups?.body || !fields.name || !fields.description) {
    throw new Error("A methodology needs a name, a description and a body")
  }
  return { name: fields.name, description: fields.description, body: match.groups.body.trim() }
}

export const methodologies: ReadonlyMap<string, Methodology> = new Map(
  readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => parse(readFileSync(new URL(`${entry.name}/SKILL.md`, root), "utf8")))
    .map((methodology) => [methodology.name, methodology]),
)
