import {
  BEACON_VERSION,
  getPreferredMessageProtocolVersion,
  CommunicationClient,
  Serializer,
  ClientEvents,
  Logger,
  WCStorage,
  SDK_VERSION,
  wrapBeaconMessage,
  unwrapBeaconMessage,
  networkFromTezosCaip2,
  tezosCaip2FromNetworkType,
  networkTypeFromTezosCaip2
} from '@tezos-x/octez.connect-core'
import Client from '@walletconnect/sign-client'
import { ProposalTypes, SessionTypes, SignClientTypes } from '@walletconnect/types'
import { getSdkError } from '@walletconnect/utils'
import {
  ActiveAccountUnspecified,
  ActiveNetworkUnspecified,
  InvalidNetworkOrAccount,
  InvalidReceivedSessionNamespace,
  InvalidSession,
  MissingRequiredScope,
  NotConnected,
  mapWCErrorToBeaconError
} from '../error'
import {
  AppMetadata,
  BeaconErrorType,
  BeaconMessageType,
  ExtendedWalletConnectPairingRequest,
  ExtendedWalletConnectPairingResponse,
  Network,
  NetworkType,
  PartialTezosOperation,
  PermissionResponseAccounts,
  PermissionScope,
  RequestPermissionNetwork,
  SigningType,
  StorageKey,
  TransportType
} from '@tezos-x/octez.connect-types'
import { generateGUID, getAddressFromPublicKey, isPublicKeySC } from '@tezos-x/octez.connect-utils'

const TEZOS_PLACEHOLDER = 'tezos'
const BEACON_SDK_VERSION = 'beacon_sdk_version'
const logger = new Logger('WalletConnectCommunicationClient')

export interface PermissionScopeParam {
  networks: NetworkType[]
  methods: PermissionScopeMethods[]
  events?: PermissionScopeEvents[]
}
export enum PermissionScopeMethods {
  GET_ACCOUNTS = 'tezos_getAccounts',
  OPERATION_REQUEST = 'tezos_send',
  SIGN = 'tezos_sign'
}

export enum PermissionScopeEvents {
  CHAIN_CHANGED = 'chainChanged',
  ACCOUNTS_CHANGED = 'accountsChanged',
  REQUEST_ACKNOWLEDGED = 'requestAcknowledged'
}

/**
 * SDK-internal wrapped-message synthesis. WalletConnect wallets never parse
 * beacon envelopes — the shapes below only feed the dApp's own
 * `handleResponse` fanout, so they must be byte-identical to what the
 * wallet-side OutgoingResponseInterceptor emits. The `blockchainData.type`
 * discriminators mirror `octez.connect-blockchain-tezos`'s TezosMessageType
 * wire strings (the transport package does not depend on that package).
 */
interface WrappedTezosPermissionResponse {
  blockchainIdentifier: typeof TEZOS_PLACEHOLDER
  type: BeaconMessageType.PermissionResponse
  blockchainData: {
    appMetadata: AppMetadata
    scopes: PermissionScope[]
    publicKey?: string
    address?: string
    network?: Network
    accounts?: PermissionResponseAccounts
    walletType?: 'implicit' | 'abstracted_account' | 'stateful_account'
  }
}

interface WrappedTezosChangeAccountRequest {
  blockchainIdentifier: typeof TEZOS_PLACEHOLDER
  type: BeaconMessageType.ChangeAccountRequest
  blockchainData: WrappedTezosPermissionResponse['blockchainData']
}

interface WrappedTezosBlockchainResponse {
  blockchainIdentifier: typeof TEZOS_PLACEHOLDER
  type: BeaconMessageType.BlockchainResponse
  blockchainData:
    | { type: 'operation_response'; transactionHash: string }
    | { type: 'sign_payload_response'; signingType: SigningType; signature: string }
}

interface WrappedTezosError {
  blockchainIdentifier: typeof TEZOS_PLACEHOLDER
  type: BeaconMessageType.Error
  error: { type: BeaconErrorType; data?: unknown }
  description?: string
}

/** Every wrapped inner message this client synthesizes toward the dApp. */
type WrappedWalletConnectMessage =
  | WrappedTezosPermissionResponse
  | WrappedTezosChangeAccountRequest
  | WrappedTezosBlockchainResponse
  | WrappedTezosError
  | { type: BeaconMessageType.Acknowledge }
  | { type: BeaconMessageType.Disconnect }

/** Inbound wrapped Tezos permission request (dApp → this client). */
interface InboundPermissionRequest {
  type: BeaconMessageType.PermissionRequest
  blockchainIdentifier?: string
  blockchainData?: {
    appMetadata?: AppMetadata
    scopes?: PermissionScope[]
    network?: Network
    networks?: RequestPermissionNetwork[]
  }
}

/** Inbound wrapped Tezos blockchain request (dApp → this client). */
interface InboundBlockchainRequest {
  type: BeaconMessageType.BlockchainRequest
  blockchainIdentifier?: string
  accountId?: string
  blockchainData?: {
    type?: string
    network?: Network | string
    operationDetails?: PartialTezosOperation[]
    signingType?: SigningType
    payload?: string
    sourceAddress?: string
  }
}

type InboundWrappedMessage =
  | InboundPermissionRequest
  | InboundBlockchainRequest
  | { type: unknown }

/**
 * Map a flat legacy (v2-dialect) request onto the inner routing shape.
 * The flat type strings for operation/sign/broadcast/PoE requests are the
 * same wire strings the wrapped `blockchainData.type` uses, so a flat
 * message becomes a BlockchainRequest whose payload discriminator is its
 * own type; a flat permission request lifts its fields into blockchainData.
 */
const flatRequestToInner = (flat: Record<string, unknown>): InboundWrappedMessage => {
  if (flat.type === BeaconMessageType.PermissionRequest) {
    return {
      type: BeaconMessageType.PermissionRequest,
      blockchainData: {
        appMetadata: flat.appMetadata,
        scopes: flat.scopes,
        network: flat.network,
        networks: flat.networks
      }
    } as InboundPermissionRequest
  }

  return {
    type: BeaconMessageType.BlockchainRequest,
    blockchainData: { ...flat, type: flat.type }
  } as InboundBlockchainRequest
}

function getStringBetween(str: string | undefined, startChar: string, endChar: string): string {
  if (!str || !startChar || !endChar) {
    return ''
  }

  const startIndex = str.indexOf(startChar)
  const endIndex = str.indexOf(endChar, startIndex + 1)

  if (startIndex === -1 || endIndex === -1) {
    throw new Error('String not found')
  }

  return str.substring(startIndex + 1, endIndex)
}

export class WalletConnectCommunicationClient extends CommunicationClient {
  protected readonly activeListeners: Map<string, (message: string) => void> = new Map()
  private readonly peerProtocolVersions: Map<string, number | undefined> = new Map()

  protected readonly channelOpeningListeners: Map<
    string,
    (pairingResponse: ExtendedWalletConnectPairingResponse) => void
  > = new Map()

  private static instance: WalletConnectCommunicationClient
  public signClient: Client | undefined
  public storage: WCStorage = new WCStorage()
  private session: SessionTypes.Struct | undefined
  private activeAccountOrPbk: string | undefined
  private activeNetwork: string | undefined
  readonly disconnectionEvents: Set<string> = new Set()
  private pingInterval: NodeJS.Timeout | undefined

  /**
   * this queue stores each active message id
   * [0] newest message
   * [length - 1] oldest message
   */
  private messageIds: string[] = []

  /**
   * Ids of the pending requests that are permission requests, oldest first.
   * Used to answer a failed session proposal with the id of the request that
   * started it, without touching the ids of unrelated pending requests.
   */
  private permissionRequestIds: string[] = []

  /**
   * Topic of the session the dApp's active account is bound to (the account's
   * `senderId`). Set by the dApp before it connects. When defined, only that
   * session is restored; when undefined (nothing stored) the newest session is.
   */
  private preferredSessionTopic: string | undefined
  private refreshPreferredSessionTopic: (() => Promise<string | undefined>) | undefined

  /**
   * Extra networks the dApp asked to include in the next session proposal
   * (set via `setProposalNetworks`, consumed and cleared by `init` when the
   * proposal is built). The preferred `wcOptions.network` always stays in
   * `requiredNamespaces`; these go to `optionalNamespaces` so single-network
   * wallets can safely ignore them.
   */
  private proposalNetworks: NetworkType[] = []

  /**
   * Tracks the last time session extension was attempted (Unix timestamp in seconds)
   * Used to prevent duplicate re-extension attempts that can cause relay conflicts
   */
  private lastExtensionAttempt: number = 0

