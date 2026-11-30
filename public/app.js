import { toWav } from './audio.js';

const $ = (id) => document.getElementById(id);
const copy = {
  hi: { greeting: 'आपका काम, याद से।', question: 'आज किस काम के लिए याद दिलाऊँ?', intro: 'आराम से बोलिए। मैं सुन रहा हूँ।', ready: 'बोलने के लिए दबाइए', placeholder: 'या यहाँ लिखिए…', notes: 'वॉइस नोट जोड़ें', tasks: 'आपके काम', listening: 'सुन रहा हूँ… पूरा होने पर फिर दबाइए', waiting: 'आपकी बात समझ रहा हूँ…', offline: 'इंटरनेट बंद है। कोई काम भेजा या शेड्यूल नहीं हुआ।' },
  en: { greeting: 'One less thing to remember.', question: 'What can I remind you about today?', intro: 'Say it the way you would to a friend.', ready: 'Tap to speak', placeholder: 'Or write here…', notes: 'Add a voice note', tasks: 'Your reminders', listening: 'Listening… tap again when finished', waiting: 'Understanding your message…', offline: 'You’re offline. Nothing has been sent or scheduled.' },
  hinglish: { greeting: 'Aapka kaam, yaad se.', question: 'Aaj kis kaam ke liye yaad dilaun?', intro: 'Aaram se boliye. Main sun raha hoon.', ready: 'Bolne ke liye dabaiye', placeholder: 'Ya yahan likhiye…', notes: 'Voice note jodein', tasks: 'Aapke kaam', listening: 'Sun raha hoon… ho jaye toh phir dabaiye', waiting: 'Aapki baat samajh raha hoon…', offline: 'Internet band hai. Koi kaam bheja ya schedule nahi hua.' },
};
let state = { messages: [], reminders: [], drafts: [], configured: {} };
let language = localStorage.getItem('bhai-language') || 'hi';
let recorder;
let stream;
let stopTimer;
let audioForRetry;
let installEvent;
let busy = false;
let pendingSubmission;
let phoneChallenge;

function notice(message = '') {
  $('connection').textContent = message;
  $('connection').hidden = !message;
}

