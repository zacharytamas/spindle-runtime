// @ts-check
import starlight from "@astrojs/starlight"
import { defineConfig } from "astro/config"

export default defineConfig({
  site: "https://spindle.tools",
  integrations: [
    starlight({
      title: "Spindle",
      logo: {
        light: "./src/assets/spindle.svg",
        dark: "./src/assets/spindle-dark.svg",
        replacesTitle: true,
      },
      social: [{ icon: "github", label: "GitHub", href: "https://github.com/zacharytamas/spindle-runtime" }],
      sidebar: [{ label: "Guides", items: [{ autogenerate: { directory: "guides" } }] }],
    }),
  ],
})
