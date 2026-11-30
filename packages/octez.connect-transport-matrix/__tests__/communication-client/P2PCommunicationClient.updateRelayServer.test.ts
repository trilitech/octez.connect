jest.mock('@tezos-x/octez.connect-utils', () => {
  const actual = jest.requireActual('@tezos-x/octez.connect-utils')
  return {
    ...actual,
    // hash of a peer key "<n>" is "hash-<n>" (key is passed as hex bytes of the string)
    getHexHash: jest.fn(async (buf: Buffer) => `hash-${buf.toString('hex')}`)
  }
})

jest.mock('../../src/matrix-client/MatrixClient', () => ({
  MatrixClient: { create: jest.fn() }
}))

import { StorageKey } from '@tezos-x/octez.connect-types'
import { P2PCommunicationClient } from '../../src/communication-client/P2PCommunicationClient'

describe('P2PCommunicationClient.updateRelayServer without a global localStorage', () => {
  const originalLocalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  let data: Record<string, any>
  let client: P2PCommunicationClient

  const peer = (publicKey: string, relayServer: string) => ({
    id: `id-${publicKey}`,
    type: 'p2p-pairing-response',
    name: 'peer',
    version: '3',
    publicKey,
    relayServer
  })

  beforeEach(() => {
    // Simulate React Native: no global localStorage at all
    delete (globalThis as any).localStorage
    expect(typeof (globalThis as any).localStorage).toBe('undefined')

    data = {}
    const storage = {
      // copy on get/set, like a real storage: an in-place mutation must not count as a write
      get: jest.fn(async (key: string) =>
        data[key] === undefined ? undefined : JSON.parse(JSON.stringify(data[key]))
      ),
      set: jest.fn(async (key: string, value: any) => {
        data[key] = JSON.parse(JSON.stringify(value))
      }),
      delete: jest.fn(async (key: string) => {
        delete data[key]
      })
    }
    client = new P2PCommunicationClient('MyApp', { publicKey: 'a', secretKey: 'b' } as any, 2, storage as any)
  })

  afterEach(() => {
    if (originalLocalStorage) Object.defineProperty(globalThis, 'localStorage', originalLocalStorage)
  })

  it('updates the matching peer in the wallet list', async () => {
    data[StorageKey.TRANSPORT_P2P_PEERS_WALLET] = [peer('aa', 'old.relay'), peer('bb', 'old.relay')]

    await client.updateRelayServer('@hash-aa:new.relay')

    expect(data[StorageKey.TRANSPORT_P2P_PEERS_WALLET].map((p: any) => p.relayServer)).toEqual([
      'new.relay',
      'old.relay'
    ])
  })

  it('updates the matching peer in the dApp list', async () => {
    data[StorageKey.TRANSPORT_P2P_PEERS_DAPP] = [peer('aa', 'old.relay'), peer('bb', 'old.relay')]

    await client.updateRelayServer('@hash-bb:new.relay:8448')

    expect(data[StorageKey.TRANSPORT_P2P_PEERS_DAPP].map((p: any) => p.relayServer)).toEqual([
      'old.relay',
      'new.relay:8448'
    ])
  })

  it('updates the same peer when it is in both lists', async () => {
    data[StorageKey.TRANSPORT_P2P_PEERS_WALLET] = [peer('aa', 'old.relay')]
    data[StorageKey.TRANSPORT_P2P_PEERS_DAPP] = [peer('aa', 'old.relay'), peer('bb', 'old.relay')]

    await client.updateRelayServer('@hash-aa:new.relay')

    expect(data[StorageKey.TRANSPORT_P2P_PEERS_WALLET][0].relayServer).toBe('new.relay')
    expect(data[StorageKey.TRANSPORT_P2P_PEERS_DAPP].map((p: any) => p.relayServer)).toEqual([
      'new.relay',
      'old.relay'
    ])
  })

  it('updates no peer when the hash does not match', async () => {
    data[StorageKey.TRANSPORT_P2P_PEERS_WALLET] = [peer('aa', 'old.relay')]
    data[StorageKey.TRANSPORT_P2P_PEERS_DAPP] = [peer('bb', 'old.relay')]

    await client.updateRelayServer('@hash-cc:new.relay')

    expect(data[StorageKey.TRANSPORT_P2P_PEERS_WALLET][0].relayServer).toBe('old.relay')
    expect(data[StorageKey.TRANSPORT_P2P_PEERS_DAPP][0].relayServer).toBe('old.relay')
  })

  it('still rejects a malformed sender', async () => {
    await expect(client.updateRelayServer('nohash')).rejects.toThrow('Invalid sender')
  })
})
