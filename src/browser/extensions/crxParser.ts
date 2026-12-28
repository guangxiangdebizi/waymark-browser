import { createHash, createPublicKey, verify } from 'node:crypto';

/**
 * Chrome extension packages and ids (#120), with Node's own crypto. A CRX3 file is `Cr24`, version 3, a header
 * (protobuf CrxFileHeader) and a ZIP. Its id is the first 16 bytes of the SHA-256 of the public key whose proof signs
 * the header, written with the letters a-p. The proof is checked: a package whose signature does not hold, or whose
 * named id is not its key's, is refused. CRX2 (`Cr24`, version 2) carries the key and signature in plain fields.
 */
export interface CrxPackage { publicKey: Buffer; zip: Buffer; version: 2 | 3 }

export class CrxRefused extends Error {
  constructor(message: string) { super(message); this.name = 'CrxRefused'; }
}

/** The id Chrome gives an extension with this public key (DER SubjectPublicKeyInfo). */
export function extensionId(publicKey: Buffer): string { return letters(createHash('sha256').update(publicKey).digest().subarray(0, 16)); }
const letters = (bytes: Buffer) => [...bytes].map(byte => String.fromCharCode(97 + (byte >> 4)) + String.fromCharCode(97 + (byte & 15))).join('');

interface Field { number: number; value: Buffer }

/** The length-delimited fields of one protobuf message; varint fields are skipped. Enough for the CRX header. */
function fields(message: Buffer): Field[] {
  const found: Field[] = [];
  let at = 0;
  const varint = () => {
    let value = 0, shift = 0;
    for (;;) {
      if (at >= message.length || shift > 35) throw new CrxRefused('The package header is damaged.');
      const byte = message[at++];
      value += (byte & 0x7f) * 2 ** shift;
      if (!(byte & 0x80)) return value;
      shift += 7;
    }
  };
  while (at < message.length) {
    const key = varint(), wire = key % 8, number = Math.floor(key / 8);
    if (wire === 0) { varint(); continue; }
    if (wire !== 2) throw new CrxRefused('The package header uses a field this reader does not know.');
    const length = varint();
    if (at + length > message.length) throw new CrxRefused('The package header is cut short.');
    found.push({ number, value: message.subarray(at, at + length) });
    at += length;
  }
  return found;
}

const rsaVerify = (key: Buffer, data: Buffer[], signature: Buffer, algorithm: 'sha256' | 'sha1') => {
  try { return verify(algorithm, Buffer.concat(data), { key: createPublicKey({ key, format: 'der', type: 'spki' }) }, signature); } catch { return false; }
};

function parseCrx3(file: Buffer): CrxPackage {
  const headerLength = file.readUInt32LE(8);
  if (12 + headerLength > file.length) throw new CrxRefused('The package is cut short.');
  const header = file.subarray(12, 12 + headerLength), zip = file.subarray(12 + headerLength);
  const top = fields(header);
  const signed = top.find(field => field.number === 10000)?.value;
  const crxId = signed && fields(signed).find(field => field.number === 1)?.value;
  if (!signed || !crxId || crxId.length !== 16) throw new CrxRefused('The package names no extension id.');
  const named = letters(crxId);
  const length = Buffer.alloc(4); length.writeUInt32LE(signed.length);
  const data = [Buffer.from('CRX3 SignedData\x00', 'latin1'), length, signed, zip];
  for (const proof of top.filter(field => field.number === 2)) {
    const parts = fields(proof.value), key = parts.find(part => part.number === 1)?.value, signature = parts.find(part => part.number === 2)?.value;
    if (key && signature && extensionId(key) === named) {
      if (!rsaVerify(key, data, signature, 'sha256')) throw new CrxRefused('The package signature does not match its content.');
      return { publicKey: Buffer.from(key), zip: Buffer.from(zip), version: 3 };
    }
  }
  throw new CrxRefused('No key of the package gives the id it names.');
}

function parseCrx2(file: Buffer): CrxPackage {
  const keyLength = file.readUInt32LE(8), signatureLength = file.readUInt32LE(12), start = 16 + keyLength + signatureLength;
  if (start > file.length) throw new CrxRefused('The package is cut short.');
  const key = file.subarray(16, 16 + keyLength), signature = file.subarray(16 + keyLength, start), zip = file.subarray(start);
  if (!rsaVerify(key, [zip], signature, 'sha1')) throw new CrxRefused('The package signature does not match its content.');
  return { publicKey: Buffer.from(key), zip: Buffer.from(zip), version: 2 };
}

export const isCrx = (file: Buffer): boolean => file.length >= 16 && file.subarray(0, 4).toString('latin1') === 'Cr24';

export function parseCrx(file: Buffer): CrxPackage {
  if (!isCrx(file)) throw new CrxRefused('This is not a CRX package.');
  const version = file.readUInt32LE(4);
  if (version === 3) return parseCrx3(file);
  if (version === 2) return parseCrx2(file);
  throw new CrxRefused(`CRX version ${version} is not supported.`);
}

/**
 * A public key for an extension that came without one, made from `seed` alone, so the same extension installed again,
 * here or on another machine, has the same id and keeps its chrome.storage. It is a well-formed RSA public key
 * (SubjectPublicKeyInfo, e = 65537) whose modulus is drawn from the seed; Chrome uses the key of an unpacked
 * extension only for its id, and no private key exists, so it signs nothing.
 */
export function seededPublicKey(seed: string): Buffer {
  const blocks: Buffer[] = [];
  for (let i = 0; blocks.length * 64 < 256; i++) blocks.push(createHash('sha512').update(`waymark-extension-key:v1:${i}:${seed}`).digest());
  const modulus = Buffer.concat(blocks).subarray(0, 256);
  modulus[0] |= 0x80; modulus[255] |= 0x01;
  const der = (tag: number, body: Buffer) => {
    const length = body.length < 0x80 ? Buffer.from([body.length]) : body.length < 0x100 ? Buffer.from([0x81, body.length]) : Buffer.from([0x82, body.length >> 8, body.length & 0xff]);
    return Buffer.concat([Buffer.from([tag]), length, body]);
  };
  const rsaKey = der(0x30, Buffer.concat([der(0x02, Buffer.concat([Buffer.from([0]), modulus])), der(0x02, Buffer.from([0x01, 0x00, 0x01]))]));
  const algorithm = Buffer.from('300d06092a864886f70d0101010500', 'hex');
  return der(0x30, Buffer.concat([algorithm, der(0x03, Buffer.concat([Buffer.from([0]), rsaKey]))]));
}
