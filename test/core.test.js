import assert from 'node:assert/strict';
import test from 'node:test';
import worker, { processMessage, publicState } from '../src/worker.js';
import { localInterpret, editDraft, draftTarget } from '../src/assistant.js';
import { dispatchDue } from '../src/calls.js';
import { LocalStore } from '../src/local-store.js';
import { mutate, newAccount } from '../src/store.js';
import { encrypt, hmac, verifyTwilio } from '../src/providers.js';
import { sendDraft } from '../src/google.js';

async function withFixedDate(callback) {
  const OriginalDate = globalThis.Date;
  const now = '2099-01-01T12:00:00.000Z';
  globalThis.Date = class extends OriginalDate {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return OriginalDate.parse(now); }
  };
  try { return await callback(); }
  finally { globalThis.Date = OriginalDate; }
}

test('secret-free reminders are blocked and explain calls are not ready', async () => {
  await withFixedDate(async () => {
    const store = new LocalStore(':memory:');
    try {
      await store.create('account');
      const result = await processMessage({}, store, 'account', {
        text: 'remind me to take medicine tomorrow at 10 am',
        requestId: 'blocked-reminder',
      });
      const state = (await store.get('account')).state;
      assert.equal(state.reminders[0].status, 'blocked');
      assert.match(result.reply, /will not ring yet/i);
    } finally { store.db.close(); }
  });
});

test('replaying a request ID does not duplicate reminders or messages', async () => {
  await withFixedDate(async () => {
    const store = new LocalStore(':memory:');
    try {
      await store.create('account');
      const input = { text: 'remind me to take medicine tomorrow at 10 am', requestId: 'same-request' };
      await processMessage({}, store, 'account', input);
      await processMessage({}, store, 'account', input);
      const state = (await store.get('account')).state;
      assert.equal(state.reminders.length, 1);
      assert.equal(state.messages.length, 2);
    } finally { store.db.close(); }
  });
});

test('reminders can be moved and cancelled without changing their identity', async () => {
  await withFixedDate(async () => {
    const store = new LocalStore(':memory:');
    try {
      await store.create('account');
      await processMessage({}, store, 'account', {
        text: 'remind me to take medicine on January 3, 2099 at 9 am',
        requestId: 'create-reminder',
      });
      const created = (await store.get('account')).state.reminders[0];
      await processMessage({}, store, 'account', { text: 'move it to tomorrow at 10 am', requestId: 'move-reminder' });
      let reminder = (await store.get('account')).state.reminders[0];
      assert.equal(reminder.id, created.id);
      assert.notEqual(reminder.dueAt, created.dueAt);
      await processMessage({}, store, 'account', { text: 'Cancel that reminder', requestId: 'cancel-reminder' });
      reminder = (await store.get('account')).state.reminders[0];
      assert.equal(reminder.status, 'cancelled');
    } finally { store.db.close(); }
  });
});

test('draft edits invalidate old approvals and reject subject header injection', async () => {
  const store = new LocalStore(':memory:');
  const env = { APP_ENCRYPTION_KEY: 'core-test-encryption-key' };
  const id = 'draft-account';
  const draftId = 'draft-one';
  try {
    await store.create(id);
    const state = (await store.get(id)).state;
    state.drafts.push({ id: draftId, version: 1, status: 'pending', from: 'sender@example.com', to: 'recipient@example.com', subject: 'Original', body: 'A message' });
    state.presentedDraft = { id: draftId, version: 1 };
    state.google = {
      email: 'sender@example.com',
      subject: 'google-subject',
      tokens: await encrypt(env, JSON.stringify({ access_token: 'local-test-token' })),
      expiresAt: Date.now() + 3600000,
      scopes: [],
    };
    await store.save(id, 0, state);
    await mutate(store, id, (current) => {
      const draft = editDraft(current, draftId, 1, { subject: 'Updated' });
      current.presentedDraft = { id: draftId, version: draft.version };
    });

    const updated = (await store.get(id)).state;
    assert.equal(updated.drafts[0].version, 2);
    assert.throws(() => draftTarget(updated, draftId, 1), /message changed/i);
    await assert.rejects(sendDraft(env, store, id, draftId, 1), /message changed/i);

    const injection = structuredClone(updated);
    assert.throws(() => editDraft(injection, draftId, 2, { subject: 'Updated\r\nBcc: victim@example.com' }), /recipient, subject and message/i);
  } finally { store.db.close(); }
});

test('local reminder interpretation uses the Asia/Kolkata offset', () => {
  const result = localInterpret(newAccount(), 'remind me tomorrow at 10 am', new Date('2099-01-01T12:00:00.000Z'));
  assert.equal(result.dueAt, '2099-01-02T04:30:00.000Z');
});

