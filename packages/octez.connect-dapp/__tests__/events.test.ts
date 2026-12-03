import { openAlert, openToast } from '@tezos-x/octez.connect-ui'
import { BeaconEvent, defaultEventCallbacks } from '../src/events'

jest.mock('@tezos-x/octez.connect-ui', () => ({
  closeAlert: jest.fn(),
  closeToast: jest.fn(),
  isMobile: jest.fn().mockReturnValue(false),
  isMobileOS: jest.fn().mockReturnValue(false),
  openAlert: jest.fn(),
  openToast: jest.fn()
}))

// The bug report form and its papers.tech backend were removed; none of the default UI
// callbacks may offer a way to open it any more.
describe('default event callbacks (retired bug report)', () => {
  it('shows a generic error without a "Send Report" button', async () => {
    await defaultEventCallbacks[BeaconEvent.GENERIC_ERROR]({ message: 'Connection failed' } as any)

    expect(openAlert).toHaveBeenCalledTimes(1)
    const config = (openAlert as jest.Mock).mock.calls[0][0]
    expect(config.title).toBe('Connection failed')
    expect(config.body).toBe('Please try again.')
    expect(config.buttons).toBeUndefined()
  })

  it('shows the "request sent" toast without a bug report action', async () => {
    await defaultEventCallbacks[BeaconEvent.PERMISSION_REQUEST_SENT]({
      walletInfo: { name: 'Wallet' },
      extraInfo: { resetCallback: jest.fn() }
    } as any)

    expect(openToast).toHaveBeenCalledTimes(1)
    const { actions } = (openToast as jest.Mock).mock.calls[0][0]
    expect(actions.map((a: { text: string }) => a.text)).not.toContainEqual(
      expect.stringMatching(/report a bug/i)
    )
  })

  it('keeps the deprecated OPEN_BUG_REPORT event as a no-op', async () => {
    await defaultEventCallbacks[BeaconEvent.OPEN_BUG_REPORT](undefined)

    expect(openAlert).not.toHaveBeenCalled()
    expect(openToast).not.toHaveBeenCalled()
  })
})
