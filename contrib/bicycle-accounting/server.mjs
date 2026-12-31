import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, resolve } from 'node:path';
import { bicycleChain } from './chain.mjs';
import { check, digest, idPattern, openLedger, requestKeyPattern } from './ledger.mjs';

const env = process.env;
const port = Number(env.BICYCLE_ACCOUNTING_PORT || 43530);
const mode = env.BICYCLE_ACCOUNTING_MODE || 'local';
check(Number.isInteger(port) && port > 0 && port <= 65535, 500, 'Set a valid accounting port.');
check(['local', 'production'].includes(mode), 500, 'Choose local or production mode.');
const production = mode === 'production';
const origin = new URL(production ? env.BICYCLE_ACCOUNTING_ORIGIN : `http://127.0.0.1:${port}`);
check(!production || (origin.protocol === 'https:' && origin.origin === env.BICYCLE_ACCOUNTING_ORIGIN), 500,
  'Set the exact HTTPS origin for production, without a trailing slash.');

function secret(path, pattern) {
  if (!path) return '';
  const info = statSync(path);
  const managed = env.CREDENTIALS_DIRECTORY && dirname(realpathSync(path)) === realpathSync(env.CREDENTIALS_DIRECTORY) && !(info.mode & 0o222);
  check(info.isFile() && (managed || !(info.mode & 0o077)) && info.size <= 128, 500,
    'Credential files need private permissions and a valid value.');
  const value = readFileSync(path, 'utf8').trim();
  check(pattern.test(value), 500, 'A configured credential file has an invalid value.');
  return value;
}

const proxyKey = secret(env.BICYCLE_ACCOUNTING_PROXY_KEY_FILE, /^[a-f0-9]{64}$/);
const provisionKey = secret(env.BICYCLE_ACCOUNTING_PROVISION_KEY_FILE, /^bap_[a-f0-9]{64}$/);
check(!production || proxyKey, 500, 'Configure the trusted HTTPS proxy credential.');
const matches = (expected, value) => Boolean(expected && typeof value === 'string' &&
  timingSafeEqual(Buffer.from(digest(expected)), Buffer.from(digest(value))));

process.umask(0o077);
const dataDir = resolve(env.BICYCLE_ACCOUNTING_DATA || './data');
mkdirSync(dataDir, { recursive: true, mode: 0o700 });
check(!(statSync(dataDir).mode & 0o077), 500, 'Protect the accounting data directory with mode 0700.');

function sealKey() {
  const configured = env.BICYCLE_ACCOUNTING_SEAL_KEY_FILE;
  const path = configured || resolve(dataDir, 'seal-key');
  if (!configured && !existsSync(path)) {
    const temporary = mkdtempSync(resolve(dataDir, '.seal-key-'));
    try {
      const file = resolve(temporary, 'key');
      writeFileSync(file, randomBytes(32).toString('hex') + '\n', { mode: 0o600, flag: 'wx', flush: true });
      try { linkSync(file, path); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
    } finally {
      rmSync(temporary, { recursive: true });
    }
  }
  return Buffer.from(secret(path, /^[a-f0-9]{64}$/), 'hex');
}

const chain = bicycleChain({ network: env.BICYCLE_ACCOUNTING_NETWORK,
  daemonUrl: env.BICYCLE_ACCOUNTING_DAEMON_RPC, walletUrl: env.BICYCLE_ACCOUNTING_WALLET_RPC,
  walletConfig: env.BICYCLE_ACCOUNTING_WALLET_CURL_FILE });
const ledger = openLedger(resolve(dataDir, 'ledger.sqlite'), chain, sealKey());
const assets = new Map([
  ['/', ['text/html; charset=utf-8', './public/index.html']],
  ['/app.js', ['text/javascript; charset=utf-8', './public/app.js']],
  ['/style.css', ['text/css; charset=utf-8', './public/style.css']],
  ['/openapi.yaml', ['application/yaml; charset=utf-8', './openapi.yaml']],
].map(([route, [type, file]]) => [route, { type, bytes: readFileSync(new URL(file, import.meta.url)) }]));

const api = '/api/v1';
const institutions = `${api}/institutions`;
const sessionRoute = `${api}/session`;
const cookieName = production ? '__Host-bicycle-books' : 'bicycle-books';
const bearer = req => req.headers.authorization?.match(/^Bearer ([a-z0-9_]+)$/i)?.[1];
const session = req => req.headers.cookie?.split(/;\s*/).find(value => value.startsWith(`${cookieName}=`))?.slice(cookieName.length + 1);
const cookie = (value, seconds) => `${cookieName}=${value}; Max-Age=${seconds}; Path=/; HttpOnly; SameSite=Strict${production ? '; Secure' : ''}`;
const limits = new Map();
const activeVerification = new Set();

function limit(key, maximum) {
  const now = Date.now();
  const previous = limits.get(key);
  const entry = previous?.reset > now ? previous : { count: 0, reset: now + 60_000 };
  check(entry.count < maximum, 429, 'Too many accounting requests. Try again shortly.');
  entry.count++;
  limits.set(key, entry);
}

function headers(res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'");
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  if (production) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
}

function send(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body) + '\n');
}

