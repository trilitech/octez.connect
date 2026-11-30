import { Client, getSenderId } from '@tezos-x/octez.connect-core'
import { BeaconMessageType } from '@tezos-x/octez.connect-types'
import { WalletClient } from '../../src/client/WalletClient'
import { OutgoingResponseInterceptor } from '../../src/interceptors/OutgoingResponseInterceptor'

// Real AppMetadataManager over an in-memory storage and the real
// IncomingRequestInterceptor: the sender of a request must be the peer whose
// connection it arrived on, not the sender ID written in the message.
jest.mock('../../src/transports/WalletP2PTransport')
jest.mock('../../src/interceptors/OutgoingResponseInterceptor')

const KEY_A = 'aa'.repeat(32)
const KEY_B = 'bb'.repeat(32)
const KEY_C = 'cc'.repeat(32)

const memoryStorage = () => {
  const data = new Map<string, unknown>()

  return {
    get: jest.fn(async (key: string) => (data.has(key) ? data.get(key) : [])),
    set: jest.fn(async (key: string, value: unknown) => {
      data.set(key, value)
    })
  }
}

type Origin = 'p2p' | 'walletconnect' | 'extension'
type Dialect = '2' | '3' | '4'

// The sender ID a dApp uses on each transport: the hash for P2P, the raw
// public key for WalletConnect.
const senderOf = async (origin: Origin, key: string) =>
  origin === 'walletconnect' ? key : getSenderId(key)

const operation = (dialect: Dialect, senderId: string, extra: Record<string, unknown> = {}) =>
  dialect === '2'
    ? {
        id: 'op1',
        version: '2',
        senderId,
        type: BeaconMessageType.OperationRequest,
        network: { type: 'mainnet' },
        operationDetails: [{ kind: 'transaction' }],
        sourceAddress: 'tz1src',
        ...extra
      }
    : {
        id: 'op1',
        version: dialect,
        senderId,
        message: {
          type: BeaconMessageType.BlockchainRequest,
          blockchainIdentifier: 'tezos',
          blockchainData: {
            type: 'operation_request',
            network: { type: 'mainnet' },
            operationDetails: [{ kind: 'transaction' }],
            sourceAddress: 'tz1src'
          }
        }
      }

const permission = (dialect: Dialect, senderId: string, appMetadata: Record<string, unknown>) =>
  dialect === '2'
    ? {
        id: 'pr1',
        version: '2',
        senderId,
        type: BeaconMessageType.PermissionRequest,
        appMetadata,
        network: { type: 'mainnet' },
        scopes: ['operation_request']
      }
    : {
        id: 'pr1',
        version: dialect,
        senderId,
        message: {
          type: BeaconMessageType.PermissionRequest,
          blockchainIdentifier: 'tezos',
          blockchainData: {
            appMetadata,
            network: { type: 'mainnet' },
            scopes: ['operation_request']
          }
        }
      }

