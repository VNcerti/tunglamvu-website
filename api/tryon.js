const fs = require('fs');
const path = require('path');

const DRESS_MAP = {
  'tweed-tulle-cream': {
    file: 'dress_0.jpg',
    color: 'Kem ngà',
    prompt: 'ivory cream cropped tweed jacket vest with lace Peter Pan collar and pearl button, delicate ribbon flower detail on right sleeve, sheer ivory chiffon long sleeves with ruffled lace cuffs, and a two-tier pleated white tulle mini skirt'
  },
  'floral-3d-ivory': {
    file: 'dress_1.jpg',
    color: 'Trắng kem',
    prompt: 'cream ivory long-sleeve cropped jacket and matching A-line mini skirt completely covered with delicate handmade 3D white fabric flowers and petals'
  },
  'lace-frog-button': {
    file: 'dress_2.jpg',
    color: 'Kem ren',
    prompt: 'ivory floral lace short-sleeve mini dress with round mandarin collar and 5 small black Chinese frog knot buttons neatly aligned down the center front bodice, fitted waist and scalloped A-line lace skirt'
  },
  'blue-tweed-mini': {
    file: 'dress_3.jpg',
    color: 'Xanh phấn',
    prompt: 'light powder-blue woven tweed mini dress with wide shoulder straps, structured square neckline, fitted waist, and clean A-line silhouette'
  },
  'linen-green-halter': {
    file: 'dress_4.jpg',
    color: 'Xanh cốm',
    prompt: 'light lime-green linen two-piece set with criss-cross halter neck top and matching A-line midi skirt featuring delicate white floral embroidery throughout'
  },
  'crimson-bow-xmas': {
    file: 'dress_5.jpg',
    color: 'Trắng kem',
    prompt: 'ivory cream spaghetti-strap midi dress with deep crimson-red trim along the straight neckline, a crimson velvet bow at center chest, delicate gold braided lace trim under bust, and small pearl buttons down the bodice'
  },
  'zodiac-tiered-cream': {
    file: 'dress_6.jpg',
    color: 'Trắng kem',
    prompt: 'ivory sheer tiered chiffon dress with gold-embroidered mandarin collar, pleated ruffle cape sleeves with gold border, gold tassel fringe trim, and artistic colorful circular medallions featuring the 12 zodiac animals around the skirt tiers'
  }
};

const ALLOWED_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const MAX_BASE64_LEN = 4_200_000; // ~3.1 MB binary cap

function setCors(req, res) {
  const origin = req.headers.origin || '';
  const allowed =
    origin === 'https://tunglamvu.io.vn' ||
    origin === 'https://www.tunglamvu.io.vn' ||
    /^https:\/\/[a-z0-9-]+\.vercel\.app$/i.test(origin);
  if (allowed) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}

function loadDressRefBase64(filename) {
  const refPath = path.join(process.cwd(), 'nep-brand', 'assets', filename);
  return fs.readFileSync(refPath).toString('base64');
}

module.exports = async function handler(req, res) {
  setCors(req, res);

  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Chỉ hỗ trợ phương thức POST.' });
  }

  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey) {
    return res.status(503).json({
      error: 'Máy chủ chưa được cấu hình GEMINI_API_KEY trên Vercel Environment Variables.'
    });
  }

  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch (_) {
      return res.status(400).json({ error: 'Dữ liệu gửi lên không hợp lệ.' });
    }
  }

  const { personBase64, personMime, dressId } = body || {};
  const dress = DRESS_MAP[dressId];
  if (!dress) {
    return res.status(400).json({ error: 'Mẫu váy không hợp lệ.' });
  }
  if (!personBase64 || typeof personBase64 !== 'string' || personBase64.length > MAX_BASE64_LEN) {
    return res.status(400).json({ error: 'Ảnh tải lên quá lớn hoặc không hợp lệ (tối đa ~3MB sau nén).' });
  }
  const safeMime = ALLOWED_MIMES.has(personMime) ? personMime : 'image/jpeg';

  let dressRefBase64;
  try {
    dressRefBase64 = loadDressRefBase64(dress.file);
  } catch (_) {
    return res.status(500).json({ error: 'Không tìm thấy ảnh mẫu váy tham chiếu trên máy chủ.' });
  }

  const model = (process.env.GEMINI_MODEL || 'gemini-2.5-flash-image').trim();
  const apiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;

  const promptText = [
    'High-fashion virtual try-on editorial photograph for Vietnamese boutique brand "NẾP".',
    'Image 1 is the customer portrait. Image 2 is the EXACT garment to put on the customer.',
    'Keep the exact face, facial features, hair, skin tone, body proportions, and natural expression of the person in Image 1.',
    `Replace their outfit with the exact dress shown in Image 2: ${dress.prompt}, color "${dress.color}". Preserve every garment detail, fabric texture, neckline, buttons/lace, and silhouette accurately.`,
    'Natural soft daylight inside a minimalist warm ivory and travertine boutique studio. Photorealistic, clean composition, natural shadows, 3:4 portrait framing.'
  ].join(' ');

  const payload = {
    contents: [{
      role: 'user',
      parts: [
        { text: promptText },
        { inlineData: { mimeType: safeMime, data: personBase64 } },
        { inlineData: { mimeType: 'image/jpeg', data: dressRefBase64 } }
      ]
    }],
    generationConfig: {
      responseModalities: ['TEXT', 'IMAGE'],
      imageConfig: { aspectRatio: '3:4' }
    }
  };

  try {
    let response;
    for (let attempt = 0; attempt < 2; attempt++) {
      response = await fetch(apiUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey
        },
        body: JSON.stringify(payload)
      });
      if (response.ok || (response.status !== 429 && response.status !== 503)) break;
      await new Promise((r) => setTimeout(r, 1400));
    }

    const result = await response.json().catch(() => ({}));

    if (!response.ok) {
      if (response.status === 429) {
        return res.status(429).json({
          error: 'Hệ thống đang đông bạn thử cùng lúc hoặc đã chạm hạn mức Gemini. Vui lòng đợi vài giây rồi thử lại.'
        });
      }
      if (response.status === 401 || response.status === 403) {
        const detail = result?.error?.message ? ` (${result.error.message})` : '';
        return res.status(response.status).json({
          error: `GEMINI_API_KEY không hợp lệ hoặc chưa bật quyền gọi API${detail}`
        });
      }
      const msg = result?.error?.message || `Lỗi Gemini (${response.status}).`;
      return res.status(response.status).json({ error: msg });
    }

    const parts = result?.candidates?.[0]?.content?.parts || [];
    const imgPart = parts.find((p) => p.inlineData && p.inlineData.data);
    if (!imgPart) {
      const reason = result?.candidates?.[0]?.finishReason || 'NO_IMAGE';
      return res.status(422).json({
        error: reason === 'SAFETY'
          ? 'Ảnh chưa được AI xử lý do bộ lọc an toàn. Vui lòng chọn ảnh rõ mặt, lịch sự và ánh sáng tốt.'
          : 'AI chưa trả về ảnh mặc thử. Vui lòng thử lại với ảnh rõ mặt hơn.'
      });
    }

    return res.status(200).json({
      mimeType: imgPart.inlineData.mimeType || 'image/png',
      data: imgPart.inlineData.data
    });
  } catch (err) {
    return res.status(502).json({ error: 'Không thể kết nối tới Gemini API lúc này. Vui lòng thử lại sau.' });
  }
};
