import path from "node:path"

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

// A file withheld from a review, with why. Both names of a withheld rename are listed.
export interface WithheldFile {
  readonly path: string
  readonly reason: string
}

// Splits the changed files into those the reviewer reads and those it withholds. A rename shows both versions in one
// diff, so either name withholds both. `unread` names working-copy files the snapshot left out, which never
// appear as changed. Independent of how the review target was chosen.
export const withhold = <F extends { readonly path: string; readonly from?: string; readonly status: string }>(
  changed: readonly F[],
  unread: readonly string[] = [],
  renamedInto: Readonly<Record<string, string>> = {},
): { files: F[]; withheld: readonly WithheldFile[] } => {
  const reasons = new Map<string, string>()
  const files: F[] = []
  for (const file of changed) {
    const own = credentialReason(file.path)
    const old = file.from === undefined ? undefined : credentialReason(file.from)
    // A source renamed on disk into a withheld name, which the snapshot records as a deletion.
    const into = Object.hasOwn(renamedInto, file.path) ? renamedInto[file.path] : undefined
    if (own === undefined && old === undefined) {
      if (into === undefined) {
        files.push(file)
      } else {
        reasons.set(file.path, `renamed to ${into}, ${credentialReason(into)}`)
      }
      continue
    }
    reasons.set(file.path, own ?? `${file.status} from ${file.from}, ${old}`)
    if (file.from !== undefined && !reasons.has(file.from)) {
      reasons.set(file.from, old ?? `${file.status} to ${file.path}, ${own}`)
    }
  }
  for (const file of unread) {
    const reason = credentialReason(file)
    if (reason !== undefined && !reasons.has(file)) {
      reasons.set(file, `${reason}, left out of the snapshot unread`)
    }
  }
  // Paths are unique, so no two compare equal. Byte order, as Git lists them.
  const withheld = [...reasons]
    .toSorted(([a], [b]) => (a < b ? -1 : 1))
    .map(([file, reason]) => ({ path: file, reason }))
  return { files, withheld }
}

// Why the review withholds this file, by the change that produced it or by its name. Undefined when it may be read.
export const withheldFor = (withheld: readonly WithheldFile[], file: string) =>
  withheld.find((item) => item.path === file)?.reason ?? credentialReason(file)

export const withheldNote = (file: string, reason: string) =>
  `[withheld: ${file} is ${reason}. The reviewer does not read its contents.]`