async function jsonBody(req) {
  check(/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers['content-type'] || ''), 415, 'Send an application/json object.');
  const max = 65_536;
  check(!req.headers['content-length'] || Number(req.headers['content-length']) <= max, 413, 'The request body is too large.');
  let total = 0;
  const buffers = [];
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    total += chunk.length;
    check(total <= max, 413, 'The request body is too large.');
    buffers.push(chunk);
  }
  let value;
  try { value = JSON.parse(Buffer.concat(buffers).toString('utf8')); }
  catch { check(false, 400, 'The request contains invalid JSON.'); }
  check(value && typeof value === 'object' && !Array.isArray(value), 400, 'Send a JSON object.');
  const pending = [[value, 0]];
  for (let index = 0; index < pending.length; index++) {
    const [item, depth] = pending[index];
    check(depth <= 12 && pending.length <= 2048, 400, 'The JSON object has too many nested values.');
    if (item && typeof item === 'object') {
      for (const child of Object.values(item)) pending.push([child, depth + 1]);
    } else {
      check(typeof item !== 'number' || Number.isSafeInteger(item), 400, 'Use strings for amounts and safe whole numbers for numeric fields.');
    }
  }
  return value;
}

async function route(req, res) {
  const host = req.headers.host;
  check(host === origin.host || (!production && host === `localhost:${port}`), 421, 'Use the configured accounting origin.');
  check(!production || (req.headers['x-forwarded-proto'] === 'https' && matches(proxyKey, req.headers['x-bicycle-accounting-proxy'])),
    403, 'Use the configured HTTPS reverse proxy.');
  const trustedOrigin = production ? origin.origin : `http://${host}`;
  check(req.url?.startsWith('/') && !req.url.startsWith('//') && !req.url.includes('\\'), 400, 'Invalid request path.');
  const url = new URL(req.url, trustedOrigin);
  const path = url.pathname;
  const { method } = req;
  if (method === 'GET' && path === '/healthz') return send(res, 200, { status: 'ok', network: chain.publicStatus });
  if (method === 'GET' && assets.has(path)) {
    const { type, bytes } = assets.get(path);
    res.writeHead(200, { 'Content-Type': type });
    res.end(bytes);
    return;
  }
  check(path.startsWith(`${api}/`), 404, 'Page not found.');
  check(['GET', 'POST', 'DELETE'].includes(method), 405, 'HTTP method not allowed.');
  check(!req.headers.origin || req.headers.origin === trustedOrigin, 403, 'Use the accounting website’s origin.');
  check(['same-origin', 'none', undefined].includes(req.headers['sec-fetch-site']), 403, 'Cross-site access is disabled.');
  const key = req.headers['idempotency-key'];
  if (method === 'POST' && path !== sessionRoute) {
    check(typeof key === 'string' && requestKeyPattern.test(key), 400, 'Send a valid Idempotency-Key for this write.');
  }

  if (method === 'POST' && path === institutions) {
    limit('provision', 30);
    check(matches(provisionKey, bearer(req)), 401, 'Use a valid institution provisioning credential.');
    const data = await jsonBody(req);
    return send(res, 201, ledger.mutation('provision', key, method, path, data, () => ledger.enroll(data)));
  }
  const code = session(req);
  if (path === sessionRoute) {
    if (method === 'POST') {
      limit('sign-in', 120);
      const member = ledger.memberForToken(bearer(req));
      check(member, 401, 'The accounting access credential was not accepted.');
      ledger.endSession(code);
      res.setHeader('Set-Cookie', cookie(ledger.createSession(member), 8 * 3600));
      return send(res, 200, { member: ledger.memberView(member) });
    }
    if (method === 'DELETE') {
      ledger.endSession(code);
      res.setHeader('Set-Cookie', cookie('', 0));
      return send(res, 200, { signedOut: true });
    }
  }
  const member = 'authorization' in req.headers ? ledger.memberForToken(bearer(req)) : ledger.sessionFor(code);
  check(member, 401, 'Sign in with an accounting access credential.');
  limit(member.id, 240);
  if (path === sessionRoute) return send(res, 200, { member: ledger.memberView(member) });
  check(path.startsWith(`${institutions}/`), 404, 'Accounting endpoint not found.');
  const [id, ...segments] = path.slice(institutions.length + 1).split('/');
  check(idPattern.test(id) && id === member.organization, 404, 'Institution not found.');
  const book = ledger.institution(id);
  if (method === 'GET') return send(res, 200, ledger.read(member, book, segments, url.searchParams));
  check(method === 'POST', 405, 'HTTP method not allowed.');
  const data = await jsonBody(req);
  const mayVerify = ['settlements', 'wallet', 'seals'].includes(segments[0]) || segments[2] === 'approve';
  if (mayVerify) {
    check(activeVerification.size < 8 && !activeVerification.has(member.id), 429, 'Verification is busy. Retry using the same request key.');
    activeVerification.add(member.id);
  }
  try {
    send(res, 200, await ledger.write(member, book, segments, data, key, path));
  } finally {
    if (mayVerify) activeVerification.delete(member.id);
  }
}

const server = createServer({ requestTimeout: 25_000, headersTimeout: 10_000, keepAliveTimeout: 4000 }, (req, res) => {
  headers(res);
  route(req, res).catch(error => {
    if (res.destroyed) return;
    if (!req.complete) {
      res.setHeader('Connection', 'close');
      req.resume();
    }
    if (error.status < 500) return send(res, error.status, { error: error.message });
    if (error.status === 503) return send(res, 503, { error: error.message });
    console.error('Bicycle Accounting request failed', error.code || error.name);
    send(res, 500, { error: 'The accounting service could not complete this request.' });
  });
});
const cleanup = setInterval(() => {
  for (const [key, entry] of limits) if (entry.reset <= Date.now()) limits.delete(key);
}, 60_000).unref();
server.listen(port, '127.0.0.1', () => console.log(`Bicycle Accounting listening on loopback port ${port}`));
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => {
  clearInterval(cleanup);
  server.close(() => ledger.db.close());
});
