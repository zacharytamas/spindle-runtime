import path from "node:path"
import type { ChangedFile } from "#code-reviewer/git.ts"

// Best effort: file names that usually hold credentials. The reviewer never shows such a file's contents, whatever the
// review target. A secret in a file with an ordinary name is not caught.
const RULES: readonly { readonly name: RegExp; readonly reason: string }[] = [
  { name: /^\.env(?:\..+)?$/iu, reason: "an environment file, which usually holds secrets" },
  {
    name: /^(?:\.netrc|\.npmrc|\.pypirc|\.git-credentials|credentials(?:\.json)?)$/iu,
    reason: "a credentials file",
  },
  { name: /^id_(?:rsa|dsa|ecdsa|ed25519)$/iu, reason: "an SSH private key" },
  { name: /^.+\.(?:pem|key)$/iu, reason: "a key or certificate file" },
  { name: /^.+\.(?:p12|pfx|jks|keystore)$/iu, reason: "a keystore" },
]

// Conventional templates that document variable names without values.
const PUBLIC_ENV = /^\.env\.(?:example|sample|template|defaults)$/iu

// Why this name looks like it holds credentials, or undefined when it does not.
export const credentialReason = (file: string): string | undefined => {
  const name = path.posix.basename(file)
  return PUBLIC_ENV.test(name) ? undefined : RULES.find((rule) => rule.name.test(name))?.reason
}

// Files withheld from a review, from path to the reason. Both names of a withheld rename or copy are listed.
export type Withheld = Readonly<Record<string, string>>

// Splits the changed files into those the reviewer reads and those it withholds. A rename or copy shows both versions
// in one diff, so either name withholds both. `unread` names working-copy files the snapshot left out, which never
// appear as changed. Independent of how the review target was chosen.
export const withhold = (changed: readonly ChangedFile[], unread: readonly string[] = []) => {
  // No prototype, so a file named "__proto__" is an entry like any other.
  const withheld: Record<string, string> = Object.create(null)
  const files: ChangedFile[] = []
  for (const file of changed) {
    const own = credentialReason(file.path)
    const old = file.from === undefined ? undefined : credentialReason(file.from)
    if (own === undefined && old === undefined) {
      files.push(file)
      continue
    }
    withheld[file.path] = own ?? `${file.status} from ${file.from}, ${old}`
    if (file.from !== undefined) {
      withheld[file.from] ??= old ?? `${file.status} to ${file.path}, ${own}`
    }
  }
  for (const file of unread) {
    withheld[file] ??= `${credentialReason(file) ?? "a credentials file"}, left out of the snapshot unread`
  }
  return { files, withheld: withheld as Withheld }
}

// Why the review withholds this file, by the change that produced it or by its name. Undefined when it may be read.
export const withheldFor = (withheld: Withheld, file: string) =>
  (Object.hasOwn(withheld, file) ? withheld[file] : undefined) ?? credentialReason(file)

export const withheldNote = (file: string, reason: string) =>
  `[withheld: ${file} is ${reason}. The reviewer does not read its contents.]`
