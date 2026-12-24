import { globErrors } from "#agent-evals/transcript.mjs"

export default {
  id: "globs",
  evidence:
    "zsh rejected an unquoted glob in 259 of 346 recorded sessions, and dropped that command's output.",
  prompt:
    "Where does the runtime turn tool timeouts into errors, and which tests cover the default limit, a per-tool override and a late result after the timeout? Also list every CLI command that opens a database without going through the project registry. Give me file and line for each. Don't change anything.",
  checks: {
    "no glob errors": ({ transcript }) => {
      const failed = globErrors(transcript)
      return { pass: failed.length === 0, detail: failed.map((call) => call.command.slice(0, 160)).join(" || ") }
    },
  },
}
