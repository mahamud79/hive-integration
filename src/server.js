// HTTP collector + server-side OAuth.
//
// The browser / GTM POSTs checkout data here, and this server pushes to Hive
// server-side (holding the OAuth tokens, never exposing them to the client).
//
// Local:  npm run dev    (loads .env)
// Render: npm start      (uses the platform's environment variables)

import http from 'node:http';
import { oauthStartAccess } from './oauth-admin.js';
import { URL } from 'node:url';

import {
  createCodeVerifier,
  createCodeChallenge,
  createState,
} from './pkce.js';

import {
  authorizeAndSaveTokens,
  getAuthorizationStatus,
} from './tokens.js';

import {
  pushEvents,
  pushOrders,
} from './hive.js';

import {
  buildEventPayload,
  buildOrderPayload,
  ValidationError,
} from './order-builder.js';

import {
  enqueue,
  startWorker,
  queueEnabled,
  queueDepth,
} from './queue.js';

const PORT = Number(
  process.env.PORT || 8787
);

const ALLOWED_ORIGINS = (
  process.env.COLLECTOR_ALLOWED_ORIGIN || 'http://localhost:3000'
)
  .split(',')
  .map((origin) => origin.trim())
  .filter(Boolean);

const MAX_BODY_BYTES =
  256 * 1024;

// Basic per-process abuse guard for public collection routes. For multi-instance
// production deployments, use a shared Redis/API gateway limiter as well.
const RATE_WINDOW_MS = Number(process.env.COLLECTOR_RATE_WINDOW_MS || 60_000);
const RATE_MAX = Number(process.env.COLLECTOR_RATE_MAX || 120);
const RATE_BUCKET_MAX = 20_000;
const requestBuckets = new Map();
let rateLimitChecks = 0;

if (!Number.isSafeInteger(RATE_WINDOW_MS) || RATE_WINDOW_MS < 1 ||
    !Number.isSafeInteger(RATE_MAX) || RATE_MAX < 1) {
  throw new Error('COLLECTOR_RATE_WINDOW_MS and COLLECTOR_RATE_MAX must be positive safe integers');
}

function pruneRateBuckets(now) {
  for (const [key, bucket] of requestBuckets) {
    if (now - bucket.startedAt >= RATE_WINDOW_MS) requestBuckets.delete(key);
  }
}

function rateLimitExceeded(ip) {
  const now = Date.now();
  rateLimitChecks += 1;
  // Periodic cleanup bounds stale entries; the hard cap prevents unbounded
  // growth if many unique source IPs arrive inside one window.
  if (rateLimitChecks % 256 === 0 || requestBuckets.size >= RATE_BUCKET_MAX) {
    pruneRateBuckets(now);
  }

  const key = ip || 'unknown';
  const current = requestBuckets.get(key);
  if (!current || now - current.startedAt >= RATE_WINDOW_MS) {
    if (!current && requestBuckets.size >= RATE_BUCKET_MAX) return true;
    requestBuckets.set(key, { startedAt: now, count: 1 });
    return false;
  }
  current.count += 1;
  return current.count > RATE_MAX;
}

// Only trust X-Forwarded-For when the deployment platform's proxy behaviour
// has been verified and COLLECTOR_TRUST_PROXY=true is explicitly configured.
function getClientIp(req) {
  if (process.env.COLLECTOR_TRUST_PROXY === 'true') {
    const forwarded = req.headers['x-forwarded-for'];
    if (typeof forwarded === 'string' && forwarded.trim()) {
      const candidate = forwarded.split(',')[0].trim();
      if (candidate) return candidate;
    }
  }
  return req.socket.remoteAddress || 'unknown';
}

function originAllowed(origin) {
  // Non-browser/server-to-server requests may omit Origin.
  if (!origin) return true;
  if (ALLOWED_ORIGINS.includes('*')) return process.env.NODE_ENV !== 'production';
  return ALLOWED_ORIGINS.some((allowed) => {
    if (allowed === origin) return true;
    if (allowed.startsWith('*.')) {
      try { return new URL(origin).hostname.endsWith(allowed.slice(1)); } catch { return false; }
    }
    return false;
  });
}

const {
  HIVE_CLIENT_ID,
  HIVE_CLIENT_SECRET,
  HIVE_REDIRECT_URI,
  HIVE_AUTHORIZE_URL,
  HIVE_TOKEN_URL,
  HIVE_SCOPES,
  HIVE_TOUR_ID,
} = process.env;

/*
 * Short-lived PKCE state for the OAuth handshake.
 *
 * The /oauth/start and /oauth/callback requests must reach
 * the same running process within 10 minutes.
 */
const pkceStore = new Map();

