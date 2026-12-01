// Lightweight test runner (tsx + node:assert, no test framework dep).
// Run with: npm test
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { execFileSync } from "node:child_process";
import { gzipSync } from "node:zlib";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mergeEndpoints } from "../util";
import { mapAgentToolsListing } from "../fetchers/agent-tools";
import {
  fetchX402scan,
  getLastX402scanRun,
  effectiveSafetyMax,
} from "../fetchers/x402scan";
import { pageSubset } from "../page-subset";
import { assessRun } from "../catalog-guard";
import { buildServices, cleanName, registrable } from "../write-services.mjs";
import { appendAll } from "../append-all";
import { defaultOrder, isFeatured } from "../../src/lib/featured";
import { aggregateHosts, hostOf } from "../../src/lib/hosts";
import { buildRankRows, type RankArtifact } from "../../src/lib/rank";
import type { Endpoint, FetchReportEntry } from "../../src/lib/types";

let passed = 0;
function test(name: string, fn: () => void) {
  fn();
  passed++;
  console.log(`  ✓ ${name}`);
}

function ep(over: Partial<Endpoint>): Endpoint {
  return {
    id: over.id ?? "id",
    url: over.url ?? "https://x.example/a",
    name: over.name ?? "A",
    description: over.description ?? "",
    category: over.category ?? "other",
    networks: over.networks ?? [],
    protocols: over.protocols ?? ["x402"],
    source: over.source ?? ["x402scan"],
    source_url: over.source_url ?? "",
    last_seen: over.last_seen ?? "2026-01-01T00:00:00.000Z",
    ...over,
  };
}

console.log("Stage 1 — types / merge / ordering");

test("mergeEndpoints unions sources and carries the winning popularity metric", () => {
  const a = ep({
    source: ["x402-inc"],
    popularity: 10,
    popularity_metric: "seed",
    last_seen: "2026-01-01T00:00:00.000Z",
  });
  const b = ep({
    source: ["x402scan"],
    popularity: 999,
    popularity_metric: "x402scan:toolCalls",
    last_seen: "2026-02-01T00:00:00.000Z",
  });
  const m = mergeEndpoints(a, b);
  assert.deepEqual(m.source.sort(), ["x402-inc", "x402scan"]);
  assert.equal(m.popularity, 999);
  assert.equal(m.popularity_metric, "x402scan:toolCalls");
});

test("Agent Tools canonicalizes network aliases and retains its link after merging", () => {
  const agent = mapAgentToolsListing({
    url: "https://x.example/a",
    name: "Shared endpoint",
    slug: "shared-endpoint",
    chains: ["base", "eip155:8453", "solana", "solana-mainnet", "solana:5eyk"],
    last_seen: 1_767_225_600,
  });
  assert.ok(agent);
  assert.deepEqual(agent.networks, ["Base", "Solana"]);

  const newer = ep({
    networks: ["Solana"],
    source_url: "https://x402scan.com/server/shared",
    last_seen: "2026-02-01T00:00:00.000Z",
  });
  for (const merged of [mergeEndpoints(agent, newer), mergeEndpoints(newer, agent)]) {
    assert.deepEqual(new Set(merged.networks), new Set(["Base", "Solana"]));
    assert.equal(merged.networks.length, 2);
    assert.equal(merged.source_url, newer.source_url);
    assert.equal(merged.source_urls?.["agent-tools"], "https://agent-tools.cloud/services/shared-endpoint");
  }
});

test("mergeEndpoints carries health/verification when only one side has them", () => {
  const a = ep({ last_seen: "2026-02-01T00:00:00.000Z" });
  const b = ep({
    last_seen: "2026-01-01T00:00:00.000Z",
    health: { status: "healthy", uptime_30d: 0.99 },
    verification: { domain_verified: true },
  });
  const m = mergeEndpoints(a, b);
  assert.equal(m.health?.status, "healthy");
  assert.equal(m.verification?.domain_verified, true);
});

test("mergeEndpoints leaves popularity_metric undefined when no popularity", () => {
  const m = mergeEndpoints(ep({}), ep({ source: ["pay-sh"] }));
  assert.equal(m.popularity, undefined);
  assert.equal(m.popularity_metric, undefined);
});

test("defaultOrder does NOT pin featured (x402-inc) — pure popularity/name", () => {
  const featured = ep({ id: "inc", name: "ZZ Inc", source: ["x402-inc"], popularity: 1 });
  const strong = ep({ id: "top", name: "Aardvark", source: ["x402scan"], popularity: 500 });
  const none = ep({ id: "n", name: "Middle", source: ["x402scan"] });
  const ordered = defaultOrder([featured, none, strong]);
  assert.equal(ordered[0].id, "top", "highest popularity leads, not the featured one");
  assert.equal(isFeatured(featured), true);
  assert.notEqual(ordered[0].id, "inc", "featured must not be pinned first");
});

console.log("\nStage 3 — hosts / rank");

test("aggregateHosts groups routes by host, sorts by count desc", () => {
  const eps = [
    ep({ id: "1", name: "Svc A", url: "https://a.example/x", category: "data", price: { amount: 0.01, currency: "USDC", unit: "per-call" } }),
    ep({ id: "2", name: "Svc A", url: "https://a.example/y", category: "data", price: { amount: 0.03, currency: "USDC", unit: "per-call" } }),
    ep({ id: "3", name: "Svc A", url: "https://a.example/z", category: "search" }),
    ep({ id: "4", name: "Svc B", url: "https://b.example/w", category: "data" }),
  ];
  const hosts = aggregateHosts(eps);
  assert.equal(hosts[0].host, "a.example");
  assert.equal(hosts[0].serviceName, "Svc A"); // mode of names on the host
  assert.equal(hosts[0].count, 3);
  assert.equal(hosts[0].share, 3 / 4); // 3 of 4 total routes
  assert.equal(hosts[0].topCategory, "data");
  assert.equal(hosts[0].priceMedian, 0.02); // median of [0.01, 0.03]
  assert.equal(hosts[1].host, "b.example");
  assert.equal(hostOf("https://www.c.example/p"), "c.example");
});

