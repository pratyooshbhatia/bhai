import { callReady } from './assistant.js';
import { mutate } from './store.js';
import { hmac, equal, speech, transcribe, twilio, UserError, verifyTwilio } from './providers.js';
import { telephoneWav } from './wav.js';

const escapeXml = (text) => String(text).replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[c]);
const xml = (body) => new Response(`<?xml version="1.0" encoding="UTF-8"?><Response>${body}</Response>`, { headers: { 'Content-Type': 'text/xml; charset=utf-8' } });
const voiceUrl = (env, route, id, runId) => `${env.PUBLIC_URL}/api/voice/${route}?account=${encodeURIComponent(id)}&run=${encodeURIComponent(runId)}`;

async function playAndListen(env, id, run) {
  const expires = Date.now() + 10 * 60000;
  const payload = `${id}|${run.id}|${run.replyVersion}|${expires}`;
  const signature = await hmac(env.APP_ENCRYPTION_KEY, payload);
  const audioUrl = `${env.PUBLIC_URL}/api/call-audio?${new URLSearchParams({ account: id, run: run.id, version: String(run.replyVersion), expires: String(expires), signature })}`;
  return xml(`<Play>${escapeXml(audioUrl)}</Play><Record action="${escapeXml(voiceUrl(env, 'turn', id, run.id))}" method="POST" maxLength="60" timeout="3" playBeep="true" transcribe="false" trim="trim-silence"/><Redirect method="POST">${escapeXml(voiceUrl(env, 'again', id, run.id))}</Redirect>`);
}

export async function dispatchDue(env, store) {
  for (const { id } of await store.due(new Date().toISOString())) {
    const snapshot = await store.get(id);
    if (!callReady(env, snapshot.state)) continue;
    const candidates = snapshot.state.reminders.filter((r) => r.status === 'scheduled' && r.dueAt <= new Date().toISOString());
    for (const reminder of candidates) {
      let run;
      await mutate(store, id, (state) => {
        run = undefined;
        const current = state.reminders.find((r) => r.id === reminder.id);
        if (current.status !== 'scheduled' || current.version !== reminder.version) return;
        current.status = 'calling';
        current.outcome = 'Requesting a call from the provider';
        run = { id: crypto.randomUUID(), reminderId: current.id, reminderVersion: current.version, dueAt: current.dueAt, status: 'dispatching', replyVersion: 1, reply: state.language === 'hi' ? `नमस्ते, मैं भाई, आपका AI सहायक। ${current.title} का समय हो गया है। आपकी बात लिखकर समझी जाएगी। बीप के बाद बोलिए, समय बदलना हो तो बता दीजिए।` : `Hello, I’m Bhai, your AI assistant. It’s time for ${current.title}. Your speech will be transcribed. After the beep, tell me if you’d like to change the time.`, turns: {} };
        state.calls.push(run);
      });
      if (!run) continue;
      try {
        const current = (await store.get(id)).state;
        const latest = current.reminders.find((r) => r.id === reminder.id);
        if (latest.status !== 'calling' || latest.version !== run.reminderVersion) {
          await mutate(store, id, (state) => { state.calls.find((c) => c.id === run.id).status = 'cancelled'; });
          continue;
        }
        const result = await twilio(env, 'Calls.json', { To: current.phone, From: env.TWILIO_FROM_NUMBER, Url: voiceUrl(env, 'start', id, run.id), StatusCallback: voiceUrl(env, 'status', id, run.id), StatusCallbackEvent: 'completed', Timeout: '30' });
        await mutate(store, id, (state) => {
          const call = state.calls.find((c) => c.id === run.id);
          call.callSid = result.sid;
          if (call.status === 'dispatching') call.status = result.status;
          const owned = state.reminders.find((r) => r.id === reminder.id);
          if (owned.version === run.reminderVersion && owned.status === 'calling') owned.outcome = 'Call requested. Awaiting provider confirmation.';
        });
      } catch {
        await mutate(store, id, (state) => {
          const call = state.calls.find((c) => c.id === run.id);
          if (!call.callSid) {
            call.status = 'unknown';
            const owned = state.reminders.find((r) => r.id === reminder.id);
            if (owned.version === run.reminderVersion && owned.status === 'calling') {
              owned.status = 'unknown';
              owned.outcome = 'The provider did not confirm the call. Automatic retry is off to avoid duplicate calls.';
            }
          }
        });
      }
    }
  }
}

