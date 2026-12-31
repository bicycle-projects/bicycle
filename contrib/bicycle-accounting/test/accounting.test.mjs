import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { openLedger } from '../ledger.mjs';
import { transactionSeal, verifySeal } from '../seal.mjs';

const token = () => `bac_${randomBytes(32).toString('hex')}`;
const date = '2020-01-01';
const query = (values = {}) => new URLSearchParams(values);

test('exact journals, separate review, report ranges, close, and reversals', async () => {
  const genesis = 'b'.repeat(64);
  const ledger = openLedger(':memory:', { publicStatus: { genesis }, genesis });
  const ownerToken = token();
  const { institution: book } = ledger.enroll({ name: 'Accounting test', currency: 'USD', owner: 'Owner', token: ownerToken, confirmations: 2 });
  const owner = ledger.memberForToken(ownerToken);
  const command = (actor, path, data, key = randomUUID()) => ledger.write(actor, book, path.split('/'), data, key, '/' + path);
  const reviewerToken = token();
  await command(owner, 'members', { name: 'Reviewer', role: 'reviewer', token: reviewerToken });
  const reviewer = ledger.memberForToken(reviewerToken);
  const { accounts } = ledger.read(owner, book, ['accounts'], query());
  const account = code => accounts.find(row => row.code === code).id;
  const large = '9223372036854775999';
  const data = { date, currency: 'USD', memo: 'Large invoice', lines: [
    { account: account('1100'), debit: large, credit: '0' }, { account: account('4000'), debit: '0', credit: large },
  ] };
  const key = randomUUID();
  await assert.rejects(command(owner, 'journals', { ...data, lines: [data.lines[0], { ...data.lines[1], credit: '2' }] }), { status: 422 });
  await assert.rejects(command(owner, 'journals', { ...data, currency: 'BICYCLE' }), { status: 400 });
  const entry = await command(owner, 'journals', data, key);
  assert.equal((await command(owner, 'journals', data, key)).id, entry.id);
  await assert.rejects(command(owner, 'journals', { ...data, memo: 'Changed' }, key), { status: 409 });
  await assert.rejects(command(owner, 'periods/close', { through: date }), { status: 409 });
  await assert.rejects(command(owner, `journals/${entry.id}/approve`, { note: 'Self review' }), { status: 403 });
  assert.equal(ledger.read(owner, book, ['reports'], query({ through: date })).totals.income, '0');
  await command(reviewer, `journals/${entry.id}/approve`, { note: 'Verified invoice' });
  assert.throws(() => ledger.db.prepare("UPDATE lines SET debit='0' WHERE journal=?").run(entry.id), /finalized/);
  assert.throws(() => ledger.db.exec('DELETE FROM events'), /append-only/);
  const report = ledger.read(owner, book, ['reports'], query({ through: date }));
  assert.equal(report.totals.income, large);
  assert.equal(report.totals.assets, large);
  assert.equal(report.totals.totalEquity, large);
  assert.equal(report.balanced, true);
  assert.match(report.sha256, /^[a-f0-9]{64}$/);
  const { seal } = await command(owner, 'periods/close', { through: date });
  const exportSeal = () => ledger.read(owner, book, ['seals', seal.id, 'export'], query());
  const snapshot = exportSeal();
  assert.equal(verifySeal(snapshot, seal.root), true);
  const envelope = ledger.db.prepare('SELECT snapshot FROM period_seals WHERE id=?').get(seal.id).snapshot;
  assert.equal(Buffer.from(envelope).includes(Buffer.from('Large invoice')), false);
  assert.throws(() => ledger.db.exec('DELETE FROM period_seals'), /immutable/);
  const proof = ledger.read(owner, book, ['seals', seal.id, 'proof'], query({ journal: entry.id }));
  assert.equal(proof.leaves.length, 2);
  assert.equal(proof.leaves[1].record.reviewer.name, 'Reviewer');
  assert.equal(verifySeal(proof, seal.root), true);
  assert.equal(verifySeal(proof, 'e'.repeat(64)), false);
  const altered = structuredClone(proof);
  altered.leaves[1].record.journal.lines[0].debit = '1';
  assert.equal(verifySeal(altered, seal.root), false);
  const extraSibling = structuredClone(proof);
  extraSibling.leaves[1].siblings.push('0'.repeat(64));
  assert.equal(verifySeal(extraSibling, seal.root), false);
  assert.throws(() => ledger.read(reviewer, book, ['seals', seal.id, 'export'], query()), { status: 403 });
  await assert.rejects(command(owner, `journals/${entry.id}/reverse`, { date, memo: 'In locked period' }), { status: 409 });
  const reversal = await command(owner, `journals/${entry.id}/reverse`, { date: '2020-01-02', memo: 'Correct prior posting' });
  assert.equal(reversal.reversalOf, entry.id);
  await command(reviewer, `journals/${reversal.id}/approve`, { note: 'Confirmed correction' });
  const next = ledger.read(owner, book, ['reports'], query({ from: '2020-01-02', through: '2020-01-02' }));
  assert.equal(next.totals.assets, '0');
  assert.equal(next.totals.income, `-${large}`);
  const later = (await command(owner, 'periods/close', { through: '2020-01-02' })).seal;
  const laterExport = ledger.read(owner, book, ['seals', later.id, 'export'], query());
  assert.equal(later.previousClose, date);
  assert.deepEqual(laterExport.leaves.filter(leaf => leaf.record.kind === 'journal').map(leaf => leaf.record.journal.id), [reversal.id]);
  assert.deepEqual(exportSeal(), snapshot);
  ledger.db.close();
});

