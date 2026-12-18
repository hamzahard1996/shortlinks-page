// Load test: 1000 virtual shops using mol-lqahwa at the same time.
//
// NEVER run this against the production project. Use a separate Supabase
// project (or a branch) with the same migrations applied.
//
//   1. Create test users:   node loadtest/seed-users.mjs   (needs SERVICE_ROLE_KEY of the TEST project)
//   2. Run:                 k6 run -e SUPABASE_URL=https://<test-ref>.supabase.co -e ANON_KEY=... loadtest/k6-sync.js
//
// Each virtual user signs in as its own shop (users.json), then loops like the real
// client does: my_status -> pull changes since last sync (20 per page) -> push one sale.

import http from 'k6/http';
import { check, sleep } from 'k6';
import { Trend, Rate } from 'k6/metrics';
import { SharedArray } from 'k6/data';

const URL = __ENV.SUPABASE_URL;
const KEY = __ENV.ANON_KEY;
const users = new SharedArray('users', () => JSON.parse(open('./users.json')));

const syncLatency = new Trend('sync_docs_ms', true);
const pullLatency = new Trend('pull_ms', true);
const failed = new Rate('failed_requests');

export const options = {
  scenarios: {
    ramp: {
      executor: 'ramping-vus',
      startVUs: 0,
      stages: [
        { duration: '1m', target: 100 },
        { duration: '2m', target: 500 },
        { duration: '2m', target: 1000 },
        { duration: '3m', target: 1000 },  // hold at 1000
        { duration: '1m', target: 0 },
      ],
    },
  },
  thresholds: {
    failed_requests: ['rate<0.01'],
    sync_docs_ms: ['p(95)<800'],
    pull_ms: ['p(95)<400'],
  },
};

const state = {};  // per VU: token, since

function headers(token) {
  return { apikey: KEY, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
}

function login() {
  const u = users[(__VU - 1) % users.length];
  const r = http.post(`${URL}/auth/v1/token?grant_type=password`,
    JSON.stringify({ email: u.email, password: u.password }),
    { headers: { apikey: KEY, 'Content-Type': 'application/json' }, tags: { name: 'login' } });
  failed.add(r.status !== 200);
  check(r, { 'login 200': (x) => x.status === 200 });
  return { token: r.json('access_token'), since: '1970-01-01T00:00:00Z' };
}

export default function () {
  if (!state.token) Object.assign(state, login());
  if (!state.token) { sleep(5); return; }
  const h = { headers: headers(state.token) };

  // 1. status
  let r = http.post(`${URL}/rest/v1/rpc/my_status`, '{}', { ...h, tags: { name: 'my_status' } });
  failed.add(r.status !== 200);

  // 2. pull changes, 20 at a time, only needed columns
  r = http.get(`${URL}/rest/v1/app_docs?select=key,data,deleted,updated_at` +
    `&updated_at=gt.${encodeURIComponent(state.since)}&order=updated_at.asc,key.asc&limit=20`,
    { ...h, tags: { name: 'pull' } });
  pullLatency.add(r.timings.duration);
  failed.add(r.status !== 200);
  if (r.status === 200) {
    const rows = r.json();
    if (rows.length) state.since = rows[rows.length - 1].updated_at;
  }

  // 3. push one sale (invoice numbering + quota check path)
  const id = `${__VU}x${__ITER}`.replace(/[^a-z0-9]/g, '').slice(0, 20);
  r = http.post(`${URL}/rest/v1/rpc/sync_docs`, JSON.stringify({
    p_op: `lt-${__VU}-${__ITER}-${Date.now()}`,
    p_ops: [{ k: `s-${id}`, d: { date: Date.now(), total: 25, items: [{ n: 'Espresso', q: 1, p: 25 }] } }],
  }), { ...h, tags: { name: 'sync_docs' } });
  syncLatency.add(r.timings.duration);
  failed.add(r.status !== 200);
  check(r, { 'sync 200': (x) => x.status === 200 });

  sleep(2 + Math.random() * 3);  // a cashier is not a robot
}
