type ArgMap = Record<string, string>;
type PriceRow = { ts: string; price: number };
type Move = {
  from: string;
  to: string;
  fromPrice: number;
  toPrice: number;
  absBps: number;
  signedBps: number;
};

const fs = require("node:fs");
const path = require("node:path");

const THEMES: Record<string, Record<string, string>> = {
  dark: {
    reset: "\x1b[0m",
    bold: "\x1b[1m",
    dim: "\x1b[90m",
    cyan: "\x1b[96m",
    green: "\x1b[92m",
    yellow: "\x1b[93m",
    red: "\x1b[91m",
    magenta: "\x1b[95m",
  },
  light: {
    reset: "\x1b[0m",
    bold: "\x1b[1m",
    dim: "\x1b[2m",
    cyan: "\x1b[34m",
    green: "\x1b[32m",
    yellow: "\x1b[33m",
    red: "\x1b[31m",
    magenta: "\x1b[35m",
  },
};

function parseArgs(argv: string[]): ArgMap {
  const out: ArgMap = {};
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (!t.startsWith("--")) continue;
    const key = t.slice(2);
    const val =
      argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[++i] : "true";
    out[key] = val;
  }
  return out;
}

function pickHeader(
  headers: string[],
  aliases: string[],
  required = false
): string | null {
  const normalized = headers.map((h) => h.trim().toLowerCase());
  for (const alias of aliases) {
    const idx = normalized.indexOf(alias.toLowerCase());
    if (idx >= 0) return headers[idx];
  }
  if (required)
    throw new Error(`Missing required column. One of: ${aliases.join(", ")}`);
  return null;
}

