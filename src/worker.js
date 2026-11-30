import { SupabaseStore, mutate, Conflict } from './store.js';
import { applyReminder, callReady, draftTarget, editDraft, interpret } from './assistant.js';
import { encrypt, equal, hmac, requireConfig, sha256, speech, UserError } from './providers.js';
import { transcribe } from './providers.js';
import { calendarEvents, exchangeGoogle, googleStart, investigateOrder, readDraft, sendDraft } from './google.js';
import { callAudio, dispatchDue, handleVoice, processCallTurn } from './calls.js';

const json = (value, status = 200, headers = {}) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers } });
const redirect = (url) => new Response(null, { status: 303, headers: { Location: url, 'Cache-Control': 'no-store' } });
const storeFor = (env) => env.STORE || new SupabaseStore(env);

function configured(env) {
  return {
    transcription: Boolean(env.STT_PROVIDER === 'openai' ? env.OPENAI_API_KEY : env.WISPR_API_KEY),
    sttProvider: env.STT_PROVIDER || 'wispr',
    reasoning: Boolean(env.OPENAI_API_KEY), tts: Boolean(env.OPENAI_API_KEY),
    calls: Boolean(env.TWILIO_ACCOUNT_SID && env.TWILIO_AUTH_TOKEN && env.TWILIO_FROM_NUMBER && env.CALL_TURNS),
    google: Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET && env.APP_ENCRYPTION_KEY),
  };
}

export function publicState(env, state) {
  return { language: state.language, timezone: state.timezone, messages: state.messages, reminders: state.reminders, drafts: state.drafts, configured: configured(env), googleEmail: state.google?.email || null, phoneVerified: Boolean(state.phoneVerified) };
}

function commitReply(state, requestId, result) {
  if (!state.processed.some((entry) => entry.id === requestId)) {
    state.messages.push({ role: 'assistant', text: result.reply });
    state.processed.push({ id: requestId, result });
  }
  if (state.activeRequest?.id === requestId) delete state.activeRequest;
}

async function session(request, store) {
  let token = request.headers.get('cookie')?.split(';').map((part) => part.trim()).find((part) => part.startsWith('bhai_session='))?.slice('bhai_session='.length);
  let cookie;
  if (!/^[a-f0-9]{64}$/.test(token || '')) {
    token = [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, '0')).join('');
    const secure = new URL(request.url).protocol === 'https:' ? '; Secure' : '';
    cookie = `bhai_session=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=31536000${secure}`;
  }
  const id = await sha256(token);
  if (!await store.get(id)) await store.create(id);
  return { id, cookie };
}

async function readBody(request) {
  if ((Number(request.headers.get('content-length')) || 0) > 30000) throw new UserError('Please use a shorter message.', 413);
  const text = await request.text();
  if (text.length > 30000) throw new UserError('Please use a shorter message.', 413);
  try { return JSON.parse(text); } catch { throw new UserError('Please send a valid message.'); }
}

