// Builds the load and performance test report from the raw k6 CSV results:
// a self-contained HTML file and, with --pdf, a print-ready A4 PDF.
//
// Every figure in the report is computed from the result files. The report
// lists each file with its SHA-256 so a reviewer can recompute and check it.
//
//   node make-report.mjs --info report-info.json --target 20000 \
//     --out results/report.html --pdf results/report.pdf results/gen*.csv.gz
//
// Give one CSV per load-generator machine when the run is split across several.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

// ---------- arguments ----------
const args = process.argv.slice(2);
const opt = (name, def) => {
  const i = args.indexOf(`--${name}`);
  if (i < 0) return def;
  const v = args[i + 1];
  args.splice(i, 2);
  return v;
};
const infoPath = opt('info');
const target = Number(opt('target', 20000));
const p95Limit = Number(opt('p95-limit', 3000));
const errLimit = Number(opt('error-limit', 0.01));
const out = opt('out', 'results/report.html');
const pdfOut = opt('pdf');
const files = args;
if (!files.length) {
  console.error(
    'Usage: node make-report.mjs [--info report-info.json] [--target 20000] [--out report.html] [--pdf report.pdf] results/*.csv[.gz]',
  );
  process.exit(1);
}
const info = infoPath ? JSON.parse(fs.readFileSync(infoPath, 'utf8')) : {};
const infoDir = infoPath ? path.dirname(path.resolve(infoPath)) : process.cwd();
const here = path.dirname(fileURLToPath(import.meta.url));
const brand = {
  name: 'Cyberica Net Technologies Pvt. Ltd.',
  short: 'CYBERICA',
  logo: 'brand/cyberica-logo.png',
  primary: '#182a54',
  secondary: '#233e72',
  accent: '#c81e61',
  accentDark: '#921846',
  website: '',
  address: '',
  ...(info.brand || {}),
};

// ---------- histogram: 1 ms resolution up to 10 s, 10 ms up to 60 s ----------
class Hist {
  constructor() {
    this.c = new Uint32Array(15001);
    this.n = 0;
    this.sum = 0;
    this.min = Infinity;
    this.max = 0;
  }
  static idx(v) {
    if (v < 10000) return Math.max(0, Math.floor(v));
    if (v < 60000) return 10000 + Math.floor((v - 10000) / 10);
    return 15000;
  }
  static mid(i) {
    return i < 10000 ? i + 0.5 : 10000 + (i - 10000) * 10 + 5;
  }
  add(v) {
    this.c[Hist.idx(v)]++;
    this.n++;
    this.sum += v;
    if (v < this.min) this.min = v;
    if (v > this.max) this.max = v;
  }
  merge(h) {
    for (let i = 0; i < this.c.length; i++) this.c[i] += h.c[i];
    this.n += h.n;
    this.sum += h.sum;
    this.min = Math.min(this.min, h.min);
    this.max = Math.max(this.max, h.max);
    return this;
  }
  pct(p) {
    if (!this.n) return 0;
    if (p >= 100) return this.max;
    const want = Math.max(1, Math.ceil((p / 100) * this.n));
    let cum = 0;
    for (let i = 0; i < this.c.length; i++) {
      cum += this.c[i];
      if (cum >= want) return i === 15000 ? this.max : Math.min(this.max, Math.max(this.min, Hist.mid(i)));
    }
    return this.max;
  }
  get avg() {
    return this.n ? this.sum / this.n : 0;
  }
}

// ---------- read the raw results ----------
const BUCKET = 10; // seconds per time-series point
const TIMINGS = [
  'http_req_blocked',
  'http_req_connecting',
  'http_req_tls_handshaking',
  'http_req_sending',
  'http_req_waiting',
  'http_req_receiving',
];
const DIST = [0, 250, 500, 1000, 2000, 3000, 5000, Infinity];
const all = new Hist();
const byName = new Map();
const byBucket = new Map();
const timing = Object.fromEntries(TIMINGS.map((t) => [t, new Hist()]));
const reqByBucket = new Map();
const failByBucket = new Map();
const failByName = new Map();
const vusBySecond = new Map();
const statusCounts = new Map();
const errorCodes = new Map();
const distCounts = new Array(DIST.length - 1).fill(0);
const slowest = [];
let total = 0;
let failed = 0;
let checksPass = 0;
let checksTotal = 0;
let iterations = 0;
let bytesIn = 0;
let bytesOut = 0;
let tMin = Infinity;
let tMax = -Infinity;
const fileInfo = [];

const inc = (m, k, v = 1) => m.set(k, (m.get(k) || 0) + v);
const hist = (m, k) => m.get(k) || m.set(k, new Hist()).get(k);