  constructor(
    private wcOptions: { network: NetworkType; opts: SignClientTypes.Options },
    private isLeader: Function
  ) {
    super()
    this.storage.onMessageHandler = this.onStorageMessageHandler.bind(this)
    this.storage.onErrorHandler = this.onStorageErrorHandler.bind(this)
  }

  static getInstance(
    wcOptions: {
      network: NetworkType
      opts: SignClientTypes.Options
    },
    isLeader: Function
  ): WalletConnectCommunicationClient {
    if (!this.instance) {
      this.instance = new WalletConnectCommunicationClient(wcOptions, isLeader)
    }
    return WalletConnectCommunicationClient.instance
  }

  private getTopicFromSession(session: SessionTypes.Struct): string {
    return session.topic
  }

  public async listenForEncryptedMessage(
    senderPublicKey: string,
    messageCallback: (message: string) => void,
    protocolVersion?: number
  ): Promise<void> {
    if (this.activeListeners.has(senderPublicKey)) {
      return
    }

    this.peerProtocolVersions.set(senderPublicKey, protocolVersion)

    const callbackFunction = async (message: string): Promise<void> => {
      messageCallback(message)
    }

    this.activeListeners.set(senderPublicKey, callbackFunction)
  }

  public async listenForChannelOpening(
    messageCallback: (pairingResponse: ExtendedWalletConnectPairingResponse) => void
  ): Promise<void> {
    const callbackFunction = async (
      pairingResponse: ExtendedWalletConnectPairingResponse
    ): Promise<void> => {
      messageCallback(pairingResponse)
    }
    this.channelOpeningListeners.set('channelOpening', callbackFunction)
  }

  /**
   * WC Sign client doesn't sync between intances, meaning that a dApp signClient instance state may
   * differ from a wallet state
   */
  private async refreshState() {
    await this.closeSignClient()

    const client = (await this.getSignClient())!
    const restoredSession = await this.findSessionToRestore(client)

    if (restoredSession) {
      // Validate session is not stale
      if (await this.isSessionValid(restoredSession)) {
        this.session = restoredSession
        this.updateStorageWallet(this.session)
        this.setDefaultAccountAndNetwork()
      } else {
        logger.warn('Restored session is stale during refresh, cleaning up')
        await this.cleanupStaleSession(restoredSession)
        this.clearState()
      }
    } else {
      this.clearState()
    }
  }

  private clearEvents() {
    this.signClient?.removeAllListeners('session_event')
    this.signClient?.removeAllListeners('session_update')
    this.signClient?.removeAllListeners('session_delete')
    this.signClient?.removeAllListeners('session_expire')
    this.signClient?.removeAllListeners('session_extend')
    this.signClient?.removeAllListeners('proposal_expire')
    this.signClient?.core.pairing.events.removeAllListeners('pairing_delete')
    this.signClient?.core.pairing.events.removeAllListeners('pairing_expire')
  }

  private onStorageMessageHandler(type: string) {
    if (!this.isMobileOS()) {
      return
    }

    logger.debug('onStorageMessageHandler', type)

    if (type === 'RESET') {
      this.clearEvents()
      // no need to invoke `closeSignClinet` as the other tab already closed the connection
      this.signClient = undefined
      this.clearState()
      this.resetPendingIds()

      return
    }

    this.refreshState()
  }

  private onStorageErrorHandler(data: any) {
    logger.error('onStorageError', data)
  }

  async unsubscribeFromEncryptedMessages(): Promise<void> {
    this.activeListeners.clear()
    this.channelOpeningListeners.clear()
    this.peerProtocolVersions.clear()
  }

  async unsubscribeFromEncryptedMessage(_senderPublicKey: string): Promise<void> {
    this.activeListeners.delete(_senderPublicKey)
    this.peerProtocolVersions.delete(_senderPublicKey)
  }

  async closeSignClient() {
    if (!this.signClient) {
      logger.error('No client active')
      return
    }

    await this.signClient.core.relayer.transportClose()
    this.signClient.core.events.removeAllListeners()
    this.signClient.core.relayer.events.removeAllListeners()
    this.signClient.core.heartbeat.stop()
    this.signClient.core.relayer.provider.events.removeAllListeners()
    this.signClient.core.relayer.subscriber.events.removeAllListeners()
    this.signClient.core.relayer.provider.connection.events.removeAllListeners()
    this.clearEvents()

    this.signClient = undefined
  }

  private async ping() {
    const client = await this.getSignClient()

    if (!client || !this.session) {
      logger.error('No session available.')
      return
    }

    client
      .ping({ topic: this.session.topic })
      .then(() => {
        if (this.messageIds.length) {
          this.acknowledgeRequest(this.messageIds[0])
        }
      })
      .catch((error) => {
        logger.error(`ping catch handler: ${error.message}`)
      })
      .then(() => {
        clearInterval(this.pingInterval)
        this.pingInterval = undefined
      })
  }

  private async checkWalletReadiness(_topic: string) {
    if (this.isMobileOS() || this.pingInterval) {
      return
    }

    this.ping()
    this.pingInterval = setInterval(() => {
      this.ping()
    }, 30000)
  }

  /**
   * Networks the dApp wants in the next session proposal. Stored on the
   * instance and consumed by `init` when the proposal is built (the pairing
   * URI is requested lazily, after the dApp's `requestPermissions` call).
   */
  public setProposalNetworks(types: NetworkType[]): void {
    this.proposalNetworks = [...types]
  }

  /**
   * Resolve the id a reply must carry. With an explicit `requestId` the reply
   * belongs to that request: its entry is removed from the pending list and
   * returned, whatever order the wallet answers in. Without one (pairing
   * flows that are not tied to a single request) the oldest pending id is used.
   */
  private takeMessageId(requestId?: string): string {
    if (requestId === undefined) {
      return this.messageIds.pop() ?? ''
    }

    this.releaseMessageId(requestId)

    return requestId
  }

  /**
   * Remove a request id from the pending list. Returns true when the id was
   * still pending, i.e. no reply has been sent for it yet.
   */
  private releaseMessageId(requestId: string): boolean {
    const permissionIndex = this.permissionRequestIds.indexOf(requestId)
    if (permissionIndex !== -1) {
      this.permissionRequestIds.splice(permissionIndex, 1)
    }

    const index = this.messageIds.indexOf(requestId)
    if (index === -1) {
      return false
    }
    this.messageIds.splice(index, 1)

    return true
  }

  private resetPendingIds() {
    this.messageIds = []
    this.permissionRequestIds = []
  }

  /**
   * Answer a request that failed before it reached the wallet. Replies at most
   * once per id: when the id is no longer pending, a reply was already sent.
   */
  private async rejectPendingRequest(requestId: string | undefined, error: unknown) {
    if (requestId === undefined || !this.releaseMessageId(requestId)) {
      return
    }

    const topic = this.session?.topic ?? this.preferredSessionTopic
    if (topic === undefined) {
      logger.warn('rejectPendingRequest', `Cannot reply to request ${requestId}: no session`)

      return
    }

    const { errorType, errorData, errorCode } = mapWCErrorToBeaconError(
      error instanceof Error ? error : new Error(String(error))
    )

    await this.notifyListenersWithError(
      topic,
      requestId,
      errorType,
      typeof errorData === 'object' ? { ...(errorData as object), errorCode } : { errorCode }
    )
  }

  /**
   * Choose the stored session to restore. With a preferred topic (the dApp's
   * active account) only that session qualifies; an unrelated live session is
   * never adopted. Without one, the newest session is used.
   */
  private async findSessionToRestore(client: Client): Promise<SessionTypes.Struct | undefined> {
    // The stored account may point to a newer session than the topic we were
    // given (another tab re-paired the same address): re-read it first.
    if (this.refreshPreferredSessionTopic) {
      try {
        const current = await this.refreshPreferredSessionTopic()
        if (current !== undefined) {
          this.preferredSessionTopic = current
        }
      } catch (error) {
        logger.warn('findSessionToRestore', 'could not re-read the stored session topic', error)
      }
    }

    const keys = client.session.keys

    if (this.preferredSessionTopic !== undefined) {
      if (!keys.includes(this.preferredSessionTopic)) {
        logger.warn(
          'findSessionToRestore',
          `Stored WalletConnect session ${this.preferredSessionTopic} not found; a new pairing is needed`
        )

        return undefined
      }

      return client.session.get(this.preferredSessionTopic)
    }

    return keys.length > 0 ? client.session.get(keys[keys.length - 1]) : undefined
  }

  /** Bind session restore to the session of the dApp's active account. */
  public setPreferredSessionTopic(
    topic: string | undefined,
    refresh?: () => Promise<string | undefined>
  ): void {
    this.preferredSessionTopic = topic
    this.refreshPreferredSessionTopic = refresh
  }