test('seal anchor status is scoped, reconciled after a reorg, and replaceable once missing', async () => {
  const genesis = 'b'.repeat(64);
  const first = 'c'.repeat(64), replacement = 'd'.repeat(64), wrong = 'e'.repeat(64);
  const observed = new Map();
  const ledger = openLedger(':memory:', { genesis, observeSeal: async (txid, root) => {
    const result = observed.get(txid);
    if (!result) return { state: 'missing', confirmations: 0 };
    assert.equal(root, result.root);
    return result;
  } });
  const ownerToken = token();
  const { institution: book } = ledger.enroll({ name: 'First institution', currency: 'BICYCLE', owner: 'Owner', token: ownerToken, confirmations: 2 });
  const owner = ledger.memberForToken(ownerToken);
  const command = (path, data, key = randomUUID()) => ledger.write(owner, book, path.split('/'), data, key, '/' + path);
  const key = randomUUID();
  const { seal } = await command('periods/close', { through: date }, key);
  assert.deepEqual(await command('periods/close', { through: date }, key), { ...book, closedThrough: date, seal });
  const path = `seals/${seal.id}`;
  const auditorToken = token();
  await command('members', { name: 'Auditor', role: 'auditor', token: auditorToken });
  const auditor = ledger.memberForToken(auditorToken);
  assert.equal(ledger.read(auditor, book, ['seals', seal.id], query()).root, seal.root);
  await assert.rejects(ledger.write(auditor, book, [...path.split('/'), 'anchor'], { txid: first }, randomUUID(), `/${path}/anchor`), { status: 403 });
  const otherToken = token();
  const { institution: other } = ledger.enroll({ name: 'Second institution', currency: 'BICYCLE', owner: 'Owner', token: otherToken, confirmations: 2 });
  assert.throws(() => ledger.read(ledger.memberForToken(otherToken), other, ['seals', seal.id], query()), { status: 404 });
  await assert.rejects(command(`${path}/anchor`, { txid: wrong }), { status: 409 });
  observed.set(first, { root: seal.root, state: 'pending', confirmations: 0 });
  assert.equal((await command(`${path}/anchor`, { txid: first })).anchor.state, 'pending');
  const confirmed = { root: seal.root, state: 'confirmed', confirmations: 3, blockHeight: 92, blockHash: 'a'.repeat(64) };
  observed.set(first, confirmed);
  assert.equal((await command(`${path}/refresh`, {})).anchor.blockHash, confirmed.blockHash);
  observed.delete(first);
  const missing = (await command(`${path}/refresh`, {})).anchor;
  assert.equal(missing.state, 'missing');
  assert.equal(missing.blockHash, null);
  observed.set(replacement, { ...confirmed, blockHeight: 95 });
  observed.set(first, confirmed);
  await assert.rejects(command(`${path}/anchor`, { txid: replacement }), { status: 409 });
  observed.delete(first);
  const replaced = await command(`${path}/anchor`, { txid: replacement });
  assert.equal(replaced.anchor.txid, replacement);
  assert.equal(replaced.anchor.blockHeight, 95);
  assert.equal(replaced.root, seal.root);
  ledger.db.close();
});

test('only a complete, unique transaction seal nonce is accepted', () => {
  const root = 'a'.repeat(64);
  const field = [...Buffer.from('BicycleAccountingSealV1:'), ...Buffer.from(root, 'hex')];
  const nonce = [2, field.length, ...field];
  const pubkey = [1, ...Buffer.alloc(32, 1)];
  assert.equal(transactionSeal([...pubkey, ...nonce, 2, 9, ...Buffer.alloc(9), 0]), root);
  assert.equal(transactionSeal([...pubkey, ...nonce, ...nonce]), null);
  assert.equal(transactionSeal([2, field.length + 1, 1, ...field]), null);
  assert.equal(transactionSeal([...pubkey, ...nonce.slice(0, -1)]), null);
  assert.equal(transactionSeal([2, field.length | 128, 0, ...field]), null);
});

