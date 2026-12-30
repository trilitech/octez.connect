import {
  Serializer,
  Client,
  LocalStorage,
  PermissionManager,
  AppMetadataManager,
  getSenderId,
  Logger,
  usesWrappedMessages,
  Transport,
  PeerNotPairedBeaconError
} from '@tezos-x/octez.connect-core'

import {
  ExposedPromise,
  toHex,
  assertSignPayloadConsistent,
  SignPayloadConsistencyError
} from '@tezos-x/octez.connect-utils'

import {
  ConnectionContext,
  Origin,
  BeaconRequestMessage,
  BeaconMessageType,
  BeaconErrorType,
  AcknowledgeResponseInput,
  ExtendedP2PPairingResponse,
  ExtendedPeerInfo,
  PeerInfo,
  DisconnectMessage,
  TransportType,
  BeaconRequestOutputMessage,
  BeaconResponseInputMessage,
  AppMetadata,
  PermissionInfo,
  TransportStatus,
  BeaconMessage,
  BeaconMessageWrapper,
  BeaconBaseMessage,
  StorageKey,
  PushToken,
  PostMessagePairingRequest,
  ExtendedPostMessagePairingRequest,
  P2PPairingRequest,
  ExtendedP2PPairingRequest,
  WalletConnectPairingRequest,
  ExtendedWalletConnectPairingRequest
} from '@tezos-x/octez.connect-types'
import { TezosBlockchain } from '@tezos-x/octez.connect-blockchain-tezos'
import { WalletP2PTransport } from '../transports/WalletP2PTransport'
import { IncomingRequestInterceptor } from '../interceptors/IncomingRequestInterceptor'
import { OutgoingResponseInterceptor } from '../interceptors/OutgoingResponseInterceptor'
import { WalletClientOptions } from './WalletClientOptions'

const logger = new Logger('WalletClient')

/** How long removing a dApp waits for the disconnect message before it goes ahead anyway. */
const DISCONNECT_SEND_TIMEOUT_MS = 5000

/**
 * The SDK used to default the notification oracle to a papers.tech server, which has been shut
 * down. Wallets must now pass their own oracle URL; fail loudly instead of calling a dead host.
 */
const assertOracleUrl: (
  oracleUrl: string | undefined,
  method: 'getRegisterPushChallenge' | 'registerPush'
) => asserts oracleUrl is string = (oracleUrl, method) => {
  if (typeof oracleUrl !== 'string' || oracleUrl.trim() === '') {
    throw new Error(
      `WalletClient.${method}: an oracleUrl is required. The default papers.tech notification ` +
        'oracle has been shut down, so pass the URL of your own notification oracle.'
    )
  }
}

/**
 * @publicapi
 *
 * The WalletClient has to be used in the wallet. It handles all the logic related to connecting to beacon-compatible
 * dapps and handling/responding to requests.
 *
 * @warning For browser extensions: The WalletClient maintains a persistent connection that polls relay servers
 * every 30 seconds. Call `destroy()` when the client is no longer needed to stop polling and free resources.
 * For extensions, consider conditional initialization - only connect when there are existing peers or when
 * a new pairing request arrives. See the README for lifecycle management best practices.
 *
 * @category Wallet
 */
export class WalletClient extends Client {
  /**
   * Returns whether or not the transport is connected
   */
  protected readonly _isConnected: ExposedPromise<boolean> = new ExposedPromise()
  public get isConnected(): Promise<boolean> {
    return this._isConnected.promise
  }

  private readonly permissionManager: PermissionManager
  private readonly appMetadataManager: AppMetadataManager

  /**
   * This array stores pending requests, meaning requests we received and have not yet handled / sent a response.
   */
  private pendingRequests: [
    BeaconRequestMessage | BeaconMessageWrapper<BeaconBaseMessage>,
    ConnectionContext
  ][] = []

  /** Ids of requests whose response is being sent, so a second `respond` cannot answer them. */
  private readonly respondingTo: Set<string> = new Set()

  constructor(config: WalletClientOptions) {
    super({
      storage: config && config.storage ? config.storage : new LocalStorage(),
      ...config
    })
    this.permissionManager = new PermissionManager(this.storage)
    this.appMetadataManager = new AppMetadataManager(this.storage)
    // Tezos is the default chain: the wrapped-only pipeline needs the
    // registry handler for every request/response, so registration is no
    // longer a consumer obligation. addBlockchain stays public — a later
    // registration under 'tezos' overrides this default.
    this.addBlockchain(new TezosBlockchain())
  }

