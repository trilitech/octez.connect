import { AppMetadata } from '../AppMetadata'
import { BeaconBaseMessage } from '../BeaconBaseMessage'
import { BeaconMessageType } from '../BeaconMessageType'
import { Network } from '../Network'
import { PermissionScope } from '../PermissionScope'
import { Threshold } from '../Threshold'
import { Notification } from '../../Notification'

/**
 * @category Message
 */
export interface PermissionResponse extends BeaconBaseMessage {
  address?: string // Must be defined for an abstracted_account (KT1) or a stateful_account (tza)
  walletType: 'implicit' | 'abstracted_account' | 'stateful_account'
  verificationType?: 'proof_of_event'
  type: BeaconMessageType.PermissionResponse
  appMetadata: AppMetadata // Some additional information about the Wallet
  publicKey?: string // Public Key, because it can be used to verify signatures. Undefined if wallet is an abstracted_account
  network: Network // Network on which the permissions have been granted
  scopes: PermissionScope[] // Permissions that have been granted for this specific address / account
  threshold?: Threshold
  notification?: Notification
}
