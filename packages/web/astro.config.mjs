// @ts-check
import starlight from "@astrojs/starlight"
import { defineConfig } from "astro/config"

export default defineConfig({
  site: "https://spindle.tools",
  integrations: [starlight({ title: "Spindle" })],
})
