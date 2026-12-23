const fs = require('fs');
const path = require('path');

// Free Hugging Face ZeroGPU Virtual Try-On Spaces with 3-tier automatic failover.
// No credit card required; setting optional HF_TOKEN env var on Vercel grants personal ZeroGPU quota.
const PROVIDERS = [
  { kind: 'idm-vton', host: 'https://yisol-idm-vton.hf.space', timeoutMs: 20_000 },
  { kind: 'idm-vton', host: 'https://nymbo-virtual-try-on.hf.space', timeoutMs: 18_000 },
  { kind: 'ootd-dc', host: 'https://levihsu-ootdiffusion.hf.space', timeoutMs: 18_000 }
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

async function uploadToGradio(host, apiPrefix, buffer, mime, filename, signal) {
  const form = new FormData();
  form.append('files', new Blob([buffer], { type: mime }), filename);
  const res = await fetch(`${host}${apiPrefix}/upload`, {
    method: 'POST',
    headers: getAuthHeaders(),
    body: form,
    signal
  });
  if (!res.ok) throw new Error(`Upload failed (${res.status})`);
  const paths = await res.json();
  if (!Array.isArray(paths) || !paths[0]) throw new Error('Invalid upload response');
  return {
    path: paths[0],
    url: `${host}${apiPrefix}/file=${paths[0]}`,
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
        const isNullOrEmpty = !payload || payload === 'null' || payload === 'undefined';
        throw new Error(isNullOrEmpty ? 'ZEROGPU_BUSY' : payload);
      }
      if (lastEvent === 'complete') {
        try {
          lastData = JSON.parse(payload);
        } catch (_) {
          throw new Error('PARSE_ERROR');
        }
      }
    }
  }
  return lastData;
}

async function downloadImageAsBase64(host, apiPrefix, imgObj, signal) {
  const candidate = imgObj?.image || imgObj;
  const imgUrl = candidate?.url || (candidate?.path ? `${host}${apiPrefix}/file=${candidate.path}` : null);
  if (!imgUrl) throw new Error('MISSING_IMAGE_URL');
  const imgRes = await fetch(imgUrl, { headers: getAuthHeaders(), signal });
  if (!imgRes.ok) throw new Error(`DOWNLOAD_${imgRes.status}`);
  const outMime = imgRes.headers.get('content-type') || 'image/png';
  const outBuf = Buffer.from(await imgRes.arrayBuffer());
  return {
    mimeType: outMime.startsWith('image/') ? outMime.split(';')[0] : 'image/png',
    data: outBuf.toString('base64')
  };
}

async function runProvider(provider, personBuf, personMime, dressBuf, garmentDes) {
  const { kind, host, timeoutMs } = provider;
  const apiPrefix = kind === 'ootd-dc' ? '/gradio_api' : '';
  const endpoint = kind === 'ootd-dc' ? '/process_dc' : '/tryon';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const personFile = await uploadToGradio(
      host, apiPrefix, personBuf, personMime, `person.${extFromMime(personMime)}`, controller.signal
    );
    const garmentFile = await uploadToGradio(
      host, apiPrefix, dressBuf, 'image/jpeg', 'garment.jpg', controller.signal
    );

    const data = kind === 'ootd-dc'
      ? [personFile, garmentFile, 'Dress', 1, 20, 2.0, -1]
      : [
          { background: personFile, layers: [], composite: null },
          garmentFile,
          garmentDes,
          true,  // auto-masking
          false, // auto-crop off to keep full portrait framing
          20,    // faster denoising steps (fits comfortably inside Vercel timeout)
          42
        ];

    const callRes = await fetch(`${host}${apiPrefix}/call${endpoint}`, {
      method: 'POST',
      headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ data }),
      signal: controller.signal
    });
    if (!callRes.ok) throw new Error(`CALL_${callRes.status}`);
    const { event_id: eventId } = await callRes.json();
    if (!eventId) throw new Error('MISSING_EVENT_ID');

    const sseRes = await fetch(`${host}${apiPrefix}/call${endpoint}/${eventId}`, {
      headers: getAuthHeaders(),
      signal: controller.signal
    });
    if (!sseRes.ok) throw new Error(`STREAM_${sseRes.status}`);
    const rawSse = await sseRes.text();
    const outputs = parseSseResult(rawSse);
    const first = Array.isArray(outputs) ? outputs[0] : null;
    const imgObj = kind === 'ootd-dc' && Array.isArray(first) ? first[0] : first;
    if (!imgObj) throw new Error('NO_OUTPUT');

    return await downloadImageAsBase64(host, apiPrefix, imgObj, controller.signal);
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
  const providers = customSpace
    ? [{ kind: 'idm-vton', host: customSpace.replace(/\/$/, ''), timeoutMs: 22_000 }, ...PROVIDERS]
    : PROVIDERS;

  const errors = [];
  for (const provider of providers) {
    try {
      const result = await runProvider(provider, personBuf, safeMime, dressBuf, dress.des);
      return res.status(200).json({
        mimeType: result.mimeType,
        data: result.data
      });
    } catch (err) {
      errors.push(`${provider.host}: ${err.message}`);
    }
  }

  const busy = errors.some((m) => /ZEROGPU_BUSY|quota|ZeroGPU|exceeded|429|AbortError|aborted/i.test(m));
  return res.status(busy ? 429 : 502).json({
    error: 'Máy chủ AI miễn phí đang đông người dùng, vui lòng bấm thử lại sau vài giây.'
  });
};
