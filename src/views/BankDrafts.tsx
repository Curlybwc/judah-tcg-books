import { useCallback, useEffect, useState } from "react";
import { useStore } from "../lib/store";
import { supabase } from "../lib/supabase";
import { canDecide, draftLine, isConfirmable, isMoneyOut, standingDrafts, type BankDraft } from "../lib/bankDrafts";

const CATEGORIES = ["supplies", "postage", "advertising", "other"] as const;

// Feed drafts, one at a time. No confirm-all button exists here on purpose:
// Jen ruled Judah confirms every entry, and migration 023 refuses anyone
// but the set's named confirmer even if this screen is bypassed.
export default function BankDrafts() {
  const { ownerId, userId, remote, sets, reload } = useStore();
  const [drafts, setDrafts] = useState<BankDraft[]>([]);
  const [category, setCategory] = useState<Record<string, string>>({});
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const set = sets.find((s) => s.id === ownerId);
  const confirmer = set?.feed_confirmer_user_id ?? null;
  const mine = canDecide(userId, confirmer);

  const load = useCallback(async () => {
    if (!remote || !userId) { setDrafts([]); return; }
    const { data, error } = await supabase
      .from("bank_draft_entries")
      .select("*")
      .eq("owner_id", ownerId)
      .eq("status", "draft")
      .order("happened_on", { ascending: false });
    if (error) { setMsg("Drafts could not load. Nothing was changed."); return; }
    setDrafts((data ?? []) as BankDraft[]);
  }, [ownerId, remote, userId]);

  useEffect(() => { void load(); }, [load]);

  async function decide(d: BankDraft, act: "confirm" | "reject") {
    setBusy(d.id); setMsg(null);
    const { error } = act === "confirm"
      ? await supabase.rpc("bank_draft_confirm", { p_id: d.id, p_category: category[d.id] ?? "other" })
      : await supabase.rpc("bank_draft_reject", { p_id: d.id });
    if (error) { setBusy(null); setMsg(error.message); return; }
    setMsg(act === "reject"
      ? "Rejected. It never touches the books."
      : isMoneyOut(d)
        ? "Confirmed. One expense went into the books."
        : "Confirmed as seen. Money in stays out of the totals, because the sale is already booked.");
    // Books and its downloaded CSV read the shared store's cached expenses,
    // and walking over there does not refetch them. Refresh that store after
    // a confirm, not just this draft list, or the new expense is missing
    // from the totals Judah sees and exports.
    if (act === "confirm") await reload();
    await load();
    setBusy(null);
  }

  if (!remote || !userId) {
    return <p className="rounded-xl bg-slate-800 border border-slate-700 px-4 py-3 text-slate-300">Sign in to see bank feed drafts. Drafts never show signed out.</p>;
  }

  const standing = standingDrafts(drafts);
  return (
    <div className="mb-4">
      <p className="text-white font-bold mb-1">Bank feed drafts</p>
      <p className="text-slate-400 text-sm mb-3">
        Drafts count for nothing until Judah confirms them, one at a time. Nothing posts on its own.
        {!confirmer && " No confirmer is named for this set yet, so nothing here can be decided."}
        {confirmer && !mine && " Only Judah can confirm or reject these."}
      </p>
      {msg && <p className="mb-3 rounded-xl bg-sky-900/50 border border-sky-700 text-sky-100 px-4 py-3">{msg}</p>}
      {standing.length === 0 && <p className="text-slate-400">No drafts waiting.</p>}
      {standing.map((d) => (
        <div key={d.id} className="rounded-2xl bg-slate-800 border border-slate-700 p-4 mb-3">
          <p className="text-white font-semibold">{draftLine(d)}</p>
          {d.pending && (
            <p className="text-slate-400 text-sm mt-1">
              Waiting for the bank to post it. The amount and date can still change, so it cannot go into the books yet.
              {mine && " If it is not TCG at all, rejecting it now rejects the whole movement, posted face included."}
            </p>
          )}
          {isMoneyOut(d) && mine && isConfirmable(d) && (
            <select
              className="mt-2 w-full rounded-xl bg-slate-900 border border-slate-600 px-3 py-2 text-white"
              value={category[d.id] ?? "other"}
              onChange={(e) => setCategory((c) => ({ ...c, [d.id]: e.target.value }))}
              aria-label="Expense category"
            >
              {CATEGORIES.map((c) => <option key={c} value={c}>{c}</option>)}
            </select>
          )}
          {mine && (
            <div className="flex gap-2 mt-3">
              {isConfirmable(d) && (
                <button disabled={busy === d.id} onClick={() => void decide(d, "confirm")}
                  className="flex-1 rounded-xl bg-emerald-500 text-white font-bold py-3 disabled:opacity-40">
                  {isMoneyOut(d) ? "Confirm into books" : "Confirm, already booked"}
                </button>
              )}
              <button disabled={busy === d.id} onClick={() => void decide(d, "reject")}
                className="flex-1 rounded-xl bg-slate-700 text-white font-bold py-3 disabled:opacity-40">
                Not TCG, reject
              </button>
            </div>
          )}
        </div>
      ))}
    </div>
  );
}
