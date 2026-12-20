import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { randomUUID } from 'node:crypto';
import { URL, URLSearchParams } from 'node:url';

// All HTTP, OAuth, token and Hive operations are mocked. No real credentials,
// environment configuration, server listener, Redis or network calls.
const sentinel = 'PRIVATE_TEST_SENTINEL';
const stripImports = source => source.replace(/^import\s+[\s\S]*?\s+from\s+['"][^'"]+['"];\s*$/gm, '');
const serverSource = stripImports(fs.readFileSync(process.argv[2] || 'src/server.js', 'utf8'));
const hiveSource = stripImports(fs.readFileSync(process.argv[3] || 'src/hive.js', 'utf8')).replace(/^export /gm, '');
assert(!/^import\b/m.test(serverSource));
assert(!/^import\b/m.test(hiveSource));
let passed = 0;
async function test(name, fn) { await fn(); passed++; console.log('PASS: '+name); }

function serverHarness(options = {}) {
  let handler; const logs = [], calls = [];
  const context = {
    http: { createServer(fn) { handler = fn; return { listen() {} }; } }, URL, URLSearchParams, Buffer, randomUUID,
    process: { env: { NODE_ENV:'production', HIVE_CLIENT_ID:'test-client', HIVE_CLIENT_SECRET:'test-secret', HIVE_REDIRECT_URI:'https://example.invalid/oauth/callback', HIVE_AUTHORIZE_URL:'https://example.invalid/authorize', HIVE_TOKEN_URL:'https://example.invalid/token', HIVE_TOUR_ID:'test-tour' } },
    console: { log:(...a)=>logs.push(a.join(' ')), warn:(...a)=>logs.push(a.join(' ')), error:(...a)=>logs.push(a.join(' ')) },
    createCodeVerifier:()=> 'test-verifier', createCodeChallenge:()=> 'test-challenge', createState:()=> 'test-state',
    saveTokens:async tokens=>{calls.push('save'); if(options.saveFailure)throw Error(sentinel); assert.equal(tokens.access_token,'test-token');},
    tokensExist:async()=>false, queueEnabled:false, queueDepth:async()=>{if(options.healthFailure)throw Error(sentinel);return {pending:0,processing:0,dead:0};},
    fetch:async(url,init)=>{ calls.push('exchange'); assert.equal(url,'https://example.invalid/token'); assert.equal(init.body.get('code'),'test-code'); return {ok:!options.exchangeFailure,status:options.exchangeFailure?400:200,text:async()=> options.exchangeFailure||options.invalidJson?sentinel:JSON.stringify({access_token:'test-token'})}; },
    startWorker(){throw Error('Unexpected worker');}, buildEventPayload(){throw Error('Unexpected collector');}, buildOrderPayload(){throw Error('Unexpected collector');}, enqueue(){throw Error('Unexpected queue');}, pushEvents(){throw Error('Unexpected Hive call');}, pushOrders(){throw Error('Unexpected Hive call');}, ValidationError:class extends Error{},
  };
  vm.runInNewContext(serverSource,context,{filename:'server.js'});
  async function get(url){const res={status:null,headers:{},body:'',setHeader(k,v){this.headers[k]=v;},writeHead(status,headers={}){this.status=status;Object.assign(this.headers,headers);},end(body){this.body=body||'';}};await handler({method:'GET',url,headers:{},socket:{remoteAddress:'127.0.0.1'}},res);return res;}
  async function callback(){const start=await get('/oauth/start');assert.equal(start.status,302);assert.equal(new URL(start.headers.Location).searchParams.get('state'),'test-state');return get('/oauth/callback?code=test-code&state=test-state');}
  return {get,callback,calls,logs};
}
function noLeak(r,h){assert(!r.body.includes(sentinel));assert(!h.logs.join('\n').includes(sentinel));}
await test('oauth-query-error-not-reflected',async()=>{const h=serverHarness(),r=await h.get('/oauth/callback?error='+encodeURIComponent('<script>'+sentinel+'</script>'));assert.equal(r.status,400);noLeak(r,h);assert(!r.body.includes('<script>'));assert.deepEqual(h.calls,[]);});
await test('oauth-exchange-error-body-redacted',async()=>{const h=serverHarness({exchangeFailure:true}),r=await h.callback();assert.equal(r.status,500);noLeak(r,h);assert.deepEqual(h.calls,['exchange']);});
await test('oauth-invalid-json-redacted',async()=>{const h=serverHarness({invalidJson:true}),r=await h.callback();assert.equal(r.status,500);noLeak(r,h);assert.deepEqual(h.calls,['exchange']);});
await test('oauth-token-save-error-redacted',async()=>{const h=serverHarness({saveFailure:true}),r=await h.callback();assert.equal(r.status,500);noLeak(r,h);assert.deepEqual(h.calls,['exchange','save']);});
await test('oauth-success-and-single-use-state-preserved',async()=>{const h=serverHarness(),r=await h.callback();assert.equal(r.status,200);assert(r.body.includes('Tokens saved'));assert(!r.body.includes('test-token'));assert(!r.body.includes('test-tour'));assert.deepEqual(h.calls,['exchange','save']);assert.equal((await h.get('/oauth/callback?code=test-code&state=test-state')).status,400);});
await test('oauth-html-no-store-and-safe-headers',async()=>{const r=await serverHarness().get('/oauth/callback');assert.equal(r.headers['Cache-Control'],'no-store');assert.equal(r.headers['Referrer-Policy'],'no-referrer');assert.equal(r.headers['X-Content-Type-Options'],'nosniff');});
await test('health-queue-error-redacted',async()=>{const h=serverHarness({healthFailure:true}),r=await h.get('/health');assert.equal(r.status,200);assert.equal(JSON.parse(r.body).queue.error,'Queue status unavailable');noLeak(r,h);});

