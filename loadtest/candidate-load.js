// k6 load test for the MSSC registration portal API.
//
// Each virtual user (VU) is one signed-in candidate session that loads the
// candidate application pages the way the browser does, then pauses (think
// time) before the next page view. The number of running VUs is the number of
// concurrent candidate sessions.
//
//   k6 run -e PROFILE=smoke candidate-load.js
//   k6 run -e PROFILE=peak --out csv=results/run.csv.gz candidate-load.js
//
// PROFILE: smoke | baseline | peak | soak (see PROFILES below).
// TOKENS:  path to tokens.json from get-tokens.mjs (default ./tokens.json).
// ADMIN_TOKEN: optional admin access token (log in by hand, copy
//   adminAccessToken from the browser's localStorage) to add a small admin load.
import http from 'k6/http';
import { check, sleep } from 'k6';
import { SharedArray } from 'k6/data';

const API = __ENV.API_BASE || 'https://hwgj2ke5hg.execute-api.ap-south-1.amazonaws.com/api/v1';
const PROFILE = __ENV.PROFILE || 'smoke';
const PEAK = Number(__ENV.PEAK_VUS || 20000);
const THINK_MIN = Number(__ENV.THINK_MIN || 5);
const THINK_MAX = Number(__ENV.THINK_MAX || 15);

const tokens = new SharedArray('tokens', () =>
  JSON.parse(open(__ENV.TOKENS || './tokens.json')).map((t) => t.accessToken),
);

const PROFILES = {
  // Checks the script and the accounts work. Light: a few users.
  smoke: [
    { duration: '30s', target: 2 },
    { duration: '1m', target: 2 },
    { duration: '10s', target: 0 },
  ],
  // About 2.5% of the target, to find obvious problems cheaply.
  baseline: [
    { duration: '5m', target: 500 },
    { duration: '10m', target: 500 },
    { duration: '2m', target: 0 },
  ],
  // The B4 run: ramp in steps to PEAK_VUS (20,000), hold 30 minutes at peak.
  peak: [
    { duration: '5m', target: Math.round(PEAK * 0.25) },
    { duration: '5m', target: Math.round(PEAK * 0.5) },
    { duration: '5m', target: Math.round(PEAK * 0.75) },
    { duration: '5m', target: PEAK },
    { duration: '30m', target: PEAK },
    { duration: '5m', target: 0 },
  ],
  // Long run at 60% of peak to find leaks and slow degradation.
  soak: [
    { duration: '10m', target: Math.round(PEAK * 0.6) },
    { duration: '2h', target: Math.round(PEAK * 0.6) },
    { duration: '5m', target: 0 },
  ],
};
if (!PROFILES[PROFILE]) throw new Error(`Unknown PROFILE ${PROFILE}`);

const scenarios = {
  candidates: {
    executor: 'ramping-vus',
    exec: 'candidate',
    startVUs: 0,
    stages: PROFILES[PROFILE],
    gracefulRampDown: '30s',
    tags: { actor: 'candidate' },
  },
};
if (__ENV.ADMIN_TOKEN) {
  const total = PROFILES[PROFILE].reduce((s, st) => s + parseDuration(st.duration), 0);
  scenarios.admins = {
    executor: 'constant-vus',
    exec: 'admin',
    vus: Number(__ENV.ADMIN_VUS || 5),
    duration: `${total}s`,
    tags: { actor: 'admin' },
  };
}

export const options = {
  scenarios,
  // Pass/fail limits from the tender: B5 (95% of transactions within 3 s)
  // and an error rate under 1%. The run is marked failed if either is broken.
  thresholds: {
    'http_req_duration{actor:candidate}': ['p(95)<3000'],
    'http_req_failed{actor:candidate}': ['rate<0.01'],
    checks: ['rate>0.99'],
  },
  summaryTrendStats: ['avg', 'min', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
  discardResponseBodies: true,
};

function parseDuration(d) {
  const m = /^(\d+)(s|m|h)$/.exec(d);
  return Number(m[1]) * { s: 1, m: 60, h: 3600 }[m[2]];
}

function get(path, token, name) {
  const res = http.get(`${API}${path}`, {
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    tags: { name },
  });
  check(res, { [`${name} status 200`]: (r) => r.status === 200 });
  return res;
}

function think() {
  sleep(THINK_MIN + Math.random() * (THINK_MAX - THINK_MIN));
}

// One candidate page view, as the browser makes it after login:
// the application page loads its steps and the form's reference lists.
export function candidate() {
  const token = tokens[(__VU - 1) % tokens.length];
  get('/application/steps/all', token, 'GET /application/steps/all');
  http
    .batch([
      [
        'GET',
        `${API}/countries/1/states`,
        null,
        { headers: { Authorization: `Bearer ${token}` }, tags: { name: 'GET /countries/1/states' } },
      ],
      [
        'GET',
        `${API}/categories`,
        null,
        { headers: { Authorization: `Bearer ${token}` }, tags: { name: 'GET /categories' } },
      ],
      [
        'GET',
        `${API}/disabilities`,
        null,
        { headers: { Authorization: `Bearer ${token}` }, tags: { name: 'GET /disabilities' } },
      ],
    ])
    .forEach((r, i) => check(r, { [`reference list ${i} status 200`]: (x) => x.status === 200 }));
  get('/states/21/districts', token, 'GET /states/{id}/districts');
  think();
  get('/application/steps/all', token, 'GET /application/steps/all');
  think();
}

// Staff dashboard view: stats and the first page of candidates.
export function admin() {
  const token = __ENV.ADMIN_TOKEN;
  get('/admin/stats', token, 'GET /admin/stats');
  get(`/admin/candidates?page=${1 + Math.floor(Math.random() * 5)}&limit=20`, token, 'GET /admin/candidates');
  sleep(20 + Math.random() * 20);
}