const UNAVAIL: RankArtifact = {
  generated_at: "2026-08-05T00:00:00.000Z",
  status: "unavailable",
  metric: null,
  timeframe: 1,
  sorting: "tx_count",
  rows: [],
};

test("buildRankRows is UNAVAILABLE when the artifact is unavailable (no fake order)", () => {
  const r = buildRankRows(UNAVAIL, [ep({ id: "1" }), ep({ id: "2" })]);
  assert.equal(r.status, "unavailable");
  assert.equal(r.rows.length, 0);
});

test("buildRankRows re-lists artifact rows as-is and joins the catalog by host", () => {
  const artifact: RankArtifact = {
    ...UNAVAIL,
    status: "ok",
    metric: "x402scan:tx_count:1d",
    rows: [
      { rank: 1, origin: "https://h.example", title: "H Service", host: "h.example", tx_count: 900, total_amount: 12.5, unique_buyers: 40, popularity_metric: "x402scan:tx_count:1d" },
    ],
  };
  const eps = [
    ep({ id: "a", url: "https://h.example/one", category: "data", networks: ["Base"], price: { amount: 0.01, currency: "USDC", unit: "per-call" } }),
  ];
  const r = buildRankRows(artifact, eps);
  assert.equal(r.status, "ok");
  assert.equal(r.metric, "x402scan:tx_count:1d");
  assert.equal(r.rows[0].rank, 1);
  assert.equal(r.rows[0].tx_count, 900);
  assert.equal(r.rows[0].category, "data"); // joined from catalog
  assert.deepEqual(r.rows[0].networks, ["Base"]);
});

console.log("\nStage 3b — page subset");

test("pageSubset keeps every non-x402scan endpoint, even a stale featured one", () => {
  const seed = ep({
    id: "seed",
    url: "https://x402jp.com/a",
    name: "Seed",
    source: ["x402-inc"],
    last_seen: "2020-01-01T00:00:00.000Z", // oldest in the set
  });
  const scan = Array.from({ length: 5 }, (_, i) =>
    ep({
      id: `s${i}`,
      url: `https://s${i}.example/a`,
      name: `S${i}`,
      source: ["x402scan"],
      last_seen: `2026-09-${10 + i}T00:00:00.000Z`,
    }),
  );
  const picked = pageSubset([seed, ...scan], 3);
  assert.equal(picked.length, 3);
  assert.ok(
    picked.some((e) => e.id === "seed"),
    "the featured seed survives the cap despite being the oldest",
  );
  // The two freshest x402scan rows fill the remaining room.
  assert.deepEqual(
    picked
      .filter((e) => e.id !== "seed")
      .map((e) => e.id)
      .sort(),
    ["s3", "s4"],
  );
});

test("pageSubset keeps a URL that several directories list", () => {
  const shared = ep({
    id: "shared",
    url: "https://both.example/a",
    name: "Both",
    source: ["x402scan", "pay-sh"], // merged across directories
    last_seen: "2020-01-01T00:00:00.000Z",
  });
  const scan = Array.from({ length: 3 }, (_, i) =>
    ep({
      id: `s${i}`,
      url: `https://s${i}.example/a`,
      name: `S${i}`,
      source: ["x402scan"],
      last_seen: `2026-09-${10 + i}T00:00:00.000Z`,
    }),
  );
  const picked = pageSubset([shared, ...scan], 2);
  assert.ok(picked.some((e) => e.id === "shared"));
});

test("pageSubset caps Agent Tools rows together with x402scan rows", () => {
  const seed = ep({ id: "seed", source: ["x402-inc"], last_seen: "2020-01-01T00:00:00Z" });
  const agentTools = ep({ id: "agent", source: ["agent-tools"], last_seen: "2026-11-30T00:00:00Z" });
  const scan = ep({ id: "scan", source: ["x402scan"], last_seen: "2026-11-29T00:00:00Z" });
  const shared = ep({ id: "shared", source: ["agent-tools", "x402scan"], last_seen: "2026-11-28T00:00:00Z" });
  assert.deepEqual(pageSubset([seed, agentTools, scan, shared], 2).map(row => row.id).sort(), ["agent", "seed"]);
});

test("pageSubset is a no-op under the cap", () => {
  const eps = [ep({ id: "a" }), ep({ id: "b" })];
  assert.equal(pageSubset(eps, 10).length, 2);
});

console.log("\nStage 3a — catalog guard");

const rep = (over: Partial<FetchReportEntry> = {}): FetchReportEntry => ({
  source: over.source ?? "x402scan",
  status: over.status ?? "ok",
  count: over.count ?? 0,
  ...over,
});

test("the 2026-10-03 run is refused — 7,995 must not replace 118,470", () => {
  const a = assessRun({
    freshCount: 7995,
    previousCount: 118470,
    report: [rep({ truncated: true, stopped_reason: "page_error", rows: 8250 })],
  });
  assert.equal(a.publish, false, "a truncated run that guts the catalog is refused");
  assert.equal(a.degraded?.kept_previous, true);
  assert.deepEqual(a.degraded?.sources, ["x402scan"]);
  assert.equal(a.degraded?.collected, 7995);
  assert.equal(a.degraded?.previous, 118470);
});

test("the 2026-10-03 verify run is refused — 88 endpoints must not replace 118,470", () => {
  // x402scan threw on its first page, so its entry was `failed`, NOTHING was
  // truncated, and the run carried only pay-sh and the seed. The first version
  // of this guard published it.
  const a = assessRun({
    freshCount: 88,
    previousCount: 118470,
    report: [
      rep({ source: "x402-inc", status: "ok", count: 15 }),
      rep({ source: "x402scan", status: "failed", count: 0, error: "HTTP 500" }),
      rep({ source: "onyx-bazaar", status: "empty", count: 0 }),
      rep({ source: "pay-sh", status: "ok", count: 73 }),
      rep({ source: "agentic-market", status: "stub", count: 0 }),
    ],
  });
  assert.equal(a.publish, false, "a failed source is as incomplete as a truncated one");
  assert.equal(a.degraded?.kept_previous, true);
  assert.ok(a.degraded?.sources.includes("x402scan"));
});

