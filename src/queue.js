// Priority queue processor. Emergency messages (priority 1) always go before
// package notices (priority 5). Each run sends one batch; it is triggered by
// a 1-minute cron, right after anything is queued, and repeatedly by the staff
// dashboard while a broadcast is in progress.
import { sendSms, sendPush } from './providers.js';

const RETRY_DELAYS = [30, 120, 600]; // seconds after attempt 1, 2, 3
const MAX_ATTEMPTS = 4;

export async function runQueue(env, limit) {
  // Workers free plan allows ~50 outbound requests per invocation; stay under it.
  const batch = Math.max(1, Math.min(Number(limit || env.BATCH_SIZE || 35), 45));

  // Recover rows stuck in "sending" (e.g. a run was killed mid-way)
  await env.DB.prepare(
    `UPDATE messages SET status='queued' WHERE status='sending' AND provider_id IS NULL AND sent_at IS NULL
     AND next_attempt_at < datetime('now','-5 minutes')`
  ).run();

  // Atomically claim the next batch, highest priority first
  const { results: claimed } = await env.DB.prepare(
    `UPDATE messages SET status='sending', attempts = attempts + 1, next_attempt_at = datetime('now')
     WHERE id IN (
       SELECT id FROM messages WHERE status='queued' AND next_attempt_at <= datetime('now')
       ORDER BY priority ASC, id ASC LIMIT ?
     ) RETURNING *`
  ).bind(batch).all();

  if (!claimed.length) return { processed: 0, ...(await queueDepth(env)) };

  // Resolve push endpoints in one query
  const pushIds = claimed.filter((m) => m.channel === 'push').map((m) => Number(m.to_addr));
  const endpoints = new Map();
  if (pushIds.length) {
    const { results } = await env.DB.prepare(
      `SELECT id, endpoint FROM push_subscriptions WHERE id IN (${pushIds.map(() => '?').join(',')})`
    ).bind(...pushIds).all();
    for (const r of results) endpoints.set(r.id, r.endpoint);
  }

  const updates = [];
  const deadSubs = [];

  const work = claimed.map(async (m) => {
    let result;
    if (m.channel === 'sms') {
      result = await sendSms(env, m.to_addr, m.body);
    } else {
      const endpoint = endpoints.get(Number(m.to_addr));
      result = endpoint ? await sendPush(env, endpoint, m.priority === 1) : { ok: false, retry: false, error: 'subscription removed' };
      if (result.gone) deadSubs.push(Number(m.to_addr));
    }

    if (result.ok) {
      // Simulated SMS is reported delivered immediately; real SMS waits for the delivery webhook.
      const status = result.simulated ? 'delivered' : 'sent';
      updates.push(env.DB.prepare(
        `UPDATE messages SET status=?, provider_id=?, error=NULL, sent_at=datetime('now'),
         delivered_at=CASE WHEN ?='delivered' THEN datetime('now') ELSE delivered_at END WHERE id=?`
      ).bind(status, result.id || null, status, m.id));
    } else if (result.retry && m.attempts < MAX_ATTEMPTS) {
      const delay = RETRY_DELAYS[Math.min(m.attempts - 1, RETRY_DELAYS.length - 1)];
      updates.push(env.DB.prepare(
        `UPDATE messages SET status='queued', error=?, next_attempt_at=datetime('now', ?) WHERE id=?`
      ).bind(result.error, `+${delay} seconds`, m.id));
    } else {
      updates.push(env.DB.prepare(`UPDATE messages SET status='failed', error=? WHERE id=?`).bind(result.error, m.id));
    }
  });
  await Promise.all(work);

  if (deadSubs.length) {
    updates.push(env.DB.prepare(`DELETE FROM push_subscriptions WHERE id IN (${deadSubs.map(() => '?').join(',')})`).bind(...deadSubs));
  }
  if (updates.length) await env.DB.batch(updates);

  return { processed: claimed.length, ...(await queueDepth(env)) };
}

export async function queueDepth(env) {
  const row = await env.DB.prepare(
    `SELECT
       SUM(CASE WHEN status IN ('queued','sending') THEN 1 ELSE 0 END) AS remaining,
       SUM(CASE WHEN status IN ('queued','sending') AND priority = 1 THEN 1 ELSE 0 END) AS remaining_emergency
     FROM messages`
  ).first();
  return { remaining: row?.remaining || 0, remaining_emergency: row?.remaining_emergency || 0 };
}