  /** Is a session event about the session this client holds or is restoring? */
  private isEventForCurrentSession(topic: string): boolean {
    if (this.session) {
      return topic === this.session.topic
    }

    // Before the restore completes there is no active session: events for the
    // session being restored must still be seen.
    return this.preferredSessionTopic === undefined || topic === this.preferredSessionTopic
  }

  async sendMessage(_message: string, _peer?: any): Promise<void> {
    const serializer = new Serializer()
    const candidate = (await serializer.deserialize(_message)) as
      | { id?: string; version?: string; message?: InboundWrappedMessage }
      | undefined

    if (!candidate) {
      return
    }

    if (typeof candidate.id !== 'string') {
      logger.warn('sendMessage', 'Dropping message without an id')

      return
    }

    // Negotiated wire: WC peers carry no beacon version, so the dApp serves
    // them the flat legacy dialect. Accept both shapes — a wrapped envelope
    // (generic API or future negotiation) is unwrapped; a flat message maps
    // its top-level fields onto the same inner-shape routing below.
    const inner: InboundWrappedMessage =
      unwrapBeaconMessage<InboundWrappedMessage>(candidate) ?? flatRequestToInner(candidate)

    // The dApp keys its openRequests on the envelope id (wrapper id for
    // wrapped requests, message id for flat ones).
    this.messageIds.unshift(candidate.id)

    // A request that fails before it reaches the wallet is answered with an
    // error carrying its own id (a no-op when a reply was already sent).
    const onFailure = (label: string) => async (error: Error) => {
      logger.error(`${label} failed: ${error?.message}`)
      try {
        await this.rejectPendingRequest(candidate.id, error)
      } catch (replyError: unknown) {
        logger.error(
          `${label}: could not reply: ${replyError instanceof Error ? replyError.message : String(replyError)}`
        )
      }
    }

    switch (inner.type) {
      case BeaconMessageType.PermissionRequest:
        this.permissionRequestIds.push(candidate.id)
        this.requestPermissions(
          (inner as InboundPermissionRequest).blockchainData,
          candidate.id
        ).catch(onFailure('requestPermissions'))
        break
      case BeaconMessageType.BlockchainRequest: {
        const payload = (inner as InboundBlockchainRequest).blockchainData
        switch (payload?.type) {
          case 'operation_request':
            this.sendOperations(
              {
                operationDetails: payload.operationDetails ?? [],
                network: payload.network,
                sourceAddress: payload.sourceAddress
              },
              candidate.id
            ).catch(onFailure('sendOperations'))
            break
          case 'sign_payload_request':
            this.signPayload(
              {
                signingType: payload.signingType ?? SigningType.RAW,
                payload: payload.payload ?? '',
                sourceAddress: payload.sourceAddress
              },
              candidate.id
            ).catch(onFailure('signPayload'))
            break
          default: {
            // broadcast / proof-of-event payloads have no WalletConnect RPC.
            // Reply with a wrapped Error instead of dropping silently.
            this.takeMessageId(candidate.id)
            const topic = this.session?.topic
            if (topic === undefined) {
              logger.warn(
                'sendMessage',
                `Cannot reply to unsupported "${String(payload?.type)}" request: no session`
              )

              return
            }
            await this.notifyListenersWithError(
              topic,
              candidate.id,
              BeaconErrorType.UNKNOWN_ERROR,
              undefined,
              `The "${String(payload?.type)}" request is not supported over WalletConnect`
            )
          }
        }
        break
      }
      default:
        this.takeMessageId(candidate.id)
        logger.debug('sendMessage', `No WalletConnect route for message type "${String(inner.type)}"`)
    }
  }

  private async fetchAccounts(topic: string, chainId: string) {
    const signClient = await this.getSignClient()
    if (!signClient) {
      return
    }
    return signClient.request<
      [
        {
          algo: 'ed25519'
          address: string
          pubkey: string
        }
      ]
    >({
      topic: topic,
      chainId: chainId,
      request: {
        method: PermissionScopeMethods.GET_ACCOUNTS,
        params: {}
      }
    })
  }

  /**
   * Resolve the multi-network accounts fanout for a session: one entry per
   * distinct chain of the session's `tezos` namespace accounts, keyed by the
   * genesis CAIP-2 chain id. Chains whose name has no static genesis mapping
   * or whose public key cannot be resolved are dropped with a warning; the
   * permission only fails when NO chain resolves.
   */
  private async resolveAccountsFanout(
    session: SessionTypes.Struct
  ): Promise<Record<string, { address: string; publicKey: string }>> {
    // Group by chain name, first account segment per chain. The WC wire uses
    // network NAMES ('tezos:mainnet:tz1…'); the genesis-id mapping applies
    // only here, at the beacon⇄WC boundary.
    const byChain = new Map<string, string>()
    for (const account of this.getTezosNamespace(session.namespaces).accounts) {
      const [namespace, chainName, addressOrPbk] = account.split(':', 3)
      if (namespace !== TEZOS_PLACEHOLDER || !chainName || !addressOrPbk) {
        continue
      }
      if (!byChain.has(chainName)) {
        byChain.set(chainName, addressOrPbk)
      }
    }

    const fanout: Record<string, { address: string; publicKey: string }> = {}
    // (b) and (c) pair an address with a key from different sources, so both
    // are checked below: the key must hash to the namespace address.
    const pending: {
      chainName: string
      chainId: string
      address: string
      publicKey?: string
    }[] = []

    for (const [chainName, addressOrPbk] of byChain) {
      const chainId = tezosCaip2FromNetworkType(chainName as NetworkType)
      if (chainId === undefined) {
        logger.warn(
          'resolveAccountsFanout',
          `No static genesis mapping for WalletConnect chain "${chainName}"; dropping it from the permission fanout`
        )
        continue
      }

      if (isPublicKeySC(addressOrPbk)) {
        // (a) The account segment already is a public key.
        fanout[chainId] = {
          address: await getAddressFromPublicKey(addressOrPbk),
          publicKey: addressOrPbk
        }
      } else if (
        session.sessionProperties?.pubkey &&
        session.sessionProperties?.algo &&
        session.sessionProperties?.address === addressOrPbk
      ) {
        // (b) sessionProperties fast path (covers the one matching account).
        logger.log(
          '[resolveAccountsFanout]: Have pubkey in sessionProperties, skipping "get_accounts" call',
          session.sessionProperties
        )
        pending.push({
          chainName,
          chainId,
          address: addressOrPbk,
          publicKey: session.sessionProperties.pubkey
        })
      } else {
        // (c) Ask the wallet, per remaining chain, in parallel below.
        pending.push({ chainName, chainId, address: addressOrPbk })
      }
    }

    await Promise.all(
      pending.map(async ({ chainName, chainId, address, publicKey: knownKey }) => {
        try {
          let publicKey = knownKey
          if (!publicKey) {
            const chain = `${TEZOS_PLACEHOLDER}:${chainName}`
            const result = await this.fetchAccounts(session.topic, chain)
            // Only accept the account the session namespace lists for this chain.
            const entry = result?.find((account) => account.address === address)

            if (!entry) {
              throw new Error('No account shared by wallet')
            }
            if (!entry.pubkey) {
              throw new Error('Public Key in `tezos_getAccounts` is empty!')
            }
            publicKey = entry.pubkey
          }

          // An unreadable key throws here and is dropped like any other failure.
          if ((await getAddressFromPublicKey(publicKey)) !== address) {
            throw new Error('Public key does not match the session account')
          }

          fanout[chainId] = { address, publicKey }
        } catch (error: unknown) {
          logger.warn(
            'resolveAccountsFanout',
            `Failed to resolve an account for chain "${chainName}"; dropping it from the permission fanout`,
            error instanceof Error ? error.message : error
          )
        }
      })
    )

    if (Object.keys(fanout).length === 0) {
      throw new Error('No account shared by wallet')
    }

    return fanout
  }

  private async notifyListenersWithPermissionResponse(
    session: SessionTypes.Struct,
    scopes: PermissionScope[] = [PermissionScope.SIGN, PermissionScope.OPERATION_REQUEST],
    sessionEventId?: string,
    requestId?: string
  ) {
    const accounts = await this.resolveAccountsFanout(session)

    // Top-level publicKey/address/network echo the preferred chain's entry
    // (legacy single-account consumers), falling back to the first resolved
    // chain when the preferred network is not part of the session.
    const preferredChainId = tezosCaip2FromNetworkType(this.wcOptions.network)
    const topChainId =
      preferredChainId !== undefined && accounts[preferredChainId] !== undefined
        ? preferredChainId
        : Object.keys(accounts)[0]
    const topAccount = accounts[topChainId]

    const message: WrappedTezosPermissionResponse = {
      blockchainIdentifier: TEZOS_PLACEHOLDER,
      type: BeaconMessageType.PermissionResponse,
      blockchainData: {
        appMetadata: {
          senderId: this.getTopicFromSession(session),
          name: session.peer.metadata.name,
          icon: session.peer.metadata.icons[0]
        },
        scopes,
        publicKey: topAccount.publicKey,
        address: topAccount.address,
        network: networkFromTezosCaip2(topChainId),
        accounts,
        walletType: 'implicit'
      }
    }

    await this.notifyListeners(
      this.getTopicFromSession(session),
      sessionEventId ?? this.takeMessageId(requestId),
      message
    )
  }

