import { MichelineMichelsonV1Expression } from '../MichelineMichelsonV1Expression'
import { TezosOperationType } from '../OperationTypes'
import { TezosBaseOperation } from '../TezosBaseOperation'

/**
 * Creates the tza account `source`, a stateful account whose address is the hash of its keyring
 * (`initial_storage`, of the keyring identified by `authenticator_code_hash`) and of `salt`. It is the first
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
  authenticator_code_hash: string
  initial_storage: MichelineMichelsonV1Expression
  salt: string
  /**
   * The proofs of possession of the BLS keys of the keyring (`BLsig...`), one per BLS key, in the
   * order of the keys; empty if the keyring has no BLS key.
   */
  bls_proofs: string[]
}
