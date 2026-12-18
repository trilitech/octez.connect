// The papers.tech backend (metrics + bug reports) has been shut down. The SDK must not call it,
// offer the bug report form, or create the local metrics/user-id state that fed it, and it must
// delete that state if an older SDK version left it behind.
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
      // A user who had metrics enabled with an older SDK version: seed the data it left behind on
      // a same-origin page that does not load the SDK. The connection is closed, or it would
      // block the SDK's delete.
      await page.goto('http://localhost:1234/index.html')
      await page.evaluate(async () => {
        localStorage.setItem('beacon:enable_metrics', 'true')
        localStorage.setItem('beacon:user-id', 'old-user-id')
        await new Promise<void>((resolve, reject) => {
          const request = indexedDB.open('beacon')
          request.onupgradeneeded = () => {
            request.result.createObjectStore('bug_report')
            request.result.createObjectStore('metrics')
          }
          request.onsuccess = () => {
            const db = request.result
            const tx = db.transaction('metrics', 'readwrite')
            tx.objectStore('metrics').put('old-metric', 'key')
            tx.oncomplete = () => {
              db.close()
              resolve()
            }
            tx.onerror = () => reject(tx.error)
          }
          request.onerror = () => reject(request.error)
        })
      })
      expect(
        await page.evaluate(async () => (await indexedDB.databases()).map((db) => db.name))
      ).toContain('beacon')
    }

    await page.goto('http://localhost:1234/dapp.html')

    // The SDK deletes the old data on init (asynchronously).
    await expect
      .poll(() =>
        page.evaluate(async () => ({
          enableMetrics: localStorage.getItem('beacon:enable_metrics'),
          userId: localStorage.getItem('beacon:user-id'),
          databases: (await indexedDB.databases()).map((db) => db.name)
        }))
      )
      .toEqual({
        enableMetrics: null,
        userId: null,
        databases: expect.not.arrayContaining(['beacon'])
      })

    await page.click('#requestPermission')

    const alert = page.locator('div.alert-wrapper-show')
    await expect(alert).toBeVisible()
    await expect(alert.getByRole('heading', { name: 'Connect Wallet' })).toBeVisible()
    await expect(alert.getByText(RETIRED_REPORT_TEXT)).toHaveCount(0)
    await expect(alert.locator('form')).toHaveCount(0)

    // Still nothing re-created after pairing starts.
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