test("an implemented source returning zero rows also blocks a shrinking run", () => {
  const a = assessRun({
    freshCount: 100,
    previousCount: 118470,
    report: [
      rep({ source: "x402scan", status: "empty", count: 0 }),
      rep({ source: "pay-sh", status: "ok", count: 100 }),
    ],
  });
  assert.equal(a.publish, false, "`empty` is the same hole wearing another status");
});

test("a complete run publishes, even when the catalog shrinks", () => {
  // Real deprecations upstream — not our problem to second-guess.
  const a = assessRun({
    freshCount: 90000,
    previousCount: 118470,
    report: [
      rep({ truncated: false, stopped_reason: "exhausted" }),
      rep({ source: "agentic-market", status: "stub", count: 0 }),
    ],
  });
  assert.equal(a.publish, true);
  assert.equal(a.degraded, undefined);
});

test("a truncated run that still grew publishes, but is marked degraded", () => {
  const a = assessRun({
    freshCount: 130000,
    previousCount: 118470,
    report: [rep({ truncated: true, stopped_reason: "page_error" })],
  });
  assert.equal(a.publish, true, "it is more than we had; withholding it helps nobody");
  assert.equal(a.degraded?.kept_previous, false);
  assert.ok(a.degraded, "still flagged, so stats and providers skip the day");
});

test("a long-dead side source does not flag a healthy growing run", () => {
  // onyx-bazaar has returned 0 rows every day since 2026-08-28. Counting that
  // as "this run is degraded" flagged EVERY run, and data/stats/*.json stopped
  // being written — 2026-10-04 published 127,036 endpoints and still recorded
  // no snapshot. A dead side source is not a half-count.
  const a = assessRun({
    freshCount: 127036,
    previousCount: 118470,
    report: [
      rep({ source: "x402-inc", status: "ok", count: 15 }),
      rep({
        source: "x402scan",
        status: "ok",
        count: 126948,
        truncated: false,
        stopped_reason: "exhausted",
      }),
      rep({ source: "onyx-bazaar", status: "empty", count: 0 }),
      rep({ source: "pay-sh", status: "ok", count: 73 }),
      rep({ source: "agentic-market", status: "stub", count: 0 }),
    ],
  });
  assert.equal(a.publish, true);
  assert.equal(
    a.degraded,
    undefined,
    "no degraded flag, so stats and providers rebuild",
  );
});

test("a dead side source still blocks a run that would gut the catalog", () => {
  // Same `empty` onyx-bazaar, but now x402scan came back empty too. The
  // shrink test must still catch this: `empty` keeps its blocking role.
  const a = assessRun({
    freshCount: 88,
    previousCount: 118470,
    report: [
      rep({ source: "x402scan", status: "empty", count: 0 }),
      rep({ source: "onyx-bazaar", status: "empty", count: 0 }),
      rep({ source: "pay-sh", status: "ok", count: 73 }),
    ],
  });
  assert.equal(a.publish, false);
  assert.equal(a.degraded?.kept_previous, true);
  assert.ok(a.degraded?.sources.includes("x402scan"));
});

test("collecting nothing keeps the previous catalog", () => {
  const a = assessRun({
    freshCount: 0,
    previousCount: 118470,
    report: [rep({ status: "failed", error: "boom" })],
  });
  assert.equal(a.publish, false);
  assert.equal(a.degraded?.kept_previous, true);
  assert.deepEqual(a.degraded?.sources, ["x402scan"]);
});

test("a first run publishes what it got, with nothing to compare against", () => {
  const a = assessRun({
    freshCount: 5000,
    previousCount: 0,
    report: [rep({ truncated: true, stopped_reason: "page_error" })],
  });
  assert.equal(a.publish, true);
  assert.equal(a.degraded?.kept_previous, false);
});

console.log("\nStage 3c — stats snapshot input");

// The stats writer is a separate process reading files, so drive it that way:
// build a data/ directory, run it with that cwd, read back what it wrote.
const STATS_SCRIPT = join(__dirname, "..", "write-stats-snapshot.mjs");

function statsFixture(files: Record<string, string | Buffer>): string {
  const dir = mkdtempSync(join(tmpdir(), "x402-stats-"));
  mkdirSync(join(dir, "data"), { recursive: true });
  for (const [name, body] of Object.entries(files)) {
    writeFileSync(join(dir, "data", name), body);
  }
  return dir;
}

function catalogFixture(n: number) {
  return {
    generated_at: "2026-09-22T00:00:00.000Z",
    count: n,
    fetch_report: [],
    popularity_coverage: 0,
    endpoints: Array.from({ length: n }, (_, i) => ({
      id: `id${i}`,
      url: `https://h${i % 7}.example/r${i}`,
      name: `E${i}`,
      description: "",
      category: "other",
      networks: ["Base"],
      protocols: ["x402"],
      source: ["x402scan"],
      source_url: "",
      last_seen: "2026-09-22T00:00:00.000Z",
    })),
  };
}

