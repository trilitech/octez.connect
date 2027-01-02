import { ExtendedPostMessagePairingResponse, StorageKey } from '@tezos-x/octez.connect-types'
import { DappPostMessageTransport } from '../../src/transports/DappPostMessageTransport'

const KEY_OLD = 'a'.repeat(64)
const KEY_NEW = 'b'.repeat(64)
const KEY_OTHER = 'c'.repeat(64)

const pairing = (publicKey: string, extensionId: string): ExtendedPostMessagePairingResponse =>
  new ExtendedPostMessagePairingResponse(
    'pairing-id',
    'Some Extension',
    publicKey,
    '3',
    `sender-${publicKey.slice(0, 4)}`,
    extensionId
  )

// Starts the channel listener with the browser side stubbed out and returns the
// callback the client would call for each pairing reply.
const setup = async () => {
  const data: Record<string, any> = {}
  const storage = {
    get: async (k: string) => data[k] ?? [],
    set: async (k: string, v: any) => {
      data[k] = v
    },
    delete: async (k: string) => {
      delete data[k]
    }
  }
  const transport = new DappPostMessageTransport('dapp', {} as any, storage as any)
  const client = (transport as any).client
  let onPairing: ((peer: ExtendedPostMessagePairingResponse) => Promise<void>) | undefined
  jest.spyOn(client, 'listenForChannelOpening').mockImplementation(async (cb: any) => {
    onPairing = cb
  })
  jest.spyOn(client, 'listenForEncryptedMessage').mockResolvedValue(undefined)
  const unsubscribe = jest.spyOn(client, 'unsubscribeFromEncryptedMessage').mockResolvedValue()

  await transport.startOpenChannelListener()

  return {
    pair: (peer: ExtendedPostMessagePairingResponse) => onPairing!(peer),
    savedKeys: () =>
      (data[StorageKey.TRANSPORT_POSTMESSAGE_PEERS_DAPP] ?? []).map((p: any) => p.publicKey),
    unsubscribe
  }
}

describe('DappPostMessageTransport pairing', () => {
  it('replaces the saved peer when the same extension pairs again with a new key', async () => {
    const { pair, savedKeys, unsubscribe } = await setup()

    await pair(pairing(KEY_OLD, 'extension-A'))
    await pair(pairing(KEY_NEW, 'extension-A'))

    expect(savedKeys()).toEqual([KEY_NEW])
    expect(unsubscribe).toHaveBeenCalledWith(KEY_OLD)
  })

  it('keeps the peers of other extensions', async () => {
    const { pair, savedKeys, unsubscribe } = await setup()

    await pair(pairing(KEY_OTHER, 'extension-B'))
    await pair(pairing(KEY_NEW, 'extension-A'))

    expect(savedKeys()).toEqual([KEY_OTHER, KEY_NEW])
    expect(unsubscribe).not.toHaveBeenCalled()
  })
})
