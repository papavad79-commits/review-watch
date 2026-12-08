// Тест 3: проверяем парсеры — что реально достаём с каждой площадки.

const { chromium } = require('playwright');
const S = require('./sources.js');

const TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const CHAT = process.env.TELEGRAM_CHAT_ID;

async function tg(method, form) {
  try {
    const r = await fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, { method: 'POST', body: form });
    const j = await r.json();
    if (!j.ok) console.log(`Telegram ${method}: ошибка ${j.error_code}`);
  } catch (e) {
    console.log(`Telegram ${method}: не отправилось`);
  }
}
function sendText(text) {
  const f = new FormData();
  f.append('chat_id', CHAT);
  f.append('text', text.slice(0, 4000));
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
  f.append('document', new Blob([content]), filename);
  return tg('sendDocument', f);
}

function show(list) {
  return list
    .slice(0, 3)
    .map((r) => `⭐${r.rating ?? '?'} | ${r.iso ? r.iso.slice(0, 10) : r.date} | ${r.author}\n   ${(r.text || '').slice(0, 90).replace(/\n/g, ' ')}`)
    .join('\n');
}

(async () => {
  const start = Date.now();
  await sendText('🧪 Тест 3: проверяю, как бот достаёт отзывы.');

  const browser = await chromium.launch();
  const UA = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${browser.version()} Safari/537.36`;
  const newPage = async () => {
    const ctx = await browser.newContext({ locale: 'ru-RU', timezoneId: 'Asia/Almaty', viewport: { width: 1280, height: 900 }, userAgent: UA });
    return { ctx, page: await ctx.newPage() };
  };
  const summary = [];

  async function run(name, fn) {
    const t0 = Date.now();
    const { ctx, page } = await newPage();
    let msg = '';
    try {
      const res = await fn(page);
      const sec = ((Date.now() - t0) / 1000).toFixed(1);
      const extra = Object.entries(res)
        .filter(([k]) => k !== 'reviews')
        .map(([k, v]) => `${k}: ${typeof v === 'string' ? v.slice(0, 1500) : v}`)
        .join('\n');
      msg = `${name}\n${sec} сек, найдено отзывов: ${res.reviews.length}\n${extra}\n\nПервые 3:\n${show(res.reviews)}`;
      summary.push(`${res.reviews.length ? '✅' : '❌'} ${name}: ${res.reviews.length} шт., ${sec} сек`);
      if (!res.reviews.length) {
        try { await sendPhoto(await page.screenshot(), name); } catch (e) {}
      }
    } catch (e) {
      msg = `${name}\n❌ ошибка: ${String(e.message || e).split('\n')[0].slice(0, 300)}`;
      summary.push(`❌ ${name}: ошибка`);
      try { await sendPhoto(await page.screenshot(), name); } catch (e2) {}
    }
    await sendText(msg);
    await ctx.close();
  }

  await run('Google — Skillbox Алматы', (p) =>
    S.google(p, 'https://www.google.com/maps/place/Skillbox/@43.2296536,76.9302127,17z/data=!3m1!4b1!4m6!3m5!1s0x38836f848e66610b:0x8041577cdd022468!8m2!3d43.2296497!4d76.9327876!16s%2Fg%2F11s3qcpbl2?hl=ru')
  );
  await run('Яндекс — GeekBrains Алматы', (p) => S.yandex(p, 'https://yandex.kz/maps/org/geekbrains/240368621808/reviews/'));
  await run('Яндекс (ссылка-профиль) — yandex.uz/profile/37916313145', (p) => S.yandex(p, 'https://yandex.uz/profile/37916313145'));
  await run('2ГИС — Алматы', (p) => S.twogis(p, 'https://2gis.kz/almaty/firm/70000001061025711/tab/reviews'));
  await run('otzovik.by — Skillbox', (p) => S.otzovikBy(p, 'https://otzovik.by/places/obrazovatelnaya-platforma-skillbox-by/'));
  await run('sharh.commeta.uz — Lerna', (p) => S.sharh(p, 'https://sharh.commeta.uz/ru/lerna'));

  await browser.close();
  const total = ((Date.now() - start) / 1000).toFixed(0);
  await sendText(`🧪 Тест 3 закончен за ${total} сек.\n\n${summary.join('\n')}`);
  console.log('Готово');
})();
