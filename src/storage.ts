import {deadline, parseOrder, reactions, reportParts, type Order} from './domain';
import type {Env, Message, Reaction} from './telegram';

const INVALID_EDIT = `SELECT 1 FROM order_message_inputs e JOIN orders o
  USING (source_chat_id, source_message_id)
  WHERE (e.invalid_at, e.invalid_update_id) > (o.message_event_at, o.message_update_id)
    AND (o.message_event_at > 0 OR e.invalid_update_id > o.message_update_id OR e.invalid_at > o.updated_at + 518400)`;

// Writes made before migration 0003 only have an update ID. Telegram may start
// a new ID sequence after a week, so event time is the primary version now.
const NEWER_MESSAGE = `(excluded.message_event_at, excluded.message_update_id) >
  (orders.message_event_at, orders.message_update_id)
  AND (orders.message_event_at > 0 OR excluded.message_update_id > orders.message_update_id
    OR excluded.message_event_at > orders.updated_at + 518400)`;

export type Receipt = {id: number; eventAt: number};

export function readReceipt(db: D1Database, {id, eventAt}: Receipt) {
  return db.prepare(`SELECT 1 FROM telegram_updates WHERE update_id=? AND event_at=?
    UNION ALL SELECT 1 FROM processed_updates WHERE update_id=?
      AND processed_at BETWEEN ? AND ? LIMIT 1`)
    .bind(id, eventAt, id, eventAt, eventAt + 86400).first();
}

export function writeReceipt(db: D1Database, {id, eventAt}: Receipt, now: Date) {
  return [
    db.prepare('INSERT OR IGNORE INTO telegram_updates(update_id,event_at) VALUES (?,?)').bind(id, eventAt),
    db.prepare(`INSERT INTO bot_state(key,value) VALUES ('last_update',?)
      ON CONFLICT(key) DO UPDATE SET value=MAX(bot_state.value,excluded.value)`).bind(now.toISOString()),
    db.prepare('DELETE FROM sync_failures WHERE update_id=? AND event_at=?').bind(id, eventAt),
  ];
}

export function markSyncFailure(db: D1Database, {id, eventAt}: Receipt) {
  return db.prepare(`INSERT OR IGNORE INTO sync_failures(update_id,event_at)
    SELECT ?,? WHERE NOT EXISTS (SELECT 1 FROM telegram_updates WHERE update_id=? AND event_at=?)`)
    .bind(id, eventAt, id, eventAt).run();
}

export function safeError(db: D1Database, summary: string) {
  console.error(summary);
  return db.prepare(`INSERT INTO bot_state(key,value) VALUES ('last_safe_error',?), ('last_safe_error_at',?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value`).bind(summary, new Date().toISOString()).run();
}

