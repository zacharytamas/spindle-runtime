import { defineModel } from "@standardagents/spec"
import lane from "./lane.ts"

export default defineModel({ ...lane, name: "vision", capabilities: { supportsImages: true } })
