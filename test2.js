// Разведка 2ГИС: что видит бот и какие запросы делает страница.

const { chromium } = require('playwright');

const TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const CHAT = process.env.TELEGRAM_CHAT_ID;
const TOPIC = (process.env.TELEGRAM_TOPIC_ID || '').trim();

async function tg(method, form) {
  try {
    if (TOPIC) form.append('message_thread_id', TOPIC);
    const r = await fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, { method: 'POST', body: form });
    const j = await r.json();
    if (!j.ok) console.log(`Telegram ${method}: ${j.error_code} ${j.description}`);
  } catch (e) {
    console.log(`Telegram ${method}: не отправилось`);
  }
}
function sendText(text) {
  const f = new FormData();
  f.append('chat_id', CHAT);
  f.append('text', (text.toWellFormed ? text.toWellFormed() : text).slice(0, 4000));
  f.append('disable_web_page_preview', 'true');
  return tg('sendMessage', f);
}
function sendPhoto(buf, caption) {
  const f = new FormData();
  f.append('chat_id', CHAT);
  f.append('caption', caption.slice(0, 1000));
  f.append('photo', new Blob([buf], { type: 'image/png' }), 'screen.png');
  return tg('sendPhoto', f);
}
function sendDoc(content, filename, caption) {
  const f = new FormData();
  f.append('chat_id', CHAT);
  f.append('caption', caption.slice(0, 1000));
  f.append('document', new Blob([content], { type: 'application/octet-stream' }), filename);
  return tg('sendDocument', f);
}

(async () => {
  const browser = await chromium.launch();
  const UA = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${browser.version()} Safari/537.36`;
  const ctx = await browser.newContext({ locale: 'ru-RU', timezoneId: 'Asia/Almaty', viewport: { width: 1280, height: 900 }, userAgent: UA });
  const page = await ctx.newPage();

  const reqs = [];
  page.on('response', async (res) => {
    const u = res.url();
    if (/\.(png|jpe?g|webp|svg|woff2?|css|ico)(\?|$)/i.test(u)) return;
    let body = '';
    if (/review|feedback|otzyv|api/i.test(u)) {
      try { body = (await res.text()).slice(0, 3000); } catch (e) {}
    }
    reqs.push({ status: res.status(), url: u.replace(/key=[^&]+/, 'key=…'), body });
  });

  const target = 'https://2gis.kz/almaty/firm/70000001082801366/tab/reviews';
  try {
    await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForTimeout(8000);
    await page.mouse.wheel(0, 2000);
    await page.waitForTimeout(4000);
  } catch (e) {
    await sendText(`2ГИС: ошибка загрузки: ${String(e.message || e).slice(0, 300)}`);
  }

  let text = '';
  try { text = await page.evaluate(() => document.body.innerText); } catch (e) {}
  const hosts = [...new Set(reqs.map((r) => { try { return new URL(r.url).host; } catch (e) { return '?'; } }))];
  const reviewReqs = reqs.filter((r) => /review|feedback|otzyv/i.test(r.url));

  await sendText(
    `🔎 Разведка 2ГИС\nИтоговый адрес: ${page.url()}\nЗаголовок: ${await page.title()}\n\nХосты (${hosts.length}):\n${hosts.join('\n')}\n\nЗапросы про отзывы (${reviewReqs.length}):\n${reviewReqs.map((r) => `${r.status} ${r.url.slice(0, 200)}`).join('\n') || 'нет'}\n\nТекст страницы:\n${text.slice(0, 800)}`
  );
  try { await sendPhoto(await page.screenshot(), '2ГИС глазами бота'); } catch (e) {}
  await sendDoc(JSON.stringify({ finalUrl: page.url(), text: text.slice(0, 20000), reqs }, null, 1), '2gis_recon.json', '2ГИС: данные для разбора');

  await browser.close();
  console.log('Готово');
})();
