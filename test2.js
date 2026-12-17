// Тест 2ГИС через API с ключом (без браузера).

const S = require('./sources.js');
const POINTS = require('./points.json').filter((p) => p.kind === '2gis');

const TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const CHAT = process.env.TELEGRAM_CHAT_ID;

async function sendText(text) {
  try {
    const r = await fetch(`https://api.telegram.org/bot${TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: CHAT, text: (text.toWellFormed ? text.toWellFormed() : text).slice(0, 4000), disable_web_page_preview: true }),
    });
    const j = await r.json();
    if (!j.ok) console.log(`Telegram: ${j.error_code} ${j.description}`);
  } catch (e) {
    console.log('Telegram: не отправилось');
  }
}

(async () => {
  const lines = [];
  for (const p of POINTS) {
    const t0 = Date.now();
    const res = await S.twogis(null, p.url);
    const sec = ((Date.now() - t0) / 1000).toFixed(1);
    if (res.reviews.length) {
      const r = res.reviews[0];
      lines.push(`✅ ${p.id} ${p.name}: ${res.reviews.length} шт., ${sec} сек\n   ⭐${r.rating} · ${(r.iso || '').slice(0, 10)} · ${r.author} · «${(r.text || '').slice(0, 70)}»`);
    } else if (res.empty) {
      lines.push(`✅ ${p.id} ${p.name}: отзывов нет, ${sec} сек`);
    } else {
      lines.push(`❌ ${p.id} ${p.name}: ${res.error}, ${sec} сек`);
    }
    console.log(lines[lines.length - 1].split('\n')[0].slice(0, 2) + ' ' + p.id);
  }
  await sendText(`🧪 Тест 2ГИС через API:\n\n${lines.join('\n')}`);
  console.log('Готово');
})();
