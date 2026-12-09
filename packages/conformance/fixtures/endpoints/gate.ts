import { renameSync, writeFileSync } from "node:fs"
import { access, readFile, rename, writeFile } from "node:fs/promises"
import path from "node:path"

const file = (name: string) => path.join(process.env.SPINDLE_GATE_DIR ?? ".", name)
export const mark = async (name: string, text = "") => {
  const target = file(name)
  const temporary = `${target}.tmp-${crypto.randomUUID()}`
  await writeFile(temporary, text)
  await rename(temporary, target)
}
export const markSync = (name: string, text = "") => {
  const target = file(name)
  const temporary = `${target}.tmp-${crypto.randomUUID()}`
  try {
    writeFileSync(temporary, text)
    renameSync(temporary, target)
  } catch (error) {
    if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") {
      throw error
    }
  }
}
export const read = (name: string) => readFile(file(name), "utf8")
export const wait = async (name: string) => {
  const deadline = Date.now() + 30_000
  while (
    !(await access(file(name)).then(
      () => true,
      () => false,
    ))
  ) {
    if (Date.now() >= deadline) {
      throw new Error("Fixture release timed out")
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 10)
    })
  }
}
