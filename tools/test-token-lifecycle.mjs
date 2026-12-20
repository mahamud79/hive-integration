import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';

// No production config, credentials, token file or network I/O is used.
Object.assign(process.env, {
  UPSTASH_REDIS_REST_URL: 'https://redis.invalid', UPSTASH_REDIS_REST_TOKEN: 'fixture',
  TOKENS_REDIS_KEY: 'fixture-only', HIVE_API_BASE: 'https://hive.invalid/v2',
  HIVE_TOKEN_URL: 'https://hive.invalid/token', HIVE_CLIENT_ID: 'fixture',
  HIVE_CLIENT_SECRET: 'fixture', HIVE_MIN_GAP_MS: '0'
});
const secret = 'PRIVATE_FIXTURE_SENTINEL';
const makeResponse = (body, status = 200) => new Response(JSON.stringify(body), {status});
let state, options, counts;
const old = () => ({access_token:'old-access',refresh_token:'old-refresh',expires_at:Date.now()+600000});
const fresh = () => ({access_token:'new-access',refresh_token:'new-refresh',expires_in:3600});
function reset(opts={}) { options=opts; state=opts.state??old(); counts={get:0,set:0,refresh:0,api:0}; }
// Fail closed for all unexpected URLs. Install before importing source modules.
globalThis.fetch = async (url, init) => {
  if (url === 'https://redis.invalid') {
    const [cmd,key,value] = JSON.parse(init.body); assert.equal(key,'fixture-only');
    if(cmd==='GET') {counts.get++; if(options.getResponse)return options.getResponse(); return makeResponse({result:JSON.stringify(state)});}
    assert.equal(cmd,'SET'); counts.set++;
    if(options.setDelay) await sleep(options.setDelay);
    if(options.setResponse)return options.setResponse();
    state=JSON.parse(value); return makeResponse({result:'OK'});
  }
  if(url==='https://hive.invalid/token') {
    counts.refresh++; assert.equal(init.body.get('refresh_token'),state.refresh_token);
    if(options.refreshDelay) await sleep(options.refreshDelay);
    if(options.refreshResponse)return options.refreshResponse();
    return makeResponse({...fresh(), ...options.fresh});
  }
  assert.equal(url,'https://hive.invalid/v2/events'); counts.api++;
  const authorization=init.headers.Authorization;
  if(options.always401 || (options.rejectOld && authorization==='Bearer old-access')) return makeResponse({},401);
  assert.equal(authorization,'Bearer '+state.access_token); return makeResponse({},202);
};
const {refreshTokens} = await import('../src/refresh.js');
const {loadTokens,saveTokens,isExpired} = await import('../src/tokens.js');
const {hiveRequest} = await import('../src/hive.js');
const api=()=>hiveRequest('POST','/events',{events:[]});
let passed=0;
async function check(name,fn){reset();await fn();passed++;console.log('PASS: '+name);}
const redacted = e => e instanceof Error && !String(e.stack).includes(secret) && !String(e.cause??'').includes(secret);
await check('valid-access-does-not-refresh',async()=>{assert.equal((await api()).status,202);assert.equal(counts.refresh,0);});
await check('concurrent-expiry-coalesces-exchange-and-persistence',async()=>{reset({state:{...old(),expires_at:0},refreshDelay:10,setDelay:10}); const out=await Promise.all([api(),api(),api()]);assert(out.every(x=>x.status===202));assert.equal(counts.refresh,1);assert.equal(counts.set,1);assert.equal(state.refresh_token,'new-refresh');});
await check('concurrent-401-coalesces-or-reuses-new-token',async()=>{reset({rejectOld:true,refreshDelay:5});const out=await Promise.all([api(),api(),api()]);assert(out.every(x=>x.status===202));assert.equal(counts.refresh,1);assert.equal(counts.set,1);});
await check('late-stale-401-reuses-persisted-new-token',async()=>{await refreshTokens();const r=await refreshTokens('old-access');assert.equal(r.access_token,'new-access');assert.equal(counts.refresh,1);});
await check('manual-forced-refresh-still-exchanges-valid-token',async()=>{await refreshTokens();assert.equal(counts.refresh,1);assert.equal(counts.set,1);});
await check('persistent-401-only-one-api-retry',async()=>{reset({always401:true});await assert.rejects(api(),{status:401});assert.equal(counts.api,2);assert.equal(counts.refresh,1);});
await check('shared-failure-rejects-waiters-and-clears-flight',async()=>{reset({refreshDelay:5,refreshResponse:()=>makeResponse({error:secret},400)});const out=await Promise.allSettled([refreshTokens(),refreshTokens()]);assert(out.every(x=>x.status==='rejected'&&redacted(x.reason)));assert.equal(counts.refresh,1);assert.equal(counts.set,0);options.refreshResponse=null;await refreshTokens();assert.equal(counts.refresh,2);assert.equal(counts.set,1);});
await check('redis-http-200-error-envelope-not-success',async()=>{reset({setResponse:()=>makeResponse({error:secret})});await assert.rejects(refreshTokens(),redacted);assert.equal(counts.set,1);assert.equal(state.access_token,'old-access');});
await check('redis-unconfirmed-set-not-success',async()=>{reset({setResponse:()=>makeResponse({result:null})});await assert.rejects(refreshTokens(),/did not confirm/);assert.equal(state.refresh_token,'old-refresh');});
await check('redis-http-error-body-redacted',async()=>{reset({getResponse:()=>makeResponse({error:secret},500)});await assert.rejects(loadTokens(),redacted);assert.equal(counts.refresh,0);});
await check('redis-json-and-envelope-errors-redacted',async()=>{reset({getResponse:()=>new Response(secret)});await assert.rejects(loadTokens(),redacted);options.getResponse=()=>makeResponse({error:secret});await assert.rejects(loadTokens(),redacted);});
await check('stored-malformed-record-redacted',async()=>{reset({getResponse:()=>makeResponse({result:secret})});await assert.rejects(loadTokens(),redacted);options.getResponse=()=>makeResponse({result:'[]'});await assert.rejects(loadTokens(),/record is invalid/);});
await check('refresh-network-and-json-errors-redacted',async()=>{reset({refreshResponse:()=>{throw Error(secret)}});await assert.rejects(refreshTokens(),redacted);options.refreshResponse=()=>new Response(secret);await assert.rejects(refreshTokens(),redacted);assert.equal(counts.set,0);});
await check('missing-rotated-token-never-overwrites-store',async()=>{reset({fresh:{refresh_token:undefined}});await assert.rejects(refreshTokens(),/missing required credentials/);assert.equal(counts.set,0);});
await check('invalid-expiry-never-overwrites-store',async()=>{for(const value of [0,-1,'bad','',true,Infinity])await assert.rejects(saveTokens({...fresh(),expires_in:value}),/invalid expiry/);assert.equal(counts.set,0);});
await check('short-lifetime-has-positive-safe-window',async()=>{const now=Date.now();const r=await saveTokens({...fresh(),expires_in:30});assert(r.expires_at>=now+14000&&r.expires_at<=Date.now()+16000);assert.equal(isExpired(r),false);});
await check('invalid-stored-expiry-or-access-is-expired',async()=>{for(const record of [{...old(),expires_at:'bad'},{...old(),expires_at:Infinity},{...old(),access_token:''}])assert.equal(isExpired(record),true);});
await check('persistence-failure-stops-proactive-api-submission',async()=>{reset({state:{...old(),expires_at:0},setResponse:()=>makeResponse({error:secret})});await assert.rejects(api(),redacted);assert.equal(counts.api,0);assert.equal(counts.refresh,1);});
console.log(JSON.stringify({mode:'phase6d-token-lifecycle',passed,failed:0,realNetworkRequests:0},null,2));
