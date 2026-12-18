// Creates N confirmed test users in a TEST Supabase project and writes loadtest/users.json.
// Usage: SUPABASE_URL=https://<test-ref>.supabase.co SERVICE_ROLE_KEY=... N=1000 node loadtest/seed-users.mjs
// Refuses to run without CONFIRM_TEST_PROJECT=yes so it is never pointed at production by accident.
import { writeFileSync } from 'node:fs';

const { SUPABASE_URL, SERVICE_ROLE_KEY, N = '1000', CONFIRM_TEST_PROJECT } = process.env;
if (CONFIRM_TEST_PROJECT !== 'yes') throw new Error('Set CONFIRM_TEST_PROJECT=yes (test project only).');
if (SUPABASE_URL.includes('fygbyrgjtmcemozduhbt')) throw new Error('That is the production project.');

const users = [];
for (let i = 1; i <= Number(N); i++) {
  const email = `loadtest${i}@example.test`;
  const password = `Lt-${crypto.randomUUID()}`;
  const r = await fetch(`${SUPABASE_URL}/auth/v1/admin/users`, {
    method: 'POST',
    headers: { apikey: SERVICE_ROLE_KEY, Authorization: `Bearer ${SERVICE_ROLE_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password, email_confirm: true }),
    signal: AbortSignal.timeout(10_000),
  });
  if (r.status === 422) throw new Error(`${email} already exists: delete old loadtest users first.`);
  if (!r.ok) throw new Error(`${email}: ${r.status} ${await r.text()}`);
  users.push({ email, password });
  if (i % 100 === 0) console.log(i);
}
writeFileSync(new URL('./users.json', import.meta.url), JSON.stringify(users));
console.log(`wrote ${users.length} users`);
