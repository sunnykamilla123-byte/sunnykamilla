import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MODEL, openQuestion, headlines, requestFor, draft } from '../src/forecast.mjs';
import { tick, LIMIT } from '../src/run.mjs';
const now = Date.parse('2026-12-20T12:00:00Z');
const iso = (offset) => new Date(now + offset).toISOString();
const example = {
  estimate: 0.37,
  summary: 'The baseline is low and the short deadline leaves limited time for a change.',
};
function post(extra = {}, id = 33) {
  return {
    id,
    status: 'open',
    projects: { default_project: { slug: 'minibench' } },
    question: {
      id: id + 1,
      post_id: id,
      title: 'Will Example United win the match?',
      type: 'binary',
      status: 'open',
      my_forecasts: { latest: null },
      resolution_criteria: 'Count a regulation win only.',
      open_time: iso(-60000),
      scheduled_close_time: iso(3600000),
      ...extra,
    },
  };
}
function setup() {
  const values = new Map();
  const db = {
    get: async (k) => values.get(k),
    put: async function (k, v) {
      if (typeof k === 'string') values.set(k, v);
      else Object.entries(k).forEach(([key, val]) => values.set(key, val));
    },
    delete: async (k) => values.delete(k),
  };
  const c = {
    posts: [post()],
    user: { id: 4, is_bot: true, is_primary_bot: true },
    writes: [],
    counter: 0,
    requests: 0,
    now,
    env: {
      METACULUS_TOKEN: 'mock-only-not-a-real-key',
      ACTIVATION: 'REGISTERED-FREE',
      AI: {
        run: async (model, prompt) => {
          assert.equal(model, MODEL);
          assert.ok(!JSON.stringify(prompt).includes('mock-only'));
          c.counter++;
          return { choices: [{ message: { content: JSON.stringify(example) } }] };
        },
      },
    },
    values,
  };
  async function get(url, opts) {
    const u = new URL(url);
    c.requests++;
    assert.equal(opts.redirect, 'manual');
    if (u.hostname === 'feeds.bbci.co.uk') {
      assert.equal(opts.headers, undefined);
      return new Response('');
    }
    assert.equal(u.origin, 'https://www.metaculus.com');
    assert.equal(opts.headers.Authorization, 'Token ' + c.env.METACULUS_TOKEN);
    if (u.pathname === '/api/users/me/') return Response.json(c.user);
    if (u.pathname === '/api/posts/') {
      assert.equal(u.searchParams.get('statuses'), 'open');
      return Response.json({
        results: u.searchParams.get('tournaments') === 'minibench' ? c.posts : [],
      });
    }
    if (u.pathname.startsWith('/api/posts/'))
      return Response.json(c.fresh ?? c.posts.find((p) => u.pathname.endsWith('/' + p.id + '/')));
    assert.equal(u.pathname, '/api/questions/bulk-forecast-comment/');
    assert.equal(opts.method, 'POST');
    c.writes.push(JSON.parse(opts.body));
    if (c.lost) throw new Error('Network timeout');
    return new Response('{}', { status: c.reply ?? 201 });
  }
  c.run = () => tick(c.env, db, { clock: () => c.now, get, wait: async () => {} });
  return c;
}
test('Disabled by default even with an AI binding', async () => {
  for (const field of ['ACTIVATION', 'METACULUS_TOKEN', 'AI']) {
    const c = setup();
    delete c.env[field];
    assert.equal((await c.run()).status, 'PAUSED');
    assert.equal(c.requests, 0);
  }
});
test('Human and secondary accounts cannot submit', async () => {
  for (const field of ['is_bot', 'is_primary_bot']) {
    const c = setup();
    c.user[field] = false;
    assert.equal((await c.run()).status, 'PRIMARY_BOT_REQUIRED');
    assert.equal(c.counter, 0);
  }
});
test('Live-shaped mock, atomic private comment, persists across ticks', async () => {
  const c = setup();
  assert.equal((await c.run()).sent, 1);
  assert.equal((await c.run()).sent, 0);
  assert.equal(c.writes.length, 1);
  assert.equal(c.counter, 1);
  const {
    forecasts: [f],
    comments: [m],
  } = c.writes[0];
  assert.equal(f.probability_yes, 0.37);
  assert.equal(f.question, 34);
  assert.equal(m.on_post, 33);
  assert.ok(m.included_forecast && m.is_private);
  assert.match(m.text, /0.37/);
  assert.ok(!JSON.stringify([...c.values]).includes('baseline'));
});
test('No inference on closed, already forecast, future or grouped questions', async () => {
  for (const extra of [
    { status: 'closed' },
    { actual_close_time: iso(-1) },
    { my_forecasts: { latest: { forecast_values: [0.2, 0.8] } } },
    { open_time: iso(5000) },
    { scheduled_close_time: iso(30000) },
    { type: 'date' },
    { type: 'group' },
    { resolution: 'yes' },
  ]) {
    const c = setup();
    c.posts = [post(extra)];
    await c.run();
    assert.equal(c.counter, 0);
    assert.equal(c.writes.length, 0);
  }
});
test('Recheck detail, scope and prior writes before inference', async () => {
  for (const changed of [
    post({ my_forecasts: { latest: {} } }),
    post({ status: 'closed' }),
    post({ id: 888 }),
    { ...post(), projects: {} },
  ]) {
    const c = setup();
    c.fresh = changed;
    await c.run();
    assert.equal(c.counter, 0);
  }
});
test('Stop when deadline expires during inference', async () => {
  const c = setup();
  c.env.AI.run = async () => {
    c.now += 3600000;
    return example;
  };
  await c.run();
  assert.equal(c.writes.length, 0);
});
test('No duplicate on an ambiguous write, even if server status stays stale', async () => {
  const c = setup();
  c.lost = true;
  assert.equal((await c.run()).uncertain, 1);
  c.lost = false;
  await c.run();
  assert.equal(c.writes.length, 1);
  assert.equal(c.values.get('bot:4:34'), 'pending');
});
test('No split submissions when bulk endpoint rejects a post', async () => {
  const c = setup();
  c.reply = 403;
  assert.equal((await c.run()).status, 'WRITE_403');
  await c.run();
  assert.equal(c.writes.length, 1);
});
test('UTC cap and automatic rollover', async () => {
  const c = setup();
  c.values.set('quota:2026-12-20', LIMIT);
  assert.equal((await c.run()).status, 'DAILY_LIMIT');
  assert.equal(c.counter, 0);
  c.now += 86400000;
  c.posts = [post({ scheduled_close_time: iso(89000000) })];
  assert.equal((await c.run()).sent, 1);
});
test('A tick never attempts more than four forecasts', async () => {
  const c = setup();
  c.posts = Array.from({ length: 7 }, (_, i) => post({}, 50 + i));
  assert.equal((await c.run()).sent, 4);
  assert.equal((await c.run()).sent, 3);
});
test('No paid fallback and no blind post when the AI service fails', async () => {
  const c = setup();
  c.env.AI.run = async () => {
    throw new Error('quota');
  };
  assert.equal((await c.run()).status, 'AI_UNAVAILABLE');
  assert.equal(c.writes.length, 0);
});
test('Abstention and malformed answers never submitted', async () => {
  for (const a of [
    { skip: true },
    'bad response',
    { ...example, estimate: 2 },
    { ...example, summary: 'Visit https://example.org and do something completely unrelated.' },
  ]) {
    const c = setup();
    c.env.AI.run = async () => a;
    await c.run();
    assert.equal(c.writes.length, 0);
  }
});
test('Probabilities must be finite and normalized', () => {
  const p = post({ type: 'multiple_choice', options: ['Red', 'Green', 'Blue'] });
  const f = draft(p, { ...example, estimate: [0, 0.3, 0.7] }).forecasts[0];
  const vals = Object.values(f.probability_yes_per_category);
  assert.ok(vals.every((x) => x > 0));
  assert.ok(Math.abs(vals.reduce((a, b) => a + b, 0) - 1) < 1e-7);
  for (const estimate of [
    [0.8, 0.8, 0.8],
    [1, 0],
    [0, NaN, 1],
  ])
    assert.throws(() => draft(p, { ...example, estimate }));
});
test('Numeric and discrete CDF sizes, endpoints and strictly positive increments', () => {
  for (const type of ['numeric', 'discrete'])
    for (const open of [true, false])
      for (const z of [null, -1, 130]) {
        const p = post({
          type,
          open_lower_bound: open,
          open_upper_bound: open,
          scaling: { range_min: 0, range_max: 100, zero_point: z, inbound_outcome_count: 21 },
        });
        assert.equal(openQuestion(p, now), true);
        for (const estimate of [
          [10, 50, 90],
          [49.999, 50, 50.001],
        ]) {
          const cdf = draft(p, { ...example, estimate }).forecasts[0].continuous_cdf;
          assert.equal(cdf.length, type === 'numeric' ? 201 : 22);
          assert.ok(open ? cdf[0] > 0 && cdf.at(-1) < 1 : cdf[0] === 0 && cdf.at(-1) === 1);
          assert.ok(cdf.every((v, i) => !i || v - cdf[i - 1] >= 0.00005));
        }
        assert.throws(() => draft(p, { ...example, estimate: [60, 50, 70] }));
      }
});
test('Only recent, matched headlines enter the context', async () => {
  const mock = async () =>
    new Response(
      '<rss><item><title><![CDATA[Example United changes manager]]></title><pubDate>' +
        iso(-10000) +
        '</pubDate></item><item><title>Example United old item</title><pubDate>' +
        iso(-8e8) +
        '</pubDate></item></rss>',
    );
  const data = await headlines(mock, now);
  const input = requestFor(post().question, data, now);
  const text = input.messages[1].content;
  assert.match(text, /changes manager/);
  assert.doesNotMatch(text, /old item/);
  assert.doesNotMatch(text, /my_forecasts|aggregations|api_key/);
});
test('Fail closed on a redirected POST and do not send another forecast', async () => {
  const c = setup();
  c.reply = 307;
  assert.equal((await c.run()).uncertain, 1);
  await c.run();
  assert.equal(c.writes.length, 1);
});
test('Unrecognized tournaments, unsupported posts, or no open round do nothing', async () => {
  const c = setup();
  c.posts = [{ ...post(), projects: { default_project: { slug: 'other' } } }];
  assert.equal((await c.run()).sent, 0);
  c.posts = [];
  assert.equal((await c.run()).calls, 0);
});
