import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

export const sealFormat = 'bicycle-accounting-seal-v1';
export const hashPattern = /^[a-f0-9]{64}$/;
const sealMarker = Buffer.from('BicycleAccountingSealV1:');

export function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value !== null && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
  }
  return JSON.stringify(value);
}

function hash(tag, ...parts) {
  const digest = createHash('sha256').update(Buffer.from([tag]));
  for (const part of parts) digest.update(part);
  return digest.digest();
}

function rootHash(count, top) {
  const size = Buffer.alloc(8);
  size.writeBigUInt64BE(BigInt(count));
  return hash(2, sealFormat + '\0', size, top);
}

const leafHash = leaf => hash(0, Buffer.from(leaf.salt, 'hex'), canonical(leaf.record));

function tree(leaves) {
  const layers = [leaves.map(leafHash)];
  while (layers.at(-1).length > 1) {
    const layer = layers.at(-1);
    const next = [];
    for (let index = 0; index < layer.length; index += 2) {
      next.push(index + 1 < layer.length ? hash(1, layer[index], layer[index + 1]) : layer[index]);
    }
    layers.push(next);
  }
  return layers;
}

export function createSeal(records) {
  const leaves = records.map((record, index) => ({ index, salt: randomBytes(32).toString('hex'), record }));
  const root = rootHash(leaves.length, tree(leaves).at(-1)[0]).toString('hex');
  return { format: sealFormat, type: 'snapshot', root, leafCount: leaves.length, leaves };
}

export function discloseJournal(snapshot, journal) {
  const position = snapshot.leaves.findIndex(leaf => leaf.record.kind === 'journal' && leaf.record.journal.id === journal);
  if (position < 0) return null;
  const layers = tree(snapshot.leaves);
  const leaves = [0, position].map(index => {
    const siblings = [];
    let offset = index;
    for (const layer of layers.slice(0, -1)) {
      const other = offset % 2 === 0 ? offset + 1 : offset - 1;
      if (other < layer.length) siblings.push(layer[other].toString('hex'));
      offset = Math.floor(offset / 2);
    }
    return { ...snapshot.leaves[index], siblings };
  });
  return { format: sealFormat, type: 'journal-proof', root: snapshot.root, leafCount: snapshot.leafCount, leaves };
}

function verifyPath(leaf, count, root) {
  if (!Array.isArray(leaf.siblings) || leaf.siblings.length > 53 ||
    !leaf.siblings.every(item => typeof item === 'string' && hashPattern.test(item))) return false;
  let node = leafHash(leaf);
  let offset = leaf.index;
  let used = 0;
  for (let width = count; width > 1; width = Math.ceil(width / 2)) {
    const odd = offset % 2 === 1;
    if (odd || offset + 1 < width) {
      if (used === leaf.siblings.length) return false;
      const other = Buffer.from(leaf.siblings[used++], 'hex');
      node = odd ? hash(1, other, node) : hash(1, node, other);
    }
    offset = Math.floor(offset / 2);
  }
  return used === leaf.siblings.length && rootHash(count, node).toString('hex') === root;
}

export function verifySeal(bundle, expectedRoot) {
  if (typeof expectedRoot !== 'string' || !hashPattern.test(expectedRoot) || bundle?.format !== sealFormat ||
    bundle.root !== expectedRoot || !Number.isSafeInteger(bundle.leafCount) || bundle.leafCount < 1 ||
    !Array.isArray(bundle.leaves)) return false;
  const { leafCount, leaves } = bundle;
  if (!leaves.every(leaf => leaf && Number.isSafeInteger(leaf.index) && leaf.index >= 0 &&
    leaf.index < leafCount && typeof leaf.salt === 'string' && hashPattern.test(leaf.salt) && leaf.record?.kind) ||
    leaves[0]?.index !== 0 || leaves[0]?.record.kind !== 'period') return false;
  if (bundle.type === 'snapshot') {
    return leaves.length === leafCount && leaves.every((leaf, index) => leaf.index === index) &&
      rootHash(leafCount, tree(leaves).at(-1)[0]).toString('hex') === expectedRoot;
  }
  return bundle.type === 'journal-proof' && leaves.length === 2 && leaves[1].index > 0 &&
    leaves[1].record.kind === 'journal' && leaves.every(leaf => verifyPath(leaf, leafCount, expectedRoot));
}

export function encryptSeal(snapshot, key, scope) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from(scope));
  const ciphertext = Buffer.concat([cipher.update(canonical(snapshot), 'utf8'), cipher.final()]);
  return Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]);
}

export function decryptSeal(envelope, key, scope) {
  const decipher = createDecipheriv('aes-256-gcm', key, envelope.subarray(0, 12));
  decipher.setAAD(Buffer.from(scope));
  decipher.setAuthTag(envelope.subarray(12, 28));
  return JSON.parse(Buffer.concat([decipher.update(envelope.subarray(28)), decipher.final()]));
}

// Parse the fields used in standard Bicycle transaction extra. The seal must be
// a complete nonce field, never a byte sequence inside a public key or other data.
export function transactionSeal(extra) {
  if (!Array.isArray(extra) || extra.length > 1060 ||
    !extra.every(byte => Number.isInteger(byte) && byte >= 0 && byte < 256)) return null;
  const data = Buffer.from(extra);
  let offset = 0;
  let root = null;
  function length() {
    let value = 0;
    for (let shift = 0; shift <= 7 && offset < data.length; shift += 7) {
      const byte = data[offset++];
      value += (byte & 0x7f) << shift;
      if (byte < 128) return shift && byte === 0 ? NaN : value;
    }
    return NaN;
  }
  while (offset < data.length) {
    const tag = data[offset++];
    if (tag === 0) return data.length - offset < 255 && data.subarray(offset).every(byte => byte === 0) ? root : null;
    if (![1, 2, 4].includes(tag)) return null;
    const size = tag === 1 ? 32 : length() * (tag === 4 ? 32 : 1);
    if (!Number.isInteger(size) || offset + size > data.length || (tag === 2 && size > 255)) return null;
    const field = data.subarray(offset, offset + size);
    if (tag === 2 && field.subarray(0, sealMarker.length).equals(sealMarker)) {
      if (root !== null || field.length !== sealMarker.length + 32) return null;
      root = field.subarray(sealMarker.length).toString('hex');
    }
    offset += size;
  }
  return root;
}