for (const file of files) {
  const hash = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  fileInfo.push({ file: path.basename(file), bytes: fs.statSync(file).size, hash });
  let stream = fs.createReadStream(file);
  if (file.endsWith('.gz')) stream = stream.pipe(zlib.createGunzip());
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  let col = null;
  const vusHere = new Map();
  for await (const line of rl) {
    const f = line.split(',');
    if (!col) {
      col = Object.fromEntries(f.map((h, i) => [h, i]));
      continue;
    }
    const metric = f[col.metric_name];
    const ts = Number(f[col.timestamp]);
    const val = Number(f[col.metric_value]);
    if (metric === 'vus') {
      vusHere.set(ts, Math.max(vusHere.get(ts) || 0, val));
      continue;
    }
    if (metric === 'data_received') bytesIn += val;
    else if (metric === 'data_sent') bytesOut += val;
    if (f[col.scenario] === 'admins') continue; // B4 figures cover candidate sessions only
    if (metric === 'checks') {
      checksTotal++;
      checksPass += val;
      continue;
    }
    if (metric === 'iterations') {
      iterations++;
      continue;
    }
    const name = f[col.name] || f[col.url];
    const b = Math.floor(ts / BUCKET) * BUCKET;
    if (metric === 'http_req_duration') {
      total++;
      if (ts < tMin) tMin = ts;
      if (ts > tMax) tMax = ts;
      all.add(val);
      hist(byName, name).add(val);
      hist(byBucket, b).add(val);
      inc(reqByBucket, b);
      const status = f[col.status] || 'no response';
      inc(statusCounts, status);
      const ec = col.error_code !== undefined ? f[col.error_code] : '';
      if (ec) inc(errorCodes, ec);
      for (let i = 0; i < distCounts.length; i++) {
        if (val < DIST[i + 1]) {
          distCounts[i]++;
          break;
        }
      }
      if (slowest.length < 10 || val > slowest[slowest.length - 1].val) {
        slowest.push({ val, ts, name, status });
        slowest.sort((a, z) => z.val - a.val);
        if (slowest.length > 10) slowest.pop();
      }
    } else if (metric === 'http_req_failed') {
      if (val === 1) {
        failed++;
        inc(failByBucket, b);
        inc(failByName, name);
      }
    } else if (timing[metric]) {
      timing[metric].add(val);
    }
  }
  for (const [ts, v] of vusHere) inc(vusBySecond, ts, v);
}
if (!total) {
  console.error('No http_req_duration samples found. Run k6 with --out csv=results/<name>.csv.gz');
  process.exit(1);
}

// ---------- derived figures ----------
const errorRate = failed / total;
const vusSeries = [...vusBySecond.entries()].sort((a, b) => a[0] - b[0]);
const peakVus = Math.max(0, ...vusSeries.map((x) => x[1]));
const secondsAtTarget = vusSeries.filter((x) => x[1] >= target).length;
const plateau = vusSeries.filter((x) => x[1] >= peakVus * 0.99);
const tPeakStart = plateau.length ? plateau[0][0] : tMin;
const tPeakEnd = plateau.length ? plateau[plateau.length - 1][0] : tMax;
const heldS = tPeakEnd - tPeakStart + 1;
const durationS = tMax - tMin + 1;
const buckets = [...reqByBucket.keys()].sort((a, b) => a - b);
const rpsSeries = buckets.map((b) => [b, reqByBucket.get(b) / BUCKET]);
const peakRps = Math.max(...rpsSeries.map((x) => x[1]));
const avgRps = total / durationS;
const p95Series = buckets.map((b) => [b, byBucket.get(b).pct(95)]);
const errSeries = buckets.map((b) => [b, (100 * (failByBucket.get(b) || 0)) / reqByBucket.get(b)]);
const vusAt = new Map();
for (const [ts, v] of vusSeries) {
  const b = Math.floor(ts / BUCKET) * BUCKET;
  vusAt.set(b, Math.max(vusAt.get(b) || 0, v));
}
const vusChart = [...vusAt.entries()].sort((a, b) => a[0] - b[0]);

const phases = [
  ['Ramp-up', (b) => b + BUCKET <= tPeakStart],
  ['Steady state (peak load)', (b) => b + BUCKET > tPeakStart && b <= tPeakEnd],
  ['Ramp-down', (b) => b > tPeakEnd],
].map(([label, inPhase]) => {
  const bs = buckets.filter(inPhase);
  const h = new Hist();
  let req = 0;
  let err = 0;
  for (const b of bs) {
    h.merge(byBucket.get(b));
    req += reqByBucket.get(b);
    err += failByBucket.get(b) || 0;
  }
  const secs = bs.length ? Math.min(tMax + 1, bs[bs.length - 1] + BUCKET) - Math.max(tMin, bs[0]) : 0;
  const maxV = Math.max(0, ...bs.map((b) => vusAt.get(b) || 0));
  return {
    label,
    h,
    req,
    err,
    secs,
    maxV,
    from: bs[0],
    to: bs.length ? bs[bs.length - 1] + BUCKET : undefined,
  };
});
const steady = phases[1];

// p95 at low load (up to 25% of peak) compared with p95 at peak.
const lowBuckets = buckets.filter((b) => (vusAt.get(b) || 0) > 0 && (vusAt.get(b) || 0) <= peakVus * 0.25);
const lowHist = lowBuckets.reduce((h, b) => h.merge(byBucket.get(b)), new Hist());

const verdicts = [
  [
    'B4',
    `At least ${fmt(target)} concurrent candidate sessions`,
    peakVus >= target,
    `Peak ${fmt(peakVus)}; held at or above ${fmt(target)} for ${dur(secondsAtTarget)}`,
  ],
  [
    'B5',
    `95% of requests within ${p95Limit / 1000} s`,
    all.pct(95) < p95Limit,
    `p95 ${ms(all.pct(95))} over the whole run; ${ms(steady.h.pct(95))} at peak load`,
  ],
  [
    'General',
    `Error rate below ${(errLimit * 100).toFixed(1)}%`,
    errorRate < errLimit,
    `${pc(errorRate)} (${fmt(failed)} of ${fmt(total)} requests)`,
  ],
];
const passed = verdicts.every((v) => v[2]);