test('seals retain their original encryption key across a database restore', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'bicycle-seal-key-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const filename = join(directory, 'books.sqlite');
  const chain = { genesis: 'b'.repeat(64) };
  const key = randomBytes(32);
  const ownerToken = token();
  const ledger = openLedger(filename, chain, key);
  const { institution: book } = ledger.enroll({ name: 'Restored books', currency: 'USD', owner: 'Owner', token: ownerToken, confirmations: 2 });
  const { seal } = await ledger.write(ledger.memberForToken(ownerToken), book, ['periods', 'close'], { through: date }, randomUUID(), '/periods/close');
  ledger.db.close();
  assert.throws(() => openLedger(filename, chain, randomBytes(32)), /Restore the original accounting seal encryption key/);
  const restored = openLedger(filename, chain, key);
  try {
    const bundle = restored.read(restored.memberForToken(ownerToken), book, ['seals', seal.id, 'export'], query());
    assert.equal(verifySeal(bundle, seal.root), true);
  } finally { restored.db.close(); }
});

test('receipts are checked freshly, scoped to the institution, and used once', async () => {
  const genesis = 'b'.repeat(64);
  let confirmed = true;
  let observed = 0;
  const chain = { enabled: true, genesis, publicStatus: { genesis }, addressPattern: /^address$/,
    receipt: data => ({ ...data, network: genesis }),
    observe: async () => {
      observed++;
      return confirmed ? { state: 'confirmed', confirmations: 3, amount: '9007199254740993', blockHeight: 40, blockHash: 'a'.repeat(64) }
        : { state: 'missing', confirmations: 0 };
    }, verifyWallet: async (challenge, signature) => assert.equal(signature, challenge.challenge),
  };
  const ledger = openLedger(':memory:', chain);
  const ownerToken = token();
  const { institution: book } = ledger.enroll({ name: 'Chain test', currency: 'BICYCLE', owner: 'Owner', token: ownerToken, confirmations: 2 });
  const owner = ledger.memberForToken(ownerToken);
  const command = (actor, path, data) => ledger.write(actor, book, path.split('/'), data, randomUUID(), '/' + path);
  const reviewerToken = token();
  await command(owner, 'members', { name: 'Reviewer', role: 'reviewer', token: reviewerToken });
  const reviewer = ledger.memberForToken(reviewerToken);
  const { challenge } = await command(owner, 'wallet/challenge', { address: 'address' });
  await command(owner, 'wallet/verify', { signature: challenge });
  const evidence = { address: 'address', txid: 'c'.repeat(64), message: 'book', signature: 'proof' };
  const receipt = await command(owner, 'settlements', evidence);
  await assert.rejects(command(owner, 'settlements', evidence), { status: 409 });
  const { accounts } = ledger.read(owner, book, ['accounts'], query());
  const debit = accounts.find(row => row.wallet).id;
  const credit = accounts.find(row => row.type === 'income').id;
  const data = { currency: 'BICYCLE', date, memo: 'Bicycle settlement', receipt: receipt.id,
    lines: [{ account: debit, debit: receipt.amount, credit: '0' }, { account: credit, debit: '0', credit: receipt.amount }] };
  const draft = await command(owner, 'journals', data);
  await assert.rejects(command(owner, 'journals', data), { status: 409 });
  confirmed = false;
  await assert.rejects(command(reviewer, `journals/${draft.id}/approve`, { note: 'Reorg' }), { status: 409 });
  const missing = await command(reviewer, `settlements/${receipt.id}/refresh`, {});
  assert.equal(missing.state, 'missing');
  confirmed = true;
  const posted = await command(reviewer, `journals/${draft.id}/approve`, { note: 'Confirmed after reconciliation' });
  assert.equal(posted.settlement.state, 'confirmed');
  assert.equal(observed, 5);
  assert.deepEqual(ledger.read(owner, book, ['settlements'], query({ before: receipt.id })).receipts, []);
  ledger.db.close();
});