  public async requestPermissions(
    request?: {
      appMetadata?: AppMetadata
      scopes?: PermissionScope[]
      network?: Network
      networks?: RequestPermissionNetwork[]
    },
    requestId?: string
  ) {
    logger.log('#### Requesting permissions')

    if (!this.getPermittedMethods().includes(PermissionScopeMethods.GET_ACCOUNTS)) {
      throw new MissingRequiredScope(PermissionScopeMethods.GET_ACCOUNTS)
    }

    if (this.activeAccountOrPbk) {
      try {
        await this.openSession(requestId)
      } catch (error: any) {
        logger.error(error.message)
        await this.rejectPendingRequest(requestId, error)
        return
      }
    }

    this.setDefaultAccountAndNetwork()
    await this.notifyListenersWithPermissionResponse(
      this.getSession(),
      request?.scopes,
      undefined,
      requestId
    )
  }

  /**
   * Map a request's network to the WalletConnect chain NAME used as the RPC
   * `chainId` suffix. CAIP-2 strings (v4 envelopes) map through the static
   * genesis table; `Network` objects prefer their CAIP-2 `chainId` (fanout
   * accounts carry `type: 'custom'`) and fall back to their `.type` name; an
   * absent network falls back to the active network.
   */
  private resolveRequestNetworkName(network: Network | string | undefined): string {
    if (typeof network === 'string') {
      const mapped = networkTypeFromTezosCaip2(network)
      if (mapped !== undefined) {
        return mapped
      }
      logger.warn(
        'resolveRequestNetworkName',
        `No static network mapping for chain id "${network}"; falling back to the active network`
      )

      return this.getActiveNetwork()
    }

    if (network !== undefined) {
      const mapped =
        network.chainId !== undefined ? networkTypeFromTezosCaip2(network.chainId) : undefined

      return mapped ?? network.type
    }

    return this.getActiveNetwork()
  }

  /**
   * @description Once the session is establish, send payload to be approved and signed by the wallet.
   * @error MissingRequiredScope is thrown if permission to sign payload was not granted
   */
  public async signPayload(
    signPayloadRequest: {
      signingType: SigningType
      payload: string
      sourceAddress?: string
      network?: Network | string
    },
    requestId?: string
  ) {
    const signClient = await this.getSignClient()

    if (!signClient) {
      await this.rejectPendingRequest(requestId, new Error('Failed to connect to the relayer.'))
      return
    }

    const session = this.getSession()
    if (!this.getPermittedMethods().includes(PermissionScopeMethods.SIGN)) {
      throw new MissingRequiredScope(PermissionScopeMethods.SIGN)
    }

    // Extend session if needed before making request
    await this.checkAndExtendSession()

    const network = this.resolveRequestNetworkName(signPayloadRequest.network)
    const account = await this.getAccountOrPK()
    this.validateNetworkAndAccount(network, account)

    this.checkWalletReadiness(this.getTopicFromSession(session))

    signClient
      .request<{ signature: string }>({
        topic: session.topic,
        chainId: `${TEZOS_PLACEHOLDER}:${network}`,
        request: {
          method: PermissionScopeMethods.SIGN,
          params: {
            account: isPublicKeySC(account) ? await getAddressFromPublicKey(account) : account,
            payload: signPayloadRequest.payload
          }
        }
      })
      .then(async (response) => {
        await this.notifyListeners(
          this.getTopicFromSession(session),
          this.takeMessageId(requestId),
          {
            blockchainIdentifier: TEZOS_PLACEHOLDER,
            type: BeaconMessageType.BlockchainResponse,
            blockchainData: {
              type: 'sign_payload_response',
              signingType: signPayloadRequest.signingType,
              signature: response?.signature
            }
          }
        )
        if (this.session && this.messageIds.length) {
          this.checkWalletReadiness(this.getTopicFromSession(session))
        }
      })
      .catch(async (error: Error) => {
        const { errorType, errorData, errorCode } = mapWCErrorToBeaconError(error)

        await this.notifyListenersWithError(
          this.getTopicFromSession(session),
          this.takeMessageId(requestId),
          errorType,
          typeof errorData === 'object' ? { ...(errorData as object), errorCode } : { errorCode }
        )
        if (this.session && this.messageIds.length) {
          this.checkWalletReadiness(this.getTopicFromSession(session))
        }
      })
  }

  /**
   * @description Once the session is established, send Tezos operations to be approved, signed and inject by the wallet.
   * @error MissingRequiredScope is thrown if permission to send operation was not granted
   */
  public async sendOperations(
    operationRequest: {
      operationDetails: PartialTezosOperation[]
      network?: Network | string
      sourceAddress?: string
    },
    requestId?: string
  ) {
    const signClient = await this.getSignClient()

    if (!signClient) {
      await this.rejectPendingRequest(requestId, new Error('Failed to connect to the relayer.'))
      return
    }

    const session = this.getSession()

    if (!this.getPermittedMethods().includes(PermissionScopeMethods.OPERATION_REQUEST)) {
      throw new MissingRequiredScope(PermissionScopeMethods.OPERATION_REQUEST)
    }

    // Extend session if needed before making request
    await this.checkAndExtendSession()

    const network = this.resolveRequestNetworkName(operationRequest.network)
    const account = await this.getAccountOrPK()
    this.validateNetworkAndAccount(network, account)
    this.checkWalletReadiness(this.getTopicFromSession(session))

    signClient
      .request<{
        // The `operationHash` field should be provided to specify the operation hash,
        // while the `transactionHash` and `hash` fields are supported for backwards compatibility.
        operationHash?: string
        transactionHash?: string
        hash?: string
      }>({
        topic: session.topic,
        chainId: `${TEZOS_PLACEHOLDER}:${network}`,
        request: {
          method: PermissionScopeMethods.OPERATION_REQUEST,
          params: {
            account: isPublicKeySC(account) ? await getAddressFromPublicKey(account) : account,
            operations: operationRequest.operationDetails
          }
        }
      })
      .then(async (response) => {
        await this.notifyListeners(
          this.getTopicFromSession(session),
          this.takeMessageId(requestId),
          {
            blockchainIdentifier: TEZOS_PLACEHOLDER,
            type: BeaconMessageType.BlockchainResponse,
            blockchainData: {
              type: 'operation_response',
              transactionHash:
                response.operationHash ?? response.transactionHash ?? response.hash ?? ''
            }
          }
        )

        if (this.session && this.messageIds.length) {
          this.checkWalletReadiness(this.getTopicFromSession(session))
        }
      })
      .catch(async (error: Error) => {
        const { errorType, errorData, errorCode } = mapWCErrorToBeaconError(error)

        await this.notifyListenersWithError(
          this.getTopicFromSession(session),
          this.takeMessageId(requestId),
          errorType,
          typeof errorData === 'object' ? { ...(errorData as object), errorCode } : { errorCode }
        )

        if (this.session && this.messageIds.length) {
          this.checkWalletReadiness(this.getTopicFromSession(session))
        }
      })
  }

  private isMobileSesion(session: SessionTypes.Struct): boolean {
    const redirect = session.peer.metadata.redirect
    return (
      !!redirect &&
      !!redirect.native &&
      !redirect.native.includes('http') &&
      !redirect.native.includes('ws')
    )
  }
  /**
   * Function used to fix appSwitching with web wallets when pairing through 'Other wallet flow'
   * @param session the newly created session
   */
  private updateStorageWallet(session: SessionTypes.Struct): void {
    const selectedWallet = JSON.parse(localStorage.getItem(StorageKey.LAST_SELECTED_WALLET) ?? '{}')

    if (!selectedWallet.key) {
      return
    }

    if (this.isMobileSesion(session)) {
      selectedWallet.type = 'mobile'
    } else {
      selectedWallet.type = 'web'
    }

    localStorage.setItem(StorageKey.LAST_SELECTED_WALLET, JSON.stringify(selectedWallet))
  }