export async function processMessage(env, store, id, input) {
  const { text, requestId } = input;
  if (typeof text !== 'string' || !text.trim() || text.length > 10000 || typeof requestId !== 'string' || requestId.length > 100) throw new UserError('Please send a short message and retry.');
  let replay;
  await mutate(store, id, (state) => {
    replay = state.processed.find((p) => p.id === requestId);
    if (replay) return;
    if (state.activeRequest?.expires > Date.now()) throw new UserError('I’m still finishing your last request. Please wait a moment.', 409);
    state.activeRequest = { id: requestId, expires: Date.now() + 180000 };
    if (['hi', 'en', 'hinglish'].includes(input.language)) state.language = input.language;
    if (!state.messages.some((message) => message.role === 'user' && message.requestId === requestId)) {
      state.messages.push({ role: 'user', text, source: input.source || 'typed', requestId });
    }
  });
  if (replay) return { ...replay.result, state: publicState(env, (await store.get(id)).state) };
  try {
    const snapshot = (await store.get(id)).state;
    const action = await interpret(env, snapshot, input.callReminderId ? `${text}\n[Trusted call context: this call concerns reminder ${input.callReminderId}]` : text);
    let reply = action.reply || 'What would you like to do?';
    let needsPhone = false;
    let needsGoogle = false;
    if (['create_reminder', 'move_reminder', 'cancel_reminder'].includes(action.action)) {
      const expected = snapshot.reminders.find((r) => r.id === action.targetId)?.version;
      await mutate(store, id, (state) => {
        if (expected !== undefined && state.reminders.find((r) => r.id === action.targetId)?.version !== expected) throw new Conflict();
        reply = applyReminder(env, state, action);
        needsPhone = configured(env).calls && !state.phoneVerified;
      });
    }
    if (['investigate_order', 'calendar'].includes(action.action)) {
      const scope = action.action === 'calendar' ? 'calendar' : 'gmail';
      const hasScope = snapshot.google?.scopes.some((s) => s.includes(scope === 'gmail' ? 'gmail.readonly' : 'calendar.readonly'));
      if (!hasScope) {
        await mutate(store, id, (state) => { state.pendingGoogle = { text, scope }; });
        reply = scope === 'gmail' ? 'Connect the Google account with your order email. I’ll use relevant order messages to prepare a draft, then ask you before sending.' : 'Connect your Google Calendar so I can check your upcoming events.';
        needsGoogle = true;
      } else {
        const result = scope === 'gmail' ? await investigateOrder(env, store, id, text) : { reply: await calendarEvents(env, store, id) };
        reply = result.reply;
        if (result.draft) await mutate(store, id, (state) => { state.presentedDraft = { id: result.draft.id, version: result.draft.version }; });
      }
    }
    if (action.action === 'edit_draft') {
      const expected = snapshot.drafts.find((d) => d.id === action.targetId)?.version;
      await mutate(store, id, (state) => {
        if (expected === undefined) throw new UserError('Which message do you want to change?');
        const draft = editDraft(state, action.targetId, expected, action);
        reply = readDraft(draft);
        state.presentedDraft = { id: draft.id, version: draft.version };
      });
    }
    if (action.action === 'dismiss_draft') await mutate(store, id, (state) => {
      const expected = snapshot.drafts.find((d) => d.id === action.targetId)?.version;
      draftTarget(state, action.targetId, expected).status = 'dismissed';
      reply = 'Dismissed. This message was not sent.';
    });
    if (action.action === 'approve_draft') {
      const draft = snapshot.drafts.find((d) => d.id === action.targetId);
      if (!draft || snapshot.presentedDraft?.id !== draft.id || snapshot.presentedDraft?.version !== draft.version) throw new UserError('Please review the exact current message before approving.');
      reply = await sendDraft(env, store, id, draft.id, draft.version);
    }
    const result = { reply, needsPhone, needsGoogle };
    await mutate(store, id, (state) => commitReply(state, requestId, result));
    return { ...result, state: publicState(env, (await store.get(id)).state) };
  } catch (error) {
    await mutate(store, id, (state) => { if (state.activeRequest?.id === requestId) delete state.activeRequest; });
    throw error;
  }
}

