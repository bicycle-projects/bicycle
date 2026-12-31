import { execFile } from 'node:child_process';
import { check } from './ledger.mjs';
import { transactionSeal } from './seal.mjs';

const hash = /^[a-f0-9]{64}$/;
const addressPattern = /^[1-9A-HJ-NP-Za-km-z]{95,115}$/;
const proofPattern = /^(?:In|Out)ProofV[12][1-9A-HJ-NP-Za-km-z]{60,2800}$/;
const messagePattern = /^bicycle-invoice-v1-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const signaturePattern = /^SigV2[1-9A-HJ-NP-Za-km-z]{80,100}$/;
const networks = Object.freeze({
  mainnet: '9f14730a39d911edf3870ddbe8d666bb7e54f64f3c68249efe87cf27facf78ba',
  testnet: '3058cc734b46130971964fd85ecc9992895bbab65a4f1f06a0f3ee296aa67fbe',
  fakechain: '0d750233eac29b1a44f33c402affabb92f3a84757b6d36537f477d24a8e4e454',
});
const resourceLimit = 3 * 1024 * 1024;
const unpack = text => JSON.parse(text, (key, value, context) =>
  key === 'received' && typeof value === 'number' && /^\d+$/.test(context.source || '') ? BigInt(context.source) : value);

function endpoint(value) {
  const url = new URL(value);
  check(url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.port &&
    url.pathname === '/json_rpc' && !url.username && !url.password && !url.search && !url.hash,
  500, 'Use a loopback Bicycle /json_rpc URL.');
  return url;
}

