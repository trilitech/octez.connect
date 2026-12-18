// __tests__/client/WalletClient.test.ts

import { Client, LocalStorage } from '@tezos-x/octez.connect-core'
import { StorageKey } from '@tezos-x/octez.connect-types'
import { WalletClient } from '../../src/client/WalletClient'
import { toHex } from '@tezos-x/octez.connect-utils'
import { WalletP2PTransport } from '../../src/transports/WalletP2PTransport'

const fetchMock = jest.fn()
const originalFetch = global.fetch
beforeAll(() => {
  global.fetch = fetchMock as unknown as typeof fetch
})
afterAll(() => {
  global.fetch = originalFetch
})
beforeEach(() => {
  fetchMock.mockReset()
})

const jsonResponse = <T>(data: T): Response =>
  ({
    ok: true,
    status: 200,
    statusText: 'OK',
    json: async () => data
  }) as unknown as Response

// Stub out all of beacon-utils, including generateGUID
jest.mock('@tezos-x/octez.connect-utils', () => ({
  ExposedPromise: class {
    public promise = new Promise<boolean>(() => {})
    public resolve = jest.fn()
  },
  toHex: jest.fn().mockReturnValue('abcd'),
  generateGUID: jest.fn().mockReturnValue('guid-123')
}))

// The WalletClient constructor registers TezosBlockchain by default; its real
// module reads the bundled wallet lists via octez.connect-utils, which the
// minimal mock above starves — stub the whole handler for this suite.
jest.mock('@tezos-x/octez.connect-blockchain-tezos', () => ({
  TezosBlockchain: class {
    public readonly identifier = 'tezos'
    public readonly legacyIdentifiers = ['xtz']
    public async validateRequest() {}
    public async validateResponse() {}
    public async handleResponse() {}
    public async getWalletLists() {
      return { extensionList: [], desktopList: [], webList: [], iOSList: [] }
    }
    public async getAccountInfosFromPermissionResponse() {
      return []
    }
  }
}))

// Stub everything from beacon-core *except* Client, so subclassing still works
jest.mock('@tezos-x/octez.connect-core', () => {
  const actual = jest.requireActual('@tezos-x/octez.connect-core')
  return {
    ...actual,
    LocalStorage: jest.fn().mockImplementation(() => ({
      get: jest.fn().mockResolvedValue([]),
      set: jest.fn().mockResolvedValue(undefined)
    })),
    PermissionManager: jest.fn().mockImplementation(() => ({
      getPermissions: jest.fn(),
      getPermission: jest.fn(),
      removePermissions: jest.fn(),
      removePermission: jest.fn(),
      removeAllPermissions: jest.fn()
    })),
    AppMetadataManager: jest.fn().mockImplementation(() => ({
      getAppMetadataList: jest.fn(),
      getAppMetadata: jest.fn(),
      removeAppMetadata: jest.fn(),
      removeAllAppMetadata: jest.fn()
    })),
    getSenderId: jest.fn().mockResolvedValue('sender-id'),
    Logger: jest.fn().mockImplementation(() => ({ log: jest.fn(), warn: jest.fn() }))
  }
})

jest.mock('../../src/transports/WalletP2PTransport')
jest.mock('../../src/interceptors/IncomingRequestInterceptor')
jest.mock('../../src/interceptors/OutgoingResponseInterceptor')

