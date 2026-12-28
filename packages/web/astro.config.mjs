// @ts-check
import starlight from "@astrojs/starlight"
import { defineConfig } from "astro/config"

import { CHANGELOG_URL, REPO_URL } from "#web/facts.ts"
import { spindleLlmDocs } from "#web/integrations/llm-docs.ts"

const site = "https://spindle.tools"
const description = "Self-hosted TypeScript runtime for Standard Agent Specification 0.2.0 on Node and Bun."
const sidebar = [
  {
    label: "Start here",
    items: [{ slug: "start/introduction" }, { slug: "start/getting-started" }, { slug: "start/project-layout" }],
  },
  {
    label: "Evaluate Spindle",
    items: [
      { slug: "evaluate/why-spindle" },
      { slug: "evaluate/architecture-and-limits" },
      { slug: "evaluate/portability-and-exit" },
      { slug: "evaluate/license-and-data" },
      { slug: "evaluate/project-and-releases" },
    ],
  },
  {
    label: "Concepts",
    items: [
      { slug: "concepts/standard-agents" },
      { slug: "concepts/sides-and-turns" },
      { slug: "concepts/execution-and-durability" },
      { slug: "concepts/subagents" },
      { slug: "concepts/secrets-and-trust" },
      { slug: "concepts/packaging" },
    ],
  },
  {
    label: "Tutorials",
    items: [
      { slug: "tutorials/first-tool" },
      { slug: "tutorials/refund-triage" },
      { slug: "tutorials/package-api-expert" },
    ],
  },
  {
    label: "Guides",
    items: [
      { slug: "guides/incremental-adoption" },
      { slug: "guides/models-and-providers" },
      { slug: "guides/tools-files-and-skills" },
      { slug: "guides/hooks-handlers-and-effects" },
      { slug: "guides/subagent-workflows" },
      { slug: "guides/code-execution" },
      { slug: "guides/provider-routing" },
      { slug: "guides/coding-agents-and-mcp" },
      { slug: "guides/code-reviewer" },
      { slug: "guides/http-and-websocket-server" },
      { slug: "guides/operations" },
      { slug: "guides/benchmarks" },
      { slug: "guides/troubleshooting" },
    ],
  },
  {
    label: "Reference",
    items: [
      { slug: "reference/spec-builders" },
      { slug: "reference/thread-state" },
      { slug: "reference/cli" },
      { slug: "reference/configuration" },
      { slug: "reference/http-api" },
      { slug: "reference/runtime-and-conformance" },
    ],
  },
]

export default defineConfig({
  site,
  redirects: {
    "/guides/getting-started": "/start/getting-started/",
    "/releases": "/evaluate/project-and-releases/",
  },
  integrations: [
    starlight({
      title: "Spindle",
      description,
      favicon: "/favicon.svg",
      logo: {
        light: "./src/assets/spindle.svg",
        dark: "./src/assets/spindle-dark.svg",
        replacesTitle: true,
      },
      social: [{ icon: "github", label: "GitHub", href: REPO_URL }],
      editLink: {
        baseUrl: "https://github.com/zacharytamas/spindle-runtime/edit/main/packages/web/",
      },
      customCss: ["./src/styles/spindle.css"],
      routeMiddleware: "./src/route-data.ts",
      components: {
        MarkdownContent: "./src/components/SpindleMarkdown.astro",
        Header: "./src/components/SpindleHeader.astro",
        Hero: "./src/components/SpindleHero.astro",
      },
      expressiveCode: {
        useStarlightUiThemeColors: true,
        styleOverrides: {
          borderRadius: "0.625rem",
          borderWidth: "1px",
          frames: {
            shadowColor: "transparent",
          },
        },
      },
      head: [
        { tag: "meta", attrs: { property: "og:type", content: "website" } },
        { tag: "meta", attrs: { property: "og:site_name", content: "Spindle" } },
        { tag: "meta", attrs: { name: "twitter:card", content: "summary" } },
        { tag: "meta", attrs: { name: "theme-color", content: "#fdfbf8", media: "(prefers-color-scheme: light)" } },
        { tag: "meta", attrs: { name: "theme-color", content: "#14100e", media: "(prefers-color-scheme: dark)" } },
      ],
      sidebar,
    }),
    spindleLlmDocs({
      title: "Spindle",
      description,
      summary:
        "Spindle runs Standard Agent Specification 0.2.0 projects locally on Node and Bun with SQLite persistence, offline scripted testing, QuickJS-NG runCode isolation, MCP stdio serving, and an HTTP and WebSocket API.",
      sidebar,
      optionalLinks: [
        {
          label: "GitHub repository",
          url: REPO_URL,
          description: "Source code, issues, and releases for spindle-runtime.",
        },
        {
          label: "Specification divergences",
          url: `${REPO_URL}/blob/main/packages/conformance/DIVERGENCES.md`,
          description: "Documented differences between the spec text, @standardagents/spec types, and Spindle limits.",
        },
        {
          label: "Runtime changelog",
          url: CHANGELOG_URL,
          description: "Release history and breaking changes for spindle-runtime.",
        },
      ],
    }),
  ],
})
