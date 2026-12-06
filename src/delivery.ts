import {kyivDate, kyivParts, shouldRun} from './domain';
import {snapshot} from './storage';
import {positiveInt, TelegramRejection} from './telegram';

export {TelegramRejection} from './telegram';

type Sender = (part: string) => Promise<{message_id: number}>;
export type Run = {
  id: number; status: string; parts: string | null; message_ids: string;
  next_part: number; part_attempts: number; next_attempt_at: number;
};
export type Delivery = 'success' | 'failed' | 'uncertain' | 'pending' | 'unchanged';
type Outcome = {status: Delivery; retryAfter?: number};
const MAX_ATTEMPTS = 3;
const STALE_SECONDS = 10 * 60;
const MANUAL_SECONDS = 15 * 60;

export function inDeliveryWindow(date: Date) {
  const p = kyivParts(date);
  const minute = Number(p.hour) * 60 + Number(p.minute);
  return !['Sat', 'Sun'].includes(p.weekday) && minute >= 16 * 60 + 50 && minute <= 17 * 60 + 30;
}

function endOfWindow(date: Date) {
  const p = kyivParts(date);
  return Number(p.hour) * 60 + Number(p.minute) > 17 * 60 + 30;
}

export async function expireRuns(db: D1Database, now: Date) {
  const seconds = Math.floor(now.getTime() / 1000);
  const day = kyivDate(now);
  await db.batch([
    // A Worker can stop between submitting a send and saving the response.
    db.prepare(`UPDATE report_runs SET status='uncertain', finished_at=?,
      error_message='Виконання перервано під час надсилання'
      WHERE status='sending' AND COALESCE(claim_at,created_at)<=?`).bind(seconds, seconds - STALE_SECONDS),
    db.prepare(`UPDATE report_runs SET status='failed',finished_at=?,
      error_message=COALESCE(error_message,'Час для завершення звіту минув')
      WHERE status IN ('queued','retry') AND (
        (report_type='manual' AND created_at<=?) OR
        (report_type='auto' AND (local_date<? OR (local_date=? AND (?=1 OR (?=1 AND next_part=0)))))
      )`).bind(seconds, seconds - MANUAL_SECONDS, day, day, Number(endOfWindow(now)),
        Number(inDeliveryWindow(now) && !shouldRun(now))),
  ]);
}

export async function advanceRun(
  db: D1Database, initial: Run, send: Sender, clock: () => number,
  canSend: (date: Date, part: number) => boolean, canRetry: (part: number) => boolean,
): Promise<Outcome> {
  const seconds = () => Math.floor(clock() / 1000);
  const parts: string[] = initial.parts ? JSON.parse(initial.parts) : [];
  let run = initial;
  for (let i = 0; i < 12; i++) {
    const {id, next_part: part, part_attempts: attempts, status} = run;
    if (!parts.length || !['queued', 'retry'].includes(status)) return {status: 'unchanged'};
    if (!canSend(new Date(clock()), part)) return {status: 'unchanged'};
    if (run.next_attempt_at > seconds()) {
      return {status: 'pending', retryAfter: run.next_attempt_at - seconds()};
    }
    const claim = seconds();
    const claimed = await db.prepare(`UPDATE report_runs SET status='sending',
      part_attempts=part_attempts+1, claim_at=? WHERE id=? AND status=? AND next_part=?
      AND part_attempts=? AND next_attempt_at<=?`).bind(claim, id, status, part, attempts, claim).run();
    if (!claimed.meta.changes) return {status: 'unchanged'};

    let received: {message_id: number};
    try {
      received = await send(parts[part]);
      if (!positiveInt(received?.message_id)) throw new Error('Missing Telegram message ID');
    } catch (error) {
      // A server-side error or a lost response leaves the actual result unknown.
      const definite = error instanceof TelegramRejection && error.status < 500;
      const retry = definite && error.status === 429 && attempts + 1 < MAX_ATTEMPTS && canRetry(part);
      const outcome = retry ? 'retry' : definite ? 'failed' : 'uncertain';
      const detail = definite ? error.message : 'Telegram не підтвердив доставку';
      const delay = retry ? Math.max(1, error.retryAfter) : 0;
      const saved = await db.prepare(`UPDATE report_runs SET status=?,error_message=?,next_attempt_at=?,
        finished_at=?,claim_at=NULL WHERE id=? AND status='sending' AND claim_at=? AND next_part=?`)
        .bind(outcome, detail, retry ? seconds() + delay : 0, retry ? null : seconds(), id, claim, part).run();
      if (!saved.meta.changes) return {status: 'unchanged'};
      return outcome === 'retry' ? {status: 'pending', retryAfter: delay} : {status: outcome};
    }

    const ids = JSON.stringify([...JSON.parse(run.message_ids) as number[], received.message_id]);
    const done = part + 1 === parts.length;
    const saved = await db.prepare(`UPDATE report_runs SET status=?,next_part=?,message_ids=?,
      part_attempts=0,next_attempt_at=0,claim_at=NULL,error_message=NULL,finished_at=?
      WHERE id=? AND status='sending' AND claim_at=? AND next_part=?`)
      .bind(done ? 'success' : 'queued', part + 1, ids, done ? seconds() : null, id, claim, part).run();
    if (!saved.meta.changes) return {status: 'unchanged'};
    if (done) return {status: 'success'};
    run = {...run, status: 'queued', next_part: part + 1, message_ids: ids, part_attempts: 0, next_attempt_at: 0};
  }
  return {status: 'pending', retryAfter: 1};
}

export async function deliverAuto(
  db: D1Database, now: Date, send: Sender, clock: () => number = Date.now, scheduled = now,
) {
  const day = kyivDate(now);
  await expireRuns(db, now);
  if (!inDeliveryWindow(now) || kyivDate(scheduled) !== day || !inDeliveryWindow(scheduled)) return;

  const lookup = () => db.prepare("SELECT * FROM report_runs WHERE report_type='auto' AND local_date=?")
    .bind(day).first<Run>();
  let run = await lookup();
  if (!run && shouldRun(now) && shouldRun(scheduled)) {
    const parts = await snapshot(db, now);
    if (!shouldRun(new Date(clock()))) return;
    await db.prepare(`INSERT OR IGNORE INTO report_runs
      (report_type,local_date,created_at,status,parts) VALUES ('auto',?,?,'queued',?)`)
      .bind(day, Math.floor(clock() / 1000), parts).run();
    run = await lookup();
  }
  if (!run) return;
  await advanceRun(db, run, send, clock,
    (date, part) => kyivDate(date) === day && (part ? inDeliveryWindow(date) : shouldRun(date)),
    part => part > 0);
}
