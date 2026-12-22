// api/polish.js — rewrites an engineer's installation note using Google Gemini.
// Keeps the API key server-side so the browser never sees it.
// If Gemini fails, returns the original text so the button never breaks the flow.
// Required env var in Vercel: GEMINI (your Gemini API key)

async function readJson(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  const chunks = [];
  for await (const c of req) chunks.push(c);
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); }
  catch { return {}; }
}

// Models to try in order (newest first). If one 404s or quota-fails, try the next.
const MODELS = ['gemini-2.5-flash', 'gemini-2.0-flash', 'gemini-1.5-flash-latest'];

export default async function handler(req, res) {
  if (req.method !== 'POST') { res.status(405).json({ error: 'Method not allowed' }); return; }

  const { system, text } = await readJson(req);
  if (!text) { res.status(400).json({ error: 'text required' }); return; }

  if (!process.env.GEMINI) {
    console.error('[polish] ERROR: GEMINI env var is NOT set in Vercel');
    res.status(200).json({ text });
    return;
  }

  const base = system ? `${system}\n\n` : '';
  const prompt = `${base}Rewrite the note below. Return ONLY a valid JSON object, no markdown, no code fences, no alternatives: {"text":"<rewritten note>"}\n\nNote:\n${text}`;

  let lastError = '';
  for (const model of MODELS) {
    try {
      const r = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${process.env.GEMINI}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig: { maxOutputTokens: 1000, temperature: 0.3, responseMimeType: 'application/json' }
          })
        }
      );

      const data = await r.json();

      if (!r.ok) {
        lastError = `${model} → ${r.status}: ${data?.error?.message || 'unknown'}`;
        console.warn('[polish]', lastError);
        continue;
      }

      const raw = (data?.candidates?.[0]?.content?.parts?.[0]?.text || '').trim();
      let out = '';
      try { out = (JSON.parse(raw).text || '').trim(); } catch { out = raw; }
      if (!out) {
        lastError = `${model} → empty response: ${JSON.stringify(data).slice(0, 300)}`;
        console.warn('[polish]', lastError);
        continue;
      }

      console.log(`[polish] SUCCESS with ${model}, output length:`, out.length);
      res.status(200).json({ text: out });
      return;

    } catch (e) {
      lastError = `${model} → fetch error: ${String(e)}`;
      console.warn('[polish]', lastError);
    }
  }

  console.error('[polish] ALL MODELS FAILED. Last error:', lastError);
  res.status(200).json({ text });
}
