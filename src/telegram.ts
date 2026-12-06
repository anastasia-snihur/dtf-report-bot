export interface Env {
  DB: D1Database;
  TELEGRAM_BOT_TOKEN: string;
  TELEGRAM_WEBHOOK_SECRET: string;
  SOURCE_CHAT_ID: string;
  REPORT_CHAT_ID: string;
  REACTION_USER_ID: string;
  TRACK_ORDERS_FROM: string;
}

export type Message = {
  chat: {id: number; type: string}; message_id: number; date: number; edit_date?: number;
  text?: string; caption?: string; from?: {id: number}; sender_chat?: unknown;
};

export type Reaction = {
  chat: {id: number}; message_id: number; date: number;
  user?: {id: number}; actor_chat?: {id: number}; new_reaction: {type: string; emoji?: string}[];
};

export type Update = {
  update_id: number; message?: Message; edited_message?: Message; message_reaction?: Reaction;
};

export const positiveInt = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const integer = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value !== 0;
const timestamp = (value: unknown): value is number => positiveInt(value) && value < 10_000_000_000;

export function ready(env: Env) {
  return /^-100[0-9]+$/.test(env.SOURCE_CHAT_ID) && /^-[0-9]+$/.test(env.REPORT_CHAT_ID) &&
    env.SOURCE_CHAT_ID !== env.REPORT_CHAT_ID && /^[1-9]\d*$/.test(env.REACTION_USER_ID) &&
    positiveInt(Number(env.REACTION_USER_ID)) &&
    timestamp(Number(env.TRACK_ORDERS_FROM)) && Boolean(env.TELEGRAM_BOT_TOKEN);
}

function validMessage(m: Message, edited: boolean) {
  return integer(m?.chat?.id) && typeof m.chat.type === 'string' && positiveInt(m.message_id) &&
    timestamp(m.date) && (!edited || m.edit_date === undefined || (timestamp(m.edit_date) && m.edit_date >= m.date)) &&
    (m.text === undefined || typeof m.text === 'string') &&
    (m.caption === undefined || typeof m.caption === 'string') &&
    (m.from === undefined || positiveInt(m.from?.id));
}

export function validUpdate(u: Update) {
  if (!Number.isSafeInteger(u?.update_id) || u.update_id < 0) return false;
  const r = u.message_reaction;
  return (u.message === undefined || validMessage(u.message, false)) &&
    (u.edited_message === undefined || validMessage(u.edited_message, true)) &&
    (r === undefined || (integer(r?.chat?.id) && positiveInt(r.message_id) && timestamp(r.date) &&
      Array.isArray(r.new_reaction) && r.new_reaction.every(item =>
        typeof item?.type === 'string' && (item.type !== 'emoji' || typeof item.emoji === 'string'))));
}

export class TelegramRejection extends Error {
  constructor(method: string, readonly status: number, readonly retryAfter = 0) {
    super('Telegram ' + method + ' (' + status + ')');
  }
}

export async function api<T>(env: Env, method: string, params: Record<string, unknown> = {}): Promise<T> {
  let response: Response;
  try {
    response = await fetch('https://api.telegram.org/bot' + env.TELEGRAM_BOT_TOKEN + '/' + method, {
      method: 'POST', headers: {'content-type': 'application/json'},
      body: JSON.stringify(params), signal: AbortSignal.timeout(10_000),
    });
  } catch {
    // Network exceptions can contain the bot token in the URL.
    throw new Error('Telegram ' + method + ': відповідь не отримано');
  }
  const data = await response.json().catch(() => null) as {
    ok?: boolean; result?: T; error_code?: number; parameters?: {retry_after?: number};
  } | null;
  const status = positiveInt(data?.error_code) ? data.error_code : response.status;
  if (data?.ok === false && status >= 400 && status < 600) {
    const delay = data.parameters?.retry_after;
    throw new TelegramRejection(method, status, positiveInt(delay) ? delay : 0);
  }
  if (!response.ok || data?.ok !== true || data.result == null) {
    throw new Error('Telegram ' + method + ': некоректна відповідь');
  }
  return data.result;
}

export function send(env: Env, chat: string, text: string) {
  return api<{message_id: number}>(env, 'sendMessage', {
    chat_id: chat, text, parse_mode: 'HTML', link_preview_options: {is_disabled: true},
  });
}

export async function membership(env: Env, userId: number) {
  let unavailable = false;
  for (const chat_id of [env.SOURCE_CHAT_ID, env.REPORT_CHAT_ID]) {
    try {
      const member = await api<{status: string; is_member?: boolean}>(env, 'getChatMember', {
        chat_id, user_id: userId,
      });
      if (['creator', 'administrator', 'member'].includes(member.status) ||
        (member.status === 'restricted' && member.is_member === true)) return 'allowed';
      if (!['restricted', 'left', 'kicked'].includes(member.status)) unavailable = true;
    } catch {
      unavailable = true;
    }
  }
  return unavailable ? 'unavailable' : 'denied';
}
