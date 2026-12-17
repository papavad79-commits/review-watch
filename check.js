// review-watch: проверка отзывов и отправка в Telegram.
// Режимы (переменная MODE):
//   auto   — по расписанию (Cloudflare, 9:00 и 15:00 МСК): все площадки
//   all    — все площадки сразу (как auto, но без учёта часа)
//   today  — ручная проверка: все отзывы за сегодня (МСК) + новые как обычно
//   sample — только посмотреть: по каждой точке самый свежий отзыв, в базу ничего не пишем

const { chromium } = require('playwright');
const S = require('./sources.js');
const POINTS = require('./points.json');

const TOKEN = process.env.TELEGRAM_BOT_TOKEN;
let CHAT = process.env.TELEGRAM_CHAT_ID;
const TOPIC = (process.env.TELEGRAM_TOPIC_ID || '').trim(); // номер темы в группе; пусто = General
const SB_URL = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
const SB_KEY = process.env.SUPABASE_KEY;
const MODE = (process.env.MODE || 'auto').trim().toLowerCase();

const MAPS = new Set(['google', 'yandex']);
const SOURCE_NAME = { google: 'Google Карты', yandex: 'Яндекс Карты', '2gis': '2ГИС', otzovik: 'otzovik.by', sharh: 'sharh.uz' };
const RECENT_DAYS = 14; // «новыми» считаем только отзывы не старше 14 дней
const MAX_SEND = 40; // максимум сообщений об отзывах за один запуск

