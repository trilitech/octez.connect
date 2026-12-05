import bs58check from 'bs58check'
import { box, generateKeyPair, openBox, openSecretBox, secretBox } from '@stablelib/nacl'
import { randomBytes } from '@stablelib/random'
import { encode } from '@stablelib/utf8'
import { hash } from '@stablelib/blake2b'
import { clientSessionKeys, serverSessionKeys, SessionKeys } from '@stablelib/x25519-session'
import { BLAKE2b } from '@stablelib/blake2b'
import { concat } from '@stablelib/bytes'
import {
  convertPublicKeyToX25519,
  convertSecretKeyToX25519,
  generateKeyPairFromSeed,
  sign,
  type KeyPair
} from './ed25519'

export type { SessionKeys }

export const secretbox_NONCEBYTES = 24 // crypto_secretbox_NONCEBYTES
export const secretbox_MACBYTES = 16 // crypto_secretbox_MACBYTES

const POE_CHALLENGE_BYTES_LENGTH = 20
const POE_CHALLENGE_PREFIX = 110

/* eslint-disable prefer-arrow/prefer-arrow-functions */

/**
 * Convert a value to hex
 *
 * @param value
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function toHex(value: any): string {
  return Buffer.from(value).toString('hex')
}

/**
 * Get the hex hash of a value
 *
 * @param key
 */
export async function getHexHash(key: string | Buffer | Uint8Array): Promise<string> {
  if (typeof key === 'string') {
    return toHex(hash(encode(key), 32))
  }

  return toHex(hash(key, 32))
}

/**
 * Get a keypair from a seed
 *
 * @param seed
 */
export async function getKeypairFromSeed(seed: string): Promise<KeyPair> {
  return generateKeyPairFromSeed(hash(encode(seed), 32))
}

/**
 * Encrypt a message with a shared key
 *
 * @param message
 * @param sharedKey
 */
export async function encryptCryptoboxPayload(
  message: string,
  sharedKey: Uint8Array
): Promise<string> {
  const nonce = Buffer.from(randomBytes(secretbox_NONCEBYTES))

  const combinedPayload = Buffer.concat([
    nonce,
    Buffer.from(secretBox(sharedKey, nonce, Buffer.from(message, 'utf8')))
  ])

  return toHex(combinedPayload)
}

/**
 * Decrypt a message with a shared key
 *
 * @param payload
 * @param sharedKey
 */
export async function decryptCryptoboxPayload(
  payload: Uint8Array,
  sharedKey: Uint8Array
): Promise<string> {
  const nonce = payload.slice(0, secretbox_NONCEBYTES)
  const ciphertext = payload.slice(secretbox_NONCEBYTES)

  const openBox = openSecretBox(sharedKey, nonce, ciphertext)

  if (!openBox) {
    throw new Error('Decryption failed')
  }

  return Buffer.from(openBox).toString('utf8')
}

/**
 * Encrypt a message with a public key
 *
 * @param payload
 * @param publicKey
 */
export async function sealCryptobox(
  payload: string | Buffer,
  otherPublicKey: Uint8Array
): Promise<string> {
  const kxOtherPublicKey = convertPublicKeyToX25519(Buffer.from(otherPublicKey)) // Secret bytes to scalar bytes

  const keypair = generateKeyPair()

  const state = new BLAKE2b(24)
  const nonce = state.update(keypair.publicKey, 32).update(kxOtherPublicKey, 32).digest()

  const bytesPayload = typeof payload === 'string' ? encode(payload) : payload

  const encryptedMessage = box(kxOtherPublicKey, keypair.secretKey, nonce, bytesPayload)

  return toHex(concat(keypair.publicKey, encryptedMessage))
}

/**
 * Decrypt a message with public + private key
 *
 * @param encryptedPayload
 * @param publicKey
 * @param privateKey
 */
