#!/usr/bin/env node
import { settings, discover, accountQuota, errorText } from './quota.mjs';
const [command = 'list', family] = process.argv.slice(2);
if (!['list', 'quota'].includes(command) || (family && !['claude', 'codex'].includes(family))) {
  console.error('Usage: node cli.mjs list|quota [claude|codex]'); process.exit(2);
}
try {
  const cfg = settings({ baseURL: process.env.CLIPROXY_BASE_URL || 'http://127.0.0.1:8317',
    managementKey: process.env.CLIPROXY_MANAGEMENT_KEY, version: process.env.CLIPROXY_API_VERSION || 'auto',
    allowInsecure: process.env.CLIPROXY_ALLOW_INSECURE === '1' });
  const { version, accounts } = await discover(cfg);
  const rows = accounts.filter(a => !family || a.provider === family);
  const publicRow = ({ provider, name, stableId, index, label, plan, disabled, unavailable }) => ({ provider, name, id: stableId, auth_index: index, label, plan, disabled, unavailable });
  if (command === 'list') console.log(JSON.stringify({ version, accounts: rows.map(publicRow) }, null, 2));
  else {
    const results = [];
    // Sequential to avoid a burst of vendor quota queries.
    for (const a of rows) {
      try {
        const quota = await accountQuota(cfg, version, a);
        results.push({ ...publicRow(a), ...quota, windows: quota.windows.map(w => ({ ...w, remainingPercent: Math.max(0, 100 - w.used) })) });
      }
      catch (e) { results.push({ ...publicRow(a), error: errorText(e), windows: [] }); process.exitCode = 1; }
    }
    console.log(JSON.stringify({ version, accounts: results }, null, 2));
  }
} catch (e) { console.error(errorText(e)); process.exitCode = 1; }
