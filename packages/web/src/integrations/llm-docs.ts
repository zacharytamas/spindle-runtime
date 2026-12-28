import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"

import type { AstroIntegration } from "astro"
import type { Element, ElementContent, Root, RootContent } from "hast"
import { matches, select, selectAll } from "hast-util-select"
import { toString } from "hast-util-to-string"
import rehypeParse from "rehype-parse"
import rehypeRemark from "rehype-remark"
import remarkGfm from "remark-gfm"
import remarkStringify from "remark-stringify"
import { unified } from "unified"
import { remove } from "unist-util-remove"

interface SidebarSection {
  readonly label: string
  readonly items: readonly { readonly slug: string }[]
}

interface OptionalLink {
  readonly label: string
  readonly url: string
  readonly description: string
}

interface LlmDocsOptions {
  readonly title: string
  readonly description: string
  readonly summary: string
  readonly sidebar: readonly SidebarSection[]
  readonly optionalLinks?: readonly OptionalLink[]
}

interface RenderedPage {
  readonly slug: string
  readonly title: string
  readonly description: string
  readonly markdownPath: string
  readonly canonicalHtmlUrl: string
  readonly canonicalMarkdownUrl: string
  readonly markdown: string
}

const CHROME_SELECTORS = [
  "footer",
  "script",
  "style",
  "link",
  "button",
  ".sr-only",
  "a.sl-anchor-link",
  ".copy",
  ".sp-showcase-dot",
  ".sp-eyebrow",
  "svg",
]

const htmlParser = unified().use(rehypeParse)
const hastToMarkdown = unified()
  .use(rehypeRemark)
  .use(remarkGfm)
  .use(remarkStringify, { bullet: "-", fences: true, listItemIndent: "one" })

const makeElement = (tagName: string, children: ElementContent[], properties: Element["properties"] = {}): Element => ({
  type: "element",
  tagName,
  properties,
  children,
})

const makeText = (value: string): ElementContent => ({
  type: "text",
  value,
})

const selectText = (selector: string, root: Root | Element): string => {
  const el = select(selector, root)
  return el ? toString(el).trim() : ""
}

const withBoldTitle = (title: string, body: ElementContent[]): ElementContent[] =>
  title.length > 0 ? [makeElement("p", [makeElement("strong", [makeText(title)])]), ...body] : body

const getClassList = (el: Element): string[] => {
  const { className } = el.properties
  if (Array.isArray(className)) {
    return className.filter((item): item is string => typeof item === "string")
  }
  return []
}

const replaceMatching = (
  node: Root | Element,
  predicate: (el: Element) => boolean,
  build: (el: Element) => Element | null,
): void => {
  const nextChildren: (RootContent | ElementContent)[] = []
  for (const child of node.children) {
    if (child.type !== "element") {
      nextChildren.push(child)
      continue
    }
    if (predicate(child)) {
      const replacement = build(child)
      if (replacement) {
        nextChildren.push(replacement)
      }
      continue
    }
    replaceMatching(child, predicate, build)
    nextChildren.push(child)
  }
  node.children = nextChildren as Element["children"]
}

const stripChrome = (tree: Root): void => {
  remove(tree, (node) => {
    if (node.type === "comment") {
      return true
    }
    if (node.type !== "element") {
      return false
    }
    return CHROME_SELECTORS.some((selector) => matches(selector, node as RootContent))
  })

  let removedH1 = false
  remove(tree, (node) => {
    if (!removedH1 && node.type === "element" && matches("h1", node as RootContent)) {
      removedH1 = true
      return true
    }
    return false
  })
}

const transformHero = (tree: Root): void => {
  replaceMatching(
    tree,
    (el) => matches(".sp-hero-badges", el),
    (el) => {
      const badges = el.children
        .filter((child): child is Element => child.type === "element")
        .map((badge) => toString(badge).trim())
        .filter((text) => text.length > 0)
      return badges.length === 0 ? null : makeElement("p", [makeText(badges.join(" | "))])
    },
  )

  replaceMatching(
    tree,
    (el) => matches(".sp-hero-actions, .sp-callout-actions", el),
    (el) => {
      const items = selectAll("a", el).map((link) => {
        const { href } = link.properties
        const label = toString(link).trim()
        return makeElement("li", [makeElement("a", [makeText(label)], typeof href === "string" ? { href } : {})])
      })
      return items.length === 0 ? null : makeElement("ul", items)
    },
  )

  replaceMatching(
    tree,
    (el) => matches(".sp-showcase-header", el),
    (el) => {
      const label = selectText(".sp-showcase-label", el)
      return label.length === 0 ? null : makeElement("div", withBoldTitle(label, []))
    },
  )
}

