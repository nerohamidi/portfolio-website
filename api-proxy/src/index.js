import { SYSTEM_PROMPT } from './context.js';
import { handleUpload, handleFetchClip, handleDeleteClip, envNum } from './clips.js';
import { handleTranscribe, handleFetchTranscript } from './transcribe.js';
import { handleCreateShare, handleShareCard, handleDeleteShare } from './share.js';

const ALLOWED_ORIGINS = [
  'https://nerohamidi.github.io',
  'http://localhost:4000',
  'http://127.0.0.1:4000',
];

// Overridable with CHAT_MODEL in wrangler.toml, so the model can move without a
// code change.
const MODEL = 'gemini-4-hydrogen';

// Every chat call spends model tokens on the key's bill, and the origin check only
// stops browsers: anything else can send the header. So two caps sit in front of
// the model. CHAT_CALLS (wrangler.toml) slows one address down; this daily budget,
// counted in R2 across everyone, is the ceiling a stranger rotating addresses
// still hits. Overridable with CHAT_MAX_DAILY_CALLS; 0 turns it off.
const MAX_DAILY_CALLS = 300;

// Keep a stranger from turning this proxy into a free general-purpose Gemini relay.
const MAX_TURNS = 24;
const MAX_CHARS_PER_TURN = 2000;
const MAX_CHARS_TOTAL = 16000;

// gemini-4-hydrogen always thinks: a budget of 0 is ignored and 'minimal' is
// refused, so 'low' is the floor. Its thoughts (~200-300 tokens) count against
// maxOutputTokens, which is why the ceiling sits above the reply's own length.
const GENERATION_CONFIG = {
  temperature: 0.7,
  maxOutputTokens: 1024,
  thinkingConfig: { thinkingLevel: 'low' },
};

function today() {
  return new Date().toISOString().slice(0, 10);
}

// Same read-add-write counter as transcription's (see addUsage in transcribe.js):
// two calls landing together can each miss the other's increment, so the day can
// run a little past the cap, never far. Kept under tx/ so the bucket's 30-day
// lifecycle rule clears old days.
async function chatCallsToday(env) {
  try {
    const obj = await env.CLIPS.get(`tx/usage/chat/${today()}`);
    const n = obj ? Number(await obj.text()) : 0;
    return Number.isFinite(n) && n > 0 ? n : 0;
  } catch {
    return 0;
  }
}

async function countChatCall(env, used) {
  try {
    await env.CLIPS.put(`tx/usage/chat/${today()}`, String(used + 1));
  } catch {
    // A lost increment costs accuracy, not the cap: the next call reads again.
  }
}

function corsHeaders(origin) {
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, HEAD, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Clip-Name, X-Clip-Prev, X-Clip-Lang, X-Clip-Key, X-Clip-Lock, Range',
    'Access-Control-Expose-Headers': 'Content-Range, Accept-Ranges, Content-Length, X-Clip-Name, X-Clip-Locked',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin',
  };
}

function json(payload, status, headers) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { ...headers, 'Content-Type': 'application/json' },
  });
}

// Accepts the current client shape ({ messages: [{ role, text }] }) and also the
// legacy shape ({ contents: [...] }) that a cached copy of the old page still sends.
// Either way the client's own prompt text is discarded: the system prompt comes
// from the Worker and nowhere else.
function readTurns(body) {
  let turns = [];

  if (Array.isArray(body?.messages)) {
    turns = body.messages.map((m) => ({
      role: m?.role === 'model' ? 'model' : 'user',
      text: typeof m?.text === 'string' ? m.text : '',
    }));
  } else if (Array.isArray(body?.contents)) {
    let legacy = body.contents;
    // The old page opened with a priming user/model pair carrying the prompt. Drop it.
    const firstText = legacy[0]?.parts?.[0]?.text;
    if (typeof firstText === 'string' && firstText.startsWith('System context:')) {
      legacy = legacy.slice(2);
    }
    turns = legacy.map((c) => ({
      role: c?.role === 'model' ? 'model' : 'user',
      text: typeof c?.parts?.[0]?.text === 'string' ? c.parts[0].text : '',
    }));
  } else {
    return { error: 'Expected a messages array.' };
  }

  turns = turns.filter((t) => t.text.trim().length > 0);

  if (turns.length === 0) return { error: 'No message to send.' };
  if (turns.length > MAX_TURNS) turns = turns.slice(-MAX_TURNS);

  let total = 0;
  for (const t of turns) {
    if (t.text.length > MAX_CHARS_PER_TURN) return { error: 'Message too long.' };
    total += t.text.length;
  }
  if (total > MAX_CHARS_TOTAL) return { error: 'Conversation too long. Please reload to start over.' };

  return { turns };
}

