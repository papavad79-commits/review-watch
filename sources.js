// Парсеры площадок. Каждый возвращает массив отзывов (новые сверху):
// { id, author, rating (1-5 или null), date (как на сайте), iso (точная дата, если есть), text, url }

const SHORT = (s, n = 4000) => (s || '').replace(/ /g, ' ').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim().slice(0, n);

async function settle(page, ms) {
  await page.waitForTimeout(ms);
}

// ---------- Google Карты ----------
async function google(page, url) {
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await settle(page, 4000);

  if (page.url().includes('consent.')) {
    const b = page.getByRole('button', { name: /Отклонить все|Reject all/i });
    if (await b.count()) {
      await b.first().click();
      await settle(page, 4000);
    }
  }

  const tab = page.getByRole('tab', { name: /Отзывы|Reviews/i });
  if (await tab.count()) {
    await tab.first().click();
    await settle(page, 3000);
  }

  // Сортировка «Сначала новые»
  let sorted = false;
  const sortBtn = page.locator('button[aria-label="Самые релевантные"], button[aria-label="Most relevant"], button[aria-label*="Сорт"], button[aria-label*="Sort"]');
  if (await sortBtn.count()) {
    await sortBtn.first().click();
    await settle(page, 1500);
    const newest = page.getByRole('menuitemradio', { name: /нов|Newest/i });
    if (await newest.count()) {
      await newest.first().click();
      await settle(page, 3500);
      sorted = true;
    }
  }

  // Раскрываем «Ещё»
  const more = page.locator('div[data-review-id] button[aria-expanded="false"][aria-label="Ещё"], div[data-review-id] button[aria-expanded="false"][aria-label="See more"]');
  const n = Math.min(await more.count(), 15);
  for (let i = 0; i < n; i++) {
    try { await more.nth(i).click({ timeout: 2000 }); } catch (e) {}
  }
  await settle(page, 500);

  const items = await page.$$eval('div[data-review-id][aria-label]', (els) =>
    els.map((el) => {
      const star = el.querySelector('[role="img"][aria-label]');
      const m = star ? (star.getAttribute('aria-label') || '').match(/(\d)/) : null;
      const date = el.querySelector('.rsqaWe, .xRkPPb');
      const text = el.querySelector('.wiI7pd');
      return {
        id: el.getAttribute('data-review-id'),
        author: el.getAttribute('aria-label'),
        rating: m ? Number(m[1]) : null,
        date: date ? date.innerText : '',
        text: text ? text.innerText : '',
      };
    })
  );
  const seen = new Set();
  const reviews = [];
  for (const r of items) {
    if (!r.id || seen.has(r.id)) continue;
    seen.add(r.id);
    reviews.push({ ...r, iso: null, text: SHORT(r.text), url });
  }
  return { reviews, sorted };
}

// ---------- Яндекс Карты ----------
function yandexReviewsUrl(url) {
  const u = new URL(url);
  let m = u.pathname.match(/\/org\/(?:[^/]+\/)?(\d+)/) || u.pathname.match(/\/profile\/(\d+)/);
  if (!m) return url;
  return `${u.origin}/maps/org/${m[1]}/reviews/`;
}

