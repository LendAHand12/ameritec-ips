// Status labels for the commission ledger and withdrawal requests (server WalletTransaction.js, Withdrawal.js)
export const COMMISSION_STATUS = {
  available: { label: 'Available', tone: 'success' },
  pending: { label: 'Pending KYC', tone: 'warning' },
}

export const WITHDRAWAL_STATUS = {
  pending: { label: 'Awaiting payment', tone: 'warning' },
  paid: { label: 'Paid', tone: 'success' },
  rejected: { label: 'Rejected', tone: 'danger' },
}

export const shortAddress = (a = '') => `${a.slice(0, 8)}…${a.slice(-6)}`
