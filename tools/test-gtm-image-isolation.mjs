// Phase 3 offline integration diagnostics. All DOM, timers, storage and fetch are mocked.
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import path from 'node:path';
const root = process.argv[2] || 'gtm';
function script(file) {
  const html = fs.readFileSync(path.join(root,file),'utf8');
  const parts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)];
  assert.equal(parts.length,1);
  return new vm.Script(parts[0][1], {filename:file});
}
const checkout=script('checkout-started.html'), purchase=script('placed-order.html');
const A='SYNTHETIC-A', B='SYNTHETIC-B';
const id='12345678-1234-4234-8234-123456789abc';
const url='https://us.bingoloco.com/shop/synthetic-a?slot_id=slot-a';
const start='2027-02-26T19:00:00-05:00';
const email='a@example.invalid';
const key=o=>'hive_checkout_v2:'+encodeURIComponent(o);
const evt={event_id:id,name:'Synthetic A',event_url:url,start_at:start};
const item={ticketed_event_id:id,item_id:'ticket-a',item_name:'Synthetic A',event_url:url,start_at:start,price:35,quantity:2,slot_id:'slot-a'};
function entry(order=A, event='purchase') {
  return {event,ecommerce:{sale_ref:order,email:order===A?email:'b@example.invalid',currency:order===A?'USD':'GBP',value:70,items:[{...item}]}};
}
function sparse(order=A) {
  const e=entry(order);
  delete e.ecommerce.email;delete e.ecommerce.currency;
  delete e.ecommerce.items[0].event_url;delete e.ecommerce.items[0].start_at;
  return e;
}
const store=(seed={})=>{
  const m=new Map(Object.entries(seed));
  return {getItem:k=>m.get(k)??null,setItem:(k,v)=>m.set(k,String(v)),removeItem:k=>m.delete(k),keys:()=>[...m.keys()]};
};
const legacy={hive_order_id:A,hive_email:'legacy@example.invalid',hive_event:JSON.stringify(evt),hive_opt_in:'true',hive_currency:'GBP'};
const snap=(order=A,fields={})=>JSON.stringify({version:2,saved_at:Date.now(),hive_order_id:order,hive_event:JSON.stringify(evt),hive_email:email,hive_first:'Synthetic',hive_last:'Buyer',hive_opt_in:'true',hive_currency:'USD',hive_created_at:'2026-12-19T12:00:00Z',...fields});
const flush=()=>new Promise(r=>setImmediate(r));
function browser({local=store(),session=store(),status=202,hook,checkbox=false,referrer='', responseBody={}, networkError=false}={}) {
  const calls=[], logs=[];
  async function run(s,e) {
    const timers=new Map();let seq=0;
    const sandbox={window:{dataLayer:[e],location:{origin:'https://us.bingoloco.com'}},
      localStorage:local,sessionStorage:session,URL,
      document:{referrer,images:[],querySelectorAll:()=>[],querySelector:sel=>sel.includes('checkbox')?{checked:checkbox}:null,addEventListener(){}},
      console:{log(...a){logs.push(a)},warn(...a){logs.push(a)},error(...a){logs.push(a)}},
      setTimeout:(fn,ms)=>{const n=++seq;timers.set(n,fn);return n;},clearTimeout:n=>timers.delete(n),
      fetch:async (u,o)=>{
        if(o.method==='GET') return {ok:true,status:200,text:async()=>''};
        assert.equal(u,'https://hive-collector.onrender.com/collect/order');
        assert.equal(o.method,'POST');
        calls.push(JSON.parse(o.body));
        if(hook) hook(session,local);
        if(networkError) throw Error('PRIVATE_NETWORK_SENTINEL');
        return {ok:status>=200&&status<300,status,text:async()=>JSON.stringify(responseBody)};
      }};
    const ctx=vm.createContext(sandbox,{codeGeneration:{strings:false,wasm:false}});
    s.runInContext(ctx,{timeout:1000});
    for(let i=0;i<12;i++){
      const pending=[...timers.entries()];
      for(const [n,f] of pending){if(timers.has(n)){timers.delete(n);f();await flush();}}
      await flush();if(!timers.size)break;
    }
    await flush();
  }
  return {local,session,calls,logs,run,checkout:e=>run(checkout,e),purchase:e=>run(purchase,e)};
}
const cases=[];
const add=(n,f)=>cases.push([n,f]);
add('complete-purchase-without-storage',async()=>{const x=browser();await x.purchase(entry());assert.equal(x.calls.length,1);assert.equal(x.calls[0].items[0].quantity,2);});
add('checkout-writes-single-booking-snapshot',async()=>{const x=browser({checkbox:true});await x.checkout(entry(A,'begin_checkout'));assert.equal(x.calls.length,1);const d=JSON.parse(x.session.getItem(key(A)));assert.equal(d.hive_order_id,A);assert.equal(d.hive_email,email);assert.equal(d.hive_currency,'USD');assert.equal(d.hive_opt_in,'true');assert.equal(JSON.parse(d.hive_event).event_url,url);for(const k of Object.keys(legacy)) assert.equal(x.local.getItem(k),null);assert.equal(x.local.getItem('hive_last_started_signature'),null);});
add('checkout-to-sparse-purchase',async()=>{const x=browser({checkbox:true});await x.checkout(entry(A,'begin_checkout'));await x.purchase(sparse());assert.equal(x.calls.length,2);const p=x.calls[1];assert.equal(p.order_id,A);assert.equal(p.user.email,email);assert.equal(p.user.is_email_opt_in,true);assert.equal(p.currency,'USD');assert.equal(p.event.start_at,start);assert.equal(x.session.getItem(key(A)),null);});
add('shared-event-page-overwrite-ignored',async()=>{const x=browser();await x.checkout(entry(A,'begin_checkout'));x.local.setItem('hive_event',JSON.stringify({...evt,event_url:url.replace('slot-a','other'),start_at:'2027-02-28T19:00:00-05:00'}));await x.purchase(sparse());assert.equal(x.calls.length,2);assert.equal(x.calls[1].event.event_url,url);assert.ok(x.local.getItem('hive_event'));});
add('two-bookings-same-tab-isolated',async()=>{const x=browser();await x.checkout(entry(A,'begin_checkout'));const b=entry(B,'begin_checkout');b.ecommerce.items[0].event_url=url.replace('slot-a','slot-b');b.ecommerce.items[0].slot_id='slot-b';await x.checkout(b);const e=sparse();await x.purchase(e);assert.equal(x.calls.length,3);assert.equal(x.calls[2].user.email,email);assert.equal(x.calls[2].currency,'USD');assert.ok(x.session.getItem(key(B)));assert.equal(x.session.getItem(key(A)),null);});
add('different-tabs-no-shared-private-context',async()=>{const local=store(legacy), x=browser({local}), y=browser({local});await x.checkout(entry(A,'begin_checkout'));await y.purchase(sparse());assert.equal(y.calls.length,0);assert.ok(x.session.getItem(key(A)));});
add('legacy-data-never-used',async()=>{const x=browser({local:store(legacy)});await x.purchase(sparse());assert.equal(x.calls.length,0);assert.equal(x.local.getItem('hive_email'),legacy.hive_email);});
add('complete-purchase-ignores-legacy-customer',async()=>{const x=browser({local:store(legacy)});const e=entry();delete e.ecommerce.currency;await x.purchase(e);assert.equal(x.calls.length,1);assert.equal(x.calls[0].user.email,email);assert.equal(x.calls[0].user.is_email_opt_in,undefined);assert.equal(x.calls[0].currency,undefined);});
add('expired-snapshot-aborts-and-removes',async()=>{const x=browser({session:store({[key(A)]:snap(A,{saved_at:Date.now()-7*3600000})})});await x.purchase(sparse());assert.equal(x.calls.length,0);assert.equal(x.session.getItem(key(A)),null);});
add('wrong-embedded-booking-id-rejected',async()=>{const x=browser({session:store({[key(A)]:snap(B)})});await x.purchase(sparse());assert.equal(x.calls.length,0);});
add('malformed-snapshot-does-not-crash',async()=>{const x=browser({session:store({[key(A)]:'broken-json'})});await x.purchase(entry());assert.equal(x.calls.length,1);});
add('422-preserves-snapshot',async()=>{const raw=snap();const x=browser({session:store({[key(A)]:raw}),status:422});await x.purchase(sparse());assert.equal(x.calls.length,1);assert.equal(x.session.getItem(key(A)),raw);assert.equal(x.session.getItem('hive_purchase_status_'+A),null);});
add('late-success-preserves-updated-snapshot',async()=>{const raw=snap(A,{hive_email:'changed@example.invalid'});const x=browser({session:store({[key(A)]:snap()}),hook:s=>s.setItem(key(A),raw)});await x.purchase(sparse());assert.equal(x.calls.length,1);assert.equal(x.session.getItem(key(A)),raw);});
add('same-tab-dedup',async()=>{const x=browser({session:store({[key(A)]:snap()})});await x.purchase(entry());await x.purchase(entry());assert.equal(x.calls.length,1);});
add('snapshot-customer-mismatch',async()=>{const x=browser({session:store({[key(A)]:snap(A,{hive_email:'other@example.invalid'})})});await x.purchase(entry());assert.equal(x.calls.length,1);assert.equal(x.calls[0].user.is_email_opt_in,undefined);assert.equal(x.calls[0].user.first_name,undefined);});
add('snapshot-slot-conflict',async()=>{const x=browser({session:store({[key(A)]:snap(A,{hive_event:JSON.stringify({...evt,event_url:url.replace('slot-a','old')})})})});await x.purchase(entry());assert.equal(x.calls[0].event.event_url,url);assert.equal(x.calls[0].user.is_email_opt_in,undefined);});
add('checkout-url-cache-wrong-occurrence-rejected',async()=>{const x=browser({local:store({hive_event:JSON.stringify({...evt,start_at:'2027-02-25T19:00:00-05:00'})})});const e=entry(A,'begin_checkout');delete e.ecommerce.items[0].event_url;await x.checkout(e);assert.equal(x.calls.length,0);});
add('checkout-url-cache-exact-occurrence',async()=>{const x=browser({local:store({hive_event:JSON.stringify(evt)})});const e=entry(A,'begin_checkout');delete e.ecommerce.items[0].event_url;await x.checkout(e);assert.equal(x.calls.length,1);assert.equal(x.calls[0].event.event_url,url);});
add('checkout-url-cache-wrong-slot-rejected',async()=>{const x=browser({local:store({hive_event:JSON.stringify({...evt,event_url:url.replace('slot-a','other')})})});const e=entry(A,'begin_checkout');delete e.ecommerce.items[0].event_url;await x.checkout(e);assert.equal(x.calls.length,0);});
add('phase1-email-qty-products-regression',async()=>{const x=browser();const e=entry();delete e.ecommerce.email;e.userEmail=email;e.ecommerce.products=e.ecommerce.items;delete e.ecommerce.items;delete e.ecommerce.products[0].quantity;e.ecommerce.products[0].qty=6;e.ecommerce.products[0].price=0;e.ecommerce.value=0;await x.purchase(e);assert.equal(x.calls.length,1);assert.equal(x.calls[0].user.email,email);assert.equal(x.calls[0].items[0].quantity,6);assert.equal(x.calls[0].items[0].price,0);assert.equal(x.calls[0].value,0);});
add('transaction-id-only-still-rejected',async()=>{const x=browser({session:store({[key(A)]:snap()})});const e=entry();delete e.ecommerce.sale_ref;e.ecommerce.transaction_id=A;await x.purchase(e);assert.equal(x.calls.length,0);});
add('separate-date-time-resolved',async()=>{const x=browser();const e=entry();delete e.ecommerce.items[0].start_at;e.ecommerce.items[0].item_date='2027-02-26';e.ecommerce.items[0].item_time='19:00';await x.purchase(e);assert.equal(x.calls.length,1);assert.equal(x.calls[0].event.start_at,'2027-02-26T19:00:00');});
add('same-booking-new-currency-unknown-not-inherited',async()=>{const x=browser();await x.checkout(entry(A,'begin_checkout'));const e=entry(A,'begin_checkout');delete e.ecommerce.currency;await x.checkout(e);const d=JSON.parse(x.session.getItem(key(A)));assert.equal(d.hive_currency,'');const p=entry();delete p.ecommerce.currency;await x.purchase(p);assert.equal(x.calls.at(-1).currency,undefined);});
add('unknown-consent-omitted-after-checkout',async()=>{const x=browser();await x.checkout(entry(A,'begin_checkout'));await x.purchase(sparse());assert.equal(x.calls[1].user.is_email_opt_in,undefined);});
add('session-storage-denied-complete-purchase-still-works',async()=>{const denied={getItem(){throw Error('denied')},setItem(){throw Error('denied')},removeItem(){throw Error('denied')}};const x=browser({session:denied});await x.purchase(entry());assert.equal(x.calls.length,1);});

