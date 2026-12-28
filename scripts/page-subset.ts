// Which endpoints the site's bundled catalog (data/endpoints.json) may carry.
//
// Kept in its own module because scripts/fetch-directories.ts runs the live
// fetch on import — importing this from a test must never do that.

import type { Endpoint } from "../src/lib/types";

// src/lib/data.ts imports data/endpoints.json at build time and
// src/app/page.tsx hands it to a client component, so every byte of that file
// lands in the page payload. 20,000 is the cap the x402scan fetcher used to
// stop at, kept here so the deployed bundle does not change size: ~19k
// endpoints is the proven-safe figure against Vercel's ~19 MB ISR limit.
//
// Raising it is a front-end decision (move search to /api/search and paginate
// the list server-side first), not a fetch-layer one. The full catalog lives
// in data/endpoints_full.json and is what data/stats/*.json counts.
export const PAGE_SUBSET_MAX = 20_000;

export const SUBSET_RULE =
  "endpoints from smaller directories, then the newest bulk-source endpoints (last_seen desc) up to subset_limit";

/**
 * Pick the endpoints the page file may carry.
 *
 * Keep endpoints from smaller directories, including featured seed entries.
 * Bulk sources share the remaining space, ordered by last_seen. After
 * cross-directory merging, an endpoint also listed by a smaller directory
 * still belongs in the first group.
 */
export function pageSubset(
  endpoints: Endpoint[],
  limit = PAGE_SUBSET_MAX,
): Endpoint[] {
  if (endpoints.length <= limit) return endpoints;

  const others: Endpoint[] = [];
  const scan: Endpoint[] = [];
  for (const e of endpoints) {
    const bulkOnly = e.source.length > 0 && e.source.every(source => source === "x402scan" || source === "agent-tools");
    (bulkOnly ? scan : others).push(e);
  }

  // Freshest first, then fill whatever room the other directories leave.
  scan.sort((a, b) => b.last_seen.localeCompare(a.last_seen));
  const room = Math.max(0, limit - others.length);
  return [...others, ...scan.slice(0, room)].sort((a, b) =>
    a.name.localeCompare(b.name),
  );
}
