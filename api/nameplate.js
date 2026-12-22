// api/nameplate.js — reads the model and serial number from a nameplate photo with Google Gemini.
// POST { url: <Dropbox shared link>, component: "Chiller" }
//  →   { ok:true, model, serial, sure }   or   { ok:false, error }
// Required env var in Vercel: GEMINI (the same key api/polish.js uses)

async function readJson(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  const chunks = [];
  for await (const c of req) chunks.push(c);
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); }
  catch { return {}; }
}

// Tried in order; if one is retired or over quota, the next one is used.
const MODELS = ['gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-2.5-flash'];
const MAX_BYTES = 12 * 1024 * 1024;

// Only Dropbox links are ever downloaded.
function dropboxUrl(raw) {
  let u;
  try { u = new URL(raw); } catch { return null; }
  if (u.protocol !== 'https:') return null;
  if (!['www.dropbox.com', 'dropbox.com', 'dl.dropboxusercontent.com'].includes(u.hostname)) return null;
  u.searchParams.delete('raw');
  u.searchParams.set('dl', '1');
  return u.toString();
}

function imageType(b) {
  if (b[0] === 0xff && b[1] === 0xd8) return 'image/jpeg';
  if (b[0] === 0x89 && b[1] === 0x50) return 'image/png';
  if (b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

const clean = v => (typeof v === 'string' ? v : '').replace(/\s+/g, ' ').trim().slice(0, 80);

export default async function handler(req, res) {
  if (req.method !== 'POST') { res.status(405).json({ ok: false, error: 'Method not allowed' }); return; }
  const { url, component } = await readJson(req);
  const src = dropboxUrl(url);
  if (!src) { res.status(400).json({ ok: false, error: 'A Dropbox photo link is required' }); return; }
  if (!process.env.GEMINI) {
    console.error('[nameplate] GEMINI env var is NOT set in Vercel');
    res.status(200).json({ ok: false, error: 'GEMINI key not configured' }); return;
  }

  let img, mime;
  try {
    const r = await fetch(src);
    if (!r.ok) throw new Error('Dropbox ' + r.status);
    img = Buffer.from(await r.arrayBuffer());
    if (img.length > MAX_BYTES) throw new Error('photo too large');
    mime = imageType(img);
    if (!mime) throw new Error('the link did not return a photo');
  } catch (e) {
    console.error('[nameplate] photo download failed:', String(e));
    res.status(200).json({ ok: false, error: 'photo download failed' }); return;
  }

  const prompt =
`This photo shows the nameplate of one component of an industrial laser cutting machine. Component: ${clean(component) || 'unknown'}.
Read two values from the plate or label:
- "model": the equipment model (labels such as Model, Type, Model No., 型号, 产品型号).
- "serial": the serial number of this unit (labels such as Serial No., S/N, SN, 序列号, 出厂编号, 产品编号, 编号).
Rules:
- Copy each value exactly as printed, including letters, digits, dashes and slashes. Do not translate it or correct it.
- Never guess. If a value is not printed or cannot be read, use an empty string.
- Do not use a date, voltage, power, weight, part number or standard number as the serial number.
- "sure": true only if every character of both values is clearly legible and each one has its own label on the plate; otherwise false.
Return ONLY this JSON: {"model":"","serial":"","sure":false}`;

  for (const model of MODELS) {
    try {
      const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': process.env.GEMINI },
        body: JSON.stringify({
          contents: [{ parts: [{ inlineData: { mimeType: mime, data: img.toString('base64') } }, { text: prompt }] }],
          generationConfig: { maxOutputTokens: 4096, responseMimeType: 'application/json' }
        })
      });
      const data = await r.json();
      if (!r.ok) { console.warn('[nameplate]', model, r.status, data?.error?.message); continue; }
      const raw = (data?.candidates?.[0]?.content?.parts || []).filter(p => !p.thought).map(p => p.text || '').join('');
      const out = JSON.parse(raw);
      const m = clean(out.model), s = clean(out.serial);
      res.status(200).json({ ok: true, model: m, serial: s, sure: out.sure === true && !!m && !!s });
      return;
    } catch (e) { console.warn('[nameplate]', model, String(e)); }
  }
  res.status(200).json({ ok: false, error: 'could not read the photo' });
}
