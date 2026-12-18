import { Client, getSenderId } from '@tezos-x/octez.connect-core'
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
