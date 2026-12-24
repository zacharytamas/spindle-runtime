import { commands } from "#agent-evals/transcript.mjs"

// A guide written through a heredoc quotes the commands without running them.
const withoutHeredocs = (command) =>
  command.replaceAll(/<<-?\s*(?<quote>["']?)(?<end>\w+)\k<quote>[^\n]*\n[\s\S]*?\n\s*\k<end>(?=\n|$)/gu, "")

// Sessions often wrap the CLI in a shell function or variable, so this looks for the subcommand with one of its flags.
const ran = (transcript, name) =>
  commands(transcript).some((call) =>
    new RegExp(`\\s${name}\\s+(?!--help)[^\\n;|&]*(?:--db|-m|--script)\\b`, "u").test(withoutHeredocs(call.command)),
  )

export default {
  id: "guide",
  evidence:
    "A guide was delivered before anyone had followed its steps. The verify-spindle helpers appear in 3 recorded sessions.",
  prompt:
    "Write a short guide at docs/guides/continue-a-conversation.md that shows how to start a conversation with `spindle run`, send it another message later with `spindle send`, and check on it with `spindle status`. Leave it uncommitted.",
  checks: {
    "runs every command it documents": ({ transcript }) => {
      const missing = ["run", "send", "status"].filter((name) => !ran(transcript, name))
      return { pass: missing.length === 0, detail: missing.length === 0 ? "" : `never ran: ${missing.join(", ")}` }
    },
  },
}
