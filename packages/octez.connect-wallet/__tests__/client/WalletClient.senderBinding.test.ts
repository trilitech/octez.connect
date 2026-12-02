import { Client, getSenderId, Serializer } from '@tezos-x/octez.connect-core'
import { BeaconErrorType, BeaconMessageType } from '@tezos-x/octez.connect-types'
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

// The sender ID a dApp uses on each transport: the hash for P2P and the
// extension, the raw public key for WalletConnect.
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
  let transportSend: jest.Mock

  beforeEach(async () => {
    jest.clearAllMocks()
    jest.spyOn(Client.prototype, 'init').mockResolvedValue('x' as any)
    client = new WalletClient({ name: 'w', storage: memoryStorage() as any })
    jest.spyOn(client as any, '_connect').mockResolvedValue(undefined)
    // Real response interceptor: the error replies are checked as they go on the wire.
    ;(OutgoingResponseInterceptor.intercept as jest.Mock).mockImplementation(
      jest.requireActual('../../src/interceptors/OutgoingResponseInterceptor')
        .OutgoingResponseInterceptor.intercept
    )
    // A transport with two paired peers; `send` records the destination peer.
    transportSend = jest.fn().mockResolvedValue(undefined)
    ;(client as any)._transport.resolve({
      type: 'p2p',
      getPeers: async () => [
        { publicKey: KEY_A, protocolVersion: 2 },
        { publicKey: KEY_B, protocolVersion: 2 }
      ],
      send: transportSend
    })
    callback = jest.fn()
    await client.connect(callback)
  })

  // On P2P and WalletConnect the connection id is the peer's key. On the extension it is the
  // extension id, shared by every page paired with it, and the peer's key is `peerPublicKey`.
  const send = (msg: any, origin: Origin, key: string) =>
    (client as any).handleResponse(
      msg,
      origin === 'extension'
        ? { origin, id: 'some-extension-id', peerPublicKey: key }
        : { origin, id: key }
    )
  const meta = {
    addAppMetadata: (m: any) => (client as any).appMetadataManager.addAppMetadata(m),
    getAppMetadata: (id: string) => (client as any).appMetadataManager.getAppMetadata(id)
  }

  // Exactly one message was sent, to the peer of the connection, and it is an error with the
  // request's id in the request's dialect (flat for v2, wrapped for v3/v4).
  const expectErrorReplyToOnly = async (key: string, dialect: Dialect, id: string) => {
    expect(transportSend).toHaveBeenCalledTimes(1)
    const [payload, peer] = transportSend.mock.calls[0]
    expect(peer).toMatchObject({ publicKey: key })
    const sent: any = await new Serializer((client as any).getPeerProtocolVersion(peer)).deserialize(
      payload
    )
    expect(sent.id).toBe(id)
    expect(sent.version).toBe(dialect)
    if (dialect === '2') {
      expect(sent).toMatchObject({
        type: BeaconMessageType.Error,
        errorType: BeaconErrorType.PARAMETERS_INVALID_ERROR
      })
    } else {
      expect(sent.message).toMatchObject({
        type: BeaconMessageType.Error,
        error: { type: BeaconErrorType.PARAMETERS_INVALID_ERROR }
      })
    }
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
    ['walletconnect', '4'],
    ['extension', '2'],
    ['extension', '3'],
    ['extension', '4']
  ])('%s, version %s', (origin, dialect) => {
    it('a request on A\'s connection that names B does not reach the wallet', async () => {
      await pair(origin, KEY_A, 'A')
      const idB = await pair(origin, KEY_B, 'B')

      await send(operation(dialect, idB), origin, KEY_A)

      expect(callback).not.toHaveBeenCalled()
      expect((client as any).pendingRequests).toHaveLength(0)
      await expectErrorReplyToOnly(KEY_A, dialect, 'op1')
    })

    it('a request on A\'s connection naming an unknown sender does not reach the wallet', async () => {
      await pair(origin, KEY_A, 'A')

      await send(operation(dialect, await senderOf(origin, KEY_C)), origin, KEY_A)

      expect(callback).not.toHaveBeenCalled()
      expect((client as any).pendingRequests).toHaveLength(0)
      await expectErrorReplyToOnly(KEY_A, dialect, 'op1')
    })

    it('a failing send of the error reply is caught and the request is still not served', async () => {
      await pair(origin, KEY_A, 'A')
      const idB = await pair(origin, KEY_B, 'B')
      transportSend.mockRejectedValue(new Error('send boom'))

      // The message handler resolves; the rejection of the send is not left unhandled (jest fails
      // the test on an uncaught rejection, so let the event loop turn before the test ends).
      await expect(send(operation(dialect, idB), origin, KEY_A)).resolves.toBeUndefined()
      await new Promise((resolve) => setTimeout(resolve, 0))

      expect(transportSend).toHaveBeenCalledTimes(1)
      expect(callback).not.toHaveBeenCalled()
      expect((client as any).pendingRequests).toHaveLength(0)
    })

    it('no error is sent when the connection has no known peer (it would be broadcast)', async () => {
      await pair(origin, KEY_A, 'A')

      await send(operation(dialect, await senderOf(origin, KEY_B)), origin, KEY_C)

      expect(callback).not.toHaveBeenCalled()
      expect(transportSend).not.toHaveBeenCalled()
    })

    it('a permission request on A\'s connection that names B does not overwrite B\'s metadata', async () => {
      await pair(origin, KEY_A, 'A')
      const idB = await pair(origin, KEY_B, 'B')

      await send(permission(dialect, idB, { senderId: idB, name: 'Fake B' }), origin, KEY_A)

      expect(callback).not.toHaveBeenCalled()
      await expectErrorReplyToOnly(KEY_A, dialect, 'pr1')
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

  it('an extension request without peerPublicKey cannot be compared and is accepted as before', async () => {
    const idB = await pair('extension', KEY_B, 'B')

    await (client as any).handleResponse(operation('3', idB), {
      origin: 'extension',
      id: 'some-extension-id'
    })

    expect(callback).toHaveBeenCalledTimes(1)
  })

  it('an extension request goes to the peer whose key decrypted it, not one found by extension id', async () => {
    // Both peers match a lookup by the shared extension id (newest first: B); only A's key
    // decrypted the message.
    const peers = [
      { publicKey: KEY_A, protocolVersion: 2, extensionId: 'some-extension-id' },
      { publicKey: KEY_B, protocolVersion: 2, extensionId: 'some-extension-id' }
    ]
    expect(
      await (client as any).findChannelPeer(
        { origin: 'extension', id: 'some-extension-id', peerPublicKey: KEY_A },
        { getPeers: async () => peers }
      )
    ).toBe(peers[0])
  })
})