  public async init(): Promise<TransportType> {
    const keyPair = await this.keyPair // We wait for keypair here so the P2P Transport creation is not delayed and causing issues
    const p2pTransport = new WalletP2PTransport(
      this.name,
      keyPair,
      this.storage,
      this.matrixNodes,
      this.iconUrl,
      this.appUrl
    )

    return super.init(p2pTransport)
  }

  /**
   * This method initiates a connection to the P2P network and registers a callback that will be called
   * whenever a message is received.
   *
   * @param newMessageCallback The callback that will be invoked for every message the transport receives.
   */
  public async connect(
    newMessageCallback: (
      message: BeaconRequestOutputMessage,
      connectionContext: ConnectionContext
    ) => void
  ): Promise<void> {
    this.handleResponse = async (
      message: BeaconRequestMessage | BeaconMessageWrapper<BeaconBaseMessage> | DisconnectMessage,
      connectionContext: ConnectionContext
    ): Promise<void> => {
      // Define valid request types that wallets should process
      const validRequestTypes = [
        BeaconMessageType.PermissionRequest,
        BeaconMessageType.OperationRequest,
        BeaconMessageType.SignPayloadRequest,
        BeaconMessageType.BroadcastRequest,
        BeaconMessageType.ProofOfEventChallengeRequest,
        BeaconMessageType.SimulatedProofOfEventChallengeRequest,
        BeaconMessageType.BlockchainRequest,
        BeaconMessageType.ChangeAccountRequest
      ]

      // The wrapped dialect is identified by its payload, not by the version
      // alone: dApps on the 4.x line pair as version 3 but send `disconnect` as
      // a flat message ({ id, version: '3', senderId, type }), so reading
      // `.message.type` on it threw and the peer was never removed (#65).
      // Only a disconnect is taken down the flat branch; any other
      // payload-less message is dropped instead of throwing. In both cases
      // `disconnect()` only removes a peer that is paired under that senderId.
      const hasWrappedPayload = Boolean(
        (message as BeaconMessageWrapper<BeaconBaseMessage>).message
      )

      if (usesWrappedMessages(message.version) && !hasWrappedPayload) {
        const flat = message as DisconnectMessage

        if (flat.type === BeaconMessageType.Disconnect) {
          return this.disconnect(flat.senderId, connectionContext)
        }

        logger.log(
          'handleResponse',
          'dropping a version 3 message without a wrapped payload that is not a disconnect',
          (message as { type?: unknown }).type
        )

        return
      }

      if (usesWrappedMessages(message.version)) {
        const typedMessage = message as BeaconMessageWrapper<BeaconBaseMessage>

        if (typedMessage.message.type === BeaconMessageType.Disconnect) {
          return this.disconnect(typedMessage.senderId, connectionContext)
        }

        // Filter out response types (echoed back from Matrix room)
        if (!validRequestTypes.includes(typedMessage.message.type)) {
          return
        }

        if (!(await this.isSenderBoundToConnection(typedMessage.senderId, connectionContext))) {
          await this.refuseUnboundRequest(typedMessage, connectionContext)

          return
        }

        if (!this.pendingRequests.some((request) => request[0].id === message.id)) {
          this.pendingRequests.push([typedMessage, connectionContext])

          await this.sendAcknowledgeResponse(typedMessage, connectionContext)

          if (await this.refuseInconsistentSignRequest(typedMessage)) {
            return
          }

          await IncomingRequestInterceptor.intercept({
            message: typedMessage,
            connectionInfo: connectionContext,
            appMetadataManager: this.appMetadataManager,
            interceptorCallback: newMessageCallback
          })
        }
      } else {
        // Legacy flat v2 dialect (a v4.8.x dApp): served transparently — the
        // flat request is already the shape wallet apps consume, and the
        // response is emitted back in the same dialect (see
        // OutgoingResponseInterceptor).
        const typedMessage = message as BeaconRequestMessage | DisconnectMessage

        if (typedMessage.type === BeaconMessageType.Disconnect) {
          return this.disconnect(typedMessage.senderId, connectionContext)
        }

        // Filter out response types (echoed back from Matrix room)
        if (!validRequestTypes.includes(typedMessage.type)) {
          return
        }

        if (!(await this.isSenderBoundToConnection(typedMessage.senderId, connectionContext))) {
          await this.refuseUnboundRequest(typedMessage, connectionContext)

          return
        }

        if (!this.pendingRequests.some((request) => request[0].id === message.id)) {
          this.pendingRequests.push([typedMessage, connectionContext])

          if (typedMessage.version && typedMessage.version !== '1') {
            await this.sendAcknowledgeResponse(typedMessage, connectionContext)
          }

          if (await this.refuseInconsistentSignRequest(typedMessage)) {
            return
          }

          await IncomingRequestInterceptor.intercept({
            message: typedMessage,
            connectionInfo: connectionContext,
            appMetadataManager: this.appMetadataManager,
            interceptorCallback: newMessageCallback
          })
        }
      }
    }

    return this._connect()
  }