async function yandex(page, url) {
  const target = yandexReviewsUrl(url);
  let apiReviews = null;
  const onResp = async (res) => {
    if (!/fetchReviews/i.test(res.url())) return;
    try {
      const j = await res.json();
      const list = (j && j.data && j.data.reviews) || (j && j.reviews);
      if (Array.isArray(list)) apiReviews = list;
    } catch (e) {}
  };
  page.on('response', onResp);

  await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await settle(page, 4000);

  const captcha = /showcaptcha/i.test(page.url());
  let sorted = false;
  if (!captcha) {
    const rank = page.locator('.rating-ranking-view');
    if (await rank.count()) {
      await rank.first().click();
      await settle(page, 1200);
      const opt = page.getByText('По новизне', { exact: true });
      if (await opt.count()) {
        await opt.first().click();
        await settle(page, 3500);
        sorted = true;
      }
    }
  }
  page.off('response', onResp);

  let reviews = [];
  if (sorted && apiReviews) {
    reviews = apiReviews.map((r) => ({
      id: r.reviewId,
      author: (r.author && r.author.name) || '',
      rating: r.rating || null,
      date: '',
      iso: r.updatedTime || null,
      text: SHORT(r.text),
      url: target,
    }));
  } else {
    const items = await page.$$eval('.business-review-view', (els) =>
      els.map((el) => {
        const q = (s) => el.querySelector(s);
        const name = q('[itemprop="author"] [itemprop="name"]');
        const rv = q('meta[itemprop="ratingValue"]');
        const dp = q('meta[itemprop="datePublished"]');
        const tx = q('.spoiler-view__text-container, [itemprop="reviewBody"]');
        const d = q('.business-review-view__date span');
        return {
          author: name ? name.textContent : '',
          rating: rv ? Math.round(Number(rv.getAttribute('content'))) : null,
          iso: dp ? dp.getAttribute('content') : null,
          date: d ? d.textContent : '',
          text: tx ? tx.textContent : '',
        };
      })
    );
    reviews = items.map((r) => ({ ...r, id: `${r.author}|${r.iso}`, text: SHORT(r.text), url: target }));
  }
  let empty = false;
  if (!reviews.length && !captcha) {
    try {
      const body = await page.evaluate(() => document.body.innerText);
      empty = /отзывов пока нет|нет отзывов|будьте первым|станьте первым|0 отзывов/i.test(body) || !/\d+\s+отзыв/i.test(body);
    } catch (e) {}
  }
  return { reviews, sorted, captcha, empty, via: sorted && apiReviews ? 'api' : 'dom' };
}

// ---------- 2ГИС ----------
// Ловим ключ API со страницы и сам ответ с отзывами. Свой запрос (сортировка по дате)
// делаем ИЗНУТРИ страницы — так 2ГИС видит обычный браузер.
async function twogis(page, url) {
  let key = null;
  let branchUrl = null;
  let pageJson = null;
  const onResp = async (res) => {
    const u = res.url();
    if (!/public-api\.reviews\.2gis\.com/.test(u)) return;
    try {
      const k = new URL(u).searchParams.get('key');
      if (k && !key) key = k;
    } catch (e) {}
    if (/\/branches\/\d+\/reviews/.test(u)) {
      if (!branchUrl) branchUrl = u;
      try {
        const j = await res.json();
        if (j && Array.isArray(j.reviews) && !pageJson) pageJson = j;
      } catch (e) {}
    }
  };
  page.on('response', onResp);
  const m = url.match(/firm\/(\d+)/);
  const firmId = m ? m[1] : null;
  const u0 = new URL(url);
  const city = u0.pathname.split('/firm/')[0].replace(/\/search\/.*$/, '');
  const target = firmId ? `${u0.origin}${city}/firm/${firmId}/tab/reviews` : url;

  await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 60000 });
  for (let i = 0; i < 12 && !(key && pageJson); i++) await settle(page, 1000);
  const museum = page.url().includes('/museum');
  page.off('response', onResp);

  const map = (list) =>
    list.map((x) => ({
      id: String(x.id),
      author: (x.user && (x.user.name || x.user.first_name)) || '',
      rating: x.rating || null,
      date: '',
      iso: x.date_created || null,
      text: SHORT(x.text),
      url: target,
    }));

  const candidates = [];
  if (branchUrl) {
    const a = new URL(branchUrl);
    a.searchParams.set('sort_by', 'date_created');
    a.searchParams.set('limit', '20');
    candidates.push(a.toString());
  }
  if (key && firmId) {
    for (const v of ['3.0', '2.0']) {
      candidates.push(`https://public-api.reviews.2gis.com/${v}/branches/${firmId}/reviews?limit=20&sort_by=date_created&is_advertiser=false&rated=true&without_my_first_review=false&key=${key}&locale=ru_RU`);
    }
  }

  let error = '';
  for (const c of candidates) {
    try {
      const out = await page.evaluate(async (u) => {
        const r = await fetch(u, { credentials: 'omit' });
        let j = null;
        try { j = await r.json(); } catch (e) {}
        return { status: r.status, reviews: j && Array.isArray(j.reviews) ? j.reviews : null };
      }, c);
      if (out.reviews) {
        const reviews = map(out.reviews).sort((a, b) => String(b.iso || '').localeCompare(String(a.iso || '')));
        return { reviews, museum, via: 'api', target };
      }
      error = `API ответил ${out.status}`;
    } catch (e) {
      error = String(e.message || e).split('\n')[0];
    }
  }
  // Запасной путь: то, что страница загрузила сама (без сортировки по дате)
  if (pageJson) {
    const reviews = map(pageJson.reviews).sort((a, b) => String(b.iso || '').localeCompare(String(a.iso || '')));
    return { reviews, museum, via: 'page', target };
  }
  if (!key) error = error || 'не нашёл ключ API на странице 2ГИС';
  return { reviews: [], museum, error, target };
}

