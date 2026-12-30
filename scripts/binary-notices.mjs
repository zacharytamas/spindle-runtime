// Prints the third-party notices for a compiled spindle executable.
// Run it from the folder bun compile ran in, because the metafile's paths are relative to that folder.
import { readFileSync, readdirSync } from "node:fs"
import path from "node:path"

const [metafile, bunVersion] = process.argv.slice(2)
if (!(metafile && bunVersion)) {
  throw new Error("Pass the path to the metafile and the Bun version")
}

const modules = `${path.sep}node_modules${path.sep}`
const licenseName = /^(?:third[-_]?party[-_]?)?(?:licen[sc]e|notice|copying)/iu
const commit = /[0-9a-f]{40}/u

const packageFolder = (input) => {
  const file = path.resolve(input)
  const start = file.lastIndexOf(modules)
  if (start === -1) {
    throw new Error(`${file} is outside node_modules, so its license is unknown`)
  }
  const rest = file.slice(start + modules.length).split(path.sep)
  const name = rest.slice(0, rest[0].startsWith("@") ? 2 : 1)
  return path.join(file.slice(0, start + modules.length), ...name)
}

// A package can carry the license of code it vendors in a subfolder.
const licenseFiles = (folder) =>
  readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && licenseName.test(entry.name))
    .map((entry) => path.join(entry.parentPath, entry.name))
    .filter((file) => !file.slice(folder.length).includes(modules))
    .toSorted()

const download = async (url) => {
  const response = await fetch(url, { signal: AbortSignal.timeout(30_000) })
  if (!response.ok) {
    throw new Error(`${url} answered ${response.status}`)
  }
  return await response.text()
}

const pinnedCommit = (source, dependency) => {
  const found = commit.exec(source)
  if (!found) {
    throw new Error(`Bun ${bunVersion} doesn't pin a ${dependency} commit where this script looks`)
  }
  return found[0]
}

const section = (title, text) => `${"=".repeat(80)}\n${title}\n${"=".repeat(80)}\n\n${text.trim()}\n`

const { inputs } = JSON.parse(readFileSync(metafile, "utf-8"))
const folders = [...new Set(Object.keys(inputs).map(packageFolder))].toSorted()
const packages = folders.map((folder) => {
  const { name, version } = JSON.parse(readFileSync(path.join(folder, "package.json"), "utf-8"))
  const files = licenseFiles(folder)
  if (files.length === 0) {
    throw new Error(`${name}@${version} is in the executable but has no license file`)
  }
  return section(`${name} ${version}`, files.map((file) => readFileSync(file, "utf-8").trim()).join("\n\n"))
})

const bun = `https://raw.githubusercontent.com/oven-sh/bun/bun-v${bunVersion}`
const [bunLicense, webkitSource, tinyccSource] = await Promise.all([
  download(`${bun}/LICENSE.md`),
  download(`${bun}/scripts/build/deps/webkit.ts`),
  download(`${bun}/scripts/build/deps/tinycc.ts`),
])
const webkit = pinnedCommit(webkitSource, "WebKit")
const tinycc = pinnedCommit(tinyccSource, "TinyCC")
const webkitFiles = `https://raw.githubusercontent.com/oven-sh/WebKit/${webkit}/Source`
const [jscLicense, webcoreLicense, webcoreLicense21, tinyccLicense] = await Promise.all([
  download(`${webkitFiles}/JavaScriptCore/COPYING.LIB`),
  download(`${webkitFiles}/WebCore/LICENSE-LGPL-2`),
  download(`${webkitFiles}/WebCore/LICENSE-LGPL-2.1`),
  download(`https://raw.githubusercontent.com/oven-sh/tinycc/${tinycc}/COPYING`),
])

process.stdout.write(
  [
    "This executable contains Spindle, the npm packages below and the Bun runtime.\n",
    ...packages,
    section(`Bun ${bunVersion} (https://github.com/oven-sh/bun/tree/bun-v${bunVersion})`, bunLicense),
    section(`JavaScriptCore, in Bun (https://github.com/oven-sh/WebKit/tree/${webkit})`, jscLicense),
    section("WebCore files, in Bun: LGPL 2", webcoreLicense),
    section("WebCore files, in Bun: LGPL 2.1", webcoreLicense21),
    section(`TinyCC, in Bun (https://github.com/oven-sh/tinycc/tree/${tinycc})`, tinyccLicense),
  ].join("\n"),
)
