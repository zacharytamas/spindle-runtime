import { defineHook } from "@standardagents/spec"
import { png } from "../../png.ts"

// M3a-3 lane 10. Adds the PNG to every user message, with the FILE_SECRET value as its mediaType. The conversion rules
// do not filter a hook's part, and the final check still redacts the secret.
export default defineHook({
  hook: "prefilter_llm_history",
  id: "prefilter_image",
  execute: async (state, messages) => {
    const mediaType = (await state.env("FILE_SECRET")) ?? ""
    return messages.map((message) =>
      message.role === "user" && typeof message.content === "string"
        ? {
            ...message,
            content: [
              { type: "text", text: message.content },
              { type: "image", data: png.data, mediaType },
            ],
          }
        : message,
    )
  },
})
