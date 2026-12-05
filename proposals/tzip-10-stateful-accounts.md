# Draft TZIP-10 amendment: stateful accounts

Status: draft, for discussion before it is proposed as an amendment to
[TZIP-10](https://gitlab.com/tezos/tzip/-/blob/master/proposals/tzip-10/tzip-10.md).
octez.connect already ships the changes below as optional fields: wallets and
dApps which do not know them keep working unchanged.

## Motivation

Tezos protocol Alpha adds *stateful accounts*. Their operations are authorized
by a *keyring*, a list of named public keys at the address of the account,
instead of a single key:

- a user account (`tz1` to `tz4`) can upgrade in place: it keeps its address,
  and its keys can then be rotated, possibly to post-quantum keys;
- a `tza` account is created by an `init_account` operation: its address is the
  hash of its keyring and of a salt, not the hash of a key.

The manager operations of a stateful account carry a *named-key signature*: the
name of a key of the keyring, the signature by that key, and the hash of the
keyring. The wallet builds it; the dApp only needs to be able to:

1. name the key which signs, when it matters (for example, an operation which
   changes the keys of the account);
2. request the two new operation kinds;
3. accept the account of a wallet whose public key does not hash to its address.

## Changes to the messages

### `operation_request`: optional `keyName`

```ts
interface OperationRequest {
  // ... unchanged fields
  /**
   * The name of the key of the keyring of the source, a stateful account, which
   * signs the operation. Optional.
   */
  keyName?: string
}
```

- Absent, the wallet signs as it does for the account: with the key it holds in
  the keyring (`default` first) for a stateful account, with the key of the
  address otherwise. The batch whose `init_account` creates a `tza` account has
  no keyring hash yet: it is signed by a key of the keyring it installs, with a
  plain signature by its `default` key, or a named-key signature without hash.
- Present, a wallet which supports stateful accounts signs with the key of that
  name, or rejects the request (`ABORTED_ERROR` if the user declines,
  `UNKNOWN_ERROR` if the wallet does not hold that key). A key name is 1 to 31
  ASCII letters, digits, `_` or `-`.
- A wallet which does not support stateful accounts ignores it.

Over WalletConnect, the same optional `keyName` is a field of the parameters of
`tezos_send`, next to `account` and `operations`.

### New operation kinds in `operationDetails`

Both are manager operations: `source`, `fee`, `counter`, `gas_limit` and
`storage_limit` are optional in requests and filled by the wallet, as for the
other kinds.

| Kind | Fields | Notes |
|---|---|---|
| `init_account` | `authenticator_code_hash` (script expression hash of the keyring), `initial_storage` (Micheline: a list of pairs of a name and a key, keys as bytes), `salt` (hex, at most 32 bytes), `bls_proofs` (list of `BLsig...`: the proofs of possession of the BLS keys of the keyring, one per BLS key in key order; usually empty) | Creates the `tza` source; first operation of its batch, which also sets the rescue key |
| `set_rescue_key` | `public_key` (hex, 56-byte LMS public key), `proof` (hex, 1292-byte LMS signature) | Sets the rescue key of a stateful account; needs a named-key signature |

The JSON encodings are those of the protocol (RPC `forge/operations`).

## Accounts

- An account address may be a `tza` address (Base58Check prefix `tza`, binary
  tag `0xff` after the public key hash tags). Its public key, in a permission
  response or an account change, is a key of its keyring: it never hashes to
  the address, and dApps must not require it to.
- A user account whose keys were rotated keeps its `tz1`..`tz4` address while
  its wallet signs with another key. A dApp may accept such an account when its
  own node (never a node chosen by the wallet) lists that key in the keyring of
  the account (RPC `GET /chains/main/blocks/head/context/contracts/<address>/authenticator_keys`),
  and rejects it otherwise, including when the node cannot be reached.

- The public key of a stateful account may be of any scheme its keyring
  accepts, including the post-quantum schemes: ML-DSA-44 (`mdpk`), FAEST-128f
  (`fapk`) and SLH-DSA (`SLpk1`, `SLpk3`, `SLpk5`). Their key hashes (`tz5`,
  `tz7`, `tz6`) are never account addresses.

## Compatibility

A wallet which does not know stateful accounts keeps working for an account
upgraded in place as long as its `default` key is the key of its address: the
protocol accepts its plain signatures, except for the operations which change
keys (which need a named-key signature).

All changes are optional additions: a dApp which sends no `keyName` and no new
operation kind, and a wallet which ignores them, behave as before.
