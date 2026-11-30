export function newAccount() {
  return { language: 'hi', timezone: 'Asia/Kolkata', messages: [], reminders: [], drafts: [], calls: [], processed: [], phone: null, google: null };
}

export function nextDue(state) {
  return state.reminders.filter((r) => r.status === 'scheduled').map((r) => r.dueAt).sort()[0] || null;
}

export class Conflict extends Error {
  constructor() { super('Your account changed while this was processing. Please review the latest state and retry.'); this.status = 409; }
}

export async function mutate(store, id, change) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const account = await store.get(id);
    if (!account) throw new Error('Account unavailable. Please reopen Bhai.');
    const result = change(account.state);
    if (await store.save(id, account.version, account.state)) return result;
  }
  throw new Conflict();
}

export class SupabaseStore {
  constructor(env) { this.url = env.SUPABASE_URL; this.key = env.SUPABASE_SERVICE_ROLE_KEY; }
  async request(path, options = {}) {
    const response = await fetch(`${this.url}/rest/v1/${path}`, {
      ...options,
      headers: { apikey: this.key, Authorization: `Bearer ${this.key}`, 'Content-Type': 'application/json', ...options.headers },
    });
    if (!response.ok) throw new Error('Account storage is unavailable. Nothing was confirmed.');
    const text = await response.text();
    return text ? JSON.parse(text) : null;
  }
  async get(id) { return (await this.request(`bhai_accounts?id=eq.${encodeURIComponent(id)}&select=version,state`))[0] || null; }
  async create(id) {
    await this.request('bhai_accounts', { method: 'POST', headers: { Prefer: 'resolution=ignore-duplicates,return=minimal' }, body: JSON.stringify({ id, state: newAccount() }) });
  }
  async save(id, version, state) {
    return this.request('rpc/bhai_save_account', { method: 'POST', body: JSON.stringify({ account_id: id, expected_version: version, new_state: state, due: nextDue(state) }) });
  }
  async findPhone(phone) { return (await this.request(`bhai_accounts?phone=eq.${encodeURIComponent(phone)}&select=id,version,state`))[0] || null; }
  async due(now) { return this.request(`bhai_accounts?next_due=lte.${encodeURIComponent(now)}&select=id&limit=30`); }
}
