const $ = selector => document.querySelector(selector);
const view = $('#view');
const notice = $('#notice');
const units = { USD: 2, EUR: 2, GBP: 2, NGN: 2, CAD: 2, AUD: 2, ZAR: 2, INR: 2, JPY: 0, BICYCLE: 12 };
const Sections = ['Accounts', 'Journals', 'Reports', 'Seals', 'Settlements', 'Team', 'Audit'];
const types = ['asset', 'liability', 'equity', 'income', 'expense'];
const roles = ['bookkeeper', 'reviewer', 'auditor', 'owner'];
const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
const today = () => new Date().toISOString().slice(0, 10);
const stamp = value => value ? new Date(value).toLocaleString() : '—';
const option = (value, label, select) => `<option value="${esc(value)}"${value === select ? ' selected' : ''}>${esc(label)}</option>`;
const currencyOptions = select => Object.keys(units).map(unit => option(unit, unit, select)).join('');
const values = form => Object.fromEntries(new FormData(form));
const initial = () => ({ journals: null, audit: null, settlements: null, sealId: null, sealedJournalOffset: 0 });
let workspace;
let accounts = [];
let tab = 'Accounts';
let pages = initial();
let challenge;
let reportRange;
let currentReport;
let generation = 0;
const requests = new Map();
const issued = new WeakMap();

function showNotice(text = '', error = false) {
  notice.textContent = text;
  notice.hidden = !text;
  notice.toggleAttribute('data-error', error);
}

function key() {
  return Array.from(crypto.getRandomValues(new Uint8Array(32)), value => value.toString(16).padStart(2, '0')).join('');
}

function credential(form) {
  if (!issued.has(form)) issued.set(form, `bac_${key()}`);
  return issued.get(form);
}

function reveal(token) {
  $('#new-token').value = token;
  $('#credential').showModal();
  $('#new-token').select();
}

$('#credential').addEventListener('close', () => { $('#new-token').value = ''; });

