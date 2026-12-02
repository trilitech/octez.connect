import { LocalStorage } from '@tezos-x/octez.connect-core'
import { StorageKey } from '@tezos-x/octez.connect-types'
import { DAppClient } from '../../src/dapp-client/DAppClient'

// The UI and WalletConnect layers are not under test and are heavy to load.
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

describe.each([
  ['with a storage prefix', 'my-app'],
  ['without a storage prefix', undefined]
])('DAppClient cross-tab active account (%s)', (_label, prefix) => {
  it('applies an active-account change reported by another tab', async () => {
    const storage = new LocalStorage(prefix)
    const client = new DAppClient({ name: 'test-dapp', disableDefaultEvents: true, storage })
    await (client as any).activeAccountLoaded
    const account = { accountIdentifier: 'other-tab-account' }
    jest.spyOn(client, 'getAccount').mockResolvedValue(account as any)
    const setActiveAccount = jest.spyOn(client, 'setActiveAccount').mockResolvedValue(undefined)

    // Another tab selected an account: the browser reports the raw, prefixed key.
    window.dispatchEvent(
      new StorageEvent('storage', {
        key: storage.getPrefixedKey(StorageKey.ACTIVE_ACCOUNT),
        oldValue: null,
        newValue: 'other-tab-account'
      })
    )
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(setActiveAccount).toHaveBeenCalledWith(account)

    await client.destroy()
  })
})