export async function handleVoice(request, env, store, ctx) {
  const url = new URL(request.url);
  const params = new URLSearchParams(await request.text());
  await verifyTwilio(request, env, params);
  let id = url.searchParams.get('account');
  let runId = url.searchParams.get('run');
  const route = url.pathname.split('/').pop();
  if (route === 'inbound') {
    const account = await store.findPhone(params.get('From'));
    if (!account) return xml('<Say>Please open Bhai and verify your number first, then call back.</Say><Hangup/>');
    id = account.id;
    runId = crypto.randomUUID();
    await mutate(store, id, (state) => {
      state.calls.push({ id: runId, callSid: params.get('CallSid'), status: 'in-progress', replyVersion: 1, reply: state.language === 'hi' ? 'नमस्ते, मैं भाई, आपका AI सहायक। आपकी बात लिखकर समझी जाएगी। बीप के बाद बताइए, क्या काम है?' : 'Hello, I’m Bhai, your AI assistant. Your speech will be transcribed. Tell me what you need after the beep.', turns: {} });
    });
  }
  const account = await store.get(id);
  const run = account?.state.calls.find((c) => c.id === runId);
  if (!run || (run.callSid && run.callSid !== params.get('CallSid'))) throw new UserError('Unknown call.', 403);
  if (route === 'status') {
    await mutate(store, id, (state) => {
      const call = state.calls.find((c) => c.id === runId);
      if (['completed', 'busy', 'failed', 'no-answer', 'canceled'].includes(call.status)) return;
      call.status = params.get('CallStatus');
      const reminder = state.reminders.find((r) => r.id === call.reminderId);
      if (!reminder || reminder.version !== call.reminderVersion || reminder.status !== 'calling') return;
      reminder.status = call.status === 'completed' ? 'completed' : 'failed';
      reminder.outcome = call.responded ? 'You spoke with Bhai on this call' : `Provider reports ${call.status}. A human response was not confirmed.`;
      if (reminder.recurrence) {
        const period = (reminder.recurrence === 'daily' ? 1 : 7) * 86400000;
        const previous = new Date(call.dueAt).getTime();
        reminder.dueAt = new Date(previous + Math.max(1, Math.ceil((Date.now() - previous + 1) / period)) * period).toISOString();
        reminder.version++;
        reminder.status = 'scheduled';
      }
    });
    return xml('');
  }
  if (route === 'turn') {
    const recordingSid = params.get('RecordingSid');
    if (!/^RE[0-9a-f]{32}$/i.test(recordingSid || '')) return playAndListen(env, id, run);
    const job = { id, runId, recordingSid };
    let enqueue = false;
    await mutate(store, id, (state) => {
      const call = state.calls.find((c) => c.id === runId);
      if (!call.turns[recordingSid]) { call.turns[recordingSid] = { status: 'queued' }; enqueue = true; }
    });
    if (enqueue) {
      if (!env.CALL_TURNS) throw new UserError('Durable call processing is not configured.', 503);
      await env.CALL_TURNS.send(job);
    }
    const poll = `${voiceUrl(env, 'reply', id, runId)}&recording=${recordingSid}&poll=0`;
    return xml(`<Pause length="2"/><Redirect method="POST">${escapeXml(poll)}</Redirect>`);
  }
  if (route === 'reply') {
    const turn = run.turns[url.searchParams.get('recording')];
    if (turn?.status === 'done') return playAndListen(env, id, run);
    const poll = Number(url.searchParams.get('poll') || 0);
    if (poll > 25) return xml('<Say>I could not finish in time. Please open Bhai to check the outcome.</Say><Hangup/>');
    url.searchParams.set('poll', String(poll + 1));
    const next = `${env.PUBLIC_URL}${url.pathname}${url.search}`;
    return xml(`<Pause length="2"/><Redirect method="POST">${escapeXml(next)}</Redirect>`);
  }
  if (route === 'start') {
    let startAllowed = false;
    await mutate(store, id, (state) => {
      startAllowed = false;
      const call = state.calls.find((c) => c.id === runId);
      if (call.reminderId) {
        const reminder = state.reminders.find((r) => r.id === call.reminderId);
        if (!reminder || reminder.version !== call.reminderVersion || reminder.status !== 'calling') return;
      }
      startAllowed = true;
      call.callSid = params.get('CallSid');
      if (call.status === 'dispatching') call.status = 'in-progress';
    });
    if (!startAllowed && run.reminderId) return xml('<Say>This reminder has changed. Please check Bhai for the current time.</Say><Hangup/>');
  }
  return playAndListen(env, id, run);
}

