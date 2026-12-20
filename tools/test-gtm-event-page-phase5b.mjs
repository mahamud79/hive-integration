import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
const html=fs.readFileSync('gtm/event-page.html','utf8');
const script=new vm.Script(html.match(/<script\b[^>]*>([\s\S]*?)<\/script>/i)[1]);
const eventId='12345678-1234-4234-8234-123456789abc';
const reqId='aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const good={id:eventId,experienceSlotId:'slot-a',analyticsProps:{name:'Synthetic event',productId:'product-a'}};
const url='https://example.test/shop/show?slot_id=slot-a&gtm_debug=private';
async function run(o={}){
  const requests=[], logs=[], timers=[], storage=new Map(o.storage||[]);
  const props=()=>o.props!==undefined?o.props:{variants:o.variants??[good]};
  let queries=0;
  const context={URL,localStorage:{getItem:k=>storage.get(k)||null,setItem:(k,v)=>storage.set(k,v)},
    window:{location:new URL(o.url||url),getComputedStyle:()=>({backgroundImage:`url("${o.image??'https://example.test/banner.png'}")`})},
    document:{querySelector(sel){
      if(sel.includes('BookableVariantList')){queries++;if(o.delayed&&queries<3)return null;return {getAttribute:()=>o.malformed?'not-json':JSON.stringify(props())};}
      if(sel==='h6.factual.product-details')return {textContent:o.details??'August 15 2027 · 4:00PM'};
      if(sel==='.faux-image')return o.noImage?null:{};
      return null;
    },images:[]},
    console:{log:(...v)=>logs.push(v),warn:(...v)=>logs.push(v),error:(...v)=>logs.push(v)},
    setTimeout:(fn,delay)=>timers.push({fn,delay}),
    fetch:async (endpoint,opts)=>{requests.push({endpoint,body:JSON.parse(opts.body)});if(o.networkError)throw Error('PRIVATE_SENTINEL');return {ok:(o.status??202)<300,status:o.status??202,text:async()=>JSON.stringify({request_id:o.requestId??reqId,details:'PRIVATE_SENTINEL'})};}
  };
  script.runInNewContext(context);
  let ticks=0; const delays=[];
  while(timers.length){assert.ok(++ticks<=5,'retry bound');const t=timers.shift();delays.push(t.delay);t.fn();}
  await new Promise(r=>setImmediate(r));
  return {requests,logs:logs.map(v=>v.join(' ')).join('\n'),storage,delays,queries};
}
const tests=[];const t=(name,fn)=>tests.push([name,fn]);
const event=r=>{assert.equal(r.requests.length,1);return r.requests[0].body.event;};
const rejected=r=>{assert.equal(r.requests.length,0);assert.equal(r.storage.has('hive_event'),false);assert.equal(r.delays.length,5);};
t('exact-slot-and-identity-preserved',async()=>{const r=await run();const e=event(r);assert.equal(e.event_id,eventId);assert.equal(e.event_url,'https://example.test/shop/show?slot_id=slot-a');assert.equal(e.start_at,'2027-08-15T16:00:00');assert.ok(e.thumbnail_url);assert.equal(r.logs.includes(reqId),true);});
t('wrong-sole-slot-rejected',async()=>rejected(await run({variants:[{...good,experienceSlotId:'slot-b'}]})));
t('missing-variant-slot-rejected',async()=>rejected(await run({variants:[{id:eventId,analyticsProps:good.analyticsProps}]})));
t('ambiguous-slot-rejected',async()=>rejected(await run({variants:[good,{...good,id:reqId}]})));
t('matching-variant-not-first',async()=>assert.equal(event(await run({variants:[{...good,experienceSlotId:'slot-b'},good]})).event_id,eventId));
t('malformed-react-props-bounded',async()=>rejected(await run({malformed:true})));
t('non-array-variants-bounded',async()=>rejected(await run({props:{variants:{}}})));
t('null-variant-ignored',async()=>assert.equal(event(await run({variants:[null,good]})).event_id,eventId));
t('delayed-react-content',async()=>{const r=await run({delayed:true});event(r);assert.equal(r.delays.length,2);});
t('missing-slot-rejected',async()=>rejected(await run({url:'https://example.test/shop/show'})));
t('invalid-calendar-date',async()=>rejected(await run({details:'February 30 2027 · 4:00PM'})));
t('non-leap-february',async()=>rejected(await run({details:'February 29 2027 · 4:00PM'})));
t('leap-day-valid',async()=>assert.equal(event(await run({details:'29 February 2028 · 16:00'})).start_at,'2028-02-29T16:00:00'));
t('invalid-ampm-hour',async()=>rejected(await run({details:'August 15 2027 · 16:00PM'})));
t('midnight-ampm',async()=>assert.equal(event(await run({details:'August 15 2027 · 12:00AM'})).start_at,'2027-08-15T00:00:00'));
t('missing-image-bounded',async()=>{const r=await run({noImage:true});assert.equal(event(r).thumbnail_url,undefined);assert.equal(r.delays.length,5);});
t('credential-image-omitted',async()=>assert.equal(event(await run({image:'https://user:secret@example.test/img.png'})).thumbnail_url,undefined));
t('unsupported-image-omitted',async()=>assert.equal(event(await run({image:'data:image/png;base64,AAAA'})).thumbnail_url,undefined));
t('success-log-redacted',async()=>{const r=await run();assert.ok(r.logs.includes(reqId));for(const s of ['PRIVATE_SENTINEL','Synthetic event','https://example.test',eventId])assert.ok(!r.logs.includes(s));});
t('failure-log-redacted',async()=>{const r=await run({status:422});assert.ok(r.logs.includes('COLLECTOR_FAILED'));assert.ok(r.logs.includes(reqId));assert.ok(!r.logs.includes('PRIVATE_SENTINEL'));assert.equal(r.storage.has('hive_last_event_page_signature'),false);});
t('invalid-response-id-redacted',async()=>{const r=await run({requestId:'PRIVATE_SENTINEL'});assert.ok(!r.logs.includes('PRIVATE_SENTINEL'));});
t('network-error-redacted',async()=>{const r=await run({networkError:true});assert.ok(r.logs.includes('COLLECTOR_FAILED'));assert.ok(!r.logs.includes('PRIVATE_SENTINEL'));});
t('duplicate-signature-skipped',async()=>{const a=await run();const b=await run({storage:[...a.storage]});assert.equal(b.requests.length,0);assert.ok(b.logs.includes('DUPLICATE_SKIPPED'));});
let passed=0;for(const [name,fn] of tests){try{await fn();console.log('PASS: '+name);passed++;}catch(e){console.error('FAIL: '+name,e.message);process.exitCode=1;}}
console.log(JSON.stringify({mode:'phase5b',passed,failed:tests.length-passed,realNetworkRequests:0},null,2));
