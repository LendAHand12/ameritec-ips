import { useState } from "react";
import { useOutletContext } from "react-router-dom";
import { EyeOffIcon, MailWarningIcon, Trash2Icon } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import Pagination from "@/components/admin/Pagination";
import UserLink from "@/components/admin/UserLink";
import StatusBadge from "@/components/dashboard/StatusBadge";
import { useAdminAuth } from "@/hooks/useAdminAuth";
import { useAsync } from "@/hooks/useAsync";
import { KYC_STATUS } from "@/lib/adminUsers";
import { formatDateTime24, formatInt } from "@/lib/format";
import { cn } from "@/lib/utils";
import {
  deleteNoShareUser,
  keepNoShareUser,
  listNoShareUsers,
} from "@/services/admin.service";

const PAGE_SIZE = 10;
const th =
  "border-y border-divider bg-muted px-2.5 py-[11.25px] text-left text-caption font-semibold whitespace-nowrap text-muted-foreground";
const td = "border-b border-divider px-2.5 py-[11.25px] align-top";

function DeleteDialog({ user, onClose, onDone }) {
  const [reason, setReason] = useState("");
  const [saving, setSaving] = useState(false);
  const submit = async (e) => {
    e.preventDefault();
    setSaving(true);
    try {
      const { data } = await deleteNoShareUser(
        user.id,
        reason.trim() || undefined,
      );
      toast.success(
        `${user.fullName} deleted${data?.orphaned ? ` · ${data.orphaned} referred user(s) now have no referrer` : ""}`,
      );
      onDone();
    } catch (err) {
      toast.error(err.message ?? "Could not delete this user");
      setSaving(false);
    }
  };
  return (
    <Dialog open onOpenChange={(o) => !o && !saving && onClose()}>
      <DialogContent className="sm:max-w-md">
        <form onSubmit={submit} className="space-y-4">
          <DialogHeader>
            <DialogTitle className="text-subheading font-bold">
              Delete {user.fullName}?
            </DialogTitle>
            <DialogDescription>
              The account is soft-deleted: it can no longer sign in, and its
              email and phone can be used again.
            </DialogDescription>
          </DialogHeader>
          {user.referralsCount > 0 && (
            <p className="rounded-lg border border-warning/30 bg-warning-soft p-3 text-caption">
              This user referred {user.referralsCount}{" "}
              {user.referralsCount > 1 ? "people" : "person"}. They will be left
              with no referrer.
            </p>
          )}
          {user.inFlightOrders > 0 && (
            <p className="rounded-lg border border-warning/30 bg-warning-soft p-3 text-caption">
              This user has {user.inFlightOrders} order{user.inFlightOrders > 1 ? 's' : ''} being paid or awaiting review. Deleting cancels {user.inFlightOrders > 1 ? 'them' : 'it'}: make sure no payment was received.
            </p>
          )}
          {!user.emailVerified && (
            <p className="rounded-lg border bg-muted/50 p-3 text-caption text-muted-foreground">
              Email not verified: their uploaded ID photos are removed too.
            </p>
          )}
          <div className="space-y-1.5">
            <label htmlFor="ns-reason" className="text-caption font-semibold">
              Reason{" "}
              <span className="font-normal text-muted-foreground">
                (internal, optional)
              </span>
            </label>
            <Textarea
              id="ns-reason"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              maxLength={500}
              rows={3}
            />
          </div>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={onClose}
              disabled={saving}
            >
              Cancel
            </Button>
            <Button type="submit" variant="destructive" disabled={saving}>
              {saving && <Spinner />}
              Delete user
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** Accounts past the deadline with no shares: for each, why deleting it needs care, then Delete or Keep. */
export default function NoShareUsers() {
  const { refreshStats } = useOutletContext();
  const { can } = useAdminAuth();
  const canManage = can("users:manage");
  const [page, setPage] = useState(1);
  const [version, setVersion] = useState(0);
  const [deleting, setDeleting] = useState(null);
  const [keeping, setKeeping] = useState(null);
  const { data, loading, error } = useAsync(
    () => listNoShareUsers({ page, limit: PAGE_SIZE }),
    [page, version],
  );
  const users = data?.data ?? [];
  const pagination = data?.pagination;

  const reload = () => {
    setDeleting(null);
    setVersion((v) => v + 1);
    refreshStats?.();
  };
  const keep = async (u) => {
    setKeeping(u.id);
    try {
      await keepNoShareUser(u.id);
      toast.success(`${u.fullName} kept: removed from this list`);
      reload();
    } catch (err) {
      toast.error(err.message ?? "Could not update this user");
    } finally {
      setKeeping(null);
    }
  };

  const from = pagination ? (pagination.page - 1) * pagination.limit + 1 : 0;
  const to = pagination
    ? Math.min(pagination.page * pagination.limit, pagination.total)
    : 0;

  return (
    <section className="mt-[12.5px] overflow-hidden rounded-[11.25px] border bg-card shadow-[0_1.25px_1.25px_rgb(0_0_0/0.04)]">
      <p className="border-b border-divider bg-muted px-[18.75px] py-[13.75px] text-title text-muted-foreground">
        Users registered more than 48 hours ago who still have no shares (bought
        or credited by an admin). Delete the account, or keep it to remove it
        from this list.
      </p>
      <div
        className={cn(
          "overflow-x-auto transition-opacity",
          loading && data && "opacity-50",
        )}
      >
        <table className="w-full min-w-[960px] border-collapse">
          <thead>
            <tr>
              <th className={`${th} pl-5`}>Investor</th>
              <th className={th}>Registered</th>
              <th className={th}>Referred By</th>
              <th className={th}>Notes</th>
              <th className={th}>Action</th>
            </tr>
          </thead>
          <tbody>
            {users.map((u) => {
              const kyc = KYC_STATUS[u.kycStatus];
              return (
                <tr key={u.id} className="transition-colors hover:bg-muted/40">
                  <td className={`${td} pl-5`}>
                    <p className="text-title font-semibold">
                      <UserLink user={u} />
                    </p>
                    <p className="text-caption text-muted-foreground">
                      {u.email}
                    </p>
                    <p className="text-caption text-muted-foreground">
                      {u.referralCode}
                    </p>
                  </td>
                  <td className={`${td} text-title text-muted-foreground`}>
                    {formatDateTime24(u.registeredAt)}
                    <p className="text-caption">
                      {formatInt(u.hoursSinceRegistered)}h ago
                    </p>
                  </td>
                  <td className={td}>
                    {u.referredBy ? (
                      <p className="text-title font-semibold">
                        <UserLink user={u.referredBy} />
                      </p>
                    ) : (
                      <span className="text-subtle">—</span>
                    )}
                  </td>
                  <td className={td}>
                    <div className="flex flex-wrap gap-1.5">
                      {!u.emailVerified && (
                        <StatusBadge tone="danger" icon={false}>
                          <MailWarningIcon className="size-4" />
                          Email not verified
                        </StatusBadge>
                      )}
                      {u.referralsCount > 0 ? (
                        <StatusBadge tone="warning" icon={false}>
                          Referred {u.referralsCount}{" "}
                          {u.referralsCount > 1 ? "people" : "person"}
                        </StatusBadge>
                      ) : (
                        <StatusBadge tone="neutral" icon={false}>
                          No referrals
                        </StatusBadge>
                      )}
                      {u.emailVerified && kyc && (
                        <StatusBadge tone={kyc.tone} icon={false}>
                          {kyc.label}
                        </StatusBadge>
                      )}
                      {u.accountStatus === "locked" && (
                        <StatusBadge tone="danger" icon={false}>
                          Locked
                        </StatusBadge>
                      )}
                      {u.inFlightOrders > 0 && (
                        <StatusBadge tone="warning" icon={false}>
                          {u.inFlightOrders} order
                          {u.inFlightOrders > 1 ? "s" : ""} paying / awaiting
                          review
                        </StatusBadge>
                      )}
                      {u.walletEntries > 0 && (
                        <StatusBadge tone="warning" icon={false}>
                          {u.walletEntries} wallet transaction
                          {u.walletEntries > 1 ? "s" : ""}
                        </StatusBadge>
                      )}
                      {u.withdrawals > 0 && (
                        <StatusBadge tone="warning" icon={false}>
                          {u.withdrawals} withdrawal
                          {u.withdrawals > 1 ? "s" : ""}
                        </StatusBadge>
                      )}
                    </div>
                    {!u.canDelete && (
                      <p className="pt-1.5 text-caption text-muted-foreground">
                        Has wallet activity: cannot be deleted from here.
                      </p>
                    )}
                  </td>
                  <td className={td}>
                    {canManage ? (
                      <div className="flex gap-2">
                        <Button
                          variant="outline"
                          className="h-[35px] rounded-lg px-[11.25px] text-title font-bold text-destructive"
                          disabled={!u.canDelete || keeping === u.id}
                          onClick={() => setDeleting(u)}
                        >
                          <Trash2Icon />
                          Delete
                        </Button>
                        <Button
                          variant="outline"
                          className="h-[35px] rounded-lg px-[11.25px] text-title font-bold"
                          disabled={keeping === u.id}
                          onClick={() => keep(u)}
                        >
                          {keeping === u.id ? <Spinner /> : <EyeOffIcon />}
                          Skip
                        </Button>
                      </div>
                    ) : (
                      <span className="text-subtle">—</span>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>

        {!data && loading && (
          <div className="flex justify-center py-16">
            <Spinner className="size-6 text-muted-foreground" />
          </div>
        )}
        {error && (
          <p className="py-12 text-center text-destructive">{error.message}</p>
        )}
        {data && !users.length && (
          <p className="py-12 text-center text-title text-muted-foreground">
            No users are waiting without shares.
          </p>
        )}
      </div>

      <div className="flex min-h-[60px] flex-wrap items-center justify-between gap-3 px-5 py-3">
        <p className="text-title text-muted-foreground">
          {pagination?.total
            ? `Showing ${formatInt(from)}–${formatInt(to)} of ${formatInt(pagination.total)} users`
            : ""}
        </p>
        {pagination && (
          <Pagination
            page={pagination.page}
            totalPages={pagination.totalPages}
            onChange={setPage}
          />
        )}
      </div>

      {deleting && (
        <DeleteDialog
          user={deleting}
          onClose={() => setDeleting(null)}
          onDone={reload}
        />
      )}
    </section>
  );
}
