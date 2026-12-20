const express = require('express');
const cheerio = require('cheerio');
const path = require('path');

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const ATUS_URL = 'https://atus.konya.bel.tr/atus/bakiye-sorgula';
const USER_AGENT =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';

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

async function fetchSessionAndCaptcha() {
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

  if (!captchaSrc) throw new Error('Doğrulama kodu resmi alınamadı.');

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
  const base64Image = `data:${contentType};base64,${imgBuffer.toString('base64')}`;

  return { cookie: updatedCookie, csrfToken, base64Image };
}

// Sunucu RAM'ini tüketmeden bulut OCR ile kodu çözer
async function solveCaptchaCloud(base64Image) {
  const params = new URLSearchParams();
  params.append('apikey', process.env.OCR_API_KEY || 'helloworld');
  params.append('base64Image', base64Image);
  params.append('language', 'eng');
  params.append('OCREngine', '2');
  params.append('scale', 'true');

  const res = await fetch('https://api.ocr.space/parse/image', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params.toString()
  });

  const data = await res.json();
  const rawText = data?.ParsedResults?.[0]?.ParsedText || '';
  return rawText.replace(/[^A-Z0-9]/gi, '').toUpperCase().trim();
}

function parseAtusResponse(html) {
  const $ = cheerio.load(html);
  const fullText = $('body').text().replace(/\s+/g, ' ').trim();

  const balanceMatch = fullText.match(
    /(₺\s*\d{1,6}[.,]\d{2}|\d{1,6}[.,]\d{2}\s*(?:TL|₺))/i
  );
  const kartNoMatch = fullText.match(/Kart No:\s*([A-Z0-9]+)/i);
  const kartTipiMatch = fullText.match(/Kart Tipi:\s*([A-ZÇĞİÖŞÜ\s]+?)(?=KONYAKART|ELKART|Son Bakiye|₺|\d|$)/i);

  if (balanceMatch && /Son Bakiye|KONYAKART|Kart No/i.test(fullText)) {
    const rawBalance = balanceMatch[1].replace(/\s+/g, '');
    const formattedBalance = rawBalance.startsWith('₺')
      ? rawBalance
      : `₺${rawBalance.replace(/TL/i, '')}`;

    const rows = [];
    if (kartNoMatch) rows.push({ label: 'Kart No', value: kartNoMatch[1].trim() });
    if (kartTipiMatch) rows.push({ label: 'Kart Tipi', value: kartTipiMatch[1].trim() });

    return { ok: true, balance: formattedBalance, rows };
  }

  if (/doğrulama kodu|güvenlik kodu|hatalı kod|yanlış/i.test(fullText)) {
    return { ok: false, retry: true, error: 'Doğrulama kodu uyuşmadı' };
  }

  if (/bulunamadı|kayıt bulunamadı|geçersiz kart/i.test(fullText)) {
    return { ok: false, retry: false, error: 'Kart bulunamadı. Bilgileri kontrol edin.' };
  }

  return { ok: false, retry: true, error: 'Sonuç okunamadı' };
}

app.post('/api/query', async (req, res) => {
  const { mode, kartNo, tckimlik, startDate } = req.body;
  const maxAttempts = 4;

  try {
    let lastError = 'Sorgulama başarısız oldu, tekrar deneyin.';

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const { cookie, csrfToken, base64Image } = await fetchSessionAndCaptcha();
      const captchaText = await solveCaptchaCloud(base64Image);

      if (!captchaText || captchaText.length < 3) {
        lastError = 'Kod okunamadı, tekrar deneniyor...';
        continue;
      }

      const params = new URLSearchParams();
      if (csrfToken) params.append('ATUS_ANC5RFA', csrfToken);

      if (mode === 'tc') {
        params.append('tckimlik', (tckimlik || '').trim());
        params.append('startDate', (startDate || '').trim());
        params.append('captchaTc', captchaText);
      } else {
        params.append('kartNo', (kartNo || '').trim());
        params.append('captchaKn', captchaText);
      }

      const postRes = await fetch(ATUS_URL, {
        method: 'POST',
        headers: {
          'User-Agent': USER_AGENT,
          'Content-Type': 'application/x-www-form-urlencoded',
          'Cookie': cookie,
          'Origin': 'https://atus.konya.bel.tr',
          'Referer': ATUS_URL
        },
        body: params.toString()
      });

      const html = await postRes.text();
      const parsed = parseAtusResponse(html);

      if (parsed.ok) {
        return res.json({
          success: true,
          balance: parsed.balance,
          rows: parsed.rows
        });
      }

      lastError = parsed.error;
      if (!parsed.retry) {
        return res.status(400).json({ error: parsed.error });
      }
    }

    res.status(400).json({
      error: `${lastError} (${maxAttempts} deneme yapıldı, tekrar dokunun).`
    });
  } catch (err) {
    res.status(500).json({ error: 'Bağlantı hatası: ' + err.message });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Konya Elkart sunucusu ${PORT} portunda çalışıyor`);
});
