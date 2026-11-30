const encoder = new TextEncoder();

export class UserError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

export function requireConfig(env, keys, message) {
  if (keys.some((key) => !env[key])) throw new UserError(message, 503);
}

export async function openai(env, path, body, multipart = false) {
  requireConfig(env, ['OPENAI_API_KEY'], 'The account owner needs to connect OpenAI. Please retry later or use typed input.');
  const response = await fetch(`https://api.openai.com/v1/${path}`, {
    method: 'POST', headers: { Authorization: `Bearer ${env.OPENAI_API_KEY}`, ...(multipart ? {} : { 'Content-Type': 'application/json' }) },
    body: multipart ? body : JSON.stringify(body), signal: AbortSignal.timeout(55000),
  });
  if (!response.ok) throw new UserError(`The AI provider could not finish (${response.status}). Please retry or type.`, 502);
  return response;
}

export function base64(bytes) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

export async function sha256(value) {
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(value)))].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function hmac(secret, value, algorithm = 'SHA-256') {
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: algorithm }, false, ['sign']);
  return base64(new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(value))));
}

export function equal(a = '', b = '') {
  let difference = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) difference |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return difference === 0;
}

export async function encrypt(env, text) {
  requireConfig(env, ['APP_ENCRYPTION_KEY'], 'The account owner needs to configure encrypted account storage.');
  const raw = await crypto.subtle.digest('SHA-256', encoder.encode(env.APP_ENCRYPTION_KEY));
  const key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, encoder.encode(text));
  return `${base64(iv)}.${base64(new Uint8Array(ciphertext))}`;
}

export async function decrypt(env, text) {
  const [iv, ciphertext] = text.split('.').map((part) => Uint8Array.from(atob(part), (c) => c.charCodeAt(0)));
  const raw = await crypto.subtle.digest('SHA-256', encoder.encode(env.APP_ENCRYPTION_KEY));
  const key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['decrypt']);
  return new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ciphertext));
}

export async function transcribe(env, audio, language = 'hi') {
  if (audio.size > 20 * 1024 * 1024 || audio.size < 100) throw new UserError('Please use a clear voice note under 20 MB.');
  if (env.STT_PROVIDER === 'openai') {
    const form = new FormData();
    form.append('file', audio, 'voice.wav');
    form.append('model', env.OPENAI_TRANSCRIBE_MODEL || 'gpt-transcribe');
    form.append('prompt', 'Hindi, English and Hinglish conversation. Preserve the speaker’s language, names, amounts and times.');
    return (await (await openai(env, 'audio/transcriptions', form, true)).json()).text;
  }
  requireConfig(env, ['WISPR_API_KEY'], 'Wispr transcription is not connected. Please retry later or type your message.');
  const response = await fetch('https://platform-api.wisprflow.ai/api/v1/dash/api', {
    method: 'POST', headers: { Authorization: `Bearer ${env.WISPR_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ audio: base64(new Uint8Array(await audio.arrayBuffer())), language: language === 'en' ? ['en'] : ['hi', 'en'], context: { app: { type: 'ai', name: 'Bhai' } } }),
    signal: AbortSignal.timeout(55000),
  });
  if (!response.ok) throw new UserError('Wispr could not transcribe this. Please retry or type your message.', 502);
  return (await response.json()).text;
}

export async function speech(env, text) {
  return openai(env, 'audio/speech', { model: env.OPENAI_TTS_MODEL || 'gpt-4o-mini-tts-2025-12-15', voice: 'coral', input: text.slice(0, 3500), instructions: 'Speak warmly and briefly. Pronounce Hindi and Indian names naturally.', response_format: 'mp3' });
}

export async function twilio(env, resource, values, method = 'POST') {
  requireConfig(env, ['TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN'], 'Calling is not connected. Your reminder has not been delivered.');
  const response = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${env.TWILIO_ACCOUNT_SID}/${resource}`, {
    method, headers: { Authorization: `Basic ${btoa(`${env.TWILIO_ACCOUNT_SID}:${env.TWILIO_AUTH_TOKEN}`)}`, ...(method === 'POST' ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}) },
    ...(values ? { body: new URLSearchParams(values) } : {}), signal: AbortSignal.timeout(12000),
  });
  if (!response.ok) throw new UserError(`The calling provider rejected this request (${response.status}). Check number permissions and account eligibility.`, 502);
  return response.json();
}

export async function verifyTwilio(request, env, params) {
  requireConfig(env, ['TWILIO_AUTH_TOKEN', 'PUBLIC_URL'], 'Calling webhooks are unavailable.');
  const requestUrl = new URL(request.url);
  const url = `${env.PUBLIC_URL.replace(/\/$/, '')}${requestUrl.pathname}${requestUrl.search}`;
  const payload = url + [...params.keys()].sort().map((key) => `${key}${params.get(key)}`).join('');
  if (!equal(await hmac(env.TWILIO_AUTH_TOKEN, payload, 'SHA-1'), request.headers.get('x-twilio-signature') || '')) throw new UserError('Invalid calling-provider signature.', 403);
}