export async function openCryptobox(
  encryptedPayload: string | Buffer,
  publicKey: Uint8Array,
  privateKey: Uint8Array
): Promise<string> {
  const kxSelfPrivateKey = convertSecretKeyToX25519(Buffer.from(privateKey)) // Secret bytes to scalar bytes
  const kxSelfPublicKey = convertPublicKeyToX25519(Buffer.from(publicKey)) // Secret bytes to scalar bytes

  const bytesPayload =
    typeof encryptedPayload === 'string' ? encode(encryptedPayload) : encryptedPayload

  const epk = bytesPayload.slice(0, 32)
  const ciphertext = bytesPayload.slice(32)

  const state = new BLAKE2b(24)
  const nonce = state.update(epk, 32).update(kxSelfPublicKey, 32).digest()

  const decryptedMessage2 = openBox(epk, kxSelfPrivateKey, nonce, ciphertext)

  if (!decryptedMessage2) {
    throw new Error('Decryption failed')
  }

  return Buffer.from(decryptedMessage2).toString()
}

/**
 * Get an address from the public key
 *
 * @param publicKey
 */
export async function getAddressFromPublicKey(publicKey: string): Promise<string> {
  const prefixes = {
    // tz1...
    edpk: {
      length: 54,
      prefix: Buffer.from(new Uint8Array([6, 161, 159]))
    },
    // tz2...
    sppk: {
      length: 55,
      prefix: Buffer.from(new Uint8Array([6, 161, 161]))
    },
    // tz3...
    p2pk: {
      length: 55,
      prefix: Buffer.from(new Uint8Array([6, 161, 164]))
    },
    // tz4...
    BLpk: {
      length: 76,
      prefix: Buffer.from(new Uint8Array([6, 161, 166]))
    },
    // tz5... (ML-DSA-44, Ushuaia U025). Constants from octez src/lib_crypto/base58.ml:
    // mdpk public key prefix [13,7,237,67] (encoded length 1802); tz5 address prefix [6,161,169].
    // The 4-byte mdpk prefix is stripped by decoded.slice(key.length) just like the other types.
    mdpk: {
      length: 1802,
      prefix: Buffer.from(new Uint8Array([6, 161, 169]))
    },
    // Keys which only live in the keyrings of stateful accounts (protocol Alpha onwards): their
    // hashes are never account addresses, but a wallet may send such a key for a stateful account.
    // tz7... (FAEST-128f): fapk prefix [13, 99, 98, 66].
    fapk: {
      length: 54,
      prefix: Buffer.from(new Uint8Array([6, 161, 174]))
    },
    // tz6... (SLH-DSA): one key prefix per security category, SLpk1 [115, 141, 91, 52], SLpk3
    // [212, 2, 85, 91] and SLpk5 [1, 132, 251, 185, 35]. The hash covers the payload, i.e. the tag of
    // the parameter set and the FIPS 205 key.
    SLpk1: {
      length: 56,
      prefixLength: 4,
      prefix: Buffer.from(new Uint8Array([6, 161, 171]))
    },
    SLpk3: {
      length: 78,
      prefixLength: 4,
      prefix: Buffer.from(new Uint8Array([6, 161, 171]))
    },
    SLpk5: {
      length: 100,
      prefixLength: 5,
      prefix: Buffer.from(new Uint8Array([6, 161, 171]))
    }
  }

  let prefix: Buffer | undefined
  let plainPublicKey: string | undefined
  if (publicKey.length === 64) {
    prefix = prefixes.edpk.prefix
    plainPublicKey = publicKey
  } else {
    const entries: [string, { length: number; prefix: Buffer; prefixLength?: number }][] =
      Object.entries(prefixes)
    for (let index = 0; index < entries.length; index++) {
      const [key, value] = entries[index]
      if (publicKey.startsWith(key) && publicKey.length === value.length) {
        prefix = value.prefix
        const decoded = bs58check.decode(publicKey)
        plainPublicKey = Buffer.from(
          decoded.slice(value.prefixLength ?? key.length, decoded.length)
        ).toString('hex')
        break
      }
    }
  }

  if (!prefix || !plainPublicKey) {
    throw new Error(`invalid publicKey: ${publicKey}`)
  }

  const payload: Uint8Array = hash(Buffer.from(plainPublicKey, 'hex'), 20)

  return bs58check.encode(Buffer.concat([prefix, Buffer.from(payload)]))
}

