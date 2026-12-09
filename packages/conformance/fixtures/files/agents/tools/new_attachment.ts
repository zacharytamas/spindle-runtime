import { defineTool } from "@standardagents/spec"

// M3a-2 lanes 1 to 4. Returns a new file of SPINDLE_ATTACHMENT_MIB MiB (2 by default) named chart.png. The bytes are
// a fixed pattern, so a second process can check the sha256 that the result reports.
export default defineTool({
  description: "Return a new PNG attachment",
  execute: async () => {
    const bytes = new Uint8Array(Number(process.env.SPINDLE_ATTACHMENT_MIB ?? 2) * 1024 * 1024)
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = (i % 251) ^ (i >>> 20)
    }
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))
    const sha256 = Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("")
    return {
      status: "success",
      result: JSON.stringify({ sha256, size: bytes.length }),
      attachments: [{ name: "chart.png", mimeType: "image/png", data: Buffer.from(bytes).toString("base64") }],
    }
  },
})
