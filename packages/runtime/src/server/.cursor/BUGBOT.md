# Server Review Rules

## Trust Boundary
- **External HTTP/WS callers are untrusted, adversarial.** Scrutinize auth, access control, path/input parsing, body size limits, timeouts, stream/disconnect cleanup, and resource-exhaustion vectors.
- **Package endpoint handlers are trusted in-process code.** Once a request passes routing, auth, and bounded intake, do not flag missing hostile-JS armor against the handler itself.

## What to Flag
- **Request validation order:** Thread requests must validate path (400) → match route (404) → enforce auth on `authenticated` routes (401 *before* thread lookup so anonymous callers cannot probe thread IDs) → check thread existence (404) → check thread access (403) → bounded body intake (413/408) → invoke.
- **Auth rules:** Read bearer tokens from `Authorization` only (never from URL/query). Invalid credentials on a `public` endpoint must be treated as anonymous, not rejected.
- **Output & log redaction:** Everything the runtime writes itself (error bodies, Client API reads, stream frames, server logs) must redact secrets and never echo request values, thrown error text, or env values.
- **Request lifetime & memory:** Requests must run in an interruptible scope that aborts `req.signal`, expires the handle token, and cancels streams on disconnect/deadline/shutdown. Flag any per-thread in-memory state that grows unboundedly with served threads.

## What to Ignore
- A package endpoint's own returned `Response` passing through unredacted—this is intentional trusted package output (packages that want redacted messages use `publicMessages`).
