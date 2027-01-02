import {
  TransportStatus,
  StorageKey,
  Storage,
  ExtendedPostMessagePairingResponse
} from '@tezos-x/octez.connect-types'
import { Logger } from '@tezos-x/octez.connect-core'
import { PostMessageTransport } from '@tezos-x/octez.connect-transport-postmessage'
import { KeyPair } from '@tezos-x/octez.connect-utils'

const logger = new Logger('DappPostMessageTransport')

/**
 * @internalapi
 *
 *
 */
export class DappPostMessageTransport extends PostMessageTransport<
  ExtendedPostMessagePairingResponse,
  StorageKey.TRANSPORT_POSTMESSAGE_PEERS_DAPP
> {
  constructor(name: string, keyPair: KeyPair, storage: Storage) {
    super(name, keyPair, storage, StorageKey.TRANSPORT_POSTMESSAGE_PEERS_DAPP)
  }

  public async startOpenChannelListener(): Promise<void> {
    return this.client.listenForChannelOpening(async (peer: ExtendedPostMessagePairingResponse) => {
      logger.log('connect', `received PostMessagePairingResponse`, peer)

      // An extension that pairs again with a new key (a reinstall, a reset)
      // replaces its old peer: nobody holds the old key any more.
      if (peer.extensionId) {
        const stalePeers = (await this.getPeers()).filter(
          (saved) => saved.extensionId === peer.extensionId && saved.publicKey !== peer.publicKey
        )
        for (const stalePeer of stalePeers) {
          await this.removePeer(stalePeer)
        }
      }

      await this.addPeer(peer)

      this._isConnected = TransportStatus.CONNECTED

      if (this.newPeerListener) {
        this.newPeerListener(peer)
        this.newPeerListener = undefined // TODO: Remove this once we use the id
      }
    })
  }

  public async listenForNewPeer(
    newPeerListener: (peer: ExtendedPostMessagePairingResponse) => void
  ): Promise<void> {
    logger.log('listenForNewPeer')
    this.newPeerListener = newPeerListener
  }

  public async stopListeningForNewPeers(): Promise<void> {
    logger.log('stopListeningForNewPeers')
    this.newPeerListener = undefined
    this.client.clearPendingPairings()
  }
}
