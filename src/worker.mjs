import { DurableObject } from 'cloudflare:workers';
import { tick } from './run.mjs';

// One durable coordinator for overlapping scheduled events. No public routes.
export class Journal extends DurableObject {
  async poll() {
    if (this.busy) return { status: 'ALREADY_RUNNING' };
    this.busy = true;
    try {
      const res = await tick(this.env, this.ctx.storage);
      await this.ctx.storage.put('last', { at: Date.now(), ...res });
      return res;
    } catch (e) {
      return { status: /^HTTP_\d{3}$/.test(e?.message) ? e.message : 'CHECK_FAILED' };
    } finally {
      this.busy = false;
    }
  }
}
export default {
  async scheduled(_event, env) {
    const journal = env.JOURNAL.get(env.JOURNAL.idFromName('primary-v1'));
    const info = await journal.poll();
    console.log(JSON.stringify(info));
    if (/^(HTTP_|CHECK_FAILED|AI_UNAVAILABLE|WRITE_|PRIMARY_BOT_REQUIRED)/.test(info.status))
      throw new Error(info.status);
  },
};
