// Runs the background script of examples/chrome-extension: when the reply to an operation cannot be
// sent, the operation must not be injected again. `chrome`, WalletClient and the signer are stubbed.

import { Serializer } from '@tezos-x/octez.connect-core'
import { BeaconErrorType, BeaconMessageType, StorageKey } from '@tezos-x/octez.connect-types'
import {
  createReceiverSessionKey,
  createSenderSessionKey,
  decryptCryptoboxPayload,
  encryptCryptoboxPayload,
  getKeypairFromSeed,
  toHex
} from '@tezos-x/octez.connect-utils'

const mockClient = { init: async () => undefined, connect: jest.fn(), respond: jest.fn() } as any
const mockSignOperation = jest.fn()

jest.mock('@tezos-x/octez.connect-wallet', () => ({ WalletClient: jest.fn(() => mockClient) }), {
  virtual: true
})
jest.mock('../../../../examples/chrome-extension/src/wallet/TaquitoProvider', () => ({
  TaquitoProvider: class {
    isReady = () => true
    getWalletInfo = () => ({ address: 'tz1', publicKey: 'edpk' })
    signOperation = mockSignOperation
  }
}))

const request = {
  id: 'op1',
  version: '2',
  senderId: 'dapp',
  type: BeaconMessageType.OperationRequest,
  network: { type: 'mainnet' },
  operationDetails: [{ kind: 'transaction', amount: '1' }]
}
const result = { id: 'op1', type: BeaconMessageType.OperationResponse, transactionHash: 'opHash' }
// The example opts in, so a failed send throws and the saved reply is kept.
const opt = { throwOnSendError: true }

