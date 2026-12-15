// Builds the load-test report (one self-contained HTML file) from the raw k6
// CSV results. Every figure in the report is computed from those files; the
// report lists each file with its SHA-256 so a reviewer can check it against
// the raw data.
//
//   node make-report.mjs --info report-info.json --target 20000 \
//     --out results/report.html results/gen1.csv.gz results/gen2.csv.gz ...
//
// Give one CSV per load-generator machine when the run is split across several.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import readline from 'node:readline';

const args = process.argv.slice(2);
const opt = (name, def) => {
  const i = args.indexOf(`--${name}`);
  if (i < 0) return def;
  const [v] = args.splice(i, 2).slice(1);
  return v;
};
const infoPath = opt('info');
const target = Number(opt('target', 20000));
const p95Limit = Number(opt('p95-limit', 3000));
const errLimit = Number(opt('error-limit', 0.01));
const out = opt('out', 'results/report.html');
const files = args;
if (!files.length) {
  console.error(
    'Usage: node make-report.mjs [--info report-info.json] [--target 20000] [--out report.html] results/*.csv[.gz]',
  );
  process.exit(1);
}
const info = infoPath ? JSON.parse(fs.readFileSync(infoPath, 'utf8')) : {};

const BUCKET = 10; // seconds per chart point
const durAll = [];
const durByName = new Map();
const durByBucket = new Map();
const reqByBucket = new Map();
const failByBucket = new Map();
const failByName = new Map();
const vusBySecond = new Map(); // second -> sum over files of that file's max VUs
const statusCounts = new Map();
let total = 0;
let failed = 0;
let checksPass = 0;
let checksTotal = 0;
let tMin = Infinity;
let tMax = -Infinity;
const fileInfo = [];

const inc = (m, k, v = 1) => m.set(k, (m.get(k) || 0) + v);
const push = (m, k, v) => (m.get(k) || m.set(k, []).get(k)).push(v);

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
    if (metric === 'checks') {
      checksTotal++;
      checksPass += val;
      continue;
    }
    if (f[col.scenario] === 'admins') continue; // the B4 figures are for candidate sessions
    const name = f[col.name] || f[col.url];
    const b = Math.floor(ts / BUCKET) * BUCKET;
    if (metric === 'http_req_duration') {
      total++;
      tMin = Math.min(tMin, ts);
      tMax = Math.max(tMax, ts);
      durAll.push(val);
      push(durByName, name, val);
      push(durByBucket, b, val);
      inc(reqByBucket, b);
      inc(statusCounts, f[col.status] || 'no response');
    } else if (metric === 'http_req_failed' && val === 1) {
      failed++;
      inc(failByBucket, b);
      inc(failByName, name);
    }
  }
  for (const [ts, v] of vusHere) inc(vusBySecond, ts, v);
}
if (!total) {
  console.error('No http_req_duration samples found. Run k6 with --out csv=results/<name>.csv.gz');
  process.exit(1);
}

const pct = (sorted, p) =>
  sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))];
const sortNum = (a) => Float64Array.from(a).sort();
const stats = (arr) => {
  const s = sortNum(arr);
  const sum = s.reduce((x, y) => x + y, 0);
  return {
    n: s.length,
    avg: sum / s.length,
    p50: pct(s, 50),
    p90: pct(s, 90),
    p95: pct(s, 95),
    p99: pct(s, 99),
    max: s[s.length - 1],
  };
};
const overall = stats(durAll);
const errorRate = failed / total;
const vusSeries = [...vusBySecond.entries()].sort((a, b) => a[0] - b[0]);
const peakVus = Math.max(0, ...vusSeries.map((x) => x[1]));
const secondsAtTarget = vusSeries.filter((x) => x[1] >= target).length;
const buckets = [...reqByBucket.keys()].sort((a, b) => a - b);
const rpsSeries = buckets.map((b) => [b, reqByBucket.get(b) / BUCKET]);
const peakRps = Math.max(...rpsSeries.map((x) => x[1]));
const durationS = tMax - tMin + 1;
const p95Series = buckets.map((b) => [b, stats(durByBucket.get(b)).p95]);
const errSeries = buckets.map((b) => [b, (100 * (failByBucket.get(b) || 0)) / reqByBucket.get(b)]);
const vusChart = [];
for (const [ts, v] of vusSeries) {
  const b = Math.floor(ts / BUCKET) * BUCKET;
  if (!vusChart.length || vusChart[vusChart.length - 1][0] !== b) vusChart.push([b, v]);
  else vusChart[vusChart.length - 1][1] = Math.max(vusChart[vusChart.length - 1][1], v);
}