  public async init(
    forceNewConnection: boolean = false,
    permissionRequestId?: string
  ): Promise<{ uri: string; topic: string } | undefined> {
    logger.warn('init')
    this.disconnectionEvents.size && this.disconnectionEvents.clear()

    if (forceNewConnection) {
      await this.closePairings()
    }

    const signClient = await this.getSignClient()

    if (!signClient) {
      throw new Error('Failed to connect to the relayer.')
    }

    const restoredSession = await this.findSessionToRestore(signClient)

    if (restoredSession) {
      // Validate session is not stale
      if (await this.isSessionValid(restoredSession)) {
        this.session = restoredSession
        this.updateStorageWallet(this.session)
        this.setDefaultAccountAndNetwork()

        // Check if session needs extension (within 24 hours of expiry)
        await this.checkAndExtendSession()

        return undefined
      } else {
        logger.warn('Restored session is stale, cleaning up and creating new connection')
        await this.cleanupStaleSession(restoredSession)
        // Fall through to create new connection below
      }
    }

    logger.warn('before create')

    // Consume the networks the dApp asked for (setProposalNetworks). The
    // preferred network stays alone in requiredNamespaces (unchanged for
    // deployed single-network wallets); extras go to optionalNamespaces so
    // wallets that ignore optionals (e.g. Kukai) keep pairing. Networks
    // without a static genesis mapping could never be keyed in the fanout,
    // so they are excluded from the proposal.
    const requestedNetworks = this.proposalNetworks
    this.proposalNetworks = []
    const extraNetworks: NetworkType[] = []
    for (const networkType of requestedNetworks) {
      if (networkType === this.wcOptions.network || extraNetworks.includes(networkType)) {
        continue
      }
      if (tezosCaip2FromNetworkType(networkType) === undefined) {
        logger.warn(
          'init',
          `Network "${networkType}" has no static genesis mapping; excluding it from the WalletConnect proposal`
        )
        continue
      }
      extraNetworks.push(networkType)
    }

    const permissionScopeParams: PermissionScopeParam = {
      networks: [this.wcOptions.network],
      events: [],
      methods: [
        PermissionScopeMethods.GET_ACCOUNTS,
        PermissionScopeMethods.OPERATION_REQUEST,
        PermissionScopeMethods.SIGN
      ]
    }
    const optionalPermissionScopeParams: PermissionScopeParam = {
      networks: [this.wcOptions.network, ...extraNetworks],
      events: [PermissionScopeEvents.REQUEST_ACKNOWLEDGED],
      methods: []
    }

    const connectParams = {
      requiredNamespaces: {
        [TEZOS_PLACEHOLDER]: this.permissionScopeParamsToNamespaces(permissionScopeParams)
      },
      optionalNamespaces: {
        [TEZOS_PLACEHOLDER]: this.permissionScopeParamsToNamespaces(optionalPermissionScopeParams)
      },
      sessionProperties: {
        [BEACON_SDK_VERSION]: SDK_VERSION
      }
    }

    const { uri, approval }: { uri: string; approval: () => Promise<SessionTypes.Struct> } =
      await Promise.race([
        signClient.connect(connectParams),
        new Promise<any>((_, reject) =>
          setTimeout(() => reject(new Error('The connection timed out.')), 60000)
        )
      ]).catch((error) => {
        logger.error(`Init error: ${error.message}`)
        localStorage && localStorage.setItem(StorageKey.WC_INIT_ERROR, error.message)
        throw new Error(error.message)
      })

    // Extract topic from uri. Format is wc:topic@2...
    const topic = getStringBetween(uri, ':', '@')

    if (!topic) {
      return
    }

    let hasResponse = false

    signClient.core.pairing
      .ping({ topic })
      .then(async () => {
        if (!hasResponse) {
          // Only show "waiting for acknowledge" message if pong arrives before response
          const fun = this.eventHandlers.get(ClientEvents.WC_ACK_NOTIFICATION)
          fun && fun('pending')
        }
      })
      .catch((err) => {
        console.error('--------', err)
      })

    approval()
      .then((session) => {
        logger.debug('session open')

        hasResponse = true

        this.updateStorageWallet(session)

        const remoteMetadata = session.peer.metadata as Record<string, any>
        const rawProtocolVersion =
          remoteMetadata?.protocolVersion ?? remoteMetadata?.extensions?.protocolVersion
        const remoteProtocolVersion = Number(rawProtocolVersion)
        const resolvedProtocolVersion = Number.isFinite(remoteProtocolVersion)
          ? remoteProtocolVersion
          : undefined

        // WC has no beacon-level version handshake, so the peer version is
        // unknown — do not fabricate one. Version gates treat undefined as
        // allowed-through and version-gated routing stays on the legacy path.
        const pairingResponse: ExtendedWalletConnectPairingResponse =
          new ExtendedWalletConnectPairingResponse(
            session.topic,
            session.peer.metadata.name,
            session.peer.publicKey,
            undefined,
            session.topic,
            session.peer.metadata.name,
            resolvedProtocolVersion
          )

        if (resolvedProtocolVersion !== undefined) {
          this.peerProtocolVersions.set(session.peer.publicKey, resolvedProtocolVersion)
        }

        this.channelOpeningListeners.forEach((listener) => {
          listener(pairingResponse)
        })

        if (session?.controller !== this.session?.controller) {
          logger.debug('Controller doesnt match, closing active session', [session.pairingTopic])
          this.activeAccountOrPbk && this.closeActiveSession(this.activeAccountOrPbk, false)
          this.session = undefined // close the previous session
        }

        // We need this check in the event the user aborts the sync process on the wallet side
        // but there is already a connection set
        this.session = this.session ?? session
        logger.debug('Session is now', [session.pairingTopic])

        this.validateReceivedNamespace(permissionScopeParams, this.session.namespaces)
      })
      .catch(async (error: any) => {
        hasResponse = true
        if (
          !error.message ||
          !error.message.length ||
          error.message.toLowerCase().includes('expir')
        ) {
          const fun = this.eventHandlers.get(ClientEvents.CLOSE_ALERT)
          fun && fun(TransportType.WALLETCONNECT)
          return
        }

        logger.error('Error happened!', [error.message])

        if (this.activeListeners.size === 0) {
          logger.debug('No active listeners', [])
          const fun = this.eventHandlers.get(ClientEvents.WC_ACK_NOTIFICATION)
          fun && fun('error')
        } else {
          const _pairingTopic = topic ?? signClient.core.pairing.getPairings()[0]?.topic
          logger.debug('New pairing topic?', [])

          const { errorType, errorData, errorCode } = mapWCErrorToBeaconError(error)

          // Answer the permission request that started this proposal; never an
          // unrelated pending request.
          const proposalRequestId =
            permissionRequestId ?? this.permissionRequestIds[this.permissionRequestIds.length - 1]

          if (proposalRequestId === undefined) {
            logger.warn('init', 'No pending permission request to answer')
          } else {
            this.takeMessageId(proposalRequestId)
            await this.notifyListenersWithError(
              _pairingTopic,
              proposalRequestId,
              errorType,
              typeof errorData === 'object' ? { ...(errorData as object), errorCode } : { errorCode }
            )
          }
        }
      })
      .then(async () => {
        const isLeader = await this.isLeader()
        if (!isLeader && !this.isMobileOS()) {
          await this.closeSignClient()
          this.clearState()
        }
      })

    logger.warn('return uri and topic')

    return { uri: uri ?? '', topic: topic }
  }

  public async close() {
    await this.closePairings()
    this.unsubscribeFromEncryptedMessages()
    this.resetPendingIds()
  }

