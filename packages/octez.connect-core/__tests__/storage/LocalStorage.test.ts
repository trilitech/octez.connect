import { StorageKey } from '@tezos-x/octez.connect-types'
import { LocalStorage } from '../../src/storage/LocalStorage'

const fireStorageEvent = (key: string | null, oldValue: string | null, newValue: string | null) =>
  window.dispatchEvent(new StorageEvent('storage', { key, oldValue, newValue }))

describe('LocalStorage.subscribeToStorageChanged', () => {
  it.each([
    ['with a prefix', 'my-app'],
    ['without a prefix', undefined]
  ])('reports the raw key of a storage event unchanged (%s)', async (_label, prefix) => {
    const storage = new LocalStorage(prefix)
    const callback = jest.fn()
    await storage.subscribeToStorageChanged(callback)

    // The key a browser reports is the key set() wrote: already prefixed.
    const rawKey = storage.getPrefixedKey(StorageKey.ACTIVE_ACCOUNT)
    fireStorageEvent(rawKey, 'old', 'new')

    expect(callback).toHaveBeenCalledTimes(1)
    expect(callback).toHaveBeenCalledWith({
      eventType: 'entryModified',
      key: storage.getPrefixedKey(StorageKey.ACTIVE_ACCOUNT),
      oldValue: 'old',
      newValue: 'new'
    })
    if (prefix) {
      expect(callback.mock.calls[0][0].key).toBe(`${prefix}-${StorageKey.ACTIVE_ACCOUNT}`)
    }
  })

  it('reports a cleared storage with a null key', async () => {
    const storage = new LocalStorage('my-app')
    const callback = jest.fn()
    await storage.subscribeToStorageChanged(callback)

    fireStorageEvent(null, null, null)

    expect(callback).toHaveBeenCalledWith({
      eventType: 'storageCleared',
      key: null,
      oldValue: null,
      newValue: null
    })
  })
})
