import { useEffect, useRef, useState } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { getAccount } from 'wagmi/actions'
import { WagmiProvider, useAccount, useReadContract, useSignMessage, useSwitchChain, useWriteContract } from 'wagmi'
import { erc20Abi, formatUnits, parseUnits } from 'viem'
import { useAppKit, useDisconnect, useWalletInfo } from '@reown/appkit/react'
import WalletPanel from '@/components/trade/WalletPanel'
import { ERC20_TRANSFER_ABI, wagmiConfig } from '@/lib/wallet'
import * as trade from '@/services/trade.service'

const queryClient = new QueryClient()

// Must match paymentProofMessage() in server/src/services/bsc.service.js
const paymentProofMessage = (orderCode, address) =>
  `Ameritec Pre-IPO: I am paying order ${orderCode} from this wallet.\nWallet: ${address.toLowerCase()}\nSigning does not move any funds.`

const SIGN_TIMEOUT_MS = 90_000
const txKey = (orderId) => `ameritec:order-tx:${orderId}`

/** Rejects if a wallet request never answers (e.g. the wallet app was in front and the page's connection dropped). */
const withTimeout = (promise, ms, message) => {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

function friendlyError(err) {
  const text = `${err?.name ?? ''} ${err?.shortMessage ?? ''} ${err?.message ?? ''}`
  if (/reject|denied|cancel/i.test(text) || err?.code === 4001) return 'You cancelled the request in your wallet. Press the button to try again.'
  if (/insufficient/i.test(text)) return 'Your wallet doesn’t have enough USDT (or BNB for the network fee).'
  return err?.shortMessage ?? err?.message ?? 'Something went wrong. Please try again.'
}

function Inner({ order, method, onSubmitted, autoOpen }) {
  const { open } = useAppKit()
  const { disconnect } = useDisconnect()
  const { walletInfo } = useWalletInfo()
  const { address, isConnected, chainId } = useAccount()
  const { switchChainAsync } = useSwitchChain()
  const { writeContractAsync } = useWriteContract()
  const { signMessageAsync } = useSignMessage()
  const [busy, setBusy] = useState(null) // 'signing' | 'sending' | 'submitting'
  const [error, setError] = useState('')
  // Once the transfer is on-chain we only ever need to (re)submit it, never send again. Kept across page reloads.
  const [sentHash, setSentHash] = useState(() => localStorage.getItem(txKey(order.id)))
  // Wallet address the server already holds a signature for (ownership proof, given before any USDT moves)
  const [confirmedAddress, setConfirmedAddress] = useState(null)

  // Show the wallet list straight away so the customer only has to pick theirs
  const opened = useRef(false)
  useEffect(() => {
    if (!autoOpen || isConnected || opened.current) return
    opened.current = true
    open()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const { data: rawBalance } = useReadContract({
    abi: erc20Abi,
    address: method.contract,
    functionName: 'balanceOf',
    args: [address],
    chainId: method.chainId,
    query: { enabled: isConnected && !!address, refetchInterval: 15_000 },
  })
  const balance = rawBalance == null ? null : Number(formatUnits(rawBalance, method.decimals))

  const submit = async (txHash) => {
    setBusy('submitting')
    try {
      const { order: updated } = await trade.submitPayment(order.id, { method: 'bep20', txHash })
      localStorage.removeItem(txKey(order.id))
      onSubmitted(updated)
    } catch (err) {
      setError(err.details?.txHash ?? friendlyError(err))
    } finally {
      setBusy(null)
    }
  }

  const pay = async () => {
    setError('')
    if (sentHash) return submit(sentHash)
    setBusy('signing')
    try {
      if (chainId !== method.chainId) await switchChainAsync({ chainId: method.chainId })

      // 1. Prove we control this wallet BEFORE any money moves: if the wallet can't sign, nothing is lost
      const payer = address.toLowerCase()
      if (confirmedAddress !== payer) {
        const signature = await withTimeout(
          signMessageAsync({ message: paymentProofMessage(order.orderCode, payer) }),
          SIGN_TIMEOUT_MS,
          'Your wallet did not respond to the signature request. Open your wallet, check for a pending request, then press the button again.',
        )
        await trade.setPayer(order.id, { fromAddress: payer, signature })
        setConfirmedAddress(payer)
      }

      // 2. The account must not have changed in the wallet meanwhile, or the transfer would come from an unconfirmed address
      if (getAccount(wagmiConfig).address?.toLowerCase() !== payer) {
        setConfirmedAddress(null)
        throw new Error('The wallet account changed. Please press the button again to confirm the new account.')
      }

      setBusy('sending')
      const hash = await writeContractAsync({
        abi: ERC20_TRANSFER_ABI,
        address: method.contract,
        functionName: 'transfer',
        args: [method.address, parseUnits(order.amount.toFixed(2), method.decimals)],
        chainId: method.chainId,
      })
      localStorage.setItem(txKey(order.id), hash)
      setSentHash(hash)
      await submit(hash)
    } catch (err) {
      setError(err.details?.signature ?? friendlyError(err))
      setBusy(null)
    }
  }

  return (
    <WalletPanel
      amount={order.amount}
      address={isConnected ? address : null}
      walletName={walletInfo?.name}
      walletIcon={walletInfo?.icon}
      networkOk={chainId === method.chainId}
      balance={balance}
      busy={busy}
      error={error}
      sentHash={sentHash}
      onConnect={() => open()}
      onChange={() => open()}
      onDisconnect={() => disconnect()}
      onPay={pay}
    />
  )
}

/** "Pay with wallet": connect through WalletConnect, send the USDT transfer, hand the tx hash to the server. */
export default function WalletPayment(props) {
  return (
    <WagmiProvider config={wagmiConfig}>
      <QueryClientProvider client={queryClient}>
        <Inner {...props} />
      </QueryClientProvider>
    </WagmiProvider>
  )
}