function splitEntry(event='purchase', date='2027-02-26', time='19:00') {
  const e=entry(A,event), i=e.ecommerce.items[0]; delete i.start_at;
  i.item_date=date; i.item_time=time; return e;
}
add('split-checkout-and-purchase-parity',async()=>{const x=browser();await x.checkout(splitEntry('begin_checkout'));await x.purchase(splitEntry());assert.equal(x.calls.length,2);assert.equal(x.calls[0].event.start_at,'2027-02-26T19:00:00');assert.equal(x.calls[1].event.start_at,x.calls[0].event.start_at);});
add('split-explicit-offset-preserved',async()=>{const x=browser();await x.purchase(splitEntry('purchase','2027-02-26','19:15:32-05:00'));assert.equal(x.calls[0].event.start_at,'2027-02-26T19:15:32-05:00');});
add('full-iso-alias-preserves-offset',async()=>{const x=browser();const e=splitEntry();delete e.ecommerce.items[0].item_time;e.ecommerce.items[0].event_datetime='2027-02-26T19:00:00-05:00';await x.purchase(e);assert.equal(x.calls[0].event.start_at,start);});
add('full-item-date-iso',async()=>{const x=browser();const e=splitEntry('purchase',start,'');await x.purchase(e);assert.equal(x.calls[0].event.start_at,start);});
add('event-date-time-aliases',async()=>{const x=browser();const e=splitEntry(), i=e.ecommerce.items[0];delete i.item_date;delete i.item_time;i.event_date='2027-02-26';i.event_time='20:30';await x.purchase(e);assert.equal(x.calls[0].event.start_at,'2027-02-26T20:30:00');});
add('leap-date-valid',async()=>{const x=browser();await x.purchase(splitEntry('purchase','2028-02-29','23:59:59'));assert.equal(x.calls[0].event.start_at,'2028-02-29T23:59:59');});
add('invalid-calendar-date-rejected-both-tags',async()=>{for(const d of ['2027-02-29','2027-04-31','2027-13-01','2027-00-12']){const x=browser();await x.purchase(splitEntry('purchase',d,'19:00'));await x.checkout(splitEntry('begin_checkout',d,'19:00'));assert.equal(x.calls.length,0);}});
add('invalid-clock-rejected-both-tags',async()=>{for(const t of ['24:00','19:60','19:00:60','19:00+25:00']){const x=browser();await x.purchase(splitEntry('purchase','2027-02-26',t));await x.checkout(splitEntry('begin_checkout','2027-02-26',t));assert.equal(x.calls.length,0);}});
add('invalid-full-iso-rejected',async()=>{const x=browser();const e=entry();e.ecommerce.items[0].start_at='2027-02-30T19:00:00Z';await x.purchase(e);assert.equal(x.calls.length,0);});
add('explicit-start-label-not-doors',async()=>{const x=browser();const e=splitEntry('purchase','2027-02-26','');e.ecommerce.items[0].item_name='Synthetic (Doors - 5:30pm, Starts - 7:00 pm)';await x.purchase(e);assert.equal(x.calls[0].event.start_at,'2027-02-26T19:00:00');});
add('doors-only-not-a-start',async()=>{const x=browser();const e=splitEntry('purchase','2027-02-26','');e.ecommerce.items[0].item_name='Synthetic (Doors - 5:30pm)';await x.purchase(e);assert.equal(x.calls.length,0);});
add('ambiguous-start-label-rejected',async()=>{const x=browser();const e=splitEntry('purchase','2027-02-26','');e.ecommerce.items[0].item_name='Synthetic Starts 7 pm; Starts 9 pm';await x.purchase(e);assert.equal(x.calls.length,0);});
add('invalid-explicit-time-not-overridden-by-label',async()=>{const x=browser();const e=splitEntry('purchase','2027-02-26','25:00');e.ecommerce.items[0].item_name='Synthetic Starts 7 pm';await x.purchase(e);assert.equal(x.calls.length,0);});
add('same-day-split-time-conflict',async()=>{const x=browser({session:store({[key(A)]:snap()})});await x.purchase(splitEntry('purchase','2027-02-26','21:00'));assert.equal(x.calls[0].event.start_at,'2027-02-26T21:00:00');assert.equal(x.calls[0].user.is_email_opt_in,undefined);});
add('same-wall-time-keeps-verified-snapshot-offset',async()=>{const x=browser({session:store({[key(A)]:snap()})});await x.purchase(splitEntry());assert.equal(x.calls[0].event.start_at,start);});
add('top-level-timezone-preserved-without-conversion',async()=>{const x=browser();const e=splitEntry();e.timezone='America/New_York';await x.purchase(e);assert.equal(x.calls[0].event.timezone,'America/New_York');assert.equal(x.calls[0].event.start_at,'2027-02-26T19:00:00');});
add('no-invented-timezone',async()=>{const x=browser();await x.purchase(splitEntry());assert.equal(x.calls[0].event.timezone,undefined);assert.equal(x.calls[0].event.start_at,'2027-02-26T19:00:00');});
add('conflicting-explicit-timezone-ignores-cache',async()=>{const x=browser({session:store({[key(A)]:snap(A,{hive_event:JSON.stringify({...evt,timezone:'America/Denver'})})})});const e=splitEntry();e.ecommerce.items[0].timezone='America/New_York';await x.purchase(e);assert.equal(x.calls[0].event.timezone,'America/New_York');assert.equal(x.calls[0].user.is_email_opt_in,undefined);});