  /**
   * Fetch a push-notification registration challenge from a notification oracle.
   *
   * @param oracleUrl URL of your notification oracle. Required: there is no default since the
   * papers.tech notification oracle was shut down. Omitting it throws.
   */
  public async getRegisterPushChallenge(
    backendUrl: string,
    accountPublicKey: string,
    oracleUrl?: string
  ) {
    assertOracleUrl(oracleUrl, 'getRegisterPushChallenge')
    // Check if account is already registered
    const challengeResponse = await fetch(`${oracleUrl}/challenge`)
    if (!challengeResponse.ok) {
      throw new Error(
        `getRegisterPushChallenge failed: ${challengeResponse.status} ${challengeResponse.statusText}`
      )
    }
    const challenge: { id: string; timestamp: string } = await challengeResponse.json()

    const constructedString = [
      'Tezos Signed Message: ',
      challenge.id,
      challenge.timestamp,
      accountPublicKey,
      backendUrl
    ].join(' ')

    const bytes = toHex(constructedString)
    const payloadBytes = `05` + `01${  bytes.length.toString(16).padStart(8, '0')  }${bytes}`

    return {
      challenge,
      payloadToSign: payloadBytes
    }
  }

  /**
   * Register a device for push notifications with a notification oracle.
   *
   * @param oracleUrl URL of your notification oracle. Required: there is no default since the
   * papers.tech notification oracle was shut down. Omitting it throws (unless a token for this
   * account and backend is already stored, in which case it is returned without a network call).
   */
  public async registerPush(
    challenge: { id: string; timestamp: string },
    signature: string,
    backendUrl: string,
    accountPublicKey: string,
    protocolIdentifier: string,
    deviceId: string,
    oracleUrl?: string
  ): Promise<PushToken> {
    const tokens = await this.storage.get(StorageKey.PUSH_TOKENS)
    const token = tokens.find(
      (el) => el.publicKey === accountPublicKey && el.backendUrl === backendUrl
    )
    if (token) {
      return token
    }

    assertOracleUrl(oracleUrl, 'registerPush')

    const registerResponse = await fetch(`${oracleUrl}/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: this.name,
        challenge,
        accountPublicKey,
        signature,
        backendUrl,
        protocolIdentifier,
        deviceId
      })
    })
    if (!registerResponse.ok) {
      throw new Error(
        `registerPush failed: ${registerResponse.status} ${registerResponse.statusText}`
      )
    }
    const register: {
      accessToken: string
      managementToken: string
      message: string
      success: boolean
    } = await registerResponse.json()

    const newToken = {
      publicKey: accountPublicKey,
      backendUrl,
      accessToken: register.accessToken,
      managementToken: register.managementToken
    }

    tokens.push(newToken)

    await this.storage.set(StorageKey.PUSH_TOKENS, tokens)

    return newToken
  }

  /**
   * The method will attempt to initiate a connection using the active transport.
   */
  public async _connect(attempts: number = 3): Promise<void> {
    const transport: WalletP2PTransport = (await this.transport) as WalletP2PTransport
    if (attempts == 0 || transport.connectionStatus !== TransportStatus.NOT_CONNECTED) {
      return
    }

    try {
      await transport.connect()
    } catch (err: any) {
      logger.warn('_connect', err.message)
      await transport.disconnect()
      await this._connect(--attempts)

      return
    }

    transport
      .addListener(async (message: unknown, connectionInfo: ConnectionContext) => {
        if (typeof message === 'string') {
          const peer = await this.findChannelPeer(connectionInfo, transport)
          const protocolVersion = this.getPeerProtocolVersion(peer)
          const deserializedMessage = (await new Serializer(protocolVersion).deserialize(
            message
          )) as BeaconRequestMessage
          this.handleResponse(deserializedMessage, connectionInfo)
        }
      })
      .catch((error) => logger.log('_connect', error))
    this._isConnected.resolve(true)
  }

  /**
   * This method sends a response for a specific request back to the DApp
   *
   * By default the send is started but not awaited, and a failed send is only logged: the request
   * is dropped either way, as in 5.0.6.
   *
   * With `throwOnSendError: true`, it resolves once the response is sent, which can take a while if
   * the channel to the dApp has to be opened again. If sending fails it throws and the request stays
   * pending: call `respond` again with the same response. Do not sign or inject the operation again,
   * it may already be on chain: a failed send does not prove that the dApp did not receive it.
   *
   * A response is only ever sent to the dApp the request came from. If no paired dApp is found for
   * the request (it was removed, or the request is not tied to a paired dApp), nothing is sent: with
   * `throwOnSendError: true` `respond` rejects with a `PeerNotPairedBeaconError` (`errorCode`
   * `PEER_NOT_PAIRED`) and drops the request, since it can never be delivered, so do not retry;
   * otherwise a warning is logged. A failed send rejects with another error and keeps the request.
   *
   * Pending requests are kept in memory only. After a reload, or once the dApp is removed,
   * `respond` throws `No matching request found!` for them.
   *
   * @param message The BeaconResponseMessage that will be sent back to the DApp
   * @param options.throwOnSendError Reject when the response could not be sent, and keep the request
   */
  public async respond(
    message: BeaconResponseInputMessage,
    options: { throwOnSendError?: boolean } = {}
  ): Promise<void> {
    logger.log('RESPONSE', message)
    if (this.respondingTo.has(message.id)) {
      throw new Error('A response to this request is already being sent')
    }
    const request = this.pendingRequests.find(
      (pendingRequest) => pendingRequest[0].id === message.id
    )
    if (!request) {
      throw new Error('No matching request found!')
    }

    this.respondingTo.add(message.id)
    try {
      // The interceptor does not await its callback, so the callback only captures the built
      // response; it is sent below, where a failure reaches the caller.
      let response: BeaconMessage | undefined
      await OutgoingResponseInterceptor.intercept({
        senderId: await getSenderId(await this.beaconId),
        request: request[0],
        message,
        ownAppMetadata: await this.getOwnAppMetadata(),
        permissionManager: this.permissionManager,
        appMetadataManager: this.appMetadataManager,
        interceptorCallback: (built: BeaconMessage): void => {
          response = built
        },
        blockchains: this.blockchains
      })

      if (!response) {
        throw new Error('No response was built, nothing sent')
      }

      if (!options.throwOnSendError) {
        this.removePendingRequest(message.id)
        this.respondToMessage(response, request[1]).catch((error) =>
          logger.warn('respond', 'could not send the response', error)
        )

        return
      }

      const sent = await this.respondToMessage(response, request[1], { throwOnSendError: true })
      this.removePendingRequest(message.id)
      if (!sent) {
        throw new PeerNotPairedBeaconError()
      }
    } catch (error) {
      // The matrix client rejects with the relay's response body, which can be empty.
      throw error instanceof Error
        ? error
        : new Error(`Could not send the response: ${JSON.stringify(error)}`)
    } finally {
      this.respondingTo.delete(message.id)
    }
  }

  private removePendingRequest(id: string): void {
    this.pendingRequests = this.pendingRequests.filter(
      (pendingRequest) => pendingRequest[0].id !== id
    )
  }

  public async getAppMetadataList(): Promise<AppMetadata[]> {
    return this.appMetadataManager.getAppMetadataList()
  }

  public async getAppMetadata(senderId: string): Promise<AppMetadata | undefined> {
    return this.appMetadataManager.getAppMetadata(senderId)
  }

  public async removeAppMetadata(senderId: string): Promise<void> {
    return this.appMetadataManager.removeAppMetadata(senderId)
  }

  public async removeAllAppMetadata(): Promise<void> {
    return this.appMetadataManager.removeAllAppMetadata()
  }

  public async getPermissions(): Promise<PermissionInfo[]> {
    return this.permissionManager.getPermissions()
  }

  public async getPermission(accountIdentifier: string): Promise<PermissionInfo | undefined> {
    return this.permissionManager.getPermission(accountIdentifier)
  }

  /**
   * Removes a single permission. This does not tell the dApp and does not end the session.
   *
   * When the last permission of a dApp is removed, the session should end too: call
   * `removePeer(peer, true)`, which tells the dApp and removes it with its permissions.
   */
  public async removePermission(accountIdentifier: string, senderId: string): Promise<void> {
    return this.permissionManager.removePermission(accountIdentifier, senderId)
  }

  public async removeAllPermissions(): Promise<void> {
    return this.permissionManager.removeAllPermissions()
  }

  private async getPeerInfo(peer: PeerInfo): Promise<ExtendedPeerInfo> {
    const senderId = await getSenderId(peer.publicKey)
    const protocolVersion = this.getPeerProtocolVersion(peer)

    if (peer instanceof PostMessagePairingRequest || peer instanceof ExtendedPostMessagePairingRequest) {
      const base = peer as PostMessagePairingRequest & {
        icon?: string
        appUrl?: string
      }

      return new ExtendedPostMessagePairingRequest(
        base.id,
        base.name,
        base.publicKey,
        base.version,
        senderId,
        protocolVersion,
        base.icon,
        base.appUrl
      )
    }

    if (peer instanceof P2PPairingRequest || peer instanceof ExtendedP2PPairingRequest) {
      const base = peer as P2PPairingRequest & {
        relayServer: string
        icon?: string
        appUrl?: string
      }

      return new ExtendedP2PPairingRequest(
        base.id,
        base.name,
        base.publicKey,
        base.version,
        base.relayServer,
        senderId,
        protocolVersion,
        base.icon,
        base.appUrl
      )
    }

    if (
      peer instanceof WalletConnectPairingRequest ||
      peer instanceof ExtendedWalletConnectPairingRequest
    ) {
      const base = peer as ExtendedWalletConnectPairingRequest & {
        uri: string
        icon?: string
        appUrl?: string
      }

      return new ExtendedWalletConnectPairingRequest(
        base.id,
        base.name,
        base.publicKey,
        base.version,
        senderId,
        base.uri,
        protocolVersion,
        base.icon,
        base.appUrl
      )
    }

    return {
      ...peer,
      senderId,
      protocolVersion
    }
  }

  /**
   * Add a new peer to the known peers
   * @param peer The new peer to add
   */
  public async addPeer(peer: PeerInfo, sendPairingResponse: boolean = true): Promise<void> {
    return (await this.transport).addPeer(await this.getPeerInfo(peer), sendPairingResponse)
  }

  /**
   * Removes a dApp and its permissions.
   *
   * With `sendDisconnectToPeer`, the dApp is told first and removed afterwards. It stays paired
   * while the send runs, for up to 5 seconds, and is removed even if the send fails or is still
   * pending then. The returned promise rejects, after the removal, if the send failed within those
   * 5 seconds; a send still pending then is not waited for or reported. Resolving does not prove
   * that the dApp got the message: the P2P transport only logs a message that the relay refuses.
   *
   * @param peer The dApp to remove
   * @param sendDisconnectToPeer Whether to tell the dApp that the session has ended
   */
  public async removePeer(
    peer: ExtendedP2PPairingResponse,
    sendDisconnectToPeer: boolean = false
  ): Promise<void> {
    const transport = await this.transport
    const disconnects = sendDisconnectToPeer ? [this.sendDisconnectToPeer(peer, transport)] : []
    const failures = await this.waitForDisconnects(disconnects)

    const removePeerResult = transport.removePeer(peer)

    this.removePendingRequestsForPeers([peer])
    await this.removePermissionsForPeers([peer])
    await removePeerResult
    if (failures.length > 0) {
      throw failures[0]
    }
  }

  /**
   * Removes all dApps and their permissions. `sendDisconnectToPeers` works as in `removePeer`; a
   * dApp that cannot be told does not stop the others from being told or removed.
   * Only permissions of paired dApps are removed; to also clear any left without a dApp (a full
   * reset), call `removeAllPermissions()`.
   *
   * @param sendDisconnectToPeers Whether to tell the dApps that the session has ended
   */
  public async removeAllPeers(sendDisconnectToPeers: boolean = false): Promise<void> {
    const transport = await this.transport
    const disconnects = sendDisconnectToPeers
      ? (await transport.getPeers()).map(async (peer) => this.sendDisconnectToPeer(peer, transport))
      : []
    const failures = await this.waitForDisconnects(disconnects)

    // Read after the wait: a dApp paired in the meantime is removed too, so its permissions must go
    const peers: ExtendedP2PPairingResponse[] = await transport.getPeers()
    const removePeerResult = transport.removeAllPeers()

    this.removePendingRequestsForPeers(peers)
    await this.removePermissionsForPeers(peers)
    await removePeerResult
    if (failures.length > 0) {
      throw failures[0]
    }
  }

  /**
   * Waits until every disconnect message was sent or failed, but not longer than
   * `DISCONNECT_SEND_TIMEOUT_MS`: with the relay down a send can stay pending forever, and that
   * must not keep the dApp from being removed. Never rejects: returns the failures seen so far, in
   * the order they happened.
   */
  private async waitForDisconnects(disconnects: Promise<void>[]): Promise<unknown[]> {
    if (disconnects.length === 0) {
      return []
    }

    const failures: unknown[] = []
    const settled = Promise.all(
      disconnects.map((disconnect) =>
        disconnect.catch((error: unknown) => {
          failures.push(error)
        })
      )
    )

    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, DISCONNECT_SEND_TIMEOUT_MS)
    })

    await Promise.race([settled, timeout])
    clearTimeout(timer)

    // A copy: a send that fails after the wait is not reported
    return [...failures]
  }

  /** A removed dApp's requests can no longer be answered. */
  private removePendingRequestsForPeers(peers: ExtendedP2PPairingResponse[]): void {
    const senderIds = peers.map((peer) => peer.senderId)
    this.pendingRequests = this.pendingRequests.filter(
      ([request]) => !senderIds.includes(request.senderId)
    )
  }

  private async removePermissionsForPeers(
    peersToRemove: ExtendedP2PPairingResponse[]
  ): Promise<void> {
    // By dApp, not by account: another dApp can have a permission for the same account
    await this.permissionManager.removePermissionsForSenders(
      peersToRemove.map((peer) => peer.senderId)
    )
  }

  /**
   * Checks that a sign_payload request carries a payload that matches its signing type.
   * If it does not, the dApp is answered with a Beacon error and the request never reaches the
   * wallet application's callback. Handles both the wrapped (v3+) and the flat (v2) dialect.
   *
   * @returns true if the request was refused (and answered)
   */
  private async refuseInconsistentSignRequest(
    request: BeaconRequestMessage | BeaconMessageWrapper<BeaconBaseMessage>
  ): Promise<boolean> {
    let signing: { signingType?: unknown; payload?: unknown } | undefined

    if (usesWrappedMessages(request.version)) {
      const inner = (request as BeaconMessageWrapper<BeaconBaseMessage>).message as {
        type?: string
        blockchainIdentifier?: string
        blockchainData?: { type?: unknown; signingType?: unknown; payload?: unknown }
      }
      if (
        inner?.type === BeaconMessageType.BlockchainRequest &&
        (inner.blockchainIdentifier === 'tezos' || inner.blockchainIdentifier === 'xtz')
      ) {
        // The interceptor maps this discriminator to the flat request type, so
        // it must be a plain string here: anything else could be coerced by the
        // lookup into a request this check never looked at.
        if (typeof inner.blockchainData?.type !== 'string') {
          logger.warn('refuseInconsistentSignRequest', 'non-string blockchainData.type')
          await this.respondWithRefusal({
            id: request.id,
            type: BeaconMessageType.Error,
            errorType: BeaconErrorType.PARAMETERS_INVALID_ERROR,
            description: 'blockchainData.type must be a string'
          })

          return true
        }
        if (inner.blockchainData.type === 'sign_payload_request') {
          signing = inner.blockchainData
        }
      }
    } else if ((request as BeaconRequestMessage).type === BeaconMessageType.SignPayloadRequest) {
      signing = request as { signingType?: unknown; payload?: unknown }
    }

    if (!signing) {
      return false
    }

    try {
      assertSignPayloadConsistent(signing.signingType, signing.payload, {
        onWarning: (warning) => logger.warn('refuseInconsistentSignRequest', warning)
      })

      return false
    } catch (error) {
      if (!(error instanceof SignPayloadConsistencyError)) {
        throw error
      }
      logger.warn('refuseInconsistentSignRequest', error.reason, error.message)
      await this.respondWithRefusal({
        id: request.id,
        type: BeaconMessageType.Error,
        errorType:
          error.reason === 'unsupported-signing-type'
            ? BeaconErrorType.SIGNATURE_TYPE_NOT_SUPPORTED
            : BeaconErrorType.PARAMETERS_INVALID_ERROR,
        description: error.message
      })

      return true
    }
  }

  /**
   * Answers a request the wallet application never sees. Nobody can retry it, so the request is
   * dropped even if the response cannot be built; a failed send is only logged (`respond` default).
   */
  private async respondWithRefusal(message: BeaconResponseInputMessage): Promise<void> {
    try {
      await this.respond(message)
    } catch (error) {
      logger.warn('respondWithRefusal', 'could not send the error reply', error)
      this.removePendingRequest(message.id)
    }
  }

  /**
   * Send an acknowledge message back to the sender
   *
   * @param message The message that was received
   */
  private async sendAcknowledgeResponse(
    request: BeaconRequestMessage | BeaconMessageWrapper<BeaconBaseMessage>,
    connectionContext: ConnectionContext
  ): Promise<void> {
    // Acknowledge the message
    const acknowledgeResponse: AcknowledgeResponseInput = {
      id: request.id,
      type: BeaconMessageType.Acknowledge
    }

    await OutgoingResponseInterceptor.intercept({
      senderId: await getSenderId(await this.beaconId),
      request,
      message: acknowledgeResponse,
      ownAppMetadata: await this.getOwnAppMetadata(),
      permissionManager: this.permissionManager,
      appMetadataManager: this.appMetadataManager,
      interceptorCallback: async (response: BeaconMessage): Promise<void> => {
        // An unknown peer is logged in `respondToMessage`; nothing else to do for an acknowledge.
        await this.respondToMessage(response, connectionContext).catch((error) =>
          logger.warn('sendAcknowledgeResponse', 'could not send the acknowledge', error)
        )
      },
      blockchains: this.blockchains
    })
  }

  /**
   * An internal method to send a BeaconMessage to the DApp
   *
   * The reply goes to the peer the connection belongs to, never to every paired peer: without a
   * resolved peer `transport.send` would broadcast, so nothing is sent in that case.
   *
   * @param response Send a message back to the DApp
   * @returns `true` if the message was handed to the transport, `false` if no peer was known
   */
  private async respondToMessage(
    response: BeaconMessage,
    connectionContext: ConnectionContext,
    options: { throwOnSendError?: boolean } = {}
  ): Promise<boolean> {
    const transport = await this.transport

    const peer = connectionContext
      ? await this.findChannelPeer(connectionContext, transport)
      : undefined
    if (!peer) {
      logger.warn('respondToMessage', 'no paired dApp found for this request, nothing sent')

      return false
    }

    const protocolVersion = this.getPeerProtocolVersion(peer)
    const serializedMessage: string = await new Serializer(protocolVersion).serialize(response)
    await transport.send(serializedMessage, peer, { throwOnSendError: options.throwOnSendError })

    return true
  }

  /** The public key of the peer a message arrived from; null where the origin carries none. */
  private channelPeerKey(connectionContext: ConnectionContext): string | undefined | null {
    switch (connectionContext.origin) {
      case Origin.P2P:
      case Origin.WALLETCONNECT:
        return connectionContext.id
      case Origin.EXTENSION:
        return connectionContext.peerPublicKey
      default:
        return null
    }
  }

  /**
   * The paired peer a message arrived from. Looked up by the channel's peer key where the origin
   * carries one (on the extension transport, `peerPublicKey`: the key that decrypted the message,
   * while `connectionContext.id` is the extension id that every page paired with it shares), and
   * by the connection id otherwise.
   */
  private async findChannelPeer(
    connectionContext: ConnectionContext,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    transport: Transport<any>
  ): Promise<PeerInfo | undefined> {
    return this.findPeer(this.channelPeerKey(connectionContext) ?? connectionContext.id, transport)
  }

  /**
   * Checks that the sender ID of an incoming request is the one of the peer whose connection the
   * request arrived on, before anything is stored or looked up under that sender ID.
   *
   * On the P2P and WalletConnect transports the listener is registered per peer and
   * `connectionContext.id` is that peer's public key. A P2P peer's senderId is
   * `getSenderId(publicKey)`; a WalletConnect peer's senderId is its raw public key. The expected
   * value is derived from the connection alone, so the first request of a peer that is not paired
   * yet is checked the same way. A request that does not match is not served: no acknowledgement,
   * no pending request, no app metadata stored, nothing for the wallet callback. It is answered
   * with an error by `refuseUnboundRequest`.
   *
   * On the extension (postMessage) transport `connectionContext.id` is the browser extension id,
   * shared by every page paired with it. The transport puts the key of the listener whose shared
   * key decrypted the message in `connectionContext.peerPublicKey`, and the senderId must be
   * `getSenderId(peerPublicKey)`, as on P2P. An extension context without `peerPublicKey` (a
   * transport that does not provide it) cannot be compared and is accepted as before.
   */
  private async isSenderBoundToConnection(
    senderId: string | undefined,
    connectionContext: ConnectionContext
  ): Promise<boolean> {
    let expected: string
    if (connectionContext?.origin === Origin.P2P) {
      expected = await getSenderId(connectionContext.id)
    } else if (connectionContext?.origin === Origin.WALLETCONNECT) {
      expected = connectionContext.id
    } else if (connectionContext?.origin === Origin.EXTENSION && connectionContext.peerPublicKey) {
      expected = await getSenderId(connectionContext.peerPublicKey)
    } else {
      return true
    }

    if (senderId === expected) {
      return true
    }

    return false
  }

  /**
   * Answers a request that failed `isSenderBoundToConnection` with a Beacon error, on the
   * connection it arrived on, and stores nothing.
   *
   * The destination is the peer resolved from the connection (`findChannelPeer`: the key that
   * decrypted the message), never the `senderId` written in the message. If that peer cannot be
   * resolved the reply is not sent (`respondToMessage` never sends without a peer). The error carries the request id and uses the request's dialect (flat v2 or wrapped
   * v3/v4), like the other refusals. PARAMETERS_INVALID_ERROR is used because the request is
   * malformed for this connection; NOT_GRANTED_ERROR would claim that a user declined it.
   */
  private async refuseUnboundRequest(
    request: BeaconRequestMessage | BeaconMessageWrapper<BeaconBaseMessage>,
    connectionContext: ConnectionContext
  ): Promise<void> {
    logger.warn(
      'handleResponse',
      'refusing a request whose sender does not match the connection it arrived on'
    )

    try {
      const errorResponse: BeaconResponseInputMessage = {
        id: request.id,
        type: BeaconMessageType.Error,
        errorType: BeaconErrorType.PARAMETERS_INVALID_ERROR,
        description: 'The sender of the request does not match the connection it was received on'
      }

      // The interceptor does not await its callback, so the callback only captures the built
      // response; the send happens below, inside this try, so a failure is caught here.
      let response: BeaconMessage | undefined
      await OutgoingResponseInterceptor.intercept({
        senderId: await getSenderId(await this.beaconId),
        request,
        message: errorResponse,
        ownAppMetadata: await this.getOwnAppMetadata(),
        permissionManager: this.permissionManager,
        appMetadataManager: this.appMetadataManager,
        interceptorCallback: async (built: BeaconMessage): Promise<void> => {
          response = built
        },
        blockchains: this.blockchains
      })

      if (!response) {
        logger.warn('handleResponse', 'no error reply was built, nothing sent')

        return
      }

      await this.respondToMessage(response, connectionContext)
    } catch (error) {
      logger.warn('handleResponse', 'could not send the error reply', error)
    }
  }

  /**
   * Removes the peer named by `senderId`, but only if the message arrived on that peer's own channel.
   *
   * The `senderId` is read from the message body. On the P2P and WalletConnect transports the
   * listener is registered per peer and `connectionContext.id` is that peer's public key (the
   * messages are decrypted with the key shared with that peer), so the named peer must have
   * `publicKey === connectionContext.id`. This is a plain comparison with the stored peer, so it
   * holds for both transports; deriving `getSenderId(connectionContext.id)` would not, because a
   * WalletConnect peer's senderId is its raw public key, not the hash.
   *
   * On the extension (postMessage) transport `connectionContext.id` is the browser extension id,
   * which every page paired with that extension shares, so it cannot identify the page. The
   * transport instead sets `connectionContext.peerPublicKey` to the key of the listener whose
   * shared key decrypted the message; the named peer must have that public key. A context without
   * it (a transport that does not provide it) is not accepted.
   */
  private async disconnect(senderId: string, connectionContext?: ConnectionContext) {
    const transport = await this.transport
    const peers: ExtendedPeerInfo[] = await transport.getPeers()
    const peer: ExtendedPeerInfo | undefined = peers.find((peerEl) => peerEl.senderId === senderId)

    // null: an origin this binding does not cover (unchanged behaviour)
    const channelKey = connectionContext ? this.channelPeerKey(connectionContext) : null

    if (peer && channelKey !== null && peer.publicKey !== channelKey) {
      logger.warn(
        'disconnect',
        'ignoring a disconnect that names a peer other than the one it arrived from'
      )

      return
    }

    if (peer) {
      await this.removePeer(peer as any)
    }

    return
  }
}
