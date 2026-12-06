import {readdirSync, readFileSync} from 'node:fs';
import {Miniflare} from 'miniflare';
import {afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi} from 'vitest';
import worker from '../src/index';
import {deliverAuto, inDeliveryWindow, TelegramRejection} from '../src/delivery';
import {reportParts} from '../src/domain';

let runtime: Miniflare;
let db: D1Database;
const start = Date.UTC(2026, 10, 27, 14, 50);
const source = -100111;
const dest = -100222;
const cutoff = Date.UTC(2026, 10, 20) / 1000;
const env = () => ({
  DB: db, SOURCE_CHAT_ID: String(source), REPORT_CHAT_ID: String(dest),
  TELEGRAM_WEBHOOK_SECRET: 'local-secret', TELEGRAM_BOT_TOKEN: 'dummy-not-a-real-token',
  REACTION_USER_ID: '21', TRACK_ORDERS_FROM: String(cutoff),
});

function webhook(update: object, secret = 'local-secret') {
  return worker.fetch(new Request('https://worker.local/webhook', {
    method: 'POST', headers: {'X-Telegram-Bot-Api-Secret-Token': secret}, body: JSON.stringify(update),
  }), env());
}

function tick(minute: number, send: (part: string) => Promise<{message_id: number}>) {
  const t = start + minute * 60_000;
  return deliverAuto(db, new Date(t), send, () => t);
}

const row = () => db.prepare("SELECT * FROM report_runs WHERE report_type='auto'").first();
const manual = () => db.prepare("SELECT * FROM report_runs WHERE report_type='manual' ORDER BY id DESC").first();
const order = (id = 5) => db.prepare('SELECT * FROM orders WHERE source_message_id=?').bind(id).first();
const receipts = () => db.prepare('SELECT COUNT(*) AS count FROM telegram_updates').first('count');

async function manyOrders() {
  const sql = db.prepare(`INSERT INTO orders
    (source_chat_id,source_message_id,order_number,description,published_at,deadline,updated_at)
    VALUES (?,?,?,?,0,'2026-11-20',0)`);
  await db.batch([1, 2, 3].map(i => sql.bind(String(source), i, 'Z000' + i, 'опис '.repeat(550))));
}

