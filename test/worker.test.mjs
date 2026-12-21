import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { readFileSync } from 'node:fs';
const config = JSON.parse(readFileSync('wrangler.jsonc', 'utf8'));

test('Cron dispatch works in local workerd, missing credentials keep it offline', async () => {
  let external = 0;
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      workers: [
        {
          name: 'test',
          modules: [config.main, 'src/run.mjs', 'src/forecast.mjs'].map((path) => ({
            path,
            type: 'ESModule',
          })),
          compatibilityDate: config.compatibility_date,
          durableObjects: { JOURNAL: { className: 'Journal', useSQLite: true } },
          outboundService: async () => {
            external++;
            return new Response(null, { status: 400 });
          },
        },
      ],
    }),
  );
  try {
    const service = await mf.getWorker('test');
    const result = await service.scheduled({ cron: config.triggers.crons[0] });
    assert.equal(result.outcome, 'ok');
    assert.equal(external, 0);
  } finally {
    await mf.dispose();
  }
});

test(
  'Local Worker and persistent SQLite coordinator deliver one synthetic forecast across two timer events',
  { timeout: 35000 },
  async () => {
    const time = Date.now(),
      id = 73;
    const p = {
      id,
      status: 'open',
      projects: { default_project: { slug: 'minibench' } },
      question: {
        id: id + 1,
        post_id: id,
        title: 'Will the sample launch occur before next month?',
        type: 'binary',
        status: 'open',
        my_forecasts: { latest: null },
        description: 'Count on-time launch only.',
        open_time: new Date(time - 60000).toISOString(),
        scheduled_close_time: new Date(time + 3600000).toISOString(),
      },
    };
    const modules = [config.main, 'src/run.mjs', 'src/forecast.mjs'].map((path) => ({
      path,
      type: 'ESModule',
      contents: readFileSync(path, 'utf8'),
    }));
    // Inject a local model stub, without contacting any real service.
    modules[0].contents = modules[0].contents.replace(
      'tick(this.env,',
      'tick({...this.env, AI:{run:async()=>({response:{estimate:.45,summary:"The fictional launch window is short and delays remain possible."}})}},',
    );
    modules[1].contents = modules[1].contents.replace(/wait\s*=\s*sleep/, 'wait=async()=>{}');
    const writes = [];
    const mf = new Miniflare(
      convertV4MiniflareOptions({
        workers: [
          {
            name: 'mock',
            modules,
            compatibilityDate: config.compatibility_date,
            durableObjects: { JOURNAL: { className: 'Journal', useSQLite: true } },
            bindings: { ACTIVATION: 'REGISTERED-FREE', METACULUS_TOKEN: 'unit-test-only-credential' },
            outboundService: async (req) => {
              const url = new URL(req.url);
              if (url.hostname === 'feeds.bbci.co.uk') return new Response('');
              if (url.pathname === '/api/users/me/')
                return Response.json({ is_bot: true, is_primary_bot: true, id: 42 });
              if (url.pathname === '/api/posts/')
                return Response.json({
                  results: url.searchParams.get('tournaments') === 'minibench' ? [p] : [],
                });
              if (url.pathname === '/api/posts/' + id + '/') return Response.json(p);
              if (url.pathname === '/api/questions/bulk-forecast-comment/') {
                writes.push(await req.json());
                return new Response('{}', { status: 201 });
              }
              return new Response(null, { status: 403 });
            },
          },
        ],
      }),
    );
    try {
      const srv = await mf.getWorker('mock');
      for (let i = 0; i < 2; i++)
        assert.equal((await srv.scheduled({ cron: config.triggers.crons[0] })).outcome, 'ok');
      assert.equal(writes.length, 1);
      assert.equal(writes[0].forecasts[0].probability_yes, 0.45);
      assert.equal(writes[0].comments[0].is_private, true);
    } finally {
      await mf.dispose();
    }
  },
);