test("write-stats-snapshot counts the GZIPPED full catalog", () => {
  const full = catalogFixture(40);
  const dir = statsFixture({
    "endpoints_full.json.gz": gzipSync(Buffer.from(JSON.stringify(full))),
    // A capped page file sits beside it and must be ignored.
    "endpoints.json": JSON.stringify({
      ...full,
      count: 10,
      subset_of: "endpoints_full.json.gz",
      full_count: 40,
      endpoints: full.endpoints.slice(0, 10),
    }),
  });
  try {
    const out = execFileSync("node", [STATS_SCRIPT], {
      cwd: dir,
      encoding: "utf8",
    });
    assert.match(out, /endpoints_full\.json\.gz/, "reads the .gz, not the page file");
    const day = new Date().toISOString().slice(0, 10);
    const snap = JSON.parse(
      readFileSync(join(dir, "data", "stats", `${day}.json`), "utf8"),
    );
    assert.equal(snap.total, 40, "counts the full catalog, not the subset");
    assert.equal(snap.hostCount, 7);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("write-stats-snapshot still reads an uncompressed full catalog", () => {
  const dir = statsFixture({
    "endpoints_full.json": JSON.stringify(catalogFixture(12)),
  });
  try {
    execFileSync("node", [STATS_SCRIPT], { cwd: dir, encoding: "utf8" });
    const day = new Date().toISOString().slice(0, 10);
    const snap = JSON.parse(
      readFileSync(join(dir, "data", "stats", `${day}.json`), "utf8"),
    );
    assert.equal(snap.total, 12);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("write-stats-snapshot REFUSES to count a subset as a total", () => {
  const full = catalogFixture(30);
  const dir = statsFixture({
    "endpoints.json": JSON.stringify({
      ...full,
      count: 10,
      subset_of: "endpoints_full.json.gz",
      full_count: 30,
      endpoints: full.endpoints.slice(0, 10),
    }),
  });
  try {
    assert.throws(
      () => execFileSync("node", [STATS_SCRIPT], { cwd: dir, stdio: "pipe" }),
      /is a subset \(10 of 30\)/,
      "a subset must fail loudly, never be counted",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

console.log("\nStage 3d — named providers");

const PROVIDERS_SCRIPT = join(__dirname, "..", "write-providers.mjs");

function providerFixture(endpoints: unknown[], extra: Record<string, unknown> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "x402-prov-"));
  mkdirSync(join(dir, "data"), { recursive: true });
  writeFileSync(
    join(dir, "data", "endpoints_full.json"),
    JSON.stringify({
      generated_at: "2026-09-24T00:00:00.000Z",
      count: endpoints.length,
      fetch_report: [],
      popularity_coverage: 0,
      endpoints,
      ...extra,
    }),
  );
  execFileSync("node", [PROVIDERS_SCRIPT], { cwd: dir, stdio: "pipe" });
  const out = JSON.parse(
    readFileSync(join(dir, "data", "providers.json"), "utf8"),
  );
  rmSync(dir, { recursive: true, force: true });
  return out;
}

function pe(url: string, over: Partial<Endpoint> = {}) {
  return ep({ url, id: url, name: over.name ?? "Svc", ...over });
}

test("a company on its own domain is first-party; the same name elsewhere is not", () => {
  const out = providerFixture([
    pe("https://pro-api.coingecko.com/api/v3/x402/onchain", {
      price: { amount: 0.01, currency: "USDC", unit: "per-call" },
    }),
    // A gateway reselling CoinGecko — the endpoint is the gateway's.
    pe("https://coingecko.x402.paywithlocus.com/a"),
    // Shared hosting borrowing the name.
    pe("https://coingecko-prices.vercel.app/a"),
    // Someone else's EC2 box is not AWS serving x402.
    pe("https://ec2-1-2-3-4.ap-northeast-1.compute.amazonaws.com/a"),
  ]);
  assert.deepEqual(
    out.firstParty.map((r: { host: string }) => r.host),
    ["pro-api.coingecko.com"],
    "only the company's own domain counts",
  );
  assert.equal(out.firstParty[0].brand, "CoinGecko");
  assert.equal(out.selfHosted.length, 0);
});

test("pay-skills providers count as self-hosted only off a gateway", () => {
  const out = providerFixture([
    pe("https://agentres.dev/x", { source: ["pay-sh"], name: "Agentic Reservations" }),
    pe("https://x402.dtelecom.org/x", { source: ["pay-sh"], name: "dTelecom" }),
    // Published by a gateway operator, so not the provider's own endpoint.
    pe("https://vision.google.gateway-402.com/x", { source: ["pay-sh"] }),
    pe("https://wolframalpha.x402.paysponge.com/x", { source: ["pay-sh"] }),
    // An x402scan-only host is not a pay-skills provider.
    pe("https://random.example/x", { source: ["x402scan"] }),
  ]);
  assert.deepEqual(
    out.selfHosted.map((r: { host: string }) => r.host).sort(),
    ["agentres.dev", "x402.dtelecom.org"],
  );
  assert.equal(out.firstParty.length, 0);
});

test("a recognized brand is not listed twice as a self-hosted provider", () => {
  const out = providerFixture([
    pe("https://x402.quicknode.com/x", { source: ["pay-sh"], name: "Quicknode" }),
  ]);
  assert.equal(out.firstParty.length, 1);
  assert.equal(out.firstParty[0].brand, "QuickNode");
  assert.equal(out.selfHosted.length, 0, "first-party wins; no duplicate row");
});

test("counts aggregate per host and the artifact flags a subset source", () => {
  const out = providerFixture(
    [
      pe("https://api.messari.io/a", {
        price: { amount: 0.02, currency: "USDC", unit: "per-call" },
        category: "data",
      }),
      pe("https://api.messari.io/b", {
        price: { amount: 0.04, currency: "USDC", unit: "per-call" },
        category: "data",
      }),
      pe("https://api.messari.io/c", { category: "search" }),
    ],
    { subset_of: "endpoints_full.json.gz", full_count: 999 },
  );
  const m = out.firstParty[0];
  assert.equal(m.count, 3);
  assert.equal(m.priced, 2);
  assert.equal(m.priceMedian, 0.03);
  assert.equal(m.topCategory, "data");
  assert.equal(out.subset, true, "a subset source must be declared, not hidden");
});

// ── services: what earns a place on the front page ───

const svcEp = (over: Record<string, unknown> = {}) => ({
  id: String(over.id ?? "x"),
  url: String(over.url ?? "https://api.example.com/a"),
  name: String(over.name ?? "Example"),
  description: "",
  category: String(over.category ?? "data"),
  networks: ["Base"],
  protocols: ["x402"],
  source: (over.source as string[]) ?? ["x402scan"],
  source_url: "https://x402scan.com/x",
  last_seen: "2026-11-08T00:00:00.000Z",
  ...over,
});

test("volume alone never earns a listing", () => {
  // lhr.life carried 46,444 endpoints and is a tunnel service. Scale was a
  // reason once; it let in 625 of 716 entries.
  const endpoints = Array.from({ length: 500 }, (_, i) =>
    svcEp({ id: `n${i}`, url: `https://nobody-vouches.example/${i}` }),
  );
  const out = buildServices({ endpoints, count: endpoints.length });
  assert.equal(out.services.length, 0, "no vouch, no row");
});

test("each qualifying reason is enough on its own", () => {
  const cases: [string, Record<string, unknown>, string][] = [
    ["brand", { url: "https://api.nansen.ai/a" }, "brand"],
    ["pay-sh listing", { source: ["pay-sh"] }, "pay-sh"],
    ["ever ranked", { url: "https://called.example/a" }, "ranked"],
  ];
  for (const [label, over, reason] of cases) {
    const out = buildServices(
      { endpoints: [svcEp(over)], count: 1 },
      { rankedHosts: ["called.example"] },
    );
    assert.equal(out.services.length, 1, `${label} should qualify`);
    assert.ok(
      out.services[0].reasons.includes(reason),
      `${label} should record reason "${reason}"`,
    );
  }
});

test("a company's own domain is 1P; the same company via a gateway is 3P", () => {
  const out = buildServices({
    endpoints: [
      svcEp({ id: "a", url: "https://api.nansen.ai/a" }),
      svcEp({ id: "b", url: "https://coingecko.x402.paywithlocus.com/b" }),
    ],
    count: 2,
  });
  const own = out.services.find((s: { name: string }) => s.name === "Nansen");
  const via = out.services.find((s: { name: string }) => s.name === "CoinGecko");
  assert.equal(own?.party, "1P");
  assert.equal(via?.party, "3P");
  assert.deepEqual(via?.via, ["Locus"]);
  // The slugs must differ, or the gateway's row would claim the company's logo.
  assert.notEqual(own?.slug, via?.slug);
});

test("shared hosting and tunnels are not services", () => {
  for (const host of [
    "someone.vercel.app",
    "x.trycloudflare.com",
    "lhr.life",
    "a.sslip.io",
    "svc.run.app",
  ]) {
    const out = buildServices(
      { endpoints: [svcEp({ url: `https://${host}/a` })], count: 1 },
      { rankedHosts: [host] },
    );
    assert.equal(out.services.length, 0, `${host} must not be listed`);
  }
});

test("subdomains of one service collapse into one row", () => {
  const out = buildServices(
    {
      endpoints: [
        svcEp({ id: "a", url: "https://api.agentmail.to/a", source: ["pay-sh"] }),
        svcEp({ id: "b", url: "https://x402.api.agentmail.to/b", source: ["pay-sh"] }),
      ],
      count: 2,
    },
  );
  assert.equal(out.services.length, 1);
  assert.equal(out.services[0].endpoints, 2);
  assert.equal(registrable("x402.api.agentmail.to"), "agentmail.to");
  assert.equal(registrable("foo.bar.co.uk"), "bar.co.uk");
});

test("a name field holding a whole pitch is cut back to the subject", () => {
  assert.equal(cleanName("Agent402: 500+ pay-per-call tools for AI agents"), "Agent402");
  assert.equal(cleanName("K-2SO · Autonomous x402 Agent Merchant on Base"), "K-2SO");
  assert.equal(cleanName("AgentMail | Email Inbox API for AI Agents"), "AgentMail");
  assert.equal(cleanName("BlockRun on Solana — pay-per-request AI"), "BlockRun on Solana");
  // Hyphens inside a word survive; only " - " separates.
  assert.equal(cleanName("Pay-per-call"), "Pay-per-call");
  // Entities are decoded rather than shown raw.
  assert.equal(cleanName("EARNFI &#8211; Hire Humans"), "EARNFI");
  // A sentence with no subject to find gives nothing, so the domain shows.
  assert.equal(cleanName("Caution you are about to visit a site we cannot"), "");
});

// ── the safety net must not become a cap ─────────────
//
// X402SCAN_SAFETY_MAX defaulted to a flat 200,000 rows. The directory served
// 199,735 rows on 2026-10-28 and from 10-29 every run stopped at exactly
// 200,000 / 800 pages, recorded `truncated`, and so blocked the stats snapshot
// four days running while api_total climbed to 203,323. A net tied to a
// constant becomes a cap the moment the data passes it.

test("the safety limit scales with the total the API reports", () => {
  const cfg = { safetyMaxRows: 250_000, safetyAbsoluteMax: 5_000_000 };
  // The size that broke it: 203,323 reported must leave room to finish.
  const limit = effectiveSafetyMax(cfg, 203_323);
  assert.ok(
    limit > 203_323 * 1.5,
    `expected generous headroom over api_total, got ${limit}`,
  );
  // And ten times that size still is not a cliff.
  assert.ok(effectiveSafetyMax(cfg, 2_000_000) > 2_000_000);
});

test("the floor applies before the API has reported a total", () => {
  const cfg = { safetyMaxRows: 250_000, safetyAbsoluteMax: 5_000_000 };
  for (const t of [null, undefined, 0, -1, NaN]) {
    assert.equal(
      effectiveSafetyMax(cfg, t as number | null),
      250_000,
      `api_total ${String(t)} should fall back to the floor`,
    );
  }
  // A small directory never lowers the floor below the configured one.
  assert.equal(effectiveSafetyMax(cfg, 100), 250_000);
});

test("the absolute maximum still stops a pathological response", () => {
  const cfg = { safetyMaxRows: 250_000, safetyAbsoluteMax: 1_000_000 };
  // A nonsense api_total must not buy an unbounded crawl.
  assert.equal(effectiveSafetyMax(cfg, 10_000_000_000), 1_000_000);
});

// ── appendAll — the 125k spread cliff ────────────────
//
// The orchestrator used `endpoints.push(...items)`. V8's argument limit is a
// stack-size budget, so this worked at 118,383 endpoints and threw
// "Maximum call stack size exceeded" at 125,922 — after the crawl had
// succeeded. The catalog collapsed to 88 endpoints. These tests pin the fix
// above whatever that machine's cliff actually is.

test("push(...items) really does blow up above the cliff — this is not theoretical", () => {
  // Find this machine's limit rather than hard-coding one: it moves with the
  // stack, which is exactly why the bug slipped through at a smaller size.
  const survives = (n: number) => {
    try {
      const t: number[] = [];
      t.push(...new Array(n).fill(0));
      return true;
    } catch {
      return false;
    }
  };
  let lo = 1_000;
  let hi = 4_000_000;
  if (survives(hi)) {
    // No reachable cliff on this engine; nothing to prove here.
    return;
  }
  while (lo < hi - 1) {
    const mid = (lo + hi) >> 1;
    if (survives(mid)) lo = mid;
    else hi = mid;
  }
  // The cliff exists and sits in the range a real catalog reaches.
  assert.ok(lo < 4_000_000, `expected a spread cliff, found none below 4M`);
  assert.ok(!survives(lo + 1), `expected ${lo + 1} to overflow`);
});

test("appendAll carries a catalog-sized array that a spread cannot", () => {
  // 300,000 is comfortably past any cliff we have measured (~125k) and past
  // the ~133,000 the directory holds today.
  const items = new Array(300_000).fill(0).map((_, i) => i);
  const target: number[] = [];
  appendAll(target, items);
  assert.equal(target.length, 300_000);
  assert.equal(target[0], 0);
  assert.equal(target[299_999], 299_999);
});

test("appendAll keeps order and appends rather than replacing", () => {
  const target = [1, 2];
  const out = appendAll(target, [3, 4]);
  assert.deepEqual(target, [1, 2, 3, 4]);
  assert.equal(out, target, "appends in place and returns the same array");
  appendAll(target, []);
  assert.deepEqual(target, [1, 2, 3, 4], "an empty append is a no-op");
});

// ── Stage 4 — x402scan paging ────────────────────────
// The fetcher is exercised against a local fake that reproduces x402scan's
// server semantics exactly (verified against Merit-Systems/x402scan):
//   skip: page * page_size, take: page_size + 1
//   → { items, hasNextPage, total_count, total_pages, page }
// wrapped in the non-batched superjson envelope { result: { data: { json } } }.

type FakeSorting = { id: string; desc: boolean };
type FakeRow = { resource: string; lastUpdated?: string };

type FakeOptions = {
  // Rows the fake holds, in the order the given sorting would return them.
  rowsFor: (sorting: FakeSorting) => FakeRow[];
  // Rows past this offset come back empty while hasNextPage stays true —
  // i.e. an API-side depth ceiling.
  depthLimit?: (sorting: FakeSorting) => number;
  // Reply 429 (with Retry-After) to the first N requests.
  failFirst?: number;
  // total_count the fake advertises; defaults to the sorted row count.
  totalCount?: number;
  // Reply 500 once `skip` reaches this — what a database does when asked for
  // OFFSET 100000 on a growing table, and what broke production on
  // 2026-10-01..03.
  failDeeperThan?: number;
  // Reply 500 to every request numbered in this set — an unhealthy server
  // failing a few requests regardless of how shallow they are, which is what
  // x402scan actually started doing.
  failRequests?: Set<number>;
};

type Fake = {
  url: string;
  requests: number;
  /** The deepest `skip` the fake was ever asked for. */
  maxSkip: number;
  close: () => Promise<void>;
};

function startFake(opts: FakeOptions): Promise<Fake> {
  let requests = 0;
  let maxSkip = 0;
  const server: Server = createServer((req, res) => {
    requests++;
    const url = new URL(req.url ?? "/", "http://localhost");
    const input = JSON.parse(url.searchParams.get("input") ?? "{}").json ?? {};
    const sorting: FakeSorting = input.sorting ?? { id: "lastUpdated", desc: true };
    const { page = 0, page_size = 10 } = input.pagination ?? {};

    if (opts.failRequests?.has(requests)) {
      res.writeHead(500, { "content-type": "text/plain" });
      res.end("internal error");
      return;
    }

    if (opts.failFirst && requests <= opts.failFirst) {
      res.writeHead(429, { "retry-after": "0" });
      res.end("rate limited");
      return;
    }

    const all = opts.rowsFor(sorting);
    const skip = page * page_size;

    if (opts.failDeeperThan != null && skip >= opts.failDeeperThan) {
      maxSkip = Math.max(maxSkip, skip);
      res.writeHead(500, { "content-type": "text/plain" });
      res.end("statement timeout");
      return;
    }
    maxSkip = Math.max(maxSkip, skip);

    // `where: { lastUpdated: { lte } }` — the cursor filter, applied before
    // paging, exactly as Prisma would.
    const cursor = input.where?.lastUpdated?.lte;
    const rows = cursor
      ? all.filter((r) => String(r.lastUpdated ?? "") <= String(cursor))
      : all;

    const limit = opts.depthLimit?.(sorting) ?? rows.length;
    // take page_size + 1 and peek, exactly like the upstream query.
    const window = rows.slice(skip, Math.min(skip + page_size + 1, limit));
    // total_count counts what matches `where`, not the whole table.
    const total_count = opts.totalCount ?? rows.length;
    const payload = {
      items: window.slice(0, page_size),
      // hasNextPage is computed from the real total, so a depth ceiling shows
      // up as "empty page while more was promised" — the case we detect.
      hasNextPage: skip + page_size < total_count,
      total_count,
      total_pages: Math.ceil(total_count / page_size),
      page,
    };
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ result: { data: { json: payload } } }));
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      resolve({
        url: `http://127.0.0.1:${port}`,
        get requests() {
          return requests;
        },
        get maxSkip() {
          return maxSkip;
        },
        close: () =>
          new Promise<void>((done) => server.close(() => done())),
      } as Fake);
    });
  });
}

// Descending lastUpdated, newest first — the order the fetcher pages in.
// `tie` makes that many consecutive rows share one timestamp.
function rows(n: number, prefix = "https://e", tie = 1): FakeRow[] {
  return Array.from({ length: n }, (_, i) => ({
    resource: `${prefix}${i}.example/api`,
    lastUpdated: new Date(Date.UTC(2026, 0, 1) - Math.floor(i / tie) * 1000)
      .toISOString(),
  }));
}

// The fetcher reads its knobs from the environment on every run, so a
// scenario just sets them before calling it.
function configure(env: Record<string, string>) {
  for (const k of [
    "X402SCAN_BASE_URL",
    "X402SCAN_PAGE_SIZE",
    "X402SCAN_GAP_MS",
    "X402SCAN_SAFETY_MAX",
    "X402SCAN_SAFETY_ABSOLUTE",
    "X402SCAN_PAGING",
  ]) {
    delete process.env[k];
  }
  // Production retries patiently (8 attempts, backing off to a minute). Tests
  // exercise the same paths, so collapse the waiting unless a scenario is
  // specifically about timing.
  process.env.X402SCAN_BACKOFF_MS = "1";
  process.env.X402SCAN_BACKOFF_CAP_MS = "2";
  for (const [k, v] of Object.entries(env)) process.env[k] = v;
}

async function asyncTest(name: string, fn: () => Promise<void>) {
  await fn();
  passed++;
  console.log(`  ✓ ${name}`);
}

async function stage4() {
  console.log("\nStage 4 — x402scan paging");

  await asyncTest(
    "pages past 20,000 rows — the old MAX_ENDPOINTS cap is gone",
    async () => {
      const all = rows(25_000);
      const fake = await startFake({ rowsFor: () => all });
      try {
        configure({
          X402SCAN_BASE_URL: fake.url,
          X402SCAN_PAGE_SIZE: "5000",
          X402SCAN_GAP_MS: "0",
          X402SCAN_SAFETY_MAX: "200000",
        });
        const eps = await fetchX402scan();
        const run = getLastX402scanRun()!;
        assert.equal(eps.length, 25_000);
        assert.equal(run.unique_urls, 25_000);
        assert.equal(run.api_total, 25_000, "api_total comes from the UNFILTERED request");
        // The cursor filter is `lte`, so each page re-serves its boundary row
        // rather than risk skipping rows that share a timestamp. One duplicate
        // per page is the whole cost.
        assert.ok(
          run.rows >= 25_000 && run.rows <= 25_000 + run.pages,
          `rows ${run.rows} should exceed 25000 by at most one per page`,
        );
        assert.equal(run.truncated, false);
        assert.equal(run.sliced, false);
        assert.equal(run.stopped_reason, "exhausted");
      } finally {
        await fake.close();
      }
    },
  );

  await asyncTest(
    "keyset paging never asks for a deep offset — the 2026-10-01 failure",
    async () => {
      const all = rows(5000);
      // The server refuses anything past OFFSET 1000, exactly as production
      // started doing as the directory grew.
      const fake = await startFake({ rowsFor: () => all, failDeeperThan: 1000 });
      try {
        configure({
          X402SCAN_BASE_URL: fake.url,
          X402SCAN_PAGE_SIZE: "250",
          X402SCAN_GAP_MS: "0",
        });
        const eps = await fetchX402scan();
        const run = getLastX402scanRun()!;
        assert.equal(eps.length, 5000, "the whole list is still collected");
        assert.equal(run.truncated, false);
        assert.equal(run.stopped_reason, "exhausted");
        assert.ok(
          fake.maxSkip < 1000,
          `deepest skip was ${fake.maxSkip}; keyset must stay shallow`,
        );
      } finally {
        await fake.close();
      }
    },
  );

  await asyncTest(
    "offset paging on the same server fails — proving the fix is the paging",
    async () => {
      const all = rows(5000);
      const fake = await startFake({ rowsFor: () => all, failDeeperThan: 1000 });
      try {
        configure({
          X402SCAN_BASE_URL: fake.url,
          X402SCAN_PAGE_SIZE: "250",
          X402SCAN_GAP_MS: "0",
          X402SCAN_PAGING: "offset",
        });
        const eps = await fetchX402scan();
        const run = getLastX402scanRun()!;
        assert.ok(eps.length < 5000, "offset paging cannot finish");
        assert.equal(run.truncated, true);
        assert.equal(run.stopped_reason, "page_error");
        assert.ok(run.errors.length > 0, "the HTTP error is recorded, not just the class");
        assert.match(run.errors[0], /HTTP 500/);
        assert.equal(run.sliced, false, "a failing server must not be re-crawled");
      } finally {
        await fake.close();
      }
    },
  );

  await asyncTest(
    "a page that stays broken costs that page, not the whole crawl",
    async () => {
      const all = rows(2000);
      // Requests 5..12 fail outright — eight consecutive 500s outlast any
      // retry budget, exactly the shape seen on 2026-10-03.
      const fake = await startFake({
        rowsFor: () => all,
        failRequests: new Set([5, 6, 7, 8, 9, 10, 11, 12]),
      });
      try {
        configure({
          X402SCAN_BASE_URL: fake.url,
          X402SCAN_PAGE_SIZE: "100",
          X402SCAN_GAP_MS: "0",
        });
        const eps = await fetchX402scan();
        const run = getLastX402scanRun()!;
        assert.ok(
          eps.length > 1900,
          `collected ${eps.length} of 2000 — a broken page must not abandon the sweep`,
        );
        assert.ok(run.skipped_pages > 0, "the hole is counted");
        assert.ok(run.errors.length > 0, "and the HTTP error is kept");
      } finally {
        await fake.close();
      }
    },
  );

  await asyncTest(
    "rows sharing one lastUpdated do not stall the cursor",
    async () => {
      // 600 rows across only 6 distinct timestamps: every page is a tie block
      // bigger than the page size, the one case a cursor cannot step past.
      const all = rows(600, "https://t", 100);
      const fake = await startFake({ rowsFor: () => all });
      try {
        configure({
          X402SCAN_BASE_URL: fake.url,
          X402SCAN_PAGE_SIZE: "50",
          X402SCAN_GAP_MS: "0",
        });
        const eps = await fetchX402scan();
        const run = getLastX402scanRun()!;
        assert.equal(eps.length, 600, "no rows lost to the tie");
        assert.equal(run.truncated, false);
      } finally {
        await fake.close();
      }
    },
  );

  await asyncTest(
    "rows repeating a URL (upstream keys by URL+method) collapse in unique_urls",
    async () => {
      const dup = [...rows(10), ...rows(10)]; // every URL served twice
      const fake = await startFake({ rowsFor: () => dup });
      try {
        configure({
          X402SCAN_BASE_URL: fake.url,
          X402SCAN_PAGE_SIZE: "20",
          X402SCAN_GAP_MS: "0",
        });
        const eps = await fetchX402scan();
        const run = getLastX402scanRun()!;
        assert.equal(run.rows, 20);
        assert.equal(run.unique_urls, 10);
        assert.equal(eps.length, 10);
      } finally {
        await fake.close();
      }
    },
  );

  await asyncTest(
    "in offset mode a depth ceiling still triggers the slice fallback",
    async () => {
      const all = rows(1000);
      const reversed = [...all].reverse();
      const fake = await startFake({
        // desc serves the list head-first, asc serves it tail-first.
        rowsFor: (s) => (s.desc ? all : reversed),
        // Neither order serves past 600 rows deep, but together they cover
        // all 1000 — exactly the shape the fallback exists for.
        depthLimit: () => 600,
      });
      try {
        // Forced to offset paging: keyset never reaches a depth ceiling, so
        // this fallback only exists for the offset path.
        configure({
          X402SCAN_BASE_URL: fake.url,
          X402SCAN_PAGE_SIZE: "100",
          X402SCAN_GAP_MS: "0",
          X402SCAN_PAGING: "offset",
        });
        const eps = await fetchX402scan();
        const run = getLastX402scanRun()!;
        assert.equal(run.sliced, true);
        assert.equal(run.unique_urls, 1000); // full coverage via both orders
        assert.equal(eps.length, 1000);
        assert.ok(
          run.slices.length > 1,
          "every slice that ran is recorded in fetch_report",
        );
        assert.equal(run.slices[0].stopped_reason, "page_ceiling");
        // No single pass ever reached the end of the list, so coverage is not
        // provable even though the union happens to be complete here. The run
        // stays flagged rather than claiming a clean sweep.
        assert.equal(run.truncated, true);
      } finally {
        await fake.close();
      }
    },
  );

  await asyncTest(
    "a crawl larger than the floor still finishes — the 2026-10-29 failure",
    async () => {
      // The exact shape of the four lost days: more rows than the configured
      // floor, and an API that says so. Before the fix this stopped at the
      // floor and was recorded `truncated`, which blocked the stats snapshot.
      const all = rows(5000);
      const fake = await startFake({ rowsFor: () => all });
      try {
        configure({
          X402SCAN_BASE_URL: fake.url,
          X402SCAN_PAGE_SIZE: "100",
          X402SCAN_GAP_MS: "0",
          X402SCAN_SAFETY_MAX: "300",
        });
        const eps = await fetchX402scan();
        const run = getLastX402scanRun()!;
        assert.equal(run.truncated, false, "must not stop at the floor");
        assert.equal(run.stopped_reason, "exhausted");
        assert.equal(run.unique_urls, 5000);
        assert.equal(eps.length, 5000);
      } finally {
        await fake.close();
      }
    },
  );

  await asyncTest(
    "the safety limit records truncated: true instead of stopping quietly",
    async () => {
      const all = rows(5000);
      const fake = await startFake({ rowsFor: () => all });
      try {
        configure({
          X402SCAN_BASE_URL: fake.url,
          X402SCAN_PAGE_SIZE: "100",
          X402SCAN_GAP_MS: "0",
          // The floor alone no longer stops a crawl the API says is bigger
          // (api_total 5000 raises it well past 300) — that override is the
          // 2026-10-29 fix. Bind the absolute stop to exercise this path.
          X402SCAN_SAFETY_MAX: "300",
          X402SCAN_SAFETY_ABSOLUTE: "300",
        });
        await fetchX402scan();
        const run = getLastX402scanRun()!;
        assert.equal(run.truncated, true);
        assert.equal(run.stopped_reason, "safety_limit");
        assert.equal(run.api_total, 5000);
        // Our own budget is spent, so re-reading in other sort orders would
        // only burn requests against the same ceiling.
        assert.equal(run.sliced, false);
        assert.equal(run.pages, 3);
      } finally {
        await fake.close();
      }
    },
  );

  await asyncTest("429 with Retry-After is retried, not dropped", async () => {
    const all = rows(50);
    const fake = await startFake({ rowsFor: () => all, failFirst: 2 });
    try {
      configure({
        X402SCAN_BASE_URL: fake.url,
        X402SCAN_PAGE_SIZE: "50",
        X402SCAN_GAP_MS: "0",
      });
      const eps = await fetchX402scan();
      const run = getLastX402scanRun()!;
      assert.equal(eps.length, 50);
      assert.equal(run.truncated, false);
    } finally {
      await fake.close();
    }
  });
}

stage4()
  .then(() => {
    console.log(`\n${passed} passed`);
  })
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