const transformDiagrams = (tree: Root): void => {
  replaceMatching(
    tree,
    (el) => matches("figure.sp-diagram-frame", el),
    (el) => {
      const children: ElementContent[] = withBoldTitle(selectText(".sp-diagram-title", el), [])

      const items = selectAll("dl > div", el).map((entry) => {
        const dd = select("dd", entry)
        const label = selectText("dt", entry)
        const ddChildren = dd ? dd.children : []
        const content: ElementContent[] =
          label.length > 0 ? [makeElement("strong", [makeText(label)]), makeText(": "), ...ddChildren] : [...ddChildren]
        return makeElement("li", content)
      })
      if (items.length > 0) {
        children.push(makeElement("ul", items))
      }

      const captionText = selectText("figcaption.sp-diagram-caption", el)
      if (captionText.length > 0) {
        children.push(makeElement("p", [makeElement("em", [makeText(captionText)])]))
      }

      return makeElement("div", children)
    },
  )
}

const extractExpressiveCode = (el: Element): { readonly lang: string; readonly code: string } => {
  const pre = select("pre", el)
  const codeEl = select("code", el)
  const rawLang = pre?.properties.dataLanguage
  let lang = typeof rawLang === "string" ? rawLang : ""
  const lineElements = codeEl ? selectAll("div.ec-line", codeEl) : []

  if (lineElements.length === 0) {
    return { lang, code: codeEl ? toString(codeEl) : "" }
  }

  const hasDiffLines =
    lang !== "diff" &&
    lineElements.some((line) => {
      const classes = getClassList(line)
      return classes.includes("ins") || classes.includes("del")
    })
  if (hasDiffLines) {
    lang = "diff"
  }

  const lines = lineElements.map((line) => {
    const codeDiv = select("div.code", line)
    // Expressive Code places a literal newline inside blank .ec-line divs; strip it before joining with "\n".
    const text = toString(codeDiv ?? line).replace(/\r?\n$/u, "")
    if (!hasDiffLines) {
      return text
    }
    const classes = getClassList(line)
    if (classes.includes("ins")) {
      return `+${text}`
    }
    if (classes.includes("del")) {
      return `-${text}`
    }
    return text
  })

  return { lang, code: lines.join("\n") }
}

const transformExpressiveCode = (tree: Root): void => {
  replaceMatching(
    tree,
    (el) => matches(".expressive-code", el),
    (el) => {
      const title = selectText("figcaption .title", el)
      const { lang, code } = extractExpressiveCode(el)
      const children: ElementContent[] = []
      if (title.length > 0) {
        children.push(makeElement("p", [makeElement("code", [makeText(title)])]))
      }
      const codeProps: Element["properties"] = lang.length > 0 ? { className: [`language-${lang}`] } : {}
      children.push(makeElement("pre", [makeElement("code", [makeText(code)], codeProps)]))
      return makeElement("div", children)
    },
  )
}

const transformTabs = (tree: Root): void => {
  replaceMatching(
    tree,
    (el) => matches("starlight-tabs", el),
    (el) => {
      const tabs = selectAll('[role="tab"]', el)
      const panels = selectAll('[role="tabpanel"]', el)
      const children: ElementContent[] = []
      const count = Math.min(tabs.length, panels.length)
      for (let index = 0; index < count; index += 1) {
        const tab = tabs[index]
        const panel = panels[index]
        if (!tab || !panel) {
          continue
        }
        children.push(...withBoldTitle(toString(tab).trim(), panel.children))
      }
      return makeElement("div", children)
    },
  )
}

const transformTitledContainer = (
  tree: Root,
  containerSelector: string,
  titleSelector: string,
  bodySelector: string,
  tagName: string,
  fallbackTitle?: (el: Element) => string,
): void => {
  replaceMatching(
    tree,
    (el) => matches(containerSelector, el),
    (el) => {
      const title = selectText(titleSelector, el) || (fallbackTitle ? fallbackTitle(el) : "")
      const bodyEl = select(bodySelector, el)
      return makeElement(tagName, withBoldTitle(title, bodyEl ? bodyEl.children : []))
    },
  )
}

