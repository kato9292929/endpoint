// Agent Tools allows directory export reuse with attribution and a reasonable request rate.
// https://agent-tools.cloud/terms
import { CATEGORIES, type Category, type Endpoint } from "../../src/lib/types";
import { hashId, sleep } from "../util";
import { networkDisplay } from "../x402-discovery";

const DIRECTORY = "https://agent-tools.cloud";
const PAGE_SIZE = 250;

type Listing = {
  url: string;
  name: string;
  description?: string;
  category?: string;
  slug: string;
  chains?: string[];
  currency?: string;
  price_min?: number;
  price_max?: number;
  last_seen: number;
};

export function mapAgentToolsListing(row: Listing): Endpoint | null {
  let url: URL;
  try {
    url = new URL(row.url);
  } catch {
    return null;
  }
  const seen = new Date(typeof row.last_seen === "number" ? row.last_seen * 1000 : NaN);
  if (url.protocol !== "https:" || url.username || url.password ||
      !row.name || !row.slug || !Number.isFinite(+seen)) return null;
  const category = CATEGORIES.includes(row.category as Category)
    ? row.category as Category : "other";
  const amount = row.price_min;
  const price = typeof amount === "number" && Number.isFinite(amount) &&
    amount >= 0 && amount === row.price_max && row.currency
    ? { amount, currency: row.currency, unit: "per-call" } : undefined;
  const sourceUrl = `${DIRECTORY}/services/${encodeURIComponent(row.slug)}`;
  const networks = (row.chains ?? []).map(networkDisplay).filter(network => network !== null);
  return {
    id: hashId(url.href), url: url.href, name: row.name, description: row.description || "",
    category, networks: [...new Set(networks)],
    protocols: ["x402"], source: ["agent-tools"],
    source_url: sourceUrl,
    source_urls: { "agent-tools": sourceUrl },
    last_seen: seen.toISOString(), ...(price ? { price } : {}),
  };
}

export async function fetchAgentTools(): Promise<Endpoint[]> {
  const endpoints: Endpoint[] = [];
  let cursor = 0;
  for (;;) {
    const params = new URLSearchParams({ kind: "x402", limit: String(PAGE_SIZE), after_id: String(cursor) });
    const response = await fetch(`${DIRECTORY}/api/v1/export?${params}`, {
      headers: { accept: "application/json", "user-agent": "x402-endpoint catalog (+https://github.com/kato9292929/endpoint)" },
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new Error(`Agent Tools export returned HTTP ${response.status}`);
    const page = await response.json() as { items?: Listing[]; next_after_id?: number | null };
    if (!Array.isArray(page.items)) throw new Error("Agent Tools export returned no items array");
    for (const item of page.items) {
      const endpoint = mapAgentToolsListing(item);
      if (endpoint) endpoints.push(endpoint);
    }
    const next = page.next_after_id;
    if (!page.items.length || next == null) return endpoints;
    if (!Number.isSafeInteger(next) || next <= cursor) throw new Error("Agent Tools export cursor did not advance");
    cursor = next;
    await sleep(1_000);
  }
}
