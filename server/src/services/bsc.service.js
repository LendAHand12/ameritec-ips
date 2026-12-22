import { verifyMessage } from 'viem'
import env from '../config/env.js'

// keccak256("Transfer(address,address,uint256)")
const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef'

async function rpc(method, params) {
  let res
  for (let attempt = 0; attempt < 4; attempt++) {
    res = await fetch(env.bsc.rpcUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: AbortSignal.timeout(15_000),
    })
    if (res.status !== 429) break
    await new Promise((resolve) => setTimeout(resolve, 500 * 2 ** attempt)) // rate limited: back off and retry
  }
  if (!res.ok) throw new Error(`BSC RPC HTTP ${res.status}`)
  const body = await res.json()
  if (body.error) throw new Error(`BSC RPC: ${body.error.message}`)
  return body.result
}

const topicToAddress = (topic) => `0x${topic.slice(-40)}`.toLowerCase()

/**
 * The text the customer's wallet signs BEFORE sending the USDT, to prove they control the address that will pay.
 * The chain check then only counts tokens that left this address. Keep in sync with the client.
 */
export const paymentProofMessage = (orderCode, address) =>
  `Ameritec Pre-IPO: I am paying order ${orderCode} from this wallet.\nWallet: ${address.toLowerCase()}\nSigning does not move any funds.`

/** True when `signature` is `address`'s signature over the payment proof for this order. */
export async function verifyPaymentProof({ orderCode, fromAddress, signature }) {
  try {
    return await verifyMessage({ address: fromAddress, message: paymentProofMessage(orderCode, fromAddress), signature })
  } catch {
    return false
  }
}

/**
 * Checks that `txHash` is a successful USDT (BEP20) transfer of at least `minAmountCents` to `toAddress`,
 * mined no earlier than `notBefore`.
 *
 * @returns {{ state: 'verified' | 'pending' | 'invalid', reason?: string, amountCents?: number, confirmations?: number }}
 * 'pending' = not mined yet or not enough confirmations — check again later.
 */
export async function verifyUsdtPayment({ txHash, toAddress, minAmountCents, notBefore, fromAddress }) {
  const receipt = await rpc('eth_getTransactionReceipt', [txHash])
  if (!receipt) {
    // Unknown or still in the mempool
    const tx = await rpc('eth_getTransactionByHash', [txHash])
    return tx ? { state: 'pending', reason: 'Transaction is not mined yet' } : { state: 'pending', reason: 'Transaction not found yet' }
  }
  if (receipt.status !== '0x1') return { state: 'invalid', reason: 'The transaction failed on-chain' }

  const usdt = env.bsc.usdtContract.toLowerCase()
  const to = toAddress.toLowerCase()
  const from = fromAddress?.toLowerCase()
  const transfers = receipt.logs.filter(
    (log) => log.address.toLowerCase() === usdt && log.topics[0] === TRANSFER_TOPIC && topicToAddress(log.topics[2] ?? '') === to,
  )
  // When we know who paid, only count tokens that left that wallet
  const received = transfers
    .filter((log) => !from || topicToAddress(log.topics[1] ?? '') === from)
    .reduce((sum, log) => sum + BigInt(log.data), 0n)

  if (received === 0n) {
    const reason = transfers.length
      ? 'The USDT in this transaction was not sent from the wallet that submitted the payment'
      : 'No USDT (BEP20) transfer to the payment address found in this transaction'
    return { state: 'invalid', reason }
  }

  // USDT on BSC has 18 decimals; 1 cent = 10^16 units
  const receivedCents = Number(received / 10n ** 16n)
  if (receivedCents < minAmountCents) {
    return { state: 'invalid', reason: `Amount received (${(receivedCents / 100).toFixed(2)} USDT) is less than the order total`, amountCents: receivedCents }
  }

  const block = await rpc('eth_getBlockByNumber', [receipt.blockNumber, false])
  if (notBefore && Number(BigInt(block.timestamp)) * 1000 < notBefore.getTime()) {
    return { state: 'invalid', reason: 'This transaction was made before the order was created' }
  }

  const latest = BigInt(await rpc('eth_blockNumber', []))
  const confirmations = Number(latest - BigInt(receipt.blockNumber)) + 1
  if (confirmations < env.bsc.minConfirmations) {
    return { state: 'pending', reason: `Waiting for confirmations (${confirmations}/${env.bsc.minConfirmations})`, amountCents: receivedCents, confirmations }
  }

  return { state: 'verified', amountCents: receivedCents, confirmations }
}
