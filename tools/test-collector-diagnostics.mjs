import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { URL, URLSearchParams } from 'node:url';

// Execute the actual collector route with mock HTTP, validation, Redis, Hive and
// OAuth dependencies. No listener, actual Redis/Hive client, .env or network.
const path = process.argv[2] || 'src/server.js';
const original = fs.readFileSync(path,'utf8');
const source = original.replace(/^import\s+[\s\S]*?\s+from\s+['"][^'"]+['"];\s*$/gm,'');
assert(!/^import\b/m.test(source), 'Unmocked import');
const marker = 'PRIVATE_TEST_SENTINEL';
const jobId = '037df5c6-5be0-4edc-9e69-bda503810b1c';
class ValidationError extends Error {}
const fixture = () => ({status:'completed',order_id:'TEST-BOOKING-'+marker,user:{email:marker+'@example.invalid',first_name:marker,phone_number:marker},event:{event_id:'test-event',name:marker,start_at:'2027-01-10T18:00:00Z',event_url:'https://example.invalid/event?private='+marker,thumbnail_url:'https://example.invalid/image?secret='+marker},items:[{item_id:'test-line',price:10,quantity:2}],value:20,currency:'USD'});
function harness(options={}) {
 let handler;
 const logs=[], calls=[];
 const mocked = {
  http:{createServer(fn){handler=fn;return {listen(){}};}}, URL, URLSearchParams, Buffer, randomUUID,
  process:{env:{COLLECTOR_ALLOWED_ORIGIN:'https://example.invalid',COLLECTOR_RATE_MAX:String(options.rateMax||120),NODE_ENV:'production'}},
  console:{log:(...a)=>logs.push(a.join(' ')),error:(...a)=>logs.push(a.join(' ')),warn:(...a)=>logs.push(a.join(' '))},
  ValidationError,
  createCodeVerifier(){throw Error('OAuth not used');},createCodeChallenge(){throw Error('OAuth not used');},createState(){throw Error('OAuth not used');},saveTokens(){throw Error('OAuth not used');},tokensExist:async()=>false,
  buildEventPayload(event){calls.push('build-event');if(options.validation)throw new ValidationError(options.validation);return {event_id:'TEST-EVENT',name:event?.name};},
  buildOrderPayload(payload){calls.push('build-order');if(options.orderValidation)throw new ValidationError(options.orderValidation);return {event_id:'TEST-EVENT',order_id:'TEST-ORDER',status:payload.status};},
  enqueue:async(kind)=>{calls.push('enqueue-'+kind);if(options.enqueueError)throw Error(marker);return options.invalidJobId?marker:jobId;},
  pushEvents:async()=>{calls.push('push-events');if(options.upstream){const e=new Error(marker);e.response={private:marker};e.status=options.upstream;throw e;}return {status:202};},
  pushOrders:async()=>{calls.push('push-orders');return {status:202};},
  startWorker(){throw Error('Worker must not start');},queueEnabled:options.queueEnabled!==false,queueDepth:async()=>null,
 };
 vm.runInNewContext(source,mocked,{filename:path});
 async function request({route='/collect/order',origin='https://example.invalid',payload=fixture(),raw}={}){
  const req=new EventEmitter();Object.assign(req,{method:'POST',url:route,headers:origin===null?{}:{origin},socket:{remoteAddress:'127.0.0.1'},destroy(){}});
  const response={headers:{},status:null,body:null,setHeader(k,v){this.headers[k]=v;},writeHead(code){this.status=code;},end(value){this.body=JSON.parse(value);}};
  const before=logs.length;
  const done=handler(req,response);
  req.emit('data',Buffer.from(raw===undefined?JSON.stringify(payload):raw));req.emit('end');await done;
  const entries=logs.slice(before).filter(l=>l.startsWith('COLLECTOR_DIAGNOSTIC ')).map(l=>JSON.parse(l.slice('COLLECTOR_DIAGNOSTIC '.length)));
  assert(!logs.slice(before).join('\n').includes(marker),'Private sentinel leaked into log');
  for(const e of entries) assert.equal(e.request_id,response.body.request_id);
  assert.match(response.body.request_id,/^[0-9a-f-]{36}$/);
  return {...response,entries,last:entries.at(-1)};
 }
 return {request,logs,calls};
}
let passed=0;
async function test(name,fn){await fn();passed++;console.log('PASS: '+name);}
await test('queued-order-correlates-request-and-job',async()=>{const h=harness(),r=await h.request();assert.equal(r.status,202);assert.equal(r.last.outcome,'accepted');assert.equal(r.last.delivery,'queued');assert.equal(r.last.job_id,jobId);assert.equal(r.last.item_lines,1);assert.equal(r.last.email_present,true);assert.equal(r.last.thumbnail_present,true);assert.deepEqual(h.calls,['build-event','build-order','enqueue-order']);});
await test('queued-event-root-payload',async()=>{const r=await harness().request({route:'/collect/event',payload:fixture().event});assert.equal(r.status,202);assert.equal(r.last.route,'/collect/event');assert.equal(r.last.event_url_present,true);assert.equal(r.last.email_present,false);});
await test('inline-acceptance-not-queue',async()=>{const h=harness({queueEnabled:false}),r=await h.request();assert.equal(r.status,202);assert.equal(r.last.delivery,'inline');assert.equal(r.last.job_id,undefined);assert.deepEqual(h.calls,['build-event','build-order','push-events','push-orders']);});
await test('enqueue-failure-safe-fallback',async()=>{const h=harness({enqueueError:true}),r=await h.request();assert.equal(r.status,202);assert.equal(r.entries.length,2);assert.equal(r.entries[0].reason,'ENQUEUE_FAILED');assert.equal(r.last.delivery,'inline');});
await test('event-enqueue-failure-safe-fallback',async()=>{const r=await harness({enqueueError:true}).request({route:'/collect/event',payload:fixture().event});assert.equal(r.entries[0].route,'/collect/event');assert.equal(r.last.delivery,'inline');});
await test('invalid-json-classified',async()=>{const r=await harness().request({raw:'{'+marker});assert.equal(r.status,422);assert.equal(r.last.reason,'INVALID_JSON');assert(!JSON.stringify(r.body).includes(marker));});
await test('known-email-validation-category',async()=>{const h=harness({orderValidation:'user.email is not a valid email address'}),r=await h.request();assert.equal(r.status,422);assert.equal(r.last.reason,'EMAIL_INVALID');assert.equal(r.body.message,'user.email is not a valid email address');assert(!h.calls.includes('enqueue-order'));});
await test('known-event-url-validation-category',async()=>{const r=await harness({validation:'event.url must be a valid absolute URL'}).request();assert.equal(r.status,422);assert.equal(r.last.reason,'EVENT_URL_INVALID');});
await test('unknown-validation-error-redacted',async()=>{const r=await harness({validation:marker}).request();assert.equal(r.status,422);assert.equal(r.last.reason,'VALIDATION_REJECTED');assert(!JSON.stringify(r.body).includes(marker));});
await test('upstream-error-response-redacted',async()=>{const r=await harness({queueEnabled:false,upstream:503}).request();assert.equal(r.status,503);assert.equal(r.last.reason,'UPSTREAM_ERROR');assert.equal(r.body.details,null);assert(!JSON.stringify(r.body).includes(marker));});
await test('origin-rejection-safe',async()=>{const h=harness(),r=await h.request({origin:'https://'+marker+'.invalid'});assert.equal(r.status,403);assert.equal(r.last.reason,'ORIGIN_NOT_ALLOWED');assert.equal(h.calls.length,0);});
await test('rate-limit-safe',async()=>{const h=harness({rateMax:1});const first=await h.request(),r=await h.request();assert.notEqual(first.body.request_id,r.body.request_id);assert.equal(r.status,429);assert.equal(r.last.reason,'RATE_LIMITED');assert.equal(h.calls.length,3);});
await test('unexpected-order-status-not-logged',async()=>{const p=fixture();p.status=marker;const r=await harness({orderValidation:'status must be one of: started, completed, cancelled, pending, partial_payment'}).request({payload:p});assert.equal(r.last.order_status,'unknown');assert.equal(r.last.reason,'ORDER_STATUS_INVALID');});
await test('unexpected-job-id-not-logged',async()=>{const r=await harness({invalidJobId:true}).request();assert.equal(r.last.job_id,undefined);});
await test('absent-metadata-flags',async()=>{const r=await harness({validation:'event object is required'}).request({payload:{}});assert.equal(r.last.email_present,false);assert.equal(r.last.event_id_present,false);assert.equal(r.last.thumbnail_present,false);assert.equal(r.last.item_lines,0);});
console.log(JSON.stringify({mode:'collector-diagnostics',passed,failed:0,realNetworkRequests:0},null,2));