function hiveHarness(headers={},status=202,body={accepted:true}) {
 const logs=[],calls=[];
 const context={process:{env:{HIVE_API_BASE:'https://example.invalid',HIVE_CLIENT_ID:'test-client'}},URL,AbortSignal,
  loadTokens:async()=>({access_token:'test-token'}),isExpired:()=>false,refreshTokens:async()=>{throw Error('Unexpected refresh');},schedule:fn=>fn(),
  console:{log:(...a)=>logs.push(a.join(' '))},fetch:async(url,options)=>{calls.push({url,method:options.method});return {status,ok:status>=200&&status<300,text:async()=>JSON.stringify(body),headers:{get:k=>headers[k]??null}};}};
 vm.runInNewContext(hiveSource+'\nthis.call = hiveRequest;',context,{filename:'hive.js'});
 return {logs,calls,call:()=>context.call('POST','/events',{events:[]})};
}
await test('numeric-rate-limit-headers-preserved',async()=>{const h=hiveHarness({'x-ratelimit-limit':'120','x-ratelimit-remaining':'9','retry-after':'3'});assert.equal((await h.call()).status,202);assert(h.logs.some(x=>x.includes('limit=120 remaining=9 retry-after=3')));});
await test('malformed-header-values-redacted',async()=>{const h=hiveHarness({'x-ratelimit-limit':sentinel,'x-ratelimit-remaining':sentinel,'retry-after':sentinel});await h.call();assert(!h.logs.join('\n').includes(sentinel));assert(h.logs.some(x=>x.includes('limit=null remaining=null retry-after=null')));});
await test('retry-after-date-classified-without-raw-value',async()=>{const value='Wed, 21 Oct 2026 07:28:00 GMT';const h=hiveHarness({'retry-after':value},429,{error:sentinel});await assert.rejects(h.call(),e=>e.status===429&&e.retryAfter===value&&e.response.error===sentinel);assert(h.logs.some(x=>x.includes('retry-after=http-date')));assert(!h.logs.join('\n').includes(value));assert(!h.logs.join('\n').includes(sentinel));});
await test('retry-header-and-raw-response-retained-in-memory',async()=>{const h=hiveHarness({'retry-after':'7'},422,{orders:{test:{event_id:[sentinel]}}});await assert.rejects(h.call(),e=>e.status===422&&e.retryAfter==='7'&&e.response.orders.test.event_id[0]===sentinel);assert(!h.logs.join('\n').includes(sentinel));});
console.log(JSON.stringify({mode:'phase6c-backend-privacy',passed,failed:0,realNetworkRequests:0},null,2));
