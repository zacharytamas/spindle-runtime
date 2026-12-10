// Code execution design note rule 12, kept apart from code-transform.ts so admission does not load the parser.

// The POSIX segments of a path joined onto from, or undefined when .. climbs above the graph root.
export const segments = (path: string, from: readonly string[] = []) => {
  const out = [...from]
  for (const part of path.split("/")) {
    if (part === "..") {
      if (out.length === 0) {
        return undefined
      }
      out.pop()
    } else if (part !== "" && part !== ".") {
      out.push(part)
    }
  }
  return out
}

// The options.modules key an entry filename would have, or undefined when it climbs above the graph root.
export const canonicalEntry = (filename: string) => {
  const path = segments(filename)
  return path && `./${path.join("/")}`
}
