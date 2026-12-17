// @ts-check
import starlight from "@astrojs/starlight"
import { defineConfig } from "astro/config"

export default defineConfig({
  site: "https://spindle.tools",
  redirects: {
    "/guides/getting-started": "/start/getting-started/",
    "/releases": "/evaluate/project-and-releases/",
  },
  integrations: [
    starlight({
      title: "Spindle",
      description: "Self-hosted TypeScript runtime for Standard Agent Specification 0.2.0 on Node and Bun.",
      favicon: "/favicon.svg",
      logo: {
        light: "./src/assets/spindle.svg",
        dark: "./src/assets/spindle-dark.svg",
        replacesTitle: true,
      },
      social: [{ icon: "github", label: "GitHub", href: "https://github.com/zacharytamas/spindle-runtime" }],
      editLink: {
        baseUrl: "https://github.com/zacharytamas/spindle-runtime/edit/main/packages/web/",
      },
      customCss: ["./src/styles/spindle.css"],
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
      sidebar: [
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
            { slug: "tutorials/delegation-transcript" },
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
      ],
    }),
  ],
})