describe('WalletClient: a request must come from the peer whose connection it arrived on', () => {
  let client: WalletClient
  let callback: jest.Mock

  beforeEach(async () => {
    jest.clearAllMocks()
    jest.spyOn(Client.prototype, 'init').mockResolvedValue('x' as any)
    client = new WalletClient({ name: 'w', storage: memoryStorage() as any })
    jest.spyOn(client as any, '_connect').mockResolvedValue(undefined)
    callback = jest.fn()
    await client.connect(callback)
  })

  const send = (msg: any, origin: Origin, key: string) =>
    (client as any).handleResponse(msg, { origin, id: key })
  const meta = {
    addAppMetadata: (m: any) => (client as any).appMetadataManager.addAppMetadata(m),
    getAppMetadata: (id: string) => (client as any).appMetadataManager.getAppMetadata(id)
  }

  const pair = async (origin: Origin, key: string, name: string) => {
    const senderId = await senderOf(origin, key)
    await meta.addAppMetadata({ senderId, name, icon: `${name}.png` })
    return senderId
  }

  describe.each<[Origin, Dialect]>([
    ['p2p', '2'],
    ['p2p', '3'],
    ['p2p', '4'],
    ['walletconnect', '2'],
    ['walletconnect', '3'],
    ['walletconnect', '4']
  ])('%s, version %s', (origin, dialect) => {
    it('a request on A\'s connection that names B does not reach the wallet', async () => {
      await pair(origin, KEY_A, 'A')
      const idB = await pair(origin, KEY_B, 'B')

      await send(operation(dialect, idB), origin, KEY_A)

      expect(callback).not.toHaveBeenCalled()
      expect((client as any).pendingRequests).toHaveLength(0)
      expect(OutgoingResponseInterceptor.intercept).not.toHaveBeenCalled()
    })

    it('a request on A\'s connection naming an unknown sender does not reach the wallet', async () => {
      await pair(origin, KEY_A, 'A')

      await send(operation(dialect, await senderOf(origin, KEY_C)), origin, KEY_A)

      expect(callback).not.toHaveBeenCalled()
    })

    it('a permission request on A\'s connection that names B does not overwrite B\'s metadata', async () => {
      await pair(origin, KEY_A, 'A')
      const idB = await pair(origin, KEY_B, 'B')

      await send(permission(dialect, idB, { senderId: idB, name: 'Fake B' }), origin, KEY_A)

      expect(callback).not.toHaveBeenCalled()
      expect(await meta.getAppMetadata(idB)).toEqual({ senderId: idB, name: 'B', icon: 'B.png' })
    })

    it('a request on A\'s own connection reaches the wallet with A\'s metadata', async () => {
      const idA = await pair(origin, KEY_A, 'A')
      await pair(origin, KEY_B, 'B')

      await send(operation(dialect, idA), origin, KEY_A)

      expect(callback).toHaveBeenCalledTimes(1)
      expect(callback.mock.calls[0][0]).toMatchObject({
        type: BeaconMessageType.OperationRequest,
        senderId: idA,
        appMetadata: { senderId: idA, name: 'A' }
      })
    })

    it('first permission request of a not yet paired peer is accepted and stored under its own sender', async () => {
      const idA = await senderOf(origin, KEY_A)

      await send(permission(dialect, idA, { senderId: idA, name: 'New dApp' }), origin, KEY_A)

      expect(callback).toHaveBeenCalledTimes(1)
      expect(callback.mock.calls[0][0]).toMatchObject({
        type: BeaconMessageType.PermissionRequest,
        appMetadata: { senderId: idA, name: 'New dApp' }
      })
      expect(await meta.getAppMetadata(idA)).toMatchObject({ senderId: idA, name: 'New dApp' })
    })

    it('a permission request from the right peer cannot store metadata under another sender', async () => {
      const idA = await senderOf(origin, KEY_A)
      const idB = await pair(origin, KEY_B, 'B')

      await send(permission(dialect, idA, { senderId: idB, name: 'Fake B' }), origin, KEY_A)

      expect(await meta.getAppMetadata(idB)).toEqual({ senderId: idB, name: 'B', icon: 'B.png' })
      expect(await meta.getAppMetadata(idA)).toMatchObject({ senderId: idA, name: 'Fake B' })
      if (callback.mock.calls.length) {
        expect(callback.mock.calls[0][0].appMetadata.senderId).toBe(idA)
      }
    })
  })

  it('a flat request cannot replace the stored metadata with an appMetadata of its own', async () => {
    const idA = await pair('p2p', KEY_A, 'A')
    const idB = await pair('p2p', KEY_B, 'B')

    await send(
      operation('2', idA, { appMetadata: { senderId: idB, name: 'B', icon: 'B.png' } }),
      'p2p',
      KEY_A
    )

    expect(callback).toHaveBeenCalledTimes(1)
    expect(callback.mock.calls[0][0].appMetadata).toEqual({
      senderId: idA,
      name: 'A',
      icon: 'A.png'
    })
  })

  it('extension (postMessage) requests keep their behaviour: no binding is checked', async () => {
    const idB = await pair('extension', KEY_B, 'B')

    await send(operation('3', idB), 'extension', 'some-extension-id')

    expect(callback).toHaveBeenCalledTimes(1)
  })
})