describe('WalletClient', () => {
  const backendUrl = 'https://my.backend'
  const accountKey = 'account-pubkey'
  const oracleUrl = 'https://oracle.test'

  let client: WalletClient
  let storage: jest.Mocked<LocalStorage>
  let initSpy: jest.SpyInstance<Promise<any>, [any?]>

  beforeEach(() => {
    jest.clearAllMocks()

    // Silence the multiple‐instances warning in BeaconClient constructor
    jest.spyOn(console, 'error').mockImplementation(() => {})

    // Spy on super.init() so we don’t actually initialize anything real
    initSpy = jest.spyOn(Client.prototype, 'init').mockResolvedValue('transport-type' as any)

    storage = new LocalStorage() as any
    client = new WalletClient({ name: 'test-client', storage })

    // *** Stub the keyPair getter so `await this.keyPair` in init() resolves immediately ***
    jest
      .spyOn(client as any, 'keyPair', 'get')
      .mockReturnValue(Promise.resolve({ publicKey: 'pub', secretKey: 'sec' } as any))
  })

  describe('init()', () => {
    it('should call super.init with a P2P transport and return its result', async () => {
      const transportType = await client.init()

      expect(transportType).toBe('transport-type')
      expect(initSpy).toHaveBeenCalledWith(expect.any(WalletP2PTransport))
      expect(WalletP2PTransport).toHaveBeenCalledWith(
        'test-client',
        expect.anything(),
        storage,
        (client as any).matrixNodes,
        client.iconUrl,
        client.appUrl
      )
    })
  })

  describe('getRegisterPushChallenge()', () => {
    beforeEach(() => {
      fetchMock.mockResolvedValue(
        jsonResponse({ id: 'challenge-id', timestamp: '2025-04-24T12:00:00Z' })
      )
    })

    it('fetches a challenge and builds payload correctly', async () => {
      const { challenge, payloadToSign } = await client.getRegisterPushChallenge(
        backendUrl,
        accountKey,
        oracleUrl
      )

      expect(fetchMock).toHaveBeenCalledWith(`${oracleUrl}/challenge`)
      expect(challenge).toEqual({ id: 'challenge-id', timestamp: '2025-04-24T12:00:00Z' })
      // toHex is mocked to 'abcd'
      expect(payloadToSign).toBe('050100000004abcd')
    })

    // The push backend's /retrieve-accounts rebuilds this payload with the length written as the
    // number of hex characters, not of bytes. The encoding is therefore pinned on purpose: do not
    // switch it to the byte length (encodeTezosSignedMessage) without changing that service.
    it('keeps writing the hex-character length in the length field (backend compatibility)', async () => {
      // 8 hex characters = 4 bytes: the length field must say 8, not 4.
      ;(toHex as jest.Mock).mockReturnValueOnce('c3a9c3a9')

      const { payloadToSign } = await client.getRegisterPushChallenge(
        backendUrl,
        accountKey,
        oracleUrl
      )

      expect(payloadToSign).toBe('05' + '01' + '00000008' + 'c3a9c3a9')
    })

    it.each([undefined, '', '   '])(
      'throws a clear error and makes no request when oracleUrl is %p',
      async (missing) => {
        await expect(
          client.getRegisterPushChallenge(backendUrl, accountKey, missing as any)
        ).rejects.toThrow(
          'WalletClient.getRegisterPushChallenge: an oracleUrl is required. The default papers.tech notification oracle has been shut down, so pass the URL of your own notification oracle.'
        )
        expect(fetchMock).not.toHaveBeenCalled()
      }
    )
  })

  describe('registerPush()', () => {
    const challenge = { id: 'cid', timestamp: 'ts' }
    const signature = 'sig'
    const protocol = 'tezos'
    const deviceId = 'dev-123'

    it('returns existing token if found in storage', async () => {
      const existing = {
        publicKey: accountKey,
        backendUrl,
        accessToken: 'a1',
        managementToken: 'm1'
      }
      storage.get.mockResolvedValue([existing])

      const result = await client.registerPush(
        challenge,
        signature,
        backendUrl,
        accountKey,
        protocol,
        deviceId,
        oracleUrl
      )

      expect(storage.get).toHaveBeenCalledWith(StorageKey.PUSH_TOKENS)
      expect(result).toBe(existing)
      expect(fetchMock).not.toHaveBeenCalled()
    })

    it('throws a clear error and makes no request when no oracleUrl is passed', async () => {
      storage.get.mockResolvedValue([])

      await expect(
        client.registerPush(challenge, signature, backendUrl, accountKey, protocol, deviceId)
      ).rejects.toThrow(/WalletClient\.registerPush: an oracleUrl is required/)
      expect(fetchMock).not.toHaveBeenCalled()
      expect(storage.set).not.toHaveBeenCalledWith(StorageKey.PUSH_TOKENS, expect.anything())
    })

    it('still returns a stored token without an oracleUrl (no network call needed)', async () => {
      const existing = {
        publicKey: accountKey,
        backendUrl,
        accessToken: 'a1',
        managementToken: 'm1'
      }
      storage.get.mockResolvedValue([existing])

      const result = await client.registerPush(
        challenge,
        signature,
        backendUrl,
        accountKey,
        protocol,
        deviceId
      )

      expect(result).toBe(existing)
      expect(fetchMock).not.toHaveBeenCalled()
    })

    it('registers new token when none exists', async () => {
      storage.get.mockResolvedValue([])
      fetchMock.mockResolvedValue(
        jsonResponse({
          accessToken: 'newA',
          managementToken: 'newM',
          message: 'ok',
          success: true
        })
      )

      const result = await client.registerPush(
        challenge,
        signature,
        backendUrl,
        accountKey,
        protocol,
        deviceId,
        oracleUrl
      )

      expect(fetchMock).toHaveBeenCalledWith(`${oracleUrl}/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'test-client',
          challenge,
          accountPublicKey: accountKey,
          signature,
          backendUrl,
          protocolIdentifier: protocol,
          deviceId
        })
      })
      expect(storage.set).toHaveBeenCalledWith(StorageKey.PUSH_TOKENS, [
        {
          publicKey: accountKey,
          backendUrl,
          accessToken: 'newA',
          managementToken: 'newM'
        }
      ])
      expect(result).toEqual({
        publicKey: accountKey,
        backendUrl,
        accessToken: 'newA',
        managementToken: 'newM'
      })
    })
  })

  describe('respond()', () => {
    it('throws if no matching pending request', async () => {
      await expect(client.respond({ id: 'nope', type: 0 } as any)).rejects.toThrow(
        'No matching request found!'
      )
    })
  })

  describe('addPeer()', () => {
    it('forwards peer info to transport.addPeer()', async () => {
      const fakePeer = { id: '1', name: 'p', publicKey: 'pk', version: '2' } as any
      const extended = { senderId: 'sender-id', ...fakePeer }
      jest.spyOn(client as any, 'getPeerInfo').mockResolvedValue(extended)

      const transportMock = { addPeer: jest.fn().mockResolvedValue(undefined) }
      jest
        .spyOn(client as any, 'transport', 'get')
        .mockReturnValue(Promise.resolve(transportMock as any))

      await client.addPeer(fakePeer)
      expect(transportMock.addPeer).toHaveBeenCalledWith(extended, true)
    })
  })

  describe('removePeer() / removeAllPeers()', () => {
    const peerA = { id: 'p1', senderId: 'sender-A', publicKey: 'pk-A', version: '3' } as any
    const peerB = { id: 'p2', senderId: 'sender-B', publicKey: 'pk-B', version: '3' } as any
    const permissionOf = (peer: any) => ({
      accountIdentifier: `account-${peer.senderId}`,
      appMetadata: { senderId: peer.senderId }
    })

    // What happened, in order
    let events: string[]
    let send: jest.SpyInstance

    beforeEach(() => {
      events = []
      const transport = {
        getPeers: jest.fn().mockResolvedValue([peerA, peerB]),
        removePeer: jest.fn(async (peer: any) => {
          events.push(`removed ${peer.publicKey}`)
        }),
        removeAllPeers: jest.fn(async () => {
          events.push('removed all')
        })
      }
      jest.spyOn(client as any, 'transport', 'get').mockReturnValue(Promise.resolve(transport))

      const permissionManager = (client as any).permissionManager
      permissionManager.getPermissions.mockResolvedValue([permissionOf(peerA), permissionOf(peerB)])
      permissionManager.removePermissions.mockImplementation(async (ids: string[]) => {
        events.push(`permissions removed ${ids.join(',')}`)
      })

      // Takes a few turns, so a removal that does not wait for it is recorded first
      send = jest.spyOn(client as any, 'sendDisconnectToPeer').mockImplementation(async (peer) => {
        for (let i = 0; i < 20; i++) {
          await Promise.resolve()
        }
        events.push(`told ${(peer as any).publicKey}`)
      })
    })

    afterEach(() => {
      jest.useRealTimers()
    })

    it('removePeer tells the dApp first, then removes it', async () => {
      await client.removePeer(peerA, true)

      expect(events).toEqual(['told pk-A', 'removed pk-A', 'permissions removed account-sender-A'])
    })

    it('neither method tells the dApp by default', async () => {
      await client.removePeer(peerA)
      await client.removeAllPeers()

      expect(send).not.toHaveBeenCalled()
      expect(events).toEqual([
        'removed pk-A',
        'permissions removed account-sender-A',
        'removed all',
        'permissions removed account-sender-A,account-sender-B'
      ])
    })

    it('removePeer still removes the dApp when the send fails, then reports the failure', async () => {
      send.mockImplementation(async () => {
        events.push('send failed')
        throw new Error('relay down')
      })

      await expect(client.removePeer(peerA, true)).rejects.toThrow('relay down')

      expect(events).toEqual([
        'send failed',
        'removed pk-A',
        'permissions removed account-sender-A'
      ])
    })

    it('removePeer still removes the dApp when the send never finishes', async () => {
      jest.useFakeTimers()
      send.mockReturnValue(new Promise(() => {}))

      let settled = false
      const result = client.removePeer(peerA, true).finally(() => {
        settled = true
      })
      await jest.advanceTimersByTimeAsync(4999)
      expect(events).toEqual([])

      await jest.advanceTimersByTimeAsync(1)
      expect(events).toEqual(['removed pk-A', 'permissions removed account-sender-A'])
      expect(settled).toBe(true)
      await expect(result).resolves.toBeUndefined()
    })

    it('removeAllPeers settles when a send never finishes', async () => {
      jest.useFakeTimers()
      const tell = send.getMockImplementation()!
      send.mockImplementation(async (peer: any) =>
        peer === peerA ? tell(peer) : new Promise(() => {})
      )

      let settled = false
      const result = client.removeAllPeers(true).finally(() => {
        settled = true
      })
      await jest.advanceTimersByTimeAsync(5000)

      expect(events).toEqual([
        'told pk-A',
        'removed all',
        'permissions removed account-sender-A,account-sender-B'
      ])
      expect(settled).toBe(true)
      await expect(result).resolves.toBeUndefined()
    })

    it('removeAllPeers reports a failure from before the timeout while another send hangs', async () => {
      jest.useFakeTimers()
      send.mockImplementation(async (peer: any) => {
        if (peer === peerA) {
          throw new Error('relay down')
        }

        return new Promise(() => {})
      })

      let settled = false
      const result = client.removeAllPeers(true).finally(() => {
        settled = true
      })
      result.catch(() => {})
      await jest.advanceTimersByTimeAsync(5000)

      expect(events).toEqual([
        'removed all',
        'permissions removed account-sender-A,account-sender-B'
      ])
      expect(settled).toBe(true)
      await expect(result).rejects.toThrow('relay down')
    })

    it('removeAllPeers tells every dApp first, then removes them', async () => {
      await client.removeAllPeers(true)

      expect(events).toEqual([
        'told pk-A',
        'told pk-B',
        'removed all',
        'permissions removed account-sender-A,account-sender-B'
      ])
    })

    it('removeAllPeers: one failing dApp does not stop the others', async () => {
      const tell = send.getMockImplementation()!
      send.mockImplementation(async (peer: any) => {
        if (peer === peerA) {
          throw new Error('relay down')
        }

        return tell(peer)
      })

      await expect(client.removeAllPeers(true)).rejects.toThrow('relay down')

      expect(events).toEqual([
        'told pk-B',
        'removed all',
        'permissions removed account-sender-A,account-sender-B'
      ])
    })
  })

  describe('handleResponse() disconnect', () => {
    // Two paired peers. `publicKey` is what the transport uses as `connectionContext.id`
    // for the P2P and WalletConnect transports.
    const pairedPeer = { id: 'p1', senderId: 'paired-sender', publicKey: 'pk-A', version: '3' }
    const otherPeer = { id: 'p2', senderId: 'other-sender', publicKey: 'pk-B', version: '3' }
    let removePeerSpy: jest.SpyInstance
    let callback: jest.Mock

    const handle = (message: any, context: any = { origin: 'p2p', id: 'pk-A' }) =>
      (client as any).handleResponse(message, context)

    beforeEach(async () => {
      jest.spyOn(client as any, '_connect').mockResolvedValue(undefined)
      jest
        .spyOn(client as any, 'transport', 'get')
        .mockReturnValue(
          Promise.resolve({ getPeers: jest.fn().mockResolvedValue([pairedPeer, otherPeer]) } as any)
        )
      removePeerSpy = jest.spyOn(client, 'removePeer').mockResolvedValue(undefined)
      callback = jest.fn()
      await client.connect(callback)
    })

    it('removes the paired peer on a flat disconnect labelled version 3 (4.x dApps)', async () => {
      await handle({ id: 'm1', version: '3', senderId: 'paired-sender', type: 'disconnect' })

      expect(removePeerSpy).toHaveBeenCalledTimes(1)
      expect(removePeerSpy).toHaveBeenCalledWith(pairedPeer)
    })

    it('ignores a flat version 3 disconnect from an unknown sender', async () => {
      await handle({ id: 'm1', version: '3', senderId: 'someone-else', type: 'disconnect' })

      expect(removePeerSpy).not.toHaveBeenCalled()
    })

    it('does not throw on a payload-less version 3 message that is not a disconnect', async () => {
      await expect(
        handle({ id: 'm1', version: '3', senderId: 'paired-sender', type: 'permission_request' })
      ).resolves.toBeUndefined()
      await expect(
        handle({ id: 'm2', version: '3', senderId: 'paired-sender' })
      ).resolves.toBeUndefined()

      expect(removePeerSpy).not.toHaveBeenCalled()
      expect(callback).not.toHaveBeenCalled()
    })

    it('still handles the wrapped version 3 disconnect', async () => {
      await handle({
        id: 'm1',
        version: '3',
        senderId: 'paired-sender',
        message: { type: 'disconnect' }
      })

      expect(removePeerSpy).toHaveBeenCalledTimes(1)
    })

    it('ignores a wrapped version 3 disconnect from an unknown sender', async () => {
      await handle({
        id: 'm1',
        version: '3',
        senderId: 'someone-else',
        message: { type: 'disconnect' }
      })

      expect(removePeerSpy).not.toHaveBeenCalled()
    })

    it('still handles the flat version 2 disconnect', async () => {
      await handle({ id: 'm1', version: '2', senderId: 'paired-sender', type: 'disconnect' })

      expect(removePeerSpy).toHaveBeenCalledTimes(1)
    })

    describe('a disconnect is bound to the channel it arrived on', () => {
      const dialects: [string, (senderId: string) => any][] = [
        ['flat v3', (senderId) => ({ id: 'm1', version: '3', senderId, type: 'disconnect' })],
        ['flat v2', (senderId) => ({ id: 'm1', version: '2', senderId, type: 'disconnect' })],
        [
          'wrapped v3',
          (senderId) => ({ id: 'm1', version: '3', senderId, message: { type: 'disconnect' } })
        ]
      ]

      it.each(dialects)(
        "%s: a disconnect on A's channel naming B does not remove B",
        async (_name, build) => {
          await handle(build(otherPeer.senderId), { origin: 'p2p', id: pairedPeer.publicKey })

          expect(removePeerSpy).not.toHaveBeenCalled()
        }
      )

      it.each(dialects)(
        "%s: a disconnect on A's channel naming A still works",
        async (_n, build) => {
          await handle(build(pairedPeer.senderId), { origin: 'p2p', id: pairedPeer.publicKey })

          expect(removePeerSpy).toHaveBeenCalledTimes(1)
          expect(removePeerSpy).toHaveBeenCalledWith(pairedPeer)
        }
      )

      it.each(dialects)(
        '%s: the same binding applies on the WalletConnect transport',
        async (_name, build) => {
          await handle(build(otherPeer.senderId), {
            origin: 'walletconnect',
            id: pairedPeer.publicKey
          })
          expect(removePeerSpy).not.toHaveBeenCalled()

          await handle(build(otherPeer.senderId), {
            origin: 'walletconnect',
            id: otherPeer.publicKey
          })
          expect(removePeerSpy).toHaveBeenCalledWith(otherPeer)
        }
      )

      describe('extension (postMessage) transport', () => {
        // `id` is the extension id, shared by every page; `peerPublicKey` is the paired peer's key.
        const extCtx = (peerPublicKey?: string) => ({
          origin: 'extension',
          id: 'chrome-extension-id',
          peerPublicKey
        })

        it.each(dialects)(
          "%s: a disconnect on A's connection naming B does not remove B",
          async (_name, build) => {
            await handle(build(otherPeer.senderId), extCtx(pairedPeer.publicKey))

            expect(removePeerSpy).not.toHaveBeenCalled()
          }
        )

        it.each(dialects)(
          "%s: a disconnect on A's connection naming A still works",
          async (_name, build) => {
            await handle(build(pairedPeer.senderId), extCtx(pairedPeer.publicKey))

            expect(removePeerSpy).toHaveBeenCalledTimes(1)
            expect(removePeerSpy).toHaveBeenCalledWith(pairedPeer)
          }
        )

        it('ignores a disconnect whose connection carries no peer key', async () => {
          await handle(
            { id: 'm1', version: '3', senderId: pairedPeer.senderId, type: 'disconnect' },
            extCtx(undefined)
          )

          expect(removePeerSpy).not.toHaveBeenCalled()
        })
      })
    })
  })
})
