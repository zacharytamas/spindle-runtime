import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { setTimeout as delay } from "node:timers/promises"

const [site, redirectSite] = process.argv.slice(2)
assert.ok(site, "Usage: pnpm smoke <site-url> [www-url]")

const checkAsset = async (pathname, file, status = 200) => {
  const url = new URL(pathname, site)
  const response = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(10_000) })
  assert.equal(response.status, status, `${url} returned HTTP ${response.status}, expected ${status}`)
  const expected = await readFile(new URL(`../dist/${file}`, import.meta.url))
  const actual = Buffer.from(await response.arrayBuffer())
  assert.ok(actual.equals(expected), `${url} differs from the verified build`)
}

const checkDeployment = async () => {
  await Promise.all([
    checkAsset("/", "index.html"),
    checkAsset("/start/getting-started/", "start/getting-started/index.html"),
    checkAsset("/pagefind/pagefind.js", "pagefind/pagefind.js"),
    checkAsset("/pagefind/pagefind-entry.json", "pagefind/pagefind-entry.json"),
    checkAsset("/sitemap-index.xml", "sitemap-index.xml"),
    checkAsset("/robots.txt", "robots.txt"),
    checkAsset("/llms.txt", "llms.txt"),
    checkAsset("/llms-full.txt", "llms-full.txt"),
    checkAsset("/index.md", "index.md"),
    checkAsset("/start/getting-started.md", "start/getting-started.md"),
    checkAsset("/__spindle_missing__/", "404.html", 404),
  ])
  if (redirectSite) {
    const path = "/start/getting-started/?from=www"
    const response = await fetch(new URL(path, redirectSite), {
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    })
    assert.equal(response.status, 301)
    assert.equal(response.headers.get("location"), `https://spindle.tools${path}`)
  }
}

// Allow time for a new deployment to reach the edge.
const verifyWithRetries = async () => {
  for (const wait of [2000, 5000, 10_000, 20_000]) {
    try {
      await checkDeployment()
      return
    } catch (error) {
      console.warn(error.message)
      await delay(wait)
    }
  }
  await checkDeployment()
}

await verifyWithRetries()
console.info(`Verified ${site}`)
