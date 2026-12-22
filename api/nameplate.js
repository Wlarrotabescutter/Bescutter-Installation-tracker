// api/nameplate.js — reads the model and serial number from a nameplate photo with Google Gemini.
// POST { url: <Dropbox shared link>, component: "Chiller" }
//  →   { ok:true, plates:[{ type, model, serial, sure }] }   or   { ok:false, error }
// One photo can show several plates (e.g. a voltage regulator and two transformers).
// Required env var in Vercel: GEMINI (the same key api/polish.js uses)

async function readJson(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  const chunks = [];
  for await (const c of req) chunks.push(c);
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); }
  catch { return {}; }
}

// Gemini sometimes hangs or rejects a call, so a new attempt starts whenever the previous one fails
// or is still silent after `wait` ms. The first good answer wins. All within the 30 s of vercel.json.
const ATTEMPTS = [
  { id: 'gemini-3.5-flash-lite', wait: 5000 },
  { id: 'gemini-3.5-flash-lite', wait: 5000 },
  { id: 'gemini-2.5-flash',      wait: 5000, thinkingConfig: { thinkingBudget: 0 } },
  { id: 'gemini-3.8-flash',      wait: 9000, thinkingConfig: { thinkingLevel: 'low' } }
];
const TYPES = ['machine', 'laser_source', 'laser_head', 'chiller', 'transformer', 'voltage_regulator', 'dust_collector', 'air_compressor', 'fan', 'other'];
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

const clean = v => (typeof v === 'string' ? v : '').replace(/\s+/g, ' ').trim().replace(/[\u2010-\u2015\u2212]/g, '-').replace(/-{2,}/g, '-').slice(0, 80);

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
    const r = await fetch(src, { signal: AbortSignal.timeout(3000) });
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
`This photo was uploaded as the nameplate of this component of an industrial laser cutting machine: ${clean(component) || 'unknown'}.
List every separate unit whose nameplate is visible. For each unit give:
- "type": what the plate says the unit is. One of: ${TYPES.join(', ')}. An A.V.R. / 稳压器 / 穩壓器 is a voltage_regulator; a 变压器 is a transformer; a laser cutting machine is a machine; a 激光器 / fiber laser source is a laser_source.
- "model": the equipment model (labels such as Model, Type, 型号, 产品型号). On a machine plate use "Model", never "Laser Model".
- "serial": the serial number of the unit (labels such as Serial No., Product Serial Number, S/N, SN, SNCS, Factory Code, Production Code, 序列号, 出厂编号, 出厂编码, 制造编号, 日期编号(SN)).
- "sure": true only if every character of both values is clearly legible; otherwise false.
Rules:
- Several labels on the same unit are ONE entry. Different units are separate entries.
- Copy each value exactly as printed, including letters, digits, dashes, dots and slashes. Do not translate or correct it.
- Never guess. If a value is not printed or cannot be read, use an empty string.
- Never use a part number (PN, MN, 物料编号), CMIIT ID, date, voltage, power, weight, phone or standard number as the serial number.
- The photo may be rotated.
- If the photo shows no nameplate, return an empty list.
Return ONLY this JSON: {"plates":[{"type":"","model":"","serial":"","sure":false}]}`;

  const started = Date.now();
  const image = img.toString('base64');
  const why = [];
  const stop = new AbortController();

  async function ask({ id, thinkingConfig }) {
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${id}:generateContent`, {
      method: 'POST',
      signal: stop.signal,
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': process.env.GEMINI },
      body: JSON.stringify({
        contents: [{ parts: [{ inlineData: { mimeType: mime, data: image } }, { text: prompt }] }],
        generationConfig: { maxOutputTokens: 4096, responseMimeType: 'application/json', ...(thinkingConfig && { thinkingConfig }) }
      })
    });
    const data = await r.json();
    if (!r.ok) { const e = new Error(data?.error?.message || ''); e.status = r.status; throw e; }
    const raw = (data?.candidates?.[0]?.content?.parts || []).filter(p => !p.thought).map(p => p.text || '').join('');
    const out = JSON.parse(raw);
    if (!Array.isArray(out.plates)) throw new Error('unexpected answer');
    const plates = out.plates.slice(0, 8).map(x => {
      const m = clean(x.model), n = clean(x.serial);
      return { type: TYPES.includes(x.type) ? x.type : 'other', model: m, serial: n, sure: x.sure === true && !!m && !!n };
    }).filter(x => x.model || x.serial);
    return { ok: true, plates, by: id };
  }

  const answer = await new Promise(resolve => {
    let next = 0, running = 0, timer;
    const launch = () => {
      clearTimeout(timer);
      if (next >= ATTEMPTS.length) { if (!running) resolve(null); return; }
      const a = ATTEMPTS[next++];
      running++;
      ask(a).then(resolve, e => {
        running--;
        if (stop.signal.aborted) return;
        why.push(`${a.id} ${e.status || e.message}`);
        console.warn('[nameplate]', a.id, e.status || '', e.message);
        launch();
      });
      timer = setTimeout(() => (next < ATTEMPTS.length ? launch() : resolve(null)), a.wait);
    };
    launch();
  });
  stop.abort();
  const ms = Date.now() - started;
  if (answer) res.status(200).json({ ...answer, ms });
  else res.status(200).json({ ok: false, error: 'could not read the photo', retry: true, why, ms });
}