add('complete-timestamp-takes-precedence-over-split',async()=>{const x=browser();const e=entry();e.ecommerce.items[0].item_date='2027-02-27';e.ecommerce.items[0].item_time='20:00';await x.purchase(e);assert.equal(x.calls[0].event.start_at,start);});
add('equivalent-explicit-offsets-preserve-cached-occurrence',async()=>{const x=browser({session:store({[key(A)]:snap()})});const e=entry();e.ecommerce.items[0].start_at='2027-02-27T00:00:00Z';await x.purchase(e);assert.equal(x.calls[0].event.start_at,start);assert.equal(x.calls[0].user.is_email_opt_in,true);});
add('same-minute-different-second-conflict',async()=>{const x=browser({session:store({[key(A)]:snap()})});await x.purchase(splitEntry('purchase','2027-02-26','19:00:30'));assert.equal(x.calls[0].event.start_at,'2027-02-26T19:00:30');assert.equal(x.calls[0].user.is_email_opt_in,undefined);});


const req='a1234567-1234-4234-8234-123456789abc';
function diagnostics(x) {
  return x.logs.map(args=>{
    assert.equal(args.length,1);
    assert.equal(typeof args[0],'string');
    assert.ok(args[0].startsWith('HIVE_BROWSER_DIAGNOSTIC '));
    const d=JSON.parse(args[0].slice('HIVE_BROWSER_DIAGNOSTIC '.length));
    assert.ok(['checkout','purchase'].includes(d.tag));
    assert.match(d.code,/^[A-Z_]+$/);
    for(const [k,v] of Object.entries(d)) {
      if(['tag','code','request_id'].includes(k)) continue;
      assert.ok(typeof v==='boolean'||typeof v==='number');
    }
    return d;
  });
}
function has(x,code,tag) {return diagnostics(x).find(d=>d.code===code&&(!tag||d.tag===tag));}
function noPrivate(x) { const s=JSON.stringify(x.logs); for(const v of ['PRIVATE_','a@example.invalid','SYNTHETIC-A',url,id,'Synthetic A','ticket-a']) assert.ok(!s.includes(v), 'private sentinel present'); }
add('diagnostic-success-request-correlation-both-tags',async()=>{const x=browser({responseBody:{request_id:req,details:'PRIVATE_RESPONSE'}});await x.checkout(entry(A,'begin_checkout'));await x.purchase(entry());assert.equal(x.calls.length,2);for(const tag of ['checkout','purchase']){assert.equal(has(x,'COLLECTOR_ACCEPTED',tag).request_id,req);assert.equal(has(x,'COLLECTOR_ACCEPTED',tag).http_status,202);assert.equal(has(x,'SUBMITTING',tag).email_present,true);}noPrivate(x);});
add('diagnostic-422-redaction-both-tags',async()=>{const x=browser({status:422,responseBody:{request_id:req,message:'PRIVATE_ERROR',details:{email:'PRIVATE_EMAIL'}}});await x.checkout(entry(A,'begin_checkout'));await x.purchase(entry());for(const tag of ['checkout','purchase']){assert.equal(has(x,'COLLECTOR_FAILED',tag).http_status,422);assert.equal(has(x,'COLLECTOR_FAILED',tag).request_id,req);}noPrivate(x);});
add('diagnostic-network-error-redacted',async()=>{const x=browser({networkError:true});await x.checkout(entry(A,'begin_checkout'));await x.purchase(entry());assert.ok(has(x,'COLLECTOR_FAILED','checkout'));assert.ok(has(x,'COLLECTOR_FAILED','purchase'));noPrivate(x);});
add('diagnostic-invalid-response-id-not-logged',async()=>{const x=browser({responseBody:{request_id:'PRIVATE_ID'}});await x.purchase(entry());assert.equal(has(x,'COLLECTOR_ACCEPTED').request_id,undefined);noPrivate(x);});
add('diagnostic-missing-sale-ref-both-tags',async()=>{const x=browser();for(const tag of ['checkout','purchase']){const e=entry(A,tag==='checkout'?'begin_checkout':'purchase');delete e.ecommerce.sale_ref;await x[tag](e);assert.ok(has(x,'SALE_REF_MISSING',tag));}assert.equal(x.calls.length,0);noPrivate(x);});
add('diagnostic-event-url-redaction',async()=>{const x=browser();const e=entry();e.ecommerce.items[0].event_url='PRIVATE_BAD_URL';await x.purchase(e);assert.ok(has(x,'EVENT_URL_INVALID'));assert.equal(x.calls.length,0);noPrivate(x);});
add('diagnostic-snapshot-and-duplicate',async()=>{const x=browser();await x.checkout(entry(A,'begin_checkout'));await x.purchase(sparse());await x.purchase(entry());assert.ok(has(x,'SNAPSHOT_AVAILABLE'));assert.ok(has(x,'DUPLICATE_SKIPPED','purchase'));assert.equal(x.calls.length,2);noPrivate(x);});
add('diagnostic-missing-customer',async()=>{const x=browser();const e=entry();delete e.ecommerce.email;await x.purchase(e);assert.ok(has(x,'EMAIL_MISSING'));assert.ok(has(x,'SNAPSHOT_UNAVAILABLE'));assert.equal(x.calls.length,0);noPrivate(x);});
add('diagnostic-invalid-date-redacted',async()=>{const x=browser();const e=entry();e.ecommerce.items[0].start_at='PRIVATE_INVALID_DATE';await x.purchase(e);assert.ok(has(x,'EVENT_START_INVALID'));assert.equal(x.calls.length,0);noPrivate(x);});


