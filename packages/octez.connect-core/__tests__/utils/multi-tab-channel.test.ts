import { BroadcastChannel, createLeaderElection, enforceOptions } from 'broadcast-channel'
import { runAll } from 'unload'
import { MultiTabChannel } from '../../src/utils/multi-tab-channel'

// In-memory channels: no file system or real BroadcastChannel needed.
enforceOptions({ type: 'simulate' })

const flush = () => new Promise((resolve) => setTimeout(resolve, 50))

const leaderTab = async (name: string) => {
  const tab = new MultiTabChannel(name, jest.fn(), jest.fn())
  await tab.init()
  expect(tab.isLeader()).toBe(true)
  return tab
}

describe('MultiTabChannel', () => {
  it('keeps the role on beforeunload, e.g. opening an app link in the same tab', async () => {
    const tab = await leaderTab('mtc-beforeunload')

    window.dispatchEvent(new Event('beforeunload'))
    // What broadcast-channel's `unload` hook runs on `beforeunload` in a browser.
    await runAll()
    await flush()

    expect(tab.isLeader()).toBe(true)
  })

  it('gives up the role and sends LEADER_DEAD on pagehide', async () => {
    const tab = await leaderTab('mtc-pagehide')
    const postMessage = jest.spyOn(tab, 'postMessage')

    window.dispatchEvent(new Event('pagehide'))
    await flush()

    expect(tab.isLeader()).toBe(false)
    expect(postMessage).toHaveBeenCalledWith({ type: 'LEADER_DEAD' })
  })

  it('keeps a role taken over from a closed tab on beforeunload', async () => {
    const onElected = jest.fn()
    // Created first, so it hears that the other tab leads.
    const second = new MultiTabChannel('mtc-takeover', jest.fn(), onElected)
    const first = await leaderTab('mtc-takeover')
    await flush()
    await second.init()
    expect(second.isLeader()).toBe(false)

    // Both tabs share one jsdom window, so close only the first one by hand. The second call is
    // a page restored from bfcache and left again: it must not announce a death twice.
    const postMessage = jest.spyOn(first, 'postMessage')
    await (first as any).onPageHideHandler()
    await (first as any).onPageHideHandler()
    expect(postMessage).toHaveBeenCalledTimes(1)
    await new Promise((resolve) => setTimeout(resolve, 500))
    expect(second.isLeader()).toBe(true)
    expect(onElected).toHaveBeenCalledTimes(1)

    window.dispatchEvent(new Event('beforeunload'))
    await runAll()
    await flush()

    expect(second.isLeader()).toBe(true)
  })

  it('runs init again after a failed init', async () => {
    const tab = new MultiTabChannel('mtc-retry', jest.fn(), jest.fn())
    jest.spyOn((tab as any).elector, 'hasLeader').mockRejectedValueOnce(new Error('locks failed'))

    await expect(tab.init()).rejects.toThrow('locks failed')
    await tab.init()

    expect(tab.isLeader()).toBe(true)
  })

  it('gives up the role on pagehide when it was taken before init', async () => {
    const tab = new MultiTabChannel('mtc-no-init', jest.fn(), jest.fn())
    await tab.getLeadership()
    expect(tab.isLeader()).toBe(true)
    const postMessage = jest.spyOn(tab, 'postMessage')

    window.dispatchEvent(new Event('pagehide'))
    await flush()

    expect(tab.isLeader()).toBe(false)
    expect(postMessage).toHaveBeenCalledWith({ type: 'LEADER_DEAD' })
  })

  describe('with Web Locks', () => {
    type Waiting = { grant: () => void; signal: AbortSignal }
    let queue: Waiting[]
    let held: string | undefined

    // The browser frees the lock when a tab closes or crashes, without running any of its code.
    const tabGone = async () => {
      held = undefined
      queue.find(({ signal }) => !signal.aborted)?.grant()
      await flush()
    }

    beforeEach(() => {
      queue = []
      held = undefined
      const locks = {
        query: async () => ({ held: held ? [{ name: held }] : [] }),
        request: (name: string, { signal }: { signal: AbortSignal }, cb: () => unknown) =>
          new Promise((_, reject) => {
            const grant = () => {
              queue = queue.filter((waiting) => waiting.grant !== grant)
              held = name
              cb()
            }
            signal.addEventListener('abort', () => reject(signal.reason))
            if (held) queue.push({ grant, signal })
            else grant()
          })
      }
      Object.defineProperty(navigator, 'locks', { value: locks, configurable: true })
    })

    afterEach(() => {
      delete (navigator as any).locks
    })

    it('takes over from a tab that is gone without sending LEADER_DEAD', async () => {
      await leaderTab('mtc-silent')
      const onElected = jest.fn()
      const second = new MultiTabChannel('mtc-silent', jest.fn(), onElected)
      await second.init()
      await flush()
      expect(second.isLeader()).toBe(false)
      expect(onElected).not.toHaveBeenCalled()

      await tabGone()

      expect(second.isLeader()).toBe(true)
      expect(onElected).toHaveBeenCalledTimes(1)
    })

    it('runs the handler once when init is called several times at once', async () => {
      await leaderTab('mtc-concurrent')
      const onElected = jest.fn()
      const second = new MultiTabChannel('mtc-concurrent', jest.fn(), onElected)
      // Each request calls `init` (DAppClient.checkMakeRequest), so calls can overlap.
      await Promise.all([second.init(), second.init(), second.init()])

      await tabGone()

      expect(second.isLeader()).toBe(true)
      expect(onElected).toHaveBeenCalledTimes(1)
    })

    it('does not run the handler on init when the role was taken before', async () => {
      const onElected = jest.fn()
      const tab = new MultiTabChannel('mtc-early', jest.fn(), onElected)
      // What the WalletConnect transport does on page load, before the first request.
      await tab.getLeadership()

      await tab.init()
      await flush()

      expect(tab.isLeader()).toBe(true)
      expect(onElected).not.toHaveBeenCalled()
    })

    it('leaves the queue on pagehide, so the next tab takes over', async () => {
      await leaderTab('mtc-queue')
      const left = new MultiTabChannel('mtc-queue', jest.fn(), jest.fn())
      await left.init()
      const third = new MultiTabChannel('mtc-queue', jest.fn(), jest.fn())
      await third.init()
      const postMessage = jest.spyOn(left, 'postMessage')

      await (left as any).onPageHideHandler()
      await tabGone()

      expect(left.isLeader()).toBe(false)
      expect(postMessage).not.toHaveBeenCalled()
      expect(third.isLeader()).toBe(true)
    })
  })

  // Guard: MultiTabChannel removes broadcast-channel's private `_unl` unload hooks. If an
  // upgrade renames or drops the field, this fails instead of tabs silently losing the role.
  it('broadcast-channel leaders still keep their unload hooks in `_unl`', async () => {
    const classic = createLeaderElection(new BroadcastChannel('mtc-guard-classic'))
    await classic.awaitLeadership()
    expect((classic as any)._unl).toHaveLength(1)

    // Browsers with the Web Locks API get the web-lock elector.
    const locks = {
      request: (_name: string, _opts: unknown, cb: () => unknown) => (cb(), new Promise(() => {}))
    }
    Object.defineProperty(navigator, 'locks', { value: locks, configurable: true })
    try {
      const webLock = createLeaderElection(new BroadcastChannel('mtc-guard-weblock'))
      expect(webLock).toHaveProperty('lN') // the web-lock elector's lock name
      await webLock.awaitLeadership()
      expect((webLock as any)._unl).toHaveLength(1)
    } finally {
      delete (navigator as any).locks
    }
  })
})
