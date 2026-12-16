import { existsSync, readFileSync, readdirSync, realpathSync } from "node:fs"
import paths from "node:path"
import { z } from "zod"

const manifest = z.object({
  name: z.string(),
  version: z.string(),
  exports: z.unknown().optional(),
  types: z.string().optional(),
  typings: z.string().optional(),
})

export interface Installed {
  root: string
  name: string
  version: string
  types: string | undefined
  exports: string[]
  files: string[]
}

const declaration = /\.d\.[cm]?ts$/u

// Accept paths from the package inventory only. Do not descend into symlinks or dependencies.
const filesOf = (root: string) => {
  const files: string[] = []
  const directories = [""]
  for (const dir of directories) {
    for (const entry of readdirSync(paths.join(root, dir), { withFileTypes: true })) {
      const { name } = entry
      if (name.startsWith(".") || name === "node_modules") {
        continue
      }
      const path = dir ? `${dir}/${name}` : name
      if (entry.isDirectory()) {
        directories.push(path)
      } else if (entry.isFile() && declaration.test(name)) {
        files.push(path)
      }
    }
  }
  return files.toSorted((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b))
}

export const installed = (workspace: string, name: string): Installed | undefined => {
  let dir = workspace
  while (true) {
    const candidate = paths.join(dir, "node_modules", name)
    if (existsSync(paths.join(candidate, "package.json"))) {
      const root = realpathSync(candidate)
      const pkg = manifest.parse(JSON.parse(readFileSync(paths.join(root, "package.json"), "utf8")))
      if (pkg.name !== name) {
        return undefined
      }
      const keys = Object.keys(pkg.exports ?? {}).filter((key) => key.startsWith("."))
      return {
        root,
        name,
        version: pkg.version,
        types: pkg.types ?? pkg.typings,
        exports: keys.slice(0, 60),
        files: filesOf(root),
      }
    }
    const parent = paths.dirname(dir)
    if (parent === dir) {
      return undefined
    }
    dir = parent
  }
}

export const localDeclaration = (pkg: Installed, absolute: string) => {
  const path = paths.relative(pkg.root, absolute).split(paths.sep).join("/")
  return pkg.files.includes(path) ? path : undefined
}

const lines = (pkg: Installed, path: string) => readFileSync(paths.join(pkg.root, path), "utf8").split(/\r?\n/u)

export const read = (pkg: Installed, path: string, line: number, column = 1) => {
  if (!pkg.files.includes(path)) {
    return undefined
  }
  const window = lines(pkg, path).slice(line - 1, line + 79)
  if (column > 1 && column > (window[0]?.length ?? 0)) {
    return undefined
  }
  return window
    .map((text, i) => {
      const offset = i === 0 ? column - 1 : 0
      return `${line + i} ${text.slice(offset, offset + 500)}`
    })
    .join("\n")
    .slice(0, 8000)
}

const exported = /^\s*export\b/u

export const search = (pkg: Installed, symbol: string) => {
  const hits: string[] = []
  const other: string[] = []
  for (const path of pkg.files) {
    let found = 0
    for (const [index, text] of lines(pkg, path).entries()) {
      const match = text.indexOf(symbol)
      if (match === -1) {
        continue
      }
      const priority = exported.test(text)
      if (priority || other.length < 20) {
        const start = Math.max(0, match - Math.floor((260 - symbol.length) / 2))
        const row = `${path}:${index + 1}:${match + 1} ${text.slice(start, start + 260).trim()}`
        if (priority) {
          hits.push(row)
          if (hits.length === 20) {
            return hits
          }
          if (++found === 4) {
            break
          }
        } else {
          other.push(row)
        }
      }
    }
  }
  return [...hits, ...other].slice(0, 20)
}
