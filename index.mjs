import { createHash } from 'node:crypto';
import { settings, normalizeBase, discover, selectAccount, readQuota, errorText, QuotaError } from './quota.mjs';

const required = v => typeof v === 'string' && v.trim() ? undefined : 'This field is required';
const hash = text => createHash('sha256').update(text).digest('hex').slice(0, 12);
const failed = e => ({ type: 'failed', error: errorText(e) });
function saved(cfg, account) {
  return { type: 'success', key: cfg.managementKey, metadata: {
    // Unique across hubs and credential files, even for equal email addresses.
    email: `${account.stableId.slice(0, 130)} [${hash(`${cfg.baseURL}\0${account.provider}\0${account.stableId}`)}]`,
    baseURL: cfg.baseURL, stableId: account.stableId, version: cfg.version, allowInsecure: cfg.allowInsecure,
  } };
}
// The descriptor's server must match this host-configured URL before the environment key is used.
function environmentBase() {
  const value = process.env.CLIPROXY_BASE_URL;
  if (!value) throw new QuotaError('To import with the environment key, set CLIPROXY_BASE_URL to the matching server URL');
  try { return normalizeBase(value, process.env.CLIPROXY_ALLOW_INSECURE === '1'); }
  catch (e) { throw new QuotaError(`CLIPROXY_BASE_URL is invalid: ${errorText(e)}`); }
}
function makeProvider(family, name) {
  const id = `cliproxy-${family}`;
  return {
    async config(cfg) {
      cfg.provider ??= {};
      cfg.provider[id] = { name: `CLIProxyAPI · ${name}`, npm: '@ai-sdk/openai-compatible', models: {} };
    },
    auth: {
      provider: id,
      methods: [{
        type: 'api', label: `Connect CLIProxyAPI ${name} quota`,
        prompts: [
          { type: 'text', key: 'baseURL', message: 'CLIProxyAPI server URL', placeholder: 'http://127.0.0.1:8317', validate: required },
          { type: 'select', key: 'version', message: 'Management API version', options: [
            { label: 'Auto (v8, then v0)', value: 'auto' }, { label: 'v8', value: 'v8' }, { label: 'v0', value: 'v0' },
          ] },
          { type: 'select', key: 'allowInsecure', message: 'Allow non-loopback plain HTTP?', options: [
            { label: 'No (recommended)', value: 'no' }, { label: 'Yes (management key is not encrypted in transit)', value: 'yes' },
          ] },
          { type: 'password', key: 'managementKey', message: 'CLIProxyAPI management key', validate: required },
          { type: 'text', key: 'selector', message: 'Exact credential name, id or auth_index (see list command)', validate: required },
        ],
        async authorize(inputs, { signal } = {}) {
          try {
            const cfg = settings(inputs);
            const { accounts } = await discover(cfg, { signal });
            return saved(cfg, selectAccount(accounts, family, inputs.selector));
          } catch (e) { return failed(e); }
        },
      }],
      // Optional batch import on recent magpie releases. Import a local descriptor,
      // not the upstream OAuth credential files. The key can come from the environment.
      importFrom: "A local CLIProxyAPI JSON descriptor with baseURL, plus managementKey or a matching CLIPROXY_BASE_URL and CLIPROXY_MANAGEMENT_KEY",
      importFroms: { zh: "CLIProxyAPI 本地 JSON 配置文件（必须填写 baseURL；密钥填写在 managementKey，或设置 CLIPROXY_MANAGEMENT_KEY 并让 CLIPROXY_BASE_URL 与 baseURL 一致；不要导入上游 OAuth 凭据文件）" },
      async import(texts, { signal } = {}) {
        const out = [];
        for (const text of texts) {
          try {
            let input;
            try { input = JSON.parse(text); } catch { out.push({ type: 'failed', error: 'Invalid JSON descriptor' }); continue; }
            if (!input || typeof input !== 'object' || Array.isArray(input)) { out.push({ type: 'failed', error: 'Invalid JSON descriptor' }); continue; }
            const explicitKey = input.managementKey || input.key;
            const cfg = settings({ ...input, managementKey: explicitKey || process.env.CLIPROXY_MANAGEMENT_KEY });
            if (!explicitKey) {
              // A descriptor may select a server, but cannot authorize sending the host's key there.
              const trustedBase = environmentBase();
              if (cfg.baseURL !== trustedBase) {
                out.push({ type: 'failed', error: 'To import with the environment key, set CLIPROXY_BASE_URL to the matching server URL' });
                continue;
              }
            }
            const { accounts } = await discover(cfg, { signal });
            const rows = accounts.filter(a => a.provider === family && (!a.disabled || input.includeDisabled === true));
            if (!rows.length) { out.push({ type: 'failed', error: `No matching ${name} accounts` }); continue; }
            for (const a of rows) out.push(saved(cfg, a));
          } catch (e) { out.push(failed(e)); }
        }
        return out;
      },
      async loader() {
        // Never allow the management key, user prompt or inference request to leave this hook.
        return { baseURL: 'https://quota-only.invalid/v1', apiKey: 'quota-only', async fetch() {
          return new Response(JSON.stringify({ error: { message: 'Quota-only provider; inference is not supported', type: 'invalid_request_error' } }), { status: 403, headers: { 'Content-Type': 'application/json' } });
        } };
      },
      async usage(getAuth) {
        try {
          const auth = await getAuth();
          if (auth?.type !== 'api' || !auth.metadata?.stableId) return { error: 'Connect a CLIProxyAPI credential first', windows: [] };
          const cfg = settings({ ...auth.metadata, managementKey: auth.key });
          return await readQuota(cfg, family, auth.metadata.stableId);
        } catch (e) { return { error: errorText(e), windows: [] }; }
      },
    },
    provider: { id, async models() { return {}; } },
  };
}
// magpie treats each exported function as one provider plugin.
export const CLIProxyClaude = async () => makeProvider('claude', 'Claude');
export const CLIProxyCodex = async () => makeProvider('codex', 'Codex');