  private subscribeToSessionEvents(signClient: Client): void {
    // JWT validation error
    const baseHandler = (signClient.core.relayer as any).onProviderErrorHandler
    const handler = async (event: Error) => {
      logger.error('subscribeToSessionEvents', event)

      if (event.message?.includes('JWT validation error')) {
        const fun = this.eventHandlers.get(ClientEvents.ON_RELAYER_ERROR)
        fun && fun(TransportType.WALLETCONNECT)
      }

      await this.close()
      this.clearState()
      ;(signClient.core.relayer as any).onProviderErrorHandler = baseHandler
    }

    ;(signClient.core.relayer as any).onProviderErrorHandler = handler

    signClient.on('session_event', (event) => {
      if (
        event.params.event.name === PermissionScopeEvents.REQUEST_ACKNOWLEDGED &&
        this.messageIds.length
      ) {
        this.acknowledgeRequest(this.messageIds[0])
      }
    })

    signClient.on('session_update', (event) => {
      // Only the session this client is bound to may change its account.
      if (!this.session || event.topic !== this.session.topic) {
        logger.warn('session_update', 'ignoring update for a session that is not active')

        return
      }

      const session = signClient.session.get(event.topic)

      if (!session) {
        logger.warn('session_update', 'topic does not exist')
        return
      }

      this.session = session

      this.updateActiveAccount(this.getTezosNamespace(event.params.namespaces).accounts, session)
    })

    signClient.on('session_delete', (event) => {
      if (!this.isEventForCurrentSession(event.topic)) {
        logger.debug('session_delete', 'ignoring event for a session that is not active')

        return
      }
      this.disconnectionEvents.add('session_delete')
      this.disconnect(signClient, { type: 'session', topic: event.topic })
    })

    signClient.on('session_expire', (event) => {
      if (!this.isEventForCurrentSession(event.topic)) {
        logger.debug('session_expire', 'ignoring event for a session that is not active')

        return
      }
      this.disconnectionEvents.add('session_expire')
      this.disconnect(signClient, { type: 'session', topic: event.topic })
    })
    signClient.core.pairing.events.on('pairing_delete', (event) => {
      logger.debug('Pairing deleted', { topic: event.topic })
      // Don't disconnect session - pairings can be deleted while sessions remain active
      // Sessions communicate directly through the relay after initial pairing
    })
    signClient.core.pairing.events.on('pairing_expire', (event) => {
      logger.debug('Pairing expired', { topic: event.topic })
      // Don't disconnect session - pairings expire, but sessions can outlive them. Only disconnect on session_expire/session_delete
    })

    signClient.on('proposal_expire', (event) => {
      logger.debug('Session proposal expired', event.id)
    })

    signClient.on('session_extend', (event) => {
      logger.debug('Session extended', event.topic)
      // Session was extended by 7 days
      // Update our session reference if it matches
      if (this.session && this.session.topic === event.topic) {
        const updatedSession = signClient.session.get(event.topic)
        if (updatedSession) {
          this.session = updatedSession
          logger.log('Active session extended, new expiry:', new Date(updatedSession.expiry * 1000))
        }
      }
    })
  }

  private async acknowledgeRequest(id: string) {
    const session = this.getSession()

    await this.notifyListeners(this.getTopicFromSession(session), id, {
      type: BeaconMessageType.Acknowledge
    })
  }

  private async updateActiveAccount(accounts: string[], session: SessionTypes.Struct) {
    try {
      if (accounts.length) {
        const [_namespace, chainId, addressOrPbk] = accounts[0].split(':', 3)
        const session = this.getSession()
        let publicKey: string | undefined

        if (!isPublicKeySC(addressOrPbk)) {
          const token = accounts[1] ? accounts[1].split(':', 3)[2] : ''
          if (isPublicKeySC(token)) {
            publicKey = token
          } else {
            const result = await this.fetchAccounts(
              session.topic,
              `${TEZOS_PLACEHOLDER}:${chainId}`
            )
            publicKey = result?.find(({ address: _address }) => addressOrPbk === _address)?.pubkey
          }
        } else {
          publicKey = addressOrPbk
        }

        if (!publicKey) {
          throw new Error('Public key for the new account not provided')
        }
        // Same rule as the permission fanout: the key must hash to the account.
        const address = await getAddressFromPublicKey(publicKey)
        if (!isPublicKeySC(addressOrPbk) && address !== addressOrPbk) {
          throw new Error('Public key does not match the new account')
        }

        // Map the WC chain NAME to its genesis CAIP-2 network so the account
        // identifier derived by the dApp matches the fanout-created accounts.
        const caip2ChainId = tezosCaip2FromNetworkType(chainId as NetworkType)
        if (caip2ChainId === undefined) {
          logger.warn(
            'updateActiveAccount',
            `No static genesis mapping for WalletConnect chain "${chainId}"; skipping change-account notification`
          )

          return
        }

        // The session may have been closed or replaced during the checks above.
        if (this.session?.topic !== session.topic) {
          return
        }

        // Switch only once the account is accepted, so a refused update leaves
        // the transport on the same account as the dApp.
        this.activeNetwork = chainId
        this.activeAccountOrPbk = addressOrPbk

        await this.notifyListeners(this.getTopicFromSession(session), await generateGUID(), {
          blockchainIdentifier: TEZOS_PLACEHOLDER,
          type: BeaconMessageType.ChangeAccountRequest,
          blockchainData: {
            appMetadata: {
              senderId: this.getTopicFromSession(session),
              name: session.peer.metadata.name,
              icon: session.peer.metadata.icons[0]
            },
            scopes: [PermissionScope.SIGN, PermissionScope.OPERATION_REQUEST],
            publicKey,
            address,
            network: networkFromTezosCaip2(caip2ChainId),
            walletType: 'implicit'
          }
        })
      } else {
        await this.notifyListenersWithPermissionResponse(session, undefined, 'session_update')
      }
    } catch (error: unknown) {
      logger.warn('updateActiveAccount', error instanceof Error ? error.message : String(error))
    }
  }

  private async disconnect(signClient: Client, trigger: { type: 'session'; topic: string }) {
    const session = await this.onSessionClosed(signClient, trigger.topic)

    if (!this.activeAccountOrPbk) {
      const fun = this.eventHandlers.get(ClientEvents.RESET_STATE)
      fun && fun(TransportType.WALLETCONNECT)
    }

    if (!session) {
      return
    }

    await this.notifyListeners(this.getTopicFromSession(session), await generateGUID(), {
      type: BeaconMessageType.Disconnect
    })
    this.clearState()
  }

  private async onSessionClosed(
    signClient: Client,
    sessionTopic: string
  ): Promise<SessionTypes.Struct | undefined> {
    if (!this.session || this.session.topic !== sessionTopic) {
      return undefined
    }

    try {
      // todo close the matching session and not just the first one
      if (!this.session.pairingTopic) {
        await signClient.core.pairing.disconnect({
          topic: signClient.core.pairing.getPairings()[0]?.topic
        })
      } else {
        await signClient.core.pairing.disconnect({ topic: this.session.pairingTopic })
      }
    } catch (error: any) {
      // If the pairing was already closed, `disconnect` will throw an error.
      logger.warn(error.message)
    }

    return this.session
  }

  public async getPairingRequestInfo(): Promise<ExtendedWalletConnectPairingRequest> {
    let _uri = '',
      _topic = ''
    try {
      logger.warn('getPairingRequestInfo')
      const { uri, topic } = (await this.init(true)) ?? { uri: '', topic: '' }
      _uri = uri
      _topic = topic
    } catch (error: any) {
      console.warn(error.message)
    }

    return new ExtendedWalletConnectPairingRequest(
      _topic,
      'WalletConnect',
      await generateGUID(),
      BEACON_VERSION,
      await generateGUID(),
      _uri,
      getPreferredMessageProtocolVersion()
    )
  }

  private async closePairings() {
    if (!this.signClient) {
      return
    }

    await this.closeSessions()
    const signClient = (await this.getSignClient())!

    const pairings = signClient.pairing.getAll() ?? []
    pairings.length &&
      (await Promise.allSettled(
        pairings.map((pairing) =>
          signClient.disconnect({
            topic: pairing.topic,
            reason: {
              code: 0, // TODO: Use constants
              message: 'Force new connection'
            }
          })
        )
      ))
    await this.closeSignClient()
    this.isMobileOS() && (await this.storage.resetState())
    this.isMobileOS() && this.storage.notify('RESET')
  }

  private async closeSessions() {
    if (!this.signClient) {
      return
    }

    const signClient = (await this.getSignClient())!

    const sessions = signClient.session.getAll() ?? []
    sessions.length &&
      (await Promise.allSettled(
        sessions.map((session) =>
          signClient.disconnect({
            topic: (session as any).topic,
            reason: {
              code: 0, // TODO: Use constants
              message: 'Force new connection'
            }
          })
        )
      ))

    this.clearState()
  }

