import { useEffect, useRef, useState } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { getAccount, waitForTransactionReceipt } from 'wagmi/actions'
import { WagmiProvider, useAccount, useReadContract, useSwitchChain, useWriteContract } from 'wagmi'
import { erc20Abi, formatUnits, isAddress, parseUnits } from 'viem'
import { useAppKit, useDisconnect, useWalletInfo } from '@reown/appkit/react'
import { CopyIcon } from 'lucide-react'
import { toast } from 'sonner'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import WalletPanel from '@/components/trade/WalletPanel'
import { ERC20_TRANSFER_ABI, wagmiConfig } from '@/lib/wallet'
import { listWithdrawals, markWithdrawalPaid } from '@/services/admin.service'

const queryClient = new QueryClient()
// Once the transfer is on the chain it must only ever be recorded, never sent again. Kept across reloads.
const txKey = (id) => `ameritec:withdrawal-tx:${id}`

function friendlyError(err) {
  const text = `${err?.name ?? ''} ${err?.shortMessage ?? ''} ${err?.message ?? ''}`
  if (/reject|denied|cancel/i.test(text) || err?.code === 4001) return 'You cancelled the request in your wallet. Nothing was sent. Press the button to try again.'
  if (/insufficient/i.test(text)) return 'Your wallet doesn’t have enough USDT (or BNB for the network fee).'
  return err?.details?.txHash ?? err?.shortMessage ?? err?.message ?? 'Something went wrong. Please try again.'
}

function Inner({ withdrawal, chain, onClose, onDone }) {
  // What is sent: the requested amount minus the withdrawal fee
  const net = withdrawal.net ?? withdrawal.amount
  const { open } = useAppKit()
  const { disconnect } = useDisconnect()
  const { walletInfo } = useWalletInfo()
  const { address, isConnected, chainId } = useAccount()
  const { switchChainAsync } = useSwitchChain()
  const { writeContractAsync } = useWriteContract()
  const [busy, setBusy] = useState(null) // 'sending' | 'submitting'
  const [error, setError] = useState('')
  const [sentHash, setSentHash] = useState(() => localStorage.getItem(txKey(withdrawal.id)))

  // Show the wallet list straight away, as the customer's payment page does
  const opened = useRef(false)
  useEffect(() => {
    if (isConnected || opened.current) return
    opened.current = true
    open()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const { data: rawBalance } = useReadContract({
    abi: erc20Abi,
    address: chain.contract,
    functionName: 'balanceOf',
    args: [address],
    chainId: chain.id,
    query: { enabled: isConnected && !!address, refetchInterval: 15_000 },
  })
  const balance = rawBalance == null ? null : Number(formatUnits(rawBalance, chain.decimals))

  /** The transfer was sent: once it is mined, mark the request paid with its hash. */
  const record = async (hash) => {
    setBusy('submitting')
    const receipt = await waitForTransactionReceipt(wagmiConfig, { hash, chainId: chain.id, timeout: 90_000 }).catch(() => null)
    if (receipt && receipt.status !== 'success') {
      // The network rejected it, so no USDT moved: forget it and let the admin pay again
      localStorage.removeItem(txKey(withdrawal.id))
      setSentHash(null)
      throw new Error('The transfer failed on the network, so no USDT was sent. Press the button to try again.')
    }
    if (!receipt) throw new Error('The transfer is taking long to confirm. Press the button to check again. Your USDT will not be sent twice.')
    await markWithdrawalPaid(withdrawal.id, hash)
    localStorage.removeItem(txKey(withdrawal.id))
    toast.success(`${withdrawal.code} paid. Transaction recorded.`)
    onDone()
  }

  const pay = async () => {
    setError('')
    try {
      if (sentHash) return await record(sentHash)
      setBusy('sending')

      // Someone else may have paid or rejected it since this page loaded: never send money twice
      const fresh = (await listWithdrawals({ q: withdrawal.code, limit: 1 })).data?.[0]
      if (!fresh || fresh.status !== 'pending') throw new Error('This request was already handled by someone else. Close this window to refresh the list.')
      if (fresh.address.toLowerCase() !== withdrawal.address.toLowerCase() || fresh.net !== net) {
        throw new Error('This request changed. Close this window and open it again.')
      }
      if (!isAddress(withdrawal.address)) throw new Error('The destination wallet address is not valid.')

      const payer = address.toLowerCase()
      if (chainId !== chain.id) await switchChainAsync({ chainId: chain.id })
      // The account must be the one the admin saw when pressing the button
      if (getAccount(wagmiConfig).address?.toLowerCase() !== payer) throw new Error('The wallet account changed. Check it and press the button again.')

      const hash = await writeContractAsync({
        abi: ERC20_TRANSFER_ABI,
        address: chain.contract,
        functionName: 'transfer',
        args: [withdrawal.address, parseUnits(net.toFixed(2), chain.decimals)],
        chainId: chain.id,
      })
      localStorage.setItem(txKey(withdrawal.id), hash)
      setSentHash(hash)
      await record(hash)
    } catch (err) {
      setError(friendlyError(err))
    } finally {
      setBusy(null)
    }
  }

  return (
    // Not modal: the wallet-list popup opens above this window and must stay clickable
    <Dialog open modal={false} onOpenChange={(o) => !o && !busy && onClose()}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-lg" showCloseButton={!busy}>
        <DialogHeader>
          <DialogTitle className="text-subheading font-bold">Pay {withdrawal.code}</DialogTitle>
          <DialogDescription>Connect your wallet, then confirm the transfer. The request is marked paid, with the transaction hash, once it is sent.</DialogDescription>
        </DialogHeader>

        <div className="rounded-lg border bg-muted/50 p-3 text-caption">
          {withdrawal.fee > 0 && (
            <p className="pb-2 text-muted-foreground tabular-nums">
              Requested {withdrawal.amount.toFixed(2)} − {withdrawal.fee.toFixed(2)} withdrawal fee = <span className="font-semibold text-foreground">{net.toFixed(2)} USDT to send</span>
            </p>
          )}
          <p className="text-muted-foreground">Sending to {withdrawal.user?.fullName ?? 'the user'}</p>
          <p className="flex items-start gap-2 font-mono text-title font-semibold break-all">
            {withdrawal.address}
            <button
              type="button"
              aria-label="Copy address"
              className="mt-0.5 shrink-0 text-primary"
              onClick={() => navigator.clipboard.writeText(withdrawal.address).then(() => toast.success('Address copied'))}
            >
              <CopyIcon className="size-4" />
            </button>
          </p>
        </div>

        <WalletPanel
          amount={net}
          address={isConnected ? address : null}
          walletName={walletInfo?.name}
          walletIcon={walletInfo?.icon}
          networkOk={chainId === chain.id}
          balance={balance}
          busy={busy}
          error={error}
          sentHash={sentHash}
          finishingTitle="Recording the payment…"
          finishingText="The transfer was sent. We are waiting for the network, then the request is marked paid. Don’t close this window."
          submitLabel="Record payment"
          onConnect={() => open()}
          onChange={() => open()}
          onDisconnect={() => disconnect()}
          onPay={pay}
        />
      </DialogContent>
    </Dialog>
  )
}

/** Pays a withdrawal from the admin's own wallet the way a customer pays an order, then marks it paid with the transaction hash. */
export default function PayWithWalletDialog(props) {
  return (
    <WagmiProvider config={wagmiConfig}>
      <QueryClientProvider client={queryClient}>
        <Inner {...props} />
      </QueryClientProvider>
    </WagmiProvider>
  )
}
