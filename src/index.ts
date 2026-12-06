import {command, handleCommand} from './commands';
import {deliverAuto} from './delivery';
import {markSyncFailure, orderWrite, reactionWrites, readReceipt, safeError, writeReceipt} from './storage';
import {ready, send, validUpdate, type Env, type Update} from './telegram';

export default {
  async fetch(request: Request, env: Env) {
    const url = new URL(request.url);
    if (url.pathname !== '/webhook' || request.method !== 'POST') return new Response('Not found', {status: 404});
    if (!/^[A-Za-z0-9_-]{1,256}$/.test(env.TELEGRAM_WEBHOOK_SECRET ?? '') ||
      request.headers.get('X-Telegram-Bot-Api-Secret-Token') !== env.TELEGRAM_WEBHOOK_SECRET) {
      return new Response('Forbidden', {status: 403});
    }
    if (!ready(env)) return new Response('Bot configuration incomplete', {status: 503});

    let update: Update;
    try {
      update = await request.json() as Update;
      if (!validUpdate(update)) return new Response('Invalid update', {status: 400});
    } catch {
      return new Response('Bad JSON', {status: 400});
    }

    const now = new Date();
    const message = update.message ?? update.edited_message;
    const cmd = command(message);
    const reaction = update.message_reaction;
    const receipt = {
      id: update.update_id,
      eventAt: update.edited_message?.edit_date ?? message?.date ?? reaction?.date ?? 0,
    };
    const sourceChange = (!(cmd && update.message) && String(message?.chat.id) === env.SOURCE_CHAT_ID) ||
      (String(reaction?.chat.id) === env.SOURCE_CHAT_ID && !reaction?.actor_chat &&
        reaction?.user?.id === Number(env.REACTION_USER_ID));

    try {
      if (cmd && update.message) {
        const response = await handleCommand(env, update.message, cmd, receipt, url.origin + url.pathname, now);
        if (response) return response;
      } else if (!await readReceipt(env.DB, receipt)) {
        const writes = [
          ...(message ? orderWrite(env, cmd ? {...message, text: ''} : message, !!update.edited_message, receipt, now) : []),
          ...(reaction ? reactionWrites(env, reaction, receipt) : []),
        ];
        await env.DB.batch([...writes, ...writeReceipt(env.DB, receipt, now)]);
      }
      return new Response('OK');
    } catch {
      await Promise.allSettled([
        safeError(env.DB, sourceChange ? 'Не вдалося зберегти оновлення замовлення в D1' :
          cmd ? 'Не вдалося завершити команду' : 'Не вдалося обробити оновлення Telegram'),
        ...(sourceChange ? [markSyncFailure(env.DB, receipt)] : []),
      ]);
      return new Response('Retry later', {status: 503});
    }
  },

  async scheduled(event: ScheduledController, env: Env) {
    if (!ready(env)) throw new Error('Bot configuration incomplete');
    if (Date.now() < Number(env.TRACK_ORDERS_FROM) * 1000) return;
    try {
      await deliverAuto(env.DB, new Date(), part => send(env, env.REPORT_CHAT_ID, part),
        Date.now, new Date(event.scheduledTime));
    } catch {
      await safeError(env.DB, 'Не вдалося завершити обробку автозвіту').catch(() => undefined);
      throw new Error('Automatic report processing failed');
    }
  },
} satisfies ExportedHandler<Env>;
