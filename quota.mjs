// No dependencies. Shared by the magpie hook, CLI and tests.
const ROUTES = {
  v8: { list: '/v8/management/credentials', call: '/v8/management/requests/api-call' },
  v0: { list: '/v0/management/auth-files', call: '/v0/management/api-call' },
};
const FAMILIES = new Set(['claude', 'codex']);
const str = v => typeof v === 'string' ? v.trim() : '';
const obj = v => v && typeof v === 'object' && !Array.isArray(v);
const num = v => typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined;
const first = (...values) => values.map(str).find(Boolean) || '';
export class QuotaError extends Error { constructor(message, status) { super(message); this.status = status; } }
export const errorText = e => e instanceof QuotaError ? e.message : 'Unexpected quota error';

export function normalizeBase(value, allowInsecure = false) {
  let url;
  try { url = new URL(str(value)); } catch { throw new QuotaError('Enter a valid CLIProxyAPI server URL'); }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash)
    throw new QuotaError('Use an HTTP(S) server URL without credentials, query or fragment');
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol === 'http:' && !loopback && !allowInsecure)
    throw new QuotaError('Remote HTTP is disabled; use HTTPS or an SSH tunnel');
  url.pathname = url.pathname.replace(/\/+$/, '').replace(/\/(?:v0|v8)\/management$/, '').replace(/\/v1$/, '');
  return url.toString().replace(/\/+$/, '');
}

export function settings(raw = {}) {
  const key = str(raw.managementKey ?? raw.key);
  if (!key || /[\r\n]/.test(key)) throw new QuotaError('A valid CLIProxyAPI management key is required');
  const version = raw.version || 'auto';
  if (!['auto', 'v8', 'v0'].includes(version)) throw new QuotaError('Management API version must be auto, v8 or v0');
  const allowInsecure = raw.allowInsecure === true || raw.allowInsecure === 'yes';
  return { baseURL: normalizeBase(raw.baseURL, allowInsecure), managementKey: key, version, allowInsecure };
}

async function request(cfg, path, body, fetcher, signal) {
  const timeout = AbortSignal.timeout(8000);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let res;
  try {
    res = await fetcher(cfg.baseURL + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { Authorization: `Bearer ${cfg.managementKey}`, Accept: 'application/json',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: combined, redirect: 'error',
    });
  } catch { throw new QuotaError(combined.aborted ? 'CLIProxyAPI request timed out or was cancelled' : 'Cannot reach CLIProxyAPI (network, TLS or redirect error)'); }
  if (!res.ok) throw new QuotaError(`CLIProxyAPI management HTTP ${res.status}`, res.status);
  try { return await res.json(); } catch { throw new QuotaError('CLIProxyAPI returned invalid JSON'); }
}

function accountRows(payload) {
  if (!Array.isArray(payload?.files)) throw new QuotaError('CLIProxyAPI account list has an unexpected format');
  return payload.files.filter(obj).map(row => {
    const provider = first(row.provider, row.type).toLowerCase();
    const index = first(row.auth_index, row.authIndex, row.AuthIndex);
    const stableId = first(row.id, row.name, index);
    const tokenInfo = obj(row.id_token) ? row.id_token : {};
    const nested = obj(tokenInfo['https://api.openai.com/auth']) ? tokenInfo['https://api.openai.com/auth'] : {};
    const accountType = first(row.account_type, row.accountType, row.auth_type, row.authType).toLowerCase().replace(/[\s_-]/g, '');
    return {
      provider, index, stableId,
      name: first(row.name, row.id, index),
      label: first(row.email, row.label, row.account, tokenInfo.email, row.name, row.id, index),
      plan: first(row.plan_type, row.plan, tokenInfo.plan_type, tokenInfo.chatgpt_plan_type, nested.chatgpt_plan_type),
      accountId: first(row.chatgpt_account_id, row.account_id, tokenInfo.chatgpt_account_id, tokenInfo.account_id, nested.chatgpt_account_id),
      disabled: row.disabled === true || row.status === 'disabled',
      unavailable: row.unavailable === true,
      apiKey: ['apikey', 'key'].includes(accountType),
    };
  }).filter(row => FAMILIES.has(row.provider) && row.index && row.stableId && !row.apiKey);
}

export async function discover(cfg, { fetcher = fetch, signal } = {}) {
  const versions = cfg.version === 'auto' ? ['v8', 'v0'] : [cfg.version];
  for (const version of versions) {
    try {
      const data = await request(cfg, ROUTES[version].list, undefined, fetcher, signal);
      return { version, accounts: accountRows(data) };
    } catch (e) {
      if (version === 'v8' && versions.length === 2 && [404, 405, 501].includes(e.status)) continue;
      throw e;
    }
  }
  throw new QuotaError('No supported management API found');
}

export function selectAccount(accounts, provider, selector, stableOnly = false) {
  const q = str(selector);
  const found = accounts.filter(a => a.provider === provider && (stableOnly ? a.stableId === q : [a.stableId, a.name, a.index].includes(q)));
  if (found.length !== 1) throw new QuotaError(found.length ? 'Account selector is ambiguous; use an exact unique credential id' : 'Account not found on CLIProxyAPI; check the credential name or id');
  return found[0];
}

