import { Client, getSenderId, Logger, PeerNotPairedBeaconError } from '@tezos-x/octez.connect-core'
import { BeaconMessageType } from '@tezos-x/octez.connect-types'
import { getKeypairFromSeed, toHex } from '@tezos-x/octez.connect-utils'
import { WalletClient } from '../../src/client/WalletClient'
import { WalletP2PTransport } from '../../src/transports/WalletP2PTransport'

// Real interceptors, P2P transport and P2P client; only the matrix client (the relay) is faked.

const memoryStorage = () => {
  const data = new Map<string, unknown>()

  return {
    get: async (key: string) => data.get(key) ?? [],
    set: async (key: string, value: unknown) => {
      data.set(key, value)
    },
    delete: async (key: string) => {
      data.delete(key)
    }
  }
}

describe('WalletClient.respond: the request stays pending until the response is sent', () => {
  let client: WalletClient
  let callback: jest.Mock
  let relaySend: jest.Mock
  let transport: WalletP2PTransport
  let dappKey: string
  let otherDappKey: string

  const receive = async (message: Record<string, unknown>, key: string = dappKey) =>
    (client as any).handleResponse(
      { version: '2', senderId: await getSenderId(key), ...message },
      { origin: 'p2p', id: key }
    )
  const receiveOperation = (id: string, key?: string) =>
    receive(
      {
        id,
        type: BeaconMessageType.OperationRequest,
        network: { type: 'mainnet' },
        operationDetails: [{ kind: 'transaction' }],
        sourceAddress: 'tz1src'
      },
      key
    )
  const peerOf = async (key: string): Promise<any> => ({
    publicKey: key,
    senderId: await getSenderId(key),
    relayServer: 'relay',
    version: '2'
  })
  const pendingIds = () => (client as any).pendingRequests.map(([request]: any) => request.id)
  // The acknowledgement is sent without being awaited: wait for it, then count only responses.
  const settleAcknowledge = async () => {
    while (relaySend.mock.calls.length === 0) {
      await new Promise((resolve) => setTimeout(resolve, 0))
    }
    relaySend.mockClear()
  }

  const response = (id: string): any => ({
    id,
    type: BeaconMessageType.OperationResponse,
    transactionHash: 'ooHash'
  })

  beforeEach(async () => {
    jest.spyOn(Client.prototype, 'init').mockResolvedValue('p2p' as any)
    dappKey = toHex((await getKeypairFromSeed('dapp')).publicKey)
    otherDappKey = toHex((await getKeypairFromSeed('other dapp')).publicKey)
    const storage = memoryStorage() as any
    transport = new WalletP2PTransport('w', await getKeypairFromSeed('wallet'), storage, {} as any)
    jest
      .spyOn(transport, 'getPeers')
      .mockResolvedValue([await peerOf(dappKey), await peerOf(otherDappKey)])
    jest.spyOn(transport, 'removePeer').mockResolvedValue(undefined)
    jest.spyOn(transport, 'removeAllPeers').mockResolvedValue(undefined)
    const p2pClient = (transport as any).client
    jest.spyOn(p2pClient, 'getRelevantRoom').mockResolvedValue('!room')
    relaySend = jest.fn().mockResolvedValue(undefined)
    p2pClient.client.resolve({ sendTextMessage: relaySend })

    client = new WalletClient({ name: 'w', storage })
    jest.spyOn(client as any, '_connect').mockResolvedValue(undefined)
    for (const key of [dappKey, otherDappKey]) {
      await (client as any).appMetadataManager.addAppMetadata({
        senderId: await getSenderId(key),
        name: 'dApp'
      })
    }
    ;(client as any)._transport.resolve(transport)
    callback = jest.fn()
    await client.connect(callback)
  })

  afterEach(() => jest.restoreAllMocks())

  const opt = { throwOnSendError: true }

  it.each([
    ['the relay is unreachable', new TypeError('fetch failed')],
    ['the relay answers with an error body', { errcode: 'M_UNKNOWN' }],
    ['the relay answers with an empty body', undefined]
  ])(
    'throwOnSendError, %s: respond throws an Error, and a retry answers the request once',
    async (_name, failure) => {
      await receiveOperation('op1')
      await settleAcknowledge()

      relaySend.mockRejectedValueOnce(failure)
      await expect(client.respond(response('op1'), opt)).rejects.toBeInstanceOf(Error)
      expect(pendingIds()).toEqual(['op1'])

      await client.respond(response('op1'), opt)
      expect(relaySend).toHaveBeenCalledTimes(2)
      expect(pendingIds()).toEqual([])

      await expect(client.respond(response('op1'), opt)).rejects.toThrow(
        'No matching request found!'
      )
      expect(relaySend).toHaveBeenCalledTimes(2)
    }
  )

  it('by default a failed send is not thrown and the request is dropped, as in 5.0.6', async () => {
    await receiveOperation('op1')
    await settleAcknowledge()
    const send = jest.spyOn(transport, 'send').mockRejectedValueOnce(new Error('send failed'))

    await expect(client.respond(response('op1'))).resolves.toBeUndefined()
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(send).toHaveBeenCalledTimes(1)
    expect(pendingIds()).toEqual([])
  })

  it('throwOnSendError: a second respond during the send is refused with its own error; a request arriving meanwhile is kept', async () => {
    await receiveOperation('op1')
    await settleAcknowledge()

    let finishSend: () => void = () => undefined
    relaySend.mockImplementationOnce(() => new Promise<void>((resolve) => (finishSend = resolve)))
    const first = client.respond(response('op1'), opt)
    await expect(client.respond(response('op1'), opt)).rejects.toThrow(
      'A response to this request is already being sent'
    )
    while (relaySend.mock.calls.length === 0) {
      await new Promise((resolve) => setTimeout(resolve, 0))
    }
    await receiveOperation('op2')
    finishSend()
    await first

    expect(pendingIds()).toEqual(['op2'])
  })

  it('an automatic refusal that cannot be sent does not throw and leaves nothing pending', async () => {
    relaySend.mockRejectedValue(new TypeError('fetch failed'))

    await expect(
      receive({
        id: 'sign1',
        type: BeaconMessageType.SignPayloadRequest,
        signingType: 'raw',
        payload: '03abcdef',
        sourceAddress: 'tz1src'
      })
    ).resolves.toBeUndefined()

    expect(callback).not.toHaveBeenCalled()
    expect(pendingIds()).toEqual([])
  })

  describe('removing a dApp drops its pending requests', () => {
    beforeEach(async () => {
      await receiveOperation('op1')
      await receiveOperation('op2', otherDappKey)
      await settleAcknowledge()
      expect(pendingIds()).toEqual(['op1', 'op2'])
    })

    it('removePeer', async () => {
      await client.removePeer(await peerOf(dappKey))

      expect(pendingIds()).toEqual(['op2'])
      await expect(client.respond(response('op1'))).rejects.toThrow('No matching request found!')
    })

    it('a disconnect from the dApp', async () => {
      await receive({ id: 'd1', type: BeaconMessageType.Disconnect })

      expect(pendingIds()).toEqual(['op2'])
    })

    it('removeAllPeers', async () => {
      await client.removeAllPeers()

      expect(pendingIds()).toEqual([])
    })
  })
})

