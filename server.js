const express = require('express');
const cheerio = require('cheerio');
const crypto = require('crypto');
const path = require('path');

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const ATUS_URL = 'https://atus.konya.bel.tr/atus/bakiye-sorgula';
const USER_AGENT =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';

// Oturumları bellekte tutar (10 dakika sonra otomatik temizlenir)
const sessions = new Map();

function mergeCookies(existingCookieStr, setCookieHeaders) {
  const map = new Map();
  if (existingCookieStr) {
    existingCookieStr.split(';').forEach((c) => {
      const idx = c.indexOf('=');
      if (idx > 0) map.set(c.slice(0, idx).trim(), c.slice(idx + 1).trim());
    });
  }
  if (Array.isArray(setCookieHeaders)) {
    setCookieHeaders.forEach((h) => {
      const pair = h.split(';')[0];
      const idx = pair.indexOf('=');
      if (idx > 0) map.set(pair.slice(0, idx).trim(), pair.slice(idx + 1).trim());
    });
  }
  return Array.from(map.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

function getSetCookies(res) {
  if (typeof res.headers.getSetCookie === 'function') {
    return res.headers.getSetCookie();
  }
  const raw = res.headers.get('set-cookie');
  return raw ? [raw] : [];
}

// 1. Yeni oturum + CSRF Token + Captcha Resmi al
app.get('/api/init', async (req, res) => {
  try {
    const pageRes = await fetch(ATUS_URL, {
      headers: {
        'User-Agent': USER_AGENT,
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'tr-TR,tr;q=0.9'
      }
    });

    const cookie = mergeCookies('', getSetCookies(pageRes));
    const html = await pageRes.text();
    const $ = cheerio.load(html);

    const csrfToken = $('input[name="ATUS_ANC5RFA"]').first().val() || '';
    const captchaSrc = $('img[src*="captcha"]').first().attr('src');

    if (!captchaSrc) {
      return res.status(502).json({ error: 'Doğrulama kodu resmi alınamadı.' });
    }

    const captchaUrl = captchaSrc.startsWith('http')
      ? captchaSrc
      : `https://atus.konya.bel.tr${captchaSrc.startsWith('/') ? '' : '/'}${captchaSrc}`;

    const imgRes = await fetch(captchaUrl, {
      headers: {
        'User-Agent': USER_AGENT,
        'Cookie': cookie,
        'Referer': ATUS_URL
      }
    });

    const updatedCookie = mergeCookies(cookie, getSetCookies(imgRes));
    const imgBuffer = Buffer.from(await imgRes.arrayBuffer());
    const contentType = imgRes.headers.get('content-type') || 'image/jpeg';
    const captchaBase64 = `data:${contentType};base64,${imgBuffer.toString('base64')}`;

    const sessionId = crypto.randomUUID();
    sessions.set(sessionId, {
      cookie: updatedCookie,
      csrfToken,
      createdAt: Date.now()
    });

    // Eski oturumları temizle
    const now = Date.now();
    for (const [id, data] of sessions.entries()) {
      if (now - data.createdAt > 10 * 60 * 1000) sessions.delete(id);
    }

    res.json({ sessionId, captchaBase64 });
  } catch (err) {
    res.status(500).json({ error: 'ATUS sunucusuna bağlanılamadı: ' + err.message });
  }
});

// 2. Gerçek bakiye sorgula
app.post('/api/query', async (req, res) => {
  try {
    const { sessionId, mode, kartNo, tckimlik, startDate, captcha } = req.body;
    const session = sessions.get(sessionId);

    if (!session) {
      return res.status(400).json({
        error: 'Oturum süresi doldu. Lütfen doğrulama kodunu yenileyin.',
        expired: true
      });
    }

    const params = new URLSearchParams();
    if (session.csrfToken) {
      params.append('ATUS_ANC5RFA', session.csrfToken);
    }

    if (mode === 'tc') {
      params.append('tckimlik', (tckimlik || '').trim());
      params.append('startDate', (startDate || '').trim());
      params.append('captchaTc', (captcha || '').trim());
    } else {
      params.append('kartNo', (kartNo || '').trim());
      params.append('captchaKn', (captcha || '').trim());
    }

    const postRes = await fetch(ATUS_URL, {
      method: 'POST',
      headers: {
        'User-Agent': USER_AGENT,
        'Content-Type': 'application/x-www-form-urlencoded',
        'Cookie': session.cookie,
        'Origin': 'https://atus.konya.bel.tr',
        'Referer': ATUS_URL
      },
      body: params.toString()
    });

    const html = await postRes.text();
    const $ = cheerio.load(html);

    // Yeni CSRF token varsa güncelle
    const nextToken = $('input[name="ATUS_ANC5RFA"]').first().val();
    if (nextToken) session.csrfToken = nextToken;
    session.cookie = mergeCookies(session.cookie, getSetCookies(postRes));

    // Hata mesajlarını kontrol et
    const alertText = $('.alert, .alert-danger, .alert-warning, .text-danger')
      .map((_, el) => $(el).text().replace(/\s+/g, ' ').trim())
      .get()
      .filter(Boolean)
      .join(' ');

    // Sonuç tablosunu/alanını çıkar
    const rows = [];
    $('table tr').each((_, tr) => {
      const cells = $(tr)
        .find('th, td')
        .map((__, cell) => $(cell).text().replace(/\s+/g, ' ').trim())
        .get()
        .filter(Boolean);
      if (cells.length >= 2) {
        rows.push({ label: cells[0], value: cells.slice(1).join(' ') });
      }
    });

    // Bakiye tutarını yakalamaya çalış
    const bodyText = $('main, .content, .container, body').first().text().replace(/\s+/g, ' ');
    const tlMatch = bodyText.match(/(\d{1,5}[.,]\d{2})\s*(TL|₺)/i);

    if (rows.length > 0) {
      return res.json({
        success: true,
        balance: tlMatch ? `${tlMatch[1]} TL` : null,
        rows,
        message: alertText || null
      });
    }

    if (alertText) {
      return res.status(400).json({ error: alertText });
    }

    // Tablo yoksa ama TL tutarı varsa yine döndür
    if (tlMatch) {
      return res.json({
        success: true,
        balance: `${tlMatch[1]} TL`,
        rows: [],
        message: null
      });
    }

    res.status(400).json({
      error: 'Sonuç okunamadı. Doğrulama kodunu veya kart numarasını kontrol edin.'
    });
  } catch (err) {
    res.status(500).json({ error: 'Sorgu sırasında hata oluştu: ' + err.message });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Konya Elkart sunucusu ${PORT} portunda çalışıyor`);
});
