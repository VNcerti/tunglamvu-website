const fs = require('fs');
const path = require('path');

// Free Hugging Face Spaces running IDM-VTON (ZeroGPU) with automatic failover.
// No credit card required; optional HF_TOKEN env var increases personal ZeroGPU quota.
const HF_SPACES = [
  'https://yisol-idm-vton.hf.space',
  'https://nymbo-virtual-try-on.hf.space'
];

const DRESS_MAP = {
  'tweed-tulle-cream': {
    file: 'dress_0.jpg',
    des: 'ivory cream cropped tweed vest dress with lace Peter Pan collar, pearl button, sheer chiffon long sleeves with ruffled lace cuffs, and two-tier pleated white tulle mini skirt'
  },
  'floral-3d-ivory': {
    file: 'dress_1.jpg',
    des: 'cream ivory long-sleeve cropped jacket and matching A-line mini skirt fully covered with 3D white fabric flowers and petals'
  },
  'lace-frog-button': {
    file: 'dress_2.jpg',
    des: 'ivory floral lace short-sleeve mini dress with mandarin collar and 5 small black Chinese frog knot buttons down the front, fitted waist and scalloped A-line skirt'
  },
  'blue-tweed-mini': {
    file: 'dress_3.jpg',
    des: 'light powder-blue woven tweed sleeveless mini dress with wide shoulder straps, square neckline, fitted waist, and A-line skirt'
  },
  'linen-green-halter': {
    file: 'dress_4.jpg',
    des: 'light lime-green linen halter neck two-piece dress set with criss-cross neck strap and matching A-line midi skirt with white floral embroidery'
  },
  'crimson-bow-xmas': {
    file: 'dress_5.jpg',
    des: 'ivory cream spaghetti-strap midi dress with deep crimson-red neckline trim, crimson bow at center chest, gold lace underbust trim, and small pearl buttons'
  },
  'zodiac-tiered-cream': {
    file: 'dress_6.jpg',
    des: 'ivory sheer tiered chiffon dress with gold-embroidered mandarin collar, pleated ruffle cape sleeves, gold tassel trim, and colorful 12 zodiac animal medallions'
  }
};

const ALLOWED_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const MAX_BASE64_LEN = 4_200_000;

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

function getAuthHeaders(extra = {}) {
  const token = (process.env.HF_TOKEN || '').trim();
  return token ? { ...extra, Authorization: `Bearer ${token}` } : extra;
}

function extFromMime(mime) {
  if (mime === 'image/png') return 'png';
  if (mime === 'image/webp') return 'webp';
  return 'jpg';
}

async function uploadToGradio(host, buffer, mime, filename) {
  const form = new FormData();
  form.append('files', new Blob([buffer], { type: mime }), filename);
  const res = await fetch(`${host}/upload`, {
    method: 'POST',
    headers: getAuthHeaders(),
    body: form
  });
  if (!res.ok) throw new Error(`Upload failed (${res.status})`);
  const paths = await res.json();
  if (!Array.isArray(paths) || !paths[0]) throw new Error('Invalid upload response');
  return {
    path: paths[0],
    url: `${host}/file=${paths[0]}`,
    meta: { _type: 'gradio.FileData' }
  };
}

function parseSseResult(rawText) {
  let lastEvent = '';
  let lastData = null;
  for (const line of rawText.split(/\r?\n/)) {
    if (line.startsWith('event:')) {
      lastEvent = line.slice(6).trim();
    } else if (line.startsWith('data:')) {
      const payload = line.slice(5).trim();
      if (lastEvent === 'error') {
        throw new Error(payload || 'Space error');
      }
      if (lastEvent === 'complete') {
        try {
          lastData = JSON.parse(payload);
        } catch (_) {
          throw new Error('Could not parse Space result');
        }
      }
    }
  }
  return lastData;
}

async function runIdmVtonSpace(host, personBuf, personMime, dressBuf, garmentDes, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const personFile = await uploadToGradio(host, personBuf, personMime, `person.${extFromMime(personMime)}`);
    const garmentFile = await uploadToGradio(host, dressBuf, 'image/jpeg', 'garment.jpg');

    const callRes = await fetch(`${host}/call/tryon`, {
      method: 'POST',
      headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        data: [
          { background: personFile, layers: [], composite: null },
          garmentFile,
          garmentDes,
          true,  // auto-masking
          false, // auto-crop (keep full portrait framing)
          25,    // denoising steps (balanced speed & quality)
          42     // deterministic seed
        ]
      }),
      signal: controller.signal
    });
    if (!callRes.ok) throw new Error(`Call failed (${callRes.status})`);
    const { event_id: eventId } = await callRes.json();
    if (!eventId) throw new Error('Missing event_id');

    const sseRes = await fetch(`${host}/call/tryon/${eventId}`, {
      headers: getAuthHeaders(),
      signal: controller.signal
    });
    if (!sseRes.ok) throw new Error(`Stream failed (${sseRes.status})`);
    const rawSse = await sseRes.text();
    const outputs = parseSseResult(rawSse);
    const outImg = outputs && outputs[0];
    if (!outImg) throw new Error('No output image returned');

    const imgUrl = outImg.url || (outImg.path ? `${host}/file=${outImg.path}` : null);
    if (!imgUrl) throw new Error('Missing output image URL');

    const imgRes = await fetch(imgUrl, { headers: getAuthHeaders(), signal: controller.signal });
    if (!imgRes.ok) throw new Error(`Download failed (${imgRes.status})`);
    const outMime = imgRes.headers.get('content-type') || 'image/png';
    const outBuf = Buffer.from(await imgRes.arrayBuffer());
    return {
      mimeType: outMime.startsWith('image/') ? outMime.split(';')[0] : 'image/png',
      data: outBuf.toString('base64'),
      provider: host
    };
  } finally {
    clearTimeout(timer);
  }
}

module.exports = async function handler(req, res) {
  setCors(req, res);

  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Chỉ hỗ trợ phương thức POST.' });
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

  let dressBuf;
  try {
    const refPath = path.join(process.cwd(), 'nep-brand', 'assets', dress.file);
    dressBuf = fs.readFileSync(refPath);
  } catch (_) {
    return res.status(500).json({ error: 'Không tìm thấy ảnh mẫu váy tham chiếu trên máy chủ.' });
  }

  const personBuf = Buffer.from(personBase64, 'base64');
  const customSpace = (process.env.HF_TRYON_SPACE || '').trim();
  const spaces = customSpace ? [customSpace.replace(/\/$/, ''), ...HF_SPACES] : HF_SPACES;

  const errors = [];
  for (const host of spaces) {
    try {
      const result = await runIdmVtonSpace(host, personBuf, safeMime, dressBuf, dress.des, 52_000);
      return res.status(200).json({
        mimeType: result.mimeType,
        data: result.data
      });
    } catch (err) {
      errors.push(`${host}: ${err.message}`);
    }
  }

  const isQuota = errors.some((m) => /quota|ZeroGPU|exceeded|429/i.test(m));
  return res.status(isQuota ? 429 : 502).json({
    error: isQuota
      ? 'Máy chủ AI miễn phí đang hết lượt hoặc đông người thử cùng lúc. Vui lòng đợi khoảng 1 phút rồi thử lại!'
      : `Không thể ghép ảnh lúc này trên các máy chủ IDM-VTON miễn phí (${errors.join(' | ')}). Vui lòng thử lại sau.`
  });
};
