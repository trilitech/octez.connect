/**
 * Opens a wallet's deep link (a custom scheme such as `signet://…`) from the current page by
 * clicking a detached anchor, without opening a new tab. A custom-scheme link hands off to the
 * wallet app and leaves the dApp page as it is; opened with `window.open(link, '_blank')`,
 * Safari on macOS first opens a new tab and leaves it behind, empty, once the app has the link.
 */
export const openDeepLink = (link: string): void => {
  const a = document.createElement('a')
  a.setAttribute('href', link)
  a.setAttribute('rel', 'noopener')
  a.dispatchEvent(new MouseEvent('click', { view: window, bubbles: true, cancelable: true }))
}