const transformAsides = (tree: Root): void => {
  transformTitledContainer(
    tree,
    "aside.starlight-aside",
    ".starlight-aside__title",
    ".starlight-aside__content",
    "blockquote",
    (el) => (typeof el.properties.ariaLabel === "string" ? el.properties.ariaLabel.trim() : ""),
  )
}

const transformLinkCards = (tree: Root): void => {
  replaceMatching(
    tree,
    (el) => matches(".sl-link-card", el),
    (el) => {
      const anchor = select("a", el)
      if (!anchor) {
        return null
      }
      const { href } = anchor.properties
      const title = selectText(".title", el) || toString(anchor).trim()
      const description = selectText(".description", el)
      const linkNode = makeElement("a", [makeText(title)], typeof href === "string" ? { href } : {})
      const children: ElementContent[] = description.length > 0 ? [linkNode, makeText(`: ${description}`)] : [linkNode]
      return makeElement("p", children)
    },
  )
}

const transformCards = (tree: Root): void => {
  transformTitledContainer(tree, "article.card", "p.title", ".body", "div")
}

const shouldSkipHref = (href: string): boolean =>
  href.startsWith("#") ||
  href.startsWith("mailto:") ||
  href.startsWith("http://") ||
  href.startsWith("https://") ||
  href.startsWith("//")

const resolveInternalHref = (href: string, site: URL, validSlugs: ReadonlySet<string>): string => {
  if (!href.startsWith("/")) {
    return new URL(href, site).href
  }
  const hashIndex = href.indexOf("#")
  const withoutHash = hashIndex === -1 ? href : href.slice(0, hashIndex)
  const fragment = hashIndex === -1 ? "" : href.slice(hashIndex)
  const [pathPart = ""] = withoutHash.split("?")
  const slug = pathPart.replaceAll(/^\/+|\/+$/gu, "")
  if (!validSlugs.has(slug)) {
    return new URL(href, site).href
  }
  const mdPath = slug === "" ? "/index.md" : `/${slug}.md`
  return `${site.origin}${mdPath}${fragment}`
}

const rewriteLinks = (tree: Root, site: URL, validSlugs: ReadonlySet<string>): void => {
  for (const anchor of selectAll("a", tree)) {
    const { href } = anchor.properties
    if (typeof href !== "string" || href.length === 0 || shouldSkipHref(href)) {
      continue
    }
    anchor.properties.href = resolveInternalHref(href, site, validSlugs)
  }
}

const renderPageMarkdown = async (
  slug: string,
  distDir: string,
  site: URL,
  siteTitle: string,
  validSlugs: ReadonlySet<string>,
): Promise<RenderedPage> => {
  const htmlPath = slug === "" ? path.join(distDir, "index.html") : path.join(distDir, slug, "index.html")
  const html = await readFile(htmlPath, "utf8")
  const doc = htmlParser.parse(html) as Root

  const main = select("main", doc)
  if (!main) {
    throw new Error(`Missing <main> element in ${htmlPath}`)
  }

  const h1 = select("h1", main)
  const titleEl = select("title", doc)
  const titleSuffix = ` | ${siteTitle}`
  const fallbackTitle = titleEl ? toString(titleEl).trim().replace(titleSuffix, "") : slug
  const title = (h1 ? toString(h1).trim() : "") || fallbackTitle

  const descriptionMeta = select('meta[name="description"]', doc)
  const rawDescription = descriptionMeta?.properties.content
  const description = typeof rawDescription === "string" ? rawDescription.trim() : ""

  const fragment: Root = { type: "root", children: [main] }
  stripChrome(fragment)
  transformHero(fragment)
  transformDiagrams(fragment)
  transformExpressiveCode(fragment)
  transformTabs(fragment)
  transformAsides(fragment)
  transformLinkCards(fragment)
  transformCards(fragment)
  rewriteLinks(fragment, site, validSlugs)

  const mdast = await hastToMarkdown.run(fragment)
  const bodyMarkdown = hastToMarkdown.stringify(mdast).trim()

  const htmlPathUrl = slug === "" ? "/" : `/${slug}/`
  const markdownPath = slug === "" ? "/index.md" : `/${slug}.md`
  const canonicalHtmlUrl = new URL(htmlPathUrl, site).href
  const canonicalMarkdownUrl = new URL(markdownPath, site).href

  const lines = [`# ${title}`]
  if (description.length > 0) {
    lines.push(`> ${description}`)
  }
  lines.push(`Source: ${canonicalHtmlUrl}`)
  if (bodyMarkdown.length > 0) {
    lines.push(bodyMarkdown)
  }

  return {
    slug,
    title,
    description,
    markdownPath,
    canonicalHtmlUrl,
    canonicalMarkdownUrl,
    markdown: `${lines.join("\n\n")}\n`,
  }
}