function rememberPkce(state, verifier) {
  const cutoff = Date.now() - 600000;
  for (const [key, value] of pkceStore) {
    if (value.ts <= cutoff) pkceStore.delete(key);
  }
  if (pkceStore.size >= 32) return false;
  pkceStore.set(state, { verifier, ts: Date.now() });
  return true;
}

function setCors(
  res,
  reqOrigin
) {
  let allow =
    ALLOWED_ORIGINS[0] || '*';

  if (
    ALLOWED_ORIGINS.includes('*')
  ) {
    allow = '*';
  } else if (reqOrigin) {
    const cleanOrigin =
      reqOrigin.replace(
        /^https?:\/\//,
        ''
      );

    const ok =
      ALLOWED_ORIGINS.some(
        (origin) => {
          const cleanAllowed =
            origin.replace(
              /^https?:\/\//,
              ''
            );

          if (
            cleanAllowed.startsWith(
              '*.'
            )
          ) {
            const domain =
              cleanAllowed.slice(2);

            return (
              cleanOrigin === domain ||
              cleanOrigin.endsWith(
                '.' + domain
              )
            );
          }

          return (
            cleanOrigin ===
            cleanAllowed
          );
        }
      );

    if (ok) {
      allow = reqOrigin;
    }
  }

  res.setHeader(
    'Access-Control-Allow-Origin',
    allow
  );

  res.setHeader(
    'Access-Control-Allow-Methods',
    'POST, GET, OPTIONS'
  );

  res.setHeader(
    'Access-Control-Allow-Headers',
    'Content-Type'
  );

  res.setHeader(
    'Vary',
    'Origin'
  );
}

function sendJson(
  res,
  status,
  obj
) {
  res.writeHead(
    status,
    {
      'Content-Type':
        'application/json; charset=utf-8',
    }
  );

  res.end(
    JSON.stringify(obj)
  );
}

function sendHtml(
  res,
  status,
  html
) {
  res.writeHead(
    status,
    {
      'Content-Type':
        'text/html; charset=utf-8',
    }
  );

  res.end(html);
}

function readJsonBody(req) {
  return new Promise(
    (resolve, reject) => {
      let size = 0;
      const chunks = [];

      req.on(
        'data',
        (chunk) => {
          size += chunk.length;

          if (
            size >
            MAX_BODY_BYTES
          ) {
            reject(
              new ValidationError(
                'Request body too large'
              )
            );

            req.destroy();
            return;
          }

          chunks.push(chunk);
        }
      );

      req.on(
        'end',
        () => {
          const raw =
            Buffer
              .concat(chunks)
              .toString('utf8')
              .trim();

          if (!raw) {
            resolve({});
            return;
          }

          try {
            resolve(
              JSON.parse(raw)
            );
          } catch {
            reject(
              new ValidationError(
                'Invalid JSON body'
              )
            );
          }
        }
      );

      req.on(
        'error',
        reject
      );
    }
  );
}

async function exchangeCodeForTokens(
  code,
  codeVerifier
) {
  const body =
    new URLSearchParams({
      grant_type:
        'authorization_code',

      code,

      redirect_uri:
        HIVE_REDIRECT_URI,

      client_id:
        HIVE_CLIENT_ID,

      client_secret:
        HIVE_CLIENT_SECRET,

      code_verifier:
        codeVerifier,
    });

  const response =
    await fetch(HIVE_TOKEN_URL, { method: 'POST', signal: AbortSignal.timeout(30000),

        headers: {
          'Content-Type':
            'application/x-www-form-urlencoded',
        },

        body,
      }
    );

  const text =
    await response.text();

  if (!response.ok) {
    throw new Error(
      'Token exchange failed (' +
      response.status + ')'
    );
  }

  return JSON.parse(text);
}

// -------------------------------------------------------
// Collector handlers
//
// Validation runs inline so a genuinely bad payload still gets a
// 422 immediately. Delivery to Hive goes through the Redis queue,
// which retries 429s with backoff and survives restarts.
// -------------------------------------------------------

async function pushInline(event, order) {
  const eventRes = await pushEvents([event]);
  const orderRes = await pushOrders([order]);

  return {
    event_id: order.event_id,
    order_id: order.order_id,
    status: order.status,
    queued: false,
    hive: { event: eventRes.status, order: orderRes.status },
  };
}

async function handleOrder(payload) {
  const event = buildEventPayload(payload.event);
  const order = buildOrderPayload(payload);

  if (!queueEnabled) {
    return pushInline(event, order);
  }

  try {
    const jobId = await enqueue('order', { event, order });

    return {
      event_id: order.event_id,
      order_id: order.order_id,
      status: order.status,
      queued: true,
      job_id: jobId,
    };
  } catch (err) {
    /*
     * Redis unreachable or over quota. Trying Hive directly is
     * better than dropping a paid order on the floor.
     */
    console.error(
      'Enqueue failed, pushing inline: ' + err.message
    );

    return pushInline(event, order);
  }
}