export function orderWrite(env: Env, message: Message, edited: boolean, receipt: Receipt, now: Date) {
  if (String(message.chat.id) !== env.SOURCE_CHAT_ID) return [];
  const db = env.DB;
  const source = env.SOURCE_CHAT_ID;
  const id = message.message_id;
  const cutoff = Number(env.TRACK_ORDERS_FROM);
  if (!edited && message.date < cutoff) return [];
  const parsed = parseOrder(message.text ?? message.caption ?? '');
  const writes: D1PreparedStatement[] = [];
  if (!edited) {
    // An edit to a message posted before webhook activation is not an import.
    // Keep an early edit pending until the original arrives, or use an existing order.
    writes.push(db.prepare(`INSERT INTO order_message_inputs (source_chat_id,source_message_id,original_seen)
      VALUES (?,?,1) ON CONFLICT (source_chat_id,source_message_id) DO UPDATE SET original_seen=1`).bind(source, id));
  } else if (!parsed) {
    return [db.prepare(`INSERT INTO order_message_inputs (source_chat_id,source_message_id,invalid_at,invalid_update_id)
      SELECT ?,?,?,? WHERE ? >= ? OR EXISTS (SELECT 1 FROM orders WHERE source_chat_id=? AND source_message_id=?)
      ON CONFLICT (source_chat_id,source_message_id) DO UPDATE SET
        invalid_at=excluded.invalid_at,invalid_update_id=excluded.invalid_update_id
      WHERE (excluded.invalid_at,excluded.invalid_update_id) >
        (order_message_inputs.invalid_at,order_message_inputs.invalid_update_id)`)
      .bind(source, id, receipt.eventAt, receipt.id, message.date, cutoff, source, id)];
  }
  if (parsed) {
    writes.push(db.prepare(`INSERT INTO order_message_inputs
        (source_chat_id,source_message_id,order_number,description,event_at,update_id)
      SELECT ?,?,?,?,?,? WHERE ? >= ? OR EXISTS (SELECT 1 FROM orders WHERE source_chat_id=? AND source_message_id=?)
      ON CONFLICT (source_chat_id,source_message_id) DO UPDATE SET
        order_number=excluded.order_number,description=excluded.description,event_at=excluded.event_at,
        update_id=excluded.update_id
      WHERE (excluded.event_at,excluded.update_id) > (order_message_inputs.event_at,order_message_inputs.update_id)`)
      .bind(source, id, parsed.number, parsed.description, receipt.eventAt, receipt.id,
        message.date, cutoff, source, id));
  }

  writes.push(db.prepare(`INSERT INTO orders (source_chat_id,source_message_id,order_number,description,
      published_at,deadline,reaction_fire,reaction_heart,reaction_update_id,updated_at,message_update_id,message_event_at)
    SELECT e.source_chat_id,e.source_message_id,e.order_number,e.description,?,?,
      COALESCE(r.fire,0),COALESCE(r.heart,0),COALESCE(r.update_id,-1),?,e.update_id,e.event_at
    FROM order_message_inputs e LEFT JOIN actor_reactions r
      ON r.source_chat_id=e.source_chat_id AND r.source_message_id=e.source_message_id AND r.actor=?
    WHERE e.source_chat_id=? AND e.source_message_id=? AND e.order_number IS NOT NULL AND (
      e.original_seen=1 OR EXISTS (SELECT 1 FROM orders WHERE source_chat_id=e.source_chat_id
        AND source_message_id=e.source_message_id))
    ON CONFLICT (source_chat_id,source_message_id) DO UPDATE SET
      order_number=excluded.order_number,description=excluded.description,updated_at=excluded.updated_at,
      message_update_id=excluded.message_update_id,message_event_at=excluded.message_event_at
    WHERE ${NEWER_MESSAGE}`)
    .bind(message.date, deadline(message.date), Math.floor(now.getTime()/1000), 'user:' + env.REACTION_USER_ID, source, id));
  return writes;
}

export function reactionWrites(env: Env, reaction: Reaction, receipt: Receipt) {
  const {DB: db, SOURCE_CHAT_ID: source} = env;
  if (String(reaction.chat.id) !== source || reaction.actor_chat ||
    reaction.user?.id !== Number(env.REACTION_USER_ID) ||
    reaction.date < Number(env.TRACK_ORDERS_FROM)) return [];
  const id = reaction.message_id;
  const actor = 'user:' + env.REACTION_USER_ID;
  const {fire, heart} = reactions(reaction.new_reaction);
  return [
    db.prepare(`INSERT INTO actor_reactions(source_chat_id,source_message_id,actor,fire,heart,update_id,event_at)
      VALUES (?,?,?,?,?,?,?) ON CONFLICT (source_chat_id,source_message_id,actor) DO UPDATE SET
        fire=excluded.fire,heart=excluded.heart,update_id=excluded.update_id,event_at=excluded.event_at
      WHERE (excluded.event_at,excluded.update_id) > (actor_reactions.event_at,actor_reactions.update_id)
        AND (actor_reactions.event_at > 0 OR excluded.update_id > actor_reactions.update_id
          OR excluded.event_at >= COALESCE((SELECT updated_at + 518400 FROM orders
            WHERE source_chat_id=excluded.source_chat_id AND source_message_id=excluded.source_message_id),0))`)
      .bind(source, id, actor, fire, heart, receipt.id, receipt.eventAt),
    db.prepare(`UPDATE orders SET (reaction_fire,reaction_heart,reaction_update_id)=(
        SELECT fire,heart,update_id FROM actor_reactions WHERE source_chat_id=? AND source_message_id=? AND actor=?)
      WHERE source_chat_id=? AND source_message_id=?`).bind(source, id, actor, source, id),
  ];
}

export async function synchronization(db: D1Database) {
  return db.prepare(`SELECT EXISTS(${INVALID_EDIT}) AS missing_number,
    EXISTS(SELECT 1 FROM sync_failures) AS unsaved_update`).first<{missing_number: number; unsaved_update: number}>();
}

export async function snapshot(db: D1Database, now: Date) {
  const [orders, sync] = await db.batch<Order | {missing_number: number; unsaved_update: number}>([
    db.prepare('SELECT * FROM orders'),
    db.prepare(`SELECT EXISTS(${INVALID_EDIT}) AS missing_number,
      EXISTS(SELECT 1 FROM sync_failures) AS unsaved_update`),
  ]);
  const warning = sync.results[0] as {missing_number: number; unsaved_update: number};
  return JSON.stringify(reportParts(orders.results as Order[], now, !!(warning.missing_number || warning.unsaved_update)));
}
