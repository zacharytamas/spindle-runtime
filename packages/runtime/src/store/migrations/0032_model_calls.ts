import { Effect } from "effect"
import { SqlClient } from "effect/sql/SqlClient"

// M7 design note section 2: one row per model request attempt, with its billed cost, for the admin cost endpoint.
export default Effect.gen(function* () {
  const sql = yield* SqlClient
  yield* sql`CREATE TABLE model_calls (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    flow_id TEXT NOT NULL,
    step INTEGER NOT NULL,
    attempt INTEGER NOT NULL,
    candidate_index INTEGER NOT NULL DEFAULT 0,
    model_definition TEXT NOT NULL,
    provider_name TEXT NOT NULL,
    model_id TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('running', 'succeeded', 'rejected', 'error')),
    finish_reason TEXT,
    prompt_tokens INTEGER,
    completion_tokens INTEGER,
    total_tokens INTEGER,
    reasoning_tokens INTEGER,
    cached_tokens INTEGER,
    cost_usd REAL,
    cost_source TEXT CHECK (cost_source IN ('provider_cost', 'provider_pricing', 'static_model', 'metadata')),
    pricing_json TEXT,
    provider_tools_count INTEGER NOT NULL DEFAULT 0,
    provider_tools_json TEXT,
    images_count INTEGER NOT NULL DEFAULT 0,
    error_json TEXT,
    rejected TEXT,
    metadata_json TEXT,
    metadata_error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`
  yield* sql`CREATE INDEX model_calls_thread ON model_calls(thread_id, created_at, id)`
  yield* sql`CREATE INDEX model_calls_flow ON model_calls(flow_id, step, attempt)`
})
