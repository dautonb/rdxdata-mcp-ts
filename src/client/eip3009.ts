/**
 * Offline signing of a USDC transfer on Base (EIP-3009 `TransferWithAuthorization`, EIP-712 typed data).
 *
 * This is all an x402 "exact" payment needs: the wallet signs, and the seller's facilitator sends the transfer.
 * No RPC endpoint and no ETH for gas are involved, and one signature can be settled at most once.
 */
import { secp256k1 } from '@noble/curves/secp256k1';
import { keccak_256 } from '@noble/hashes/sha3';
import { bytesToHex, concatBytes, hexToBytes, utf8ToBytes } from '@noble/hashes/utils';

export const BASE_CHAIN_ID = 8453;
export const BASE_USDC_ADDRESS = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';

export interface Authorization {
  from: string;
  to: string;
  value: string;
  validAfter: string;
  validBefore: string;
  nonce: string;
}

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const PRIVATE_KEY = /^(?:0x)?([0-9a-fA-F]{64})$/;

const DOMAIN_TYPEHASH = keccak_256(
  utf8ToBytes('EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)'),
);
const TRANSFER_TYPEHASH = keccak_256(
  utf8ToBytes(
    'TransferWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)',
  ),
);

function uint256(value: bigint): Uint8Array {
  if (value < 0n || value >= 1n << 256n) throw new RangeError('not a uint256');
  return hexToBytes(value.toString(16).padStart(64, '0'));
}

function addressWord(address: string): Uint8Array {
  if (!ADDRESS.test(address)) throw new RangeError('not an EVM address');
  return hexToBytes(address.slice(2).toLowerCase().padStart(64, '0'));
}

export function isAddress(value: unknown): value is string {
  return typeof value === 'string' && ADDRESS.test(value);
}

/** EIP-55 mixed-case form of an address. */
export function toChecksumAddress(address: string): string {
  if (!ADDRESS.test(address)) throw new RangeError('not an EVM address');
  const lower = address.slice(2).toLowerCase();
  const hash = bytesToHex(keccak_256(utf8ToBytes(lower)));
  let out = '0x';
  for (let i = 0; i < 40; i += 1) {
    out += parseInt(hash.charAt(i), 16) >= 8 ? lower.charAt(i).toUpperCase() : lower.charAt(i);
  }
  return out;
}

function publicKeyToAddress(uncompressed: Uint8Array): string {
  return toChecksumAddress(`0x${bytesToHex(keccak_256(uncompressed.slice(1)).slice(-20))}`);
}

/** Returns null when the text is not a valid secp256k1 private key. The key itself never appears in an error. */
export function parsePrivateKey(text: string): { key: Uint8Array; address: string } | null {
  const match = PRIVATE_KEY.exec(text.trim());
  if (!match) return null;
  const key = hexToBytes((match[1] as string).toLowerCase());
  if (!secp256k1.utils.isValidPrivateKey(key)) return null;
  return { key, address: publicKeyToAddress(secp256k1.getPublicKey(key, false)) };
}

export function hashAuthorization(auth: Authorization, domain: { name: string; version: string }): Uint8Array {
  const domainSeparator = keccak_256(
    concatBytes(
      DOMAIN_TYPEHASH,
      keccak_256(utf8ToBytes(domain.name)),
      keccak_256(utf8ToBytes(domain.version)),
      uint256(BigInt(BASE_CHAIN_ID)),
      addressWord(BASE_USDC_ADDRESS),
    ),
  );
  const message = keccak_256(
    concatBytes(
      TRANSFER_TYPEHASH,
      addressWord(auth.from),
      addressWord(auth.to),
      uint256(BigInt(auth.value)),
      uint256(BigInt(auth.validAfter)),
      uint256(BigInt(auth.validBefore)),
      hexToBytes(auth.nonce.slice(2)),
    ),
  );
  return keccak_256(concatBytes(new Uint8Array([0x19, 0x01]), domainSeparator, message));
}

/** 65-byte signature `r || s || v` as hex, checked by recovering the signer before it is returned. */
export function signAuthorization(
  key: Uint8Array,
  auth: Authorization,
  domain: { name: string; version: string },
): string {
  const digest = hashAuthorization(auth, domain);
  const signature = secp256k1.sign(digest, key, { lowS: true });
  const signer = publicKeyToAddress(signature.recoverPublicKey(digest).toRawBytes(false));
  if (signer !== auth.from) throw new Error('the signature does not recover to the wallet address');
  return `0x${bytesToHex(signature.toCompactRawBytes())}${(27 + signature.recovery).toString(16)}`;
}
