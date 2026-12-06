const allowedUpdates = ['message', 'edited_message', 'message_reaction'];
const [action] = process.argv.slice(2);
const {
  TELEGRAM_BOT_TOKEN: token, TELEGRAM_WEBHOOK_SECRET: secret,
  DTF_BOT_USERNAME: expectedBot, DTF_WORKER_URL: workerUrl,
} = process.env;

async function telegram(method, body = {}) {
  let response;
  try {
    response = await fetch('https://api.telegram.org/bot' + token + '/' + method, {
      method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new Error('Від Telegram не отримано відповіді для ' + method + '.');
  }
  const result = await response.json().catch(() => null);
  if (!response.ok || result?.ok !== true) {
    throw new Error('Telegram відхилив ' + method + ' (HTTP ' + response.status + ').');
  }
  return result.result;
}

function webhookUrl() {
  let url;
  try {
    url = new URL(workerUrl);
  } catch {
    throw new Error('Вкажіть DTF_WORKER_URL з адресою вашого Report Worker.');
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash ||
    !['/', '/webhook'].includes(url.pathname)) {
    throw new Error('DTF_WORKER_URL має бути HTTPS-адресою Report Worker або його шляху /webhook.');
  }
  return url.origin + '/webhook';
}

async function main() {
  if (!['ids', 'commands', 'activate', 'info'].includes(action)) {
    throw new Error('Доступні дії: ids, commands, activate, info.');
  }
  if (!token || !expectedBot) throw new Error('Укажіть TELEGRAM_BOT_TOKEN та DTF_BOT_USERNAME.');
  const bot = await telegram('getMe');
  if (bot.username?.toLowerCase() !== expectedBot.replace(/^@/, '').toLowerCase()) {
    throw new Error('Токен належить іншому боту. Перевірте дані від BotFather.');
  }

  if (action === 'commands') {
    await telegram('setMyCommands', {commands: [
      {command: 'report', description: 'Опублікувати звіт про незавершені замовлення'},
      {command: 'status', description: 'Показати стан і діагностику бота'},
    ]});
    console.log('Команди зареєстровано.');
    return;
  }

  const info = await telegram('getWebhookInfo');
  if (action === 'info') {
    const expected = workerUrl ? webhookUrl() : undefined;
    const match = expected && info.url === expected;
    const accepted = Array.isArray(info.allowed_updates) && info.allowed_updates.length === allowedUpdates.length &&
      allowedUpdates.every(update => info.allowed_updates.includes(update));
    console.log('Webhook:', !info.url ? 'відсутній' : expected && !match ? 'вказує на інший endpoint' : 'налаштований');
    console.log('Дозволені типи оновлень збігаються:', accepted ? 'так' : 'ні');
    console.log('Оновлень у черзі Telegram:', info.pending_update_count);
    if (info.last_error_date) console.log('Час останньої помилки доставки:', new Date(info.last_error_date * 1000).toISOString());
    if (!info.url || (expected && !match) || !accepted) process.exitCode = 1;
    return;
  }

  if (info.url) throw new Error('Webhook уже налаштовано. Перевірте його дією info.');
  if (action === 'ids') {
    const updates = await telegram('getUpdates', {allowed_updates: ['message']});
    const variables = new Map([
      ['DTF_REPORT_SOURCE', 'SOURCE_CHAT_ID'], ['DTF_REPORT_DEST', 'REPORT_CHAT_ID'],
      ['DTF_REPORT_OPERATOR', 'REACTION_USER_ID'],
    ]);
    const results = new Map();
    for (const {message} of updates) {
      const label = variables.get(message?.text?.trim());
      const id = label === 'REACTION_USER_ID'
        ? message?.chat.type === 'private' ? message.from?.id : undefined
        : message?.chat.type === 'group' || message?.chat.type === 'supergroup' ? message.chat.id : undefined;
      if (label && Number.isSafeInteger(id)) results.set(label, id);
    }
    for (const [label, id] of results) console.log(label + '=' + id);
    if (results.size !== variables.size) {
      throw new Error('Деякі ідентифікатори ще відсутні. Надішліть усі три мітки з README та повторіть ids.');
    }
    return;
  }

  if (!/^[A-Za-z0-9_-]{1,256}$/.test(secret ?? '') || secret === 'REPLACE_ME') {
    throw new Error('Задайте згенерований TELEGRAM_WEBHOOK_SECRET.');
  }
  await telegram('setWebhook', {
    url: webhookUrl(), secret_token: secret, drop_pending_updates: true, allowed_updates: allowedUpdates,
  });
  console.log('Webhook активовано. Перевірте конфігурацію дією info.');
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
