import { Client, Serializer } from '@tezos-x/octez.connect-core'
import { TransportStatus } from '@tezos-x/octez.connect-types'
import { WalletClient } from '../../src/client/WalletClient'

jest.mock('../../src/transports/WalletP2PTransport')

const memoryStorage = () => {
  const data = new Map<string, unknown>()

  return {
    get: jest.fn(async (key: string) => (data.has(key) ? data.get(key) : [])),
    set: jest.fn(async (key: string, value: unknown) => {
      data.set(key, value)
    })
  }
}

// Two pages paired with the same browser extension. On the wallet side a peer is a
// PostMessagePairingRequest: it has a public key but no extension id. The extension id is only the
// shared connection id of the messages that arrive from the extension.
const EXTENSION_ID = 'some-extension-id'
const pageA = { publicKey: 'aa'.repeat(32), protocolVersion: 2 }
const pageB = { publicKey: 'bb'.repeat(32), protocolVersion: 3 }

describe('WalletClient: an incoming extension message is matched to the peer whose key decrypted it', () => {
  let client: WalletClient
  let listener: (message: unknown, context: unknown) => Promise<void>
  let versionPeers: unknown[]
  let handled: jest.SpyInstance

  beforeEach(async () => {
    jest.clearAllMocks()
    jest.spyOn(Client.prototype, 'init').mockResolvedValue('x' as any)
    client = new WalletClient({ name: 'w', storage: memoryStorage() as any })

    versionPeers = []
    jest.spyOn(client as any, 'getPeerProtocolVersion').mockImplementation((peer: any) => {
      versionPeers.push(peer)

      return 2
    })
    jest
      .spyOn(Serializer.prototype, 'deserialize')
      .mockResolvedValue({ id: 'm1', version: '2', senderId: 's' } as any)
    handled = jest.spyOn(client as any, 'handleResponse').mockImplementation(() => undefined)

    const transport = {
      type: 'postmessage',
      connectionStatus: TransportStatus.NOT_CONNECTED,
      connect: jest.fn().mockResolvedValue(undefined),
      getPeers: async () => [pageA, pageB],
      addListener: jest.fn(async (fn: any) => {
        listener = fn
      })
    }
    ;(client as any)._transport.resolve(transport)
    await client._connect()
  })

  const deliver = async (context: unknown) => {
    versionPeers.length = 0
    await listener('serialized', context)
  }

  it('finds the peer of each page by the key that decrypted the message, not by the extension id', async () => {
    await deliver({ origin: 'extension', id: EXTENSION_ID, peerPublicKey: pageA.publicKey })
    expect(versionPeers).toEqual([pageA])

    await deliver({ origin: 'extension', id: EXTENSION_ID, peerPublicKey: pageB.publicKey })
    expect(versionPeers).toEqual([pageB])
    expect(handled).toHaveBeenCalledTimes(2)
  })

  it('still resolves P2P messages by the connection id', async () => {
    await deliver({ origin: 'p2p', id: pageB.publicKey })
    expect(versionPeers).toEqual([pageB])
  })
})
