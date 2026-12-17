import { createHash } from "node:crypto"
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs"
import path from "node:path"

const PACKAGE_NAME_RE = /^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/iu
const DECLARATION_FILE_RE = /\.d\.[cm]?ts$/iu
const IMPORT_SPECIFIER_RE = /\b(?:import|export)\b[^"']*?\bfrom\s+["'](?<specifier>[^"']+)["']/gu

export interface InstalledPackage {
  readonly name: string
  readonly version: string
  readonly rootDir: string
  readonly packageJson: Record<string, unknown>
}

export const getTargetRepo = (): string => path.resolve(process.env.TARGET_REPO ?? process.cwd())

export const isValidPackageName = (packageName: string): boolean => PACKAGE_NAME_RE.test(packageName.trim())

export const resolveInstalledPackage = (packageName: string): InstalledPackage | null => {
  const normalized = packageName.trim()
  if (!isValidPackageName(normalized)) {
    return null
  }
  const segments = normalized.split("/")
  let current = getTargetRepo()

  while (true) {
    const candidate = path.join(current, "node_modules", ...segments)
    const pkgJsonPath = path.join(candidate, "package.json")
    if (existsSync(pkgJsonPath)) {
      const rootDir = realpathSync(candidate)
      const packageJson = JSON.parse(readFileSync(pkgJsonPath, "utf8")) as Record<string, unknown>
      const version = typeof packageJson.version === "string" ? packageJson.version : "0.0.0"
      return { name: normalized, version, rootDir, packageJson }
    }
    const parent = path.dirname(current)
    if (parent === current) {
      return null
    }
    current = parent
  }
}

export const listDeclarationFiles = (rootDir: string, limit = Number.POSITIVE_INFINITY): string[] => {
  const all: string[] = []
  const queue: string[] = [rootDir]

  while (queue.length > 0) {
    const dir = queue.shift()
    if (dir === undefined) {
      break
    }
    const entries = readdirSync(dir, { withFileTypes: true }).toSorted((a, b) => a.name.localeCompare(b.name))
    const subdirs: string[] = []
    for (const entry of entries) {
      if (entry.name === "node_modules" || entry.name.startsWith(".")) {
        continue
      }
      const fullPath = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        subdirs.push(fullPath)
      } else if (entry.isFile() && DECLARATION_FILE_RE.test(entry.name)) {
        all.push(path.relative(rootDir, fullPath).split(path.sep).join("/"))
      }
    }
    for (const subdir of subdirs) {
      queue.push(subdir)
    }
  }

  const dtsSet = new Set(all)
  const deduped = all.filter((file) => !file.endsWith(".d.cts") || !dtsSet.has(file.replace(/\.d\.cts$/u, ".d.ts")))

  const sorted = deduped.toSorted((a, b) => {
    const internalA = a.includes("/internal/") ? 1 : 0
    const internalB = b.includes("/internal/") ? 1 : 0
    if (internalA !== internalB) {
      return internalA - internalB
    }
    const depthA = a.split("/").length
    const depthB = b.split("/").length
    if (depthA !== depthB) {
      return depthA - depthB
    }
    return a.localeCompare(b)
  })

  return sorted.slice(0, limit)
}

export const resolveDeclarationPath = (rootDir: string, relativePath: string): string | null => {
  const cleaned = relativePath.trim().replaceAll("\\", "/")
  if (cleaned.length === 0 || cleaned.startsWith("/") || cleaned.includes("\0")) {
    return null
  }
  const candidate = path.resolve(rootDir, cleaned)
  if (!existsSync(candidate)) {
    return null
  }
  const realCandidate = realpathSync(candidate)
  if (realCandidate !== rootDir && !realCandidate.startsWith(`${rootDir}${path.sep}`)) {
    return null
  }
  if (!lstatSync(realCandidate).isFile()) {
    return null
  }
  if (!DECLARATION_FILE_RE.test(realCandidate) && !realCandidate.endsWith(`${path.sep}package.json`)) {
    return null
  }
  return realCandidate
}

export const hashSnippet = (code: string): string => createHash("sha256").update(code.trim()).digest("hex").slice(0, 16)

export const extractImportSpecifiers = (code: string): string[] => {
  const seen = new Set<string>()
  for (const match of code.matchAll(IMPORT_SPECIFIER_RE)) {
    const specifier = match.groups?.specifier?.trim()
    if (specifier) {
      seen.add(specifier)
    }
  }
  return [...seen]
}

export const snippetImportsPackage = (code: string, packageName: string): boolean => {
  const normalized = packageName.trim()
  return extractImportSpecifiers(code).some(
    (specifier) => specifier === normalized || specifier.startsWith(`${normalized}/`),
  )
}
