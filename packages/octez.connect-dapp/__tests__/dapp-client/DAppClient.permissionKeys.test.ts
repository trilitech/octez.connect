// A permission response must carry accounts whose address is derived from the
// public key they come with, in the multi-network (v4) path and in the generic
// permissionRequest path, as the single-account path already requires.

import { BeaconMessageType, Origin } from '@tezos-x/octez.connect-types'
import { getAddressFromPublicKey } from '@tezos-x/octez.connect-utils'
import { DAppClient } from '../../src/dapp-client/DAppClient'

jest.mock('@tezos-x/octez.connect-ui', () => ({
  setColorMode: jest.fn(),
  getColorMode: jest.fn().mockReturnValue('light'),
  setDesktopList: jest.fn(),
  setExtensionList: jest.fn(),
  setWebList: jest.fn(),
  setiOSList: jest.fn(),
  getiOSList: jest.fn().mockReturnValue([]),
  getDesktopList: jest.fn().mockReturnValue([]),
  getExtensionList: jest.fn().mockReturnValue([]),
  getWebList: jest.fn().mockReturnValue([]),
  isBrowser: jest.fn().mockReturnValue(true),
  isDesktop: jest.fn().mockReturnValue(false),
  isMobileOS: jest.fn().mockReturnValue(false),
  isIOS: jest.fn().mockReturnValue(false),
  currentOS: jest.fn().mockReturnValue('test'),
  closeToast: jest.fn()
}))
jest.mock('@tezos-x/octez.connect-transport-walletconnect', () => ({
  WalletConnectTransport: class WalletConnectTransport {}
}))
jest.mock('@walletconnect/sign-client', () => ({}))
jest.mock('@walletconnect/types', () => ({}))
jest.mock('@walletconnect/utils', () => ({ getSdkError: jest.fn() }))

const KEY_A = 'edpkvXXfvwjqSSo9c4LL1FNrRuChGSeQtB7v1c7UorJLJ2RQBr31Z7'
const ADDRESS_A = 'tz1VqprWGVCQpw3pEKqcagUQGLkh6Qrndmmv'
const KEY_B = 'edpkvGfYw3LyB1UcCahKQk4rF2tvbMUk8GFiTuMjL75uGXrpvKXhjn'
const ADDRESS_B = 'tz1VSUr8wwNhLAzempoch5d6hLRiTh8Cjcjb'
const UNRELATED_ADDRESS = 'tz1RKvLgMuhqiu2MEUf7uaLnfgUtYHw8Btw1'
const CONTRACT_ADDRESS = 'KT1BEqzn5Wx8uJrZNvuS9DVHmLvG9td3fDLi'
const MAINNET = 'tezos:NetXdQprcVkpaWU'
const SHADOWNET = 'tezos:NetXsqzbfFenSTS'
const EMPTY_MESSAGE = 'did not include any accounts'

const newClient = (options: Record<string, unknown> = {}) => {
  localStorage.clear()
  jest.spyOn(DAppClient.prototype, 'initInternalTransports').mockResolvedValue(undefined)
  return new DAppClient({
    name: 'test-dapp',
    disableDefaultEvents: true,
    disableWalletConnect: true,
    ...options
  })
}

const connection = { origin: Origin.P2P, id: 'wallet-connection-key' }

