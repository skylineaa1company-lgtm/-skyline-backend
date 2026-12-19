// ────────────────────────────────────────────────────────────────
// runQueue.js — concurrency limiter for research runs.
// MAX_CONCURRENT_RUNS slots; excess runs wait in FIFO order with
// live queue positions. Overload becomes polite waiting, never a crash.
// ────────────────────────────────────────────────────────────────
'use strict';

const MAX_CONCURRENT_RUNS = Math.max(1, Number(process.env.MAX_CONCURRENT_RUNS || 6));

let active = 0;
const waiting = []; // [{ resolve, notify, enqueuedAt }]

function positionOf(entry) {
  return waiting.indexOf(entry) + 1;
}

function stats() {
  return { active, waiting: waiting.length, max: MAX_CONCURRENT_RUNS };
}

// Acquires a slot. `onQueued(position)` is called once if we had to wait.
// Returns { release() } — ALWAYS call release() in a finally block.
async function acquire(onQueued) {
  if (active < MAX_CONCURRENT_RUNS) {
    active += 1;
    console.log(`[RunQueue] slot acquired immediately (${active}/${MAX_CONCURRENT_RUNS} active)`);
    return makeSlot();
  }

  let resolveFn;
  const gate = new Promise((resolve) => { resolveFn = resolve; });
  const entry = { resolve: resolveFn, notify: typeof onQueued === 'function' ? onQueued : null, enqueuedAt: Date.now() };
  waiting.push(entry);
  const pos = positionOf(entry);
  console.log(`[RunQueue] run queued at position ${pos} (${waiting.length} waiting, ${active}/${MAX_CONCURRENT_RUNS} active)`);
  if (entry.notify) {
    try { entry.notify(pos); } catch (_) { /* progress notify is best-effort */ }
  }
  await gate;
  active += 1;
  const waitedMs = Date.now() - entry.enqueuedAt;
  console.log(`[RunQueue] slot acquired after ${waitedMs}ms wait (${active}/${MAX_CONCURRENT_RUNS} active)`);
  return makeSlot();
}

function makeSlot() {
  let released = false;
  return {
    release() {
      if (released) return;
      released = true;
      active = Math.max(0, active - 1);
      const next = waiting.shift();
      if (next) {
        console.log(`[RunQueue] slot released — starting queued run (${waiting.length} still waiting)`);
        next.resolve();
      } else {
        console.log(`[RunQueue] slot released (${active}/${MAX_CONCURRENT_RUNS} active)`);
      }
    }
  };
}

module.exports = { acquire, stats, MAX_CONCURRENT_RUNS };