async function request(path, { method = 'GET', body, token, idempotent = false } = {}) {
  const headers = { Accept: 'application/json' };
  const data = body === undefined ? undefined : JSON.stringify(body);
  if (data !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;
  let fingerprint;
  if (idempotent) {
    fingerprint = JSON.stringify([path, data]);
    if (!requests.has(fingerprint)) {
      if (requests.size >= 40) requests.delete(requests.keys().next().value);
      requests.set(fingerprint, key());
    }
    headers['Idempotency-Key'] = requests.get(fingerprint);
  }
  const response = await fetch(path, { method, headers, body: data, credentials: 'same-origin', signal: AbortSignal.timeout(32_000) });
  const result = await response.json();
  if (!response.ok) throw Object.assign(new Error(result.error || 'The request could not be completed.'), { status: response.status });
  if (fingerprint) requests.delete(fingerprint);
  return result;
}

const base = () => `/api/v1/institutions/${workspace.institution.id}`;
const get = path => request(base() + path);
const post = (path, body) => request(base() + path, { method: 'POST', body, idempotent: true });
const may = (...roles) => roles.includes(workspace.member.role);
const walletConfigured = () => workspace.network.configured;

function decimal(value, unit) {
  const number = BigInt(value);
  const places = units[unit];
  const digits = (number < 0n ? -number : number).toString().padStart(places + 1, '0');
  return `${number < 0n ? '−' : ''}${places ? `${digits.slice(0, -places)}.${digits.slice(-places)}` : digits}`;
}

function atomic(raw, unit) {
  if (!raw) return '0';
  const [whole, fraction = ''] = raw.trim().split('.');
  if (!/^\d{1,30}(?:\.\d+)?$/.test(raw.trim()) || fraction.length > units[unit]) throw new Error(`Enter a ${unit} amount with up to ${units[unit]} decimal places.`);
  return BigInt(whole + fraction.padEnd(units[unit], '0')).toString();
}

const money = (value, unit) => esc(decimal(value, unit));
const currencyField = selected => `<label>Currency<select name="currency">${currencyOptions(selected)}</select></label>`;
const empty = message => `<p class="hint">${esc(message)}</p>`;
const action = (kind, label, extra = '') => `<button type="button" class="secondary" data-action="${kind}" ${extra}>${label}</button>`;

function table(headers, rows) {
  return `<div class="scroll"><table><thead><tr>${headers.map(label => `<th scope="col">${label}</th>`).join('')}</tr></thead><tbody>${rows.join('')}</tbody></table></div>`;
}

function download(name, text, type = 'text/plain') {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function loggedOut() {
  generation++;
  workspace = undefined;
  challenge = undefined;
  reportRange = undefined;
  currentReport = undefined;
  accounts = [];
  pages = initial();
  requests.clear();
  tab = 'Accounts';
  view.replaceChildren();
  $('#workspace').hidden = true;
  $('#welcome').hidden = false;
}

async function enter(member) {
  workspace = await request(`/api/v1/institutions/${member.organization}`);
  $('#workspace').hidden = false;
  $('#welcome').hidden = true;
  await render();
}

function accountsView() {
  const list = table(['Code', 'Account', 'Type', 'Currency'], accounts.map(account => `<tr><td>${esc(account.code)}</td><td>${esc(account.name)}${account.wallet ? ' · Treasury' : ''}</td><td>${esc(account.type)}</td><td>${esc(account.currency)}</td></tr>`));
  return `<div class="panel"><h2>Chart of accounts</h2>${list}</div>` + (may('owner') ? `<details class="panel"><summary>Add an account</summary>
    <form data-form="account"><div class="grid"><label>Code<input name="code" maxlength="24" required></label><label>Name<input name="name" maxlength="80" required></label>
    <label>Type<select name="type">${types.map(type => option(type, type)).join('')}</select></label>${currencyField(workspace.institution.currency)}</div>
    <div><label class="actions"><input name="wallet" type="checkbox"> Bicycle treasury account</label></div><button>Add account</button></form></details>` : '');
}

function journalLine(unit) {
  const choices = accounts.filter(item => item.currency === unit).map(item => option(item.id, `${item.code} · ${item.name}`));
  return `<div class="line"><label>Account<select name="account" required><option value="">Select an account</option>${choices.join('')}</select></label>
    <label>Debit<input name="debit" inputmode="decimal" placeholder="0" maxlength="32"></label>
    <label>Credit<input name="credit" inputmode="decimal" placeholder="0" maxlength="32"></label>${action('remove-line', 'Remove')}</div>`;
}

function receiptsField(unit) {
  if (unit !== 'BICYCLE' || !pages.settlements?.length) return '';
  return `<label>Bicycle receipt<select name="receipt"><option value="">No receipt attached</option>${pages.settlements.filter(item => item.state === 'confirmed')
    .map(item => option(item.id, `${decimal(item.amount, 'BICYCLE')} · ${item.txid.slice(0, 16)}…`)).join('')}</select></label>`;
}

function journalCard(journal) {
  const list = table(['Account', 'Debit', 'Credit'], journal.lines.map(line => {
    const account = accounts.find(item => item.id === line.account);
    return `<tr><td>${esc(account ? `${account.code} · ${account.name}` : line.account)}</td><td class="num">${money(line.debit, journal.currency)}</td><td class="num">${money(line.credit, journal.currency)}</td></tr>`;
  }));
  const review = journal.status === 'draft' && may('owner', 'reviewer') && workspace.member.id !== journal.maker ?
    `<form data-form="review" data-id="${journal.id}"><label>Review note<input name="note" maxlength="180" required></label>
    <div class="actions"><button name="decision" value="approve">Approve and post</button><button class="secondary" name="decision" value="reject">Reject</button></div></form>` : '';
  const reverse = journal.status === 'posted' && !journal.reversalOf && may('owner', 'bookkeeper') ?
    `<details><summary>Draft a reversal</summary><form data-form="reverse" data-id="${journal.id}"><label>Reversal date<input name="date" type="date" value="${today()}" required></label>
    <label>Reason<input name="memo" maxlength="220" required></label><button>Save reversal draft</button></form></details>` : '';
  return `<details class="panel"><summary>${esc(journal.date)} · ${esc(journal.memo)} · ${esc(journal.status)} · ${esc(journal.currency)}</summary>
    <p class="hash">${esc(journal.id)}</p>${journal.reversalOf ? `<p>Reversal of <span class="hash">${esc(journal.reversalOf)}</span></p>` : ''}
    ${journal.settlement ? `<p>Settlement ${esc(journal.settlement.state)} · <span class="hash">${esc(journal.settlement.txid)}</span></p>` : ''}
    ${journal.reviewNote ? `<p>${esc(journal.reviewNote)}</p>` : ''}${list}${review}${reverse}</details>`;
}

async function journalsView() {
  const unit = workspace.institution.currency;
  const result = await get('/journals' + (pages.journals ? `?before=${pages.journals}` : ''));
  if (walletConfigured() && may('owner', 'bookkeeper')) pages.settlements = (await get('/settlements')).receipts;
  const editor = may('owner', 'bookkeeper') ? `<details class="panel"><summary>New journal entry</summary><form data-form="journal">
    <div class="grid"><label>Entry date<input name="date" type="date" value="${today()}" max="${today()}" required></label>${currencyField(unit)}</div>
    <label>Memo<input name="memo" maxlength="220" required></label><div id="lines">${journalLine(unit)}${journalLine(unit)}</div>
    <div id="receipt-field">${receiptsField(unit)}</div><div class="actions">${action('add-line', 'Add line')}<button>Save draft</button></div></form></details>` : '';
  return editor + '<h2>Journal entries</h2>' + (result.journals.map(journalCard).join('') || empty('No journal entries on this page.')) +
    `<div class="actions">${pages.journals ? action('page', 'Latest entries') : ''}${result.next ? action('page', 'Older entries', `data-before="${result.next}"`) : ''}</div>`;
}

async function reportsView() {
  const date = today();
  const range = reportRange || { currency: workspace.institution.currency, from: `${date.slice(0, 4)}-01-01`, through: date };
  const result = await get(`/reports?${new URLSearchParams(range)}`);
  currentReport = result;
  const { totals, currency } = result;
  const cards = [['Assets', 'assets'], ['Liabilities', 'liabilities'], ['Total equity', 'totalEquity'], ['Revenue', 'income'], ['Expenses', 'expenses'], ['Net income', 'netIncome']];
  const figures = cards.map(([name, field]) => `<div class="panel metric">${name}<strong>${money(totals[field], currency)}</strong></div>`).join('');
  const list = table(['Account', 'Cumulative debit', 'Cumulative credit', 'Balance', 'Period movement'], result.trialBalance.map(row =>
    `<tr><td>${esc(row.account.code)} · ${esc(row.account.name)}</td>${['debit', 'credit', 'balance', 'movement'].map(field => `<td class="num">${money(row[field], currency)}</td>`).join('')}</tr>`));
  return `<div class="panel"><h2>Financial reports</h2><form data-form="report"><div class="grid">${currencyField(currency)}
    <label>From<input name="from" type="date" value="${esc(range.from)}" required></label><label>Through<input type="date" name="through" value="${esc(range.through)}" max="${date}" required></label></div>
    <div class="actions"><button>Run report</button>${action('report-csv', 'Download CSV')}${action('report-json', 'Download JSON')}</div></form></div>
    <div class="grid">${figures}</div><div class="panel"><h3>Trial balance · ${esc(currency)}</h3><p>${result.balanced ? 'Books balance' : 'Books are out of balance'}</p>
    ${list}<p class="hash">SHA-256 ${esc(result.sha256)}</p></div>${may('owner') ? `<details class="panel"><summary>Close an accounting period</summary>
    <p>Closing locks postings through the selected date and creates a private audit snapshot. ${workspace.institution.closedThrough ? 'Currently closed through ' + esc(workspace.institution.closedThrough) + '.' : ''}</p>
    <form data-form="close"><label>Close through<input name="through" type="date" max="${date}" required></label><button>Close period</button></form></details>` : ''}`;
}

const sealState = anchor => ({ missing: 'Transaction missing', pending: 'Pending confirmation', confirmed: 'Confirmed' })[anchor?.state] || 'Awaiting anchor';

async function sealsView() {
  if (!pages.sealId) {
    const { seals, next } = await get('/seals' + (pages.seals ? `?before=${pages.seals}` : ''));
    return `<section class="panel"><h2>Period seals</h2><p>Close a period to create a snapshot of its journals and reports. Anchor its digest on Bicycle for independent verification.</p>${seals.length ? table(['Closed through', 'Status', 'Confirmations', ''], seals.map(seal =>
      `<tr><td>${esc(seal.through)}</td><td>${sealState(seal.anchor)}</td><td>${seal.anchor?.confirmations ?? '—'}</td>
      <td>${action('open-seal', 'View seal', `data-id="${seal.id}"`)}</td></tr>`)) : empty('No period seals yet.')}
      <div class="actions">${pages.seals ? action('page', 'Latest seals') : ''}${next ? action('page', 'Older seals', `data-before="${next}"`) : ''}</div></section>`;
  }

  const id = pages.sealId;
  const offset = pages.sealedJournalOffset;
  const [seal, { journals, next }] = await Promise.all([get(`/seals/${id}`), get(`/seals/${id}/journals?offset=${offset}`)]);
  const anchor = seal.anchor;
  const canVerify = may('owner') && workspace.network.sealVerification && seal.network === workspace.network.genesis;
  const walletSteps = may('owner') && (!anchor || anchor.state === 'missing') ? `<details class="panel"><summary>Prepare the anchor in your Bicycle wallet</summary>
    <p>Download a wallet RPC request for a self-transfer of one atomic unit. Send the request to your authenticated spend wallet, review its fee and save its transaction ID. Broadcast separately with <code>relay_tx</code> using the returned <code>tx_metadata</code> as <code>hex</code>.</p>
    <form data-form="seal-request" data-id="${id}" data-root="${seal.root}" data-network="${seal.network}">
    <label>Maximum fee (BICYCLE)<input name="max_fee" inputmode="decimal" maxlength="32" placeholder="0.01" required></label>
    <button>Download wallet RPC request</button></form></details>` : '';
  return `<div class="actions">${action('open-seal', 'All seals')}</div><section class="panel"><h2>Seal through ${esc(seal.through)}</h2>
    <p>${sealState(anchor)} · ${anchor?.confirmations ?? 0} of ${workspace.institution.confirmations} required confirmations</p>
    <p>Seal digest <code class="hash">${esc(seal.root)}</code></p><p>Chain genesis <code class="hash">${esc(seal.network)}</code></p>
    ${anchor ? `<p>Transaction <code class="hash">${esc(anchor.txid)}</code></p>
      ${anchor.blockHash ? `<p>Block ${anchor.blockHeight} · <code class="hash">${esc(anchor.blockHash)}</code></p>` : ''}
      <p>Last checked ${esc(stamp(anchor.checkedAt))}</p>` : ''}
    <div class="actions">${action('export-seal', 'Download private snapshot', `data-id="${id}"`)}${anchor && canVerify ? action('refresh-seal', 'Recheck transaction', `data-id="${id}"`) : ''}</div>
    ${canVerify && (!anchor || anchor.state === 'missing') ? `<form data-form="seal-anchor" data-id="${id}">
      <label>Broadcast transaction ID<input name="txid" class="hash" pattern="[a-fA-F0-9]{64}" maxlength="64" required></label>
      <button>${anchor ? 'Verify replacement transaction' : 'Verify and attach transaction'}</button></form>` : ''}
    ${may('owner') && !canVerify ? empty('Connect a Bicycle daemon on this seal’s network to verify its transaction.') : ''}</section>${walletSteps}
    <section class="panel"><h3>Disclose a single journal</h3><p>Each proof shares the selected journal and period details. The rest of the snapshot stays private.</p>
    ${journals.length ? table(['Date', 'Memo', 'Currency', ''], journals.map(journal => `<tr><td>${esc(journal.date)}</td><td>${esc(journal.memo)}</td><td>${esc(journal.currency)}</td>
      <td>${action('export-seal', 'Download journal proof', `data-id="${id}" data-journal="${journal.id}"`)}</td></tr>`)) : empty('No posted journals in this period.')}
    <div class="actions">${offset ? action('seal-journal-page', 'Previous journals', `data-offset="${Math.max(0, offset - 50)}"`) : ''}
    ${next !== null ? action('seal-journal-page', 'More journals', `data-offset="${next}"`) : ''}</div></section>`;
}

async function settlementsView() {
  const { receipts, next } = await get('/settlements' + (pages.settlementCursor ? `?before=${pages.settlementCursor}` : ''));
  const list = table(['Transaction', 'Amount (BICYCLE)', 'Status', 'Confirmations', 'Checked'], receipts.map(item =>
    `<tr><td class="hash">${esc(item.txid)}</td><td class="num">${money(item.amount, 'BICYCLE')}</td><td>${esc(item.state)}</td><td class="num">${item.confirmations}</td>
    <td>${esc(stamp(item.checkedAt))} ${walletConfigured() && may('owner', 'bookkeeper', 'reviewer') ? action('refresh-receipt', 'Recheck', `data-id="${item.id}"`) : ''}</td></tr>`));
  return `<div class="panel"><h2>Bicycle settlements</h2><p>Network ${esc(workspace.network.name)} · ${workspace.institution.confirmations} required confirmations.</p>
    ${walletConfigured() ? '' : '<p>The native Bicycle verifier is disabled for this installation.</p>'}${receipts.length ? list : empty('No verified receipts on this page.')}
    <div class="actions">${pages.settlementCursor ? action('page', 'Latest receipts') : ''}${next ? action('page', 'Older receipts', `data-before="${next}"`) : ''}</div></div>` +
    (walletConfigured() && may('owner', 'bookkeeper') ? `<details class="panel"><summary>Import a payment receipt</summary>
    <p>Paste a Bicycle payment receipt exported from the wallet or Settlement Desk.</p><form data-form="receipt"><label>Receipt JSON<textarea name="receipt" maxlength="10000" required></textarea></label>
    <button>Verify and import</button></form></details><details class="panel"><summary>Import a native wallet proof</summary>
    <p>Use <code>get_tx_proof &lt;transaction&gt; &lt;recipient&gt; &lt;invoice message&gt;</code> in the Bicycle CLI wallet. Paste the contents of <code>monero_tx_proof</code> below.</p>
    <form data-form="native-proof"><label>Transaction ID<input name="txid" maxlength="64" required></label>
    <label>Recipient public address<input name="address" maxlength="115" required></label>
    <label>Invoice message<input name="message" maxlength="55" value="bicycle-invoice-v1-${crypto.randomUUID()}" required></label>
    <label>Proof<textarea name="signature" maxlength="2810" required></textarea></label><button>Verify and import</button></form></details>` : '') +
    `<div class="panel"><h3>Institution wallet</h3>${workspace.wallet ? `<p class="hash">${esc(workspace.wallet.address)}</p><p>Verified ${esc(stamp(workspace.wallet.verifiedAt))}</p>` : empty('No wallet address has been verified.')}
    ${walletConfigured() && may('owner') ? `<form data-form="challenge"><label>Public Bicycle address<input name="address" maxlength="115" required></label><button>Create verification challenge</button></form>` : ''}
    ${challenge ? `<p>Download the challenge and use <code>sign --spend bicycle-challenge.txt</code> in the Bicycle CLI wallet. The challenge expires at ${esc(stamp(challenge.expires))}.</p>
      ${action('download-challenge', 'Download challenge')}<form data-form="verify"><label>Spend-key signature<input name="signature" maxlength="120" required></label><button>Verify wallet</button></form>` : ''}</div>`;
}

async function teamView() {
  const { members } = await get('/members');
  return `<div class="panel"><h2>Team access</h2>${table(['Name', 'Role', 'Status', 'Access'], members.map(member =>
    `<tr><td>${esc(member.name)}</td><td>${esc(member.role)}</td><td>${member.revoked ? 'Revoked' : 'Active'}</td><td><div class="actions">${member.revoked ? '' :
      action('rotate', 'Rotate', `data-id="${member.id}"`) + action('revoke', 'Revoke', `data-id="${member.id}"`)}</div></td></tr>`))}</div>
    <div class="panel"><h3>Add a team member</h3><form data-form="member"><label>Name<input name="name" maxlength="80" required></label>
    <label>Role<select name="role">${roles.map(role => option(role, role)).join('')}</select></label><button>Generate access credential</button></form></div>`;
}

async function auditView() {
  const { events, next } = await get('/audit' + (pages.audit ? `?before=${pages.audit}` : ''));
  return `<div class="panel"><h2>Audit history</h2>${events.length ? table(['When', 'Action', 'Actor', 'Subject', 'Details'], events.map(event =>
    `<tr><td>${esc(stamp(event.created))}</td><td>${esc(event.action)}</td><td class="hash">${esc(event.actor)}</td><td class="hash">${esc(event.subject)}</td><td>${esc(event.detail)}</td></tr>`)) : empty('No audit events on this page.')}
    <div class="actions">${pages.audit ? action('page', 'Latest events') : ''}${next ? action('page', 'Older events', `data-before="${next}"`) : ''}</div></div>`;
}

async function render() {
  const next = ++generation;
  const section = tab;
  if (!workspace) return;
  const { institution, member, network } = workspace;
  $('#institution').textContent = institution.name;
  $('#context').textContent = `${member.name} · ${member.role} · ${institution.currency} · ${network.name}`;
  $('#tabs').innerHTML = Sections.filter(name => name === 'Team' ? may('owner') : name !== 'Seals' || may('owner', 'auditor')).map(name =>
    `<button type="button" data-section="${name}"${section === name ? ' aria-current="page"' : ''}>${name}</button>`).join('');
  view.setAttribute('aria-busy', 'true');
  const screens = { Accounts: accountsView, Journals: journalsView, Reports: reportsView, Seals: sealsView, Settlements: settlementsView, Team: teamView, Audit: auditView };
  try {
    accounts = (await get('/accounts')).accounts;
    if (next !== generation) return;
    const markup = await screens[section]();
    if (next === generation) view.innerHTML = markup;
  } finally {
    if (next === generation) view.removeAttribute('aria-busy');
  }
}

async function run(button, task) {
  if (button) button.disabled = true;
  showNotice();
  try { await task(); }
  catch (error) {
    if (workspace && error.status === 401) loggedOut();
    showNotice(error.name === 'TimeoutError' ? 'The request timed out. You can retry the same action.' : error.message, true);
  } finally { if (button) button.disabled = false; }
}

$('#enroll-currency').innerHTML = currencyOptions('USD');
$('#login').addEventListener('submit', event => {
  event.preventDefault();
  run(event.submitter, async () => {
    const { member } = await request('/api/v1/session', { method: 'POST', token: values(event.target).token.trim() });
    event.target.reset();
    await enter(member);
  });
});
$('#enroll').addEventListener('submit', event => {
  event.preventDefault();
  run(event.submitter, async () => {
    const form = event.target;
    const { provision, ...data } = values(form);
    const token = credential(form);
    const { member } = await request('/api/v1/institutions', { method: 'POST', token: provision.trim(),
      body: { ...data, confirmations: Number(data.confirmations), token }, idempotent: true });
    issued.delete(form);
    form.reset();
    reveal(token);
    await request('/api/v1/session', { method: 'POST', token });
    await enter(member);
  });
});
$('#logout').addEventListener('click', event => run(event.currentTarget, async () => {
  await request('/api/v1/session', { method: 'DELETE' });
  loggedOut();
}));
$('#tabs').addEventListener('click', event => {
  const { section } = event.target.dataset;
  if (section) run(null, async () => { tab = section; await render(); });
});

view.addEventListener('change', event => {
  if (event.target.name === 'currency' && event.target.form?.dataset.form === 'journal') {
    const field = $('#lines');
    field.innerHTML = journalLine(event.target.value).repeat(field.children.length);
    $('#receipt-field').innerHTML = receiptsField(event.target.value);
  }
});

view.addEventListener('submit', event => {
  event.preventDefault();
  const form = event.target;
  const kind = form.dataset.form;
  const id = form.dataset.id;
  const data = values(form);
  run(event.submitter, async () => {
    if (kind === 'account') {
      await post('/accounts', { ...data, wallet: data.wallet === 'on' });
    } else if (kind === 'journal') {
      const { currency, date, memo, receipt } = data;
      const lines = Array.from($('#lines').children, line => ({ account: line.querySelector('[name=account]').value,
        debit: atomic(line.querySelector('[name=debit]').value, currency), credit: atomic(line.querySelector('[name=credit]').value, currency) }));
      await post('/journals', { date, currency, memo, lines, receipt: receipt || null });
      pages.journals = null;
    } else if (kind === 'review') {
      await post(`/journals/${id}/${event.submitter.value}`, { note: data.note });
    } else if (kind === 'reverse') {
      await post(`/journals/${id}/reverse`, data);
      pages.journals = null;
    } else if (kind === 'report') {
      const previous = reportRange;
      reportRange = data;
      try { await render(); } catch (error) { reportRange = previous; throw error; }
      return;
    } else if (kind === 'close') {
      if (!confirm(`Close the books through ${data.through}?`)) return;
      const closed = await post('/periods/close', data);
      pages.sealId = closed.seal.id;
      pages.sealedJournalOffset = 0;
      tab = 'Seals';
    } else if (kind === 'seal-anchor') {
      await post(`/seals/${id}/anchor`, { txid: data.txid.trim().toLowerCase() });
    } else if (kind === 'seal-request') {
      const maxFee = data.max_fee.trim();
      if (BigInt(atomic(maxFee, 'BICYCLE')) <= 0n) throw new Error('Enter a positive fee limit.');
      const payload = { jsonrpc: '2.0', id, method: 'bicycle_prepare_accounting_seal',
        params: { root: form.dataset.root, network: form.dataset.network, max_fee: maxFee } };
      return download(`bicycle-seal-wallet-${id}.json`, JSON.stringify(payload, null, 2), 'application/json');
    } else if (kind === 'receipt') {
      let receipt;
      try { receipt = JSON.parse(data.receipt); }
      catch { throw new Error('Paste a valid Bicycle receipt JSON object.'); }
      await post('/settlements', receipt);
    } else if (kind === 'native-proof') {
      const proof = Object.fromEntries(Object.entries(data).map(([field, value]) => [field, value.trim()]));
      await post('/settlements', { ...proof, kind: 'bicycle-payment-receipt', version: 1, network: workspace.network.genesis });
    } else if (kind === 'challenge') {
      challenge = await post('/wallet/challenge', { address: data.address.trim() });
    } else if (kind === 'verify') {
      await post('/wallet/verify', { signature: data.signature.trim() });
      challenge = undefined;
    } else if (kind === 'member') {
      const token = credential(form);
      await post('/members', { ...data, token });
      issued.delete(form);
      reveal(token);
    }
    workspace = await get('');
    await render();
    showNotice(kind === 'close' ? 'Period closed. The audit snapshot is ready to anchor.' :
      kind === 'challenge' ? 'Wallet verification challenge ready.' : 'Changes saved.');
  });
});

view.addEventListener('click', event => {
  const button = event.target.closest('button[data-action]');
  if (!button) return;
  const { action: kind, id, before } = button.dataset;
  run(button, async () => {
    if (kind === 'add-line') {
      if ($('#lines').children.length >= 40) throw new Error('A journal can contain up to 40 lines.');
      $('#lines').insertAdjacentHTML('beforeend', journalLine(button.form.elements.currency.value));
      $('#lines').lastElementChild.querySelector('select').focus();
      return;
    }
    if (kind === 'remove-line') {
      if ($('#lines').children.length <= 2) throw new Error('A journal needs at least two lines.');
      button.closest('.line').remove();
      return;
    }
    if (kind === 'page') {
      const field = tab === 'Settlements' ? 'settlementCursor' : tab.toLowerCase();
      pages[field] = before || null;
    } else if (kind === 'open-seal') {
      pages.sealId = id || null;
      pages.sealedJournalOffset = 0;
    } else if (kind === 'seal-journal-page') {
      pages.sealedJournalOffset = Number(button.dataset.offset);
    } else if (kind === 'refresh-seal') {
      const seal = await post(`/seals/${id}/refresh`, {});
      showNotice(`${sealState(seal.anchor)} · ${seal.anchor.confirmations} confirmations.`);
    } else if (kind === 'export-seal') {
      const journal = button.dataset.journal;
      const bundle = await get(`/seals/${id}/${journal ? `proof?journal=${journal}` : 'export'}`);
      return download(`bicycle-${journal ? 'journal-proof-' + journal : 'period-seal-' + id}.json`, JSON.stringify(bundle, null, 2), 'application/json');
    } else if (kind === 'refresh-receipt') {
      const receipt = await post(`/settlements/${id}/refresh`, {});
      showNotice(`Settlement status: ${receipt.state}.`);
    } else if (kind === 'download-challenge') {
      return download('bicycle-challenge.txt', challenge.challenge);
    } else if (kind.startsWith('report-')) {
      const report = currentReport;
      const name = `${report.currency}-${report.through}`;
      if (kind === 'report-json') return download(`bicycle-${name}.json`, JSON.stringify(report, null, 2), 'application/json');
      const csvCell = value => `"${(/^[\s]*[=+\-@]/.test(value) ? "'" + value : value).replaceAll('"', '""')}"`;
      const rows = report.trialBalance.map(row => [csvCell(row.account.code), csvCell(row.account.name),
        ...['debit', 'credit', 'balance', 'movement'].map(field => decimal(row[field], report.currency).replace('−', '-'))].join(','));
      return download(`trial-balance-${name}.csv`, ['Code,Account,Debit,Credit,Balance,Period movement', ...rows].join('\r\n'), 'text/csv');
    } else if (kind === 'rotate' || kind === 'revoke') {
      if (!confirm(`${kind === 'rotate' ? 'Rotate' : 'Revoke'} access for this member?`)) return;
      const token = kind === 'rotate' ? credential(button) : undefined;
      await post(`/members/${id}/${kind}`, token ? { token } : {});
      issued.delete(button);
      if (id === workspace.member.id) loggedOut();
      if (token) reveal(token);
      showNotice(kind === 'rotate' ? 'Credential rotated.' : 'Access revoked.');
    }
    if (workspace) await render();
  });
});

request('/api/v1/session').then(({ member }) => enter(member)).catch(error => {
  loggedOut();
  if (error.status !== 401) showNotice(error.message, true);
});