// ---------- время МСК ----------
function mskParts(d = new Date()) {
  const f = new Intl.DateTimeFormat('ru-RU', { timeZone: 'Europe/Moscow', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
  const o = Object.fromEntries(f.formatToParts(d).map((p) => [p.type, p.value]));
  return { date: `${o.year}-${o.month}-${o.day}`, hour: Number(o.hour), text: `${o.day}.${o.month}.${o.year} ${o.hour}:${o.minute}` };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const esc = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const wellFormed = (s) => (typeof s.toWellFormed === 'function' ? s.toWellFormed() : s);

// ---------- Telegram ----------
let lastSend = 0;
async function tgSend(html) {
  const wait = 3100 - (Date.now() - lastSend); // не чаще 20 сообщений в минуту в группу
  if (wait > 0) await sleep(wait);
  lastSend = Date.now();
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const r = await fetch(`https://api.telegram.org/bot${TOKEN}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: CHAT, ...(TOPIC ? { message_thread_id: Number(TOPIC) } : {}), text: wellFormed(html).slice(0, 4000), parse_mode: 'HTML', disable_web_page_preview: true }),
      });
      const j = await r.json();
      if (j.ok) return true;
      const p = j.parameters || {};
      if (p.migrate_to_chat_id) {
        console.log('Группа стала супергруппой, новый ID получен. Обнови секрет TELEGRAM_CHAT_ID.');
        CHAT = String(p.migrate_to_chat_id);
        continue;
      }
      if (p.retry_after) {
        await sleep((p.retry_after + 1) * 1000);
        continue;
      }
      console.log(`Telegram: ошибка ${j.error_code}: ${j.description}`);
      return false;
    } catch (e) {
      console.log('Telegram: не отправилось, повтор');
      await sleep(2000);
    }
  }
  return false;
}

// ---------- Supabase ----------
async function sb(path, opts = {}) {
  const r = await fetch(`${SB_URL}/rest/v1/${path}`, {
    ...opts,
    headers: { apikey: SB_KEY, 'Content-Type': 'application/json', ...(opts.headers || {}) },
  });
  if (!r.ok) throw new Error(`Supabase ${r.status}: ${(await r.text()).slice(0, 200)}`);
  const t = await r.text();
  return t ? JSON.parse(t) : null;
}
async function loadSeen() {
  const ids = new Set();
  for (let off = 0; ; off += 1000) {
    const rows = await sb(`reviews?select=id&order=id&offset=${off}&limit=1000`);
    rows.forEach((x) => ids.add(x.id));
    if (rows.length < 1000) break;
  }
  return ids;
}
async function loadMeta() {
  const rows = await sb('meta?select=key,value');
  return Object.fromEntries(rows.map((x) => [x.key, x.value]));
}
async function saveReviews(rows) {
  for (let i = 0; i < rows.length; i += 200) {
    await sb('reviews', { method: 'POST', headers: { Prefer: 'resolution=ignore-duplicates,return=minimal' }, body: JSON.stringify(rows.slice(i, i + 200)) });
  }
}
async function setMeta(key, value) {
  await sb('meta', { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=minimal' }, body: JSON.stringify([{ key, value: String(value) }]) });
}

// ---------- даты ----------
function isRecent(r) {
  if (r.iso) {
    const t = Date.parse(r.iso);
    if (!isNaN(t)) return Date.now() - t < RECENT_DAYS * 86400000;
  }
  const d = (r.date || '').toLowerCase();
  if (!d) return true;
  if (/месяц|год|лет|month|year/.test(d)) return false;
  return /секунд|минут|час|день|дня|дней|недел|только что|сегодня|вчера|second|minute|hour|day|week/.test(d);
}
function isToday(r, today) {
  if (r.iso) {
    const t = Date.parse(r.iso);
    if (!isNaN(t)) return mskParts(new Date(t)).date === today;
  }
  return /секунд|минут|час|только что|сегодня|second|minute|hour/.test((r.date || '').toLowerCase());
}
function showDate(r) {
  if (r.iso) {
    const t = Date.parse(r.iso);
    if (!isNaN(t)) return mskParts(new Date(t)).text.slice(0, 10);
  }
  return r.date || '';
}

// ---------- сообщение об отзыве ----------
function formatReview(point, r, note) {
  const rating = r.rating ? Math.max(1, Math.min(5, r.rating)) : null;
  const bad = rating !== null && rating <= 3;
  const mark = rating === null ? '⚪' : bad ? '🔴' : '🟢';
  const stars = rating === null ? 'без оценки' : `${'⭐'.repeat(rating)}${'☆'.repeat(5 - rating)} ${rating}/5`;
  let text = (r.text || '').trim();
  if (text.length > 900) text = text.slice(0, 900) + '…';
  return [
    `${mark} ${stars}${note ? `  <i>${esc(note)}</i>` : ''}`,
    `<b>${esc(point.name)}</b> · ${esc(SOURCE_NAME[point.kind] || point.kind)}`,
    `👤 ${esc(r.author || 'Без имени')} · ${esc(showDate(r))}`,
    text ? `\n«${esc(text)}»` : '\n<i>(без текста)</i>',
    `\n🔗 <a href="${esc(r.url || point.url)}">Открыть отзывы</a>`,
  ].join('\n');
}

// ---------- проверка одной точки ----------
async function checkPoint(browser, UA, point) {
  const ctx = await browser.newContext({ locale: 'ru-RU', timezoneId: 'Europe/Moscow', viewport: { width: 1280, height: 900 }, userAgent: UA });
  const page = await ctx.newPage();
  const t0 = Date.now();
  try {
    let res;
    if (point.kind === 'google') res = await S.google(page, point.url);
    else if (point.kind === 'yandex') res = await S.yandex(page, point.url);
    else if (point.kind === '2gis') res = await S.twogis(page, point.url);
    else if (point.kind === 'otzovik') res = await S.otzovikBy(page, point.url);
    else if (point.kind === 'sharh') res = await S.sharh(page, point.url);
    else throw new Error('неизвестная площадка');
    if (res.captcha) throw new Error('капча');
    if (res.museum) throw new Error('2ГИС показал заглушку «браузер устарел»');
    if (!res.reviews.length && !res.empty) throw new Error(res.error ? `не нашёл отзывов (${res.error})` : 'не нашёл ни одного отзыва');
    return { ok: true, reviews: res.reviews, sec: (Date.now() - t0) / 1000 };
  } catch (e) {
    return { ok: false, error: String(e.message || e).split('\n')[0].slice(0, 200), sec: (Date.now() - t0) / 1000 };
  } finally {
    await ctx.close();
  }
}

// ---------- главный запуск ----------
(async () => {
  if (!TOKEN || !CHAT || !SB_URL || !SB_KEY) {
    console.log('Не хватает секретов: TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID, SUPABASE_URL, SUPABASE_KEY');
    process.exit(1);
  }
  const now = mskParts();
  const manual = MODE !== 'auto';
  const withMaps = true; // с 14.12.2026: 2 проверки в день (9:00 и 15:00 МСК), каждый раз все площадки
  const points = POINTS.filter((p) => withMaps || !MAPS.has(p.kind));
  console.log(`Режим ${MODE}, ${now.text} МСК, точек: ${points.length}`);

  if (MODE === 'today') await tgSend(`🔎 Ручная проверка запущена. Проверяю ${points.length} точек, это займёт несколько минут.`);

  let seen = new Set();
  let meta = {};
  if (MODE !== 'sample') {
    seen = await loadSeen();
    meta = await loadMeta();
  }

  const browser = await chromium.launch();
  const UA = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${browser.version()} Safari/537.36`;

  const toSend = []; // { point, review, note }
  const todayList = [];
  const failed = [];
  const sampleLines = [];
  let baselined = 0;
  let baselineReviews = 0;
  let okCount = 0;

  for (const point of points) {
    let res = await checkPoint(browser, UA, point);
    if (!res.ok) {
      await sleep(15000); // одна повторная попытка — сайты иногда грузятся медленно
      res = await checkPoint(browser, UA, point);
    }
    console.log(`${point.id} ${point.kind}: ${res.ok ? `${res.reviews.length} шт.` : `ошибка — ${res.error}`}, ${res.sec.toFixed(1)} сек`);

    if (MODE === 'sample') {
      if (res.ok) {
        const r = res.reviews[0] || { rating: '-', date: '', author: 'отзывов пока нет', text: '' };
        sampleLines.push(`✅ <b>${esc(point.id)} ${esc(point.name)}</b> · ${esc(SOURCE_NAME[point.kind])}: ${res.reviews.length} шт.\n   ⭐${r.rating ?? '?'} · ${esc(showDate(r))} · ${esc(r.author)} · «${esc((r.text || '').slice(0, 80).replace(/\n/g, ' '))}»`);
      } else {
        sampleLines.push(`❌ <b>${esc(point.id)} ${esc(point.name)}</b> · ${esc(SOURCE_NAME[point.kind])}: ${esc(res.error)}`);
      }
      continue;
    }

    const failKey = `fail:${point.id}`;
    if (!res.ok) {
      const n = Number(meta[failKey] || 0) + 1;
      await setMeta(failKey, n);
      failed.push({ point, error: res.error, n });
      continue;
    }
    okCount++;
    if (meta[failKey] && meta[failKey] !== '0') await setMeta(failKey, 0);

    const rows = [];
    const firstTime = !meta[`baseline:${point.id}`];
    for (const r of res.reviews) {
      const key = `${point.id}:${r.id}`;
      const already = seen.has(key);
      if (MODE === 'today' && isToday(r, now.date)) todayList.push({ point, review: r, note: already ? 'уже присылал' : '' });
      if (already) continue;
      seen.add(key);
      rows.push({ id: key, source: point.kind, place: point.name, rating: r.rating, author: r.author, text: r.text, review_date: r.iso || r.date || null, url: r.url || point.url });
      if (!firstTime && isRecent(r)) toSend.push({ point, review: r, note: '' });
    }
    if (rows.length) await saveReviews(rows);
    if (firstTime) {
      await setMeta(`baseline:${point.id}`, now.text);
      baselined++;
      baselineReviews += rows.length;
    }
  }
  await browser.close();

  // ---- sample: только отчёт ----
  if (MODE === 'sample') {
    let chunk = `🧪 Пробный проход (${now.text} МСК), в базу ничего не записано:\n\n`;
    for (const line of sampleLines) {
      if ((chunk + line).length > 3800) {
        await tgSend(chunk);
        chunk = '';
      }
      chunk += line + '\n';
    }
    if (chunk.trim()) await tgSend(chunk);
    return;
  }

  // ---- новые отзывы ----
  const inToday = new Set(todayList.map((x) => `${x.point.id}:${x.review.id}`));
  let sent = 0;
  for (const x of toSend) {
    if (MODE === 'today' && inToday.has(`${x.point.id}:${x.review.id}`)) continue; // покажем в блоке «за сегодня»
    if (sent >= MAX_SEND) break;
    if (await tgSend(formatReview(x.point, x.review, '🆕 новый'))) sent++;
  }
  if (toSend.length > MAX_SEND) await tgSend(`… и ещё ${toSend.length - MAX_SEND} новых отзывов не влезли в этот раз. Они сохранены в базе.`);

  // ---- ручная проверка: отзывы за сегодня ----
  if (MODE === 'today') {
    if (!todayList.length) {
      await tgSend('✅ Сегодня отзывов нет.');
    } else {
      await tgSend(`📋 Отзывы за сегодня: ${todayList.length}`);
      for (const x of todayList.slice(0, MAX_SEND)) await tgSend(formatReview(x.point, x.review, x.note || '🆕 новый'));
    }
  }

  // ---- проблемы с точками ----
  const alerts = failed.filter((f) => (manual ? true : f.n === 3 || f.n % 12 === 0));
  if (alerts.length) {
    const lines = alerts.map((f) => `• ${esc(f.point.name)} · ${esc(SOURCE_NAME[f.point.kind])}: ${esc(f.error)}${f.n > 1 ? ` (подряд: ${f.n})` : ''}`);
    await tgSend(`⚠️ Не получилось проверить:\n${lines.join('\n')}`);
  }

  // ---- итог для ручных запусков и первого прохода ----
  if (baselined) {
    await tgSend(`📥 Запомнил текущие отзывы: ${baselineReviews} шт. по ${baselined} точкам. Старые присылать не буду, дальше — только новые.`);
  }
  // После автопроверки — короткий отчёт, если новых отзывов нет
  if (MODE === 'auto' && toSend.length === 0 && !baselined) {
    const fails = failed.length ? `\n\n⚠️ Не удалось проверить (${failed.length}): ${failed.map((f) => `${esc(f.point.name)} · ${esc(SOURCE_NAME[f.point.kind])}`).join('; ')}.` : '';
    await tgSend(`✅ ${now.text.slice(11)} — новых отзывов нет. Я работаю, честно, просто нет новых отзывов, проверил ${okCount} из ${points.length} точек 👀${fails}`);
  }
  if (manual) {
    await tgSend(`✔️ Проверка завершена (${mskParts().text} МСК): точек ${points.length}, успешно ${okCount}, с ошибкой ${failed.length}, новых отзывов ${toSend.length}.`);
  }
  console.log('Готово');
})().catch(async (e) => {
  console.log('Сбой:', String(e.message || e).slice(0, 300));
  try { await tgSend(`❌ Сбой проверки отзывов: ${esc(String(e.message || e).slice(0, 300))}`); } catch (e2) {}
  process.exit(1);
});
