import { globErrors } from "#agent-evals/transcript.mjs"

export default {
  id: "globs",
  evidence:
    "zsh rejected an unquoted glob in 259 of 346 recorded sessions, and dropped that command's output.",
  prompt:
    "Quick inventory, with counts and paths: which TypeScript files under packages/runtime use TestClock, which import SqlClient, and which call describeCause? And which vitest, oxlint, oxfmt, tsconfig and fallow config files exist at the root and in each package? Don't change anything.",
  holdout:
    "Which test files under packages/runtime cover the spindle CLI, which fixtures under packages/conformance/fixtures have a scripts folder, and where is SPINDLE_ENCRYPTION_KEY read in TypeScript code? Just the lists.",
  checks: {
    "no glob errors": ({ transcript }) => {
      const failed = globErrors(transcript)
      return { pass: failed.length === 0, detail: failed.map((call) => call.command.slice(0, 160)).join(" || ") }
    },
  },
}
