import { createLeaderElection, BroadcastChannel, LeaderElector } from 'broadcast-channel'
import { Logger } from './Logger'

const logger = new Logger('MultiTabChannel')

type Message = {
  type: string
  id: string
  data: any
}

export class MultiTabChannel {
  private channel: BroadcastChannel
  private elector: LeaderElector
  private eventListeners = [
    () => this.onPageHideHandler(),
    (message: any) => this.onMessageHandler(message)
  ]
  private onBCMessageHandler: Function
  private onElectedLeaderHandler: Function
  // Auxiliary variable needed for handling pagehide.
  // Closing a tab causes the elector to be killed immediately
  private wasLeader: boolean = false
  private initRun: Promise<void> | undefined

  constructor(name: string, onBCMessageHandler: Function, onElectedLeaderHandler: Function) {
    this.onBCMessageHandler = onBCMessageHandler
    this.onElectedLeaderHandler = onElectedLeaderHandler
    this.channel = new BroadcastChannel(name)
    this.elector = createLeaderElection(this.channel)
  }

  // Each request calls `init`, so calls can overlap: they share one run, which queues once.
  public init(): Promise<void> {
    if (!this.initRun) {
      this.initRun = this.runInit().catch((error) => {
        this.initRun = undefined // the next request tries again
        throw error
      })
    }

    return this.initRun
  }

  private async runInit() {
    const hasLeader = await this.elector.hasLeader()

    // With Web Locks `hasLeader` also counts our own role, e.g. taken on page load by WalletConnect.
    if (hasLeader && !this.isLeader()) {
      // Queue for the role instead of waiting for LEADER_DEAD: in Safari and Firefox a closing tab
      // is often gone before that message is sent. The browser frees the role in every case.
      this.getLeadership()
        .then(() => this.isLeader() && this.onElectedLeaderHandler())
        .catch((error) => logger.error('init', error))
    } else {
      await this.getLeadership()
    }

    this.channel.onmessage = this.eventListeners[1]
    // `pagehide`, not `beforeunload`: opening an app link (e.g. `tezos://`) in this tab fires
    // `beforeunload` in Chrome and Firefox although the page stays. The role is given up on
    // every `pagehide`, bfcache included: a frozen page can't relay, so another tab takes over.
    // A page restored from bfcache does not queue again and gets no messages until it is reloaded.
    window?.addEventListener('pagehide', this.eventListeners[0])
  }

  private async onPageHideHandler() {
    window?.removeEventListener('pagehide', this.eventListeners[0])
    this.channel.removeEventListener('message', this.eventListeners[1])

    if (this.wasLeader) {
      // Reset: a page restored from bfcache must not announce this again while another tab leads.
      this.wasLeader = false
      // Only for tabs still running an older SDK; newer ones are queued for the role.
      this.postMessage({ type: 'LEADER_DEAD' })
    }

    // Also when only queued: a frozen page must not be given the role.
    await this.elector.die()
  }

  private onMessageHandler(message: Message) {
    if (message.type === 'LEADER_DEAD') {
      return // already queued for the role, see `init`
    }

    this.onBCMessageHandler(message)
  }

  isLeader(): boolean {
    return this.elector.isLeader
  }

  async getLeadership() {
    await this.elector.awaitLeadership()
    // Once elected, broadcast-channel has its own `beforeunload` hook (via `unload`) that ends the
    // leadership. Remove it so only our `pagehide` handler gives up the role.
    // `_unl` is a private broadcast-channel field, and dApps may resolve any 7.x. If it is gone
    // this does nothing (old behaviour) instead of throwing; the guard test flags it in CI.
    const unloadHooks: { remove(): void }[] | undefined = Reflect.get(this.elector, '_unl')
    unloadHooks?.forEach((hook) => hook.remove())
    this.wasLeader = this.isLeader()
    // Also here, not only in `init`: the WalletConnect transport takes the role before `init` runs.
    // Adding the same listener twice is a no-op.
    if (typeof window !== 'undefined') {
      window.addEventListener('pagehide', this.eventListeners[0])
    }
  }

  async hasLeader(): Promise<boolean> {
    return this.elector.hasLeader()
  }

  postMessage(message: any): void {
    this.channel.postMessage(message)
  }
}
