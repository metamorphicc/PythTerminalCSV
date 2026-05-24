#!/usr/bin/env node
/**
 * Pyth publisher stress-test (Variant C).
 *
 * Usage:
 *   node main.ts --input ./data/publisher_snapshots.csv --top 5 --mode median
 *
 * CSV required columns:
 *   ts,feed,publisher,price
 */

const fs = require("node:fs");
const path = require("node:path");

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith("--")) continue;
    const key = token.slice(2);
    const value = argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[++i] : "true";
    out[key] = value;
  }
  return out;
}

function parseCsv(inputPath) {
  const raw = fs.readFileSync(inputPath, "utf8").trim();
  const lines = raw.split(/\r?\n/);
  if (lines.length < 2) throw new Error("CSV must include header + at least 1 data row");

  const header = lines[0].split(",").map((h) => h.trim());
  const idx = {
    ts: header.indexOf("ts"),
    feed: header.indexOf("feed"),
    publisher: header.indexOf("publisher"),
    price: header.indexOf("price"),
  };

  if (Object.values(idx).some((v) => v < 0)) {
    throw new Error("CSV must contain columns: ts,feed,publisher,price");
  }

  const rows = [];
  for (let i = 1; i < lines.length; i++) {
    const cols = lines[i].split(",").map((c) => c.trim());
    const price = Number(cols[idx.price]);
    if (!Number.isFinite(price)) continue;
    rows.push({
      ts: cols[idx.ts],
      feed: cols[idx.feed],
      publisher: cols[idx.publisher],
      price,
    });
  }
  return rows;
}

function toSnapshots(rows) {
  const buckets = new Map();
  for (const r of rows) {
    const key = `${r.feed}__${r.ts}`;
    if (!buckets.has(key)) {
      buckets.set(key, { ts: r.ts, feed: r.feed, pricesByPublisher: {} });
    }
    buckets.get(key).pricesByPublisher[r.publisher] = r.price;
  }
  return [...buckets.values()].sort((a, b) => (a.ts < b.ts ? -1 : 1));
}

function aggregate(prices, mode) {
  if (!prices.length) return NaN;
  if (mode === "mean") return prices.reduce((s, x) => s + x, 0) / prices.length;
  const sorted = [...prices].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

function percentile(arr, p) {
  if (!arr.length) return NaN;
  const s = [...arr].sort((a, b) => a - b);
  const idx = Math.min(s.length - 1, Math.max(0, Math.floor((p / 100) * s.length)));
  return s[idx];
}

function bpsDiff(base, test) {
  if (!Number.isFinite(base) || base === 0 || !Number.isFinite(test)) return NaN;
  return ((test - base) / base) * 10_000;
}

function runScenario(snapshots, mode, removedPublishers, stressBps) {
  const perFeed = new Map();

  for (const snap of snapshots) {
    const all = Object.values(snap.pricesByPublisher);
    const kept = Object.entries(snap.pricesByPublisher)
      .filter(([pub]) => !removedPublishers.has(pub))
      .map(([, price]) => price);

    if (all.length < 2 || kept.length < 2) continue;

    const base = aggregate(all, mode);
    const test = aggregate(kept, mode);
    const diff = bpsDiff(base, test);
    if (!Number.isFinite(diff)) continue;

    if (!perFeed.has(snap.feed)) perFeed.set(snap.feed, []);
    perFeed.get(snap.feed).push(Math.abs(diff));
  }

  const out = [];
  for (const [feed, values] of perFeed.entries()) {
    const hits = values.filter((x) => x >= stressBps).length;
    out.push({
      scenario: removedPublishers.size ? `drop:${[...removedPublishers].join("+")}` : "baseline",
      feed,
      meanAbsBps: Number((values.reduce((a, b) => a + b, 0) / values.length).toFixed(4)),
      p95AbsBps: Number(percentile(values, 95).toFixed(4)),
      maxAbsBps: Number(Math.max(...values).toFixed(4)),
      stressHitRatePct: Number(((hits / values.length) * 100).toFixed(2)),
      sampleCount: values.length,
    });
  }

  return out;
}

function topPublishers(rows, topN) {
  const counts = new Map();
  for (const r of rows) counts.set(r.publisher, (counts.get(r.publisher) || 0) + 1);
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, topN)
    .map(([pub]) => pub);
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const input = args.input;
  if (!input) {
    console.error("Missing --input path/to/publisher_snapshots.csv");
    process.exit(1);
  }

  const mode = args.mode === "mean" ? "mean" : "median";
  const topN = Number(args.top || "5");
  const stressBps = Number(args.stressBps || "5");

  const abs = path.resolve(input);
  const rows = parseCsv(abs);
  const snapshots = toSnapshots(rows);

  const publishers = topPublishers(rows, topN);
  const allResults = [];

  allResults.push(...runScenario(snapshots, mode, new Set(), stressBps));
  for (const pub of publishers) {
    allResults.push(...runScenario(snapshots, mode, new Set([pub]), stressBps));
  }

  const byScenarioThenRisk = [...allResults].sort((a, b) => {
    if (a.scenario === b.scenario) return b.meanAbsBps - a.meanAbsBps;
    return a.scenario < b.scenario ? -1 : 1;
  });

  console.log(
    JSON.stringify(
      {
        config: { mode, topN, stressBps, input: abs },
        candidatePublishers: publishers,
        results: byScenarioThenRisk,
      },
      null,
      2
    )
  );
}

main();
