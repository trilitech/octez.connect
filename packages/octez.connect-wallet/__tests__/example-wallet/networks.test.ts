import { BeaconErrorType, BeaconMessageType } from '@tezos-x/octez.connect-types'

/* eslint-disable @typescript-eslint/no-var-requires */
const formatter = require('../../../../examples/chrome-extension/src/beacon/BeaconMessageFormatter')
const networks = require('../../../../examples/chrome-extension/src/shared/networks')
/* eslint-enable @typescript-eslint/no-var-requires */

const MAINNET = networks.KNOWN_NETWORKS.mainnet.rpcUrl
const SHADOWNET = networks.KNOWN_NETWORKS.shadownet.rpcUrl

const operationNetwork = (network: unknown) =>
  formatter.toUIFormat({
    id: 'r1',
    type: BeaconMessageType.OperationRequest,
    operationDetails: [],
    network
  }).network

describe('example wallet: an operation never falls back to mainnet', () => {
  it.each([
    ['a known network', { type: 'shadownet' }, SHADOWNET],
    ['mainnet, when asked for', { type: 'mainnet' }, MAINNET],
    ['a Shadownet chain id', 'tezos:NetXsqzbfFenSTS', SHADOWNET],
    ['a mainnet chain id', 'tezos:NetXdQprcVkpaWU', MAINNET],
    [
      'a custom network with an RPC',
      { type: 'custom', rpcUrl: 'https://rpc.test' },
      'https://rpc.test'
    ]
  ])('accepts %s', (_name, network, rpcUrl) => {
    expect(operationNetwork(network).rpcUrl).toBe(rpcUrl)
  })

  it.each([
    ['no network', undefined],
    ['a network without a type', {}],
    ['an unknown network', { type: 'ghostnet' }],
    ['an unknown chain id', 'tezos:NetXnHfVqm9iesp'],
    ['a custom network without an RPC', { type: 'custom' }]
  ])('refuses %s', (_name, network) => {
    expect(() => operationNetwork(network)).toThrow(
      expect.objectContaining({ errorType: BeaconErrorType.NETWORK_NOT_SUPPORTED })
    )
  })
})

it('example wallet: the explorer link of an unknown network is not a mainnet link', () => {
  expect(networks.getExplorerUrl('tz1', 'weeklynet')).toBe('#')
})
