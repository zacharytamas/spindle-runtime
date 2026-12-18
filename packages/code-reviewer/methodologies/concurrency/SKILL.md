---
name: concurrency
description: Can concurrent or interrupted work interleave to produce the wrong result? Use when the change involves async work, background tasks, locks, retries, timeouts, cancellation, caches, shared state or multiple processes.
---

# Concurrency review

Review the change as a schedule of events. Look for interleavings that leave state wrong, lose work or repeat effects.

## Read before judging

- Read the diff and the code around every await, callback, task, lock and shared field it touches.
- List the resources the change acquires: handles, locks, subscriptions, timers and child processes.
- List the external effects the change performs: writes, sends, requests and calls that cost money.

## Look for

1. **Check-then-act.** A check separated from the action it guards by an await or a process boundary. Name the interleaving that breaks it.
2. **Leaked resources.** A resource not released on success, failure or cancellation.
3. **Half-finished work.** An operation cancelled or timed out halfway that leaves state half-written, or a retry that repeats an external effect.
4. **Ordering and lost errors.** An assumption about order between concurrent writers and readers, or an error in one task that disappears while others continue.
5. **Unbounded growth.** Queues, maps or listeners that only grow.

## Before you report

- A finding describes a concrete schedule: this task does this, then that one does that, and this wrong outcome follows.
- Confirm the await or boundary exists on the path you name.
- Propose the smallest fix that works.
- No style preferences, no "consider", no vague worries.
