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
let state, options, counts, fixtureLock, fixtureOperation;
const old = () => ({access_token:'old-access',refresh_token:'old-refresh',expires_at:Date.now()+600000});
const fresh = () => ({access_token:'new-access',refresh_token:'new-refresh',expires_in:3600});
function reset(opts={}) { fixtureLock=null; fixtureOperation=null; options=opts; state=opts.state??old(); counts={get:0,set:0,refresh:0,api:0,begin:0}; }
// Fail closed for all unexpected URLs. Install before importing source modules.
globalThis.fetch = async (url, init) => {
  if (url === 'https://redis.invalid') {
    const [cmd,...args] = JSON.parse(init.body);
    if(cmd==="SET" && args[0]==="fixture-only:refresh-lock"){
      assert.deepEqual(args.slice(2),["NX","PX",120000]);
      if(options.lockAcquireResponse)return options.lockAcquireResponse();
      if(fixtureLock!==null)return makeResponse({result:null});
      fixtureLock=args[1];return makeResponse({result:"OK"});
    }
    if(cmd==="EVAL" && args[2]==="fixture-only:refresh-lock"){
      if(fixtureLock!==args[3])return makeResponse({result:0});
      fixtureLock=null;return makeResponse({result:1});
     }
    const key=cmd==='EVAL'?args[2]:args[0]; assert.equal(key,'fixture-only');
    if(cmd==='EVAL' && args[0].includes("return 'STARTED'")) {
      counts.begin++; assert.equal(args[1],3); assert.equal(args[3],'fixture-only:refresh-lock'); assert.equal(args[4],'fixture-only:refresh-operation');
      const [, , , , , expected, owner, presence, mode]=args;
      if(options.beforeBegin)options.beforeBegin();
      if(fixtureLock!==owner)return makeResponse({result:'LOCK_LOST'});
      if(presence==='MISSING'?state!==null:JSON.stringify(state)!==expected)return makeResponse({result:'CONFLICT'});
      if(mode!=='AUTHORIZE' && fixtureOperation!==null)return makeResponse({result:'UNRESOLVED'});
      fixtureOperation=owner;
      if(options.beginResponse)return options.beginResponse();
      return makeResponse({result:'STARTED'});
    }
    const value=cmd==='EVAL'?args[6]:args[1];
    if(cmd==='GET') {counts.get++; if(options.getResponse)return options.getResponse(); return makeResponse({result:state===null?null:JSON.stringify(state)});}
    assert.equal(cmd,'EVAL'); counts.set++;
    if(options.setDelay) await sleep(options.setDelay);
    assert.equal(args[1],3);assert.equal(args[3],'fixture-only:refresh-lock');assert.equal(args[4],'fixture-only:refresh-operation');assert.equal(typeof args[5],'string');
    if(fixtureLock!==args[7])return makeResponse({result:'LOCK_LOST'});
    if(JSON.stringify(state)===value && fixtureOperation===null)return makeResponse({result:'ALREADY'});
    if(fixtureOperation!==args[7])return makeResponse({result:'OPERATION_LOST'});
    if(args[8]==='MISSING'?state!==null:JSON.stringify(state)!==args[5])return makeResponse({result:'CONFLICT'});
    if(options.setResponse)return options.setResponse(value);
    state=JSON.parse(value); fixtureOperation=null; return makeResponse({result:'SAVED'});
  }
  if(url==='https://hive.invalid/token') {
    counts.refresh++; assert.equal(init.body.get('refresh_token'),state.refresh_token); assert(fixtureOperation && fixtureOperation===fixtureLock,'Marker must precede exchange');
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
const {loadTokens,saveTokens,isExpired,authorizeAndSaveTokens} = await import('../src/tokens.js');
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
await check('shared-failure-rejects-waiters-blocks-repeat-and-clears-flight-after-recovery',async()=>{reset({refreshDelay:5,refreshResponse:()=>makeResponse({error:secret},400)});const out=await Promise.allSettled([refreshTokens(),refreshTokens()]);assert(out.every(x=>x.status==='rejected'&&redacted(x.reason)));assert.equal(counts.refresh,1);assert.equal(counts.set,0);options.refreshResponse=null;await assert.rejects(refreshTokens(),/Unresolved token operation/);assert.equal(counts.refresh,1);assert(fixtureOperation);await authorizeAndSaveTokens(async()=>({...fresh(),refresh_token:'recovered-refresh'}));assert.equal(fixtureOperation,null);await refreshTokens();assert.equal(counts.refresh,2);assert.equal(counts.set,2);});
await check('redis-http-200-error-envelope-not-success',async()=>{reset({setResponse:()=>makeResponse({error:secret})});await assert.rejects(refreshTokens(),redacted);assert.equal(counts.set,1);assert.equal(state.access_token,'old-access');});
await check('redis-unconfirmed-set-not-success',async()=>{reset({setResponse:()=>makeResponse({result:null})});await assert.rejects(refreshTokens(),/did not confirm/);assert.equal(state.refresh_token,'old-refresh');});
await check('redis-http-error-body-redacted',async()=>{reset({getResponse:()=>makeResponse({error:secret},500)});await assert.rejects(loadTokens(),redacted);assert.equal(counts.refresh,0);});
await check('redis-json-and-envelope-errors-redacted',async()=>{reset({getResponse:()=>new Response(secret)});await assert.rejects(loadTokens(),redacted);options.getResponse=()=>makeResponse({error:secret});await assert.rejects(loadTokens(),redacted);});
await check('stored-malformed-record-redacted',async()=>{reset({getResponse:()=>makeResponse({result:secret})});await assert.rejects(loadTokens(),redacted);options.getResponse=()=>makeResponse({result:'[]'});await assert.rejects(loadTokens(),/record is invalid/);});
await check('refresh-network-and-json-errors-redacted',async()=>{reset({refreshResponse:()=>{throw Error(secret)}});await assert.rejects(refreshTokens(),redacted);assert(fixtureOperation);reset({refreshResponse:()=>new Response(secret)});await assert.rejects(refreshTokens(),/invalid JSON/);assert.equal(counts.refresh,1);assert.equal(counts.set,0);assert(fixtureOperation);});
await check('missing-rotated-token-never-overwrites-store',async()=>{reset({fresh:{refresh_token:undefined}});await assert.rejects(refreshTokens(),/missing required credentials/);assert.equal(counts.set,0);});
await check('invalid-expiry-never-overwrites-store',async()=>{for(const value of [0,-1,'bad','',true,Infinity])await assert.rejects(saveTokens({...fresh(),expires_in:value}),/invalid expiry/);assert.equal(counts.set,0);});
await check('short-lifetime-has-positive-safe-window',async()=>{const now=Date.now();const r=await authorizeAndSaveTokens(async()=>({...fresh(),expires_in:30}));assert(r.expires_at>=now+14000&&r.expires_at<=Date.now()+16000);assert.equal(isExpired(r),false);});
await check('invalid-stored-expiry-or-access-is-expired',async()=>{for(const record of [{...old(),expires_at:'bad'},{...old(),expires_at:Infinity},{...old(),access_token:''}])assert.equal(isExpired(record),true);});
await check('persistence-failure-stops-proactive-api-submission',async()=>{reset({state:{...old(),expires_at:0},setResponse:()=>makeResponse({error:secret})});await assert.rejects(api(),redacted);assert.equal(counts.api,0);assert.equal(counts.refresh,1);});
await check("rotation-survives-transient-store-failure",async()=>{reset({refreshResponse:()=>counts.refresh===1?makeResponse(fresh()):makeResponse({error:"fixture-consumed"},400),setResponse:()=>{options.setResponse=null;return makeResponse({error:secret},503);}});const r=await refreshTokens();assert.equal(r.access_token,"new-access");assert.equal(counts.refresh,1);assert.equal(counts.set,2);assert.equal(state.refresh_token,"new-refresh");});
await check("rotation-repeated-503-is-bounded",async()=>{reset({state:{...old(),expires_at:0},setResponse:()=>makeResponse({error:secret},503)});await assert.rejects(api(),redacted);assert.equal(counts.refresh,1);assert.equal(counts.set,2);assert.equal(counts.api,0);});
await check("rotation-retry-preserves-concurrent-writer",async()=>{reset({setResponse:()=>{state={access_token:"callback-access",refresh_token:"callback-refresh",expires_at:Date.now()+600000};options.setResponse=null;return makeResponse({error:secret},503);}});await assert.rejects(refreshTokens(),/store changed/);assert.equal(counts.refresh,1);assert.equal(counts.set,2);assert.equal(state.refresh_token,"callback-refresh");});
await check("rotation-first-write-preserves-concurrent-writer",async()=>{reset({refreshResponse:()=>{state={access_token:"callback-access",refresh_token:"callback-refresh",expires_at:Date.now()+600000};return makeResponse(fresh());}});await assert.rejects(refreshTokens(),/store changed/);assert.equal(counts.refresh,1);assert.equal(state.refresh_token,"callback-refresh");});
await check("rotation-committed-but-response-failed",async()=>{reset({setResponse:value=>{state=JSON.parse(value);fixtureOperation=null;options.setResponse=null;return makeResponse({error:secret},503);}});const result=await refreshTokens();assert.equal(result.refresh_token,"new-refresh");assert.equal(counts.refresh,1);assert.equal(counts.set,2);});
await check("independent-refresh-instances-single-exchange",async()=>{reset({state:{...old(),expires_at:0},refreshDelay:30});const workerB=await import("../src/refresh.js?fixture-worker=2");const out=await Promise.allSettled([refreshTokens("old-access"),workerB.refreshTokens("old-access")]);assert.equal(counts.refresh,1,"Independent refresh instances must not exchange twice");assert(out.every(x=>x.status==="fulfilled"));assert.equal(state.refresh_token,"new-refresh");});
await check("lock-acquisition-failure-prevents-exchange",async()=>{reset({lockAcquireResponse:()=>makeResponse({error:secret},503)});await assert.rejects(refreshTokens(),redacted);assert.equal(counts.refresh,0);assert.equal(counts.set,0);});
await check("refresh-failure-releases-owned-lock",async()=>{reset({refreshResponse:()=>makeResponse({error:secret},400)});await assert.rejects(refreshTokens(),redacted);assert.equal(fixtureLock,null);});
await check("expired-lock-owner-cannot-persist",async()=>{reset({refreshResponse:()=>{fixtureLock="replacement-owner";return makeResponse(fresh());}});const result=await Promise.allSettled([refreshTokens()]);assert.equal(fixtureLock,"replacement-owner","New lock owner must be preserved");assert.equal(state.refresh_token,"old-refresh","Expired lock owner must not overwrite token store");assert.equal(result[0].status,"rejected");});
await check("lock-lost-during-persistence-retry",async()=>{reset({setResponse:()=>{fixtureLock="replacement-owner";options.setResponse=null;return makeResponse({error:secret},503);}});await assert.rejects(refreshTokens(),/Refresh lock ownership lost/);assert.equal(counts.refresh,1);assert.equal(counts.set,2);assert.equal(state.refresh_token,"old-refresh");assert.equal(fixtureLock,"replacement-owner");});
await check("authorization-initial-empty-store",async()=>{state=null;const r=await authorizeAndSaveTokens(async()=>fresh());assert.equal(r.refresh_token,"new-refresh");assert.equal(state.refresh_token,"new-refresh");assert.equal(counts.set,1);assert.equal(fixtureLock,null);});
await check("authorization-lost-lock-rejects-write",async()=>{await assert.rejects(authorizeAndSaveTokens(async()=>{fixtureLock="replacement-owner";return fresh();}),/ownership lost/);assert.equal(state.refresh_token,"old-refresh");assert.equal(fixtureLock,"replacement-owner");});
await check("authorization-serializes-with-refresh",async()=>{let entered,unblock;const start=new Promise(resolve=>{entered=resolve;});const gate=new Promise(resolve=>{unblock=resolve;});reset({state:{...old(),expires_at:0},refreshResponse:async()=>{entered();await gate;return makeResponse(fresh());}});const a=refreshTokens("old-access");await start;let callbackStarted=false;const b=authorizeAndSaveTokens(async()=>{callbackStarted=true;return {...fresh(),access_token:"callback-access",refresh_token:"callback-refresh"};});await sleep(20);const early=callbackStarted;unblock();await Promise.all([a,b]);assert.equal(early,false);assert.equal(counts.refresh,1);assert.equal(state.refresh_token,"callback-refresh");assert.equal(fixtureLock,null);});
await check("uncertain-exchange-blocks-independent-worker",async()=>{reset({refreshResponse:()=>{throw new Error(secret);}});await assert.rejects(refreshTokens(),redacted);const worker=await import("../src/refresh.js?fixture-uncertain=1");const result=await Promise.allSettled([worker.refreshTokens()]);assert.equal(counts.refresh,1,"Uncertain exchange must not be repeated");assert.equal(result[0].status,"rejected");assert.equal(state.refresh_token,"old-refresh");});
await check("uncertain-persistence-blocks-independent-worker",async()=>{reset({setResponse:()=>makeResponse({error:secret},503)});await assert.rejects(refreshTokens(),redacted);const worker=await import("../src/refresh.js?fixture-uncertain=2");const result=await Promise.allSettled([worker.refreshTokens()]);assert.equal(counts.refresh,1,"Potentially consumed token must not be exchanged again");assert.equal(result[0].status,"rejected");assert.equal(state.refresh_token,"old-refresh");});
await check("authorization-recovers-uncertain-refresh-state",async()=>{reset({refreshResponse:()=>{throw new Error(secret);}});await assert.rejects(refreshTokens(),redacted);const r=await authorizeAndSaveTokens(async()=>({...fresh(),access_token:"recovered-access",refresh_token:"recovered-refresh"}));assert.equal(r.refresh_token,"recovered-refresh");assert.equal(fixtureOperation,null);const current=await refreshTokens("old-access");assert.equal(current.refresh_token,"recovered-refresh");assert.equal(counts.refresh,1);});
await check("unconfirmed-operation-start-never-exchanges",async()=>{reset({beginResponse:()=>makeResponse({error:secret},503)});await assert.rejects(refreshTokens(),redacted);assert.equal(counts.refresh,0);assert(fixtureOperation);options.beginResponse=null;await assert.rejects(refreshTokens(),/Unresolved token operation/);assert.equal(counts.refresh,0);});
await check("lock-lost-before-operation-start-never-exchanges",async()=>{reset({beforeBegin:()=>{fixtureLock="replacement-owner";}});await assert.rejects(refreshTokens(),/ownership lost/);assert.equal(counts.refresh,0);assert.equal(fixtureOperation,null);assert.equal(fixtureLock,"replacement-owner");});
await check("changed-snapshot-before-operation-start-never-exchanges",async()=>{reset({beforeBegin:()=>{state={...old(),refresh_token:"replacement-refresh"};}});await assert.rejects(refreshTokens(),/changed before exchange/);assert.equal(counts.refresh,0);assert.equal(fixtureOperation,null);});
await check("failed-authorization-recovery-retains-marker",async()=>{reset({refreshResponse:()=>{throw Error(secret);}});await assert.rejects(refreshTokens(),redacted);await assert.rejects(authorizeAndSaveTokens(async()=>{throw Error("fixture recovery failed");}),/fixture recovery failed/);assert(fixtureOperation);await assert.rejects(refreshTokens(),/Unresolved token operation/);assert.equal(counts.refresh,1);});
await check("direct-redis-save-cannot-bypass-operation",async()=>{await assert.rejects(saveTokens(fresh()),/snapshot and lock owner/);assert.equal(counts.set,0);assert.equal(state.refresh_token,"old-refresh");});
await check("successful-refresh-clears-operation",async()=>{await refreshTokens();assert.equal(fixtureOperation,null);assert.equal(counts.begin,1);assert.equal(counts.refresh,1);});
await check("marker-loss-before-persistence-rejects-write",async()=>{reset({refreshResponse:()=>{fixtureOperation=null;return makeResponse(fresh());}});await assert.rejects(refreshTokens(),/operation ownership lost/);assert.equal(state.refresh_token,"old-refresh");});
const {createQueueWorker}=await import("../src/queue.js");
async function fixtureQueueFailure(push,attempts=7){const job={id:"fixture-job",kind:"event",data:{event_id:"fixture-event"},attempts,queued_at:new Date().toISOString()};const transitions=[];const store={claim:async()=>({raw:JSON.stringify(job)}),renew:async()=>true,retry:async(c,j,delay)=>{transitions.push({type:"retry",job:j,delay});return true;},deadLetter:async(c,j)=>{transitions.push({type:"dead",job:j});return true;},ack:async()=>{transitions.push({type:"ack"});return true;}};const worker=createQueueWorker({store,redis:async cmd=>{assert.deepEqual(cmd,["GET","hive_event_sent:fixture-event"]);return {result:null};},pushEvents:push,pushOrders:async()=>{throw Error("Unexpected fixture order");},maxAttempts:8,batchSize:1,random:()=>0,logger:{log(){},warn(){}},timers:{setInterval:()=>null,clearInterval(){}}});assert.equal(await worker.drainOnce({recover:false}),1);return {job,transitions};}
function assertAuthorizationDeferral(f){assert.deepEqual(f.transitions,[{type:"retry",job:f.job,delay:60000}]);}
await check("queue-persistent-401-defers-without-attempt",async()=>{reset({always401:true});assertAuthorizationDeferral(await fixtureQueueFailure(()=>api()));assert.equal(counts.api,2);assert.equal(counts.refresh,1);});
await check("queue-unresolved-operation-preserves-job",async()=>{reset({state:{...old(),expires_at:0},refreshResponse:()=>{throw Error(secret);}});await assert.rejects(refreshTokens(),redacted);assertAuthorizationDeferral(await fixtureQueueFailure(()=>api()));assert.equal(counts.refresh,1);assert.equal(counts.api,0);});
await check("queue-token-store-unavailable-preserves-job",async()=>{reset({getResponse:()=>makeResponse({error:secret},503)});assertAuthorizationDeferral(await fixtureQueueFailure(()=>api()));assert.equal(counts.refresh,0);assert.equal(counts.api,0);});
await check("queue-422-retains-permanent-error-policy",async()=>{const f=await fixtureQueueFailure(async()=>{throw Object.assign(new Error("Fixture validation"),{status:422});},0);assert.equal(f.transitions.length,1);assert.equal(f.transitions[0].type,"dead");assert.equal(f.transitions[0].job.attempts,1);});
await check("queue-429-retains-retry-after-policy",async()=>{const f=await fixtureQueueFailure(async()=>{throw Object.assign(new Error("Fixture rate limit"),{status:429,retryAfter:"120"});},0);assert.equal(f.transitions.length,1);assert.equal(f.transitions[0].type,"retry");assert.equal(f.transitions[0].job.attempts,1);assert.equal(f.transitions[0].delay,120000);});
console.log(JSON.stringify({mode:'phase6d-token-lifecycle',passed,failed:0,realNetworkRequests:0},null,2));