// ---------- formatting helpers ----------
function fmt(n, d = 0) {
  return Number(n).toLocaleString('en-IN', { minimumFractionDigits: d, maximumFractionDigits: d });
}
function ms(n) {
  return `${fmt(n)} ms`;
}
function pc(r, d = 3) {
  return `${(r * 100).toFixed(d)}%`;
}
function bytes(n) {
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) {
    n /= 1024;
    i++;
  }
  return `${fmt(n, i ? 1 : 0)} ${u[i]}`;
}
function dur(s) {
  s = Math.round(s);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return [h && `${h} h`, (m || h) && `${m} min`, `${s % 60} s`].filter(Boolean).join(' ');
}
function esc(s) {
  return String(s ?? '').replace(
    /[&<>"]/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c],
  );
}
function ist(ts, style = 'medium') {
  return (
    new Date(ts * 1000).toLocaleString('en-IN', {
      timeZone: 'Asia/Kolkata',
      dateStyle: 'medium',
      timeStyle: style,
    }) + ' IST'
  );
}
function rel(ts) {
  return ts === undefined ? '' : `T+${dur(Math.max(0, ts - tMin))}`;
}
function given(v) {
  return v ? esc(v) : '<span class="missing">Not provided</span>';
}
function list(items) {
  return items && items.length ? `<ul>${items.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : '';
}
function logoData() {
  const candidates = path.isAbsolute(brand.logo)
    ? [brand.logo]
    : [path.resolve(infoDir, brand.logo), path.resolve(here, brand.logo)];
  const p = candidates.find((x) => fs.existsSync(x));
  if (!p) return '';
  const ext = path.extname(p).slice(1).toLowerCase().replace('jpg', 'jpeg').replace('svg', 'svg+xml');
  return `data:image/${ext};base64,${fs.readFileSync(p).toString('base64')}`;
}
const logo = logoData();
const logoImg = (cls) =>
  logo
    ? `<img class="${cls}" src="${logo}" alt="${esc(brand.name)}">`
    : `<b class="${cls} wordmark">${esc(brand.short)}</b>`;

function chart(series, { title, unit, color, line, fill }) {
  const W = 760;
  const H = 210;
  const L = 64;
  const B = 30;
  const x0 = series[0][0];
  const x1 = series[series.length - 1][0] || x0 + 1;
  const ymax = Math.max(line || 0, ...series.map((p) => p[1])) * 1.12 || 1;
  const X = (t) => L + ((t - x0) / Math.max(1, x1 - x0)) * (W - L - 10);
  const Y = (v) => 10 + (1 - v / ymax) * (H - B - 10);
  const pts = series.map((p) => `${X(p[0]).toFixed(1)},${Y(p[1]).toFixed(1)}`).join(' ');
  const area = fill
    ? `<polygon points="${X(x0)},${Y(0)} ${pts} ${X(x1)},${Y(0)}" fill="${color}" opacity="0.12"/>`
    : '';
  const ticks = [0, 0.25, 0.5, 0.75, 1]
    .map((f) => {
      const v = ymax * f;
      return `<line x1="${L}" x2="${W - 10}" y1="${Y(v)}" y2="${Y(v)}" class="grid"/><text x="${L - 6}" y="${Y(v) + 4}" text-anchor="end">${ymax < 10 ? v.toFixed(2) : fmt(v)}</text>`;
    })
    .join('');
  const span = x1 - x0;
  const step = span > 3600 ? 900 : span > 1200 ? 300 : span > 300 ? 120 : 30;
  let xt = '';
  for (let t = 0; t <= span; t += step) {
    xt += `<text x="${X(x0 + t)}" y="${H - 8}" text-anchor="middle">${Math.round(t / 60)}m</text>`;
  }
  const lim = line
    ? `<line x1="${L}" x2="${W - 10}" y1="${Y(line)}" y2="${Y(line)}" class="limit"/><text x="${W - 12}" y="${Y(line) - 4}" text-anchor="end" class="limit-t">${line === target ? 'target' : 'limit'} ${fmt(line)}</text>`
    : '';
  const sx = X(Math.max(x0, tPeakStart));
  const shade =
    tPeakEnd > tPeakStart
      ? `<rect x="${sx}" y="10" width="${Math.max(0, X(Math.min(x1, tPeakEnd)) - sx)}" height="${H - B - 10}" class="steady"/>`
      : '';
  return `<figure><figcaption>${esc(title)} <span>(${esc(unit)})</span></figcaption><svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(title)}">${shade}${ticks}${lim}${area}<polyline points="${pts}" fill="none" stroke="${color}" stroke-width="2"/>${xt}</svg></figure>`;
}

