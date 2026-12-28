import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const WEB_ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)))
const DIST_DIR = path.join(WEB_ROOT, "dist")
const DOCS_DIR = path.join(WEB_ROOT, "src", "content", "docs")
const SIDEBAR_HTML_PATH = path.join(DIST_DIR, "start", "getting-started", "index.html")

const SLOP_PATTERN =
  /\b(?<word>additionally|crucial|delve|enhance|foster|landscape|pivotal|showcase|testament|underscore|vibrant|leverage|utilize|seamlessly|elevate|unlock|substrate|paradigm|harness|scaffolding)\b/iu
const EMOJI_PATTERN = /\p{Extended_Pictographic}/u
const BROKEN_RELATIVE_LINK_PATTERN = /(?:\.\.\/(?:design|guides|specs)\/|\]\((?:[^)#\s]+\.mdx?(?:#[^)]*)?)\))/u
const REDIRECT_META_PATTERN =
  /<meta\s+http-equiv=(?:"refresh"|'refresh')[^>]*\bcontent=(?:"[^"]*url=(?<dq>[^"]+)"|'[^']*url=(?<sq>[^']+)')/iu
const LEAKED_INTERPOLATION_PATTERN =
  /\{(?:LEDGER\.|SPEC_|NODE_|BUN_|RUNTIME_|LICENSE_|REPO_URL|RELEASES_URL|CHANGELOG_URL|ISSUES_URL)/u
const SITE_ORIGIN = "https://spindle.tools"
const FORBIDDEN_MARKDOWN_MARKERS = ["<svg", "<starlight-", "Section titled", "Terminal window", "sl-anchor-link"]
const INTERNAL_MD_LINK_PATTERN = /https:\/\/spindle\.tools\/(?<path>[^)\s#]+\.md)(?:#[^)\s]*)?/gu
const MULTILINE_TS_FENCE_PATTERN = /```ts\r?\n[\s\S]*?\r?\n[\s\S]*?```/u
const CONFORMANCE_TOTAL_PATTERN = /Total tracked\s*\|\s*\d+/u

const OUTSIDE_CODE_MARKERS = [
  ":::note",
  ":::tip",
  ":::caution",
  ":::danger",
  "&lt;Aside",
  "&lt;TabItem",
  "&lt;FileTree",
  "&amp;amp;",
  "&amp;lt;",
  "&amp;gt;",
]

const walkFiles = (dir, out = []) => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      walkFiles(full, out)
    } else if (entry.isFile()) {
      out.push(full)
    }
  }
  return out
}

const collectDocSlugs = () => {
  const files = walkFiles(DOCS_DIR)
  const slugs = []
  for (const file of files) {
    if (!file.endsWith(".md") && !file.endsWith(".mdx")) {
      continue
    }
    const rel = file.slice(DOCS_DIR.length + 1).replaceAll("\\", "/")
    if (rel === "index.md" || rel === "index.mdx") {
      continue
    }
    slugs.push(rel.replace(/\.(?:mdx|md)$/u, ""))
  }
  return slugs.toSorted()
}

const stripNonProse = (source) => {
  const lines = source.split(/\r?\n/u)
  let startLineIndex = 0
  if (lines[0]?.trim() === "---") {
    const closingIndex = lines.findIndex((line, idx) => idx > 0 && line.trim() === "---")
    if (closingIndex !== -1) {
      startLineIndex = closingIndex + 1
    }
  }

  const proseLines = []
  let inFence = false
  let fenceChar = ""
  let fenceLength = 0

  for (let index = startLineIndex; index < lines.length; index += 1) {
    const rawLine = lines[index] ?? ""
    const trimmed = rawLine.trim()
    if (inFence) {
      const closeMatch = /^(?<fence>`{3,}|~{3,})\s*$/u.exec(trimmed)
      if (closeMatch) {
        const fence = closeMatch.groups?.fence ?? ""
        const [firstChar = ""] = fence
        if (firstChar === fenceChar && fence.length >= fenceLength) {
          inFence = false
          fenceChar = ""
          fenceLength = 0
        }
      }
      continue
    } else {
      const openMatch = /^(?<fence>`{3,}|~{3,})/u.exec(trimmed)
      if (openMatch) {
        const fence = openMatch.groups?.fence ?? ""
        const [firstChar = ""] = fence
        inFence = true
        fenceChar = firstChar
        fenceLength = fence.length
        continue
      }
    }

    if (/^import\s+/u.test(trimmed) || /^<\/?[A-Za-z][^>]*>$/u.test(trimmed)) {
      continue
    }

    const cleaned = rawLine
      .replaceAll(/`[^`]*`/gu, "")
      .replaceAll(/\{[^}]*\}/gu, "")
      .replaceAll(/<[^>]+>/gu, "")
    proseLines.push({ lineNumber: index + 1, text: cleaned })
  }

  return proseLines
}

const resolveDistHtmlTarget = (pathname) => {
  const [clean] = pathname.split("?")
  const decoded = decodeURIComponent(clean)
  const direct = path.join(DIST_DIR, decoded)
  if (existsSync(direct) && statSync(direct).isFile()) {
    return direct
  }
  const trimmed = decoded.replaceAll(/^\/+|\/+$/gu, "")
  const indexHtml =
    trimmed.length === 0 ? path.join(DIST_DIR, "index.html") : path.join(DIST_DIR, trimmed, "index.html")
  if (existsSync(indexHtml) && statSync(indexHtml).isFile()) {
    return indexHtml
  }
  return null
}

const extractIds = (html) => {
  const ids = new Set()
  for (const match of html.matchAll(/\bid=(?:"(?<dq>[^"]+)"|'(?<sq>[^']+)')/gu)) {
    const id = match.groups?.dq ?? match.groups?.sq
    if (id) {
      ids.add(id)
    }
  }
  return ids
}

const extractRenderedSidebarSlugs = (failures) => {
  if (!existsSync(SIDEBAR_HTML_PATH)) {
    failures.push(`Missing sidebar HTML source at ${SIDEBAR_HTML_PATH}`)
    return new Set()
  }
  const html = readFileSync(SIDEBAR_HTML_PATH, "utf8")
  const navMatch = /<nav\b[^>]*\baria-label="Main"[^>]*>(?<nav>[\s\S]*?)<\/nav>/iu.exec(html)
  const navBody = navMatch?.groups?.nav ?? ""
  const topLevelMatch = /<ul\b[^>]*\bclass="[^"]*top-level[^"]*"[^>]*>(?<list>[\s\S]*$)/iu.exec(navBody)
  const listHtml = topLevelMatch?.groups?.list ?? ""
  if (!listHtml) {
    failures.push(`Could not extract Starlight sidebar links from ${SIDEBAR_HTML_PATH}`)
    return new Set()
  }

  const slugs = new Set()
  for (const match of listHtml.matchAll(/<a\b[^>]*\bhref=(?:"(?<dq>[^"]+)"|'(?<sq>[^']+)')/giu)) {
    const href = match.groups?.dq ?? match.groups?.sq ?? ""
    if (!href.startsWith("/")) {
      continue
    }
    const [withoutHash] = href.split("#")
    const [clean] = withoutHash.split("?")
    const slug = clean.replaceAll(/^\/+|\/+$/gu, "")
    if (slug.length > 0) {
      slugs.add(slug)
    }
  }
  return slugs
}

const checkSidebarCoverage = (failures) => {
  const sidebarSlugs = extractRenderedSidebarSlugs(failures)
  const docSlugs = collectDocSlugs()

  for (const slug of docSlugs) {
    if (!sidebarSlugs.has(slug)) {
      failures.push(`Orphan doc page "${slug}" does not appear in rendered sidebar navigation`)
    }
    const target = path.join(DIST_DIR, slug, "index.html")
    if (!existsSync(target)) {
      failures.push(`Doc page "${slug}" missing built HTML ${target}`)
    }
  }

  const pagefindPath = path.join(DIST_DIR, "pagefind", "pagefind.js")
  if (!existsSync(pagefindPath)) {
    failures.push(`Missing Pagefind search index at ${pagefindPath}`)
  }

  const homePath = path.join(DIST_DIR, "index.html")
  if (existsSync(homePath)) {
    const homeHtml = readFileSync(homePath, "utf8")
    const primaryNav = /<nav\b[^>]*\baria-label="Primary"[^>]*>(?<nav>[\s\S]*?)<\/nav>/iu.exec(homeHtml)
    const primaryNavBody = primaryNav?.groups?.nav ?? ""
    if (!primaryNavBody.includes('href="/start/getting-started/"') || !primaryNavBody.includes(">Docs<")) {
      failures.push(`${homePath}: missing Docs link in primary header nav`)
    }
    if (!primaryNavBody.includes('href="/evaluate/why-spindle/"') || !primaryNavBody.includes(">Evaluate<")) {
      failures.push(`${homePath}: missing Evaluate link in primary header nav`)
    }
  }

  return docSlugs
}

const checkHtmlLinks = (htmlFile, html, getIdsForFile, failures) => {
  let linkCount = 0
  for (const match of html.matchAll(/<a\b[^>]*\bhref=(?:"(?<dq>[^"]+)"|'(?<sq>[^']+)')/giu)) {
    const href = match.groups?.dq ?? match.groups?.sq ?? ""
    if (!href.startsWith("/") && !href.startsWith("#")) {
      continue
    }
    linkCount += 1
    const hashIndex = href.indexOf("#")
    const pathPart = hashIndex === -1 ? href : href.slice(0, hashIndex)
    const fragment = hashIndex === -1 ? "" : href.slice(hashIndex + 1)
    const targetFile = pathPart.length === 0 ? htmlFile : resolveDistHtmlTarget(pathPart)
    if (!targetFile) {
      failures.push(`${htmlFile}: broken internal link "${href}"`)
      continue
    }
    if (fragment.length > 0 && targetFile.endsWith(".html")) {
      const ids = getIdsForFile(targetFile)
      if (!ids.has(fragment) && !ids.has(decodeURIComponent(fragment))) {
        failures.push(`${htmlFile}: broken anchor "${href}" (id "${fragment}" missing in ${targetFile})`)
      }
    }
  }
  return linkCount
}

const hasMetaDescription = (html) => {
  const direct = /<meta\s+name=(?:"description"|'description')\s+content=(?:"(?<dq>[^"]+)"|'(?<sq>[^']+)')/iu.exec(html)
  const reversed = /<meta\s+content=(?:"(?<dq>[^"]+)"|'(?<sq>[^']+)')\s+name=(?:"description"|'description')/iu.exec(
    html,
  )
  const value = direct?.groups?.dq ?? direct?.groups?.sq ?? reversed?.groups?.dq ?? reversed?.groups?.sq ?? ""
  return value.trim().length > 0
}

const checkHtmlMetadata = (htmlFile, html, failures) => {
  const titleMatch = /<title>(?<title>[^<]+)<\/title>/iu.exec(html)
  if (!titleMatch || (titleMatch.groups?.title ?? "").trim().length === 0) {
    failures.push(`${htmlFile}: missing or empty <title>`)
  }
  if (htmlFile.endsWith("/404.html")) {
    return
  }
  if (!hasMetaDescription(html)) {
    failures.push(`${htmlFile}: missing or empty <meta name="description">`)
  }
  const h1Matches = [...html.matchAll(/<h1\b/giu)]
  if (h1Matches.length !== 1) {
    failures.push(`${htmlFile}: expected exactly 1 <h1>, found ${h1Matches.length}`)
  }
}

const checkHtmlMarkup = (htmlFile, html, failures) => {
  if (/<p\b[^>]*>\s*<p\b/iu.test(html)) {
    failures.push(`${htmlFile}: nested <p><p> markup detected`)
  }
  if (LEAKED_INTERPOLATION_PATTERN.test(html)) {
    failures.push(`${htmlFile}: leaked uninterpolated JSX facts token`)
  }
  const withoutCode = html.replaceAll(/<pre\b[\s\S]*?<\/pre>/giu, "").replaceAll(/<code\b[\s\S]*?<\/code>/giu, "")
  for (const marker of OUTSIDE_CODE_MARKERS) {
    if (withoutCode.includes(marker)) {
      failures.push(`${htmlFile}: leaked raw directive, entity, or component syntax (${marker})`)
    }
  }
  for (const match of html.matchAll(/<starlight-file-tree\b[\s\S]*?<\/starlight-file-tree>/giu)) {
    const listItems = [...match[0].matchAll(/<li\b/giu)]
    if (listItems.length < 2) {
      failures.push(
        `${htmlFile}: collapsed <FileTree> detected (expected multiple <li> items, found ${listItems.length})`,
      )
    }
  }
  for (const match of html.matchAll(/<svg\b[^>]*\brole=(?:"img"|'img')[^>]*>(?<svg>[\s\S]*?)<\/svg>/giu)) {
    const svgBody = match.groups?.svg ?? ""
    if (!/<title\b/iu.test(svgBody) || !/<desc\b/iu.test(svgBody)) {
      failures.push(`${htmlFile}: accessible SVG with role="img" must include both <title> and <desc>`)
    }
  }
}

const checkAlternateMarkdownLink = (htmlFile, html, failures) => {
  const relPath = path.relative(DIST_DIR, htmlFile).replaceAll("\\", "/")
  if (relPath === "404.html") {
    if (html.includes('type="text/markdown"')) {
      failures.push(`${htmlFile}: 404 page must not include an alternate text/markdown link`)
    }
    return
  }

  let expectedMdPath
  if (relPath === "index.html") {
    expectedMdPath = "/index.md"
  } else if (relPath.endsWith("/index.html")) {
    expectedMdPath = `/${relPath.slice(0, -"/index.html".length)}.md`
  } else {
    return
  }

  const expectedHref = `${SITE_ORIGIN}${expectedMdPath}`
  const expectedTag = `<link rel="alternate" type="text/markdown" href="${expectedHref}"`
  if (!html.includes(expectedTag)) {
    failures.push(`${htmlFile}: missing alternate Markdown link for ${expectedHref}`)
  }
}

const checkInternalMarkdownLinks = (label, content, failures) => {
  for (const match of content.matchAll(INTERNAL_MD_LINK_PATTERN)) {
    const mdRelPath = match.groups?.path ?? ""
    if (!existsSync(path.join(DIST_DIR, mdRelPath))) {
      failures.push(`${label}: broken internal Markdown link "${match[0]}"`)
    }
  }
}

const checkMarkdownContent = (label, content, failures) => {
  if (LEAKED_INTERPOLATION_PATTERN.test(content)) {
    failures.push(`${label}: leaked uninterpolated JSX facts token`)
  }
  for (const marker of FORBIDDEN_MARKDOWN_MARKERS) {
    if (content.includes(marker)) {
      failures.push(`${label}: contains forbidden HTML or Starlight artifact "${marker}"`)
    }
  }
  checkInternalMarkdownLinks(label, content, failures)
}

const checkRobotsTxt = (failures) => {
  const robotsPath = path.join(DIST_DIR, "robots.txt")
  if (!existsSync(robotsPath)) {
    failures.push(`Missing robots.txt at ${robotsPath}`)
    return
  }
  const robots = readFileSync(robotsPath, "utf8")
  if (!robots.includes("User-agent: *") || !robots.includes(`Sitemap: ${SITE_ORIGIN}/sitemap-index.xml`)) {
    failures.push(`${robotsPath}: missing expected User-agent or Sitemap directive`)
  }
}

const checkLlmsIndex = (docSlugs, failures) => {
  const llmsTxtPath = path.join(DIST_DIR, "llms.txt")
  if (!existsSync(llmsTxtPath)) {
    failures.push(`Missing llms.txt at ${llmsTxtPath}`)
    return
  }
  const llmsTxt = readFileSync(llmsTxtPath, "utf8")
  if (llmsTxt.trim().length === 0) {
    failures.push(`${llmsTxtPath}: file is empty`)
  }
  const expectedLinks = [
    `${SITE_ORIGIN}/llms-full.txt`,
    `${SITE_ORIGIN}/index.md`,
    ...docSlugs.map((slug) => `${SITE_ORIGIN}/${slug}.md`),
  ]
  for (const expectedLink of expectedLinks) {
    if (!llmsTxt.includes(expectedLink)) {
      failures.push(`${llmsTxtPath}: missing link to ${expectedLink}`)
    }
  }
  checkInternalMarkdownLinks(llmsTxtPath, llmsTxt, failures)
}

const SAMPLE_MARKDOWN_CHECKS = [
  {
    relPath: "index.md",
    check: (content) => content.includes("spindle init demo") && content.includes("1. Agent project"),
    message: "missing expected hero or diagram fallback content",
  },
  {
    relPath: path.join("tutorials", "first-tool.md"),
    check: (content) =>
      MULTILINE_TS_FENCE_PATTERN.test(content) && content.includes("convert_temp") && content.includes("defineTool"),
    message: "expected multi-line ```ts block with convert_temp and defineTool",
  },
  {
    relPath: path.join("reference", "runtime-and-conformance.md"),
    check: (content) => content.includes("covered") && CONFORMANCE_TOTAL_PATTERN.test(content),
    message: "missing resolved conformance ledger counts",
  },
]

const checkSampleMarkdownPages = (failures) => {
  for (const { relPath, check, message } of SAMPLE_MARKDOWN_CHECKS) {
    const filePath = path.join(DIST_DIR, relPath)
    if (existsSync(filePath) && !check(readFileSync(filePath, "utf8"))) {
      failures.push(`${filePath}: ${message}`)
    }
  }
}

const checkLlmArtifacts = (docSlugs, failures) => {
  checkRobotsTxt(failures)
  const allSlugs = ["", ...docSlugs]

  for (const slug of allSlugs) {
    const mdRelPath = slug === "" ? "index.md" : `${slug}.md`
    const mdPath = path.join(DIST_DIR, mdRelPath)
    if (!existsSync(mdPath)) {
      failures.push(`Missing generated Markdown file ${mdPath}`)
      continue
    }
    const content = readFileSync(mdPath, "utf8")
    if (content.trim().length === 0 || !content.startsWith("# ")) {
      failures.push(`${mdPath}: generated Markdown must be non-empty and start with "# "`)
    }
    checkMarkdownContent(mdPath, content, failures)
  }

  checkLlmsIndex(docSlugs, failures)

  const llmsFullPath = path.join(DIST_DIR, "llms-full.txt")
  if (existsSync(llmsFullPath)) {
    const llmsFull = readFileSync(llmsFullPath, "utf8")
    if (llmsFull.trim().length === 0) {
      failures.push(`${llmsFullPath}: file is empty`)
    }
    checkMarkdownContent(llmsFullPath, llmsFull, failures)
  } else {
    failures.push(`Missing llms-full.txt at ${llmsFullPath}`)
  }

  checkSampleMarkdownPages(failures)
  return allSlugs.length
}

const checkHtmlFile = (htmlFile, getIdsForFile, failures) => {
  const html = readFileSync(htmlFile, "utf8")
  const redirectMatch = REDIRECT_META_PATTERN.exec(html)
  if (redirectMatch && !html.includes("<main")) {
    const target = (redirectMatch.groups?.dq ?? redirectMatch.groups?.sq ?? "").trim()
    if (!target.startsWith("http://") && !target.startsWith("https://")) {
      const [pathOnly] = target.split("#")
      if (!resolveDistHtmlTarget(pathOnly)) {
        failures.push(`${htmlFile}: redirect target "${target}" does not exist in dist/`)
      }
    }
    return checkHtmlLinks(htmlFile, html, getIdsForFile, failures)
  }

  checkHtmlMetadata(htmlFile, html, failures)
  checkHtmlMarkup(htmlFile, html, failures)
  checkAlternateMarkdownLink(htmlFile, html, failures)
  return checkHtmlLinks(htmlFile, html, getIdsForFile, failures)
}

const checkProseDocs = (failures) => {
  for (const docFile of walkFiles(DOCS_DIR)) {
    if (!docFile.endsWith(".md") && !docFile.endsWith(".mdx")) {
      continue
    }
    const raw = readFileSync(docFile, "utf8")
    if (BROKEN_RELATIVE_LINK_PATTERN.test(raw)) {
      failures.push(`${docFile}: contains broken relative markdown doc link`)
    }
    for (const { lineNumber, text } of stripNonProse(raw)) {
      if (text.includes("\u2014") || text.includes("\u2013")) {
        failures.push(`${docFile}:${lineNumber}: prose contains em dash or en dash`)
      }
      const slopMatch = SLOP_PATTERN.exec(text)
      if (slopMatch) {
        failures.push(`${docFile}:${lineNumber}: prose contains banned slop word "${slopMatch.groups?.word ?? ""}"`)
      }
      const emojiMatch = EMOJI_PATTERN.exec(text)
      if (emojiMatch) {
        failures.push(`${docFile}:${lineNumber}: prose contains decorative emoji "${emojiMatch[0]}"`)
      }
    }
  }
}

const main = () => {
  const failures = []
  if (existsSync(DIST_DIR)) {
    const docSlugs = checkSidebarCoverage(failures)
    const htmlFiles = walkFiles(DIST_DIR).filter((file) => file.endsWith(".html"))
    const idCache = new Map()
    const getIdsForFile = (filePath) => {
      const cached = idCache.get(filePath)
      if (cached) {
        return cached
      }
      const ids = extractIds(readFileSync(filePath, "utf8"))
      idCache.set(filePath, ids)
      return ids
    }

    let linkCount = 0
    for (const htmlFile of htmlFiles) {
      linkCount += checkHtmlFile(htmlFile, getIdsForFile, failures)
    }

    const mdCount = checkLlmArtifacts(docSlugs, failures)
    checkProseDocs(failures)
    if (failures.length === 0) {
      console.log(
        `verify-site: OK (${htmlFiles.length} built HTML pages, ${docSlugs.length} sidebar docs, ${mdCount} Markdown pages, ${linkCount} internal links verified)`,
      )
      return
    }
  } else {
    failures.push(`Missing build directory ${DIST_DIR}. Run pnpm --filter spindle-web build first.`)
  }

  for (const failure of failures) {
    console.error(`FAIL: ${failure}`)
  }
  process.exitCode = 1
}

main()
