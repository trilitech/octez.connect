import { createRoot } from 'react-dom/client'
import { useEffect, useState } from 'react'
import { Subject, Subscription } from '../../utils/subject'
import { AlertConfig, ConfigurableAlertProps } from '../common'
import PairingAlert from './components/pairing-alert'
import InfoAlert from './components/info-alert'
import { getColorMode } from '../../utils/colorMode'

// Import the bundled CSS as a raw string
import cssText from './aggregated.css'

let initDone: boolean = false
const show$ = new Subject<boolean>()
const config$ = new Subject<AlertConfig>()

const createAlert = (config: AlertConfig) => {
  // Create the host element
  const el = document.createElement('beacon-alert')
  document.body.prepend(el)

  // Attach an open Shadow DOM to the host element
  const shadowRoot = el.attachShadow({ mode: 'open' })

  // Inject the bundled CSS into the shadow root
  const styleEl: any = document.createElement('style')
  styleEl.textContent = cssText
  shadowRoot.appendChild(styleEl)

  // Create a container for React to render into
  const container = document.createElement('div')
  shadowRoot.appendChild(container)

  // Render the Alert into the Shadow DOM
  setTimeout(() => createRoot(container).render(<AlertRoot {...config} />), 50)
  initDone = true
}

const openAlert = (config: AlertConfig) => {
  initDone ? config$.next(config) : createAlert(config)
  show$.next(true)
}

/**
 * @deprecated No-op. The built-in bug report form was removed because its backend (papers.tech)
 * has been shut down. Kept only so existing imports keep compiling; it will be removed in a
 * future major release.
 */
const openBugReport = () => {
  // intentionally empty
}

const closeAlert = () => {
  show$.next(false)
}

/**
 * @deprecated use `closeAlert` instead
 */
const closeAlerts = () => {
  closeAlert()
}

const AlertRoot = (props: AlertConfig) => {
  const [isOpen, setIsOpen] = useState(true)
  const [mount, setMount] = useState(false)
  const [config, setConfig] = useState<AlertConfig>(props)

  useEffect(() => {
    const subs: Subscription[] = []
    subs.push(show$.subscribe((value) => setIsOpen(value)))
    subs.push(config$.subscribe((value) => setConfig(value)))
    return () => subs.forEach((sub) => sub.unsubscribe())
  }, [])

  useEffect(() => {
    // we need to wait a little before unmounting the component
    // because otherwise the "fade-out" animation
    // won't have enough time to play
    isOpen ? setMount(true) : setTimeout(() => setMount(false), 300)
  }, [isOpen])

  const onCloseHandler = () => {
    closeAlert()
    config.closeButtonCallback && config.closeButtonCallback()
  }

  const filteredProps: ConfigurableAlertProps = {
    ...config,
    onClose: onCloseHandler,
    open: isOpen,
    closeOnBackdropClick: true
  }

  const Alert = () => {
    return config.pairingPayload ? (
      <PairingAlert {...filteredProps} />
    ) : (
      <InfoAlert {...filteredProps} />
    )
  }

  return <div className={`theme__${getColorMode()}`}>{mount && <Alert />} </div>
}

export { openAlert, openBugReport, closeAlert, closeAlerts }