/**
 * Prefix the public key if it's not prefixed
 *
 * @param publicKey
 */
export function prefixPublicKey(publicKey: string): string {
  if (publicKey.length !== 64) {
    return publicKey
  }

  const payload: Uint8Array = Buffer.from(publicKey, 'hex')

  return bs58check.encode(Buffer.concat([new Uint8Array([13, 15, 37, 217]), Buffer.from(payload)]))
}

/**
 * Get the recipient string used in the matrix message
 *
 * @param recipientHash
 * @param relayServer
 */
export function recipientString(recipientHash: string, relayServer: string): string {
  return `@${recipientHash}:${relayServer}`
}

const toBuffer = async (message: string): Promise<Uint8Array> => {
  if (message.length % 2 !== 0) {
    return encode(message)
  }

  let adjustedMessage = message

  if (message.startsWith('0x')) {
    adjustedMessage = message.slice(2)
  }

  const buffer = Buffer.from(adjustedMessage, 'hex')

  if (buffer.length === adjustedMessage.length / 2) {
    return buffer
  }

  return encode(message)
}

const coinlibhash = async (message: Uint8Array, size: number = 32): Promise<Uint8Array> => {
  return hash(message, size)
}

/**
 * Signs raw bytes with the given secret key: blake2b-32 of the decoded message
 * bytes, then ed25519, returned as an `edsig` string. It adds no watermark and
 * no framing, so the signature is valid for whatever bytes were passed in.
 *
 * It is meant for the transport keypair (pairing and protocol messages). Never
 * call it with a user's account key, and never with a payload that a dApp or
 * another third party supplied. To sign text, build the payload with
 * `encodeTezosSignedMessage` first.
 *
 * @param message The payload as hex (or the string `toBuffer` decodes).
 * @param keypair The key pair whose `secretKey` signs.
 */
export const signMessage = async (
  message: string,
  keypair: { secretKey: Buffer }
): Promise<string> => {
  const bufferMessage: Uint8Array = await toBuffer(message)

  const edsigPrefix: Uint8Array = new Uint8Array([9, 245, 205, 134, 18])

  const hash: Uint8Array = await coinlibhash(bufferMessage)
  const rawSignature: Uint8Array = sign(keypair.secretKey, hash)
  const signature: string = bs58check.encode(
    Buffer.concat([Buffer.from(edsigPrefix), Buffer.from(rawSignature)])
  )

  return signature
}

/**
 * Whether an address is that of a tza account, a stateful account of protocol Alpha onwards whose
 * address is the hash of its keyring (not of a public key): Base58Check with the prefix
 * [6, 161, 241] and 20 bytes.
 */
export const isTzaAddress = (address: string): boolean => {
  if (!address.startsWith('tza')) {
    return false
  }

  try {
    const decoded = bs58check.decode(address)

    return decoded.length === 23 && decoded[0] === 6 && decoded[1] === 161 && decoded[2] === 241
  } catch {
    return false
  }
}

export const isValidAddress = (address: string): boolean => {
  if (address.startsWith('tza')) {
    return isTzaAddress(address)
  }
  const prefixes = ['tz1', 'tz2', 'tz3', 'tz4', 'tz5', 'KT1', 'txr1', 'sr1']

  if (!prefixes.some((p) => address.toLowerCase().startsWith(p.toLowerCase()))) {
    return false
  }

  try {
    bs58check.decode(address)
  } catch (error) {
    return false
  }

  return true
}

