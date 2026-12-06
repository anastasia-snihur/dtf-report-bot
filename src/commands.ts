import {escapeHtml, kyivDate} from './domain';
import {advanceRun, expireRuns, type Run} from './delivery';
import {readReceipt, safeError, snapshot, synchronization, writeReceipt, type Receipt} from './storage';
import {api, membership, send, type Env, type Message} from './telegram';

export function command(message?: Message) {
  const match = /^\/(report|status)(?:@(\w+))?(?:\s|$)/i.exec(message?.text ?? '');
  return match && {name: match[1].toLowerCase(), target: match[2]?.toLowerCase()};
}

const statuses: Record<string, string> = {
  queued: 'у черзі', sending: 'надсилається', retry: 'очікує повтору', success: 'доставлено',
  failed: 'не доставлено повністю', uncertain: 'перевірте доставку в Telegram',
};

type LatestRun = {status: string; message_ids: string; error_message: string | null; finished_at: number | null};

async function status(env: Env, webhookUrl: string, now: Date) {
  await expireRuns(env.DB, now);
  const db = env.DB;
  const [counts, rows, sync, manual, auto, success, deliveryError] = await Promise.all([
    db.prepare(`SELECT COUNT(*) AS total,
      COUNT(CASE WHEN reaction_heart=0 THEN 1 END) AS open,
      COUNT(CASE WHEN reaction_heart<>0 THEN 1 END) AS completed,
      COUNT(CASE WHEN reaction_heart=0 AND deadline <
        CASE strftime('%w',?) WHEN '0' THEN date(?,'-2 days') WHEN '6' THEN date(?,'-1 day') ELSE ? END
        THEN 1 END) AS late FROM orders`)
      .bind(...Array<string>(4).fill(kyivDate(now)))
      .first<{total: number; open: number; completed: number; late: number}>(),
    db.prepare(`SELECT key,value FROM bot_state WHERE key IN ('last_update','last_auto_report','last_safe_error','last_safe_error_at')`)
      .all<{key: string; value: string}>(),
    synchronization(db),
    db.prepare("SELECT * FROM report_runs WHERE report_type='manual' ORDER BY id DESC LIMIT 1").first<LatestRun>(),
    db.prepare("SELECT * FROM report_runs WHERE report_type='auto' ORDER BY id DESC LIMIT 1").first<LatestRun>(),
    db.prepare(`SELECT finished_at FROM report_runs WHERE report_type='auto' AND status='success'
      AND finished_at IS NOT NULL ORDER BY local_date DESC LIMIT 1`).first<{finished_at: number}>(),
    db.prepare(`SELECT status,error_message,finished_at FROM report_runs WHERE status IN ('failed','uncertain')
      AND finished_at IS NOT NULL ORDER BY finished_at DESC, id DESC LIMIT 1`).first<LatestRun>(),
  ]);
  const state = Object.fromEntries(rows.results.map(row => [row.key, row.value]));
  let hook = 'помилка перевірки';
  let backlog = '';
  try {
    const info = await api<{url: string; pending_update_count: number; last_error_date?: number}>(env, 'getWebhookInfo');
    hook = !info.url ? 'не налаштований' : info.url === webhookUrl ? 'налаштований' : 'налаштований на інший endpoint';
    if (Number.isSafeInteger(info.pending_update_count) && info.pending_update_count > 0) {
      backlog = 'Оновлень у черзі Telegram: ' + info.pending_update_count;
      if (info.last_error_date && now.getTime() - info.last_error_date * 1000 < 5 * 60_000) {
        backlog += ' · Telegram повідомив про збій доставки';
      }
    }
  } catch {
    // Telegram can be unavailable even when the local diagnostics are healthy.
  }
  const reportError = deliveryError?.error_message && /^Telegram sendMessage \([45]\d{2}\)$/.test(deliveryError.error_message)
    ? deliveryError.error_message : 'перевірте стан публікації';
  const reportErrorTime = (deliveryError?.finished_at ?? 0) * 1000;
  const lastError = reportErrorTime > Date.parse(state.last_safe_error_at || '1970-01-01')
    ? reportError : state.last_safe_error || (deliveryError ? reportError : 'немає');
  const lines = [
    '<b>DTF Report Bot · Стан</b>', 'Webhook: ' + hook, backlog,
    'Усього: ' + counts!.total, 'Незавершених: ' + counts!.open, 'Виконаних: ' + counts!.completed,
    'Прострочених: ' + counts!.late, 'Останнє оновлення: ' + escapeHtml(state.last_update || 'немає'),
    'Останній успішний автозвіт: ' + escapeHtml(success ? new Date(success.finished_at * 1000).toISOString() :
      state.last_auto_report || 'немає'),
    auto && 'Автозвіт: ' + (statuses[auto.status] ?? 'невідомо') + ' · частин: ' + JSON.parse(auto.message_ids).length,
    manual && 'Ручний звіт: ' + (statuses[manual.status] ?? 'невідомо') + ' · частин: ' + JSON.parse(manual.message_ids).length,
    'Остання помилка: ' + escapeHtml(lastError),
    sync?.missing_number && '⚠️ З відстежуваного повідомлення прибрано номер замовлення.',
    sync?.unsaved_update && '⚠️ Не вдалося зберегти одне або кілька оновлень замовлень.',
  ];
  return lines.filter(Boolean).join('\n');
}