  private async openSession(requestId?: string): Promise<SessionTypes.Struct> {
    const signClient = (await this.getSignClient())!
    const pairingTopic = signClient.core.pairing.getPairings()[0]?.topic

    logger.debug('Starting open session with', [pairingTopic])

    if (!signClient) {
      throw new Error('Transport error.')
    }

    const permissionScopeParams: PermissionScopeParam = {
      networks: [this.wcOptions.network],
      events: [],
      methods: [
        PermissionScopeMethods.GET_ACCOUNTS,
        PermissionScopeMethods.OPERATION_REQUEST,
        PermissionScopeMethods.SIGN
      ]
    }
    const optionalPermissionScopeParams: PermissionScopeParam = {
      networks: [this.wcOptions.network],
      events: [PermissionScopeEvents.REQUEST_ACKNOWLEDGED],
      methods: []
    }

    const connectParams = {
      requiredNamespaces: {
        [TEZOS_PLACEHOLDER]: this.permissionScopeParamsToNamespaces(permissionScopeParams)
      },
      optionalNamespaces: {
        [TEZOS_PLACEHOLDER]: this.permissionScopeParamsToNamespaces(optionalPermissionScopeParams)
      },
      sessionProperties: {
        [BEACON_SDK_VERSION]: SDK_VERSION
      },
      pairingTopic
    }

    logger.debug('Checking wallet readiness', [pairingTopic])

    this.checkWalletReadiness(pairingTopic)

    try {
      logger.debug('connect', [pairingTopic])
      const { approval }: { approval: () => Promise<SessionTypes.Struct> } = await Promise.race([
        signClient.connect(connectParams),
        new Promise<any>((_, reject) =>
          setTimeout(() => reject(new Error('The connection timed out.')), 60000)
        )
      ])
      logger.debug('before await approal', [pairingTopic])
      const session = await approval()
      logger.debug('after await approal, have session', [pairingTopic])
      // if I have successfully opened a session and I already have one opened
      if (session?.controller !== this.session?.controller) {
        logger.debug('Controller doesnt match, closing active session', [pairingTopic])
        this.activeAccountOrPbk && this.closeActiveSession(this.activeAccountOrPbk, false)
        this.session = undefined // close the previous session
      }

      // I still need this check in the event the user aborts the sync process on the wallet side
      // but there is already a connection set
      this.session = this.session ?? session
      logger.debug('Session is now', [session.pairingTopic, pairingTopic])

      this.validateReceivedNamespace(permissionScopeParams, this.session.namespaces)
    } catch (error: any) {
      if (
        !error.message ||
        !error.message.length ||
        error.message.toLowerCase().includes('expir')
      ) {
        const fun = this.eventHandlers.get(ClientEvents.CLOSE_ALERT)
        fun && fun(TransportType.WALLETCONNECT)
      } else {
        logger.debug('Error happened!', [pairingTopic])
        logger.error(error.message)
        if (this.activeListeners.size === 0) {
          logger.debug('No active listeners', [pairingTopic])
          const fun = this.eventHandlers.get(ClientEvents.WC_ACK_NOTIFICATION)
          fun && fun('error')
        } else {
          logger.debug('New pairing topic?', [pairingTopic])

          await this.notifyListenersWithError(
            pairingTopic,
            this.takeMessageId(requestId),
            BeaconErrorType.ABORTED_ERROR
          )
        }
      }
    }

    if (this.session) {
      logger.debug('Have session, returning', [pairingTopic])

      return this.session
    } else {
      logger.debug('Nope, aborting', [pairingTopic])

      throw new InvalidSession('No session set.' + pairingTopic)
    }
  }

  private permissionScopeParamsToNamespaces(
    permissionScopeParams: PermissionScopeParam
  ): ProposalTypes.BaseRequiredNamespace {
    return {
      chains: permissionScopeParams.networks.map((network) => `${TEZOS_PLACEHOLDER}:${network}`),
      methods: permissionScopeParams.methods,
      events: permissionScopeParams.events ?? []
    }
  }

  private validateReceivedNamespace(
    scope: PermissionScopeParam,
    receivedNamespaces: Record<string, SessionTypes.Namespace>
  ) {
    if (receivedNamespaces[TEZOS_PLACEHOLDER]) {
      this.validateMethods(scope.methods, receivedNamespaces[TEZOS_PLACEHOLDER].methods)
      if (scope.events) {
        this.validateEvents(scope.events, receivedNamespaces['tezos'].events)
      }
      this.validateAccounts(scope.networks, receivedNamespaces[TEZOS_PLACEHOLDER].accounts)
    } else {
      this.clearState()
      throw new InvalidReceivedSessionNamespace(
        'All namespaces must be approved',
        getSdkError('USER_REJECTED').code,
        'incomplete',
        'tezos'
      )
    }
  }

  private validateMethods(requiredMethods: string[], receivedMethods: string[]) {
    const missingMethods: string[] = []
    requiredMethods.forEach((method) => {
      if (!receivedMethods.includes(method)) {
        missingMethods.push(method)
      }
    })
    if (missingMethods.length > 0) {
      this.clearState()
      throw new InvalidReceivedSessionNamespace(
        'All methods must be approved',
        getSdkError('USER_REJECTED_METHODS').code,
        'incomplete',
        missingMethods
      )
    }
  }

  private validateEvents(requiredEvents: string[], receivedEvents: string[]) {
    const missingEvents: string[] = []
    requiredEvents.forEach((method) => {
      if (!receivedEvents.includes(method)) {
        missingEvents.push(method)
      }
    })
    if (missingEvents.length > 0) {
      this.clearState()
      throw new InvalidReceivedSessionNamespace(
        'All events must be approved',
        getSdkError('USER_REJECTED_EVENTS').code,
        'incomplete',
        missingEvents
      )
    }
  }

  private validateAccounts(requiredNetwork: string[], receivedAccounts: string[]) {
    if (receivedAccounts.length === 0) {
      this.clearState()
      throw new InvalidReceivedSessionNamespace(
        'Accounts must not be empty',
        getSdkError('USER_REJECTED_CHAINS').code,
        'incomplete'
      )
    }
    const receivedChains: string[] = []
    const invalidChains: string[] = []
    const missingChains: string[] = []
    const invalidChainsNamespace: string[] = []

    receivedAccounts.forEach((chain) => {
      const accountId = chain.split(':')
      if (accountId.length !== 3) {
        invalidChains.push(chain)
      }
      if (accountId[0] !== TEZOS_PLACEHOLDER) {
        invalidChainsNamespace.push(chain)
      }
      const network = accountId[1]
      if (!receivedChains.includes(network)) {
        receivedChains.push(network)
      }
    })

    if (invalidChains.length > 0) {
      this.clearState()
      throw new InvalidReceivedSessionNamespace(
        'Accounts must be CAIP-10 compliant',
        getSdkError('USER_REJECTED_CHAINS').code,
        'invalid',
        invalidChains
      )
    }

    if (invalidChainsNamespace.length > 0) {
      this.clearState()
      throw new InvalidReceivedSessionNamespace(
        'Accounts must be defined in matching namespace',
        getSdkError('UNSUPPORTED_ACCOUNTS').code,
        'invalid',
        invalidChainsNamespace
      )
    }
    requiredNetwork.forEach((network) => {
      if (!receivedChains.includes(network)) {
        missingChains.push(network)
      }
    })
    if (missingChains.length > 0) {
      this.clearState()
      throw new InvalidReceivedSessionNamespace(
        'All chains must have at least one account',
        getSdkError('USER_REJECTED_CHAINS').code,
        'incomplete',
        missingChains
      )
    }
  }

  async closeActiveSession(account: string, notify: boolean = true) {
    try {
      this.validateNetworkAndAccount(this.getActiveNetwork(), account)
    } catch (error: any) {
      logger.error(error.message)
      return
    }

    const session = this.getSession()

    if (notify) {
      // A Disconnect is not the reply to a request: it carries a fresh id and
      // leaves the pending request ids alone.
      await this.notifyListeners(this.getTopicFromSession(session), await generateGUID(), {
        type: BeaconMessageType.Disconnect
      })
    }

    await this.signClient?.disconnect({
      topic: session.topic,
      reason: {
        code: 0, // TODO: Use constants
        message: 'Force new connection'
      }
    })
  }

  private validateNetworkAndAccount(network: string, account: string) {
    if (!this.getTezosNamespace().accounts.includes(`${TEZOS_PLACEHOLDER}:${network}:${account}`)) {
      throw new InvalidNetworkOrAccount(network, account)
    }
  }
  /**
   * @description Access the active network
   * @error ActiveNetworkUnspecified thorwn when there are multiple Tezos networks in the session and none is set as the active one
   */
  getActiveNetwork() {
    if (!this.activeNetwork) {
      this.getSession()
      throw new ActiveNetworkUnspecified()
    }
    return this.activeNetwork
  }

  private setDefaultAccountAndNetwork() {
    const activeAccount = this.getAccounts()
    if (activeAccount.length) {
      this.activeAccountOrPbk = activeAccount[0]
    }
    const activeNetwork = this.getNetworks()
    if (activeNetwork.length) {
      this.activeNetwork = activeNetwork[0]
    }
  }

  /**
   * @description Return all connected accounts from the active session
   * @error NotConnected if no active session
   */
  getAccounts() {
    return this.getTezosNamespace().accounts.map((account) => account.split(':')[2])
  }

  /**
   * @description Return all networks from the namespace of the active session
   * @error NotConnected if no active session
   */
  getNetworks() {
    return this.getPermittedNetwork()
  }
  private getTezosNamespace(namespaces: SessionTypes.Namespaces = this.getSession().namespaces): {
    accounts: string[]
    methods: string[]
    events: string[]
  } {
    if (TEZOS_PLACEHOLDER in namespaces) {
      return namespaces[TEZOS_PLACEHOLDER]
    } else {
      throw new InvalidSession('Tezos not found in namespaces')
    }
  }
  private getPermittedMethods() {
    return this.getTezosRequiredNamespace().methods
  }

