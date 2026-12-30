import { BeaconError } from '../../src/errors/BeaconError'
import { BEACON_ERROR_CODES } from '../../src/errors/error-codes'
import { PeerNotPairedBeaconError } from '../../src/errors/PeerNotPairedBeaconError'

describe('PeerNotPairedBeaconError', () => {
  it('is a BeaconError that can be told apart by class, name and errorCode', () => {
    const err = new PeerNotPairedBeaconError()

    expect(err).toBeInstanceOf(PeerNotPairedBeaconError)
    expect(err).toBeInstanceOf(BeaconError)
    expect(err).toBeInstanceOf(Error)
    expect(err.name).toBe('PeerNotPairedBeaconError')
    expect(err.errorCode).toBe(BEACON_ERROR_CODES.PEER_NOT_PAIRED)
    expect(err.code).toBe('PEER_NOT_PAIRED')
  })

  it('says that nothing was sent', () => {
    expect(new PeerNotPairedBeaconError().message).toContain(
      'No paired dApp was found for this request; nothing was sent'
    )
  })
})