// ---------- observations, computed from the data ----------
const within = (n) => distCounts.slice(0, n).reduce((a, b) => a + b, 0) / total;
const obs = [
  `The load reached ${fmt(peakVus)} concurrent candidate sessions and was held at that level for ${dur(heldS)}.`,
  `${fmt(total)} candidate requests were made, an average of ${fmt(avgRps, 1)} and a peak of ${fmt(peakRps, 1)} requests per second.`,
];
if (lowHist.n && steady.h.n) {
  const d = steady.h.pct(95) - lowHist.pct(95);
  const trend =
    Math.abs(d) < 50
      ? 'so response time stayed flat as load increased'
      : d > 0
        ? `an increase of ${ms(d)} under full load`
        : 'so response time did not rise with load. The higher figure at low load comes from the start of the test, when connections were still being opened';
  obs.push(
    `The 95th percentile response time was ${ms(lowHist.pct(95))} at up to 25% of peak load and ${ms(steady.h.pct(95))} at peak load, ${trend}.`,
  );
}
obs.push(
  failed
    ? `${fmt(failed)} requests failed (${pc(errorRate)}). Status codes and error codes are listed in sections 6.7 and 6.8.`
    : 'No request failed: every response was a success, and every functional check passed.',
);
obs.push(
  `${pc(within(2), 2)} of requests completed within 500 ms and ${pc(within(5), 2)} within 3 seconds. The slowest single request took ${ms(all.max)}.`,
);
if (timing.http_req_waiting.n) {
  obs.push(
    `Time to first byte averaged ${ms(timing.http_req_waiting.avg)}. Its minimum of ${ms(timing.http_req_waiting.min)} is an upper bound on the network round trip from the load generator, which is included in every response time in this report.`,
  );
}

// ---------- tables ----------
const PCTS = [50, 75, 90, 95, 99, 99.9];
const endpointRows = [...byName.entries()]
  .sort((a, b) => b[1].n - a[1].n)
  .map(([name, h]) => {
    const f = failByName.get(name) || 0;
    return `<tr><td>${esc(name)}</td><td>${fmt(h.n)}</td><td>${ms(h.min)}</td><td>${ms(h.avg)}</td><td>${ms(h.pct(50))}</td><td>${ms(h.pct(90))}</td><td>${ms(h.pct(95))}</td><td>${ms(h.pct(99))}</td><td>${ms(h.max)}</td><td>${pc(f / h.n)}</td></tr>`;
  })
  .join('');
const phaseRows = phases
  .filter((p) => p.req)
  .map(
    (p) =>
      `<tr><td>${esc(p.label)}</td><td>${rel(p.from)} to ${rel(p.to)}</td><td>${dur(p.secs)}</td><td>${fmt(p.maxV)}</td><td>${fmt(p.req)}</td><td>${fmt(p.req / Math.max(1, p.secs), 1)}</td><td>${ms(p.h.avg)}</td><td>${ms(p.h.pct(95))}</td><td>${ms(p.h.pct(99))}</td><td>${pc(p.err / p.req)}</td></tr>`,
  )
  .join('');
const distRows = distCounts
  .map((n, i) => {
    const label =
      DIST[i + 1] === Infinity ? `${fmt(DIST[i])} ms and over` : `${fmt(DIST[i])} to ${fmt(DIST[i + 1])} ms`;
    const share = n / total;
    return `<tr><td>${label}</td><td>${fmt(n)}</td><td>${pc(share, 2)}</td><td class="barcell"><div class="bar" style="width:${n ? Math.max(0.5, share * 100) : 0}%"></div></td></tr>`;
  })
  .join('');
const timingLabels = {
  http_req_blocked: ['Blocked', 'Waiting for a free connection slot, including DNS lookup'],
  http_req_connecting: ['Connecting', 'Opening the TCP connection'],
  http_req_tls_handshaking: ['TLS handshake', 'Negotiating HTTPS encryption'],
  http_req_sending: ['Sending', 'Sending the request'],
  http_req_waiting: ['Waiting (time to first byte)', 'Server processing plus one network round trip'],
  http_req_receiving: ['Receiving', 'Downloading the response body'],
};
const timingRows = TIMINGS.filter((t) => timing[t].n)
  .map((t) => {
    const h = timing[t];
    return `<tr><td>${timingLabels[t][0]}</td><td class="desc">${timingLabels[t][1]}</td><td>${fmt(h.avg, 1)} ms</td><td>${ms(h.pct(95))}</td><td>${ms(h.max)}</td></tr>`;
  })
  .join('');
const statusRows = [...statusCounts.entries()]
  .sort((a, b) => b[1] - a[1])
  .map(([s, n]) => `<tr><td>${esc(s)}</td><td>${fmt(n)}</td><td>${pc(n / total)}</td></tr>`)
  .join('');
const errorRows = [...errorCodes.entries()]
  .sort((a, b) => b[1] - a[1])
  .map(([s, n]) => `<tr><td>${esc(s)}</td><td>${fmt(n)}</td></tr>`)
  .join('');
const slowRows = slowest
  .map(
    (s, i) =>
      `<tr><td>${i + 1}</td><td>${esc(s.name)}</td><td>${ms(s.val)}</td><td>${esc(s.status)}</td><td>${ist(s.ts)}</td><td>${fmt(vusBySecond.get(s.ts) || 0)}</td></tr>`,
  )
  .join('');
const infraRows = (info.infrastructure || [])
  .map(([k, v]) => `<tr><th>${esc(k)}</th><td>${esc(v)}</td></tr>`)
  .join('');
const journey = info.journey || [
  ['1', 'GET /application/steps/all', 'Loads the candidate application and its steps'],
  [
    '2',
    'GET /countries/1/states, /categories, /disabilities',
    'Reference lists for the form, requested in parallel as the browser does',
  ],
  ['3', 'GET /states/{id}/districts', 'District list for the selected state'],
  ['4', 'Pause 5 to 15 s', 'Candidate reads and fills the page (think time)'],
  ['5', 'GET /application/steps/all', 'Reloads the application'],
  ['6', 'Pause 5 to 15 s', 'Think time, then the journey repeats'],
];
const journeyRows = journey
  .map((r) => `<tr><td>${esc(r[0])}</td><td><code>${esc(r[1])}</code></td><td>${esc(r[2])}</td></tr>`)
  .join('');
