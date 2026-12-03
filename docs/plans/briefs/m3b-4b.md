# M3b-4b · Values and immediate children (stub)

This is a stub. It will be written into a full brief once M3b-4a merges.

**What it builds.**
- `docs/design/subagents.md`:
  - sections 10 and 13, rules 46 to 49 and 61 to 64;
  - section 16, items 4 and 5;
  - the part of section 18's M3b-4 paragraph about transferred values.
- `docs/design/thread-ownership.md`: decision 6 for an immediate child.
- `docs/plans/m3b-subagents.md`: lanes 5 to 7 and 9, the immediate cuts of lane 10, and the `setEnv` part of the perf rule.

**Decided before the split.** These are two-way doors, recorded in the trail.
- **D4.** A transferred `scopedEnv` value is written verbatim with its type and its `transfer` mark. It is exempt from rule 17's blanket redaction. It is then a secret of the child under rule 47. Only `nameEnv` and `descriptionEnv` promote a value to display.

## Findings from GPT-6.2 Astra's pre-test pass at `d5583827` to settle in the brief

1. **A short transferred value slips past redaction.** Rule 21's floor is 8 code points, and rule 47 has no length exemption.
   - Carry the mark through:
     - migration registration;
     - `ThreadEnv`;
     - `store/schema.ts`'s projection, for single-row reads and bulk reads;
     - learning at startup and on a fresh read;
     - commit-time `classifiedAt`.
   - Then decide between two options:
     - **(a)** keep the floor for transferred values and record it as a known limit;
     - **(b)** give transferred values their own matcher for short values that aren't empty, including JSON-escaped forms, and refuse an output whose structure redaction would corrupt.
   - Decide the empty and whitespace-only cases either way.
2. **The `setEnv` walk needs a source of scoped declarations.**
   - Astra recommends taking them from the descendant's *current* agent (`threads.agent_id`, not the agent it was born with). That means both of its sides, with their declared, namespace-resolved prompt and tool dependencies, including nested prompts, includes and `uses`, walked with a visited set.
   - Child relationships are separate boundaries.
   - Build a declaration index from the loaded registry outside the write lock. Inside the transaction, read each descendant's current agent and prune terminated and scoped branches.
   - A missing agent, or a required edge that doesn't resolve, fails the whole write.
   - Recheck the origin before commit.
   - Decide how handoff definitions count before they become active.
3. **A root and a lifecycle child are created in different transactions.**
   - Use one recursive spawn primitive, local to the transaction, with no-entry insertion.
   - Call it inside the root's creation transaction (`trigger.ts:39`), and inside the fresh-child branch of `SubagentStore.create` before its final fence.
   - Seed a child's transfers before evaluating that child's own relationships.
   - Use side-A then side-B declaration order, counting hidden and handler-owned relationships.
   - Give each parent one `spawn_group_id`.
   - Continuations, handoffs and restarts never spawn again.
   - After the commit, pass every new id to the wake path, and run the parent's `after_subagent_created` for each one, outside the write transaction.
4. **Transferred values reach other sinks.**
   - Check transferred names before the validated-argument shortcut in the shared renderer. That covers includes, nested prompts and handoff preflight.
   - Apply the value policy at each of these:
     - tool-result persistence after hooks;
     - the final request after history hooks;
     - observed requests;
     - CLI dumps;
     - traces;
     - the logger;
     - upward writes;
     - wait repair.
   - Define which durable data is out of scope under the trust boundary: canonical history, deliberate key-value and file writes by trusted code, and handoff arguments written by trusted code.
5. **The immediate-cycle check doesn't run today.** The validator returns no issues for an immediate self-cycle.
   - Collect namespace-resolved immediate edges from both sides, including optional and hidden ones.
   - Add `subagent_immediate_cycle` to the issue union.
   - Use a manual back-edge and a shared acyclic target as controls.
   - Guard recursive creation for library callers that skip validation.
6. **"Once" is scoped to the two tested cuts.** Decision 7 lets a hook replay when the process dies after the hook and before the fenced initialization mark.

**Probe at `d5583827`.**
- One transaction walking 1000 live descendants holds the write lock for about 3 to 5 ms as a single `INSERT … SELECT`, and 7 to 10 ms as a loop.
- `threads_by_parent` covers the walk, so migration 0015 needs no new index.
