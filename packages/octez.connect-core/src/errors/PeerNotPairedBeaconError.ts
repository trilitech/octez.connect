import { BeaconErrorType } from '@tezos-x/octez.connect-types'

import { BEACON_ERROR_CODES } from './error-codes'
import { BeaconError } from './BeaconError'

/**
 * Raised by `WalletClient.respond(..., { throwOnSendError: true })` when the dApp the request came
 * from is not paired (any more), or the request is not tied to a paired dApp. Nothing was sent and
 * the request is dropped: it can never be delivered, so do not retry. A failed send, where a retry
 * is correct, is a different error. SDK-internal: never serialized to the wire. Consumers
 * discriminate via `instanceof` or the `errorCode` field; the BeaconErrorType is `UNKNOWN_ERROR`
 * only to satisfy the base contract.
 *
 * @category Error
 */
export class PeerNotPairedBeaconError extends BeaconError {
  public name: string = 'PeerNotPairedBeaconError'
  public title: string = 'dApp not paired'

  public readonly errorCode = BEACON_ERROR_CODES.PEER_NOT_PAIRED

  constructor() {
    super(
      BeaconErrorType.UNKNOWN_ERROR,
      'No paired dApp was found for this request; nothing was sent',
      BEACON_ERROR_CODES.PEER_NOT_PAIRED
    )
  }
}