const verdicts = [
  [
    `Concurrent candidate sessions reached ${fmt(target)}`,
    peakVus >= target,
    `Peak ${fmt(peakVus)}; held at or above ${fmt(target)} for ${dur(secondsAtTarget)}`,
  ],
  [
    `95% of requests within ${p95Limit / 1000} s (B5)`,
    overall.p95 < p95Limit,
    `p95 ${ms(overall.p95)} over the whole run`,
  ],
  [
    `Error rate below ${(errLimit * 100).toFixed(1)}%`,
    errorRate < errLimit,
    `${(errorRate * 100).toFixed(3)}% (${fmt(failed)} of ${fmt(total)} requests)`,
  ],
];
const passed = verdicts.every((v) => v[1]);

function fmt(n) {
  return Math.round(n).toLocaleString('en-IN');
}
function ms(n) {
  return `${fmt(n)} ms`;
}
function dur(s) {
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
function istTime(ts) {
  return (
    new Date(ts * 1000).toLocaleString('en-IN', {
      timeZone: 'Asia/Kolkata',
      dateStyle: 'medium',
      timeStyle: 'medium',
    }) + ' IST'
  );
}
function given(v) {
  return v ? esc(v) : '<span class="missing">Not provided</span>';
}

function chart(series, { title, unit, color, line }) {
  const W = 760;
  const H = 200;
  const L = 64;
  const B = 28;
  const x0 = series[0][0];
  const x1 = series[series.length - 1][0] || x0 + 1;
  const ymax = Math.max(line || 0, ...series.map((p) => p[1])) * 1.1 || 1;
  const X = (t) => L + ((t - x0) / Math.max(1, x1 - x0)) * (W - L - 10);
  const Y = (v) => 10 + (1 - v / ymax) * (H - B - 10);
  const pts = series.map((p) => `${X(p[0]).toFixed(1)},${Y(p[1]).toFixed(1)}`).join(' ');
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => {
    const v = ymax * f;
    return `<line x1="${L}" x2="${W - 10}" y1="${Y(v)}" y2="${Y(v)}" class="grid"/><text x="${L - 6}" y="${Y(v) + 4}" text-anchor="end">${ymax < 10 ? v.toFixed(2) : fmt(v)}</text>`;
  });
  const mins = Math.round((x1 - x0) / 60);
  const lineEl = line
    ? `<line x1="${L}" x2="${W - 10}" y1="${Y(line)}" y2="${Y(line)}" class="limit"/><text x="${W - 12}" y="${Y(line) - 4}" text-anchor="end" class="limit-t">limit ${fmt(line)}</text>`
    : '';
  return `<figure><figcaption>${esc(title)} <span>(${esc(unit)})</span></figcaption><svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(title)}">${ticks.join('')}${lineEl}<polyline points="${pts}" fill="none" stroke="${color}" stroke-width="2"/><text x="${L}" y="${H - 6}">0 min</text><text x="${W - 10}" y="${H - 6}" text-anchor="end">${mins} min</text></svg></figure>`;
}

const endpointRows = [...durByName.entries()]
  .map(([name, arr]) => [name, stats(arr), failByName.get(name) || 0])
  .sort((a, b) => b[1].n - a[1].n)
  .map(
    ([name, s, f]) =>
      `<tr><td>${esc(name)}</td><td>${fmt(s.n)}</td><td>${ms(s.avg)}</td><td>${ms(s.p50)}</td><td>${ms(s.p95)}</td><td>${ms(s.p99)}</td><td>${ms(s.max)}</td><td>${((100 * f) / s.n).toFixed(3)}%</td></tr>`,
  )
  .join('');
