import assert from 'node:assert/strict';
import { guard } from '../t3-github.mjs';

const { Response } = globalThis;
const url = 'https://api.github.com/graphql';
let now = 100000;
let calls = 0;
let reply = () => Response.json({ data: { number: calls } });
const { guarded, stats } = guard(
  async () => {
    calls++;
    return reply();
  },
  () => now
);
const read = (
  auth = 'one',
  query = 'query PullRequestCore { viewer { login } }'
) =>
  guarded(url, {
    method: 'POST',
    headers: { authorization: auth, traceparent: String(Math.random()) },
    body: JSON.stringify({ query }),
  });
const batch = await Promise.all(Array.from({ length: 50 }, () => read()));
for (const response of batch)
  assert.equal((await response.json()).data.number, 1);
assert.equal(stats.joined, 49);
await read();
assert.equal(stats.reused, 1);
await read('two');
assert.equal(calls, 2);
await read('one', 'mutation Update { update }');
await read();
assert.equal(calls, 4);
now += 31000;
reply = () =>
  Response.json(
    { errors: [{ type: 'RATE_LIMITED' }] },
    { headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '600' } }
  );
await (await read()).json();
const paused = await read();
assert.equal(paused.status, 429);
assert.ok(Number(paused.headers.get('retry-after')) >= 469);
assert.equal(calls, 5);
reply = () => Response.json({ data: { number: calls } });
await read('two');
assert.equal(calls, 6);
now = 606000;
assert.equal((await read()).status, 200);
assert.equal(calls, 7);
now += 31000;
reply = () =>
  Response.json(
    { data: { number: calls } },
    { headers: { 'cache-control': 'no-store' } }
  );
await (await read()).json();
await (await read()).json();
assert.equal(calls, 9);
reply = () =>
  Response.json({}, { status: 429, headers: { 'retry-after': '120' } });
await (await read()).json();
const secondary = await read();
assert.equal(secondary.status, 429);
assert.ok(Number(secondary.headers.get('retry-after')) >= 120);
assert.equal(calls, 10);
