import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { canonical, createSeal, decryptSeal, discloseJournal, encryptSeal, hashPattern, sealFormat } from './seal.mjs';

export const scales = Object.freeze({ USD: 2, EUR: 2, GBP: 2, NGN: 2, CAD: 2, AUD: 2, ZAR: 2, INR: 2, JPY: 0, BICYCLE: 12 });
export const digest = value => createHash('sha256').update(value).digest('hex');
export const tokenPattern = /^bac_[a-f0-9]{64}$/;
export const requestKeyPattern = /^[A-Za-z0-9._:-]{8,128}$/;
export const idPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const codePattern = /^[A-Z0-9][A-Z0-9.-]{0,23}$/;
const datePattern = /^\d{4}-\d{2}-\d{2}$/;
const atomicPattern = /^(0|[1-9]\d{0,29})$/;
const accountTypes = ['asset', 'liability', 'equity', 'income', 'expense'];
const roles = ['owner', 'bookkeeper', 'reviewer', 'auditor'];
const day = 86_400_000;
const today = () => new Date().toISOString().slice(0, 10);

export function check(ok, status, message) {
  if (!ok) throw Object.assign(new Error(message), { status });
}

function text(value, max, label) {
  check(typeof value === 'string', 400, 'Enter ' + label + '.');
  const clean = value.trim();
  check(clean.length > 0 && clean.length <= max && !/[\x00-\x1f\x7f]/.test(clean), 400, 'Enter ' + label + ' up to ' + max + ' characters.');
  return clean;
}

function date(value) {
  const stamp = typeof value === 'string' && datePattern.test(value) ? Date.parse(value + 'T00:00:00Z') : NaN;
  check(Number.isFinite(stamp) && new Date(stamp).toISOString().slice(0, 10) === value && value >= '1900-01-01', 400, 'Enter a valid accounting date.');
  return value;
}

function amount(value) {
  check(typeof value === 'string' && atomicPattern.test(value), 400, 'Send debit and credit amounts as strings of integer minor units.');
  return BigInt(value);
}

function currency(value) {
  check(typeof value === 'string' && Object.hasOwn(scales, value), 400, 'Select a supported currency.');
  return value;
}