async function service(t, production = false) {
  const probe = createServer();
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const dir = await mkdtemp(join(tmpdir(), 'bicycle-books-test-'));
  const provision = `bap_${randomBytes(32).toString('hex')}`;
  const proxy = randomBytes(32).toString('hex');
  for (const [name, value] of [['provision', provision], ['proxy', proxy]]) {
    await writeFile(join(dir, name), value, { mode: 0o600 });
    await chmod(join(dir, name), 0o600);
  }
  const child = spawn(process.execPath, [new URL('../server.mjs', import.meta.url).pathname], { stdio: ['ignore', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH, BICYCLE_ACCOUNTING_MODE: production ? 'production' : 'local', BICYCLE_ACCOUNTING_PORT: String(port),
      BICYCLE_ACCOUNTING_DATA: dir, BICYCLE_ACCOUNTING_ORIGIN: 'https://books.example',
      BICYCLE_ACCOUNTING_PROXY_KEY_FILE: join(dir, 'proxy'), BICYCLE_ACCOUNTING_PROVISION_KEY_FILE: join(dir, 'provision') },
  });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  const exit = new Promise(resolve => child.once('exit', resolve));
  t.after(async () => { child.kill(); await exit; await rm(dir, { recursive: true, force: true }); });
  for (let attempt = 0; attempt < 50 && child.exitCode === null && !output.includes('listening'); attempt++) await pause(40);
  assert.match(output, /listening/, output);
  const call = async (path, { headers = {}, method = 'GET', data, bearer, key } = {}) => {
    if (bearer) headers.Authorization = `Bearer ${bearer}`;
    if (key) headers['Idempotency-Key'] = key;
    if (data !== undefined) headers['Content-Type'] = 'application/json';
    const result = await new Promise((resolve, reject) => {
      const pending = httpRequest({ host: '127.0.0.1', port, path, method, headers }, resolve);
      pending.on('error', reject);
      pending.end(data === undefined ? undefined : JSON.stringify(data));
    });
    const chunks = [];
    for await (const chunk of result) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString('utf8');
    return { status: result.statusCode, headers: new Headers(result.headers),
      body: result.headers['content-type']?.startsWith('application/json') ? JSON.parse(body) : body };
  };
  return { call, provision, proxy };
}

test('HTTP enrollment, credentials, tenant isolation, browser files, and revocation', async t => {
  const { call, provision } = await service(t);
  assert.match((await call('/')).body, /Bicycle Accounting/);
  assert.match((await call('/app.js')).body, /function journalsView/);
  assert.match((await call('/openapi.yaml')).body, /openapi: 3\.1\.0/);
  const prefix = '/api/v1';
  const owner = token();
  const data = { name: 'Books', owner: 'Owner', token: owner, currency: 'EUR', confirmations: 2 };
  const provisionBook = (body, bearer = provision) => call(`${prefix}/institutions`, { method: 'POST', data: body, bearer, key: randomUUID() });
  assert.equal((await provisionBook(data, owner)).status, 401);
  const created = await provisionBook(data);
  assert.equal(created.status, 201);
  assert.equal(created.body.member.role, 'owner');
  assert.ok(!JSON.stringify(created.body).includes(owner));
  const book = `${prefix}/institutions/${created.body.institution.id}`;
  const foreign = token();
  assert.equal((await provisionBook({ ...data, token: foreign })).status, 201);
  assert.equal((await call(book, { bearer: foreign })).status, 404);
  assert.equal((await call(book, { bearer: owner, headers: { Origin: 'https://external.example' } })).status, 403);
  assert.equal((await call(book)).status, 401);
  const member = token();
  const added = await call(`${book}/members`, { method: 'POST', data: { name: 'Reader', role: 'auditor', token: member }, bearer: owner, key: randomUUID() });
  const session = await call(`${prefix}/session`, { method: 'POST', bearer: member });
  const setCookie = session.headers.get('set-cookie');
  assert.match(setCookie, /HttpOnly; SameSite=Strict/);
  const cookie = setCookie.split(';')[0];
  assert.equal((await call(book, { headers: { Cookie: cookie } })).status, 200);
  assert.equal((await call(`${book}/members`, { bearer: member })).status, 403);
  const replacement = token();
  const id = added.body.id;
  assert.equal((await call(`${book}/members/${id}/rotate`, { method: 'POST', data: { token: replacement }, bearer: owner, key: randomUUID() })).status, 200);
  assert.equal((await call(book, { headers: { Cookie: cookie } })).status, 401);
  assert.equal((await call(book, { bearer: member })).status, 401);
  assert.equal((await call(book, { bearer: replacement })).status, 200);
  assert.equal((await call(`${book}/members/${id}/revoke`, { method: 'POST', data: {}, bearer: owner, key: randomUUID() })).status, 200);
  assert.equal((await call(book, { bearer: replacement })).status, 401);
});

test('production requires the HTTPS origin and authenticated local proxy', async t => {
  const { call, proxy } = await service(t, true);
  const forward = { Host: 'books.example', 'X-Forwarded-Proto': 'https', 'X-Bicycle-Accounting-Proxy': proxy };
  assert.equal((await call('/healthz')).status, 421);
  assert.equal((await call('/healthz', { headers: { Host: 'books.example', 'X-Forwarded-Proto': 'https' } })).status, 403);
  assert.equal((await call('/healthz', { headers: { ...forward, 'X-Forwarded-Proto': 'http' } })).status, 403);
  assert.equal((await call('/healthz', { headers: forward })).status, 200);
});