test('public state omits Google tokens, phone challenges, and active requests', () => {
  const state = {
    ...newAccount(),
    google: { email: 'user@example.com', tokens: 'google-token-secret' },
    phoneChallenge: { id: 'phone-challenge-secret' },
    activeRequest: { id: 'active-request-secret' },
  };
  const visible = publicState({}, state);
  const serialized = JSON.stringify(visible);
  assert.equal(visible.googleEmail, 'user@example.com');
  assert.equal(serialized.includes('google-token-secret'), false);
  assert.equal(serialized.includes('phoneChallenge'), false);
  assert.equal(serialized.includes('phone-challenge-secret'), false);
  assert.equal(serialized.includes('activeRequest'), false);
  assert.equal(serialized.includes('active-request-secret'), false);
});

test('browser sessions are isolated and cross-origin POSTs are rejected', async () => {
  await withFixedDate(async () => {
    const store = new LocalStore(':memory:');
    const env = { STORE: store, ASSETS: { async fetch() { return new Response('asset'); } } };
    try {
      const requestState = () => worker.fetch(new Request('http://bhai.test/api/state'), env, {});
      const firstResponse = await requestState();
      const secondResponse = await requestState();
      const firstCookie = firstResponse.headers.get('set-cookie').split(';')[0];
      const secondCookie = secondResponse.headers.get('set-cookie').split(';')[0];
      assert.notEqual(firstCookie, secondCookie);

      const postReminder = (cookie, text, requestId) => worker.fetch(new Request('http://bhai.test/api/message', {
        method: 'POST',
        headers: { cookie, origin: 'http://bhai.test', 'content-type': 'application/json' },
        body: JSON.stringify({ text, requestId }),
      }), env, {});
      await postReminder(firstCookie, 'remind me to call Alice tomorrow at 10 am', 'first-reminder');
      await postReminder(secondCookie, 'remind me to call Bob tomorrow at 10 am', 'second-reminder');
      const firstState = await worker.fetch(new Request('http://bhai.test/api/state', { headers: { cookie: firstCookie } }), env, {});
      const secondState = await worker.fetch(new Request('http://bhai.test/api/state', { headers: { cookie: secondCookie } }), env, {});
      const firstReminders = (await firstState.json()).reminders;
      const secondReminders = (await secondState.json()).reminders;
      assert.equal(firstReminders.length, 1);
      assert.equal(secondReminders.length, 1);
      assert.match(firstReminders[0].title, /Alice/i);
      assert.match(secondReminders[0].title, /Bob/i);

      const crossOrigin = await worker.fetch(new Request('http://bhai.test/api/message', {
        method: 'POST',
        headers: { origin: 'http://attacker.test', 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'hello', requestId: 'cross-origin' }),
      }), env, {});
      assert.equal(crossOrigin.status, 403);
    } finally { store.db.close(); }
  });
});

test('Twilio signatures cover the full URL and sorted parameters', async () => {
  const env = { PUBLIC_URL: 'https://public.example', TWILIO_AUTH_TOKEN: 'local-test-token' };
  const params = new URLSearchParams([['CallSid', 'CA123'], ['CallStatus', 'in-progress']]);
  const requestUrl = 'https://public.example/api/voice/start?account=account&run=run';
  const payload = requestUrl + [...params.keys()].sort().map((key) => `${key}${params.get(key)}`).join('');
  const signature = await hmac(env.TWILIO_AUTH_TOKEN, payload, 'SHA-1');
  const request = new Request(requestUrl, { method: 'POST', headers: { 'x-twilio-signature': signature }, body: params });
  await verifyTwilio(request, env, params);

  const alteredUrl = new Request(`${requestUrl}&extra=changed`, { method: 'POST', headers: { 'x-twilio-signature': signature }, body: params });
  await assert.rejects(verifyTwilio(alteredUrl, env, params), /Invalid calling-provider signature/i);
});

test('dispatch without provider configuration leaves due reminders scheduled', async () => {
  const store = new LocalStore(':memory:');
  try {
    await store.create('due-account');
    await mutate(store, 'due-account', (state) => {
      state.reminders.push({ id: 'due-reminder', title: 'Check', dueAt: new Date(Date.now() - 60000).toISOString(), version: 1, status: 'scheduled' });
    });
    await dispatchDue({}, store);
    const state = (await store.get('due-account')).state;
    assert.equal(state.reminders[0].status, 'scheduled');
    assert.equal(state.calls.length, 0);
  } finally { store.db.close(); }
});
