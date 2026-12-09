// Client API design note rule 11 (Client API section 3.3): the store keeps microseconds, and the edge converts them with
// one function per unit.

// A thread's created_at, last_activity_at, and last_message_at.
export const wholeSeconds = (micros: number) => Math.floor(micros / 1_000_000)

// terminated, a message's created_at, and a status's since.
export const microseconds = (micros: number) => micros

// An event's timestamp.
export const milliseconds = (micros: number) => Math.floor(micros / 1_000)