describe('WalletClient: a reply is never sent without a known peer', () => {
  let client: WalletClient
  let transport: WalletP2PTransport
  let send: jest.SpyInstance
  let dappKey: string
  let otherDappKey: string
  let peers: any[]

  const peerOf = async (key: string): Promise<any> => ({
    publicKey: key,
    senderId: await getSenderId(key),
    relayServer: 'relay',
    version: '2'
  })
  const context = () => ({ origin: 'p2p', id: dappKey })
  const operation = async (id: string) => ({
    version: '2',
    senderId: await getSenderId(dappKey),
    id,
    type: BeaconMessageType.OperationRequest,
    network: { type: 'mainnet' },
    operationDetails: [{ kind: 'transaction' }],
    sourceAddress: 'tz1src'
  })
  const response = (id: string): any => ({
    id,
    type: BeaconMessageType.OperationResponse,
    transactionHash: 'ooHash'
  })
  const pendingIds = () => (client as any).pendingRequests.map(([request]: any) => request.id)
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

  beforeEach(async () => {
    jest.spyOn(Client.prototype, 'init').mockResolvedValue('p2p' as any)
    dappKey = toHex((await getKeypairFromSeed('dapp')).publicKey)
    otherDappKey = toHex((await getKeypairFromSeed('other dapp')).publicKey)
    const storage = memoryStorage() as any
    transport = new WalletP2PTransport('w', await getKeypairFromSeed('wallet'), storage, {} as any)
    peers = [await peerOf(dappKey), await peerOf(otherDappKey)]
    jest.spyOn(transport, 'getPeers').mockImplementation(async () => peers)
    send = jest.spyOn(transport, 'send').mockResolvedValue(undefined)

    client = new WalletClient({ name: 'w', storage })
    jest.spyOn(client as any, '_connect').mockResolvedValue(undefined)
    await (client as any).appMetadataManager.addAppMetadata({
      senderId: await getSenderId(dappKey),
      name: 'dApp'
    })
    ;(client as any)._transport.resolve(transport)
    await client.connect(jest.fn())
  })

  afterEach(() => jest.restoreAllMocks())

  const receiveThenLosePeer = async (id: string) => {
    await (client as any).handleResponse(await operation(id), context())
    await flush()
    send.mockClear()
    // The dApp is gone from the transport, but its request is still pending.
    peers = [await peerOf(otherDappKey)]
    expect(pendingIds()).toEqual([id])
  }

  it('throwOnSendError: rejects with a clear error, sends nothing and drops the request', async () => {
    await receiveThenLosePeer('op1')

    const rejection = await client
      .respond(response('op1'), { throwOnSendError: true })
      .catch((error) => error)

    expect(rejection).toBeInstanceOf(PeerNotPairedBeaconError)
    expect(rejection.errorCode).toBe('PEER_NOT_PAIRED')
    expect(rejection.message).toContain(
      'No paired dApp was found for this request; nothing was sent'
    )
    expect(send).not.toHaveBeenCalled()
    expect(pendingIds()).toEqual([])
    await expect(client.respond(response('op1'), { throwOnSendError: true })).rejects.toThrow(
      'No matching request found!'
    )
  })

  it('throwOnSendError: a request without a connection context rejects with the same error', async () => {
    await (client as any).handleResponse(await operation('op4'), context())
    await flush()
    send.mockClear()
    // A pending request that was never matched to a connection.
    ;(client as any).pendingRequests[0][1] = undefined

    await expect(
      client.respond(response('op4'), { throwOnSendError: true })
    ).rejects.toBeInstanceOf(PeerNotPairedBeaconError)

    expect(send).not.toHaveBeenCalled()
    expect(pendingIds()).toEqual([])
  })

  it('throwOnSendError: a failed send is not a PeerNotPairedBeaconError and keeps the request', async () => {
    await (client as any).handleResponse(await operation('op5'), context())
    await flush()
    send.mockReset().mockRejectedValue(new Error('relay down'))

    const rejection = await client
      .respond(response('op5'), { throwOnSendError: true })
      .catch((error) => error)

    expect(rejection).not.toBeInstanceOf(PeerNotPairedBeaconError)
    expect(rejection.message).toBe('relay down')
    expect(pendingIds()).toEqual(['op5'])
  })

  it('default path: resolves, sends nothing and drops the request', async () => {
    await receiveThenLosePeer('op1')

    await expect(client.respond(response('op1'))).resolves.toBeUndefined()
    await flush()

    expect(send).not.toHaveBeenCalled()
    expect(pendingIds()).toEqual([])
  })

  it('a refusal for an unknown peer sends nothing', async () => {
    await receiveThenLosePeer('op1')

    await expect(
      (client as any).respondWithRefusal({
        id: 'op1',
        type: BeaconMessageType.Error,
        errorType: 'PARAMETERS_INVALID_ERROR'
      })
    ).resolves.toBeUndefined()
    await flush()

    expect(send).not.toHaveBeenCalled()
  })

  it('the acknowledge of a request from an unknown peer sends nothing and does not throw', async () => {
    peers = [await peerOf(otherDappKey)]

    await expect(
      (client as any).sendAcknowledgeResponse(await operation('op2'), context())
    ).resolves.toBeUndefined()
    await flush()

    expect(send).not.toHaveBeenCalled()
  })

  it('the acknowledge of a known peer whose send fails does not reject, and is logged', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
    const failure = new Error('relay down')
    send.mockRejectedValue(failure)

    await expect(
      (client as any).sendAcknowledgeResponse(await operation('op6'), context())
    ).resolves.toBeUndefined()
    await flush()

    expect(send).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith(
      'sendAcknowledgeResponse',
      'could not send the acknowledge',
      failure
    )
  })

  it('a reply to a known peer is still sent to that peer only', async () => {
    await (client as any).handleResponse(await operation('op3'), context())
    await flush()
    send.mockClear()

    await client.respond(response('op3'), { throwOnSendError: true })

    expect(send).toHaveBeenCalledTimes(1)
    expect(send.mock.calls[0][1]).toEqual(expect.objectContaining({ publicKey: dappKey }))
  })
})