// ---------- otzovik.by (простой запрос, без браузера) ----------
async function otzovikBy(page, url) {
  const resp = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await settle(page, 1500);
  const html = await page.content();
  const r = { status: resp ? resp.status() : 0 };
  const reviews = [];
  const parts = html.split('<div class="wpd-comment-wrap');
  for (const p of parts.slice(1)) {
    if (!p.includes('wpd-cf-rating')) continue; // ответы без оценки пропускаем
    const id = (p.match(/id="comment-(\d+)"/) || [])[1];
    const author = ((p.match(/class="wpd-comment-author[^"]*">([\s\S]*?)<\/div>/) || [])[1] || '').replace(/<[^>]+>/g, '').trim();
    const dateTitle = (p.match(/class="wpd-comment-date" title="([^"]+)"/) || [])[1] || '';
    const rStart = p.indexOf('wpd-cf-rating');
    const rEnd = p.indexOf('commenttext', rStart);
    const ratingBlock = p.slice(rStart, rEnd > 0 ? rEnd : rStart + 3000);
    const rating = (ratingBlock.match(/wcf-active-star/g) || []).length || null;
    const textHtml = (p.match(/<div class="description">([\s\S]*?)<\/div>/) || [])[1] || '';
    const text = textHtml.replace(/<br\s*\/?>/g, '\n').replace(/<\/p>\s*<p>/g, '\n\n').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&amp;/g, '&');
    let iso = null;
    const dm = dateTitle.match(/(\d{2})\.(\d{2})\.(\d{4})\s+(\d{2}):(\d{2})/);
    if (dm) iso = `${dm[3]}-${dm[2]}-${dm[1]}T${dm[4]}:${dm[5]}:00+03:00`;
    if (id) reviews.push({ id, author, rating, date: dateTitle, iso, text: SHORT(text), url: `${url.split('#')[0]}#comment-${id}` });
  }
  reviews.sort((a, b) => (b.iso || '').localeCompare(a.iso || ''));
  return { reviews, status: r.status };
}

// ---------- sharh.commeta.uz ----------
async function sharh(page, url) {
  let list = null;
  let sample = '';
  let apiUrl = '';
  const onResp = async (res) => {
    const u = res.url();
    if (!/commeta\.uz\/review\/api\/.*front_office\/.*company=/i.test(u)) return;
    try {
      const j = await res.json();
      const arr = Array.isArray(j) ? j : j.results || j.data || j.items;
      if (Array.isArray(arr) && !list) {
        list = arr;
        apiUrl = u;
        sample = JSON.stringify(arr[0] || {}).slice(0, 1500);
      }
    } catch (e) {}
  };
  page.on('response', onResp);
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
  for (let i = 0; i < 20 && !list; i++) await settle(page, 1000);
  if (!list) {
    await page.mouse.wheel(0, 2500);
    for (let i = 0; i < 8 && !list; i++) await settle(page, 1000);
  }
  page.off('response', onResp);

  const pick = (o, keys) => { for (const k of keys) { const v = k.split('.').reduce((a, b) => (a == null ? a : a[b]), o); if (v != null && v !== '') return v; } return null; };
  const reviews = (list || []).map((it) => {
    const rating = pick(it, ['rating', 'score', 'stars', 'grade', 'mark', 'rate']);
    const fn = pick(it, ['user.full_name', 'user.name', 'author.full_name', 'author.name', 'user_name', 'full_name', 'name']);
    const ln = pick(it, ['user.first_name', 'author.first_name']);
    return {
      id: String(pick(it, ['id', 'uuid', 'pk']) || ''),
      author: String(fn || ln || ''),
      rating: rating != null ? Math.round(Number(rating)) : null,
      date: '',
      iso: pick(it, ['created_at', 'created', 'date', 'created_date', 'published_at']),
      text: SHORT(String(pick(it, ['text', 'comment', 'content', 'body', 'review', 'description']) || '')),
      url,
    };
  });
  reviews.sort((a, b) => String(b.iso || '').localeCompare(String(a.iso || '')));
  return { reviews, apiUrl: apiUrl.split('?')[0], sample };
}

module.exports = { sharh,  google, yandex, twogis, otzovikBy, yandexReviewsUrl, SHORT };
