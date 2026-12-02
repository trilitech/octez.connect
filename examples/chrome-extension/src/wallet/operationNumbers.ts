/**
 * Reads a numeric operation field (amount, fee, gas or storage limit, balance) from a dApp request.
 *
 * Tezos sends these as decimal strings. Only plain digits are accepted, as in the approval modal:
 * `Number()` would also read "1e9", "0x10" or " 5", so the wallet could sign an amount other than
 * the one the user saw. Anything else is refused, and the request with it.
 */
export function parseOperationNumber(field: string, value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined
  if (typeof value !== 'string' || !/^\d+$/.test(value)) {
    throw new Error(`Invalid ${field}: expected a decimal string of digits`)
  }
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed)) {
    throw new Error(`Invalid ${field}: too large`)
  }
  return parsed
}