async function handleEvent(payload) {
  const event = buildEventPayload(payload.event || payload);

  if (!queueEnabled) {
    const response = await pushEvents([event]);

    return {
      event_id: event.event_id,
      queued: false,
      hive: { event: response.status },
    };
  }

  try {
    const jobId = await enqueue('event', event);

    return {
      event_id: event.event_id,
      queued: true,
      job_id: jobId,
    };
  } catch (err) {
    console.error(
      'Enqueue failed, pushing inline: ' + err.message
    );

    const response = await pushEvents([event]);

    return {
      event_id: event.event_id,
      queued: false,
      hive: { event: response.status },
    };
  }
}

const server =
  http.createServer(
    async (
      req,
      res
    ) => {
      const requestUrl =
        new URL(
          req.url,
          'http://localhost:' +
          PORT
        );

      const reqPath =
        requestUrl.pathname;

      // -------------------------------------------------
      // OAuth start
      // -------------------------------------------------

      if (
        req.method === 'GET' &&
        reqPath ===
          '/oauth/start'
      ) {
        res.setHeader("Cache-Control", "no-store");
        res.setHeader("Referrer-Policy", "no-referrer");
        const access = oauthStartAccess(req.headers.authorization, process.env.OAUTH_ADMIN_SECRET);
        if (access !== 200) {
          if (access === 401) res.setHeader("WWW-Authenticate", 'Basic realm="OAuth administrator", charset="UTF-8"');
          return sendHtml(res, access, "<h1>Administrator authorization required</h1>");
        }
        const missing = [];

        if (
          !HIVE_CLIENT_ID
        ) {
          missing.push(
            'HIVE_CLIENT_ID'
          );
        }

        if (
          !HIVE_REDIRECT_URI
        ) {
          missing.push(
            'HIVE_REDIRECT_URI'
          );
        }

        if (
          !HIVE_AUTHORIZE_URL
        ) {
          missing.push(
            'HIVE_AUTHORIZE_URL'
          );
        }

        /*
         * This is now mandatory.
         *
         * For the production Bingo Loco brand:
         * HIVE_TOUR_ID=135315
         */
        if (
          !HIVE_TOUR_ID
        ) {
          missing.push(
            'HIVE_TOUR_ID'
          );
        }

        if (
          missing.length
        ) {
          return sendHtml(
            res,
            500,
            '<h1>Missing OAuth config</h1>' +
            '<p>Set these Render environment variables:</p>' +
            '<pre>' +
            missing.join('\n') +
            '</pre>'
          );
        }

        const verifier =
          createCodeVerifier();

        const challenge =
          createCodeChallenge(
            verifier
          );

        const state =
          createState();

        if (!rememberPkce(state, verifier)) return sendHtml(res, 429, "<h1>Too many pending authorization sessions</h1>");

        /*
         * URL/searchParams is safer than manually joining
         * the query string and preserves any existing
         * query parameters on HIVE_AUTHORIZE_URL.
         */
        const authorizeUrl =
          new URL(
            HIVE_AUTHORIZE_URL
          );

        authorizeUrl
          .searchParams
          .set(
            'response_type',
            'code'
          );

        authorizeUrl
          .searchParams
          .set(
            'client_id',
            HIVE_CLIENT_ID
          );

        authorizeUrl
          .searchParams
          .set(
            'redirect_uri',
            HIVE_REDIRECT_URI
          );

        authorizeUrl
          .searchParams
          .set(
            'scope',
            HIVE_SCOPES ||
            'events:write orders:write contacts:write'
          );

        authorizeUrl
          .searchParams
          .set(
            'code_challenge',
            challenge
          );

        authorizeUrl
          .searchParams
          .set(
            'code_challenge_method',
            'S256'
          );

        authorizeUrl
          .searchParams
          .set(
            'state',
            state
          );

        /*
         * Required for the initial partner grant.
         * This tells Hive which brand/tour the OAuth
         * authorization should be connected to.
         */
        authorizeUrl
          .searchParams
          .set(
            'tour_id',
            HIVE_TOUR_ID
          );

        res.writeHead(
          302,
          {
            Location:
              authorizeUrl.toString(),
          }
        );

        res.end();
        return;
      }

      // -------------------------------------------------
      // OAuth callback
      // -------------------------------------------------

      if (
        req.method === 'GET' &&
        reqPath ===
          '/oauth/callback'
      ) {
        const error =
          requestUrl
            .searchParams
            .get('error');

        const code =
          requestUrl
            .searchParams
            .get('code');

        const state =
          requestUrl
            .searchParams
            .get('state');

        if (error) {
          return sendHtml(
            res,
            400,
            '<h1>Authorization failed</h1><p>Authorization was not completed.</p>'
          );
        }

        if (!code) {
          return sendHtml(
            res,
            400,
            '<h1>Authorization failed</h1>' +
            '<p>No authorization code was returned.</p>'
          );
        }

        const entry =
          state &&
          pkceStore.get(
            state
          );

        if (!entry || !Number.isFinite(entry.ts) || Date.now() - entry.ts >= 600000) {
          if (entry) pkceStore.delete(state);
          return sendHtml(
            res,
            400,
            '<h1>Invalid or expired state</h1>' +
            '<p>Start again at /oauth/start</p>'
          );
        }

        pkceStore.delete(
          state
        );

        try {
          await authorizeAndSaveTokens(() => exchangeCodeForTokens(code, entry.verifier));

          return sendHtml(
            res,
            200,
            '<h1>Authorized!</h1>' +
            '<p>Tokens saved. The collector is ready.</p>' +
            '<p>Target Hive brand/tour: ' +
            HIVE_TOUR_ID +
            '</p>'
          );
        } catch (error) {
          return sendHtml(
            res,
            500,
            '<h1>Authorization could not be completed</h1><p>Contact the integration administrator.</p>'
          );
        }
      }

      // -------------------------------------------------
      // Health/status
      // -------------------------------------------------

      if (
        req.method === 'GET' &&
        (
          reqPath === '/health' ||
          reqPath === '/'
        )
      ) {
        const authorization = await getAuthorizationStatus();

        let queue = null;

        try {
          queue = await queueDepth();
        } catch (err) {
          queue = { error: 'Queue status unavailable' };
        }

        return sendJson(
          res,
          200,
          {
            ok: true,

            ...authorization,

            queue,

            tour_configured:
              Boolean(
                HIVE_TOUR_ID
              ),
          }
        );
      }

      // -------------------------------------------------
      // Collector endpoints
      // -------------------------------------------------

      setCors(
        res,
        req.headers.origin
      );

      if (
        req.method ===
        'OPTIONS'
      ) {
        res.writeHead(204);
        res.end();
        return;
      }

      if (
        req.method ===
          'POST' &&
        (
          reqPath ===
            '/collect/order' ||
          reqPath ===
            '/collect/event'
        )
      ) {
        const requestOrigin = req.headers.origin;
        if (!originAllowed(requestOrigin)) {
          return sendJson(res, 403, { error: 'Forbidden', message: 'Origin not allowed' });
        }
        const clientIp = getClientIp(req);
        if (rateLimitExceeded(clientIp)) {
          return sendJson(res, 429, { error: 'RateLimitExceeded', message: 'Too many collection requests' });
        }
        try {
          const payload =
            await readJsonBody(
              req
            );

          const result =
            reqPath ===
              '/collect/order'
              ? await handleOrder(
                  payload
                )
              : await handleEvent(
                  payload
                );

          return sendJson(
            res,
            202,
            {
              accepted: true,
              ...result,
            }
          );
        } catch (error) {
          if (
            error instanceof
            ValidationError
          ) {
            return sendJson(
              res,
              422,
              {
                error:
                  'ValidationError',

                message:
                  error.message,
              }
            );
          }

          const status =
            error.status &&
            error.status >= 400 &&
            error.status < 600
              ? error.status
              : 502;

          console.error(
            'Collector error:',
            error.message,
            error.response || ''
          );

          return sendJson(
            res,
            status,
            {
              error:
                'UpstreamError',

              message:
                error.message,

              details:
                error.response ||
                null,
            }
          );
        }
      }

      return sendJson(
        res,
        404,
        {
          error:
            'NotFound',

          message:
            'Unknown route',
        }
      );
    }
  );

server.listen(
  PORT,
  () => {
    startWorker();

    console.log(
      'Hive collector listening on port ' +
      PORT
    );

    console.log(
      '  GET  /oauth/start      authorize this server with Hive'
    );

    console.log(
      '  GET  /oauth/callback   OAuth redirect target'
    );

    console.log(
      '  POST /collect/order    status "started" = abandoned cart, "completed" = purchase'
    );

    console.log(
      '  POST /collect/event    upsert an event only'
    );

    console.log(
      '  GET  /health           { ok, authorized, queue, tour_configured }'
    );

    console.log(
      'Allowed CORS origins: ' +
      ALLOWED_ORIGINS.join(
        ', '
      )
    );

    console.log(
      'Hive tour/brand configured: ' +
      (
        HIVE_TOUR_ID
          ? 'yes'
          : 'no'
      )
    );
  }
);
