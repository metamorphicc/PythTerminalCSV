#!/usr/bin/env node
/**
 * Pyth terminal CSV analyzer for view-only exports (timestamp, price).
 */

type ArgMap = Record<string, string>;
type PriceRow = { ts: string; price: number };
type Move = { from: string; to: string; fromPrice: number; toPrice: number; absBps: number; signedBps: number };

const fs = require("node:fs");
const path = require("node:path");

function parseArgs(argv: string[]): ArgMap {
  const out: ArgMap = {};
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (!t.startsWith("--")) continue;
    const key = t.slice(2);
    const val = argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[++i] : "true";
    out[key] = val;
  }
  return out;
}

function pickHeader(headers: string[], aliases: string[], required = false): string | null {
  const normalized = headers.map((h) => h.trim().toLowerCase());
  for (const alias of aliases) {
    const idx = normalized.indexOf(alias.toLowerCase());
    if (idx >= 0) return headers[idx];
  }
  if (required) throw new Error(`Missing required column. One of: ${aliases.join(", ")}`);
  return null;
}

function parseCsv(inputPath: string): PriceRow[] {
  const raw = fs.readFileSync(inputPath, "utf8").trim();
  const lines = raw.split(/\r?\n/).filter(Boolean);
  if (lines.length < 2) throw new Error("CSV must include header + at least 1 data row");

  const headers = lines[0].split(",").map((h: string) => h.trim());
  const tsCol = pickHeader(headers, ["timestamp", "ts", "time"], true) as string;
  const priceCol = pickHeader(headers, ["price", "pyth_price", "value"], true) as string;
  const tsIdx = headers.indexOf(tsCol);
  const pxIdx = headers.indexOf(priceCol);

  const rows: PriceRow[] = [];
  for (let i = 1; i < lines.length; i++) {
    const cols = lines[i].split(",");
    const ts = (cols[tsIdx] || "").trim();
    const price = Number((cols[pxIdx] || "").trim());
    if (ts.toLowerCase() === "timestamp") continue;
    if (!ts || !Number.isFinite(price)) continue;
    rows.push({ ts, price });
  }

  rows.sort((a, b) => new Date(a.ts).getTime() - new Date(b.ts).getTime());
  return rows;
}

const mean = (arr: number[]) => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : NaN);
function stdev(arr: number[]): number {
  if (arr.length < 2) return 0;
  const m = mean(arr);
  const v = mean(arr.map((x) => (x - m) ** 2));
  return Math.sqrt(v);
}
function percentile(arr: number[], p: number): number {
  if (!arr.length) return NaN;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.floor((p / 100) * s.length)))];
}

function analyze(rows: PriceRow[], zThreshold: number, largestN: number) {
  if (rows.length < 2) throw new Error("Need at least 2 rows for return analytics");
  const returns: number[] = [];
  const moves: Move[] = [];

  for (let i = 1; i < rows.length; i++) {
    const prev = rows[i - 1];
    const cur = rows[i];
    const r = Math.log(cur.price / prev.price);
    returns.push(r);
    const bps = ((cur.price - prev.price) / prev.price) * 10000;
    moves.push({ from: prev.ts, to: cur.ts, fromPrice: prev.price, toPrice: cur.price, absBps: Math.abs(bps), signedBps: bps });
  }

  const mu = mean(returns);
  const sigma = stdev(returns);
  const anomalies = moves
    .map((m, i) => ({ ...m, zScore: sigma === 0 ? 0 : (returns[i] - mu) / sigma }))
    .filter((m) => Math.abs(m.zScore) >= zThreshold)
    .sort((a, b) => Math.abs(b.zScore) - Math.abs(a.zScore));

  let peak = rows[0].price;
  let maxDrawdown = 0;
  let ddStart = rows[0].ts;
  let ddEnd = rows[0].ts;
  let currentPeakTs = rows[0].ts;
  for (const row of rows) {
    if (row.price > peak) {
      peak = row.price;
      currentPeakTs = row.ts;
    }
    const dd = (row.price - peak) / peak;
    if (dd < maxDrawdown) {
      maxDrawdown = dd;
      ddStart = currentPeakTs;
      ddEnd = row.ts;
    }
  }

  const prices = rows.map((r) => r.price);
  const absBpsMoves = moves.map((m) => m.absBps);
  const topMoves = [...moves].sort((a, b) => b.absBps - a.absBps).slice(0, largestN);

  return {
    sampleCount: rows.length,
    window: { from: rows[0].ts, to: rows[rows.length - 1].ts },
    price: { start: rows[0].price, end: rows[rows.length - 1].price, min: Math.min(...prices), max: Math.max(...prices), rangePct: ((Math.max(...prices) - Math.min(...prices)) / rows[0].price) * 100 },
    returns: { meanLogReturn: mu, stdevLogReturn: sigma, p95AbsBpsMove: percentile(absBpsMoves, 95), maxAbsBpsMove: Math.max(...absBpsMoves) },
    drawdown: { maxDrawdownPct: maxDrawdown * 100, from: ddStart, to: ddEnd },
    anomalies,
    largestMoves: topMoves,
  };
}

function buildOutput(config: Record<string, unknown>, report: any, summaryOnly: boolean) {
  if (!summaryOnly) return { config, report };
  return {
    config: { ...config, summaryOnly: true },
    report: {
      sampleCount: report.sampleCount,
      window: report.window,
      price: report.price,
      returns: report.returns,
      drawdown: report.drawdown,
      anomalyCount: report.anomalies.length,
      topAnomalies: report.anomalies.slice(0, 5),
      largestMoves: report.largestMoves,
    },
  };
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.input) {
    console.error("Missing --input ./file.csv");
    process.exit(1);
  }
  const z = Number(args.z || "3");
  const largest = Number(args.largest || "10");
  const summaryOnly = args["summary-only"] === "true";
  const abs = path.resolve(args.input);
  const rows = parseCsv(abs);
  const report = analyze(rows, z, largest);
  const payload = buildOutput({ input: abs, zThreshold: z, largestMoves: largest }, report, summaryOnly);
  const pretty = JSON.stringify(payload, null, 2);

  if (args.out) {
    const outPath = path.resolve(args.out);
    fs.writeFileSync(outPath, pretty + "\n", "utf8");
    console.error(`Saved report to ${outPath}`);
  }

  console.log(pretty);
}

main();