const schema = [
  'PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000;',
  'CREATE TABLE IF NOT EXISTS organizations (id TEXT PRIMARY KEY, name TEXT NOT NULL, currency TEXT NOT NULL, confirmations INTEGER NOT NULL, closed_through TEXT, created INTEGER NOT NULL) STRICT;',
  'CREATE TABLE IF NOT EXISTS members (id TEXT PRIMARY KEY, organization TEXT NOT NULL REFERENCES organizations(id), name TEXT NOT NULL, role TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, revoked INTEGER, created INTEGER NOT NULL) STRICT;',
  'CREATE INDEX IF NOT EXISTS members_organization ON members(organization);',
  'CREATE TABLE IF NOT EXISTS sessions (hash TEXT PRIMARY KEY, member TEXT NOT NULL REFERENCES members(id), expires INTEGER NOT NULL) STRICT;',
  'CREATE INDEX IF NOT EXISTS sessions_expiry ON sessions(expires);',
  'CREATE TABLE IF NOT EXISTS accounts (organization TEXT NOT NULL REFERENCES organizations(id), id TEXT NOT NULL, code TEXT NOT NULL, name TEXT NOT NULL, type TEXT NOT NULL, currency TEXT NOT NULL, wallet INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(organization,id), UNIQUE(organization,code)) STRICT;',
  'CREATE TABLE IF NOT EXISTS journals (organization TEXT NOT NULL REFERENCES organizations(id), id TEXT NOT NULL, entry_date TEXT NOT NULL, memo TEXT NOT NULL, currency TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN (\'draft\',\'posted\',\'rejected\')), maker TEXT NOT NULL REFERENCES members(id), reviewer TEXT REFERENCES members(id), review_note TEXT, created INTEGER NOT NULL, reviewed INTEGER, receipt TEXT, reversal TEXT, PRIMARY KEY(organization,id), FOREIGN KEY(organization,reversal) REFERENCES journals(organization,id)) STRICT;',
  'CREATE INDEX IF NOT EXISTS journals_organization_date ON journals(organization,status,entry_date,id);',
  'CREATE UNIQUE INDEX IF NOT EXISTS journal_reversal ON journals(organization,reversal) WHERE reversal IS NOT NULL AND status <> \'rejected\';',
  'CREATE TABLE IF NOT EXISTS lines (organization TEXT NOT NULL, journal TEXT NOT NULL, position INTEGER NOT NULL, account TEXT NOT NULL, debit TEXT NOT NULL, credit TEXT NOT NULL, PRIMARY KEY(organization,journal,position), FOREIGN KEY(organization,journal) REFERENCES journals(organization,id), FOREIGN KEY(organization,account) REFERENCES accounts(organization,id)) STRICT;',
  'CREATE TABLE IF NOT EXISTS receipts (organization TEXT NOT NULL REFERENCES organizations(id), id TEXT NOT NULL, network TEXT NOT NULL, txid TEXT NOT NULL, address TEXT NOT NULL, message TEXT NOT NULL, signature TEXT NOT NULL, amount TEXT NOT NULL, block_hash TEXT NOT NULL, block_height INTEGER NOT NULL, confirmations INTEGER NOT NULL, state TEXT NOT NULL, checked INTEGER NOT NULL, PRIMARY KEY(organization,id), UNIQUE(organization,network,txid,address)) STRICT;',
  'CREATE UNIQUE INDEX IF NOT EXISTS journal_receipt ON journals(organization,receipt) WHERE receipt IS NOT NULL AND status <> \'rejected\';',
  'CREATE TABLE IF NOT EXISTS challenges (organization TEXT PRIMARY KEY REFERENCES organizations(id), address TEXT NOT NULL, network TEXT NOT NULL, challenge TEXT NOT NULL, expires INTEGER NOT NULL) STRICT;',
  'CREATE TABLE IF NOT EXISTS wallets (organization TEXT PRIMARY KEY REFERENCES organizations(id), address TEXT NOT NULL, network TEXT NOT NULL, challenge TEXT NOT NULL, signature TEXT NOT NULL, verified INTEGER NOT NULL) STRICT;',
  'CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY, organization TEXT NOT NULL REFERENCES organizations(id), actor TEXT NOT NULL, action TEXT NOT NULL, subject TEXT NOT NULL, detail TEXT NOT NULL, created INTEGER NOT NULL) STRICT;',
  'CREATE INDEX IF NOT EXISTS events_organization ON events(organization,id);',
  'CREATE TABLE IF NOT EXISTS requests (actor TEXT NOT NULL, key TEXT NOT NULL, fingerprint TEXT NOT NULL, response TEXT NOT NULL, PRIMARY KEY(actor,key)) STRICT;',
  `CREATE TABLE IF NOT EXISTS period_seals (
    organization TEXT NOT NULL REFERENCES organizations(id), id TEXT NOT NULL, previous_close TEXT, through TEXT NOT NULL,
    created INTEGER NOT NULL, network TEXT NOT NULL, root TEXT NOT NULL, leaf_count INTEGER NOT NULL, snapshot BLOB NOT NULL,
    PRIMARY KEY(organization,id), UNIQUE(organization,through)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS seal_anchors (
    organization TEXT NOT NULL, seal TEXT NOT NULL, txid TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('pending','confirmed','missing')), block_hash TEXT, block_height INTEGER,
    confirmations INTEGER NOT NULL, checked INTEGER NOT NULL, revision INTEGER NOT NULL,
    PRIMARY KEY(organization,seal), FOREIGN KEY(organization,seal) REFERENCES period_seals(organization,id)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS seal_settings (id INTEGER PRIMARY KEY CHECK(id=1), key_digest TEXT NOT NULL) STRICT;
  CREATE TRIGGER IF NOT EXISTS period_seals_no_update BEFORE UPDATE ON period_seals BEGIN SELECT RAISE(ABORT, 'Period seals are immutable'); END;
  CREATE TRIGGER IF NOT EXISTS period_seals_no_delete BEFORE DELETE ON period_seals BEGIN SELECT RAISE(ABORT, 'Period seals are immutable'); END;`,
  'CREATE TRIGGER IF NOT EXISTS journals_final_update BEFORE UPDATE ON journals WHEN OLD.status <> \'draft\' BEGIN SELECT RAISE(ABORT, \'Journal is finalized\'); END;',
  'CREATE TRIGGER IF NOT EXISTS journals_final_delete BEFORE DELETE ON journals WHEN OLD.status <> \'draft\' BEGIN SELECT RAISE(ABORT, \'Journal is finalized\'); END;',
  'CREATE TRIGGER IF NOT EXISTS lines_final_insert BEFORE INSERT ON lines WHEN (SELECT status FROM journals WHERE organization = NEW.organization AND id = NEW.journal) <> \'draft\' BEGIN SELECT RAISE(ABORT, \'Journal is finalized\'); END;',
  'CREATE TRIGGER IF NOT EXISTS lines_final_update BEFORE UPDATE ON lines WHEN (SELECT status FROM journals WHERE organization = OLD.organization AND id = OLD.journal) <> \'draft\' OR (SELECT status FROM journals WHERE organization = NEW.organization AND id = NEW.journal) <> \'draft\' BEGIN SELECT RAISE(ABORT, \'Journal is finalized\'); END;',
  'CREATE TRIGGER IF NOT EXISTS lines_final_delete BEFORE DELETE ON lines WHEN (SELECT status FROM journals WHERE organization = OLD.organization AND id = OLD.journal) <> \'draft\' BEGIN SELECT RAISE(ABORT, \'Journal is finalized\'); END;',
  'CREATE TRIGGER IF NOT EXISTS events_no_update BEFORE UPDATE ON events BEGIN SELECT RAISE(ABORT, \'Audit events are append-only\'); END;',
  'CREATE TRIGGER IF NOT EXISTS events_no_delete BEFORE DELETE ON events BEGIN SELECT RAISE(ABORT, \'Audit events are append-only\'); END;',
].join('\n');

