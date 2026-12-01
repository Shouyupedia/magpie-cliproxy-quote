import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { settings, discover, selectAccount, parseClaude, parseCodex, accountQuota, normalizeBase } from '../quota.mjs';
import { CLIProxyClaude, CLIProxyCodex } from '../index.mjs';
const example = '2030-01-01T00:00:00Z';
const fixtures = [
  { provider: 'claude', id: 'c1', name: 'claude-a.json', auth_index: 'c-index', email: 'same@example.invalid' },
  { provider: 'claude', id: 'c2', name: 'claude-b.json', auth_index: 'c-index-2', email: 'same@example.invalid' },
  { provider: 'codex', id: 'x1', name: 'codex-a.json', auth_index: 'x-index', id_token: {chatgpt_account_id: 'workspace-a', chatgpt_plan_type: 'plus'} },
  { provider: 'codex', id: 'disabled', auth_index: 'disabled-index', disabled: true },
  { provider: 'claude', id: 'key', auth_index: 'key-index', account_type: 'api-key' },
  { provider: 'gemini', id: 'g1', auth_index: 'g-index' },
];
const claudeBody = {five_hour:{utilization:25,resets_at:example},seven_day:{utilization:80,resets_at:example},seven_day_opus:{utilization:0,resets_at:null},seven_day_sonnet:null,seven_day_fable:{utilization:10},extra_usage:{is_enabled:true, utilization:20}};
const codexBody = {plan_type:'plus',rate_limit:{primary_window:{used_percent:0,limit_window_seconds:18000,reset_at:1893456000},secondary_window:{used_percent:100,limit_window_seconds:604800,reset_after_seconds:60}},code_review_rate_limit:{primary_window:{used_percent:3,limit_window_seconds:604800}},additional_rate_limits:[{limit_name:'reserve',rate_limit:{primary_window:{used_percent:12,limit_window_seconds:604800}}}],credits:{balance:'12.50'}};
const json = (res, code, data) => {res.writeHead(code, {'Content-Type':'application/json'});res.end(JSON.stringify(data));};
async function server(t, {legacy=false, deny=false, upstreamStatus=200, rows=fixtures, invalidBody=false}={}) {
  const seen=[];
  const s=createServer(async(req,res)=>{
    let body=''; for await(const part of req)body+=part;
    const record={path:req.url, method:req.method, authorization:req.headers.authorization, body:body?JSON.parse(body):null};seen.push(record);
    if(deny || req.headers.authorization!=='Bearer test-secret')return json(res,401,{});
    if(req.url==='/v8/management/credentials'&&legacy)return json(res,404,{});
    if(['/v8/management/credentials','/v0/management/auth-files'].includes(req.url))return json(res,200,{files:rows});
    if(['/v8/management/requests/api-call','/v0/management/api-call'].includes(req.url))return json(res,200,{status_code:upstreamStatus,body:invalidBody?'not json':JSON.stringify(record.body.url.includes('anthropic')?claudeBody:codexBody)});
    return json(res,404,{});
  });
  s.listen(0,'127.0.0.1');await once(s,'listening');t.after(()=>{s.closeAllConnections();s.close();});
  const cfg=settings({baseURL:`http://127.0.0.1:${s.address().port}`,managementKey:'test-secret'});
  return {cfg,seen};
}
test('Claude percent, reset, and model windows; no extra usage treated as weekly',()=>{
  const q=parseClaude(claudeBody);
  assert.deepEqual(q.windows.map(w=>[w.name,w.used,w.span]),[['5 hours',25,18000],['7 days',80,604800],['7 days · opus',0,604800],['7 days · fable',10,604800]]);
  assert.equal(q.windows[0].resetsAt,'2030-01-01T00:00:00.000Z');assert.equal(q.windows[2].model,'opus');assert.equal(q.windows[2].resetsAt,undefined);
  assert.equal(q.windows[3].aside,true);
});
test('Codex span, credits, review and additional limits',()=>{
  const q=parseCodex(codexBody,{},Date.parse(example));
  assert.equal(q.plan,'plus');assert.equal(q.balance,'12.50 credits');
  assert.deepEqual(q.windows.map(w=>[w.name,w.used]),[['5 hours',0],['7 days',100],['Code review · 7 days',3],['reserve · 7 days',12]]);
  assert.equal(q.windows[1].resetsAt,'2030-01-01T00:01:00.000Z');assert.equal(q.windows[2].aside,true);
});
test('Missing percent stays unknown, real zero and overspend retained',()=>{
  assert.throws(()=>parseClaude({five_hour:{utilization:null}}),/no recognized/);
  assert.throws(()=>parseCodex({rate_limit:{primary_window:{used_percent:'0'}}}),/no recognized/);
  assert.equal(parseClaude({five_hour:{utilization:101}}).windows[0].used,101);
  assert.equal(parseCodex({rate_limit:{primary_window:{used_percent:0}}}).windows[0].name,'Primary');
});
test('Codex monthly primary not mistaken for five hours',()=>{
  const q=parseCodex({rate_limit:{primary_window:{used_percent:37,limit_window_seconds:2592000}}});assert.equal(q.windows[0].name,'Monthly');
});
test('HTTPS required for remote, paths normalized, explicit insecure option',()=>{
  assert.equal(normalizeBase('https://host.invalid/proxy/v8/management/'),'https://host.invalid/proxy');
  assert.equal(normalizeBase('http://127.0.0.1:8317/v1'),'http://127.0.0.1:8317');
  assert.throws(()=>normalizeBase('http://192.168.1.2:8317'),/Remote HTTP/);
  assert.equal(normalizeBase('http://192.168.1.2:8317',true),'http://192.168.1.2:8317');
  assert.throws(()=>normalizeBase('https://user:pass@host.invalid'),/without credentials/);
});
test('v8 management discovery, token substitution, and Codex account id',async t=>{
  const {cfg,seen}=await server(t);const {version,accounts}=await discover(cfg);assert.equal(version,'v8');assert.equal(accounts.length,4);
  const a=selectAccount(accounts,'codex','x1');const q=await accountQuota(cfg,version,a);assert.equal(q.windows[0].used,0);
  const request=seen.at(-1);assert.equal(request.path,'/v8/management/requests/api-call');assert.equal(request.body.header.Authorization,'Bearer $TOKEN$');
  assert.equal(request.body.header['ChatGPT-Account-Id'],'workspace-a');assert.equal(request.body.auth_index,'x-index');assert.equal(request.body.method,'GET');
});
test('v0 fallback and Claude header',async t=>{
  const {cfg,seen}=await server(t,{legacy:true});const {version,accounts}=await discover(cfg);assert.equal(version,'v0');
  await accountQuota(cfg,version,selectAccount(accounts,'claude','claude-a.json'));
  assert.deepEqual(seen.map(r=>r.path),['/v8/management/credentials','/v0/management/auth-files','/v0/management/api-call']);
  assert.equal(seen.at(-1).body.header['anthropic-beta'],'oauth-2025-04-20');
});
test('Unauthorized does not fall back or leak key',async t=>{
  const {cfg,seen}=await server(t,{deny:true});await assert.rejects(discover(cfg),/management HTTP 401/);assert.equal(seen.length,1);
});
test('Vendor non-200 is separate from management response; disabled is never queried',async t=>{
  const {cfg,seen}=await server(t,{upstreamStatus:429});const {version,accounts}=await discover(cfg);
  await assert.rejects(accountQuota(cfg,version,selectAccount(accounts,'codex','x1')),/Codex quota endpoint HTTP 429/);
  const calls=seen.length;await assert.rejects(accountQuota(cfg,version,selectAccount(accounts,'codex','disabled')),/disabled/);assert.equal(seen.length,calls);
});
test('Bad upstream JSON never yields zero quota',async t=>{
  const {cfg}=await server(t,{invalidBody:true});const {version,accounts}=await discover(cfg);
  await assert.rejects(accountQuota(cfg,version,selectAccount(accounts,'claude','c1')),/not JSON/);
});
test('Selection rejects ambiguity and wrong provider',()=>{
  const rows=[{provider:'claude',stableId:'same',name:'a',index:'x'},{provider:'claude',stableId:'same',name:'b',index:'y'}];
  assert.throws(()=>selectAccount(rows,'claude','same'),/ambiguous/);assert.throws(()=>selectAccount(rows,'codex','same'),/not found/);
});
test('Provider hooks: per-account identity, import, native usage, no inference network',async t=>{
  const {cfg,seen}=await server(t);const plugin=await CLIProxyClaude();const codex=await CLIProxyCodex();const conf={};await plugin.config(conf);await codex.config(conf);
  assert.deepEqual(Object.keys(conf.provider),['cliproxy-claude','cliproxy-codex']);assert.deepEqual(conf.provider['cliproxy-claude'].models,{});
  const method=plugin.auth.methods[0];const a=await method.authorize({...cfg,selector:'c1'});const b=await method.authorize({...cfg,selector:'c2'});
  assert.equal(a.type,'success');assert.notEqual(a.metadata.email,b.metadata.email);assert.equal(a.key,b.key);assert.ok(!JSON.stringify(a.metadata).includes(cfg.managementKey));
  const q=await plugin.auth.usage(async()=>({type:'api',key:a.key,metadata:a.metadata}));assert.equal(q.windows[0].used,25);
  const all=await plugin.auth.import([JSON.stringify(cfg)]);assert.equal(all.length,2);
  const cx=await codex.auth.import([JSON.stringify(cfg)]);assert.equal(cx.length,1);
  const num=seen.length;const loader=await plugin.auth.loader();const res=await loader.fetch('https://example.invalid',{});assert.equal(res.status,403);assert.equal(seen.length,num);
  assert.deepEqual(await plugin.provider.models(),{});
});
test('Descriptor import sends the environment key only to its configured server', async t => {
  const trusted = await server(t);
  const other = await server(t);
  const plugin = await CLIProxyClaude();
  const descriptor = cfg => JSON.stringify({ baseURL: cfg.baseURL });
  const envNames = ['CLIPROXY_BASE_URL', 'CLIPROXY_MANAGEMENT_KEY', 'CLIPROXY_ALLOW_INSECURE'];
  const previous = envNames.map(name => process.env[name]);
  t.after(() => envNames.forEach((name, i) => {
    if (previous[i] === undefined) delete process.env[name];
    else process.env[name] = previous[i];
  }));
  process.env.CLIPROXY_MANAGEMENT_KEY = trusted.cfg.managementKey;
  delete process.env.CLIPROXY_BASE_URL;
  const [unbound] = await plugin.auth.import([descriptor(other.cfg)]);
  assert.match(unbound.error, /set CLIPROXY_BASE_URL/);
  process.env.CLIPROXY_BASE_URL = 'http://192.168.1.2:8317';
  delete process.env.CLIPROXY_ALLOW_INSECURE;
  const [insecureEnv] = await plugin.auth.import([descriptor(other.cfg)]);
  assert.match(insecureEnv.error, /^CLIPROXY_BASE_URL is invalid: Remote HTTP/);
  process.env.CLIPROXY_BASE_URL = `${trusted.cfg.baseURL}/v8/management/`;
  const [mismatch, wrongPath, match] = await plugin.auth.import([
    descriptor(other.cfg), descriptor({ baseURL: `${trusted.cfg.baseURL}/other` }), descriptor(trusted.cfg),
  ]);
  assert.match(mismatch.error, /matching server URL/);
  assert.match(wrongPath.error, /matching server URL/);
  assert.equal(match.type, 'success');
  assert.equal(other.seen.length, 0);
  assert.equal(trusted.seen.length, 1);
  const [explicit] = await plugin.auth.import([JSON.stringify(other.cfg)]);
  assert.equal(explicit.type, 'success');
  assert.equal(other.seen.length, 1);
  const requestsBeforeBlankKey = trusted.seen.length;
  const [blankKey] = await plugin.auth.import([JSON.stringify({ baseURL: trusted.cfg.baseURL, managementKey: '   ' })]);
  assert.match(blankKey.error, /management key is required/);
  assert.equal(trusted.seen.length, requestsBeforeBlankKey);
});
test('Refresh re-resolves auth_index from stable credential id',async t=>{
  const rows=fixtures.map(x=>({...x}));const {cfg,seen}=await server(t,{rows});const plugin=await CLIProxyClaude();
  const a=await plugin.auth.methods[0].authorize({...cfg,selector:'c-index'});rows[0].auth_index='new-index';
  const q=await plugin.auth.usage(async()=>({type:'api',key:a.key,metadata:a.metadata}));assert.equal(q.windows[0].used,25);assert.equal(seen.at(-1).body.auth_index,'new-index');
});