function parseCsv(inputPath: string): PriceRow[] {
  const raw = fs.readFileSync(inputPath, "utf8").trim();
  const lines = raw.split(/\r?\n/).filter(Boolean);
  if (lines.length < 2)
    throw new Error("CSV must include header + at least 1 data row");

  const headers = lines[0].split(",").map((h: string) => h.trim());
  const tsCol = pickHeader(
    headers,
    ["timestamp", "ts", "time"],
    true
  ) as string;
  const priceCol = pickHeader(
    headers,
    ["price", "pyth_price", "value"],
    true
  ) as string;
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

const mean = (arr: number[]) =>
  arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : NaN;
function stdev(arr: number[]): number {
  if (arr.length < 2) return 0;
  const m = mean(arr);
  const v = mean(arr.map((x) => (x - m) ** 2));
  return Math.sqrt(v);
}
function percentile(arr: number[], p: number): number {
  if (!arr.length) return NaN;
  const s = [...arr].sort((a, b) => a - b);
  return s[
    Math.min(s.length - 1, Math.max(0, Math.floor((p / 100) * s.length)))
  ];
}

function analyze(rows: PriceRow[], zThreshold: number, largestN: number) {
  if (rows.length < 2)
    throw new Error("Need at least 2 rows for return analytics");
  const returns: number[] = [];
  const moves: Move[] = [];

  for (let i = 1; i < rows.length; i++) {
    const prev = rows[i - 1];
    const cur = rows[i];
    const r = Math.log(cur.price / prev.price);
    returns.push(r);
    const bps = ((cur.price - prev.price) / prev.price) * 10000;
    moves.push({
      from: prev.ts,
      to: cur.ts,
      fromPrice: prev.price,
      toPrice: cur.price,
      absBps: Math.abs(bps),
      signedBps: bps,
    });
  }

  const mu = mean(returns);
  const sigma = stdev(returns);
  const anomalies = moves
    .map((m, i) => ({
      ...m,
      zScore: sigma === 0 ? 0 : (returns[i] - mu) / sigma,
    }))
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
  const topMoves = [...moves]
    .sort((a, b) => b.absBps - a.absBps)
    .slice(0, largestN);

  return {
    sampleCount: rows.length,
    window: { from: rows[0].ts, to: rows[rows.length - 1].ts },
    price: {
      start: rows[0].price,
      end: rows[rows.length - 1].price,
      min: Math.min(...prices),
      max: Math.max(...prices),
      rangePct:
        ((Math.max(...prices) - Math.min(...prices)) / rows[0].price) * 100,
    },
    returns: {
      meanLogReturn: mu,
      stdevLogReturn: sigma,
      p95AbsBpsMove: percentile(absBpsMoves, 95),
      maxAbsBpsMove: Math.max(...absBpsMoves),
    },
    drawdown: { maxDrawdownPct: maxDrawdown * 100, from: ddStart, to: ddEnd },
    anomalies,
    largestMoves: topMoves,
  };
}

function colorSigned(v: number, C: Record<string, string>, digits = 2) {
  const t = `${v >= 0 ? "+" : ""}${v.toFixed(digits)}`;
  if (v > 0) return `${C.green}${t}${C.reset}`;
  if (v < 0) return `${C.red}${t}${C.reset}`;
  return t;
}

function spark(rows: PriceRow[], width = 48): string {
  const bars = "▁▂▃▄▅▆▇█";
  if (rows.length < 2) return "";
  const sample =
    rows.length <= width
      ? rows
      : Array.from(
          { length: width },
          (_, i) => rows[Math.floor((i / (width - 1)) * (rows.length - 1))]
        );
  const values = sample.map((r) => r.price);
  const min = Math.min(...values);
  const max = Math.max(...values);
  if (max === min) return bars[0].repeat(sample.length);
  return values
    .map(
      (v) =>
        bars[
          Math.min(
            bars.length - 1,
            Math.floor(((v - min) / (max - min)) * (bars.length - 1))
          )
        ]
    )
    .join("");
}

function tickerLine(report: any, C: Record<string, string>) {
  return report.largestMoves
    .slice(0, 6)
    .map(
      (m: any) => `${m.to.slice(11, 16)} ${colorSigned(m.signedBps, C, 1)}bps`
    )
    .join(` ${C.dim}|${C.reset} `);
}

function formatTs(ts: string): string {
  return ts.replace("T", " ").replace(".000Z", "Z");
}

function moveHistogram(moves: Move[], width = 42): string {
  if (!moves.length) return "";
  const buckets = [0, 0, 0, 0, 0];
  for (const m of moves) {
    const x = m.absBps;
    if (x < 10) buckets[0]++;
    else if (x < 20) buckets[1]++;
    else if (x < 40) buckets[2]++;
    else if (x < 80) buckets[3]++;
    else buckets[4]++;
  }
  const maxB = Math.max(...buckets) || 1;
  const labels = ["<10", "10-20", "20-40", "40-80", ">=80"];
  return buckets
    .map((b, i) => {
      const bar = "█".repeat(Math.max(1, Math.round((b / maxB) * (width / 5))));
      return `${labels[i].padEnd(5)} ${bar} ${b}`;
    })
    .join("\n");
}

function trendArrow(lastBps: number): string {
  if (lastBps > 5) return "↗";
  if (lastBps < -5) return "↘";
  return "→";
}

function renderLive(
  input: string,
  rows: PriceRow[],
  report: any,
  z: number,
  largest: number,
  refreshSec: number,
  theme: string,
  tick: number
) {
  const C = THEMES[theme] || THEMES.dark;
  process.stdout.write("\x1bc");
  const last = rows[rows.length - 1];
  const prev = rows[rows.length - 2];
  const lastBps = ((last.price - prev.price) / prev.price) * 10000;
  const clock = new Date().toISOString();
  const alert =
    report.anomalies.length > 0
      ? `${C.red}${C.bold}ANOMALY WATCH${C.reset}`
      : `${C.green}NORMAL${C.reset}`;

  console.log(
    `${C.bold}${C.cyan}┏━ PYTH TERMINAL • LIVE ANALYZER ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${C.reset}`
  );
  console.log(`${C.dim}${clock}${C.reset}  ${alert}`);
  console.log(`${C.dim}File:${C.reset} ${input}`);
  console.log(
    `${C.dim}Rows:${C.reset} ${report.sampleCount}  ${C.dim}Window:${
      C.reset
    } ${formatTs(report.window.from)} → ${formatTs(report.window.to)}`
  );
  console.log();
  console.log(
    `${C.dim}Last:${C.reset} ${last.price.toFixed(6)} ${trendArrow(
      lastBps
    )} (${colorSigned(lastBps, C, 2)} bps / 5m)`
  );
  console.log();
  console.log(
    `${C.dim}Range:${C.reset} ${report.price.min.toFixed(
      3
    )} .. ${report.price.max.toFixed(3)} (${report.price.rangePct.toFixed(2)}%)`
  );
  console.log(
    `${C.dim}p95 abs move:${C.reset} ${report.returns.p95AbsBpsMove.toFixed(
      2
    )} bps   ${C.dim}max abs move:${
      C.reset
    } ${report.returns.maxAbsBpsMove.toFixed(2)} bps`
  );
  console.log(
    `${C.dim}Drawdown:${C.reset} ${colorSigned(
      report.drawdown.maxDrawdownPct,
      C,
      2
    )}%  ${C.dim}anomalies(z>=${z}):${C.reset} ${report.anomalies.length}`
  );
  console.log();
  console.log(
    `${C.bold}Price spark:${C.reset} ${C.magenta}${spark(rows)}${C.reset}`
  );
  console.log();

  console.log(
    `${C.bold}Move histogram (bps):${C.reset}\n${C.dim}${moveHistogram(
      report.largestMoves.concat(report.anomalies.slice(0, 20)),
      40
    )}${C.reset}`
  );
  console.log();
  console.log(`${C.bold}Ticker:${C.reset} ${tickerLine(report, C)}`);
  console.log();

  console.log(
    `${C.cyan}┣━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${C.reset}`
  );

  console.log(`${C.bold}Top moves:${C.reset}`);
  report.largestMoves
    .slice(0, Math.min(5, largest))
    .forEach((m: any, i: number) => {
      const flash =
        tick % 2 === 0 && Math.abs(m.signedBps) > report.returns.p95AbsBpsMove
          ? C.yellow
          : "";
      console.log(
        `${String(i + 1).padStart(2, "0")}. ${m.from} -> ${
          m.to
        } | ${flash}${colorSigned(m.signedBps, C, 2)} bps${C.reset}`
      );
    });
  console.log(
    `${C.cyan}┣━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${C.reset}`
  );
  console.log(
    `${C.dim}Refresh:${C.reset} ${refreshSec}s  ${C.dim}Theme:${C.reset} ${theme}  ${C.dim}Press Ctrl+C to stop${C.reset}`
  );
  console.log(
    `${C.cyan}┗━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${C.reset}`
  );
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
  const live = args.live === "true";
  const refreshSec = Number(args.refresh || "1");
  const theme = args.theme === "light" ? "light" : "dark";
  const abs = path.resolve(args.input);
  let tick = 0;

  const runOnce = () => {
    tick += 1;
    try {
      const rows = parseCsv(abs);
      const report = analyze(rows, z, largest);
      if (live) {
        renderLive(abs, rows, report, z, largest, refreshSec, theme, tick);
        return;
      }
      const payload = summaryOnly
        ? {
            config: {
              input: abs,
              zThreshold: z,
              largestMoves: largest,
              summaryOnly: true,
            },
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
          }
        : {
            config: { input: abs, zThreshold: z, largestMoves: largest },
            report,
          };

      const pretty = JSON.stringify(payload, null, 2);
      if (args.out) {
        const outPath = path.resolve(args.out);
        fs.writeFileSync(outPath, pretty + "\n", "utf8");
        console.error(`Saved report to ${outPath}`);
      }
      console.log(pretty);
    } catch (err: any) {
      if (!live) throw err;
      const C = THEMES[theme] || THEMES.dark;
      process.stdout.write("\x1bc");
      console.log(
        `${C.red}${C.bold}LIVE WAITING FOR VALID CSV DATA...${C.reset}`
      );
      console.log(`${C.dim}${String(err.message || err)}${C.reset}`);
      console.log(`${C.dim}File:${C.reset} ${abs}`);
      console.log(`${C.dim}Refresh:${C.reset} ${refreshSec}s`);
    }
  };

  runOnce();
  if (live) setInterval(runOnce, Math.max(1, refreshSec) * 1000);
}

main();
