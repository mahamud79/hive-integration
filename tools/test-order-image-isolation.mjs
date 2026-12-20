// Local unit tests. No server, Redis, HTTP requests or credentials.
import assert from 'node:assert/strict';
import {buildEventPayload,buildOrderPayload,ValidationError} from '../src/order-builder.js';
const event={event_id:'synthetic-product',name:'Synthetic Event',start_at:'2027-02-26T19:00:00-05:00',event_url:'https://example.invalid/event'};
const good='https://images.example.invalid/a.png?v=2';
const cases=[
 ['missing-image-omitted',()=>assert.equal(buildEventPayload(event).thumbnail_url,undefined)],
 ['valid-image-preserved',()=>assert.equal(buildEventPayload({...event,thumbnail_url:good}).thumbnail_url,good)],
 ['legacy-image-fallback',()=>assert.equal(buildEventPayload({...event,image_url:good}).thumbnail_url,good)],
 ['invalid-primary-valid-legacy',()=>assert.equal(buildEventPayload({...event,thumbnail_url:'invalid',image_url:good}).thumbnail_url,good)],
 ['valid-primary-precedence',()=>assert.equal(buildEventPayload({...event,thumbnail_url:good,image_url:'https://example.invalid/other.png'}).thumbnail_url,good)],
 ['invalid-all-omitted',()=>{for(const bad of ['not-a-url','javascript:bad','ftp://example.invalid/a','https://user:pass@example.invalid/a','https:example.invalid/a',{},null])assert.equal(buildEventPayload({...event,thumbnail_url:bad,image_url:'invalid'}).thumbnail_url,undefined)}],
 ['required-event-url-still-strict',()=>assert.throws(()=>buildEventPayload({...event,event_url:'not-a-url',thumbnail_url:'invalid'}),ValidationError)],
 ['completed-order-identity-quantity-and-value-preserved',()=>{const ev={...event,thumbnail_url:'invalid'};const out=buildEventPayload(ev);const order=buildOrderPayload({status:'completed',order_id:'SYNTHETIC-ORDER',event:ev,user:{email:'buyer@example.com'},items:[{item_id:'tier-a',price:35,quantity:2}],value:84,currency:'USD'});assert.equal(out.thumbnail_url,undefined);assert.equal(order.event_id,out.event_id);assert.equal(order.order_id,'SYNTHETIC-ORDER');assert.equal(order.items[0].quantity,2);assert.equal(order.value,84);assert.equal(order.currency,'USD');}]
];
let passed=0,failed=0;
for(const [name,test] of cases){try{test();console.log('PASS: '+name);passed++;}catch(e){console.error('FAIL: '+name+' '+e.stack);failed++;}}
console.log(JSON.stringify({mode:'phase5a-builder',passed,failed,realNetworkRequests:0},null,2));
if(failed)process.exitCode=1;
