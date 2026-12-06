export type Order = {
  source_chat_id: string; source_message_id: number; order_number: string; description: string;
  published_at: number; deadline: string; reaction_fire: number; reaction_heart: number;
};

const kyivClock = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/Kyiv', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit',
  minute: '2-digit', weekday: 'short', hourCycle: 'h23',
});
const graphemes = new Intl.Segmenter('uk', {granularity: 'grapheme'});
const DAY = 86_400_000;

export function kyivParts(date: Date) {
  return Object.fromEntries(kyivClock.formatToParts(date).map(part => [part.type, part.value]));
}

export function kyivDate(date: Date) {
  const part = kyivParts(date);
  return part.year + '-' + part.month + '-' + part.day;
}

function weekday(date: Date) {
  const day = date.getUTCDay();
  return day !== 0 && day !== 6;
}

export function deadline(timestamp: number) {
  const day = new Date(kyivDate(new Date(timestamp * 1000)) + 'T00:00:00Z');
  for (let count = 0; count < 5;) {
    day.setUTCDate(day.getUTCDate() + 1);
    if (weekday(day)) count++;
  }
  return day.toISOString().slice(0, 10);
}

export function overdue(due: string, today: string) {
  const start = Date.parse(due + 'T00:00:00Z');
  const days = (Date.parse(today + 'T00:00:00Z') - start) / DAY;
  if (days <= 0) return 0;
  let count = Math.floor(days / 7) * 5;
  for (let i = 1; i <= days % 7; i++) {
    if (weekday(new Date(start + i * DAY))) count++;
  }
  return count;
}

export function parseOrder(text: string) {
  const match = /(?<![\p{L}\p{N}_])Z\d{4}(?![\p{L}\p{N}_])/iu.exec(text);
  return match ? {number: match[0].toUpperCase(), description: text.slice(match.index + match[0].length).trim()} : null;
}

export function reactions(items: {type: string; emoji?: string}[]) {
  return {
    fire: Number(items.some(item => item.type === 'emoji' && item.emoji === '🔥')),
    heart: Number(items.some(item => item.type === 'emoji' && item.emoji === '❤️')),
  };
}

export function escapeHtml(s: string) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

export function link(chat: string, id: number) {
  return /^-100[0-9]+$/.test(chat) && Number.isSafeInteger(id) && id > 0
    ? 'https://t.me/c/' + chat.slice(4) + '/' + id : '';
}

export function shouldRun(now: Date) {
  const part = kyivParts(now);
  return !['Sat', 'Sun'].includes(part.weekday) && part.hour === '16' && part.minute === '50';
}

function workingDays(count: number) {
  const last = count % 10;
  const lastTwo = count % 100;
  const noun = lastTwo >= 11 && lastTwo <= 14 ? 'днів' : last === 1 ? 'день' : last >= 2 && last <= 4 ? 'дні' : 'днів';
  return count + ' роб. ' + noun;
}

function shorten(value: string, limit: number) {
  if (value.length <= limit) return value;
  let end = 0;
  for (const {index, segment} of graphemes.segment(value)) {
    if (index + segment.length >= limit) break;
    end = index + segment.length;
  }
  return value.slice(0, end) + '…';
}

function visibleLength(html: string) {
  return html.replace(/<[^>]+>/g, '').replace(/&(?:amp|lt|gt|quot|#39);/g, 'x').length;
}

export function reportParts(orders: Order[], now: Date, warning = false) {
  const today = kyivDate(now);
  const p = kyivParts(now);
  const open = orders.filter(order => !order.reaction_heart)
    .map(order => ({order, days: overdue(order.deadline, today)}));
  const late = open.filter(entry => entry.days > 0).length;
  const top = '<b>DTF · НЕЗАВЕРШЕНІ ЗАМОВЛЕННЯ</b>\n' +
    p.day + '.' + p.month + '.' + p.year + ' · ' + p.hour + ':' + p.minute;
  const notice = warning ? '\n⚠️ Можлива неактуальність даних через збій синхронізації.' : '';
  if (!open.length) {
    return [top + '\n' + (orders.length ? '✅ Усі замовлення виконані\nНезавершених: 0' :
      'Замовлень для відстеження поки немає.') + notice];
  }

  // Reserve room for the numbering before packing. Count decoded UTF-16
  // units, which also keeps supplementary emoji within the Telegram limit.
  const limit = 4096 - '\nЧастина 0000000000/0000000000'.length;
  const parts: string[] = [];
  let chunk = top + '\nУсього: ' + open.length + ' · Прострочено: ' + late + notice;
  let hasEntry = false;
  for (const [label, fire] of [['БЕЗ РЕАКЦІЙ', 0], ['🔥 ПЛІВКУ НАДРУКОВАНО', 1]] as const) {
    const group = open.filter(entry => entry.order.reaction_fire === fire).sort((a, b) =>
      Number(b.days > 0) - Number(a.days > 0) || a.order.published_at - b.order.published_at ||
      a.order.source_message_id - b.order.source_message_id);
    const heading = label + ' · ' + group.length;
    const section = (continued: boolean) => '\n\n━━━━━━━━━━━━\n<b>' + heading +
      (continued ? ' (продовження)' : '') + '</b>\n\n';
    for (const [index, {order, days}] of group.entries()) {
      const url = link(order.source_chat_id, order.source_message_id);
      const number = '<b>' + escapeHtml(order.order_number) + '</b>';
      const anchor = (days ? '⚠️ ' : '') + (url ? '<a href="' + escapeHtml(url) + '">' + number + '</a>' : number);
      const due = '\nДедлайн: ' + escapeHtml(order.deadline.slice(8) + '.' + order.deadline.slice(5, 7)) +
        (days ? ' · Прострочено на ' + workingDays(days) : '');
      const separator = order.description ? ' — ' : '';
      let prefix = index ? '\n\n' : section(false);
      const fixed = visibleLength(anchor + due) + separator.length;
      let budget = limit - fixed - visibleLength(chunk + prefix);
      if (hasEntry && order.description.length > budget) {
        parts.push(chunk);
        chunk = top;
        prefix = section(index > 0);
        budget = limit - fixed - visibleLength(chunk + prefix);
      }
      const description = order.description ? '<i>' + escapeHtml(shorten(order.description, budget)) + '</i>' : '';
      chunk += prefix + anchor + separator + description + due;
      hasEntry = true;
    }
  }
  parts.push(chunk);
  return parts.map((part, index) => parts.length === 1 ? part :
    top + '\nЧастина ' + (index + 1) + '/' + parts.length + part.slice(top.length));
}
