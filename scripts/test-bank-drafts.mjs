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
if (fails) { console.error(`${fails} bank draft pins failed`); process.exit(1); }
console.log("bank drafts: all pins pass");