export function openLedger(filename, chain, sealKey = filename === ':memory:' ? randomBytes(32) : null) {
  check(Buffer.isBuffer(sealKey) && sealKey.length === 32, 500, 'Configure a 32-byte accounting seal key.');
  const db = new DatabaseSync(filename);
  db.exec(schema);
  const one = (sql, ...args) => db.prepare(sql).get(...args);
  const all = (sql, ...args) => db.prepare(sql).all(...args);
  const run = (sql, ...args) => db.prepare(sql).run(...args);
  const keyDigest = digest(sealKey);
  const savedKey = one('SELECT key_digest FROM seal_settings WHERE id=1');
  if (savedKey && savedKey.key_digest !== keyDigest) {
    db.close();
    check(false, 500, 'Restore the original accounting seal encryption key.');
  }
  const tx = work => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  };
  const event = (member, action, subject, detail = '') => run(
    'INSERT INTO events (organization,actor,action,subject,detail,created) VALUES (?,?,?,?,?,?)',
    member.organization, member.id, action, subject, detail, Date.now());
  const requireRole = (member, ...allowed) => check(allowed.includes(member.role), 403, 'Your role does not allow this action.');
  const ownerCount = organization => one("SELECT count(*) AS count FROM members WHERE organization = ? AND role = 'owner' AND revoked IS NULL", organization).count;

  function memberView(row) {
    return { id: row.id, name: row.name, role: row.role, organization: row.organization, revoked: row.revoked };
  }

  function memberForToken(token) {
    if (typeof token !== 'string' || !tokenPattern.test(token)) return null;
    return one('SELECT * FROM members WHERE token_hash = ? AND revoked IS NULL', digest(token)) || null;
  }

  function sessionFor(token) {
    if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) return null;
    return one('SELECT m.* FROM sessions s JOIN members m ON m.id = s.member WHERE s.hash = ? AND s.expires > ? AND m.revoked IS NULL',
      digest(token), Date.now()) || null;
  }

  function createSession(member) {
    const code = randomBytes(32).toString('hex');
    tx(() => {
      run('DELETE FROM sessions WHERE expires <= ?', Date.now());
      run('INSERT INTO sessions VALUES (?,?,?)', digest(code), member.id, Date.now() + day / 3);
    });
    return code;
  }

  function endSession(token) {
    if (typeof token === 'string') run('DELETE FROM sessions WHERE hash = ?', digest(token));
  }

  function mutation(actor, key, method, path, data, work) {
    check(typeof key === 'string' && requestKeyPattern.test(key), 400, 'Send an Idempotency-Key containing 8 to 128 letters, digits or separators.');
    const fingerprint = digest(canonical([method, path, data]));
    return tx(() => {
      const previous = one('SELECT fingerprint,response FROM requests WHERE actor = ? AND key = ?', actor, key);
      if (previous) {
        check(previous.fingerprint === fingerprint, 409, 'This idempotency key was already used for a different request.');
        return JSON.parse(previous.response);
      }
      const result = work();
      run('INSERT INTO requests VALUES (?,?,?,?)', actor, key, fingerprint, JSON.stringify(result));
      return result;
    });
  }

  function repeat(actor, key, method, path, data) {
    if (typeof key !== 'string') return null;
    const previous = one('SELECT fingerprint,response FROM requests WHERE actor = ? AND key = ?', actor, key);
    if (!previous) return null;
    check(previous.fingerprint === digest(canonical([method, path, data])), 409, 'This idempotency key was already used for a different request.');
    return JSON.parse(previous.response);
  }

  function insertMember(organization, name, role, token) {
    check(tokenPattern.test(typeof token === 'string' ? token : ''), 400, 'Use a bac_ credential followed by 64 lowercase hexadecimal digits.');
    check(!one('SELECT id FROM members WHERE token_hash = ?', digest(token)), 409, 'Generate a new access credential for this member.');
    const row = { id: randomUUID(), organization, name, role, revoked: null };
    run('INSERT INTO members VALUES (?,?,?,?,?,NULL,?)', row.id, organization, name, role, digest(token), Date.now());
    return memberView(row);
  }

  function insertAccount(organization, data) {
    const code = text(data.code, 24, 'an account code').toUpperCase();
    const name = text(data.name, 80, 'an account name');
    const unit = currency(data.currency);
    check(codePattern.test(code), 400, 'Use letters, digits, dots or hyphens for the account code.');
    check(accountTypes.includes(data.type), 400, 'Choose an account type.');
    check(data.wallet === undefined || typeof data.wallet === 'boolean', 400, 'Use a boolean for the wallet flag.');
    check(!data.wallet || (unit === 'BICYCLE' && data.type === 'asset'), 400, 'A Bicycle wallet must be a BICYCLE asset account.');
    check(!one('SELECT id FROM accounts WHERE organization = ? AND code = ?', organization, code), 409, 'This account code is already in use.');
    const id = randomUUID();
    run('INSERT INTO accounts VALUES (?,?,?,?,?,?,?)', organization, id, code, name, data.type, unit, Number(data.wallet === true));
    return { id, code, name, type: data.type, currency: unit, wallet: data.wallet === true };
  }

  function enroll(data) {
    const name = text(data.name, 100, 'an institution name');
    const unit = currency(data.currency);
    check(Number.isInteger(data.confirmations) && data.confirmations >= 1 && data.confirmations <= 120, 400, 'Choose 1 to 120 Bicycle confirmations.');
    const id = randomUUID();
    run('INSERT INTO organizations VALUES (?,?,?,?,NULL,?)', id, name, unit, data.confirmations, Date.now());
    const member = insertMember(id, text(data.owner, 80, 'an owner name'), 'owner', data.token);
    for (const [code, accountName, type] of [
      ['1000', unit === 'BICYCLE' ? 'Bicycle treasury' : 'Operating cash', 'asset'],
      ['1100', 'Accounts receivable', 'asset'], ['2000', 'Accounts payable', 'liability'],
      ['3000', 'Owner equity', 'equity'], ['4000', 'Revenue', 'income'], ['5000', 'Operating expenses', 'expense'],
    ]) insertAccount(id, { code, name: accountName, type, currency: unit, wallet: unit === 'BICYCLE' && code === '1000' });
    if (unit !== 'BICYCLE') insertAccount(id, { code: '1200', name: 'Bicycle treasury', type: 'asset', currency: 'BICYCLE', wallet: true });
    event(member, 'institution.opened', id, name);
    return { institution: { id, name, currency: unit, confirmations: data.confirmations, closedThrough: null }, member };
  }

  const institution = id => {
    const row = one('SELECT * FROM organizations WHERE id = ?', id);
    check(row, 404, 'Institution not found.');
    return { id: row.id, name: row.name, currency: row.currency, confirmations: row.confirmations, closedThrough: row.closed_through };
  };
  const accounts = id => all('SELECT id,code,name,type,currency,wallet FROM accounts WHERE organization = ? ORDER BY code', id)
    .map(row => ({ ...row, wallet: Boolean(row.wallet) }));
  const receiptById = (organization, id) => {
    const row = one('SELECT * FROM receipts WHERE organization = ? AND id = ?', organization, id);
    check(row, 404, 'Settlement receipt not found in this institution.');
    return row;
  };
  const receiptView = row => ({
    id: row.id, network: row.network, txid: row.txid, address: row.address, amount: row.amount,
    state: row.state, confirmations: row.confirmations, blockHeight: row.block_height, blockHash: row.block_hash, checkedAt: row.checked,
  });

  function journal(organization, id) {
    const row = one('SELECT * FROM journals WHERE organization = ? AND id = ?', organization, id);
    check(row, 404, 'Journal not found in this institution.');
    return row;
  }

  function journalView(row) {
    return {
      id: row.id, date: row.entry_date, memo: row.memo, currency: row.currency, status: row.status,
      maker: row.maker, reviewer: row.reviewer, reviewNote: row.review_note, createdAt: row.created,
      reviewedAt: row.reviewed, reversalOf: row.reversal,
      settlement: row.receipt ? receiptView(receiptById(row.organization, row.receipt)) : null,
      lines: all('SELECT account,debit,credit FROM lines WHERE organization = ? AND journal = ? ORDER BY position', row.organization, row.id),
    };
  }

  function openDate(book, value) {
    date(value);
    check(value <= today(), 400, 'An accounting entry cannot be dated in the future.');
    check(!book.closedThrough || value > book.closedThrough, 409, 'This accounting date is closed.');
  }

  function draft(member, book, data, reversal = null) {
    requireRole(member, 'owner', 'bookkeeper');
    openDate(book, data.date);
    const unit = currency(data.currency);
    const memo = text(data.memo, 220, 'a journal memo');
    check(Array.isArray(data.lines) && data.lines.length >= 2 && data.lines.length <= 40, 400, 'Enter between 2 and 40 journal lines.');
    let debit = 0n;
    let credit = 0n;
    let walletCredit = 0n;
    let walletDebit = 0n;
    const uniqueAccounts = new Set();
    const entries = data.lines.map(line => {
      check(line && typeof line === 'object' && typeof line.account === 'string', 400, 'Every line needs an account.');
      const account = one('SELECT currency,wallet FROM accounts WHERE organization = ? AND id = ?', book.id, line.account);
      check(account?.currency === unit, 400, 'Every account must belong to this institution and use the journal currency.');
      const dr = amount(line.debit);
      const cr = amount(line.credit);
      check((dr > 0n) !== (cr > 0n), 400, 'Each line needs either a debit or a credit.');
      debit += dr;
      credit += cr;
      if (account.wallet) {
        walletDebit += dr;
        walletCredit += cr;
      }
      uniqueAccounts.add(line.account);
      return { account: line.account, debit: dr.toString(), credit: cr.toString() };
    });
    check(debit > 0n && debit === credit && uniqueAccounts.size >= 2, 422, 'Debits and credits must balance across at least two accounts.');

    let receipt = null;
    if (data.receipt !== undefined && data.receipt !== null) {
      check(typeof data.receipt === 'string' && unit === 'BICYCLE', 400, 'Bicycle receipts require a BICYCLE journal.');
      const matched = receiptById(book.id, data.receipt);
      check(matched.state === 'confirmed', 409, 'The Bicycle receipt needs verified confirmations.');
      check(debit === BigInt(matched.amount) && ((walletCredit === debit && walletDebit === 0n) ||
        (walletDebit === debit && walletCredit === 0n && one('SELECT address FROM wallets WHERE organization=? AND network=?',
          book.id, matched.network)?.address === matched.address)), 422,
      'Match the confirmed amount to a wallet credit or to a wallet debit paid to the institution’s verified address.');
      check(!one("SELECT id FROM journals WHERE organization = ? AND receipt = ? AND status <> 'rejected'", book.id, matched.id),
        409, 'This receipt is already attached to a journal.');
      receipt = matched.id;
    }
    const id = randomUUID();
    run("INSERT INTO journals (organization,id,entry_date,memo,currency,status,maker,created,receipt,reversal) VALUES (?,?,?,?,?,'draft',?,?,?,?)",
      book.id, id, data.date, memo, unit, member.id, Date.now(), receipt, reversal);
    entries.forEach((line, index) => run('INSERT INTO lines VALUES (?,?,?,?,?,?)',
      book.id, id, index, line.account, line.debit, line.credit));
    event(member, reversal ? 'journal.reversal_drafted' : 'journal.drafted', id, memo);
    return journalView(journal(book.id, id));
  }

  function review(member, book, id, decision, data, refreshed) {
    requireRole(member, 'owner', 'reviewer');
    const row = journal(book.id, id);
    check(row.status === 'draft', 409, 'This journal is already finalized.');
    check(row.maker !== member.id, 403, 'A different team member must review this journal.');
    const note = text(data.note, 180, 'a review note');
    const post = decision === 'approve';
    if (post) {
      openDate(book, row.entry_date);
      if (row.receipt) {
        const current = receiptById(book.id, row.receipt);
        check(refreshed?.id === current.id && refreshed.state === 'confirmed' && refreshed.amount === current.amount,
          409, 'The Bicycle settlement requires reconciliation before posting.');
        const incoming = one("SELECT 1 FROM lines l JOIN accounts a ON a.organization=l.organization AND a.id=l.account WHERE l.organization=? AND l.journal=? AND a.wallet=1 AND l.debit <> '0' LIMIT 1", book.id, id);
        check(!incoming || one('SELECT address FROM wallets WHERE organization=? AND network=?', book.id, current.network)?.address === current.address,
          409, 'The institution wallet changed. Reconcile the receipt before posting.');
        saveReceiptCheck(current, refreshed);
      }
    }
    run('UPDATE journals SET status = ?, reviewer = ?, review_note = ?, reviewed = ? WHERE organization = ? AND id = ?',
      post ? 'posted' : 'rejected', member.id, note, Date.now(), book.id, id);
    event(member, post ? 'journal.posted' : 'journal.rejected', id, note);
    return journalView(journal(book.id, id));
  }

  function reverse(member, book, id, data) {
    requireRole(member, 'owner', 'bookkeeper');
    const row = journal(book.id, id);
    check(row.status === 'posted' && !row.reversal, 409, 'Select an original posted journal to reverse.');
    check(!one("SELECT id FROM journals WHERE organization = ? AND reversal = ? AND status <> 'rejected'", book.id, id),
      409, 'This journal already has a reversal.');
    const entries = journalView(row).lines;
    return draft(member, book, {
      date: data.date, memo: text(data.memo, 220, 'a reversal memo'), currency: row.currency,
      lines: entries.map(line => ({ account: line.account, debit: line.credit, credit: line.debit })),
    }, id);
  }

  function closePeriod(member, book, through) {
    requireRole(member, 'owner');
    openDate(book, through);
    check(!one("SELECT id FROM journals WHERE organization = ? AND status = 'draft' AND entry_date <= ? LIMIT 1", book.id, through),
      409, 'Review the outstanding draft entries before closing this period.');
    const id = randomUUID();
    const created = Date.now();
    const from = book.closedThrough ? new Date(Date.parse(book.closedThrough + 'T00:00:00Z') + day).toISOString().slice(0, 10) : '1900-01-01';
    const chart = accounts(book.id);
    const accountIndex = new Map(chart.map(account => [account.id, account]));
    const members = all('SELECT id,name,role FROM members WHERE organization=?', book.id);
    const memberIndex = new Map(members.map(actor => [actor.id, { ...actor }]));
    const entries = all("SELECT * FROM journals WHERE organization=? AND status='posted' AND entry_date BETWEEN ? AND ? ORDER BY entry_date,id",
      book.id, from, through).map(row => {
      const journal = journalView(row);
      const ids = [...new Set(journal.lines.map(line => line.account))];
      return { kind: 'journal', journal, accounts: ids.map(account => accountIndex.get(account)),
        maker: memberIndex.get(journal.maker), reviewer: memberIndex.get(journal.reviewer) };
    });
    const units = [...new Set(chart.map(account => account.currency))].sort();
    const manifest = { kind: 'period', id, institution: { id: book.id, name: book.name, currency: book.currency },
      previousClose: book.closedThrough, from, through, closedAt: created, closedBy: memberView(member),
      network: chain.genesis, journalCount: entries.length, reportCount: units.length };
    const snapshot = createSeal([manifest, ...entries,
      ...units.map(unit => ({ kind: 'report', report: reports(book.id, unit, from, through) }))]);
    run('INSERT OR IGNORE INTO seal_settings VALUES (1,?)', keyDigest);
    check(one('SELECT key_digest FROM seal_settings WHERE id=1').key_digest === keyDigest, 500, 'Restore the original accounting seal encryption key.');
    run('INSERT INTO period_seals VALUES (?,?,?,?,?,?,?,?,?)', book.id, id, book.closedThrough, through, created,
      chain.genesis, snapshot.root, snapshot.leafCount, encryptSeal(snapshot, sealKey, sealScope(book.id, id, snapshot.root)));
    run('UPDATE organizations SET closed_through = ? WHERE id = ?', through, book.id);
    event(member, 'period.closed', through);
    event(member, 'seal.created', id, snapshot.root);
    return { ...institution(book.id), seal: sealView(sealById(book.id, id)) };
  }

  const sealScope = (organization, id, root) => canonical([sealFormat, organization, id, root]);

  function sealById(organization, id) {
    const row = one('SELECT * FROM period_seals WHERE organization=? AND id=?', organization, id);
    check(row, 404, 'Period seal not found.');
    return row;
  }

  const sealAnchor = (organization, id) => one('SELECT * FROM seal_anchors WHERE organization=? AND seal=?', organization, id);

  function sealView(row) {
    const anchor = sealAnchor(row.organization, row.id);
    return { id: row.id, format: sealFormat, previousClose: row.previous_close, through: row.through, createdAt: row.created,
      network: row.network, root: row.root, leafCount: row.leaf_count, anchor: anchor ? {
        txid: anchor.txid, state: anchor.state, blockHash: anchor.block_hash, blockHeight: anchor.block_height,
        confirmations: anchor.confirmations, checkedAt: anchor.checked,
      } : null };
  }

  function sealRead(member, book, segments, query) {
    requireRole(member, 'owner', 'auditor');
    if (segments.length === 1) {
      const before = query.get('before');
      if (before !== null) date(before);
      const rows = all(`SELECT organization,id,previous_close,through,created,network,root,leaf_count FROM period_seals
        WHERE organization=? AND through<? ORDER BY through DESC LIMIT 51`, book.id, before || '9999-12-31');
      return { seals: rows.slice(0, 50).map(sealView), next: rows.length > 50 ? rows[49].through : null };
    }
    if (segments.length === 2) return sealView(sealById(book.id, segments[1]));
    check(segments.length === 3 && ['export', 'proof', 'journals'].includes(segments[2]), 404, 'Period seal endpoint not found.');
    const row = sealById(book.id, segments[1]);
    const snapshot = decryptSeal(row.snapshot, sealKey, sealScope(book.id, row.id, row.root));
    if (segments[2] === 'journals') {
      const start = query.get('offset') || '0';
      check(/^(0|[1-9]\d{0,14})$/.test(start), 400, 'Choose a valid journal offset.');
      const offset = Number(start);
      const count = snapshot.leaves[0].record.journalCount;
      const journals = snapshot.leaves.slice(1 + offset, 1 + Math.min(count, offset + 50)).map(({ record }) => {
        const { id, date, currency, memo } = record.journal;
        return { id, date, currency, memo };
      });
      return { journals, next: offset + 50 < count ? offset + 50 : null };
    }
    const bundle = segments[2] === 'export' ? snapshot : discloseJournal(snapshot, query.get('journal'));
    check(bundle, 404, 'This journal is outside the sealed period.');
    return { ...bundle, anchor: sealView(row).anchor };
  }

  function reports(organization, unit, from, through) {
    currency(unit);
    date(from);
    date(through);
    check(from <= through && through <= today(), 400, 'Choose a date range ending today or earlier.');
    const totals = new Map(accounts(organization).filter(account => account.currency === unit).map(account =>
      [account.id, { account, debit: 0n, credit: 0n, activity: 0n }]));
    for (const row of db.prepare("SELECT l.account,l.debit,l.credit,j.entry_date FROM lines l JOIN journals j ON j.organization = l.organization AND j.id = l.journal WHERE j.organization = ? AND j.currency = ? AND j.status = 'posted' AND j.entry_date <= ?")
      .iterate(organization, unit, through)) {
      const item = totals.get(row.account);
      const debit = BigInt(row.debit);
      const credit = BigInt(row.credit);
      item.debit += debit;
      item.credit += credit;
      if (row.entry_date >= from) item.activity += debit - credit;
    }
    const summary = { debit: 0n, credit: 0n, assets: 0n, liabilities: 0n, equity: 0n, retainedEarnings: 0n, income: 0n, expenses: 0n };
    const trialBalance = [];
    for (const { account, debit, credit, activity } of totals.values()) {
      const balance = debit - credit;
      summary.debit += debit;
      summary.credit += credit;
      if (account.type === 'asset') summary.assets += balance;
      if (account.type === 'liability') summary.liabilities -= balance;
      if (account.type === 'equity') summary.equity -= balance;
      if (account.type === 'income' || account.type === 'expense') summary.retainedEarnings -= balance;
      if (account.type === 'income') summary.income -= activity;
      if (account.type === 'expense') summary.expenses += activity;
      trialBalance.push({
        account, debit: debit.toString(), credit: credit.toString(),
        balance: balance.toString(), movement: activity.toString(),
      });
    }
    const totalEquity = summary.equity + summary.retainedEarnings;
    const netIncome = summary.income - summary.expenses;
    const result = {
      institution: organization, currency: unit, decimals: scales[unit], from, through, trialBalance,
      totals: Object.fromEntries(Object.entries({ ...summary, totalEquity, netIncome }).map(([key, value]) => [key, value.toString()])),
      balanced: summary.debit === summary.credit && summary.assets === summary.liabilities + totalEquity,
    };
    return { ...result, sha256: digest(canonical(result)) };
  }

  function walletChallenge(member, book, data) {
    requireRole(member, 'owner');
    check(chain.enabled && chain.addressPattern.test(typeof data.address === 'string' ? data.address : ''), 400,
      'Configure the Bicycle verifier and enter a Bicycle public address.');
    const expires = Date.now() + 15 * 60_000;
    const challenge = ['bicycle-institution-v1', chain.genesis, book.id, data.address, randomBytes(24).toString('hex'), expires].join(':');
    run('INSERT INTO challenges VALUES (?,?,?,?,?) ON CONFLICT(organization) DO UPDATE SET address=excluded.address,network=excluded.network,challenge=excluded.challenge,expires=excluded.expires',
      book.id, data.address, chain.genesis, challenge, expires);
    return { address: data.address, network: chain.genesis, challenge, expires };
  }

  function finishWallet(member, verified, signature) {
    const current = one('SELECT * FROM challenges WHERE organization = ?', member.organization);
    check(current && current.challenge === verified.challenge && current.expires > Date.now(), 409, 'The wallet challenge changed or expired. Start a new verification.');
    const timestamp = Date.now();
    run('INSERT INTO wallets VALUES (?,?,?,?,?,?) ON CONFLICT(organization) DO UPDATE SET address=excluded.address,network=excluded.network,challenge=excluded.challenge,signature=excluded.signature,verified=excluded.verified',
      member.organization, current.address, current.network, current.challenge, signature, timestamp);
    run('DELETE FROM challenges WHERE organization = ?', member.organization);
    event(member, 'wallet.verified', current.address, current.network);
    return { address: current.address, network: current.network, verifiedAt: timestamp };
  }

  function saveReceiptCheck(row, next) {
    const state = next.amount && next.amount !== row.amount ? 'needs_review' : next.state;
    run('UPDATE receipts SET state=?, block_hash=?, block_height=?, confirmations=?, checked=? WHERE organization=? AND id=?',
      state, next.blockHash || row.block_hash, next.blockHeight ?? row.block_height, next.confirmations, Date.now(), row.organization, row.id);
    return state;
  }

  function importReceipt(member, evidence, observation) {
    const organization = member.organization;
    const id = randomUUID();
    check(observation.state === 'confirmed', 409, 'The settlement transaction needs more confirmations.');
    check(!one('SELECT id FROM receipts WHERE organization=? AND network=? AND txid=? AND address=?',
      organization, evidence.network, evidence.txid, evidence.address), 409, 'This Bicycle receipt is already recorded.');
    run('INSERT INTO receipts VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)', organization, id, evidence.network, evidence.txid,
      evidence.address, evidence.message, evidence.signature, observation.amount, observation.blockHash, observation.blockHeight,
      observation.confirmations, observation.state, Date.now());
    event(member, 'settlement.verified', id, evidence.txid);
    return receiptView(receiptById(organization, id));
  }

  function cursor(value) {
    if (value === null) return Number.MAX_SAFE_INTEGER;
    check(/^[1-9]\d{0,15}$/.test(value) && Number.isSafeInteger(Number(value)), 400, 'Choose a valid audit cursor.');
    return Number(value);
  }

  function read(member, book, segments, query) {
    const [resource, id] = segments;
    if (!segments.length) return {
      institution: book, member: memberView(member), currencies: scales, network: chain.publicStatus,
      wallet: one('SELECT address, network, verified AS verifiedAt FROM wallets WHERE organization = ?', book.id) || null,
    };
    if (resource === 'seals') return sealRead(member, book, segments, query);
    if (resource === 'accounts' && segments.length === 1) return { accounts: accounts(book.id) };
    if (resource === 'journals' && segments.length === 2) return journalView(journal(book.id, id));
    if (resource === 'journals' && segments.length === 1) {
      const before = query.get('before');
      check(before === null || idPattern.test(before), 400, 'Choose a valid journal cursor.');
      const previous = before ? journal(book.id, before) : null;
      const rows = previous
        ? all('SELECT * FROM journals WHERE organization = ? AND (created,id) < (?,?) ORDER BY created DESC,id DESC LIMIT 51', book.id, previous.created, previous.id)
        : all('SELECT * FROM journals WHERE organization = ? ORDER BY created DESC,id DESC LIMIT 51', book.id);
      return { journals: rows.slice(0, 50).map(journalView), next: rows.length > 50 ? rows[49].id : null };
    }
    if (resource === 'reports' && segments.length === 1) {
      const through = query.get('through') || today();
      return reports(book.id, query.get('currency') || book.currency, query.get('from') || through.slice(0, 4) + '-01-01', through);
    }
    if (resource === 'settlements' && segments.length === 1) {
      const before = query.get('before');
      check(before === null || idPattern.test(before), 400, 'Choose a valid settlement cursor.');
      const offset = before ? one('SELECT rowid FROM receipts WHERE organization=? AND id=?', book.id, before) : null;
      check(!before || offset, 404, 'Settlement cursor not found.');
      const rows = offset
        ? all('SELECT * FROM receipts WHERE organization=? AND rowid < ? ORDER BY rowid DESC LIMIT 51', book.id, offset.rowid)
        : all('SELECT * FROM receipts WHERE organization=? ORDER BY rowid DESC LIMIT 51', book.id);
      return { receipts: rows.slice(0, 50).map(receiptView), next: rows.length > 50 ? rows[49].id : null };
    }
    if (resource === 'members' && segments.length === 1) {
      requireRole(member, 'owner');
      return { members: all('SELECT * FROM members WHERE organization = ? ORDER BY created,id', book.id).map(memberView) };
    }
    if (resource === 'audit' && segments.length === 1) {
      const rows = all('SELECT id,actor,action,subject,detail,created FROM events WHERE organization = ? AND id < ? ORDER BY id DESC LIMIT 51',
        book.id, cursor(query.get('before')));
      return { events: rows.slice(0, 50), next: rows.length > 50 ? rows[49].id : null };
    }
    check(false, 404, 'Accounting endpoint not found.');
  }

  async function write(member, book, segments, data, key, path) {
    const previous = repeat(member.id, key, 'POST', path, data);
    if (previous) return previous;
    const [resource, id, action] = segments;
    const at = (name, size, extra) => resource === name && segments.length === size && (!extra || action === extra);
    function apply(work) {
      return mutation(member.id, key, 'POST', path, data, () => {
        const current = one('SELECT revoked,token_hash FROM members WHERE id = ?', member.id);
        check(current?.revoked === null && current.token_hash === member.token_hash, 403, 'This access credential was revoked or rotated.');
        return work(institution(book.id));
      });
    }
    if (at('accounts', 1)) {
      requireRole(member, 'owner');
      return apply(() => {
        const account = insertAccount(book.id, data);
        event(member, 'account.created', account.id, account.code + ' ' + account.name);
        return account;
      });
    }
    if (at('journals', 1)) return apply(current => draft(member, current, data));
    if (at('journals', 3, 'reverse')) return apply(current => reverse(member, current, id, data));
    if (at('journals', 3) && ['approve', 'reject'].includes(action)) {
      requireRole(member, 'owner', 'reviewer');
      const row = journal(book.id, id);
      check(row.maker !== member.id, 403, 'A different team member must review this journal.');
      const original = action === 'approve' && row.receipt ? receiptById(book.id, row.receipt) : null;
      const proof = original ? await chain.observe(original, book.confirmations) : null;
      const refreshed = proof ? { ...proof, id: original.id } : null;
      return apply(current => review(member, current, id, action, data, refreshed));
    }
    if (at('periods', 2) && id === 'close') return apply(current => closePeriod(member, current, data.through));
    if (at('seals', 3) && ['anchor', 'refresh'].includes(action)) {
      requireRole(member, 'owner');
      const seal = sealById(book.id, id);
      const previous = sealAnchor(book.id, id);
      check(seal.network === chain.genesis, 409, 'This period seal belongs to a different Bicycle chain.');
      check(action !== 'refresh' || previous, 409, 'Attach a seal transaction before refreshing.');
      const txid = action === 'anchor' ? data.txid : previous.txid;
      check(typeof txid === 'string' && hashPattern.test(txid), 400, 'Enter a lowercase Bicycle transaction hash.');
      if (previous && previous.txid !== txid) {
        check(previous.state === 'missing', 409, 'Refresh the saved seal transaction before replacing it.');
        const current = await chain.observeSeal(previous.txid, seal.root, book.confirmations);
        check(current.state === 'missing', 409, 'The original seal transaction is visible again. Refresh its status.');
      }
      const observed = await chain.observeSeal(txid, seal.root, book.confirmations);
      check(action !== 'anchor' || observed.state !== 'missing', 409, 'The seal transaction is not visible yet. Check the transaction hash and retry.');
      return apply(() => {
        const current = sealAnchor(book.id, id);
        check(current?.revision === previous?.revision, 409, 'The seal status changed. Reload it before retrying.');
        run(`INSERT INTO seal_anchors VALUES (?,?,?,?,?,?,?,?,?)
          ON CONFLICT(organization,seal) DO UPDATE SET txid=excluded.txid,state=excluded.state,block_hash=excluded.block_hash,
          block_height=excluded.block_height,confirmations=excluded.confirmations,checked=excluded.checked,revision=excluded.revision`,
        book.id, id, txid, observed.state, observed.blockHash ?? null, observed.blockHeight ?? null,
        observed.confirmations, Date.now(), (previous?.revision ?? 0) + 1);
        event(member, action === 'anchor' ? 'seal.anchor_attached' : 'seal.anchor_rechecked', id, txid + ' ' + observed.state);
        return sealView(seal);
      });
    }
    if (at('members', 1)) {
      requireRole(member, 'owner');
      check(roles.includes(data.role), 400, 'Choose an accounting role.');
      return apply(() => {
        const invited = insertMember(book.id, text(data.name, 80, 'a member name'), data.role, data.token);
        event(member, 'member.added', invited.id, invited.role);
        return invited;
      });
    }
    if (at('members', 3) && ['revoke', 'rotate'].includes(action)) {
      requireRole(member, 'owner');
      return apply(() => {
        const target = one('SELECT * FROM members WHERE organization = ? AND id = ?', book.id, id);
        check(target && target.revoked === null, 404, 'Active team member not found.');
        if (action === 'rotate') {
          check(tokenPattern.test(typeof data.token === 'string' ? data.token : ''), 400, 'Generate a new bac_ access credential.');
          check(!one('SELECT id FROM members WHERE token_hash=?', digest(data.token)), 409, 'Generate an unused access credential.');
          run('UPDATE members SET token_hash=? WHERE id=?', digest(data.token), id);
          run('DELETE FROM sessions WHERE member=?', id);
          event(member, 'member.rotated', id);
          return memberView(target);
        }
        check(target.role !== 'owner' || ownerCount(book.id) > 1, 409, 'The institution needs an active owner.');
        const when = Date.now();
        run('UPDATE members SET revoked = ? WHERE id = ?', when, id);
        run('DELETE FROM sessions WHERE member = ?', id);
        event(member, 'member.revoked', id);
        return { id, revoked: when };
      });
    }
    if (at('wallet', 2) && id === 'challenge') return apply(current => walletChallenge(member, current, data));
    if (at('wallet', 2) && id === 'verify') {
      requireRole(member, 'owner');
      const challenge = one('SELECT * FROM challenges WHERE organization = ?', book.id);
      check(challenge && challenge.expires > Date.now() && challenge.network === chain.genesis, 409, 'Start a fresh wallet verification first.');
      await chain.verifyWallet(challenge, data.signature);
      return apply(() => finishWallet(member, challenge, data.signature));
    }
    if (at('settlements', 1)) {
      requireRole(member, 'owner', 'bookkeeper');
      const evidence = chain.receipt(data);
      const observation = await chain.observe(evidence, book.confirmations);
      return apply(() => importReceipt(member, evidence, observation));
    }
    if (at('settlements', 3, 'refresh')) {
      requireRole(member, 'owner', 'bookkeeper', 'reviewer');
      const row = receiptById(book.id, id);
      const observation = await chain.observe(row, book.confirmations);
      return apply(() => {
        const current = receiptById(book.id, id);
        check(current.checked === row.checked, 409, 'The receipt was already refreshed. Request its latest status.');
        const state = saveReceiptCheck(current, observation);
        event(member, 'settlement.rechecked', id, state);
        return receiptView(receiptById(book.id, id));
      });
    }
    check(false, 404, 'Accounting endpoint not found.');
  }

  return { db, mutation, enroll, memberView, memberForToken, sessionFor, createSession, endSession, institution, read, write };
}
