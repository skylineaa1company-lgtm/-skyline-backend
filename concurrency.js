// concurrency.js — run async work over items with a concurrency cap.
'use strict';
async function mapLimit(items, limit, worker) {
  const out = new Array(items.length);
  let i = 0;
  const n = Math.max(1, Math.min(limit, items.length || 1));
  async function next() {
    for (;;) {
      const idx = i++;
      if (idx >= items.length) return;
      out[idx] = await worker(items[idx], idx);
    }
  }
  await Promise.all(Array.from({ length: n }, next));
  return out;
}
module.exports = { mapLimit };