const formatIndexEntry = (page: RenderedPage): string => {
  const desc = page.description.length > 0 ? `: ${page.description}` : ""
  return `- [${page.title}](${page.canonicalMarkdownUrl})${desc}`
}

const buildSidebarSection = (
  section: SidebarSection,
  pagesBySlug: ReadonlyMap<string, RenderedPage>,
): string | null => {
  const links = section.items
    .map((item) => pagesBySlug.get(item.slug))
    .filter((page): page is RenderedPage => page !== undefined)
    .map((page) => formatIndexEntry(page))
  return links.length > 0 ? `## ${section.label}\n\n${links.join("\n")}` : null
}

const buildLlmsIndex = (options: LlmDocsOptions, site: URL, pagesBySlug: ReadonlyMap<string, RenderedPage>): string => {
  const { origin } = site
  const homepage = pagesBySlug.get("")
  const sections = [`# ${options.title}`, `> ${options.description}`, options.summary]

  const fullDocItems = [
    `- [Full documentation](${origin}/llms-full.txt): All ${pagesBySlug.size} documentation pages combined in sidebar order.`,
  ]
  if (homepage) {
    fullDocItems.push(formatIndexEntry(homepage))
  }
  sections.push(`## Full documentation\n\n${fullDocItems.join("\n")}`)

  for (const section of options.sidebar) {
    const rendered = buildSidebarSection(section, pagesBySlug)
    if (rendered) {
      sections.push(rendered)
    }
  }

  const optionalLinks = options.optionalLinks ?? []
  if (optionalLinks.length > 0) {
    const items = optionalLinks.map((link) => `- [${link.label}](${link.url}): ${link.description}`)
    sections.push(`## Optional\n\n${items.join("\n")}`)
  }

  return `${sections.join("\n\n")}\n`
}

const buildLlmsFull = (options: LlmDocsOptions, site: URL, pages: readonly RenderedPage[]): string => {
  const header = [
    `# ${options.title} Documentation`,
    `> ${options.description}`,
    `Index: ${site.origin}/llms.txt`,
  ].join("\n\n")
  const body = pages.map((page) => page.markdown.trimEnd()).join("\n\n---\n\n")
  return `${header}\n\n---\n\n${body}\n`
}

export const spindleLlmDocs = (options: LlmDocsOptions): AstroIntegration => {
  let siteUrl: URL | undefined

  return {
    name: "spindle-llm-docs",
    hooks: {
      "astro:config:done": ({ config }) => {
        if (!config.site) {
          throw new Error("spindleLlmDocs requires `site` to be set in astro.config.mjs")
        }
        siteUrl = new URL(config.site)
      },
      "astro:build:done": async ({ dir, logger }) => {
        if (!siteUrl) {
          throw new Error("spindleLlmDocs missing resolved `site` URL from astro:config:done")
        }

        const distDir = fileURLToPath(dir)
        const orderedSlugs = [""]
        for (const section of options.sidebar) {
          for (const item of section.items) {
            orderedSlugs.push(item.slug)
          }
        }
        const validSlugs = new Set(orderedSlugs)

        const pages: RenderedPage[] = []
        const pagesBySlug = new Map<string, RenderedPage>()
        for (const slug of orderedSlugs) {
          const page = await renderPageMarkdown(slug, distDir, siteUrl, options.title, validSlugs)
          pages.push(page)
          pagesBySlug.set(slug, page)

          const outPath = path.join(distDir, page.markdownPath.slice(1))
          await mkdir(path.dirname(outPath), { recursive: true })
          await writeFile(outPath, page.markdown, "utf8")
        }

        await writeFile(path.join(distDir, "llms.txt"), buildLlmsIndex(options, siteUrl, pagesBySlug), "utf8")
        await writeFile(path.join(distDir, "llms-full.txt"), buildLlmsFull(options, siteUrl, pages), "utf8")
        logger.info(`Generated ${pages.length} Markdown pages, llms.txt, and llms-full.txt`)
      },
    },
  }
}
