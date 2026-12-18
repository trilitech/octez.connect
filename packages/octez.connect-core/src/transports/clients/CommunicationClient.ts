import { PeerInfoType } from '@tezos-x/octez.connect-types'
import {
  convertPublicKeyToX25519,
  convertSecretKeyToX25519,
  getHexHash,
  KeyPair,
  sealCryptobox,
  toHex
} from '@tezos-x/octez.connect-utils'
import { clientSessionKeys, serverSessionKeys, SessionKeys } from '@stablelib/x25519-session'
import { ClientEvents } from './ClientEvents'
/**
 * @internalapi
 *
 *
 */
export abstract class CommunicationClient {
  constructor(protected keyPair?: KeyPair) {}

  public eventHandlers: Map<ClientEvents, Function> = new Map()

  // todo move OS
  protected isMobileOS = (): boolean =>
    /(Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini|Mobile|Tablet|Windows Phone|SymbianOS|Kindle)/i.test(
      navigator.userAgent
    )

  /**
   * Get the public key
   */
  public async getPublicKey(): Promise<string> {
    return toHex(this.keyPair?.publicKey)
  }

  /**
   * get the public key hash
   */
  public async getPublicKeyHash(): Promise<string> {
    return getHexHash(this.keyPair!.publicKey)
  }

  /**
   * Create a cryptobox server
   *
   * @param otherPublicKey
   * @param selfKeypair
   */
  protected async createCryptoBoxServer(
    otherPublicKey: string,
    selfKeypair: KeyPair
  ): Promise<SessionKeys> {
    return serverSessionKeys(
      {
        publicKey: convertPublicKeyToX25519(selfKeypair.publicKey),
        secretKey: convertSecretKeyToX25519(selfKeypair.secretKey)
      },
      convertPublicKeyToX25519(Buffer.from(otherPublicKey, 'hex'))
    )
  }

  /**
   * Create a cryptobox client
   *
   * @param otherPublicKey
   * @param selfKeypair
   */
  protected async createCryptoBoxClient(
    otherPublicKey: string,
    selfKeypair: KeyPair
  ): Promise<SessionKeys> {
    return clientSessionKeys(
      {
        publicKey: convertPublicKeyToX25519(selfKeypair.publicKey),
        secretKey: convertSecretKeyToX25519(selfKeypair.secretKey)
      },
      convertPublicKeyToX25519(Buffer.from(otherPublicKey, 'hex'))
    )
  }

  /**
   * Encrypt a message for a specific publicKey (receiver, asymmetric)
   *
   * @param recipientPublicKey
   * @param message
   */
  protected async encryptMessageAsymmetric(
    recipientPublicKey: string,
    message: string
  ): Promise<string> {
    return sealCryptobox(message, Buffer.from(recipientPublicKey, 'hex'))
  }

  abstract unsubscribeFromEncryptedMessages(): Promise<void>
  abstract unsubscribeFromEncryptedMessage(senderPublicKey: string): Promise<void>
  // abstract send(message: string, recipient?: string): Promise<void>
  /**
   * @param options.throwOnSendError Reject when the message could not be sent. Without it a client
   * may log the failure and resolve, as the P2P client does: some callers do not await the send.
   */
  public abstract sendMessage(
    message: string,
    peer?: PeerInfoType,
    options?: { throwOnSendError?: boolean }
  ): Promise<void>
}
