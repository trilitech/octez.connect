import {
  PostMessagePairingRequest,
  ExtendedPostMessagePairingResponse,
  Extension,
  StorageKey,
  TransportType,
  ExtensionMessage,
  ExtensionMessageTarget,
  TransportStatus,
  ConnectionContext,
  Origin
} from '@tezos-x/octez.connect-types'
import { Storage } from '@tezos-x/octez.connect-types'
import { Transport, PeerManager, Logger, windowRef } from '@tezos-x/octez.connect-core'
import { KeyPair } from '@tezos-x/octez.connect-utils'
import { PostMessageClient } from './PostMessageClient'

const logger = new Logger('PostMessageTransport')

let listeningForExtensions: boolean = false
let extensionsPromise: Promise<Extension[]> | undefined
let extensions: Extension[] | undefined

const addExtension = (extension: Extension): void => {
  if (!extensions) {
    extensions = []
  }

  if (!extensions.some((ext) => ext.id === extension.id)) {
    // A new array, not a push: UI state holding the previous list must see a new reference.
    extensions = [...extensions, extension]
    windowRef.postMessage('extensionsUpdated', windowRef.location.origin)
  }
}

/**
 * @internalapi
 *
 *
 */
export class PostMessageTransport<
  T extends PostMessagePairingRequest | ExtendedPostMessagePairingResponse,
  K extends
    | StorageKey.TRANSPORT_POSTMESSAGE_PEERS_DAPP
    | StorageKey.TRANSPORT_POSTMESSAGE_PEERS_WALLET
> extends Transport<T, K, PostMessageClient> {
  public readonly type: TransportType = TransportType.POST_MESSAGE

  constructor(name: string, keyPair: KeyPair, storage: Storage, storageKey: K) {
    super(name, new PostMessageClient(name, keyPair), new PeerManager<K>(storage, storageKey))
  }

  public static async isAvailable(): Promise<boolean> {
    return new Promise((resolve) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const fn = (event: any): void => {
        // Only the extension's content script (which posts on this page's own window)
        // may answer; ignore replies from other windows or origins.
        if (event.source !== windowRef || event.origin !== windowRef.location.origin) {
          return
        }

        const data = event.data as ExtensionMessage<string>
        if (data && data.payload === 'pong') {
          resolve(true)
          windowRef.removeEventListener('message', fn)
        }
      }

      windowRef.addEventListener('message', fn)

      const message: ExtensionMessage<string> = {
        target: ExtensionMessageTarget.EXTENSION,
        payload: 'ping'
      }
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      windowRef.postMessage(message as any, windowRef.location.origin)
    })
  }

  public static async getAvailableExtensions(): Promise<Extension[]> {
    if (extensionsPromise) {
      return extensionsPromise
    }

    if (extensions) {
      return extensions
    }

    extensions = []
    extensionsPromise = new Promise<Extension[]>((resolve) => {
      PostMessageTransport.listenForExtensions()

      setTimeout(() => {
        resolve(extensions ?? [])
      }, 1000)
    }).finally(() => {
      extensionsPromise = undefined
    })

    return extensionsPromise
  }

  /**
   * Asks the installed extensions to identify themselves again.
   *
   * The scan at page load only finds extensions that answer right away. One that
   * was asleep, or whose wallet was set up after the page loaded, answers a later
   * ping. Answers are merged into the list returned by `getAvailableExtensions()`
   * (no duplicates) and announced with an `extensionsUpdated` window message.
   */
  public static rescanExtensions(): void {
    PostMessageTransport.listenForExtensions()
  }

  private static listenForExtensions(): void {
    if (!listeningForExtensions) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const fn = (event: any): void => {
        if (event.source !== windowRef || event.origin !== windowRef.location.origin) {
          // TODO: Add to error handler: console.debug('[octez.connect]: Event received from untrusted origin')
          return
        }

        const data = event.data as ExtensionMessage<
          string,
          { id: string; name: string; iconURL: string }
        >
        const sender = data?.sender
        if (data && data.payload === 'pong' && sender) {
          logger.log('getAvailableExtensions', `extension "${sender.name}" is available`, sender)
          addExtension(sender)
        }
      }

      windowRef.addEventListener('message', fn)
      listeningForExtensions = true
    }

    const message: ExtensionMessage<string> = {
      target: ExtensionMessageTarget.EXTENSION,
      payload: 'ping'
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    windowRef.postMessage(message as any, windowRef.location.origin)
  }

  public async connect(): Promise<void> {
    logger.log('connect')
    if (this._isConnected !== TransportStatus.NOT_CONNECTED) {
      return
    }

    this._isConnected = TransportStatus.CONNECTING

    // Re-arms the client's `window` subscription after a disconnect(); the
    // same transport instance is reconnected when a request interrupts a
    // pending pairing (DAppClient.makeRequest).
    await this.client.start()

    const knownPeers = await this.getPeers()

    // A disconnect() that ran while this was awaiting has already stopped the
    // client; finishing the connection would re-arm a transport nobody holds.
    // If a later connect() has already completed instead, its client is live
    // and must be left alone.
    if (this._isConnected !== TransportStatus.CONNECTING) {
      if (this._isConnected === TransportStatus.NOT_CONNECTED) {
        await this.client.stop()
      }

      return
    }

    if (knownPeers.length > 0) {
      logger.log('connect', `connecting to ${knownPeers.length} peers`)
      const connectionPromises = knownPeers.map(async (peer) => this.listen(peer.publicKey))

      Promise.all(connectionPromises).catch((error) => logger.error('connect', error))
    }

    await this.startOpenChannelListener()

    // Same check once more: arming the listener yields, so a disconnect() can
    // still land here. Calling super.connect() then would flip the status to
    // CONNECTED on a client whose handlers that disconnect just removed --
    // a transport reporting itself live while it is deaf.
    if (this._isConnected !== TransportStatus.CONNECTING) {
      if (this._isConnected === TransportStatus.NOT_CONNECTED) {
        await this.client.stop()
      }

      return
    }

    await super.connect()
  }

  /**
   * A disconnected transport must stop listening on `window`. Until it did,
   * every transport a client dropped kept its handlers and its peer
   * subscriptions for the lifetime of the page, one set per connection.
   */
  public async disconnect(): Promise<void> {
    await this.client.stop()

    return super.disconnect()
  }

  public async startOpenChannelListener(): Promise<void> {
    //
  }

  public async getPairingRequestInfo(): Promise<PostMessagePairingRequest> {
    return this.client.getPairingRequestInfo()
  }

  public async listen(publicKey: string): Promise<void> {
    logger.log('listen', publicKey)

    await this.client
      .listenForEncryptedMessage(publicKey, async (message: string, context: ConnectionContext) => {
        const peer = (await this.getPeers()).find((p) => p.publicKey === publicKey) as
          | ExtendedPostMessagePairingResponse
          | undefined
        if (peer?.extensionId && peer.extensionId !== context.id) {
          logger.warn('listen', 'dropping message: extension id does not match its sender')

          return
        }

        const connectionContext: ConnectionContext = {
          origin: Origin.EXTENSION,
          id: context.id,
          // the message decrypted with this peer's key, so it was sent by this peer
          peerPublicKey: publicKey
        }

        this.notifyListeners(message, connectionContext).catch((error) => {
          throw error
        })
      })
      .catch((error) => {
        throw error
      })
  }
}

// Start loading wallets async so they will be ready when the modal is opened
PostMessageTransport.getAvailableExtensions()
