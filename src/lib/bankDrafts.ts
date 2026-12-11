// Bank feed drafts (Jen RULED 2026-12-11, Decisions #160): the feed only
// ever makes drafts, Judah confirms every entry himself, nothing posts on
// its own. Pure logic here; the database holds the same fences in migration
// 023, so the screen is never the only guard.

export type BankDraftStatus = "draft" | "confirmed" | "rejected";

export interface BankDraft {
  id: string;
  owner_id: string;
  plaid_transaction_id: string;
  pending_transaction_id: string | null;
  movement_key: string;
  happened_on: string;
  /** Plaid sign: positive is money out, negative is money in. */
  amount: number;
  name: string;
  pending: boolean;
  status: BankDraftStatus;
  category: string | null;
  books_expense_id: string | null;
}

/** Pending and posted are two faces of one movement, never two entries. */
export function movementKey(transactionId: string, pendingTransactionId?: string | null): string {
  const pending = (pendingTransactionId ?? "").trim();
  return pending ? pending : transactionId;
}

export function isMoneyOut(d: Pick<BankDraft, "amount">): boolean {
  return Number(d.amount) > 0;
}

/**
 * What drafts add to the books: nothing, ever. Only a confirmed money-out
 * draft reaches totals, and it does so as a real expenses row, counted
 * there and not here. Confirmed money in also stays out: the sale was
 * already booked, so booking the deposit would double count it.
 */
export function draftContributionToTotals(_drafts: BankDraft[]): number {
  return 0;
}

export function standingDrafts(drafts: BankDraft[]): BankDraft[] {
  return drafts
    .filter((d) => d.status === "draft")
    .sort((a, b) => (a.happened_on < b.happened_on ? 1 : a.happened_on > b.happened_on ? -1 : 0));
}

/** One row per movement; a posted face wins over its pending face. */
export function dedupeMovements<T extends { plaid_transaction_id: string; pending_transaction_id: string | null; pending: boolean }>(rows: T[]): T[] {
  const byKey = new Map<string, T>();
  for (const row of rows) {
    const key = movementKey(row.plaid_transaction_id, row.pending_transaction_id);
    const held = byKey.get(key);
    if (!held || (held.pending && !row.pending)) byKey.set(key, row);
  }
  return [...byKey.values()];
}

/**
 * Confirm waits for the posted face. A pending amount and date are
 * provisional (a hold, a tip not yet added), and ingest never touches a
 * decided draft, so confirming the pending face would freeze those
 * provisional values into the books for good. Migration 023 refuses it in
 * the database too. Rejecting is different: not TCG is a decision about
 * the movement itself, so it stays open while pending, which is also the
 * only exit for a hold that never posts.
 */
export function isConfirmable(d: Pick<BankDraft, "pending" | "status">): boolean {
  return d.status === "draft" && !d.pending;
}

/** The screen half of Judah-only; migration 023 refuses everyone else too. */
export function canDecide(userId: string | null, confirmerUserId: string | null | undefined): boolean {
  return !!userId && !!confirmerUserId && userId === confirmerUserId;
}

export function draftLine(d: BankDraft): string {
  const dollars = Math.abs(Number(d.amount)).toFixed(2);
  const face = d.pending ? " (still pending at the bank)" : "";
  return isMoneyOut(d)
    ? `$${dollars} out, ${d.name || "bank row"}, ${d.happened_on}${face}`
    : `$${dollars} in, ${d.name || "bank row"}, ${d.happened_on}${face}`;
}