const statusRows = [...statusCounts.entries()]
  .sort((a, b) => b[1] - a[1])
  .map(([s, n]) => `<tr><td>${esc(s)}</td><td>${fmt(n)}</td><td>${((100 * n) / total).toFixed(3)}%</td></tr>`)
  .join('');
const infraRows = (info.infrastructure || [])
  .map(([k, v]) => `<tr><th>${esc(k)}</th><td>${esc(v)}</td></tr>`)
  .join('');

const html = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(info.reportTitle || 'Load and Performance Test Report')}</title>
<style>
body{font:14px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#1d2433;max-width:900px;margin:32px auto;padding:0 20px}
h1{font-size:24px;margin:0 0 4px}h2{font-size:17px;margin:32px 0 8px;border-bottom:1px solid #d9dee7;padding-bottom:4px}
.sub{color:#5b6476;margin:0 0 20px}table{border-collapse:collapse;width:100%;margin:8px 0}
th,td{text-align:left;padding:6px 8px;border-bottom:1px solid #e6e9ef;vertical-align:top}th{font-weight:600;width:32%}
.num td:not(:first-child),.num th:not(:first-child){text-align:right}.num th{width:auto}
.verdict{font-weight:700;padding:10px 14px;border-radius:6px;margin:12px 0}.ok{background:#e6f4ea;color:#14532d}.bad{background:#fdecea;color:#7f1d1d}
.pass{color:#15803d;font-weight:600}.fail{color:#b91c1c;font-weight:600}.missing{color:#b45309;font-style:italic}
.kpis{display:grid;grid-template-columns:repeat(4,1fr);gap:10px}.kpi{border:1px solid #e6e9ef;border-radius:6px;padding:10px}
.kpi b{display:block;font-size:20px}.kpi span{color:#5b6476;font-size:12px}
figure{margin:16px 0}figcaption{font-weight:600;margin-bottom:4px}figcaption span{color:#5b6476;font-weight:400}
svg{width:100%;height:auto}svg text{font-size:11px;fill:#5b6476}.grid{stroke:#eef0f4}.limit{stroke:#b91c1c;stroke-dasharray:4 3}.limit-t{fill:#b91c1c}
code{font-size:12px;word-break:break-all}.note{color:#5b6476;font-size:13px}
@media print{body{margin:0}h2{break-after:avoid}figure,table{break-inside:avoid}}
</style></head><body>
<h1>${esc(info.reportTitle || 'Load and Performance Test Report')}</h1>
<p class="sub">${given(info.system)} &middot; ${given(info.organisation)}</p>
<div class="verdict ${passed ? 'ok' : 'bad'}">${passed ? 'PASS' : 'NOT MET'}: ${esc(info.clause || `${fmt(target)} concurrent candidate sessions`)}</div>
${peakVus < target ? `<p class="fail">This run peaked at ${fmt(peakVus)} concurrent sessions. It does not demonstrate ${fmt(target)} concurrent sessions.</p>` : ''}

<h2>1. Summary</h2>
<div class="kpis">
<div class="kpi"><b>${fmt(peakVus)}</b><span>peak concurrent sessions</span></div>
<div class="kpi"><b>${ms(overall.p95)}</b><span>95th percentile response</span></div>
<div class="kpi"><b>${(errorRate * 100).toFixed(3)}%</b><span>error rate</span></div>
<div class="kpi"><b>${fmt(peakRps)}/s</b><span>peak requests per second</span></div>
</div>
<table><tr><th>Criterion</th><th>Result</th><th>Measured</th></tr>
${verdicts.map(([c, ok, m]) => `<tr><td>${esc(c)}</td><td class="${ok ? 'pass' : 'fail'}">${ok ? 'Met' : 'Not met'}</td><td>${esc(m)}</td></tr>`).join('')}
</table>

<h2>2. Test details</h2>
<table>
<tr><th>System under test</th><td>${given(info.system)}${info.systemUrl ? `<br><code>${esc(info.systemUrl)}</code>` : ''}</td></tr>
<tr><th>Environment</th><td>${given(info.environment)}</td></tr>
<tr><th>Test window</th><td>${istTime(tMin)} to ${istTime(tMax)} (${dur(durationS)})</td></tr>
<tr><th>Load generators</th><td>${given(info.loadGenerators)}; ${files.length} result file(s)</td></tr>
<tr><th>Tool</th><td>Grafana k6, script <code>loadtest/candidate-load.js</code></td></tr>
<tr><th>Tested by</th><td>${given(info.testedBy)}</td></tr>
<tr><th>Witnessed by</th><td>${given(info.witnessedBy)}</td></tr>
</table>
${infraRows ? `<h2>3. Infrastructure under test</h2><table>${infraRows}</table>` : `<h2>3. Infrastructure under test</h2><p class="missing">Not provided</p>`}

<h2>4. Method</h2>
<p>Each virtual user is one signed-in candidate session (Amazon Cognito access token of a dedicated test account). In a loop it loads the candidate application page the way the browser does: application steps, then states, categories and disabilities in parallel, then districts, followed by a ${esc(process.env.THINK_MIN || 5)} to ${esc(process.env.THINK_MAX || 15)} second pause and a second page view. The number of running virtual users is therefore the number of concurrent candidate sessions. Load was raised in steps to the peak and held there.</p>
<p class="note">Response times are measured at the load generator, so they include network time between the generators and the API. They are therefore an upper bound on the server-side response time in clause B5.</p>

<h2>5. Load and response over time</h2>
${chart(vusChart, { title: 'Concurrent candidate sessions', unit: 'virtual users', color: '#2563eb', line: target })}
${chart(rpsSeries, { title: 'Throughput', unit: 'requests per second', color: '#0f766e' })}
${chart(p95Series, { title: '95th percentile response time', unit: `ms, per ${BUCKET} s`, color: '#7c3aed', line: p95Limit })}
${chart(errSeries, { title: 'Error rate', unit: `% of requests, per ${BUCKET} s`, color: '#b91c1c' })}

<h2>6. Response times by endpoint</h2>
<table class="num"><tr><th>Endpoint</th><th>Requests</th><th>Avg</th><th>Median</th><th>p95</th><th>p99</th><th>Max</th><th>Errors</th></tr>
${endpointRows}
<tr><th>All candidate requests</th><td>${fmt(overall.n)}</td><td>${ms(overall.avg)}</td><td>${ms(overall.p50)}</td><td>${ms(overall.p95)}</td><td>${ms(overall.p99)}</td><td>${ms(overall.max)}</td><td>${(errorRate * 100).toFixed(3)}%</td></tr>
</table>
<h2>7. HTTP status codes</h2>
<table class="num"><tr><th>Status</th><th>Requests</th><th>Share</th></tr>${statusRows}</table>
<p>Checks passed: ${fmt(checksPass)} of ${fmt(checksTotal)}${checksTotal ? ` (${((100 * checksPass) / checksTotal).toFixed(3)}%)` : ''}.</p>

${info.notes ? `<h2>8. Notes</h2><p>${esc(info.notes)}</p>` : ''}
<h2>${info.notes ? 9 : 8}. Raw data</h2>
<p class="note">All figures above are computed from these k6 result files. A reviewer can recompute them with <code>node loadtest/make-report.mjs</code> and compare the SHA-256 hashes.</p>
<table class="num"><tr><th>File</th><th>Size</th><th>SHA-256</th></tr>
${fileInfo.map((f) => `<tr><td>${esc(f.file)}</td><td>${fmt(f.bytes / 1024)} KB</td><td><code>${f.hash}</code></td></tr>`).join('')}
</table>
<p class="note">Report generated ${istTime(Date.now() / 1000)}.</p>
</body></html>`;

fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, html);
console.log(
  `${passed ? 'PASS' : 'NOT MET'}: peak ${fmt(peakVus)} sessions, p95 ${ms(overall.p95)}, errors ${(errorRate * 100).toFixed(3)}%`,
);
console.log(`Wrote ${out}`);
