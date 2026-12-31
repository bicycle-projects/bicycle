import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { bicycleChain } from './chain.mjs';
import { verifySeal } from './seal.mjs';

try {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    root: { type: 'string' }, transaction: { type: 'string' }, daemon: { type: 'string' },
    network: { type: 'string' }, confirmations: { type: 'string', default: '2' },
  } });
  const confirmations = Number(values.confirmations);
  if (positionals.length !== 1 || Boolean(values.root) === Boolean(values.transaction) ||
    (values.transaction && (!values.daemon || !values.network || !Number.isSafeInteger(confirmations) || confirmations < 1))) {
    throw new Error('Usage: node verify-seal.mjs <bundle.json> --root <trusted-root>\n' +
      '   or: node verify-seal.mjs <bundle.json> --transaction <txid> --daemon <loopback-json-rpc-url> --network <mainnet|testnet|fakechain> [--confirmations <count>]');
  }
  const bundle = JSON.parse(readFileSync(positionals[0], 'utf8'));
  if (!verifySeal(bundle, values.root || bundle?.root)) throw new Error('The seal proof does not match the expected root.');
  if (values.transaction) {
    const chain = bicycleChain({ network: values.network, daemonUrl: values.daemon });
    if (bundle.leaves[0].record.network !== chain.genesis) throw new Error('The seal belongs to a different Bicycle network.');
    const anchor = await chain.observeSeal(values.transaction, bundle.root, confirmations);
    if (anchor.state !== 'confirmed') throw new Error(`The seal anchor is ${anchor.state} with ${anchor.confirmations} confirmations.`);
    console.log(JSON.stringify({ verified: true, type: bundle.type, root: bundle.root, network: chain.genesis, txid: values.transaction, ...anchor }, null, 2));
  } else {
    console.log(JSON.stringify({ verified: true, type: bundle.type, root: values.root }, null, 2));
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
