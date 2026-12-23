import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { oauthStartAccess } from "../src/oauth-admin.js";
const source = fs.readFileSync(new URL("../src/server.js", import.meta.url), "utf8");
const start = source.match(/if\s*\(\s*req\.method\s*===\s*\x27GET\x27\s*&&\s*reqPath\s*===\s*\x27\/oauth\/start\x27\s*\)\s*\{[\s\S]*?(?=\s*\/\/ -+\s*\/\/ OAuth callback)/);
const remember = source.match(/function rememberPkce\([\s\S]*?(?=\s*function setCors\()/);
assert.ok(start && remember, "OAuth route extraction failed");
const secret = "fixture-admin-secret-0123456789-abcdef";
const basic = (password, username = "admin") => "Basic " + Buffer.from(username + ":" + password).toString("base64");
async function invoke({configured = secret, header, entries = [], method = "GET"} = {}) {
  const pkceStore = new Map(entries);
  let generated = 0;
  const ctx = {URL, Date, oauthStartAccess, pkceStore, process:{env:{OAUTH_ADMIN_SECRET:configured}}, HIVE_CLIENT_ID:"fixture-client", HIVE_REDIRECT_URI:"https://collector.invalid/oauth/callback", HIVE_AUTHORIZE_URL:"https://hive.invalid/authorize", HIVE_TOUR_ID:"fixture-tour", HIVE_SCOPES:"events:write", createCodeVerifier:()=>{generated++;return "fixture-verifier";}, createCodeChallenge:()=>"fixture-challenge", createState:()=>"fixture-state", sendHtml:(res,status,body)=>res.writeHead(status).end(body)};
  const handler = vm.runInNewContext(remember[0] + "\n(async function(req,res,reqPath){" + start[0] + "})", ctx);
  const res = {status:0,body:"",headers:{},setHeader(k,v){this.headers[k.toLowerCase()]=v;},writeHead(s,h={}){this.status=s;for(const [k,v] of Object.entries(h))this.setHeader(k,v);return this;},end(b=""){this.body=String(b);return this;}};
  await handler({method,headers:{authorization:header}},res,"/oauth/start");
  return {res,pkceStore,generated};
}
test("missing or invalid administrator configuration fails closed",async()=>{for(const configured of ["","short"]){const f=await invoke({configured,header:basic(secret)});assert.equal(f.res.status,503);assert.equal(f.generated,0);assert.equal(f.pkceStore.size,0);}});
test("missing authentication requires administrator login",async()=>{const f=await invoke();assert.equal(f.res.status,401);assert.match(f.res.headers["www-authenticate"],/^Basic /);assert.equal(f.generated,0);assert.equal(f.pkceStore.size,0);assert.equal(f.res.headers["cache-control"],"no-store");});
test("incorrect username password and malformed headers are rejected",async()=>{for(const header of [basic("wrong"),basic(secret,"other"),"Bearer fixture","Basic !!!","Basic "+ "A".repeat(1100)]){const f=await invoke({header});assert.equal(f.res.status,401);assert.equal(f.generated,0);assert.equal(f.pkceStore.size,0);}});
test("valid administrator creates PKCE session and redirects without secret",async()=>{const f=await invoke({header:basic(secret)});assert.equal(f.res.status,302);assert.equal(f.pkceStore.size,1);const url=new URL(f.res.headers.location);assert.equal(url.searchParams.get("state"),"fixture-state");assert.equal(url.searchParams.get("code_challenge_method"),"S256");assert.ok(!url.href.includes(secret));assert.equal(f.res.headers["cache-control"],"no-store");assert.equal(f.res.headers["referrer-policy"],"no-referrer");});
test("pending PKCE sessions are bounded",async()=>{const entries=Array.from({length:32},(_,i)=>["fixture-"+i,{verifier:"fake",ts:Date.now()}]);const f=await invoke({header:basic(secret),entries});assert.equal(f.res.status,429);assert.equal(f.pkceStore.size,32);assert.equal(f.res.headers.location,undefined);});
test("expired sessions are pruned before capacity check",async()=>{const entries=Array.from({length:32},(_,i)=>["fixture-"+i,{verifier:"fake",ts:Date.now()-600001}]);const f=await invoke({header:basic(secret),entries});assert.equal(f.res.status,302);assert.equal(f.pkceStore.size,1);});
test("non-GET requests cannot initiate OAuth",async()=>{const f=await invoke({header:basic(secret),method:"POST"});assert.equal(f.generated,0);assert.equal(f.pkceStore.size,0);assert.equal(f.res.status,0);});
