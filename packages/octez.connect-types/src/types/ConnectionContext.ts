import { Origin } from "./Origin";


/**
 * @internalapi
 */
export interface ConnectionContext {
  origin: Origin
  id: string
  /**
   * Set by the postMessage transport: the public key of the peer whose shared key decrypted the
   * message. `id` is the extension id there, which every page paired with the extension shares.
   */
  peerPublicKey?: string
  extras?: { sender: chrome.runtime.MessageSender; sendResponse(response?: unknown): void }
}
