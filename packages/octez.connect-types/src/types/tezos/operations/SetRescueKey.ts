import { TezosOperationType } from '../OperationTypes'
import { TezosBaseOperation } from '../TezosBaseOperation'

/**
 * Sets the rescue key of a stateful account: an LMS public key, and its proof of possession for
 * the account (both in hexadecimal). Protocol Alpha onwards.
 *
 * @category Tezos
 */
export interface TezosSetRescueKeyOperation extends TezosBaseOperation {
  kind: TezosOperationType.SET_RESCUE_KEY
  source: string
  fee: string
  counter: string
  gas_limit: string
  storage_limit: string
  public_key: string
  proof: string
}
