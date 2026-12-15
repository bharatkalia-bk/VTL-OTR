// Signs in each test account through Amazon Cognito (the same USER_SRP_AUTH
// flow the portal uses) and writes their access tokens to tokens.json for k6.
//
//   node get-tokens.mjs accounts.csv tokens.json
//
// accounts.csv: header "username,password", one test account per line.
// Use dedicated test accounts on a staging copy, never real candidates.
import fs from 'node:fs';
import { AuthenticationDetails, CognitoUser, CognitoUserPool } from 'amazon-cognito-identity-js';

const USER_POOL_ID = process.env.COGNITO_USER_POOL_ID || 'ap-south-1_LkHVTgXmp';
const CLIENT_ID = process.env.COGNITO_CLIENT_ID || '1adue9b7r1rhl4ukoshvd008bj';
const CONCURRENCY = Number(process.env.LOGIN_CONCURRENCY || 10);

const [input = 'accounts.csv', output = 'tokens.json'] = process.argv.slice(2);
const pool = new CognitoUserPool({ UserPoolId: USER_POOL_ID, ClientId: CLIENT_ID });

const rows = fs
  .readFileSync(input, 'utf8')
  .split(/\r?\n/)
  .slice(1)
  .map((l) => l.trim())
  .filter(Boolean)
  .map((l) => {
    const i = l.indexOf(',');
    return { username: l.slice(0, i), password: l.slice(i + 1) };
  });

function signIn({ username, password }) {
  return new Promise((resolve, reject) => {
    const user = new CognitoUser({ Username: username, Pool: pool });
    const started = Date.now();
    user.authenticateUser(new AuthenticationDetails({ Username: username, Password: password }), {
      onSuccess: (s) =>
        resolve({
          username,
          accessToken: s.getAccessToken().getJwtToken(),
          expiresAt: s.getAccessToken().getExpiration(),
          loginMs: Date.now() - started,
        }),
      onFailure: reject,
      newPasswordRequired: () => reject(new Error('account needs a new password')),
    });
  });
}

const tokens = [];
const failures = [];
let next = 0;
async function worker() {
  while (next < rows.length) {
    const row = rows[next++];
    try {
      tokens.push(await signIn(row));
    } catch (e) {
      failures.push({ username: row.username, error: e.message || String(e) });
    }
  }
}
await Promise.all(Array.from({ length: Math.min(CONCURRENCY, rows.length) }, worker));

fs.writeFileSync(output, JSON.stringify(tokens));
const ms = tokens.map((t) => t.loginMs).sort((a, b) => a - b);
console.log(`Signed in ${tokens.length} of ${rows.length} accounts; wrote ${output}`);
if (ms.length) console.log(`Login time: median ${ms[ms.length >> 1]} ms, max ${ms[ms.length - 1]} ms`);
if (tokens.length) {
  const soonest = Math.min(...tokens.map((t) => t.expiresAt));
  console.log(`Tokens expire from ${new Date(soonest * 1000).toISOString()}: finish the run before then.`);
}
for (const f of failures) console.error(`FAILED ${f.username}: ${f.error}`);
process.exit(tokens.length ? 0 : 1);