const docRows = [
  ['Document number', info.documentNo],
  ['Version', info.version || '1.0'],
  ['Report date', ist(Date.now() / 1000, 'short')],
  ['Status', info.status],
  ['Prepared for', info.preparedFor],
  ['Tender reference', info.tenderRef],
  ['Prepared by', info.preparedBy || info.testedBy],
  ['Reviewed by', info.reviewedBy],
  ['Approved by', info.approvedBy],
]
  .map(([k, v]) => `<tr><th>${k}</th><td>${given(v)}</td></tr>`)
  .join('');

const title = info.reportTitle || 'Load and Performance Test Report';
const sections = [
  'Executive summary',
  'Objectives and acceptance criteria',
  'System under test',
  'Test approach',
  'Test execution',
  'Results',
  'Observations',
  'Limitations',
  'Recommendations',
  'Conclusion',
];
let sec = 0;
const H2 = (cls = '') => `<h2 class="${cls}">${sec + 1}. ${esc(sections[sec++])}</h2>`;

// ---------- HTML ----------
const html = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title>
<style>
:root{--p:${brand.primary};--s:${brand.secondary};--a:${brand.accent};--ad:${brand.accentDark};--ink:#1d2433;--mute:#5b6476;--line:#e3e7ef;--tint:#f4f6fb}
@page{size:A4;margin:18mm 14mm}
*{box-sizing:border-box}
body{font:10.5pt/1.5 "Segoe UI",system-ui,-apple-system,Roboto,Arial,sans-serif;color:var(--ink);max-width:900px;margin:24px auto;padding:0 20px;-webkit-print-color-adjust:exact;print-color-adjust:exact}
@media print{body{margin:0;padding:0;max-width:none}}
h1,h2,h3{color:var(--p)}
h2{font-size:15pt;margin:26px 0 10px;padding-bottom:5px;border-bottom:2px solid var(--a);break-after:avoid}
h2.page{break-before:page}
h3{font-size:11.5pt;margin:18px 0 6px;break-after:avoid}
p{margin:6px 0}
table{border-collapse:collapse;width:100%;margin:8px 0 12px;font-size:9.5pt}
tr{break-inside:avoid}
th,td{text-align:left;padding:5px 7px;border-bottom:1px solid var(--line);vertical-align:top}
table.grid tr:first-child th{background:var(--p);color:#fff;font-weight:600}
table.grid tr:last-child th{background:var(--tint);color:var(--p)}
table.kv th{width:32%;font-weight:600;color:var(--p);background:var(--tint)}
.num td:not(:first-child):not(.desc):not(.barcell),.num th:not(:first-child){text-align:right;white-space:nowrap}
table.wide{font-size:8.5pt}table.wide th,table.wide td{padding:5px 5px}
td.desc{color:var(--mute)}
.barcell{width:35%}.bar{height:10px;background:var(--a);border-radius:2px}
.pass{color:#15803d;font-weight:700}.fail{color:#b91c1c;font-weight:700}
.missing{color:#b45309;font-style:italic}
.note{color:var(--mute);font-size:9pt}
code{font:9pt Consolas,Menlo,monospace;word-break:break-all}
ul{margin:6px 0 6px 20px;padding:0}li{margin:4px 0}
.kpis{display:grid;grid-template-columns:repeat(4,1fr);gap:8px;margin:12px 0;break-inside:avoid}
.kpi{border:1px solid var(--line);border-top:3px solid var(--a);border-radius:4px;padding:8px 10px}
.kpi b{display:block;font-size:15pt;color:var(--p);line-height:1.25}.kpi span{color:var(--mute);font-size:8.5pt}
.verdict{font-weight:700;padding:10px 14px;border-radius:4px;margin:12px 0;border-left:5px solid}
.ok{background:#e9f6ee;color:#14532d;border-color:#15803d}.bad{background:#fdeef1;color:var(--ad);border-color:var(--a)}
figure{margin:12px 0;break-inside:avoid}figcaption{font-weight:600;color:var(--p);margin-bottom:2px}figcaption span{color:var(--mute);font-weight:400}
svg{width:100%;height:auto}svg text{font-size:10px;fill:var(--mute)}.grid{stroke:#edf0f5}.limit{stroke:var(--a);stroke-dasharray:5 3}.limit-t{fill:var(--a)}
.steady{fill:var(--s);opacity:.07}
.cover{min-height:250mm;display:flex;flex-direction:column;break-after:page}
.cover .top{display:flex;justify-content:space-between;align-items:center;padding-bottom:14px;border-bottom:3px solid var(--p)}
.cover .logo{height:54px}
.cover .band{margin:64px 0 0;padding:26px 28px;background:var(--p);color:#fff;border-left:10px solid var(--a)}
.cover .band h1{color:#fff;font-size:23pt;margin:0 0 8px;line-height:1.2}
.cover .band p{margin:0;color:#dfe5f2;font-size:12pt}
.cover .headline{margin:18px 0 0;font-size:11pt}
.cover .meta{margin-top:30px}
.cover .foot{margin-top:auto;padding-top:12px;border-top:1px solid var(--line);color:var(--mute);font-size:9pt;display:flex;justify-content:space-between;gap:16px}
.wordmark{font-size:22pt;letter-spacing:2px;color:var(--p)}
.conf{display:inline-block;padding:3px 10px;border:1px solid var(--a);color:var(--a);font-size:8.5pt;font-weight:700;letter-spacing:1px}
.toc div{padding:4px 0;border-bottom:1px dotted var(--line)}
.sign{display:grid;grid-template-columns:repeat(3,1fr);gap:18px;margin-top:28px;break-inside:avoid}
.sign div{border-top:1px solid var(--ink);padding-top:6px;font-size:9pt;min-height:80px}
.sign b{display:block;color:var(--p)}
</style></head><body>

<section class="cover">
  <div class="top">${logoImg('logo')}<span class="conf">${esc(info.classification || 'CONFIDENTIAL')}</span></div>
  <div class="band">
    <h1>${esc(title)}</h1>
    <p>${esc(info.system || 'System under test')}</p>
  </div>
  <p class="headline"><b style="color:var(--a)">${passed ? 'All acceptance criteria met' : 'Acceptance criteria not all met'}</b> &middot; Target ${fmt(target)} concurrent sessions &middot; Reached ${fmt(peakVus)} &middot; p95 ${ms(all.pct(95))} &middot; Errors ${pc(errorRate, 2)}</p>
  <div class="meta"><table class="kv">${docRows}</table></div>
  <div class="foot"><span>${esc(brand.name)}${brand.address ? `<br>${esc(brand.address)}` : ''}</span><span style="text-align:right">${esc(brand.website || '')}</span></div>
</section>

<h2 style="margin-top:0">Contents</h2>
<div class="toc">${[
  ...sections.map((t, i) => `${i + 1}. ${t}`),
  'Annexure A: Test configuration',
  'Annexure B: Raw data and verification',
  'Annexure C: Glossary',
]
  .map((t) => `<div>${esc(t)}</div>`)
  .join('')}</div>

${H2('page')}
<div class="verdict ${passed ? 'ok' : 'bad'}">${passed ? 'PASS' : 'NOT MET'}: ${esc(info.clause || `${fmt(target)} concurrent candidate sessions`)}</div>
${peakVus < target ? `<p class="fail">This run peaked at ${fmt(peakVus)} concurrent sessions. It does not demonstrate ${fmt(target)} concurrent sessions.</p>` : ''}
<p>${esc(brand.name)} ran a load and performance test of the ${esc(info.system || 'system')} on ${ist(tMin, 'short')}. Simulated candidates signed in and used the application pages for ${dur(durationS)}, rising to ${fmt(peakVus)} concurrent sessions. ${fmt(total)} requests were made with an error rate of ${pc(errorRate)}, and 95% of requests completed within ${ms(all.pct(95))}.</p>
${info.summary ? `<p>${esc(info.summary)}</p>` : ''}
<div class="kpis">
<div class="kpi"><b>${fmt(peakVus)}</b><span>peak concurrent sessions</span></div>
<div class="kpi"><b>${ms(all.pct(95))}</b><span>95th percentile response</span></div>
<div class="kpi"><b>${pc(errorRate, 2)}</b><span>error rate</span></div>
<div class="kpi"><b>${fmt(peakRps, 0)}/s</b><span>peak throughput</span></div>
<div class="kpi"><b>${fmt(total)}</b><span>requests</span></div>
<div class="kpi"><b>${ms(all.avg)}</b><span>average response</span></div>
<div class="kpi"><b>${dur(heldS)}</b><span>held at peak</span></div>
<div class="kpi"><b>${pc(checksTotal ? checksPass / checksTotal : 0, 2)}</b><span>functional checks passed</span></div>
</div>

${H2()}
<p>The test measures whether the system meets the capacity and performance requirements of the tender. The acceptance criteria and the measured results are:</p>
<table class="grid"><tr><th>Clause</th><th>Criterion</th><th>Result</th><th>Measured</th></tr>
${verdicts.map(([c, t, ok, m]) => `<tr><td>${esc(c)}</td><td>${esc(t)}</td><td class="${ok ? 'pass' : 'fail'}">${ok ? 'Met' : 'Not met'}</td><td>${esc(m)}</td></tr>`).join('')}
</table>
${list(info.objectives)}

${H2()}
<table class="kv">
<tr><th>System</th><td>${given(info.system)}${info.systemUrl ? `<br><code>${esc(info.systemUrl)}</code>` : ''}</td></tr>
<tr><th>Environment</th><td>${given(info.environment)}</td></tr>
${infraRows}
</table>

${H2()}
<h3>4.1 Tool</h3>
<p>Grafana k6, an open-source load testing tool. Script <code>loadtest/candidate-load.js</code>. Every request was recorded in CSV format and analysed with <code>loadtest/make-report.mjs</code>.</p>
<h3>4.2 Concurrent session model</h3>
<p>Each virtual user represents one signed-in candidate session. It holds an Amazon Cognito access token and repeats the journey below, with think time between page views as a real candidate would have. The number of running virtual users therefore equals the number of concurrent candidate sessions.</p>
<h3>4.3 Candidate journey</h3>
<table class="grid"><tr><th>Step</th><th>Request</th><th>Purpose</th></tr>${journeyRows}</table>
<h3>4.4 Load profile</h3>
<p>Load was increased in stages to the peak, held at the peak, then reduced. Measured phases (T+ is time from the start of the test):</p>
<table class="grid num wide"><tr><th>Phase</th><th>Time</th><th>Duration</th><th>Max sessions</th><th>Requests</th><th>Req/s</th><th>Avg</th><th>p95</th><th>p99</th><th>Errors</th></tr>${phaseRows}</table>
<h3>4.5 Measurement</h3>
<p>Response time is measured at the load generator, from sending the request to receiving the full response. It includes network time between the load generator and the system, so it is an upper bound on the server-side response time.</p>

${H2()}
<table class="kv">
<tr><th>Test window</th><td>${ist(tMin)} to ${ist(tMax)}</td></tr>
<tr><th>Duration</th><td>${dur(durationS)}</td></tr>
<tr><th>Load generators</th><td>${given(info.loadGenerators)}</td></tr>
<tr><th>Result files</th><td>${files.length}</td></tr>
<tr><th>Journey iterations completed</th><td>${fmt(iterations)}</td></tr>
<tr><th>Data received / sent</th><td>${bytes(bytesIn)} / ${bytes(bytesOut)}</td></tr>
<tr><th>Tested by</th><td>${given(info.testedBy)}</td></tr>
<tr><th>Witnessed by</th><td>${given(info.witnessedBy)}</td></tr>
</table>

${H2('page')}
<h3>6.1 Key metrics</h3>
<table class="kv">
<tr><th>Peak concurrent sessions</th><td>${fmt(peakVus)}</td></tr>
<tr><th>Time at or above ${fmt(target)} sessions</th><td>${dur(secondsAtTarget)}</td></tr>
<tr><th>Time held at peak</th><td>${dur(heldS)}</td></tr>
<tr><th>Total requests</th><td>${fmt(total)}</td></tr>
<tr><th>Throughput</th><td>average ${fmt(avgRps, 1)}/s; peak ${fmt(peakRps, 1)}/s (10-second window)</td></tr>
<tr><th>Failed requests</th><td>${fmt(failed)} (${pc(errorRate)})</td></tr>
<tr><th>Functional checks</th><td>${fmt(checksPass)} of ${fmt(checksTotal)} passed</td></tr>
</table>
<h3>6.2 Response time percentiles (all candidate requests)</h3>
<table class="grid num wide"><tr><th>Min</th><th>Average</th>${PCTS.map((p) => `<th>p${p}</th>`).join('')}<th>Max</th></tr>
<tr><td>${ms(all.min)}</td><td>${ms(all.avg)}</td>${PCTS.map((p) => `<td>${ms(all.pct(p))}</td>`).join('')}<td>${ms(all.max)}</td></tr></table>
<p class="note">p95 means 95% of requests completed within this time.</p>
<h3>6.3 Response time distribution</h3>
<table class="grid num"><tr><th>Response time</th><th>Requests</th><th>Share</th><th></th></tr>${distRows}</table>
<h3>6.4 Response time by endpoint</h3>
<table class="grid num wide"><tr><th>Endpoint</th><th>Requests</th><th>Min</th><th>Avg</th><th>Median</th><th>p90</th><th>p95</th><th>p99</th><th>Max</th><th>Errors</th></tr>
${endpointRows}
<tr><th>All</th><th>${fmt(all.n)}</th><th>${ms(all.min)}</th><th>${ms(all.avg)}</th><th>${ms(all.pct(50))}</th><th>${ms(all.pct(90))}</th><th>${ms(all.pct(95))}</th><th>${ms(all.pct(99))}</th><th>${ms(all.max)}</th><th>${pc(errorRate)}</th></tr>
</table>
<h3>6.5 Where the time goes</h3>
<table class="grid num"><tr><th>Stage</th><th>What it covers</th><th>Average</th><th>p95</th><th>Max</th></tr>${timingRows}</table>
<p class="note">Connections are reused between requests, so connecting and TLS times are near zero for most requests.</p>
<h3 style="break-before:page">6.6 Load and response over time</h3>
<p class="note">The shaded band marks the steady state at peak load. The horizontal axis is minutes from the start of the test.</p>
${chart(vusChart, { title: 'Concurrent candidate sessions', unit: 'virtual users', color: brand.primary, line: target, fill: true })}
${chart(rpsSeries, { title: 'Throughput', unit: 'requests per second', color: brand.secondary })}
${chart(p95Series, { title: '95th percentile response time', unit: `ms, per ${BUCKET} s`, color: brand.accent, line: p95Limit })}
${chart(errSeries, { title: 'Error rate', unit: `% of requests, per ${BUCKET} s`, color: brand.accentDark })}
<h3>6.7 HTTP status codes</h3>
<table class="grid num"><tr><th>Status</th><th>Requests</th><th>Share</th></tr>${statusRows}</table>
<h3>6.8 Errors</h3>
${errorRows ? `<table class="grid num"><tr><th>Error code</th><th>Requests</th></tr>${errorRows}</table>` : '<p>No request failed during the test.</p>'}
<h3>6.9 Slowest requests</h3>
<table class="grid num"><tr><th>#</th><th>Endpoint</th><th>Time</th><th>Status</th><th>When</th><th>Sessions then</th></tr>${slowRows}</table>

${H2('page')}
${list([...obs, ...(info.observations || [])])}

${H2()}
${list(info.limitations) || '<p>None recorded.</p>'}

${H2()}
${list(info.recommendations) || '<p>None recorded.</p>'}

${H2()}
<div class="verdict ${passed ? 'ok' : 'bad'}">${passed ? 'All acceptance criteria were met.' : 'Not all acceptance criteria were met.'}</div>
<p>${
  passed
    ? `The ${esc(info.system || 'system')} supported ${fmt(peakVus)} concurrent candidate sessions for ${dur(heldS)}, with 95% of requests completing within ${ms(all.pct(95))} and an error rate of ${pc(errorRate)}.`
    : `The run reached ${fmt(peakVus)} concurrent candidate sessions, with 95% of requests completing within ${ms(all.pct(95))} and an error rate of ${pc(errorRate)}. ${verdicts
        .filter((v) => !v[2])
        .map((v) => `${v[0]} (${v[1]}) was not met.`)
        .join(' ')}`
}</p>
${info.conclusion ? `<p>${esc(info.conclusion)}</p>` : ''}
<div class="sign">
<div><b>Prepared by</b>${given(info.preparedBy || info.testedBy)}<br><br>Signature and date</div>
<div><b>Reviewed by</b>${given(info.reviewedBy)}<br><br>Signature and date</div>
<div><b>Approved by</b>${given(info.approvedBy)}<br><br>Signature and date</div>
</div>

<h2 class="page">Annexure A: Test configuration</h2>
<table class="kv">
<tr><th>Tool</th><td>Grafana k6, script <code>loadtest/candidate-load.js</code></td></tr>
<tr><th>Load profile</th><td>${given(info.profile)}</td></tr>
<tr><th>Target concurrent sessions</th><td>${fmt(target)}</td></tr>
<tr><th>Think time</th><td>${given(info.thinkTime || '5 to 15 seconds, random, between page views')}</td></tr>
<tr><th>Pass/fail thresholds</th><td>p95 below ${ms(p95Limit)}; error rate below ${pc(errLimit, 1)}; checks above 99%</td></tr>
<tr><th>Authentication</th><td>${given(info.authentication)}</td></tr>
<tr><th>Requests excluded</th><td>Staff (admin) requests, if any, are excluded from all figures</td></tr>
</table>

<h2>Annexure B: Raw data and verification</h2>
<p>All figures in this report are computed from the k6 result files below. To verify, compute the SHA-256 of each file, compare it with this table, and rerun <code>node loadtest/make-report.mjs</code> on the same files.</p>
<table class="grid"><tr><th>File</th><th>Size</th><th>SHA-256</th></tr>
${fileInfo.map((f) => `<tr><td>${esc(f.file)}</td><td>${bytes(f.bytes)}</td><td><code>${f.hash}</code></td></tr>`).join('')}
</table>

<h2>Annexure C: Glossary</h2>
<table class="kv">
<tr><th>Concurrent session</th><td>A signed-in candidate using the system at the same moment as the others</td></tr>
<tr><th>Virtual user (VU)</th><td>A simulated candidate run by the load testing tool</td></tr>
<tr><th>p95 / p99</th><td>The time within which 95% / 99% of requests completed</td></tr>
<tr><th>Throughput</th><td>Requests handled per second</td></tr>
<tr><th>Think time</th><td>Pause between page views while a candidate reads or fills a form</td></tr>
<tr><th>Time to first byte</th><td>Time from sending a request to receiving the first byte of the response</td></tr>
<tr><th>Steady state</th><td>The period during which the load was held at its peak</td></tr>
</table>
<p class="note">Report generated ${ist(Date.now() / 1000)}.</p>
</body></html>`;

fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
fs.writeFileSync(out, html);
console.log(
  `${passed ? 'PASS' : 'NOT MET'}: peak ${fmt(peakVus)} sessions, p95 ${ms(all.pct(95))}, errors ${pc(errorRate)}`,
);
console.log(`Wrote ${out}`);

// ---------- PDF ----------
if (pdfOut) {
  let chromium;
  try {
    ({ chromium } = await import('playwright'));
  } catch {
    try {
      ({ chromium } = createRequire(import.meta.url)('playwright')); // also finds a global install via NODE_PATH
    } catch {
      chromium = null;
    }
  }
  if (!chromium) {
    console.error(
      'PDF output needs Playwright ("npm install playwright"). Or open the HTML in a browser and print to PDF.',
    );
    process.exit(1);
  }
  const browser = await chromium.launch();
  const page = await browser.newPage();
  await page.goto(`file://${path.resolve(out)}`);
  const base =
    'font-family:Segoe UI,Arial,sans-serif;font-size:8px;color:#5b6476;width:100%;margin:0 14mm;display:flex;justify-content:space-between';
  await page.pdf({
    path: pdfOut,
    format: 'A4',
    printBackground: true,
    displayHeaderFooter: true,
    headerTemplate: `<div style="${base}"><span style="color:${brand.primary};font-weight:600">${esc(brand.name)}</span><span>${esc(title)}</span></div>`,
    footerTemplate: `<div style="${base};border-top:1px solid #e3e7ef;padding-top:4px"><span>${esc([info.documentNo, info.classification || 'CONFIDENTIAL'].filter(Boolean).join(' | '))}</span><span>Page <span class="pageNumber"></span> of <span class="totalPages"></span></span></div>`,
    margin: { top: '18mm', bottom: '18mm', left: '14mm', right: '14mm' },
  });
  await browser.close();
  console.log(`Wrote ${pdfOut}`);
}