beforeAll(async () => {
  runtime = new Miniflare({workers: [{config: {
    name: 'dtf-report-test', compatibilityDate: '2026-11-01',
    manifest: {
      mainModule: 'worker.mjs',
      modules: {'worker.mjs': {type: 'esm', contents: 'export default { fetch: () => new Response() }'}},
    },
    env: {DB: {type: 'd1', id: 'dtf-report-test'}},
  }}]});
  db = await runtime.getD1Database('DB') as unknown as D1Database;
  for (const migration of readdirSync('migrations').filter(name => name.endsWith('.sql')).sort()) {
    const statements = readFileSync('migrations/' + migration, 'utf8').split(';').map(sql => sql.trim()).filter(Boolean);
    await db.batch(statements.map(sql => db.prepare(sql)));
  }
}, 30_000);
beforeEach(async () => {
  vi.setSystemTime(start);
  await db.batch(['orders', 'actor_reactions', 'report_runs', 'bot_state', 'telegram_updates',
    'processed_updates', 'sync_failures', 'order_message_inputs'].map(table => db.prepare('DELETE FROM ' + table)));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
afterAll(async () => {await runtime?.dispose();});

describe('automatic delivery', () => {
  it('limits new reports to the weekday delivery window in both seasons', () => {
    for (const [date, expected] of [
      ['2026-11-27T14:45Z',false],['2026-11-27T14:50Z',true],
      ['2026-11-27T15:30Z',true],['2026-11-27T15:35Z',false],
      ['2026-11-28T14:50Z',false],['2026-07-10T13:50Z',true],
    ] as const) expect(inDeliveryWindow(new Date(date))).toBe(expected);
  });
  it('resumes at the rejected part, not the first part, without rebuilding the report', async () => {
    await manyOrders();
    const send = vi.fn<(part: string) => Promise<{message_id:number}>>()
      .mockResolvedValueOnce({message_id:10})
      .mockRejectedValueOnce(new TelegramRejection('sendMessage',429,360))
      .mockResolvedValueOnce({message_id:11})
      .mockResolvedValueOnce({message_id:12});
    await tick(0,send);
    expect(await row()).toMatchObject({status:'retry',next_part:1,message_ids:'[10]'});
    await db.prepare("UPDATE orders SET description='changed after first attempt'").run();
    await tick(5,send);
    expect(send).toHaveBeenCalledTimes(2);
    await tick(10,send);
    expect(send).toHaveBeenCalledTimes(4);
    expect(send.mock.calls[1]).toEqual(send.mock.calls[2]);
    expect(send.mock.calls[3][0]).not.toContain('changed');
    expect(await row()).toMatchObject({status:'success',message_ids:'[10,11,12]'});
    await tick(15,send);
    expect(send).toHaveBeenCalledTimes(4);
  });
  it('does not retry an ambiguous delivery or a permanent rejection', async () => {
    const send = vi.fn().mockRejectedValue(new Error('lost response'));
    await tick(0,send);
    expect(await row()).toMatchObject({status:'uncertain'});
    await tick(5,send);
    expect(send).toHaveBeenCalledTimes(1);
    await db.prepare('DELETE FROM report_runs').run();
    send.mockRejectedValue(new TelegramRejection('sendMessage',403));
    await tick(0,send);
    await tick(10,send);
    expect(send).toHaveBeenCalledTimes(2);
    expect(await row()).toMatchObject({status:'failed'});
  });
  it('caps retries and does not send after the window', async () => {
    await manyOrders();
    const send = vi.fn().mockResolvedValueOnce({message_id:1})
      .mockRejectedValue(new TelegramRejection('sendMessage',429));
    for(const minute of [0,5,10,15]) await tick(minute,send);
    expect(await row()).toMatchObject({status:'failed',part_attempts:3,message_ids:'[1]'});
    expect(send).toHaveBeenCalledTimes(4);
    await tick(45,send);
    expect(send).toHaveBeenCalledTimes(4);
  });
  it('never starts a missed report late or retries a rejected first part after 16:50', async () => {
    const send = vi.fn().mockRejectedValue(new TelegramRejection('sendMessage',429));
    await tick(5,send);
    expect(await row()).toBeNull();
    expect(send).not.toHaveBeenCalled();
    await tick(0,send);
    await tick(5,send);
    expect(await row()).toMatchObject({status:'failed',part_attempts:1,message_ids:'[]'});
    expect(send).toHaveBeenCalledTimes(1);
  });
  it('only one overlapping scheduled invocation can send a given part', async () => {
    let begin!: () => void;
    const entered = new Promise<void>(resolve => {begin = resolve;});
    let release!: (value: {message_id:number}) => void;
    const waiting = new Promise<{message_id:number}>(resolve => {release = resolve;});
    const send = vi.fn(() => {begin();return waiting;});
    const first = tick(0,send);
    await entered;
    await tick(0,send);
    release({message_id:20});
    await first;
    expect(send).toHaveBeenCalledTimes(1);
    expect(await row()).toMatchObject({status:'success',message_ids:'[20]'});
  });
  it('flags interrupted claims without resending', async () => {
    await db.prepare("INSERT INTO report_runs(report_type,local_date,created_at,status,parts,claim_at) VALUES ('auto','2026-11-27',0,'sending','[\"part\"]',?)")
      .bind(start/1000).run();
    const send = vi.fn();
    await tick(10,send);
    expect(await row()).toMatchObject({status:'uncertain'});
    expect(send).not.toHaveBeenCalled();
  });
});
describe('webhook integration', () => {
  it('does not let a long Unicode caption block the entire report', () => {
    const parts = reportParts([{source_chat_id:String(source),source_message_id:1,order_number:'Z0010',
      description:'🙂'.repeat(2000) + '<>&', published_at:0, deadline:'2026-11-20',reaction_fire:0,reaction_heart:0}],new Date(start));
    expect(parts.join('')).toContain('…');
    expect(parts.join('')).not.toContain('\uFFFD');
  });
});

const msg = (overrides = {}) => ({
  chat: {id: source, type: 'supergroup'}, message_id: 5, date: start / 1000,
  text: 'Z0010 Оригінал', from: {id: 21}, ...overrides,
});
const publish = (update_id: number, overrides = {}) => webhook({update_id, message: msg(overrides)});
const edit = (update_id: number, edit_date: number, overrides = {}) => webhook({
  update_id, edited_message: msg({edit_date, ...overrides}),
});
const react = (update_id: number, emojis: string[], overrides = {}) => webhook({
  update_id, message_reaction: {
    chat: {id: source}, message_id: 5, date: start / 1000, user: {id: 21},
    new_reaction: emojis.map(emoji => ({type: 'emoji', emoji})), ...overrides,
  },
});

describe('order and reaction updates in local D1', () => {
  it('validates webhook secret and the Telegram envelope', async () => {
    expect((await webhook({update_id: 1}, 'bad-secret')).status).toBe(403);
    expect((await webhook({update_id: '1'})).status).toBe(400);
    expect((await webhook({update_id: 1, message: null})).status).toBe(400);
    expect((await webhook({update_id: 2, message_reaction: {new_reaction: '🔥'}})).status).toBe(400);
    expect(await receipts()).toBe(0);
  });

  it('tracks text and photo captions once and excludes old, invalid and foreign posts', async () => {
    await Promise.all([publish(1), publish(1), publish(2)]);
    await publish(3, {message_id: 9, text: undefined, photo: [{file_id: 'local'}], caption: 'Z0020 Фото'});
    await publish(4, {message_id: 10, text: 'Z00200 зайва цифра'});
    await publish(5, {message_id: 11, chat: {id: dest, type: 'supergroup'}});
    await publish(6, {message_id: 12, date: cutoff - 1});
    await edit(7, start / 1000 + 1, {message_id: 12, date: cutoff - 1});
    expect((await db.prepare('SELECT order_number,description FROM orders ORDER BY source_message_id').all()).results)
      .toEqual([{order_number: 'Z0010', description: 'Оригінал'}, {order_number: 'Z0020', description: 'Фото'}]);
    expect(await receipts()).toBe(7);
  });

  it('retains the deadline and reactions during edits; clears missing-number diagnostics on repair', async () => {
    const t = start / 1000;
    await publish(101);
    await react(102, ['🔥']);
    await edit(104, t + 5, {text: 'Z0099 Новий номер'});
    await edit(103, t + 4, {text: 'Z0088 Старий номер'});
    await edit(106, t + 6, {text: 'Без номера'});
    expect(await order()).toMatchObject({
      order_number: 'Z0099', description: 'Новий номер', deadline: '2026-12-04',
      published_at: t, reaction_fire: 1,
    });
    const telegram = mockTelegram();
    await call(110, '/report');
    expect(telegram.sent[0].text).toContain('збій синхронізації');
    await edit(108, t + 7, {text: 'Z0077 Відновлено'});
    await call(111, '/report');
    expect(telegram.sent[1].text).not.toContain('збій синхронізації');
    expect(await order()).toMatchObject({order_number: 'Z0077', description: 'Відновлено'});
  });

  it('remembers an invalid edit that arrives before the original, without discarding the order', async () => {
    const t = start / 1000;
    await edit(22, t + 2, {text: 'Номер видалено'});
    await publish(21);
    const telegram = mockTelegram();
    await call(23, '/report');
    expect(telegram.sent[0].text).toContain('Z0010');
    expect(telegram.sent[0].text).toContain('збій синхронізації');
  });

  it('handles a random new update ID sequence, including reuse of an old ID', async () => {
    const first = start / 1000;
    const later = first + 8 * 86400;
    await publish(500);
    await react(501, ['❤️']);
    await edit(1, later, {text: 'Z0099 Після паузи'});
    await react(2, ['🔥'], {date: later});
    await react(505, ['❤️'], {date: first});
    await publish(500, {date: later, message_id: 6, text: 'Z0002 Інше'});
    expect(await order()).toMatchObject({order_number: 'Z0099', reaction_fire: 1, reaction_heart: 0});
    expect(await order(6)).toMatchObject({order_number: 'Z0002'});
  });

  it('preserves existing orders and still recognizes a legacy processed command', async () => {
    const t = start / 1000;
    await db.batch([
      db.prepare(`INSERT INTO orders (source_chat_id,source_message_id,order_number,description,published_at,
        deadline,reaction_fire,reaction_heart,reaction_update_id,updated_at,message_update_id)
        VALUES (?,5,'Z0055','legacy',?,'2026-12-01',1,1,7,?,7)`).bind(String(source), cutoff - 100, t),
      db.prepare('INSERT INTO processed_updates VALUES (17,?)').bind(t),
    ]);
    await edit(18, t + 1, {date: cutoff - 100, text: 'Z0077 Після міграції'});
    expect(await order()).toMatchObject({order_number: 'Z0077', reaction_fire: 1, reaction_heart: 1,
      published_at: cutoff - 100, deadline: '2026-12-01'});
    const telegram = mockTelegram();
    await call(17, '/report');
    expect(telegram.sent).toHaveLength(0);
    await react(19, []);
    expect(await order()).toMatchObject({reaction_fire: 0, reaction_heart: 0});
  });

  it('applies only the configured personal reaction snapshot, including removals and priorities', async () => {
    await publish(29);
    for (const [index, [emojis, fire, heart]] of [
      [['🔥'], 1, 0], [['🔥', '❤️'], 1, 1], [['❤️'], 0, 1], [['👍'], 0, 0],
      [['❤️', '🔥'], 1, 1], [['🔥'], 1, 0], [[], 0, 0], [['❤️', '🔥'], 1, 1], [[], 0, 0],
    ].entries()) {
      await react(30 + index, emojis as string[]);
      expect(await order()).toMatchObject({reaction_fire: fire, reaction_heart: heart});
    }
    await react(46, ['❤️']);
    await react(48, ['🔥'], {user: {id: 99}});
    await react(49, [], {user: {id: 99}});
    await react(50, [], {user: undefined, actor_chat: {id: source}});
    await webhook({update_id: 60, message_reaction_count: {chat: {id: source}, message_id: 5, reactions: []}});
    expect(await order()).toMatchObject({reaction_fire: 0, reaction_heart: 1});
  });

  it('atomically reconciles simultaneous order creation and early, duplicate and stale reactions', async () => {
    await react(62, ['🔥', '❤️']);
    const results = await Promise.all([react(63, ['🔥']), publish(60), react(61, ['❤️']), react(63, ['🔥'])]);
    expect(results.map(result => result.status)).toEqual([200, 200, 200, 200]);
    expect(await order()).toMatchObject({reaction_fire: 1, reaction_heart: 0, reaction_update_id: 63});
    expect(await receipts()).toBe(4);
  });

  it('rolls back the order and preserves retryability when recording the update fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await db.prepare(`CREATE TRIGGER fail_receipt BEFORE INSERT ON telegram_updates
      WHEN NEW.update_id=71 BEGIN SELECT RAISE(ABORT,'local test rollback'); END`).run();
    try {
      expect((await publish(71)).status).toBe(503);
      expect(await order()).toBeNull();
      expect(await receipts()).toBe(0);
      expect(await db.prepare('SELECT update_id FROM sync_failures').first('update_id')).toBe(71);
      const telegram = mockTelegram();
      await call(72, '/report');
      expect(telegram.sent[0].text).toContain('збій синхронізації');
    } finally {
      await db.prepare('DROP TRIGGER fail_receipt').run();
    }
    expect((await publish(71)).status).toBe(200);
    expect(await order()).toMatchObject({order_number: 'Z0010'});
    expect(await db.prepare('SELECT update_id FROM sync_failures').first()).toBeNull();
  });
});

type Sent = {chat_id: string; text: string; parse_mode: string};
type MockOptions = {
  source?: string; report?: string; failedMembership?: boolean;
  onSend?: (index: number) => Response | undefined;
};
const ok = (result: unknown) => Response.json({ok: true, result});

function mockTelegram(options: MockOptions = {}) {
  const sent: Sent[] = [];
  const calls: string[] = [];
  const membershipStatus = (chat: string) => chat === String(source) ? options.source ?? 'member' : options.report ?? 'left';
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    const method = url.split('/').at(-1)!;
    const payload = JSON.parse(String(init.body));
    calls.push(method);
    switch (method) {
      case 'getMe':
        return ok({username: 'LocalReportBot'});
      case 'getChatMember':
        if (options.failedMembership && payload.chat_id === String(source)) {
          return Response.json({ok: false, error_code: 500, description: 'dummy-not-a-real-token'}, {status: 500});
        }
        return ok({status: membershipStatus(payload.chat_id)});
      case 'getWebhookInfo':
        return ok({url: 'https://worker.local/webhook', pending_update_count: 0,
          last_error_message: 'https://internal.local/dummy-not-a-real-token'});
      case 'sendMessage':
        sent.push(payload);
        return options.onSend?.(sent.length) ?? ok({message_id: sent.length});
      default:
        throw new Error('Unmocked Telegram method');
    }
  }));
  return {sent, calls};
}

function call(updateId: number, text: string, chat = dest, type = 'supergroup', messageId = updateId) {
  return publish(updateId, {chat: {id: chat, type}, text, message_id: messageId});
}

describe('Telegram command authorization and delivery', () => {
  it.each([
    {chat: source, type: 'supergroup', source: 'member', report: 'left'},
    {chat: dest, type: 'supergroup', source: 'left', report: 'member'},
    {chat: 21, type: 'private', source: 'member', report: 'administrator'},
  ])('supports both commands from chat $chat for an authorized member', async options => {
    const telegram = mockTelegram(options);
    expect((await call(100, '/status', options.chat, options.type)).status).toBe(200);
    expect(telegram.sent[0]).toMatchObject({chat_id: String(options.chat), parse_mode: 'HTML'});
    expect(telegram.sent[0].text).toContain('Webhook: налаштований');
    expect(telegram.sent[0].text).not.toContain('internal.local');
    expect((await call(101, '/report', options.chat, options.type)).status).toBe(200);
    expect(telegram.sent[1]).toMatchObject({chat_id: String(dest), parse_mode: 'HTML'});
    expect(telegram.sent[1].text).toContain('Замовлень для відстеження поки немає.');
    if (options.chat !== dest) {
      expect(telegram.sent[2]).toMatchObject({chat_id: String(options.chat)});
      expect(telegram.sent[2].text).toContain('Звіт опубліковано');
    } else {
      expect(telegram.sent).toHaveLength(2);
    }
    expect(await manual()).toMatchObject({status: 'success', message_ids: '[2]'});
  });

  it('ignores foreign groups, anonymous senders and commands addressed to another bot', async () => {
    const telegram = mockTelegram();
    await call(101, '/report', -100777);
    await call(102, '/status', -100777);
    await call(103, '/report@OtherBot');
    await publish(104, {chat: {id: dest, type: 'supergroup'}, text: '/report', sender_chat: {id: dest}});
    expect(telegram.sent).toHaveLength(0);
    expect(telegram.calls).toEqual(['getMe']);
    await call(105, '/report@LocalReportBot');
    expect(telegram.sent).toHaveLength(1);
  });

  it('denies outsiders in a private chat without revealing order data', async () => {
    const telegram = mockTelegram({source: 'left', report: 'kicked'});
    await publish(99);
    await call(100, '/status', 21, 'private');
    await call(101, '/report', 21, 'private');
    expect(telegram.sent.map(item => item.text)).toEqual(Array(2).fill('Немає доступу до робочих даних.'));
    expect(await manual()).toBeNull();
  });

  it('retries a membership lookup failure and allows membership confirmed by the second group', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const telegram = mockTelegram({failedMembership: true});
    expect((await call(101, '/report')).status).toBe(503);
    expect(telegram.sent).toHaveLength(0);
    expect(await receipts()).toBe(0);
    const recovered = mockTelegram({failedMembership: true, report: 'member'});
    expect((await call(101, '/report')).status).toBe(200);
    expect(recovered.sent).toHaveLength(1);
    expect(recovered.sent[0].text).not.toContain('збій синхронізації');
  });

  it('publishes parallel distinct commands once each and never publishes on an edit', async () => {
    const telegram = mockTelegram();
    const results = await Promise.all([call(110, '/report'), call(110, '/report'), call(111, '/report')]);
    expect(results.map(response => response.status)).toEqual([200, 200, 200]);
    await edit(113, start / 1000 + 1, {chat: {id: dest, type: 'supergroup'}, message_id: 110, text: '/report'});
    expect(telegram.sent).toHaveLength(2);
    expect(await db.prepare("SELECT COUNT(*) AS count FROM report_runs WHERE status='success'").first('count')).toBe(2);
  });

  it('honors retry_after for a partial manual report and resumes the same saved part', async () => {
    await manyOrders();
    const telegram = mockTelegram({onSend: index => index === 2 ? Response.json({
      ok: false, error_code: 429, parameters: {retry_after: 90},
    }, {status: 429}) : undefined});
    const response = await call(115, '/report');
    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).toBe('90');
    expect(await manual()).toMatchObject({status: 'retry', next_part: 1, message_ids: '[1]'});
    expect((await call(115, '/report')).status).toBe(503);
    expect(telegram.sent).toHaveLength(2);
    vi.setSystemTime(start + 91_000);
    expect((await call(115, '/report')).status).toBe(200);
    expect(await manual()).toMatchObject({status: 'success', message_ids: '[1,3,4]'});
    expect(telegram.sent[1]).toEqual(telegram.sent[2]);
    expect(telegram.calls.filter(method => method === 'getChatMember')).toHaveLength(1);
  });

  it.each([400, 502])('records a partial manual failure with HTTP %s and avoids a duplicate send', async code => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await manyOrders();
    const telegram = mockTelegram({onSend: index => index === 2 ? Response.json({
      ok: false, error_code: code, description: 'https://internal.local/dummy-not-a-real-token',
    }, {status: code}) : undefined});
    await call(120, '/report');
    await call(120, '/report');
    expect(await manual()).toMatchObject({status: code === 400 ? 'failed' : 'uncertain', message_ids: '[1]'});
    expect(telegram.sent).toHaveLength(3);
    await call(121, '/status');
    expect(telegram.sent[3].text).not.toMatch(/dummy-not-a-real-token|internal.local|оновлень замовлень/);
  });

  it('marks a manual send interrupted across Worker requests as uncertain', async () => {
    await db.prepare(`INSERT INTO report_runs (report_type,local_date,created_at,status,parts,claim_at,
      command_chat_id,command_message_id) VALUES ('manual','2026-11-27',?,'sending','["part"]',?,?,125)`)
      .bind(start / 1000 - 700, start / 1000 - 700, String(dest)).run();
    await db.prepare('INSERT INTO telegram_updates VALUES (125,?)').bind(start / 1000).run();
    const telegram = mockTelegram();
    await call(125, '/report');
    expect(telegram.sent).toHaveLength(0);
    await call(126, '/status');
    expect(await manual()).toMatchObject({status: 'uncertain', message_ids: '[]'});
    expect(telegram.sent[0].text).toContain('перевірте доставку в Telegram');
  });
});

describe('activation boundary and scheduled handler', () => {
  it('defers a valid early edit until the original arrives and never imports an unknown old edit', async () => {
    const t = start / 1000;
    await edit(200, t + 5, {text: 'Z0042 Раніше за оригінал'});
    await edit(201, t + 6, {message_id: 8, date: cutoff + 1, text: 'Z0088 Невідомий оригінал'});
    expect(await order()).toBeNull();
    expect(await order(8)).toBeNull();
    await publish(199, {text: 'Поки що без номера'});
    expect(await order()).toMatchObject({
      order_number: 'Z0042', description: 'Раніше за оригінал', published_at: t, deadline: '2026-12-04',
    });
  });

  it('uses the scheduled and actual instants and delivers only once at the matching Cron', async () => {
    const telegram = mockTelegram();
    const event = (scheduledTime: number) => ({
      scheduledTime, cron: '50 14 * * MON-FRI', noRetry() {},
    }) satisfies ScheduledController;
    await worker.scheduled(event(start - 3_600_000), env());
    expect(telegram.sent).toHaveLength(0);
    vi.setSystemTime(start + 61_000);
    await worker.scheduled(event(start), env());
    expect(telegram.sent).toHaveLength(0);
    vi.setSystemTime(start);
    await Promise.all([worker.scheduled(event(start), env()), worker.scheduled(event(start), env())]);
    expect(telegram.sent).toHaveLength(1);
    expect(telegram.sent[0].chat_id).toBe(String(dest));
    expect(await row()).toMatchObject({status: 'success', finished_at: start / 1000});
  });
});
