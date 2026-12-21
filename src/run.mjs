import { MODEL, openQuestion, headlines, requestFor, draft } from './forecast.mjs';

export const LIMIT = 64;
const API = 'https://www.metaculus.com/api/';
const BATCH = 4;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const ready = (env) =>
  env.ACTIVATION === 'REGISTERED-FREE' &&
  typeof env.METACULUS_TOKEN === 'string' &&
  /^[a-zA-Z0-9_.-]{16,256}$/.test(env.METACULUS_TOKEN);
const campaigns = (now) =>
  now < Date.parse('2027-01-07T00:00:00Z') ? ['minibench', 'fall-futureeval-2026'] : ['minibench'];
function activeProject(p, slug) {
  const d = p.projects?.default_project;
  const all = [d, ...(p.projects?.tournament || []), ...(p.projects?.question_series || [])];
  return all.some(
    (x) =>
      x?.slug === slug ||
      (slug === 'minibench' && x?.name === 'MiniBench' && x?.type === 'question_series'),
  );
}
function client(env, get, wait) {
  let started = false;
  return async function call(path, body, deadline = Infinity, clock = Date.now) {
    if (started) await wait(4000);
    started = true;
    if (clock() + 25000 >= deadline) return { code: 0 };
    const response = await get(API + path, {
      method: body ? 'POST' : 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(20000),
      headers: {
        Authorization: 'Token ' + env.METACULUS_TOKEN,
        Accept: 'application/json',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (body) return { code: response.status };
    if (!response.ok) throw new Error('HTTP_' + response.status);
    return response.json();
  };
}
// The AI and the public feeds never receive the operator's account or its token.
// The clock and services are injectable for offline integration tests.
export async function tick(env, db, { clock = Date.now, get = fetch, wait = sleep } = {}) {
  const result = {
    status: 'PAUSED',
    sent: 0,
    skipped: 0,
    uncertain: 0,
    rejected: 0,
    calls: 0,
    streams: 0,
  };
  if (!ready(env) || !env.AI?.run) return result;
  const call = client(env, get, wait);
  const owner = await call('users/me/');
  if (!Number.isSafeInteger(owner.id) || owner.is_bot !== true || owner.is_primary_bot !== true)
    return { ...result, status: 'PRIMARY_BOT_REQUIRED' };
  const account = 'bot:' + owner.id + ':';
  const queue = new Map();
  for (const slug of campaigns(clock())) {
    const query = new URLSearchParams({
      tournaments: slug,
      limit: '50',
      offset: '0',
      statuses: 'open',
      forecast_type: 'binary,multiple_choice,numeric,discrete',
      include_description: 'true',
      include_descriptions: 'true',
      with_cp: 'false',
    });
    try {
      const body = await call('posts/?' + query);
      if (!Array.isArray(body.results)) throw new Error('INVALID_RESPONSE');
      result.streams++;
      for (const post of body.results) {
        if (openQuestion(post, clock()) && activeProject(post, slug))
          queue.set(post.question.id, { post, slug });
      }
    } catch (e) {
      if (e.message === 'HTTP_429' || e.message === 'HTTP_401' || slug === 'minibench') throw e;
      result.seasonal = 'UNAVAILABLE';
    }
  }
  result.status = 'CHECKED';
  let news;
  const sorted = [...queue.values()].sort(
    (a, b) =>
      Date.parse(a.post.question.scheduled_close_time) -
      Date.parse(b.post.question.scheduled_close_time),
  );
  for (const { post, slug } of sorted) {
    if (result.calls >= BATCH) break;
    const key = account + post.question.id;
    const existing = await db.get(key);
    if (existing) {
      result.skipped++;
      continue;
    }
    const day = 'quota:' + new Date(clock()).toISOString().slice(0, 10);
    const used = (await db.get(day)) || 0;
    if (used >= LIMIT) {
      result.status = 'DAILY_LIMIT';
      break;
    }
    const fresh = await call('posts/' + post.id + '/');
    const q = fresh.question;
    if (
      fresh.id !== post.id ||
      !openQuestion(fresh, clock()) ||
      !activeProject(fresh, slug) ||
      q.id !== post.question.id ||
      q.type !== post.question.type ||
      !('my_forecasts' in q) ||
      !(q.resolution_criteria || q.description)
    ) {
      result.skipped++;
      continue;
    }
    if (!news) news = await headlines(get, clock());
    let input;
    try {
      input = requestFor(q, news, clock());
    } catch {
      result.skipped++;
      continue;
    }
    // Reserve before inference. No human selection, preview or iterative re-forecast.
    await db.put({ [day]: used + 1, [key]: 'inference' });
    result.calls++;
    let output;
    try {
      output = await env.AI.run(MODEL, input);
    } catch {
      // A provider outage produced no forecast. A later tick can retry.
      await db.delete(key);
      result.status = 'AI_UNAVAILABLE';
      break;
    }
    let body;
    try {
      body = draft(fresh, output);
    } catch {
      body = null;
    }
    if (!body || !openQuestion(fresh, clock(), 35000)) {
      await db.put(key, 'abstain');
      result.skipped++;
      continue;
    }
    // A single atomic, private comment + forecast. After an ambiguous write we
    // never retry blindly, even after a restart. No raw content in storage or logs.
    await db.put(key, 'pending');
    try {
      const reply = await call(
        'questions/bulk-forecast-comment/',
        body,
        Date.parse(q.scheduled_close_time),
        clock,
      );
      if (reply.code === 201) {
        await db.put(key, 'sent');
        result.sent++;
      } else if (reply.code === 0) {
        await db.put(key, 'too_late');
        result.skipped++;
      } else if (reply.code >= 400 && reply.code < 500) {
        await db.put(key, 'rejected_' + reply.code);
        result.rejected++;
        result.status = 'WRITE_' + reply.code;
        if ([401, 403, 404, 429].includes(reply.code)) break;
      } else {
        result.uncertain++;
        result.status = 'WRITE_UNCONFIRMED';
        break;
      }
    } catch {
      result.uncertain++;
      result.status = 'WRITE_UNCONFIRMED';
      break;
    }
  }
  return result;
}
