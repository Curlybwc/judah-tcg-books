// Line 651 pins: drafts never count, pending and posted are one movement,
// only the named confirmer decides, and the migration holds the same fences.
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const tmp = mkdtempSync(join(tmpdir(), "jtb-drafts-"));
cpSync(join(root, "src/lib/bankDrafts.ts"), join(tmp, "bankDrafts.ts"));
execFileSync(join(root, "node_modules/.bin/tsc"), ["bankDrafts.ts", "--module", "commonjs", "--target", "es2020", "--outDir", "out"], { cwd: tmp, stdio: "inherit" });
const m = createRequire(import.meta.url)(join(tmp, "out/bankDrafts.js"));
let fails = 0;
const ok = (label, cond) => { if (!cond) fails++; console.log(`${cond ? "PASS" : "FAIL"} ${label}`); };
const draft = (over) => ({ id: "1", owner_id: "s", plaid_transaction_id: "t1", pending_transaction_id: null, movement_key: "t1", happened_on: "2026-12-01", amount: 20, name: "Postage", pending: false, status: "draft", category: null, books_expense_id: null, ...over });
ok("pending face key is its own id", m.movementKey("p1", null) === "p1");
ok("posted face keys to the pending id", m.movementKey("t9", "p1") === "p1");
ok("blank pending id ignored", m.movementKey("t9", "  ") === "t9");
const rows = [
  { plaid_transaction_id: "p1", pending_transaction_id: null, pending: true },
  { plaid_transaction_id: "t9", pending_transaction_id: "p1", pending: false },
  { plaid_transaction_id: "t9", pending_transaction_id: "p1", pending: false },
  { plaid_transaction_id: "x1", pending_transaction_id: null, pending: false },
];
const deduped = m.dedupeMovements(rows);
ok("re-pull and both faces are one movement", deduped.length === 2);
ok("posted face wins", deduped.find((r) => m.movementKey(r.plaid_transaction_id, r.pending_transaction_id) === "p1").pending === false);
ok("drafts add zero to totals", m.draftContributionToTotals([draft({}), draft({ amount: -500 })]) === 0);
ok("confirmed money in still adds zero here", m.draftContributionToTotals([draft({ amount: -500, status: "confirmed" })]) === 0);
ok("only standing drafts list", m.standingDrafts([draft({}), draft({ id: "2", status: "rejected" }), draft({ id: "3", status: "confirmed" })]).length === 1);
ok("confirmer can decide", m.canDecide("judah", "judah") === true);
ok("sibling or stranger cannot decide", m.canDecide("sibling", "judah") === false && m.canDecide(null, "judah") === false);
ok("nobody decides while no confirmer is named", m.canDecide("judah", null) === false);
const sql = readFileSync(join(root, "supabase/migrations/202612110023_bank_draft_entries.sql"), "utf8");
ok("unique movement per set", sql.includes("unique (owner_id, movement_key)"));
ok("no anon policy on drafts", !/create policy[^;]*bank_draft_entries[^;]*anon/.test(sql));
ok("authenticated gets select only on the table", sql.includes("grant select on public.bank_draft_entries to authenticated"));
ok("confirm is confirmer only in the database", sql.includes("auth.uid() is distinct from v_confirmer"));
ok("money out confirm writes a real expenses row", sql.includes("insert into public.expenses"));
ok("re-pull never touches a decided draft", sql.includes("where public.bank_draft_entries.status = 'draft'"));
ok("no bulk confirm function", !/confirm_all|bulk/i.test(sql.replace(/--.*$/gm, "")));
const view = readFileSync(join(root, "src/views/BankDrafts.tsx"), "utf8");
ok("no confirm-all on the screen", !/confirm all/i.test(view));
// Codex round 6295198374, defect first.
// P1 4884956295: a pending face carries provisional amount and date, and
// ingest never touches a decided draft, so confirming it would freeze the
// pending values into the books for good. Confirm waits for the posted face.
ok("pending draft is not confirmable", typeof m.isConfirmable === "function" && m.isConfirmable(draft({ pending: true })) === false);
ok("posted draft is confirmable", typeof m.isConfirmable === "function" && m.isConfirmable(draft({ pending: false })) === true);
ok("decided draft is not confirmable again", typeof m.isConfirmable === "function" && m.isConfirmable(draft({ status: "confirmed" })) === false && m.isConfirmable(draft({ status: "rejected" })) === false);
const fnBody = (name, next) => sql.slice(sql.indexOf(name), next ? sql.indexOf(next) : undefined);
const confirmSql = fnBody("function public.bank_draft_confirm", "function public.bank_draft_reject");
ok("database refuses confirming a pending movement", /if d\.pending then[\s\S]*raise exception/.test(confirmSql));
ok("pending refusal comes before any expenses row", confirmSql.indexOf("d.pending") > -1 && confirmSql.indexOf("d.pending") < confirmSql.indexOf("insert into public.expenses"));
ok("stale pending replay cannot overwrite the posted face", sql.includes("not (public.bank_draft_entries.pending = false and excluded.pending)"));
// Reject shape, plainly: rejecting is a decision about the movement itself
// (not TCG), not about its provisional dollars, so it stays open while
// pending. That is also the only exit for a hold that never posts. The
// posted face keys to the same movement and stays rejected, and the screen
// says so where Judah taps.
const rejectSql = fnBody("function public.bank_draft_reject", "revoke execute");
ok("reject stays open while pending, no pending refusal in it", !/d\.pending/.test(rejectSql));
ok("screen says rejecting a pending row rejects the movement", view.includes("rejecting it now rejects the whole movement"));
ok("screen offers no confirm on a pending row", view.includes("isConfirmable(d)") && view.includes("Waiting for the bank to post it"));
// P1 4884956308: the confirmer column survives leaveSet and removeMember,
// so membership is rechecked in the database at decision time, for confirm
// and reject alike (both go through bank_draft_decider).
const deciderSql = fnBody("function public.bank_draft_decider", "function public.bank_draft_confirm");
ok("decider rechecks membership at decision time", deciderSql.includes("not public.is_book_member(d.owner_id)"));
ok("membership recheck stands beside the confirmer check", deciderSql.indexOf("is_book_member(d.owner_id)") > deciderSql.indexOf("auth.uid() is distinct from v_confirmer"));
// P2 4884956316: Books and its CSV read the shared store's cached expenses,
// so a confirmed expense must refresh that store, not just the draft list.
ok("confirm refreshes the shared expense store", /act === "confirm"[\s\S]*await reload\(\)/.test(view));
ok("store reload is the one that refetches expenses", readFileSync(join(root, "src/lib/store.tsx"), "utf8").includes('supabase.from("expenses")'));
if (fails) { console.error(`${fails} bank draft pins failed`); process.exit(1); }
console.log("bank drafts: all pins pass");
