// Тест review-watch: открываем несколько точек, меряем время, ищем капчу,
// шлём в Telegram скриншот + файлы для разбора (HTML и перехваченные запросы).
// В логи GitHub (они публичные) ничего лишнего не пишем.

const { chromium } = require('playwright');

const TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const CHAT = process.env.TELEGRAM_CHAT_ID;

const TESTS = [
  {
    name: 'Google — Skillbox Алматы',
    kind: 'google',
    url: 'https://www.google.com/maps/place/Skillbox/@43.2296536,76.9302127,17z/data=!3m1!4b1!4m6!3m5!1s0x38836f848e66610b:0x8041577cdd022468!8m2!3d43.2296497!4d76.9327876!16s%2Fg%2F11s3qcpbl2?hl=ru',
  },
  {
    name: 'Яндекс — GeekBrains Алматы',
    kind: 'yandex',
    url: 'https://yandex.kz/maps/org/geekbrains/240368621808/reviews/',
  },
  {
    name: '2ГИС — Алматы',
    kind: '2gis',
    url: 'https://2gis.kz/almaty/firm/70000001061025711/tab/reviews',
  },
  {
    name: 'sharh.commeta.uz — Lerna',
    kind: 'simple',
    url: 'https://sharh.commeta.uz/ru/lerna',
  },
  {
    name: 'otzovik.by — Skillbox',
    kind: 'simple',
    url: 'https://otzovik.by/places/obrazovatelnaya-platforma-skillbox-by/',
  },
];

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// ---------- Telegram ----------
async function tg(method, form) {
  try {
    const r = await fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, { method: 'POST', body: form });
    const j = await r.json();
    if (!j.ok) console.log(`Telegram ${method}: ошибка ${j.error_code}`);
    return j;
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
  f.append('document', new Blob([content], { type: 'application/octet-stream' }), filename);
  return tg('sendDocument', f);
}

// ---------- Простой запрос без браузера ----------
async function plainFetch(url) {
  const t0 = Date.now();
  try {
    const r = await fetch(url, { headers: { 'User-Agent': UA, 'Accept-Language': 'ru-RU,ru;q=0.9' }, redirect: 'follow' });
    const body = await r.text();
    return {
      status: r.status,
      size: body.length,
      captcha: /captcha|не робот|cf-challenge|Just a moment/i.test(body),
      sec: ((Date.now() - t0) / 1000).toFixed(1),
    };
  } catch (e) {
    return { status: 'ошибка', size: 0, captcha: false, sec: ((Date.now() - t0) / 1000).toFixed(1) };
  }
}

// ---------- Браузер ----------
async function runTest(browser, t, idx) {
  const context = await browser.newContext({
    locale: 'ru-RU',
    timezoneId: 'Asia/Almaty',
    viewport: { width: 1280, height: 900 },
    userAgent: UA,
  });
  const page = await context.newPage();

  // Ловим запросы, похожие на отзывы: по ним потом сделаем быстрый парсер
  const captured = [];
  page.on('response', async (res) => {
    const u = res.url();
    if (!/review|ugc|otzyv|otziv|listugc|fetchReviews|feedback/i.test(u)) return;
    if (captured.length >= 20) return;
    let body = '';
    try {
      body = (await res.text()).slice(0, 200000);
    } catch (e) {}
    captured.push({ url: u, status: res.status(), body });
  });

  const t0 = Date.now();
  let error = '';
  try {
    await page.goto(t.url, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForTimeout(5000);

    // Google: окно согласия (выбираем «Отклонить все»)
    if (page.url().includes('consent.')) {
      const b = page.getByRole('button', { name: /Отклонить все|Reject all/i });
      if (await b.count()) {
        await b.first().click();
        await page.waitForTimeout(4000);
      }
    }

    if (t.kind === 'google') {
      const tab = page.getByRole('tab', { name: /Отзывы|Reviews/i });
      if (await tab.count()) {
        await tab.first().click();
        await page.waitForTimeout(5000);
      }
      const sortBtn = page.getByRole('button', { name: /Сортир|Sort/i });
      if (await sortBtn.count()) {
        await sortBtn.first().click();
        await page.waitForTimeout(1500);
        const newest = page.getByRole('menuitemradio', { name: /новые|Newest/i });
        if (await newest.count()) {
          await newest.first().click();
          await page.waitForTimeout(4000);
        }
      }
    } else {
      await page.waitForTimeout(4000);
    }
  } catch (e) {
    error = String(e.message || e).split('\n')[0].slice(0, 300);
  }
  const sec = ((Date.now() - t0) / 1000).toFixed(1);

  const finalUrl = page.url();
  let text = '';
  try {
    text = await page.evaluate(() => (document.body ? document.body.innerText : ''));
  } catch (e) {}
  const captcha =
    /showcaptcha|\/sorry\/|captcha/i.test(finalUrl) ||
    /не робот|Подтвердите, что запросы|unusual traffic|необычный трафик|Just a moment/i.test(text);

  let shot = null;
  try {
    shot = await page.screenshot();
  } catch (e) {}
  let html = '';
  try {
    html = await page.content();
  } catch (e) {}

  await context.close();
  return { sec, error, finalUrl, captcha, text, shot, html, captured };
}

(async () => {
  if (!TOKEN || !CHAT) {
    console.log('Нет секретов TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID');
    process.exit(1);
  }
  const start = Date.now();
  await sendText(`🧪 Тест review-watch: проверяю ${TESTS.length} точки. Придёт много сообщений, это нормально.`);

  const browser = await chromium.launch();
  const summary = [];

  for (let i = 0; i < TESTS.length; i++) {
    const t = TESTS[i];
    console.log(`Точка ${i + 1}/${TESTS.length}`);

    const plain = t.kind === 'simple' || t.kind === '2gis' ? await plainFetch(t.url) : null;
    const r = await runTest(browser, t, i);

    const status = r.error ? '❌ ошибка' : r.captcha ? '⚠️ капча' : '✅ открылось';
    let msg =
      `${i + 1}. ${t.name}\n` +
      `${status}, браузер: ${r.sec} сек\n` +
      `Перехвачено запросов с отзывами: ${r.captured.length}\n`;
    if (plain) msg += `Без браузера: код ${plain.status}, ${plain.size} символов, ${plain.sec} сек${plain.captcha ? ', ⚠️ похоже на капчу' : ''}\n`;
    if (r.error) msg += `Ошибка: ${r.error}\n`;
    msg += `Итоговый адрес: ${r.finalUrl.slice(0, 300)}`;
    await sendText(msg);

    if (r.shot) await sendPhoto(r.shot, `${i + 1}. ${t.name}`);
    const dump = JSON.stringify({ name: t.name, url: t.url, finalUrl: r.finalUrl, text: r.text.slice(0, 30000), captured: r.captured }, null, 1);
    await sendDoc(dump, `${i + 1}_${t.kind}_data.json`, `${i + 1}. данные для разбора`);
    if (r.html) await sendDoc(r.html, `${i + 1}_${t.kind}_page.html`, `${i + 1}. HTML страницы`);

    summary.push(`${i + 1}. ${t.name}: ${status}, ${r.sec} сек`);
  }

  await browser.close();
  const total = ((Date.now() - start) / 1000).toFixed(0);
  await sendText(`🧪 Тест закончен за ${total} сек.\n\n${summary.join('\n')}`);
  console.log('Готово');
})();