/**
 * Whether `publicKey` is a key of the keyring of the stateful account `address` (protocol Alpha
 * onwards), as the node at `rpcUrl` answers (RPC `GET .../context/contracts/<address>/authenticator_keys`).
 * A stateful account upgraded from a user account keeps its address when its keys are rotated:
 * its wallet then signs with a key which does not hash to the address. Fails closed: false if the
 * account is not stateful, if the key is not in its keyring, or if the node does not answer (in
 * `timeoutMs`).
 */
export const isKeyOfKeyring = async (
  rpcUrl: string,
  address: string,
  publicKey: string,
  { timeoutMs = 5000, fetchFn = fetch }: { timeoutMs?: number; fetchFn?: typeof fetch } = {}
): Promise<boolean> => {
  if (!isValidAddress(address)) {
    return false
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)

  try {
    const url = `${rpcUrl.replace(/\/+$/, '')}/chains/main/blocks/head/context/contracts/${address}/authenticator_keys`
    const response = await fetchFn(url, { signal: controller.signal })
    if (!response.ok) {
      return false
    }
    const keys: unknown = await response.json()

    return (
      Array.isArray(keys) &&
      keys.some(
        (key) =>
          typeof key === 'object' &&
          key !== null &&
          (key as { public_key?: unknown }).public_key === publicKey
      )
    )
  } catch {
    return false
  } finally {
    clearTimeout(timer)
  }
}

export function encodePoeChallengePayload(payload: string) {
  const poeBlake2b = new BLAKE2b(POE_CHALLENGE_BYTES_LENGTH)

  return bs58check.encode(
    Buffer.concat([
      new Uint8Array([POE_CHALLENGE_PREFIX]),
      Buffer.from(poeBlake2b.update(Buffer.from(payload)).digest())
    ])
  )
}

/**
 * Shallow Check (SC): Perform a superficial check to determine if the string contains a public key.
 * Do not use this function to validate the key itself.
 * @param publicKey the public key to analyze
 * @returns true if it contains a known prefix, false otherwise
 */
export function isPublicKeySC(publicKey: string): boolean {
  if (!publicKey) {
    return false
  }

  return (
    publicKey.startsWith('edpk') ||
    publicKey.startsWith('sppk') ||
    publicKey.startsWith('p2pk') ||
    publicKey.startsWith('BLpk') ||
    publicKey.startsWith('mdpk')
  )
}

/**
 * Create session keys for receiving encrypted messages from a peer.
 * Use sharedKey.receive for decryption with decryptCryptoboxPayload.
 *
 * @param selfKeyPair Your Ed25519 keypair
 * @param senderPublicKey The sender's public key (hex string)
 * @returns Session keys with .receive for decryption
 */
export function createReceiverSessionKey(selfKeyPair: KeyPair, senderPublicKey: string): SessionKeys {
  return serverSessionKeys(
    {
      publicKey: convertPublicKeyToX25519(selfKeyPair.publicKey),
      secretKey: convertSecretKeyToX25519(selfKeyPair.secretKey)
    },
    convertPublicKeyToX25519(Buffer.from(senderPublicKey, 'hex'))
  )
}

/**
 * Create session keys for sending encrypted messages to a peer.
 * Use sharedKey.send for encryption with encryptCryptoboxPayload.
 *
 * @param selfKeyPair Your Ed25519 keypair
 * @param receiverPublicKey The receiver's public key (hex string)
 * @returns Session keys with .send for encryption
 */
export function createSenderSessionKey(selfKeyPair: KeyPair, receiverPublicKey: string): SessionKeys {
  return clientSessionKeys(
    {
      publicKey: convertPublicKeyToX25519(selfKeyPair.publicKey),
      secretKey: convertSecretKeyToX25519(selfKeyPair.secretKey)
    },
    convertPublicKeyToX25519(Buffer.from(receiverPublicKey, 'hex'))
  )
}

export type { KeyPair }

/* eslint-enable prefer-arrow/prefer-arrow-functions */
