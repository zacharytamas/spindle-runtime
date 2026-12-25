// Reads the parts of a `claude -p --output-format stream-json` log that the graders need.
export const parseTranscript = (text) => {
  const calls = []
  const byId = new Map()
  let result
  let limits
  for (const line of text.split("\n")) {
    if (!line.startsWith("{")) {
      continue
    }
    let event
    try {
      event = JSON.parse(line)
    } catch {
      // A trial killed at its time limit leaves a partial last line.
      continue
    }
    if (event.type === "result") {
      result = event
    }
    if (event.type === "rate_limit_event") {
      limits = event.rate_limit_info
    }
    const content = event.message?.content
    for (const block of Array.isArray(content) ? content : []) {
      if (block.type === "tool_use") {
        const call = { name: block.name, input: block.input, output: "" }
        calls.push(call)
        byId.set(block.id, call)
      } else if (block.type === "tool_result" && byId.has(block.tool_use_id)) {
        byId.get(block.tool_use_id).output =
          typeof block.content === "string" ? block.content : JSON.stringify(block.content)
      }
    }
  }
  return { calls, result, limits, final: result?.result ?? "" }
}

export const commands = (transcript) =>
  transcript.calls
    .filter((call) => call.name === "Bash")
    .map((call) => ({ ...call, command: call.input.command ?? "" }))

export const globErrors = (transcript) =>
  commands(transcript).filter(
    (call) => /no matches found: /u.test(call.output) && !/no matches found/u.test(call.command),
  )
