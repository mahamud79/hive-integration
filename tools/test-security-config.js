import fs from 'node:fs';
import assert from 'node:assert/strict';

const server = fs.readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
const hive = fs.readFileSync(new URL('../src/hive.js', import.meta.url), 'utf8');
const env = fs.readFileSync(new URL('../.env.example', import.meta.url), 'utf8');

assert.match(server, /COLLECTOR_ALLOWED_ORIGIN \|\| 'http:\/\/localhost:3000'/);
assert.match(server, /function originAllowed\(origin\)/);
assert.match(server, /Origin not allowed/);
assert.match(server, /function rateLimitExceeded\(ip\)/);
assert.match(server, /RATE_BUCKET_MAX = 20_000/);
assert.match(server, /function pruneRateBuckets\(now\)/);
assert.match(server, /COLLECTOR_TRUST_PROXY === 'true'/);
assert.match(server, /function getClientIp\(req\)/);
assert.match(server, /RateLimitExceeded/);
assert.match(hive, /HIVE OUTGOING .*bodySummary/);
assert.doesNotMatch(hive, /JSON\.stringify\(body, null, 2\)/);
assert.match(env, /COLLECTOR_RATE_MAX=120/);
console.log('Security configuration tests passed: 12');