export default {
  async fetch(request, env, ctx) {
    const origin = request.headers.get('Origin') || '';
    const allowed = ALLOWED_ORIGINS.includes(origin);
    const headers = corsHeaders(allowed ? origin : ALLOWED_ORIGINS[0]);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers });
    }

    const url = new URL(request.url);

    // Clip routes are matched first. Anything that falls through stays on the
    // chatbot path, which the playroom page has posted to at the bare origin
    // since before clips existed.
    const clipMatch = url.pathname.match(/^\/clip\/([^/]+)$/);
    if (clipMatch) {
      // Open to any origin for the same reason the read is: the id in the link is
      // the permission, and whoever was given it can take the clip down from
      // wherever they opened it.
      if (request.method === 'DELETE') {
        return handleDeleteClip(request, env, clipMatch[1], {
          ...headers,
          'Access-Control-Allow-Origin': '*',
        });
      }
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return json({ error: 'Method not allowed' }, 405, headers);
      }
      // Readable from any origin. The unguessable key is the access control here,
      // and a shared link has to work wherever the recipient opens it.
      return handleFetchClip(request, env, clipMatch[1], {
        ...headers,
        'Access-Control-Allow-Origin': '*',
      });
    }

    // The share card. A link with a title or a note points here rather than
    // straight at the page, because a static page cannot put a visitor's words in
    // its own meta tags and a fragment never reaches a server to try. Open to
    // everyone: this is the URL that gets forwarded around, and an unfurler sends
    // no Origin at all.
    const cardMatch = url.pathname.match(/^\/s\/([^/]+)$/);
    if (cardMatch) {
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return json({ error: 'Method not allowed' }, 405, headers);
      }
      return handleShareCard(request, env, cardMatch[1], {
        ...headers,
        'Access-Control-Allow-Origin': '*',
      });
    }

    const shareMatch = url.pathname.match(/^\/share\/([^/]+)$/);
    if (shareMatch) {
      // Open to any origin, like the clip delete: the card is taken down from
      // wherever its link was opened, and the password on it is the real check.
      if (request.method === 'DELETE') {
        return handleDeleteShare(request, env, shareMatch[1], {
          ...headers,
          'Access-Control-Allow-Origin': '*',
        });
      }
      return json({ error: 'Method not allowed' }, 405, headers);
    }

    // Origin-allowlisted, like the upload: this one writes to the bucket. The
    // destination the card forwards to is derived from that same allowlist and
    // never from the request body, so no caller can point a card somewhere else.
    if (url.pathname === '/share') {
      if (request.method !== 'POST') {
        return json({ error: 'Method not allowed' }, 405, headers);
      }
      if (!allowed) {
        return json({ error: 'Forbidden' }, 403, headers);
      }
      return handleCreateShare(request, env, origin, headers);
    }

    if (url.pathname === '/clip') {
      if (request.method !== 'POST') {
        return json({ error: 'Method not allowed' }, 405, headers);
      }
      if (!allowed) {
        return json({ error: 'Forbidden' }, 403, headers);
      }
      return handleUpload(request, env, ctx, headers);
    }

    // Already-transcribed chunks of a shared clip. Open to any origin for the same
    // reason the clip itself is: the recipient of a link opens it wherever they
    // like, and this only ever returns what the clip's own audio already says.
    const txMatch = url.pathname.match(/^\/transcript\/([^/]+)$/);
    if (txMatch) {
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return json({ error: 'Method not allowed' }, 405, headers);
      }
      return handleFetchTranscript(request, env, txMatch[1], {
        ...headers,
        'Access-Control-Allow-Origin': '*',
      });
    }

    // Origin-allowlisted, unlike the read above: this one spends model tokens.
    if (url.pathname === '/transcribe') {
      if (request.method !== 'POST') {
        return json({ error: 'Method not allowed' }, 405, headers);
      }
      if (!allowed) {
        return json({ error: 'Forbidden' }, 403, headers);
      }
      return handleTranscribe(request, env, ctx, headers);
    }

    if (request.method !== 'POST') {
      return json({ error: 'Method not allowed' }, 405, headers);
    }
    if (!allowed) {
      return json({ error: 'Forbidden' }, 403, headers);
    }

    let body;
    try {
      body = await request.json();
    } catch {
      return json({ error: 'Invalid JSON.' }, 400, headers);
    }

    const { turns, error } = readTurns(body);
    if (error) return json({ error }, 400, headers);

    // After validation, so a malformed request costs neither the limiter nor R2.
    if (env.CHAT_CALLS) {
      const ip = request.headers.get('cf-connecting-ip') || 'unknown';
      const { success } = await env.CHAT_CALLS.limit({ key: ip });
      if (!success) {
        return json({ error: 'Too many messages. Give it a minute.' }, 429, headers);
      }
    }

    const dailyCap = envNum(env.CHAT_MAX_DAILY_CALLS, MAX_DAILY_CALLS);
    if (dailyCap && env.CLIPS) {
      const used = await chatCallsToday(env);
      if (used >= dailyCap) {
        return json({
          error: 'The assistant has hit its daily limit. It resets at midnight UTC; email nero.hamidi@gmail.com in the meantime.',
        }, 429, headers);
      }
      // Counted before the model call, so a run of failing upstream calls still
      // spends the budget instead of retrying for free.
      await countChatCall(env, used);
    }

    const model = (env.CHAT_MODEL || MODEL).trim();
    const apiUrl =
      `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent` +
      `?key=${env.GEMINI_API_KEY}`;

    let resp;
    try {
      resp = await fetch(apiUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
          contents: turns.map((t) => ({ role: t.role, parts: [{ text: t.text }] })),
          generationConfig: GENERATION_CONFIG,
        }),
      });
    } catch {
      return json({ error: 'Upstream request failed.' }, 502, headers);
    }

    if (!resp.ok) {
      // Deliberately generic: upstream errors can quote the request back.
      return json({ error: 'The assistant is unavailable right now.' }, 502, headers);
    }

    let data;
    try {
      data = await resp.json();
    } catch {
      return json({ error: 'The assistant is unavailable right now.' }, 502, headers);
    }

    const reply = data?.candidates?.[0]?.content?.parts?.[0]?.text;
    if (typeof reply !== 'string' || reply.trim().length === 0) {
      return json({ error: 'No response from the model.' }, 502, headers);
    }

    // Only the reply crosses back to the browser, never the request that produced it.
    return json({ reply }, 200, headers);
  },
};
