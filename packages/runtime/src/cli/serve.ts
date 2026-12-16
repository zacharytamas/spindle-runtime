import { Effect } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { deliveryFlags, loadTimeoutFlag, secondsFlag } from "#runtime/cli/flags.ts"
import { ENDPOINT_TIMEOUT_MS, ENV_REQUEST_TTL_MS, MAX_BODY, MAX_STREAMS } from "#runtime/server/defaults.ts"

const serveFlags = {
  db: Flag.String("db").pipe(Flag.withDescription("The SQLite database file to serve")),
  host: Flag.String("host").pipe(
    Flag.withDescription("The interface to bind. Spindle serves plain HTTP, so put TLS in a reverse proxy."),
    Flag.withDefault("127.0.0.1"),
  ),
  port: Flag.Int("port").pipe(
    Flag.filter(
      (port) => port >= 0 && port <= 65_535,
      () => "--port takes a port number from 0 to 65535",
    ),
    Flag.withDescription("The port to listen on. 0 picks a free one. The default is 3000."),
    Flag.withDefault(3000),
  ),
  prefix: Flag.String("prefix").pipe(
    Flag.withDescription("The path that thread routes mount under, such as /api"),
    Flag.withDefault(""),
  ),
  maxBody: Flag.Int("max-body").pipe(
    Flag.filter(
      (bytes) => bytes >= 0,
      () => "--max-body takes a number of bytes of 0 or more",
    ),
    Flag.withDescription("The largest request body in bytes. The default is 16 MiB."),
    Flag.withDefault(MAX_BODY),
  ),
  // Client API design note rule 29: open and pending streams, a positive whole number.
  maxStreams: Flag.Int("max-streams").pipe(
    Flag.filter(
      (count) => count > 0,
      () => "--max-streams takes a whole number of streams of 1 or more",
    ),
    Flag.withDescription("The most WebSocket streams open at once, pending handshakes included. The default is 1024."),
    Flag.withDefault(MAX_STREAMS),
  ),
  // M4-3b fix rounds 2 and 3: the deadline is whole milliseconds, at least one and few enough to count exactly, as every
  // duration flag is.
  endpointTimeout: secondsFlag("endpoint-timeout").pipe(
    Flag.withDescription("Seconds a request may take, its body included. The default is 30."),
    Flag.withDefault(ENDPOINT_TIMEOUT_MS / 1000),
  ),
  // Server design note rule 44: how long a refused create's bootstrap request stands, in seconds.
  envRequestTtl: secondsFlag("env-request-ttl").pipe(
    Flag.withDescription("Seconds a variable request from a refused subagent create stays open. The default is 86400."),
    Flag.withDefault(ENV_REQUEST_TTL_MS / 1000),
  ),
  hookTimeout: deliveryFlags.hookTimeout,
  loadTimeout: loadTimeoutFlag,
  dir: Argument.String("dir").pipe(
    Argument.withDescription("The project directory that holds agents/"),
    Argument.withDefault("."),
  ),
}

export const serveCommand = Command.make("serve", serveFlags, (args) =>
  Effect.flatMap(
    Effect.promise(() => import("#runtime/cli/serve-handler.ts")),
    ({ serve }) => serve(args),
  ),
).pipe(Command.withDescription("Serve the project's thread endpoints over HTTP and run the work of every thread"))