function manualRun(db: D1Database, chat: string, messageId: number) {
  return db.prepare(`SELECT * FROM report_runs WHERE report_type='manual'
    AND command_chat_id=? AND command_message_id=?`).bind(chat, messageId)
    .first<Run & {created_at: number}>();
}

const retry = (seconds: number) => new Response('Retry later', {status: 503, headers: {'Retry-After': String(seconds)}});

export async function handleCommand(
  env: Env, message: Message, cmd: NonNullable<ReturnType<typeof command>>, receipt: Receipt, webhookUrl: string, now: Date,
) {
  const db = env.DB;
  const chat = String(message.chat.id);
  const seen = await readReceipt(db, receipt);
  const supportedChat = chat === env.SOURCE_CHAT_ID || chat === env.REPORT_CHAT_ID ||
    (message.chat.type === 'private' && message.chat.id === message.from?.id);
  if (!supportedChat || !message.from || message.sender_chat) {
    if (!seen) await db.batch(writeReceipt(db, receipt, now));
    return;
  }
  if (!seen) {
    if (cmd.target) {
      const bot = await api<{username: string}>(env, 'getMe');
      if (bot.username.toLowerCase() !== cmd.target) {
        await db.batch(writeReceipt(db, receipt, now));
        return;
      }
    }
    const access = await membership(env, message.from.id);
    if (access === 'unavailable') {
      await safeError(db, 'Telegram: не вдалося перевірити членство в групах');
      return retry(5);
    }
    if (access === 'denied' || cmd.name === 'status') {
      const statements = writeReceipt(db, receipt, now);
      const [claimed] = await db.batch(statements);
      if (claimed.meta.changes) {
        const response = access === 'denied' ? 'Немає доступу до робочих даних.' : await status(env, webhookUrl, now);
        await send(env, chat, response);
      }
      return;
    }

    const parts = await snapshot(db, now);
    // Persist the command and its delivery plan together before any API write.
    await db.batch([
      db.prepare(`INSERT OR IGNORE INTO report_runs
        (report_type,local_date,created_at,status,parts,command_chat_id,command_message_id)
        SELECT 'manual',?,?,'queued',?,?,? WHERE NOT EXISTS
          (SELECT 1 FROM telegram_updates WHERE update_id=? AND event_at=?)`)
        .bind(kyivDate(now), Math.floor(now.getTime() / 1000), parts, chat, message.message_id, receipt.id, receipt.eventAt),
      ...writeReceipt(db, receipt, now),
    ]);
  }

  if (cmd.name !== 'report') return;
  const run = await manualRun(db, chat, message.message_id);
  if (!run) return;
  if (Date.now() >= (run.created_at + 900) * 1000) {
    await expireRuns(db, new Date());
    return;
  }
  const outcome = await advanceRun(db, run, part => send(env, env.REPORT_CHAT_ID, part), Date.now,
    date => date.getTime() < (run.created_at + 900) * 1000, () => true);
  if (outcome.status === 'pending') return retry(outcome.retryAfter ?? 1);
  if (outcome.status === 'success' && chat !== env.REPORT_CHAT_ID) {
    await send(env, chat, 'Звіт опубліковано в групі «Деталі DTF».');
  }
  if (outcome.status === 'failed' || outcome.status === 'uncertain') {
    await safeError(db, outcome.status === 'failed' ? 'Ручний звіт не доставлено повністю' :
      'Telegram не підтвердив доставку ручного звіту');
    await send(env, chat, 'Не вдалося підтвердити повну публікацію. Перед повтором перевірте чат зі звітами.');
  }
}