async function api(path, body, options = {}) {
  if (!navigator.onLine) throw new Error(copy[language].offline);
  const response = await fetch(path, {
    credentials: 'same-origin',
    ...options,
    ...(body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || 'Bhai could not finish. Please retry.');
  return data;
}

function element(tag, content, className) {
  const node = document.createElement(tag);
  node.textContent = content;
  if (className) node.className = className;
  return node;
}

function updateLanguage() {
  const text = copy[language];
  document.documentElement.lang = language === 'hi' ? 'hi' : 'en';
  $('language').value = language;
  $('greeting').textContent = text.greeting;
  $('question').textContent = text.question;
  $('intro').textContent = text.intro;
  $('voice-state').textContent = text.ready;
  $('message').placeholder = text.placeholder;
  $('audio-label').textContent = text.notes;
  $('reminders-heading').textContent = text.tasks;
  if (!navigator.onLine) notice(text.offline);
}

function render() {
  $('welcome').hidden = state.messages.length > 0;
  $('conversation').replaceChildren(...state.messages.map((m) => element('div', m.text, `bubble ${m.role}`)));
  $('reminders-section').hidden = !state.reminders.length;
  $('reminders').replaceChildren(...state.reminders.map((reminder) => {
    const card = element('article', '', 'reminder');
    const time = new Date(reminder.dueAt).toLocaleString(language === 'hi' ? 'hi-IN' : 'en-IN', { timeZone: reminder.timezone || 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' });
    card.append(element('strong', reminder.title), element('small', `${time} · ${reminder.timezone || 'Asia/Kolkata'}\n${reminder.status}${reminder.recurrence ? ` · ${reminder.recurrence}` : ''}${reminder.outcome ? ` · ${reminder.outcome}` : ''}`));
    return card;
  }));
  $('drafts').replaceChildren(...state.drafts.filter((d) => d.status !== 'dismissed').map(renderDraft));
  $('account-status').textContent = state.googleEmail ? `Connected Google account · ${state.googleEmail}` : 'Google is disconnected.';
  if (state.configured.transcription === false) notice('Voice needs provider configuration. You can type while the account owner connects it.');
}

function renderDraft(draft) {
  const card = element('article', '', 'draft');
  card.append(element('h2', draft.status === 'sent' ? 'Email sent' : 'Review this email'), element('small', draft.trigger || 'Prepared from content you authorized.'), element('p', `From · ${draft.from}`));
  for (const [key, label] of [['to', 'To'], ['subject', 'Subject'], ['body', 'Message']]) {
    const wrapper = element('label', label);
    const input = document.createElement(key === 'body' ? 'textarea' : 'input');
    input.value = draft[key];
    input.disabled = draft.status !== 'pending';
    input.dataset.field = key;
    wrapper.append(input);
    card.append(wrapper);
  }
  card.append(element('small', `Version ${draft.version} · ${draft.status}`));
  if (draft.status !== 'pending') return card;
  const actions = element('div', '', 'draft-actions');
  for (const [action, label] of [['save', 'Save changes'], ['approve', 'Approve this version & send'], ['dismiss', 'Dismiss']]) {
    const button = element('button', label, action === 'dismiss' ? 'text-button' : 'secondary');
    button.onclick = async () => {
      const changes = Object.fromEntries([...card.querySelectorAll('[data-field]')].map((input) => [input.dataset.field, input.value]));
      const changed = Object.keys(changes).some((key) => changes[key] !== draft[key]);
      if (action === 'approve' && changed) {
        notice('Save your changes first, then approve the updated version.');
        return;
      }
      button.disabled = true;
      try {
        state = await api(`/api/drafts/${draft.id}/${action}`, { version: draft.version, ...changes });
        render();
      } catch (error) {
        notice(error.message);
      } finally {
        button.disabled = false;
      }
    };
    actions.append(button);
  }
  card.append(actions);
  return card;
}

async function refresh() {
  try {
    state = await api('/api/state');
    render();
  } catch (error) {
    notice(error.message);
  }
}

async function sendMessage(text, source = 'typed', requestId = crypto.randomUUID()) {
  if (busy) return;
  busy = true;
  $('send').disabled = true;
  $('mic').disabled = true;
  $('voice-state').textContent = copy[language].waiting;
  notice();
  try {
    if (pendingSubmission?.text !== text) pendingSubmission = { text, source, language, requestId };
    const result = await api('/api/message', pendingSubmission);
    pendingSubmission = undefined;
    state = result.state;
    render();
    $('message').value = '';
    if (result.needsPhone) {
      $('phone-dialog').showModal();
    }
    if (result.needsGoogle) $('privacy').showModal();
    if (result.reply && state.configured.tts) await playReply(result.reply);
  } catch (error) {
    notice(error.message);
    $('message').value = text;
  } finally {
    busy = false;
    $('send').disabled = false;
    $('mic').disabled = false;
    $('voice-state').textContent = copy[language].ready;
  }
}

async function playReply(text) {
  const response = await fetch('/api/speak', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text }) });
  if (!response.ok) return;
  const url = URL.createObjectURL(await response.blob());
  const audio = new Audio(url);
  audio.onended = () => URL.revokeObjectURL(url);
  audio.onerror = () => URL.revokeObjectURL(url);
  try { await audio.play(); } catch { URL.revokeObjectURL(url); }
}

async function transcribe(blob) {
  audioForRetry = blob;
  $('retry-audio').hidden = true;
  $('voice-state').textContent = copy[language].waiting;
  $('mic').disabled = true;
  try {
    const wav = await toWav(blob);
    const form = new FormData();
    form.append('audio', wav, 'voice.wav');
    form.append('language', language);
    const result = await api('/api/transcribe', undefined, { method: 'POST', body: form });
    if (!result.text?.trim()) throw new Error('I could not hear words. Please try again or type.');
    audioForRetry = undefined;
    await sendMessage(result.text, 'voice');
  } catch (error) {
    notice(error.message);
    $('retry-audio').hidden = false;
  } finally {
    $('mic').disabled = false;
    $('voice-state').textContent = copy[language].ready;
  }
}

function stopRecording() {
  clearTimeout(stopTimer);
  if (recorder?.state === 'recording') recorder.stop();
  stream?.getTracks().forEach((track) => track.stop());
  $('mic').setAttribute('aria-pressed', 'false');
  $('mic').setAttribute('aria-label', 'Start speaking');
}

$('mic').onclick = async () => {
  if (recorder?.state === 'recording') return stopRecording();
  if (!navigator.onLine) return notice(copy[language].offline);
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const chunks = [];
    recorder = new MediaRecorder(stream);
    recorder.ondataavailable = (event) => { if (event.data.size) chunks.push(event.data); };
    recorder.onstop = () => transcribe(new Blob(chunks, { type: recorder.mimeType }));
    recorder.onerror = () => { stopRecording(); notice('Recording failed. Please try again or type.'); };
    recorder.start();
    stopTimer = setTimeout(stopRecording, 90000);
    $('mic').setAttribute('aria-pressed', 'true');
    $('mic').setAttribute('aria-label', 'Stop recording');
    $('voice-state').textContent = copy[language].listening;
    notice();
  } catch (error) {
    stream?.getTracks().forEach((track) => track.stop());
    notice(error.name === 'NotAllowedError' ? 'Microphone permission is off. You can enable it in site settings, or type below.' : 'Microphone unavailable. Please add a voice note or type below.');
  }
};
$('retry-audio').onclick = () => audioForRetry && transcribe(audioForRetry);
$('audio-file').onchange = () => {
  const file = $('audio-file').files[0];
  if (file) transcribe(file);
  $('audio-file').value = '';
};
$('composer').onsubmit = (event) => { event.preventDefault(); if ($('message').value.trim()) sendMessage($('message').value.trim()); };
$('language').onchange = async () => {
  language = $('language').value;
  localStorage.setItem('bhai-language', language);
  updateLanguage();
  try { await api('/api/preferences', { language }); } catch (error) { notice(error.message); }
};
$('privacy-open').onclick = () => $('privacy').showModal();
$('phone-back').onclick = () => $('phone-dialog').close();
$('phone-form').onsubmit = async (event) => {
  event.preventDefault();
  try {
    if (!phoneChallenge) {
      const result = await api('/api/phone/start', { phone: $('phone-number').value, consent: $('phone-consent').checked });
      phoneChallenge = result.challenge;
      const label = element('label', 'Verification code');
      const code = document.createElement('input');
      code.id = 'phone-code';
      code.autocomplete = 'one-time-code';
      code.inputMode = 'numeric';
      code.required = true;
      label.append(code);
      $('phone-form').prepend(label);
      return;
    }
    await api('/api/phone/verify', { challenge: phoneChallenge, code: $('phone-code').value });
    $('phone-dialog').close();
    phoneChallenge = undefined;
    $('phone-code').parentElement.remove();
    await refresh();
  } catch (error) { notice(error.message); }
};
$('connect-google').onclick = () => { location.href = '/api/google/start'; };
$('logout').onclick = async () => { await api('/api/logout', {}); location.reload(); };
window.addEventListener('offline', () => notice(copy[language].offline));
window.addEventListener('online', () => { notice(); refresh(); });
document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); else stopRecording(); });
window.addEventListener('beforeinstallprompt', (event) => { event.preventDefault(); installEvent = event; $('install').hidden = false; });
$('install').onclick = async () => { await installEvent?.prompt(); $('install').hidden = true; };
const shared = new URL(location.href).searchParams;
if (shared.has('text') || shared.has('url') || shared.has('title')) {
  $('message').value = [shared.get('title'), shared.get('text'), shared.get('url')].filter(Boolean).join('\n');
  history.replaceState({}, '', '/');
}
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
updateLanguage();
await refresh();
if (new URL(location.href).searchParams.get('google') === 'connected') {
  history.replaceState({}, '', '/');
  try {
    const result = await api('/api/google/resume', {});
    state = result.state;
    render();
    if (result.reply && state.configured.tts) await playReply(result.reply);
  } catch (error) { notice(error.message); }
}
