import { defineRouteMiddleware } from "@astrojs/starlight/route-data"

export const onRequest = defineRouteMiddleware((context) => {
  const { id, head } = context.locals.starlightRoute
  const { pathname } = context.url
  if (id === "404" || pathname === "/404" || pathname === "/404/") {
    return
  }

  const mdPath = id === "" ? "/index.md" : `/${id}.md`
  const href = context.site ? new URL(mdPath, context.site).href : mdPath
  head.push({
    tag: "link",
    attrs: {
      rel: "alternate",
      type: "text/markdown",
      href,
    },
  })
})