async function verifyPhoneProvider(env, path, data) {
  requireConfig(env, ['TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_VERIFY_SERVICE_SID'], 'Phone verification needs the account owner’s Twilio setup.');
  const response = await fetch(`https://verify.twilio.com/v2/Services/${env.TWILIO_VERIFY_SERVICE_SID}/${path}`, {
    method: 'POST', headers: { Authorization: `Basic ${btoa(`${env.TWILIO_ACCOUNT_SID}:${env.TWILIO_AUTH_TOKEN}`)}`, 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(data), signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new UserError('Twilio could not verify that number. Check trial permissions or retry.');
  return response.json();
}

async function routeApi(request, env, store, ctx, id) {
  const url = new URL(request.url);
  const path = url.pathname;
  if (path === '/api/state' && request.method === 'GET') return json(publicState(env, (await store.get(id)).state));
  if (path === '/api/message' && request.method === 'POST') return json(await processMessage(env, store, id, await readBody(request)));
  if (path === '/api/preferences' && request.method === 'POST') {
    const body = await readBody(request);
    if (!['hi', 'en', 'hinglish'].includes(body.language)) throw new UserError('Please choose a supported interface language.');
    await mutate(store, id, (state) => { state.language = body.language; });
    return json({ ok: true });
  }
  if (path === '/api/transcribe' && request.method === 'POST') {
    if (!configured(env).transcription) throw new UserError(`${env.STT_PROVIDER === 'openai' ? 'OpenAI' : 'Wispr'} transcription is not connected. Please retry later or type.`, 503);
    if (Number(request.headers.get('content-length')) > 21 * 1024 * 1024) throw new UserError('Please use a smaller voice note.', 413);
    const form = await request.formData();
    const audio = form.get('audio');
    if (!(audio instanceof Blob)) throw new UserError('Please record or attach an audio file.');
    return json({ text: await transcribe(env, audio, form.get('language')), provider: env.STT_PROVIDER || 'wispr' });
  }
  if (path === '/api/speak' && request.method === 'POST') {
    const { text } = await readBody(request);
    if (typeof text !== 'string' || text.length > 3500) throw new UserError('Please use a shorter reply.');
    const result = await speech(env, text);
    return new Response(result.body, { headers: { 'Content-Type': 'audio/mpeg', 'Cache-Control': 'no-store' } });
  }
  if (path === '/api/phone/start' && request.method === 'POST') {
    const body = await readBody(request);
    const phone = String(body.phone || '').replace(/[\s()-]/g, '');
    if (!/^\+[1-9]\d{7,14}$/.test(phone) || body.consent !== true) throw new UserError('Please enter your reachable number with country code and agree to reminder calls.');
    const state = (await store.get(id)).state;
    if (state.phoneChallenge?.created > Date.now() - 60000) throw new UserError('Please wait a minute before requesting another code.');
    const challenge = crypto.randomUUID();
    await verifyPhoneProvider(env, 'Verifications', { To: phone, Channel: 'sms' });
    await mutate(store, id, (current) => { current.phoneChallenge = { id: challenge, phone, created: Date.now(), attempts: 0 }; });
    return json({ challenge });
  }
  if (path === '/api/phone/verify' && request.method === 'POST') {
    const body = await readBody(request);
    const state = (await store.get(id)).state;
    const challenge = state.phoneChallenge;
    if (!challenge || challenge.id !== body.challenge || challenge.created < Date.now() - 10 * 60000 || challenge.attempts >= 5) throw new UserError('Please request a fresh verification code.');
    await mutate(store, id, (current) => { current.phoneChallenge.attempts++; });
    const result = await verifyPhoneProvider(env, 'VerificationCheck', { To: challenge.phone, Code: String(body.code) });
    if (result.status !== 'approved') throw new UserError('That code was not accepted. Please check it and retry.');
    const owner = await store.findPhone(challenge.phone);
    if (owner && owner.id !== id) throw new UserError('This number is already linked to another Bhai account. Open Bhai on your original device.');
    await mutate(store, id, (current) => {
      current.phone = challenge.phone;
      current.phoneVerified = true;
      current.callConsentAt = new Date().toISOString();
      delete current.phoneChallenge;
      for (const reminder of current.reminders) if (reminder.status === 'blocked' && reminder.dueAt > new Date().toISOString() && callReady(env, current)) {
        reminder.status = 'scheduled'; reminder.outcome = 'Call scheduled on the server';
      }
    });
    return json({ ok: true });
  }
  if (path === '/api/google/start' && request.method === 'GET') {
    const state = (await store.get(id)).state;
    const scope = state.pendingGoogle?.scope || 'gmail';
    const nonce = crypto.randomUUID();
    const destination = googleStart(env, nonce, scope);
    await mutate(store, id, (current) => { current.oauth = { nonce, created: Date.now() }; });
    return redirect(destination);
  }
  if (path === '/api/google/callback' && request.method === 'GET') {
    const state = (await store.get(id)).state;
    if (!state.oauth || !equal(state.oauth.nonce, url.searchParams.get('state')) || state.oauth.created < Date.now() - 10 * 60000) throw new UserError('Google authorization expired. Please reconnect.', 403);
    await mutate(store, id, (current) => { delete current.oauth; });
    if (url.searchParams.has('error')) return redirect('/?google=declined');
    const google = await exchangeGoogle(env, url.searchParams.get('code'));
    await mutate(store, id, (current) => { current.google = google; });
    return redirect('/?google=connected');
  }
  if (path === '/api/google/resume' && request.method === 'POST') {
    const state = (await store.get(id)).state;
    if (!state.pendingGoogle) return json({ state: publicState(env, state) });
    const result = await processMessage(env, store, id, { text: state.pendingGoogle.text, source: 'resume', language: state.language, requestId: `google-${state.google.subject}-${await sha256(state.pendingGoogle.text)}` });
    await mutate(store, id, (current) => { delete current.pendingGoogle; });
    return json(result);
  }
  const draftRoute = path.match(/^\/api\/drafts\/([^/]+)\/(save|approve|dismiss)$/);
  if (draftRoute && request.method === 'POST') {
    const [, draftId, action] = draftRoute;
    const body = await readBody(request);
    if (!Number.isInteger(body.version)) throw new UserError('Please review the current message version.');
    if (action === 'approve') await sendDraft(env, store, id, draftId, body.version);
    else await mutate(store, id, (state) => {
      if (action === 'save') {
        const draft = editDraft(state, draftId, body.version, body);
        state.presentedDraft = { id: draft.id, version: draft.version };
      } else draftTarget(state, draftId, body.version).status = 'dismissed';
    });
    return json(publicState(env, (await store.get(id)).state));
  }
  if (path === '/api/logout' && request.method === 'POST') return json({ ok: true }, 200, { 'Set-Cookie': 'bhai_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0' });
  return json({ error: 'That action is unavailable.' }, 404);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(request);
    let cookie;
    try {
      if (!env.STORE) requireConfig(env, ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY'], 'Hosted account storage needs configuration. For a secret-free local start, run npm start.');
      const store = storeFor(env);
      if (url.pathname.startsWith('/api/voice/')) {
        if (request.method !== 'POST') throw new UserError('Calling callbacks use POST.', 405);
        return await handleVoice(request, env, store, ctx);
      }
      if (request.method !== 'GET') {
        const origin = request.headers.get('origin');
        if (origin) {
          let source;
          try { source = new URL(origin); } catch { throw new UserError('Please reopen Bhai before sending this request.', 403); }
          if (source.host !== url.host) throw new UserError('Please reopen Bhai before sending this request.', 403);
        }
        if (request.headers.get('sec-fetch-site') === 'cross-site') throw new UserError('Please send this request from Bhai.', 403);
      }
      if (url.pathname === '/api/call-audio') return await callAudio(request, env, store);
      const identity = await session(request, store);
      cookie = identity.cookie;
      const response = await routeApi(request, env, store, ctx, identity.id);
      if (cookie) response.headers.set('Set-Cookie', cookie);
      response.headers.set('X-Content-Type-Options', 'nosniff');
      response.headers.set('Referrer-Policy', 'no-referrer');
      return response;
    } catch (error) {
      const message = error instanceof UserError || error instanceof Conflict ? error.message : 'Bhai could not finish. Please retry. Your action has not been confirmed.';
      return json({ error: message }, error.status || 500, cookie ? { 'Set-Cookie': cookie } : {});
    }
  },
  async scheduled(event, env, ctx) { ctx.waitUntil(dispatchDue(env, storeFor(env))); },
  async queue(batch, env) {
    const store = storeFor(env);
    for (const message of batch.messages) {
      try { await processCallTurn(env, store, message.body, processMessage); message.ack(); }
      catch { message.retry({ delaySeconds: 60 }); }
    }
  },
};
