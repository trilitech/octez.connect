import { BeaconMessage, Storage, StorageKey, PermissionInfo } from '@tezos-x/octez.connect-types'
import { StorageManager } from './StorageManager'
import { PermissionValidator } from './PermissionValidator'

/**
 * @internalapi
 *
 * The PermissionManager provides CRUD functionality for permission entities and persists them to the provided storage.
 */
export class PermissionManager {
  private readonly storageManager: StorageManager<StorageKey.PERMISSION_LIST>

  constructor(storage: Storage) {
    this.storageManager = new StorageManager(storage, StorageKey.PERMISSION_LIST)
  }

  public async getPermissions(): Promise<PermissionInfo[]> {
    return (await this.storageManager.getAll()) ?? []
  }

  public async getPermission(accountIdentifier: string): Promise<PermissionInfo | undefined> {
    return this.storageManager.getOne(
      (permission: PermissionInfo) => permission.accountIdentifier === accountIdentifier
    )
  }

  public async addPermission(permissionInfo: PermissionInfo): Promise<void> {
    return this.storageManager.addOne(
      permissionInfo,
      (permission: PermissionInfo) =>
        permission.accountIdentifier === permissionInfo.accountIdentifier &&
        permission.senderId === permissionInfo.senderId
    )
  }

  /**
   * Persist several permissions in one read-modify-write cycle. Required for
   * the v4 multi-network fanout (N permissions from one response): N
   * concurrent `addPermission` calls race on the shared permission list and
   * the last write clobbers the others.
   */
  public async addPermissions(permissionInfos: PermissionInfo[]): Promise<void> {
    return this.storageManager.addMany(
      permissionInfos,
      (stored: PermissionInfo, incoming: PermissionInfo) =>
        stored.accountIdentifier === incoming.accountIdentifier &&
        stored.senderId === incoming.senderId
    )
  }

  public async removePermission(accountIdentifier: string, senderId: string): Promise<void> {
    return this.storageManager.remove(
      (permission: PermissionInfo) =>
        permission.accountIdentifier === accountIdentifier && permission.senderId === senderId
    )
  }

  /**
   * Removes the permissions of every dApp for the given accounts. To remove a dApp's own
   * permissions only, use `removePermissionsForSenders`.
   */
  public async removePermissions(accountIdentifiers: string[]): Promise<void> {
    return this.storageManager.remove((permission: PermissionInfo) =>
      accountIdentifiers.includes(permission.accountIdentifier)
    )
  }

  /**
   * Removes every permission whose `senderId` is one of the given dApps, whatever the account, in
   * a single storage write. Other dApps' permissions for the same accounts are kept.
   */
  public async removePermissionsForSenders(senderIds: string[]): Promise<void> {
    return this.storageManager.remove((permission: PermissionInfo) =>
      senderIds.includes(permission.senderId)
    )
  }

  public async removeAllPermissions(): Promise<void> {
    return this.storageManager.removeAll()
  }

  public async hasPermission(message: BeaconMessage): Promise<boolean> {
    return PermissionValidator.hasPermission(
      message,
      this.getPermission.bind(this),
      this.getPermissions.bind(this)
    )
  }
}
