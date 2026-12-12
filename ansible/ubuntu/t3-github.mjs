import { createHash, randomInt } from 'node:crypto';
import process from 'node:process';
import { isMainThread } from 'node:worker_threads';

const { Headers, Request, Response, TextDecoder } = globalThis;
const digest = (value) => createHash('sha256').update(value).digest('hex');
const reads = new Set([
  'PullRequestHeads',
  'PullRequestCore',
  'PullRequestSummary',
  'PullRequestSummaryWithStacks',
  'PullRequestActivity',
  'PullRequestWatchFingerprint',
  'PullRequestsByHead',
  'ReviewThreadComments',
]);

async function identify(input, init) {
  const headers = new Headers(init?.headers ?? input.headers);
  const auth = headers.get('authorization');
  if (!auth) return null;
  for (const name of [
    'traceparent',
    'tracestate',
    'b3',
    'x-b3-traceid',
    'x-b3-spanid',
    'x-b3-sampled',
  ])
    headers.delete(name);
  try {
    const payload = init?.body ?? (await input.clone().text());
    const body =
      typeof payload === 'string' ? payload : new TextDecoder().decode(payload);
    const { query } = JSON.parse(body);
    if (typeof query !== 'string' || /\bmutation\b/i.test(query)) return null;
    const operation = /\bquery\s+(\w+)/.exec(query)?.[1];
    return {
      scope: digest(auth),
      key: digest(JSON.stringify([[...headers], body])),
      share: reads.has(operation),
    };
  } catch {
    return null;
  }
}

function isLimited(value) {
  return value?.errors?.some((error) => error.type === 'RATE_LIMITED');
}

function deadline(reply, value, now) {
  const retry = reply.headers.get('retry-after');
  const empty = reply.headers.get('x-ratelimit-remaining') === '0';
  const refused =
    reply.status === 403 && (retry || /rate limit/i.test(value?.message));
  if (!empty && !refused && !isLimited(value) && reply.status !== 429) return 0;
  const reset = Number(reply.headers.get('x-ratelimit-reset')) * 1000;
  const after = Number.isFinite(Number(retry))
    ? now + Number(retry) * 1000
    : Date.parse(retry);
  return (
    Math.max(now + 60000, after || 0, empty ? reset || 0 : 0) +
    randomInt(1000, 5001)
  );
}

function cooldown(until, now) {
  return Response.json(
    { message: 'GitHub rate limit cooldown' },
    {
      status: 429,
      headers: { 'retry-after': String(Math.ceil((until - now) / 1000)) },
    }
  );
}

export function guard(send, now = Date.now) {
  const cache = new Map();
  const pauses = new Map();
  const stats = { sent: 0, joined: 0, reused: 0, deferred: 0, limited: 0 };
  async function write(input, init) {
    cache.clear();
    try {
      return await send(input, init);
    } finally {
      cache.clear();
    }
  }

  async function observe(reply, request) {
    let text = '';
    let value;
    if (reply.status === 200 || reply.status === 403) {
      try {
        text = await reply.clone().text();
        value = JSON.parse(text);
      } catch {
        value = null;
      }
    }
    const until = deadline(reply, value, now());
    if (until) {
      stats.limited++;
      pauses.set(
        request.scope,
        Math.max(pauses.get(request.scope) ?? 0, until)
      );
    }
    if (
      reply.status !== 200 ||
      !value?.data ||
      value.errors ||
      text.length > 262144 ||
      /no-store/i.test(reply.headers.get('cache-control'))
    )
      return null;
    return text;
  }

  async function read(input, init, request) {
    const { key, scope } = request;
    const signal = init?.signal ?? input.signal;
    signal?.throwIfAborted();
    const entry = cache.get(key);
    if (entry && entry.until > now()) {
      const metric = entry.ready ? 'reused' : 'joined';
      const snapshot = await entry.pending;
      signal?.throwIfAborted();
      if (snapshot && cache.get(key) === entry && entry.until > now()) {
        stats[metric]++;
        return new Response(snapshot, {
          headers: { 'content-type': 'application/json' },
        });
      }
    }
    const until = pauses.get(scope);
    if (until > now()) {
      stats.deferred++;
      return cooldown(until, now());
    }
    return dispatch(input, init, request);
  }

  function dispatch(input, init, request) {
    for (const [key, slot] of cache) if (slot.until <= now()) cache.delete(key);
    for (const [scope, until] of pauses)
      if (until <= now()) pauses.delete(scope);
    const response = Promise.resolve().then(() => send(input, init));
    stats.sent++;
    const pending = response
      .then((reply) => observe(reply, request))
      .catch(() => null);
    if (request.share && cache.size < 64) {
      const slot = { pending, until: now() + 30000, ready: false };
      cache.set(request.key, slot);
      pending.then((snapshot) => {
        slot.ready = true;
        if (!snapshot && cache.get(request.key) === slot)
          cache.delete(request.key);
      });
    }
    return response;
  }

  async function guarded(input, init) {
    const url = input instanceof Request ? input.url : String(input);
    if (!url.startsWith('https://api.github.com/')) return send(input, init);
    const method = (init?.method ?? input.method ?? 'GET').toUpperCase();
    if (method === 'GET' || method === 'HEAD') return send(input, init);
    if (url !== 'https://api.github.com/graphql' || method !== 'POST')
      return write(input, init);
    const request = await identify(input, init);
    return request ? read(input, init, request) : write(input, init);
  }
  return { guarded, stats };
}

if (
  process.argv[2] === 'serve' &&
  process.execPath.endsWith('/t3') &&
  isMainThread
) {
  process.env.NODE_OPTIONS = (process.env.NODE_OPTIONS ?? '')
    .replace(`--require=${import.meta.filename}`, '')
    .trim();
  const { guarded, stats } = guard(globalThis.fetch);
  globalThis.fetch = guarded;
  globalThis.console.error('homelab-github: active');
  globalThis
    .setInterval(() => {
      if (stats.sent || stats.deferred)
        globalThis.console.error('homelab-github:', JSON.stringify(stats));
    }, 60000)
    .unref();
}
