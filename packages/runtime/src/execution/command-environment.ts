import { ConfigProvider } from "effect"

// Rule 26: the runtime's own settings. The process reads them first, and every other reader finds them absent.
export const RUNTIME_SETTINGS: ReadonlySet<string> = new Set(["SPINDLE_ENCRYPTION_KEY", "SPINDLE_ENCRYPTION_KEY_FILE"])

// Audit fix round 1, finding 5: the environment provider reads an empty variable as absent, but rule 33 refuses an empty
// key setting beside the other, so a command's provider keeps the empty value of each runtime setting.
// M4-5 fix round 1, F2: fromEnv copies the environment at its first lookup, so each lookup makes its own and reads the
// process as it is then. Rule 28's exception needs that: a decision slot reads a rotated value at the call.
const current = (options?: { readonly preserveEmptyStrings: boolean }) =>
  ConfigProvider.make((path) => ConfigProvider.fromEnv(options).load(path))
const keepsEmpty = current({ preserveEmptyStrings: true })
const environment = current()
export const commandEnvironment = ConfigProvider.make((path) =>
  (path.length === 1 && RUNTIME_SETTINGS.has(String(path[0])) ? keepsEmpty : environment).load(path),
)
