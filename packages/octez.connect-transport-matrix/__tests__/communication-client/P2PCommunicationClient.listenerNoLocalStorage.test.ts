// Listener path with real crypto and no global localStorage (React Native):
// a received message must reach the callback and update the peer's relay server.

jest.mock('../../src/matrix-client/MatrixClient', () => ({
  MatrixClient: { create: jest.fn() }
}))

import {
  encryptCryptoboxPayload,
  getHexHash,
  getKeypairFromSeed,
  toHex
} from '@tezos-x/octez.connect-utils'
import { StorageKey } from '@tezos-x/octez.connect-types'
import { MatrixClient } from '../../src/matrix-client/MatrixClient'
import { MatrixClientEventType } from '../../src/matrix-client/models/MatrixClientEvent'
import { P2PCommunicationClient } from '../../src/communication-client/P2PCommunicationClient'

const OLD_RELAY = 'beacon-node-1.example'
const NEW_RELAY = 'beacon-node-2.example'

const memoryStorage = () => {
  const data: Record<string, any> = { [StorageKey.MATRIX_PEER_ROOM_IDS]: {} }
  return {
    data,
    get: jest.fn(async (k: string) =>
      data[k] === undefined
        ? k.includes('peers')
          ? []
          : undefined
        : JSON.parse(JSON.stringify(data[k]))
    ),
    set: jest.fn(async (k: string, v: any) => {
      data[k] = JSON.parse(JSON.stringify(v))
    }),
    delete: jest.fn(async (k: string) => {
      delete data[k]
    })
  }
}

const receiveOne = async (listKey: StorageKey) => {
  const handlers: Record<string, Array<(e: any) => any>> = {}
  const matrix = {
    subscribe: jest.fn((type: string, fn: any) => {
      ;(handlers[type] ||= []).push(fn)
    }),
    unsubscribe: jest.fn(),
    unsubscribeAll: jest.fn()
  }
  ;(MatrixClient.create as jest.Mock).mockReturnValue(matrix)

  const us = await getKeypairFromSeed('our-seed')
  const them = await getKeypairFromSeed('their-seed')
  const theirPk = toHex(them.publicKey)
  const storage = memoryStorage()
  storage.data[listKey] = [
    {
      id: 'p1',
      type: 'p2p-pairing-response',
      name: 'peer',
      version: '3',
      publicKey: theirPk,
      relayServer: OLD_RELAY
    }
  ]

  const client = new P2PCommunicationClient('us', us, 1, storage as any)
  ;(client as any).client.resolve(matrix)

  // the peer encrypts with its own client
  const peerClient = new P2PCommunicationClient('them', them, 1, memoryStorage() as any)
  const sharedKey = await (peerClient as any).createCryptoBoxClient(toHex(us.publicKey), them)
  const content = await encryptCryptoboxPayload('hello', sharedKey.send)
  const sender = `@${await getHexHash(Buffer.from(theirPk, 'hex'))}:${NEW_RELAY}`

  const received: string[] = []
  await client.listenForEncryptedMessage(theirPk, (m) => received.push(m))
  for (const fn of handlers[MatrixClientEventType.MESSAGE] ?? []) {
    await fn({
      type: MatrixClientEventType.MESSAGE,
      content: { roomId: '!room:x', message: { type: 'm.text', sender, content } },
      timestamp: Date.now()
    })
  }

  return { received, storage }
}

describe('listenForEncryptedMessage without a global localStorage', () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')

  beforeEach(() => {
    delete (globalThis as any).localStorage
    expect(typeof (globalThis as any).localStorage).toBe('undefined')
  })

  afterEach(() => {
    if (original) Object.defineProperty(globalThis, 'localStorage', original)
  })

  it.each([
    ['wallet', StorageKey.TRANSPORT_P2P_PEERS_WALLET],
    ['dApp', StorageKey.TRANSPORT_P2P_PEERS_DAPP]
  ])('delivers the message and updates the relay server (%s peer list)', async (_role, listKey) => {
    const { received, storage } = await receiveOne(listKey)

    expect(received).toEqual(['hello'])
    expect(storage.data[listKey][0].relayServer).toBe(NEW_RELAY)
  })
})
