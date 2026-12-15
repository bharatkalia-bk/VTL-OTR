# Load test kit: MSSC registration portal (tender clause B4 / B5)

This kit produces the evidence asked for in clause B4: a load/performance test report showing the portal supports at least **20,000 concurrent candidate sessions**. It also checks clause B5: 95% of requests within 3 seconds.

Every number in the report comes from a real k6 run. Do not edit the figures by hand. The report lists each raw result file with its SHA-256 hash, so an evaluator or an independent lab can recompute it.

| File                       | What it does                                                                                                        |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `get-tokens.mjs`           | Signs in test candidate accounts through Amazon Cognito (the portal's own login flow) and saves their access tokens |
| `candidate-load.js`        | k6 script. Each virtual user is one signed-in candidate loading the application page, then pausing 5 to 15 s        |
| `make-report.mjs`          | Turns the raw k6 CSV results (one file per load machine) into a single HTML report                                  |
| `report-info.example.json` | Details the report needs that k6 cannot measure (environment, infrastructure, tester, witness)                      |

## What the test does

The candidate journey matches what the browser calls after login (recorded from the live site):

1. `GET /application/steps/all`
2. In parallel: `GET /countries/1/states`, `GET /categories`, `GET /disabilities`
3. `GET /states/21/districts`
4. Pause 5 to 15 s, `GET /application/steps/all` again, pause

Optional staff load: set `ADMIN_TOKEN` to add a few admin users calling `/admin/stats` and `/admin/candidates`. The admin login has a CAPTCHA, so sign in by hand and copy `adminAccessToken` from the browser's localStorage. Admin requests are left out of the B4 figures.

Profiles (`-e PROFILE=...`):

| Profile    | Load                                                     | Use                                                             |
| ---------- | -------------------------------------------------------- | --------------------------------------------------------------- |
| `smoke`    | 2 users, about 2 min                                     | Check the script, accounts and tokens                           |
| `baseline` | 500 users, about 17 min                                  | Find obvious bottlenecks cheaply                                |
| `peak`     | Steps of 25% up to 20,000, **held 30 min**, about 55 min | The B4 run                                                      |
| `soak`     | 12,000 users for 2 h                                     | Leaks and slow degradation (tokens expire after 1 h; see below) |

Pass/fail limits are built into the script: p95 under 3,000 ms and errors under 1%.

## Before the peak run

1. **Do not run `baseline`, `peak` or `soak` against the live portal.** Use a staging copy with the same instance sizes, Lambda concurrency, API Gateway throttling, database class and Cognito quotas. Get written permission from the commission and whoever owns the AWS account, and agree a time window.
2. **AWS limits.** The peak profile makes about 5,500 requests per second (measured: about 0.27 requests per second per user). Check that these are raised on the staging account:
   - API Gateway account throttle (default 10,000 rps)
   - Lambda concurrency (default 1,000), if the backend is Lambda
   - database connections
3. **Test accounts.** Create the candidate test accounts in the staging user pool. 20,000 accounts gives one per virtual user; fewer accounts are reused in rotation. Cognito sign-in is rate-limited, so `get-tokens.mjs` signs in 10 at a time (`LOGIN_CONCURRENCY`). Access tokens last 1 hour by default: get tokens just before the run.
4. **Load machines.** One k6 machine handles about 2,000 to 4,000 of these users. For 20,000 use about 8 to 10 machines (for example `c6i.2xlarge`) in `ap-south-1`, close to the API, so network time stays small. Grafana Cloud k6 is an alternative that runs distributed load for you.
5. **Server monitoring.** Turn on CloudWatch dashboards for API Gateway, the backend, the database and Cognito during the run. Export screenshots for the annex. The report covers the client side; the CloudWatch graphs show server CPU, memory and latency.

## Running it

On each load machine (Node 20+ and k6 installed):

```bash
npm install
```

```bash
node get-tokens.mjs accounts.csv tokens.json
```

```bash
export K6_NO_USAGE_REPORT=true
```

Smoke test first:

```bash
k6 run -e PROFILE=smoke --out csv=results/smoke.csv.gz candidate-load.js
```

Peak run split across 10 machines. Each machine runs its own tenth: change the first `--execution-segment` value per machine (`0:1/10`, `1/10:2/10`, ... `9/10:1`) and the output file name. Start them all within a few seconds of each other.

```bash
k6 run -e PROFILE=peak \
  --execution-segment "0:1/10" \
  --execution-segment-sequence "0,1/10,2/10,3/10,4/10,5/10,6/10,7/10,8/10,9/10,1" \
  --out csv=results/gen01.csv.gz candidate-load.js
```

Copy every machine's CSV file to one place, fill in a copy of `report-info.example.json`, then build the report as HTML and PDF:

```bash
node make-report.mjs --info report-info.json --target 20000 --out results/report.html --pdf results/report.pdf results/gen*.csv.gz
```

The PDF needs Playwright (`npm install playwright`, then `npx playwright install chromium`). Without it, open the HTML in a browser and print to PDF. Keep the raw CSV files: the hashes in the report point to them.

The report is branded for Cyberica Net Technologies (logo in `brand/`). To change the branding, add a `brand` block to the info file: `name`, `logo` (path), `primary`, `secondary`, `accent`, `accentDark`, `website`, `address`.

The info file also takes `documentNo`, `version`, `status`, `classification`, `preparedFor`, `tenderRef`, `preparedBy`, `reviewedBy`, `approvedBy`, `summary`, `objectives`, `observations`, `limitations`, `recommendations` and `conclusion`. Everything measurable (load, response times, errors, phases, observations from the data) is computed from the CSV files.

## For the bid

- **Report:** the PDF printed from `report.html`, plus the CloudWatch screenshots and an infrastructure diagram as annexes.
- **"Independent test certificate":** an STQC lab or a CERT-In empanelled testing agency can witness this same run. Their name goes in `witnessedBy`, and they sign the report or issue their own certificate.
- **B5:** the report measures response time at the load machines, which includes network time, so it is stricter than the server-side figure B5 asks for.