describe('permission responses: public key matches address', () => {
  afterEach(() => jest.restoreAllMocks())

  it('the test pair is a real derivation', async () => {
    expect(await getAddressFromPublicKey(KEY_A)).toBe(ADDRESS_A)
    expect(await getAddressFromPublicKey(KEY_A)).not.toBe(UNRELATED_ADDRESS)
  })

  describe('multi-network (v4) fanout', () => {
    const build = async (
      client: DAppClient,
      accounts: Record<string, { address?: string; publicKey?: string }>,
      extra: Record<string, unknown> = {}
    ) => {
      const result = await (client as any).buildAccountInfosFromV4Fanout(
        {
          id: 'm1',
          senderId: 'sender',
          type: BeaconMessageType.PermissionResponse,
          scopes: ['operation_request', 'sign'],
          ...extra
        },
        accounts,
        '4',
        connection
      )
      return result.entries.map((e: any) => e.account)
    }

    it('accepts a matching pair', async () => {
      const client = newClient()
      const result = await build(client, { [MAINNET]: { address: ADDRESS_A, publicKey: KEY_A } })
      expect(result.map((a: any) => a.address)).toEqual([ADDRESS_A])
      await client.destroy()
    })

    it('drops an entry whose key does not derive its address', async () => {
      const client = newClient()
      const result = await build(client, {
        [MAINNET]: { address: UNRELATED_ADDRESS, publicKey: KEY_A }
      })
      expect(result).toEqual([])
      await client.destroy()
    })

    it('drops an entry whose key cannot be parsed', async () => {
      const client = newClient()
      const result = await build(client, {
        [MAINNET]: { address: ADDRESS_A, publicKey: 'edpkNotAKey' }
      })
      expect(result).toEqual([])
      await client.destroy()
    })

    it('keeps the good entry next to a bad one', async () => {
      const client = newClient()
      const result = await build(client, {
        [MAINNET]: { address: UNRELATED_ADDRESS, publicKey: KEY_A },
        [SHADOWNET]: { address: ADDRESS_A, publicKey: KEY_A }
      })
      expect(result).toHaveLength(1)
      expect(result[0].address).toBe(ADDRESS_A)
      await client.destroy()
    })

    it('exempts an abstracted account at a KT1 address', async () => {
      const client = newClient()
      const result = await build(
        client,
        { [MAINNET]: { address: CONTRACT_ADDRESS, publicKey: KEY_A } },
        { walletType: 'abstracted_account' }
      )
      expect(result).toHaveLength(1)
      await client.destroy()
    })

    it('drops an abstracted_account entry at a tz1 address with an unrelated key', async () => {
      const client = newClient()
      const result = await build(
        client,
        { [MAINNET]: { address: UNRELATED_ADDRESS, publicKey: KEY_A } },
        { walletType: 'abstracted_account' }
      )
      expect(result).toEqual([])
      await client.destroy()
    })

    it('keeps an entry with only a public key (address derived)', async () => {
      const client = newClient()
      const result = await build(client, { [MAINNET]: { publicKey: KEY_A } })
      expect(result.map((a: any) => a.address)).toEqual([ADDRESS_A])
      await client.destroy()
    })

    it('drops an address-only entry when the top-level key does not derive its address', async () => {
      const client = newClient()
      const result = await build(
        client,
        { [MAINNET]: { address: UNRELATED_ADDRESS } },
        { publicKey: KEY_A }
      )
      expect(result).toEqual([])
      await client.destroy()
    })

    it('keeps an address-only entry when there is no key at all', async () => {
      const client = newClient()
      const result = await build(client, { [MAINNET]: { address: UNRELATED_ADDRESS } })
      expect(result.map((a: any) => a.address)).toEqual([UNRELATED_ADDRESS])
      await client.destroy()
    })
  })

  describe('requestPermissions (multi-network)', () => {
    const requestNetworks = async (
      fanout: Record<string, { address?: string; publicKey?: string }>,
      networks: string[],
      options: Record<string, unknown> = {}
    ) => {
      const client = newClient(options)
      jest.spyOn(client as any, 'requireResponse').mockResolvedValue({
        message: {
          id: 'm1',
          version: '4',
          senderId: 'sender',
          type: BeaconMessageType.PermissionResponse,
          scopes: ['operation_request', 'sign'],
          accounts: fanout
        },
        connectionInfo: connection
      })
      jest.spyOn(client as any, 'checkMakeRequest').mockResolvedValue(true)
      jest.spyOn(client as any, 'makeRequest').mockResolvedValue(undefined)
      jest.spyOn(client as any, 'getPeer').mockResolvedValue({ version: '4', protocolVersion: 4 })
      jest.spyOn(client as any, 'sendMetrics').mockResolvedValue(undefined)
      jest.spyOn(client as any, 'buildPayload').mockResolvedValue({})
      jest.spyOn(client as any, 'getWalletInfo').mockResolvedValue({})
      jest.spyOn(client as any, 'notifySuccess').mockResolvedValue(undefined)
      const active: any[] = []
      jest.spyOn(client as any, 'setActiveAccount').mockImplementation(async (a: any) => {
        active.push(a)
      })
      const added: any[] = []
      jest
        .spyOn((client as any).accountManager, 'addAccounts')
        .mockImplementation(async (a: any) => {
          added.push(...a)
        })
      const outcome: { output?: any; error?: Error } = {}
      try {
        outcome.output = await client.requestPermissions({
          networks: networks.map((chainId) => ({ chainId }))
        } as any)
      } catch (error) {
        outcome.error = error as Error
      }
      await client.destroy()
      return { ...outcome, added, active }
    }

    it('raises NetworksUnsupportedBeaconError when a requested network entry is dropped', async () => {
      const { error, added } = await requestNetworks(
        {
          [MAINNET]: { address: ADDRESS_A, publicKey: KEY_A },
          [SHADOWNET]: { address: UNRELATED_ADDRESS, publicKey: KEY_A }
        },
        [MAINNET, SHADOWNET],
        { requiredMinimumVersion: '4' }
      )
      expect(error?.name).toMatch(/NetworksUnsupported/)
      expect(added).toEqual([])
    })

    it('does not move the active account to another network when the primary entry is dropped', async () => {
      const { error, active } = await requestNetworks(
        {
          [MAINNET]: { address: UNRELATED_ADDRESS, publicKey: KEY_A },
          [SHADOWNET]: { address: ADDRESS_A, publicKey: KEY_A }
        },
        [MAINNET, SHADOWNET]
      )
      expect(error?.name).toMatch(/NetworksUnsupported/)
      expect(active).toEqual([])
    })

    it('makes the primary network the active account, whatever the reply order', async () => {
      const { error, active, added } = await requestNetworks(
        {
          [SHADOWNET]: { address: ADDRESS_B, publicKey: KEY_B },
          [MAINNET]: { address: ADDRESS_A, publicKey: KEY_A }
        },
        [MAINNET, SHADOWNET]
      )
      expect(error).toBeUndefined()
      expect(added).toHaveLength(2)
      expect(active.filter(Boolean)[0].address).toBe(ADDRESS_A)
    })

    it('returns only the entries that were kept', async () => {
      const { error, output } = await requestNetworks(
        {
          [MAINNET]: { address: ADDRESS_A, publicKey: KEY_A },
          [SHADOWNET]: { address: UNRELATED_ADDRESS, publicKey: KEY_A }
        },
        [MAINNET]
      )
      expect(error).toBeUndefined()
      expect(Object.keys(output.accounts)).toEqual([MAINNET])
      expect(output.accountInfo.address).toBe(ADDRESS_A)
    })
  })

  describe('permissionRequest', () => {
    const run = async (
      accounts: Record<string, unknown>,
      walletType?: string,
      blockchainIdentifier = 'tezos',
      blockchainData?: Record<string, unknown>
    ) => {
      const client = newClient()
      const tezosData = blockchainData ?? {
        accounts,
        scopes: ['operation_request', 'sign'],
        ...(walletType ? { walletType } : {})
      }
      jest.spyOn(client as any, 'requireResponse').mockResolvedValue({
        message: {
          version: '4',
          senderId: 'sender',
          message: {
            type: BeaconMessageType.PermissionResponse,
            blockchainIdentifier,
            blockchainData: tezosData
          }
        },
        connectionInfo: connection
      })
      jest.spyOn(client as any, 'makeRequestV3').mockResolvedValue(undefined)
      jest.spyOn(client as any, 'getPeer').mockResolvedValue({ version: '4', protocolVersion: 4 })
      jest.spyOn(client as any, 'sendMetrics').mockResolvedValue(undefined)
      jest.spyOn(client as any, 'buildPayload').mockResolvedValue({})
      jest.spyOn(client as any, 'setActiveAccount').mockResolvedValue(undefined)
      jest.spyOn(client as any, 'getWalletInfo').mockResolvedValue({})
      jest.spyOn(client as any, 'notifySuccess').mockResolvedValue(undefined)
      const added: any[] = []
      jest
        .spyOn((client as any).accountManager, 'addAccounts')
        .mockImplementation(async (a: any) => {
          added.push(...a)
        })
      let chain = (client as any).blockchains.get(blockchainIdentifier)
      if (!chain) {
        // Parser shaped like the Substrate / Sapling ones: entries pass through as sent.
        chain = {
          identifier: blockchainIdentifier,
          getAccountInfosFromPermissionResponse: async (r: any) =>
            r.blockchainData.accounts.map((a: any) => ({ ...a, scopes: [] })),
          handleResponse: async () => undefined,
          getWalletLists: async () => ({
            extensionList: [],
            desktopList: [],
            webList: [],
            iOSList: []
          })
        }
        ;(client as any).blockchains.set(blockchainIdentifier, chain)
      }
      jest.spyOn(chain, 'handleResponse').mockResolvedValue(undefined)
      let returned: any
      const outcome = await client
        .permissionRequest({
          blockchainIdentifier,
          type: BeaconMessageType.PermissionRequest,
          blockchainData: {}
        } as any)
        .then(
          (r) => {
            returned = r
            return 'ok'
          },
          (e: Error) => e.message
        )
      await client.destroy()
      return { outcome, added, returned }
    }

    it('stores a matching pair', async () => {
      const { outcome, added } = await run({ [MAINNET]: { address: ADDRESS_A, publicKey: KEY_A } })
      expect(outcome).toBe('ok')
      expect(added.map((a) => a.address)).toEqual([ADDRESS_A])
    })

    it('keeps only the consistent entry', async () => {
      const { outcome, added } = await run({
        [MAINNET]: { address: UNRELATED_ADDRESS, publicKey: KEY_A },
        [SHADOWNET]: { address: ADDRESS_A, publicKey: KEY_A }
      })
      expect(outcome).toBe('ok')
      expect(added.map((a) => a.address)).toEqual([ADDRESS_A])
    })

    it('leaves the refused entry out of the returned message and the stored chain data', async () => {
      const { returned, added } = await run({
        [MAINNET]: { address: UNRELATED_ADDRESS, publicKey: KEY_A },
        [SHADOWNET]: { address: ADDRESS_A, publicKey: KEY_A }
      })
      expect(Object.keys(returned.blockchainData.accounts)).toEqual([SHADOWNET])
      expect(Object.keys(added[0].chainData.accounts)).toEqual([SHADOWNET])
    })

    it('fails with the empty-accounts error when no entry is consistent', async () => {
      const { outcome, added } = await run({
        [MAINNET]: { address: UNRELATED_ADDRESS, publicKey: KEY_A }
      })
      expect(outcome).toContain(EMPTY_MESSAGE)
      expect(added).toEqual([])
    })

    it('checks a request made under the legacy "xtz" identifier', async () => {
      const { outcome, added } = await run(
        { [MAINNET]: { address: UNRELATED_ADDRESS, publicKey: KEY_A } },
        undefined,
        'xtz'
      )
      expect(outcome).toContain(EMPTY_MESSAGE)
      expect(added).toEqual([])
    })

    it('exempts an abstracted account at a KT1 address', async () => {
      const { outcome, added } = await run(
        { [MAINNET]: { address: CONTRACT_ADDRESS, publicKey: KEY_A } },
        'abstracted_account'
      )
      expect(outcome).toBe('ok')
      expect(added).toHaveLength(1)
    })

    it('drops an abstracted_account entry at a tz1 address with an unrelated key', async () => {
      const { outcome, added } = await run(
        { [MAINNET]: { address: UNRELATED_ADDRESS, publicKey: KEY_A } },
        'abstracted_account'
      )
      expect(outcome).toContain(EMPTY_MESSAGE)
      expect(added).toEqual([])
    })

    it('stores a Substrate-shaped account unchanged', async () => {
      const entry = {
        accountId: 'sub-1',
        address: '5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY',
        publicKey: '0xd43593c715fdd31c61141abd04a99fd6822c8558854ccde39a5684e7a56da27d'
      }
      const { outcome, added } = await run({}, undefined, 'substrate', {
        accounts: [entry],
        scopes: []
      })
      expect(outcome).toBe('ok')
      expect(added.map((a) => [a.address, a.publicKey])).toEqual([[entry.address, entry.publicKey]])
    })

    it('stores a Sapling-shaped account unchanged', async () => {
      const entry = {
        accountId: 'sap-1',
        address: 'zet1n4XpEYqRQbpyT4XKZfFXAEfhoUQRyyEfw',
        publicKey: 'viewing-key-not-a-tezos-key'
      }
      const { outcome, added } = await run({}, undefined, 'tezos-sapling', {
        accounts: [entry],
        scopes: []
      })
      expect(outcome).toBe('ok')
      expect(added.map((a) => [a.address, a.publicKey])).toEqual([[entry.address, entry.publicKey]])
    })
  })

  describe('single account (onNewAccount)', () => {
    const accept = async (message: Record<string, unknown>) => {
      const client = newClient()
      jest.spyOn((client as any).accountManager, 'addAccount').mockResolvedValue(undefined)
      jest.spyOn(client as any, 'setActiveAccount').mockResolvedValue(undefined)
      const outcome = await (client as any).onNewAccount(
        { id: 'm', senderId: 's', scopes: [], network: { type: 'mainnet' }, ...message },
        connection
      ).then(
        () => 'ok',
        (e: Error) => e.message
      )
      await client.destroy()
      return outcome
    }

    it('accepts a matching pair', async () => {
      expect(await accept({ address: ADDRESS_A, publicKey: KEY_A })).toBe('ok')
    })

    it('refuses a key that cannot be parsed when an address is given', async () => {
      expect(await accept({ address: ADDRESS_A, publicKey: 'edpkNotAKey' })).toContain(
        'does not match its public key'
      )
    })

    it('refuses a mismatched pair', async () => {
      expect(await accept({ address: UNRELATED_ADDRESS, publicKey: KEY_A })).toContain(
        'does not match its public key'
      )
    })
  })
})
