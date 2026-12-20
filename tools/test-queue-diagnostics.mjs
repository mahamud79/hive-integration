// All queue dependencies are injected. No real Redis or Hive calls.
import assert from 'node:assert/strict';
let realNetworkRequests = 0;
globalThis.fetch = async () => { realNetworkRequests++; throw new Error('Unexpected real network request'); };
const { createQueueWorker } = await import('../src/queue.js');
const jobId = '12345678-1234-4234-8234-123456789abc';
const secret = 'PRIVATE_SENTINEL@example.invalid';
const event = {event_id:'event-private',thumbnail_url:'https://example.invalid/art'};
const order = {order_id:'order-private',event_id:event.event_id,user:{email:secret}};
let passed = 0, failed = 0;
function fixture(options = {}) {
  const logs = [], pending = [], moves = [], cache = new Map();
  let renewals = 0;
  const store = {
    keys:{pending:'p',processing:'r',dead:'d'},
    async enqueue(job){pending.push(JSON.stringify(job));},
    async recoverExpired(){return 0;},
    async claim(){return pending.length ? {raw:pending.shift()} : null;},
    async renew(){renewals++; return options.renew ? options.renew(renewals) : true;},
    async ack(){moves.push('ack'); if(options.ackError) throw Error(secret); return options.ackResult ?? true;},
    async retry(claim,job,delay){moves.push({retry:job,delay});return options.retryResult ?? true;},
    async deadLetter(claim,job){moves.push({dead:job});return options.deadResult ?? true;},
    async quarantine(){moves.push('quarantine');return true;}
  };
  const worker = createQueueWorker({store, uuid:()=>options.id ?? jobId, now:()=>0, random:()=>0,
    redis:async c=>{if(c[0]==='GET') return {result:cache.get(c[1])??null}; if(c[0]==='SET'){cache.set(c[1],c[2]);return {result:'OK'};} throw Error('unexpected cache operation');},
    pushEvents:options.pushEvents??(async()=>{}),pushOrders:options.pushOrders??(async()=>{}),
    maxAttempts:options.maxAttempts??8,
    logger:{log(s){if(options.throwDiagnostic && s.startsWith('QUEUE_DIAGNOSTIC ')) throw Error('logger unavailable'); logs.push(s);},warn(s){logs.push(s);}},
    timers:{setInterval(){return 0;},clearInterval(){}}
  });
  const records = ()=>logs.filter(x=>x.startsWith('QUEUE_DIAGNOSTIC ')).map(x=>JSON.parse(x.slice('QUEUE_DIAGNOSTIC '.length)));
  return {worker,records,moves,pending,logs,cache};
}
async function run(f,kind='order'){const id=await f.worker.enqueue(kind,kind==='event'?event:{event,order});await f.worker.drainOnce();return id;}
function codes(f){return f.records().map(x=>x.code);}
function error(status,response={email:secret}){return Object.assign(new Error(secret),{status,response});}
async function test(name,fn){try{await fn();passed++;console.log('PASS: '+name);}catch(e){failed++;console.error('FAIL: '+name+' '+e.message);}}
await test('order-lifecycle-correlation',async()=>{const f=fixture();assert.equal(await run(f),jobId);assert.deepEqual(codes(f),['ENQUEUED','CLAIMED','HIVE_CALL_RESOLVED','HIVE_CALL_RESOLVED','ACKNOWLEDGED']);assert.ok(f.records().every(x=>x.job_id===jobId));assert.deepEqual(f.records().filter(x=>x.code==='HIVE_CALL_RESOLVED').map(x=>x.phase),['event','order']);assert.deepEqual(f.moves,['ack']);});
await test('event-cache-skip-is-not-upstream-call',async()=>{const f=fixture();f.cache.set('hive_event_sent:'+event.event_id,'image-present:v1');await run(f,'event');assert.deepEqual(codes(f),['ENQUEUED','CLAIMED','EVENT_CACHE_SKIPPED','ACKNOWLEDGED']);});
await test('cache-skip-does-not-skip-order',async()=>{const f=fixture();f.cache.set('hive_event_sent:'+event.event_id,'image-present:v1');await run(f);assert.deepEqual(codes(f),['ENQUEUED','CLAIMED','EVENT_CACHE_SKIPPED','HIVE_CALL_RESOLVED','ACKNOWLEDGED']);assert.equal(f.records().find(x=>x.code==='HIVE_CALL_RESOLVED').phase,'order');});
await test('retry-429-correlated-and-redacted',async()=>{const f=fixture({pushOrders:async()=>{throw Object.assign(error(429),{retryAfter:'3'});}});await run(f);const r=f.records().at(-1);assert.deepEqual(r,{code:'REQUEUED',job_id:jobId,kind:'order',attempts:1,phase:'order',http_status:429,delay_ms:3000});assert.equal(f.moves[0].retry.response.email,secret);assert.ok(!f.logs.join('\n').includes(secret));});
await test('permanent-422-dead-letter-correlated',async()=>{const f=fixture({pushOrders:async()=>{throw error(422);}});await run(f);assert.equal(f.records().at(-1).code,'DEAD_LETTERED');assert.equal(f.records().at(-1).http_status,422);assert.equal(f.moves[0].dead.response.email,secret);assert.ok(!f.logs.join('\n').includes(secret));});
await test('dependency-repair-deferred',async()=>{const f=fixture();f.pending.push(JSON.stringify({id:jobId,kind:'order',data:{event,order},attempts:2,force_event:true}));await f.worker.drainOnce();assert.equal(f.records().at(-1).code,'DEPENDENCY_DEFERRED');assert.equal(f.records().at(-1).delay_ms,60000);assert.equal(f.moves[0].retry.event_reasserted,true);});
await test('lease-lost-after-api-resolution',async()=>{const f=fixture({renew:n=>n<2});await run(f);assert.deepEqual(codes(f),['ENQUEUED','CLAIMED','HIVE_CALL_RESOLVED','LEASE_LOST']);assert.deepEqual(f.moves,[]);});
await test('ack-failure-recovery-not-success',async()=>{const f=fixture({ackError:true});await run(f);assert.equal(f.records().at(-1).code,'RECOVERY_PENDING');assert.ok(!codes(f).includes('ACKNOWLEDGED'));assert.ok(!f.logs.join('\n').includes(secret));});
await test('ack-not-owned-not-success',async()=>{const f=fixture({ackResult:false});await run(f);assert.equal(f.records().at(-1).code,'ACK_NOT_OWNED');});
await test('retry-not-owned-not-success',async()=>{const f=fixture({retryResult:false,pushOrders:async()=>{throw error(503);}});await run(f);assert.equal(f.records().at(-1).code,'RETRY_NOT_OWNED');});
await test('dead-not-owned-not-success',async()=>{const f=fixture({deadResult:false,pushOrders:async()=>{throw error(422);}});await run(f);assert.equal(f.records().at(-1).code,'DEAD_NOT_OWNED');});
await test('legacy-job-id-and-invalid-status-not-exposed',async()=>{const f=fixture({id:secret,pushOrders:async()=>{throw error(999);}});await run(f);assert.ok(f.records().every(x=>!('job_id'in x)&&!('http_status'in x)));assert.ok(!f.logs.join('\n').includes(secret));});
await test('diagnostic-logger-failure-does-not-block-ack',async()=>{const f=fixture({throwDiagnostic:true});await run(f);assert.deepEqual(f.moves,['ack']);});
await test('malformed-member-quarantined-without-raw-log',async()=>{const f=fixture();f.pending.push(secret);await f.worker.drainOnce();assert.deepEqual(f.moves,['quarantine']);assert.ok(!f.logs.join('\n').includes(secret));});
console.log(JSON.stringify({mode:'phase6b-queue-diagnostics',passed,failed,realNetworkRequests},null,2));
if(failed||realNetworkRequests)process.exitCode=1;
