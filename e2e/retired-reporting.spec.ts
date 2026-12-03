// The papers.tech backend (metrics + bug reports) has been shut down. The SDK must not call it,
// offer the bug report form, or create the local metrics/user-id state that fed it.
// Ported from ecadlabs/beacon-sdk-taquito-patches e2e/retired-reporting.spec.ts.
import { test, expect } from '@playwright/test'

const RETIRED_REPORT_TEXT = /report a bug|Send Report|report it to the octez\.connect team/i

for (const stalePreference of [false, true]) {
  test(`pairing and errors have no retired reporting path (stale metrics preference: ${stalePreference})`, async ({
    page
  }) => {
    const retiredRequests: string[] = []
    page.on('request', (request) => {
      const url = new URL(request.url())
      if (
        url.hostname.endsWith('papers.tech') ||
        url.pathname.includes('/bug-report/') ||
        url.pathname.includes('/performance-metrics/') ||
        url.pathname.includes('/enable-metrics')
      ) {
        retiredRequests.push(request.url())
      }
    })
    // Never let a request actually leave for the dead servers, even if a regression adds one.
    await page.route(/papers\.tech/, (route) => route.abort())

    if (stalePreference) {
      // A user who had metrics enabled with an older SDK version.
      await page.addInitScript(() => localStorage.setItem('beacon:enable_metrics', 'true'))
    }

    await page.goto('http://localhost:1234/dapp.html')
    await page.click('#requestPermission')

    const alert = page.locator('div.alert-wrapper-show')
    await expect(alert).toBeVisible()
    await expect(alert.getByRole('heading', { name: 'Connect Wallet' })).toBeVisible()
    await expect(alert.getByText(RETIRED_REPORT_TEXT)).toHaveCount(0)
    await expect(alert.locator('form')).toHaveCount(0)

    expect(await page.evaluate(() => localStorage.getItem('beacon:user-id'))).toBeNull()
    expect(
      await page.evaluate(async () => (await indexedDB.databases()).map((db) => db.name))
    ).not.toContain('beacon')

    // Close the pairing alert, then trigger an error alert (no active account).
    await alert.locator('div.button-icon').first().click()
    await expect(alert).toHaveCount(0)
    await page.click('#sendToSelf')
    const errorAlert = page.locator('div.alert-wrapper-show')
    await expect(errorAlert).toBeVisible()
    await expect(errorAlert.getByText(RETIRED_REPORT_TEXT)).toHaveCount(0)

    expect(retiredRequests).toEqual([])
  })
}