  /**
   * The distinct WalletConnect chain names actually granted by the wallet
   * (derived from the session's account entries). Before a session exists
   * this falls back to the preferred network, so pre-session scope checks
   * keep working.
   */
  private getPermittedNetwork(): string[] {
    if (!this.session) {
      return [this.wcOptions.network]
    }

    const distinct = new Set<string>()
    for (const account of this.getTezosNamespace().accounts) {
      const chain = account.split(':')[1]
      if (chain) {
        distinct.add(chain)
      }
    }

    const networks = Array.from(distinct)

    // Keep the preferred network first so it stays the default active one.
    return networks.includes(this.wcOptions.network)
      ? [this.wcOptions.network, ...networks.filter((network) => network !== this.wcOptions.network)]
      : networks
  }

  private getTezosRequiredNamespace(): {
    chains: string[]
    methods: string[]
    events: string[]
  } {
    return {
      chains: this.getPermittedNetwork().map((network) => `${TEZOS_PLACEHOLDER}:${network}`),
      events: [],
      methods: ['tezos_getAccounts', 'tezos_send', 'tezos_sign']
    }
  }

  /**
   * Wrap a synthesized inner message into the beacon envelope and fan it out
   * to the dApp's listeners. WalletConnect wallets never see these envelopes;
   * they exist purely SDK-internally. The envelope is always stamped with
   * BEACON_VERSION ('4'): the synthesized fanout shape IS v4 and capability
   * is carried by the message content, not the version.
   */
  private async notifyListeners(
    topic: string,
    id: string,
    message: WrappedWalletConnectMessage
  ): Promise<void> {
    const response = wrapBeaconMessage({ id, version: BEACON_VERSION, senderId: topic }, message)

    for (const [publicKey, listener] of this.activeListeners.entries()) {
      const protocolVersion = Number(this.peerProtocolVersions.get(publicKey)) || 1
      const serializer = new Serializer(protocolVersion)
      const serialized = await serializer.serialize(response)
      listener(serialized)
    }
  }

  /** Synthesize a wrapped Tezos error toward the dApp. */
  private async notifyListenersWithError(
    topic: string,
    id: string,
    errorType: BeaconErrorType,
    errorData?: unknown,
    description?: string
  ): Promise<void> {
    const error: WrappedTezosError['error'] = { type: errorType }
    if (errorData !== undefined) {
      error.data = errorData
    }

    const message: WrappedTezosError = {
      blockchainIdentifier: TEZOS_PLACEHOLDER,
      type: BeaconMessageType.Error,
      error
    }
    if (description !== undefined) {
      message.description = description
    }

    await this.notifyListeners(topic, id, message)
  }

  public currentSession(): SessionTypes.Struct | undefined {
    return this.session
  }

  private async tryConnectToRelayer() {
    const urls = new Set([
      this.wcOptions.opts.relayUrl,
      undefined,
      'wss://relay.walletconnect.com',
      'wss://relay.walletconnect.org',
      'wss://us-east-1.relay.walletconnect.com',
      'wss://eu-central-1.relay.walletconnect.com',
      'wss://ap-southeast-1.relay.walletconnect.com'
    ])
    const errMessages = new Set()

    for (const relayUrl of urls) {
      try {
        return await Client.init({ ...this.wcOptions.opts, relayUrl })
      } catch (err: any) {
        errMessages.add(err.message)
        logger.warn(`Failed to connect to ${relayUrl}: ${err.message}`)
      }
    }
    throw new Error(`Failed to connect to relayer: ${Array.from(errMessages).join(',')}`)
  }

  private async getSignClient(): Promise<Client | undefined> {
    if (this.signClient === undefined) {
      try {
        this.signClient = await this.tryConnectToRelayer()
        this.subscribeToSessionEvents(this.signClient)
      } catch (error: any) {
        logger.error(error.message)
        localStorage && localStorage.setItem(StorageKey.WC_INIT_ERROR, error.message)
        return undefined
      }
    }

    return this.signClient
  }

  private getSession() {
    if (!this.session) {
      throw new NotConnected()
    }
    return this.session!
  }

  /**
   * @description Access the public key hash (or public key) of the active account
   * @error ActiveAccountUnspecified thrown when there are multiple Tezos account in the session and none is set as the active one
   */
  async getAccountOrPK() {
    if (!this.activeAccountOrPbk) {
      this.getSession()
      throw new ActiveAccountUnspecified()
    }
    return this.activeAccountOrPbk
  }

  private clearState() {
    this.session = undefined
    this.activeAccountOrPbk = undefined
    this.activeNetwork = undefined
    this.lastExtensionAttempt = 0
  }

  /**
   * @description Checks if session is close to expiry and extends it if needed
   * Extends session by 7 days if it will expire within 24 hours
   * Uses defensive error handling to prevent relay message conflicts (TrustWallet issue)
   */
  private async checkAndExtendSession(): Promise<void> {
    try {
      if (!this.session) {
        return
      }

      const signClient = await this.getSignClient()
      if (!signClient) {
        return
      }

      const ONE_HOUR_IN_SECONDS = 3600
      const ONE_DAY_IN_SECONDS = 86400
      const now = Math.floor(Date.now() / 1000)
      const timeUntilExpiry = this.session.expiry - now
      const timeSinceLastExtension = now - this.lastExtensionAttempt

      // Skip if we recently attempted extension (within last hour)
      if (timeSinceLastExtension < ONE_HOUR_IN_SECONDS && this.lastExtensionAttempt > 0) {
        logger.debug('Skipping session extension - recently attempted', {
          minutesSinceLastAttempt: (timeSinceLastExtension / 60).toFixed(1)
        })
        return
      }

      // If session expires in the next 24 hours, extend it
      if (timeUntilExpiry < ONE_DAY_IN_SECONDS && timeUntilExpiry > 0) {
        logger.log('Session expires soon, extending...', {
          topic: this.session.topic,
          currentExpiry: new Date(this.session.expiry * 1000),
          hoursRemaining: (timeUntilExpiry / 3600).toFixed(1)
        })

        // Update attempt timestamp before calling extend
        this.lastExtensionAttempt = now

        try {
          await signClient.extend({ topic: this.session.topic })

          // Update our session reference with new expiry
          const updatedSession = signClient.session.get(this.session.topic)
          if (updatedSession) {
            this.session = updatedSession
            logger.log('Session extended successfully', {
              newExpiry: new Date(updatedSession.expiry * 1000)
            })
          }
        } catch (extendErr: any) {
          // Log but don't throw - session might still be valid for a while
          // This error may be harmless (e.g., "No matching key" from duplicate relay messages)
          logger.warn('Session extension failed, continuing anyway', {
            error: extendErr.message,
            remainingHours: (timeUntilExpiry / 3600).toFixed(1)
          })
        }
      }
    } catch (err: any) {
      // Catch any unexpected errors to ensure extension never blocks operations
      logger.error('Unexpected error in checkAndExtendSession', err.message)
    }
  }

  /**
   * @description Validates if a restored session is still valid and usable
   * @param session The session to validate
   * @returns true if session is valid, false if stale/expired
   */
  private async isSessionValid(session: SessionTypes.Struct): Promise<boolean> {
    // Check if Session is expired
    const now = Math.floor(Date.now() / 1000)
    if (session.expiry <= now) {
      logger.warn('Session validation failed: session expired', {
        expiry: session.expiry,
        now
      })
      return false
    }

    // Check if Wallet is still responsive
    try {
      const signClient = await this.getSignClient()
      if (!signClient) {
        logger.warn('Session validation failed: no sign client available')
        return false
      }

      await signClient.ping({ topic: session.topic })
      logger.debug('Session validation passed: session is valid')
      return true
    } catch (err: any) {
      logger.warn('Session validation failed: ping failed', err.message)
      return false
    }
  }

  /**
   * @description Cleans up a stale session by disconnecting and removing it
   * @param session The stale session to cleanup
   */
  private async cleanupStaleSession(session: SessionTypes.Struct): Promise<void> {
    try {
      const signClient = await this.getSignClient()
      if (signClient) {
        await signClient.disconnect({
          topic: session.topic,
          reason: getSdkError('USER_DISCONNECTED')
        })
      }
      logger.debug('Stale session cleaned up successfully', session.topic)
    } catch (err: any) {
      logger.warn('Error cleaning up stale session', err.message)
      // Continue even if cleanup fails - session is stale
    }
  }
}