// Phase 5A: optional thumbnail failure must not reject valid purchases.
const goodImage='https://images.example.invalid/artwork.png?version=1';
add('purchase-valid-image-preserved',async()=>{const x=browser(),e=entry();e.ecommerce.items[0].image_url=goodImage;await x.purchase(e);assert.equal(x.calls[0].event.thumbnail_url,goodImage);});
add('purchase-invalid-image-omitted',async()=>{const x=browser(),e=entry();e.ecommerce.items[0].image_url='PRIVATE_BAD_IMAGE';await x.purchase(e);assert.equal(x.calls.length,1);assert.equal(x.calls[0].event.thumbnail_url,undefined);assert.ok(has(x,'THUMBNAIL_INVALID_OMITTED'));noPrivate(x);});
add('purchase-invalid-first-valid-alias',async()=>{const x=browser(),e=entry();Object.assign(e.ecommerce.items[0],{image_url:'ftp://example.invalid/a',thumbnail_url:goodImage});await x.purchase(e);assert.equal(x.calls[0].event.thumbnail_url,goodImage);});
add('purchase-invalid-cached-image-valid-current',async()=>{const x=browser({session:store({[key(A)]:snap(A,{hive_event:JSON.stringify({...evt,thumbnail_url:'PRIVATE_BAD_IMAGE'})})})}),e=entry();e.ecommerce.items[0].image_url=goodImage;await x.purchase(e);assert.equal(x.calls[0].event.thumbnail_url,goodImage);noPrivate(x);});
add('purchase-rejects-image-url-credentials',async()=>{const x=browser(),e=entry();e.ecommerce.items[0].image_url='https://PRIVATE_USER:PRIVATE_PASS@images.example.invalid/art.png';await x.purchase(e);assert.equal(x.calls.length,1);assert.equal(x.calls[0].event.thumbnail_url,undefined);noPrivate(x);});
add('purchase-invalid-required-url-still-rejected',async()=>{const x=browser(),e=entry();Object.assign(e.ecommerce.items[0],{event_url:'PRIVATE_BAD_URL',image_url:'PRIVATE_BAD_IMAGE'});await x.purchase(e);assert.equal(x.calls.length,0);assert.ok(has(x,'EVENT_URL_INVALID'));noPrivate(x);});
add('checkout-invalid-cached-image-omitted',async()=>{const x=browser({local:store({['hive_thumb_'+id]:'PRIVATE_BAD_IMAGE'})});await x.checkout(entry(A,'begin_checkout'));assert.equal(x.calls.length,1);assert.equal(x.calls[0].event.thumbnail_url,undefined);assert.ok(has(x,'THUMBNAIL_INVALID_OMITTED','checkout'));noPrivate(x);});
add('checkout-invalid-first-valid-alias',async()=>{const x=browser(),e=entry(A,'begin_checkout');Object.assign(e.ecommerce.items[0],{image_url:'javascript:bad',thumbnail_url:goodImage});await x.checkout(e);assert.equal(x.calls[0].event.thumbnail_url,goodImage);});
add('checkout-valid-cached-image-preserved',async()=>{const x=browser({local:store({['hive_thumb_'+id]:goodImage})});await x.checkout(entry(A,'begin_checkout'));assert.equal(x.calls[0].event.thumbnail_url,goodImage);});

let passed=0,failed=0;
for(const [name,run] of cases){try{await run();console.log('PASS: '+name);passed++;}catch(e){console.error('FAIL: '+name+' '+e.stack);failed++;}}
console.log(JSON.stringify({mode:'phase5a-browser',passed,failed,realNetworkRequests:0},null,2));
if(failed)process.exitCode=1;