function iso(value) {
  if (value === null || value === undefined || value === '') return undefined;
  const n = typeof value === 'number' ? value : typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value) ? Number(value) : undefined;
  const date = n !== undefined ? new Date(n < 1e12 ? n * 1000 : n) : typeof value === 'string' ? new Date(value) : null;
  return date && Number.isFinite(date.getTime()) && date.getTime() > 0 ? date.toISOString() : undefined;
}
function resets(w, now) {
  return iso(w.reset_at ?? w.resets_at) ?? (num(w.reset_after_seconds) !== undefined ? iso(now + w.reset_after_seconds * 1000) : undefined);
}
function spanName(span, fallback) {
  if (span === 18000) return '5 hours';
  if (span === 604800) return '7 days';
  if (span >= 2419200 && span <= 2678400) return 'Monthly';
  if (span && span % 86400 === 0) return `${span / 86400} days`;
  if (span && span % 3600 === 0) return `${span / 3600} hours`;
  return fallback;
}
function windowResult(name, used, resetAt, span, extra = {}) {
  if (num(used) === undefined) return null;
  return { name, used, ...(resetAt ? { resetsAt: resetAt } : {}), ...(span > 0 ? { span } : {}), ...extra };
}
function requireWindows(windows) {
  if (!windows.length) throw new QuotaError('Upstream returned no recognized subscription quota windows');
}

export function parseClaude(body, account = {}) {
  if (!obj(body)) throw new QuotaError('Claude quota response is not an object');
  const windows = [];
  const recognized = { five_hour: '5 hours', seven_day: '7 days' };
  for (const [key, w] of Object.entries(body)) {
    if (!obj(w) || !(key === 'five_hour' || /^seven_day(?:_[a-z0-9_]+)?$/.test(key))) continue;
    const span = key === 'five_hour' ? 18000 : 604800;
    const suffix = key.startsWith('seven_day_') ? key.slice(10) : '';
    const name = recognized[key] || `7 days · ${suffix.replaceAll('_', ' ')}`;
    const model = /^(opus|sonnet|haiku)$/.test(suffix) ? suffix : '';
    const result = windowResult(name, w.utilization, iso(w.resets_at), span,
      model ? { model } : suffix ? { aside: true } : {});
    if (result) windows.push(result);
  }
  requireWindows(windows);
  const plan = first(body.plan_type, body.plan, account.plan);
  return { ...(plan ? { plan } : {}), windows };
}

export function parseCodex(body, account = {}, now = Date.now()) {
  if (!obj(body)) throw new QuotaError('Codex quota response is not an object');
  const windows = [];
  function addRate(rate, label = '', aside = false) {
    if (!obj(rate)) return;
    for (const [field, fallback] of [['primary_window', 'Primary'], ['secondary_window', 'Secondary']]) {
      const w = rate[field];
      if (!obj(w)) continue;
      const span = num(w.limit_window_seconds);
      const name = [label, spanName(span, fallback)].filter(Boolean).join(' · ');
      const result = windowResult(name, w.used_percent, resets(w, now), span, aside ? { aside: true } : {});
      if (result) windows.push(result);
    }
  }
  addRate(body.rate_limit);
  addRate(body.code_review_rate_limit, 'Code review', true);
  if (Array.isArray(body.additional_rate_limits)) {
    body.additional_rate_limits.forEach((r, i) => {
      if (obj(r)) addRate(r.rate_limit, first(r.limit_name, r.metered_feature, `Additional ${i + 1}`), true);
    });
  }
  requireWindows(windows);
  const plan = first(body.plan_type, account.plan);
  // Credits are a separate optional balance. Never infer it from percentages.
  const credits = body.credits;
  let balance;
  if (obj(credits) && credits.unlimited === true) balance = 'Unlimited credits';
  else if (obj(credits) && (num(credits.balance) !== undefined || (typeof credits.balance === 'string' && /^\d+(?:\.\d+)?$/.test(credits.balance)))) balance = `${credits.balance} credits`;
  return { ...(plan ? { plan } : {}), ...(balance ? { balance } : {}), windows };
}

export async function accountQuota(cfg, version, account, { fetcher = fetch, signal } = {}) {
  if (!FAMILIES.has(account.provider) || !account.index || !ROUTES[version]) throw new QuotaError('Invalid quota account');
  if (account.disabled) throw new QuotaError('This credential is disabled on CLIProxyAPI');
  const claude = account.provider === 'claude';
  const header = { Authorization: 'Bearer $TOKEN$', Accept: 'application/json' };
  if (claude) header['anthropic-beta'] = 'oauth-2025-04-20';
  else {
    header['Content-Type'] = 'application/json';
    header['User-Agent'] = 'codex_cli_rs/0.76.0';
    if (account.accountId) header['ChatGPT-Account-Id'] = account.accountId;
  }
  // The only permitted outbound URLs. The token is expanded on CLIProxyAPI, not here.
  const data = await request(cfg, ROUTES[version].call, {
    auth_index: account.index, method: 'GET',
    url: claude ? 'https://api.anthropic.com/api/oauth/usage' : 'https://chatgpt.com/backend-api/wham/usage',
    header,
  }, fetcher, signal);
  if (!obj(data) || typeof data.status_code !== 'number') throw new QuotaError('Unexpected CLIProxyAPI api-call response');
  if (data.status_code < 200 || data.status_code >= 300)
    throw new QuotaError(`${claude ? 'Claude' : 'Codex'} quota endpoint HTTP ${data.status_code}`, data.status_code);
  let body;
  try { body = typeof data.body === 'string' ? JSON.parse(data.body) : data.body; }
  catch { throw new QuotaError('Upstream quota response is not JSON'); }
  const parsed = claude ? parseClaude(body, account) : parseCodex(body, account);
  return { ...parsed, user: account.label };
}

export async function readQuota(cfg, family, stableId, opts = {}) {
  const { version, accounts } = await discover(cfg, opts);
  return accountQuota(cfg, version, selectAccount(accounts, family, stableId, true), opts);
}