describe('example wallet: the reply to an operation could not be sent', () => {
  const addListener = jest.fn()
  const queryTabs = jest.fn()
  const sentToTab = jest.fn()
  let walletKeys: any
  let dappKeys: any
  let session: Record<string, unknown>

  // Loads the script again with empty memory, as Chrome does when it restarts the service worker.
  const startWorker = async () => {
    mockClient.connect.mockClear()
    addListener.mockClear()
    jest.isolateModules(() => {
      require('../../../../examples/chrome-extension/src/background/index')
    })
    while (!mockClient.connect.mock.calls.length) await new Promise((r) => setTimeout(r, 5))
  }
  const send = (type: string, payload: unknown): Promise<any> =>
    new Promise((resolve) => addListener.mock.calls[0][0]({ type, payload }, {}, resolve))
  const approve = () => send('APPROVE_REQUEST', { requestId: 'op1', approval: {} })
  const reject = () => send('REJECT_REQUEST', { requestId: 'op1' })
  const receiveP2P = () => mockClient.connect.mock.calls[0][0](request)

  beforeEach(async () => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined)
    jest.spyOn(console, 'error').mockImplementation(() => undefined)
    walletKeys = await getKeypairFromSeed('wallet')
    dappKeys = await getKeypairFromSeed('dapp')
    mockClient.keyPair = Promise.resolve(walletKeys)
    mockClient.beaconId = Promise.resolve(toHex(walletKeys.publicKey))
    mockClient.respond.mockReset().mockResolvedValue(undefined)
    mockSignOperation.mockReset().mockResolvedValue({ opHash: 'opHash' })
    queryTabs.mockReset().mockResolvedValue([{ id: 1 }])
    sentToTab.mockReset().mockResolvedValue(undefined)

    session = {}
    const local = {
      [StorageKey.TRANSPORT_P2P_PEERS_WALLET]: [{ publicKey: toHex(dappKeys.publicKey) }]
    }
    ;(global as any).chrome = {
      runtime: {
        id: 'extension',
        getURL: (path: string) => path,
        sendMessage: async () => undefined,
        onMessage: { addListener },
        onStartup: { addListener: () => undefined },
        onInstalled: { addListener: () => undefined }
      },
      storage: {
        local: {
          get: (_keys: unknown, callback?: (items: object) => void) =>
            callback ? callback(local) : Promise.resolve(local)
        },
        session: {
          get: async (key: string) => ({ [key]: session[key] }),
          set: async (items: object) => Object.assign(session, JSON.parse(JSON.stringify(items))),
          remove: async (keys: string | string[]) =>
            [keys].flat().forEach((key) => delete session[key])
        }
      },
      action: {
        setBadgeText: async () => undefined,
        setBadgeBackgroundColor: async () => undefined,
        openPopup: async () => undefined
      },
      tabs: { query: queryTabs, sendMessage: sentToTab }
    }
    await startWorker()
  })

  afterEach(() => jest.restoreAllMocks())

  it('P2P: the next Approve sends the same reply without injecting again', async () => {
    await receiveP2P()
    mockClient.respond.mockRejectedValueOnce(new Error('relay down'))

    expect(await approve()).toEqual({ success: false, error: 'relay down' })
    expect(await approve()).toEqual({ success: true })

    expect(mockSignOperation).toHaveBeenCalledTimes(1)
    expect(mockClient.respond.mock.calls).toEqual([
      [result, opt],
      [result, opt]
    ])
    expect(session).toEqual({})
  })

  it('extension channel: the next Approve sends the reply without injecting again', async () => {
    const toWallet = createSenderSessionKey(dappKeys, toHex(walletKeys.publicKey)).send
    await send('BEACON_MESSAGE', {
      encryptedPayload: await encryptCryptoboxPayload(
        await new Serializer().serialize(request),
        toWallet
      )
    })
    queryTabs.mockRejectedValueOnce(new Error('no tabs'))

    expect(await approve()).toEqual({ success: false, error: 'no tabs' })
    expect(await approve()).toEqual({ success: true })

    expect(mockSignOperation).toHaveBeenCalledTimes(1)
    expect(sentToTab).toHaveBeenCalledTimes(1)
    const fromWallet = createReceiverSessionKey(dappKeys, toHex(walletKeys.publicKey)).receive
    const { encryptedPayload } = sentToTab.mock.calls[0][1].payload.message
    expect(
      await new Serializer().deserialize(
        await decryptCryptoboxPayload(Buffer.from(encryptedPayload, 'hex'), fromWallet)
      )
    ).toMatchObject(result)
  })

  it('a second Approve or a Reject during the first one does nothing', async () => {
    await receiveP2P()

    const [first, second, rejected] = await Promise.all([approve(), approve(), reject()])

    expect(first).toEqual({ success: true })
    expect(second.success).toBe(false)
    expect(rejected.success).toBe(false)
    expect(mockSignOperation).toHaveBeenCalledTimes(1)
    expect(mockClient.respond.mock.calls).toEqual([[result, opt]])
  })

  it('Reject is refused once the operation was injected', async () => {
    await receiveP2P()
    mockClient.respond.mockRejectedValueOnce(new Error('relay down'))
    await approve()

    expect((await reject()).success).toBe(false)

    expect(mockClient.respond.mock.calls).toEqual([[result, opt]])
  })

  it('a failed injection saves nothing: Reject still works', async () => {
    await receiveP2P()
    mockSignOperation.mockRejectedValueOnce(new Error('balance too low'))

    expect(await approve()).toEqual({ success: false, error: 'balance too low' })
    expect(await reject()).toEqual({ success: true })

    expect(mockClient.respond.mock.calls).toEqual([
      [{ id: 'op1', type: BeaconMessageType.Error, errorType: BeaconErrorType.ABORTED_ERROR }, opt]
    ])
  })

  it('the saved reply survives a worker restart, also when the request arrives again', async () => {
    await receiveP2P()
    mockClient.respond.mockRejectedValueOnce(new Error('relay down'))
    await approve()

    await startWorker()
    await receiveP2P()

    expect(await approve()).toEqual({ success: true })
    expect(mockSignOperation).toHaveBeenCalledTimes(1)
    expect(mockClient.respond).toHaveBeenLastCalledWith(result, opt)
  })
})