export function bicycleChain({ network = 'fakechain', daemonUrl, walletUrl, walletConfig }) {
  check(Object.hasOwn(networks, network), 500, 'Choose fakechain, testnet or mainnet for Bicycle.');
  const genesis = networks[network];
  const enabled = Boolean(daemonUrl && walletUrl && walletConfig);
  check(enabled || (!walletUrl && !walletConfig), 500, 'Configure both Bicycle RPCs and the authenticated wallet curl file together.');
  const daemon = daemonUrl ? endpoint(daemonUrl) : null;
  const wallet = enabled ? endpoint(walletUrl) : null;
  const publicStatus = { name: network === 'fakechain' ? 'development' : network, genesis, configured: enabled, sealVerification: Boolean(daemon) };
  const payload = (method, params) => ({ jsonrpc: '2.0', id: 'accounting', method, params });

  async function daemonCall(method, params = {}, path = '/json_rpc') {
    check(daemon, 503, 'Configure the Bicycle daemon to verify this transaction.');
    let body;
    try {
      const response = await fetch(new URL(path, daemon), {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(path === '/json_rpc' ? payload(method, params) : params),
        signal: AbortSignal.timeout(4500), redirect: 'error',
      });
      if (!response.ok) throw new Error('Daemon RPC unavailable');
      const chunks = [];
      let size = 0;
      for await (const chunk of response.body) {
        size += chunk.length;
        if (size > resourceLimit) throw new Error('Daemon response exceeds limit');
        chunks.push(Buffer.from(chunk));
      }
      body = unpack(Buffer.concat(chunks).toString('utf8'));
    } catch {
      check(false, 503, 'The Bicycle daemon could not verify this transaction.');
    }
    const result = path === '/json_rpc' ? body?.result : body;
    check(result && !body.error && !result.untrusted && result.status === 'OK', 503, 'Bicycle did not return trusted chain data.');
    return result;
  }

  async function walletCall(method, params) {
    check(enabled, 503, 'Configure Bicycle verification to use this action.');
    let body;
    try {
      const result = await new Promise((resolve, reject) => {
        const child = execFile('curl', ['--disable', '--config', walletConfig, '--digest', '--no-location', '--noproxy', '*',
          '--fail', '--silent', '--max-time', '5', '--header', 'Content-Type: application/json', '--data-binary', '@-', wallet.href],
        { timeout: 6000, maxBuffer: resourceLimit }, (error, stdout) => error ? reject(error) : resolve(stdout));
        child.stdin.on('error', reject);
        child.stdin.end(JSON.stringify(payload(method, params)));
      });
      body = unpack(result);
    } catch {
      check(false, 503, 'The authenticated Bicycle wallet verifier is unavailable.');
    }
    check(body?.result && !body.error, 422, 'The wallet rejected this verification request.');
    return body.result;
  }

  async function anchor() {
    const [info, first] = await Promise.all([
      daemonCall('get_info'), daemonCall('get_block_header_by_height', { height: 0 }),
    ]);
    check(info.nettype === network && info.synchronized && first.block_header?.height === 0 &&
      first.block_header.hash === genesis && !first.block_header.orphan_status, 503, 'The Bicycle daemon has not confirmed the configured chain.');
    return info;
  }

  function receipt(data) {
    check(data.kind === 'bicycle-payment-receipt' && data.version === 1 && data.network === genesis, 400,
      'Import a version 1 Bicycle payment receipt for the configured network.');
    check(typeof data.address === 'string' && addressPattern.test(data.address) &&
      typeof data.txid === 'string' && hash.test(data.txid) &&
      typeof data.message === 'string' && messagePattern.test(data.message) &&
      typeof data.signature === 'string' && proofPattern.test(data.signature), 400, 'The receipt has invalid proof fields.');
    return { address: data.address, txid: data.txid, message: data.message, signature: data.signature, network: genesis };
  }

  async function findTransaction(txid) {
    await anchor();
    const listing = await daemonCall(null, { txs_hashes: [txid], decode_as_json: true }, '/get_transactions');
    const tx = listing.txs?.find(candidate => candidate.tx_hash === txid);
    check(tx || listing.missed_tx?.includes(txid), 503, 'Bicycle did not return a transaction lookup result.');
    return tx;
  }

  function regularTransaction(tx) {
    let decoded;
    try {
      decoded = JSON.parse(tx.as_json);
    } catch {
      check(false, 503, 'Bicycle did not return the transaction details.');
    }
    check(Array.isArray(decoded?.vin) && decoded.vin[0]?.key &&
      decoded.unlock_time === 0, 422, 'Use a regular Bicycle payment with no deferred unlock.');
    return decoded;
  }

  async function canonicalBlock(tx, minimum) {
    check(Number.isSafeInteger(tx.block_height) && tx.block_height > 0, 503, 'Bicycle did not return the transaction block height.');
    const block = await daemonCall('get_block', { height: tx.block_height });
    const header = block.block_header;
    check(header && header.height === tx.block_height && hash.test(header.hash) &&
      header.orphan_status === false && block.tx_hashes?.includes(tx.tx_hash), 503, 'The transaction block is being reconciled.');
    const tip = await anchor();
    const latest = await daemonCall('get_block_header_by_height', { height: header.height });
    check(latest.block_header?.hash === header.hash && !latest.block_header.orphan_status &&
      Number.isSafeInteger(tip.height) && tip.height > header.height &&
      Number.isSafeInteger(latest.block_header.depth) && latest.block_header.depth >= 0,
    503, 'The Bicycle chain changed during verification.');
    const confirmations = Math.min(tip.height - header.height, latest.block_header.depth + 1);
    return { confirmations, blockHash: header.hash, blockHeight: header.height,
      state: confirmations >= minimum ? 'confirmed' : 'pending' };
  }

  async function observe(evidence, minimum) {
    check(evidence.network === genesis, 409, 'This receipt belongs to a different Bicycle chain.');
    const tx = await findTransaction(evidence.txid);
    if (!tx || tx.in_pool) return { state: tx ? 'pending' : 'missing', confirmations: 0 };
    regularTransaction(tx);
    const proof = await walletCall('check_tx_proof', {
      address: evidence.address, txid: evidence.txid, message: evidence.message, signature: evidence.signature,
    });
    check(proof.good === true && proof.in_pool === false && typeof proof.received === 'bigint' && proof.received > 0n, 422,
      'The payment proof does not match this transaction and recipient.');
    return { amount: proof.received.toString(), ...await canonicalBlock(tx, minimum) };
  }

  async function observeSeal(txid, root, minimum) {
    check(hash.test(txid) && hash.test(root), 400, 'Enter a valid Bicycle transaction hash and seal root.');
    const tx = await findTransaction(txid);
    if (!tx) return { state: 'missing', confirmations: 0 };
    check(transactionSeal(regularTransaction(tx).extra) === root, 422, 'This transaction does not contain the period seal root.');
    return tx.in_pool ? { state: 'pending', confirmations: 0 } : canonicalBlock(tx, minimum);
  }

  async function verifyWallet(challenge, signature) {
    check(typeof signature === 'string' && signaturePattern.test(signature), 400, 'Enter a Bicycle SigV2 signature from the spend key.');
    await anchor();
    const address = await walletCall('validate_address', { address: challenge.address, allow_openalias: false, any_net_type: true });
    const addressNetwork = network === 'fakechain' ? 'mainnet' : network;
    check(address.valid === true && address.integrated === false && address.nettype === addressNetwork,
      422, 'Use a Bicycle public address on this network.');
    const proof = await walletCall('verify', { data: challenge.challenge, address: challenge.address, signature });
    check(proof.good === true && proof.version === 2 && !proof.old && proof.signature_type === 'spend', 422,
      'The spend-key signature does not match the institution challenge.');
  }

  return { enabled, genesis, addressPattern, publicStatus, receipt, observe, observeSeal, verifyWallet };
}