export async function processCallTurn(env, store, job, processMessage) {
  const { id, runId, recordingSid } = job;
  let claimed = false;
  await mutate(store, id, (state) => {
    claimed = false;
    const run = state.calls.find((c) => c.id === runId);
    const turn = run?.turns[recordingSid];
    if (!turn || turn.status === 'done') return;
    const now = Date.now();
    if (turn.status === 'processing' && turn.leaseUntil > now) throw new UserError('This call turn is already being processed.', 409);
    turn.status = 'processing';
    turn.leaseUntil = now + 180000;
    claimed = true;
  });
  if (!claimed) return;
  const snapshot = await store.get(id);
  const call = snapshot?.state.calls.find((c) => c.id === runId);
  if (!call) return;
  try {
    const response = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${env.TWILIO_ACCOUNT_SID}/Recordings/${recordingSid}.wav`, { headers: { Authorization: `Basic ${btoa(`${env.TWILIO_ACCOUNT_SID}:${env.TWILIO_AUTH_TOKEN}`)}` }, signal: AbortSignal.timeout(12000) });
    if (!response.ok) throw new UserError('The recording is still unavailable. Please say that again.');
    const wav = await telephoneWav(await response.blob());
    const text = await transcribe(env, wav, snapshot.state.language);
    if (!text?.trim()) throw new UserError('I did not hear any words. Could you say that again?');
    const result = await processMessage(env, store, id, { text, source: 'call', language: snapshot.state.language, requestId: recordingSid, callReminderId: call.reminderId });
    await mutate(store, id, (state) => {
      const run = state.calls.find((c) => c.id === runId);
      run.reply = result.reply;
      run.replyVersion++;
      run.responded = true;
      run.turns[recordingSid].status = 'done';
    });
  } catch (error) {
    await mutate(store, id, (state) => {
      const run = state.calls.find((c) => c.id === runId);
      run.reply = error instanceof UserError ? error.message : 'I could not finish that. Please check the app or say it again.';
      run.replyVersion++;
      run.turns[recordingSid].status = 'done';
    });
  }
}

export async function callAudio(request, env, store) {
  const query = new URL(request.url).searchParams;
  const id = query.get('account'), runId = query.get('run'), version = query.get('version'), expires = query.get('expires');
  if (Number(expires) < Date.now() || !equal(query.get('signature'), await hmac(env.APP_ENCRYPTION_KEY, `${id}|${runId}|${version}|${expires}`))) throw new UserError('Audio link expired.', 403);
  const run = (await store.get(id))?.state.calls.find((c) => c.id === runId);
  if (!run || run.replyVersion !== Number(version)) throw new UserError('Audio unavailable.', 404);
  const response = await speech(env, run.reply);
  return new Response(response.body, { headers: { 'Content-Type': 'audio/mpeg', 'Cache-Control': 'private, no-store' } });
}
