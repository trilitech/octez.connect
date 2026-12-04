import { MichelineMichelsonV1Expression } from '../MichelineMichelsonV1Expression'
import { TezosOperationType } from '../OperationTypes'
import { TezosBaseOperation } from '../TezosBaseOperation'

/**
 * Creates the tzx account `source`, a stateful account whose address is the hash of its keyring
 * (`initial_storage`, of the keyring identified by `code_ref`) and of `salt`. It is the first
 * operation of its batch, which also sets the rescue key of the account. Protocol Alpha onwards.
 *
 * @category Tezos
 */
export interface TezosInitAccountOperation extends TezosBaseOperation {
  kind: TezosOperationType.INIT_ACCOUNT
  source: string
  fee: string
  counter: string
  gas_limit: string
  storage_limit: string
  code_ref: string
  initial_storage: MichelineMichelsonV1Expression
  salt: string
}
