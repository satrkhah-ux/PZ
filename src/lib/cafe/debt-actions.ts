"use server";

import { revalidatePath } from "next/cache";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { requireAdmin, requireStaff } from "./auth";

export type Debtor = {
  customer_name: string;
  phone: string | null;
  total_debt: number;
  total_paid: number;
  balance: number;
  last_activity: string;
};
export type DebtEntry = { id: string; kind: "debit" | "credit"; amount: number; note: string | null; created_at: string };

/** Add one movement: kind='debit' (took on credit) or 'credit' (paid). */
export async function addDebtEntry(input: {
  customer_name: string;
  amount: number;
  kind: "debit" | "credit";
  note?: string;
  phone?: string;
}) {
  await requireStaff();
  const name = input.customer_name.trim();
  const amount = Math.max(0, Math.round(input.amount || 0));
  const note = input.note?.trim() || "";
  if (!name) return { ok: false as const, error: "أدخل اسم العميل." };
  if (amount <= 0) return { ok: false as const, error: "أدخل المبلغ." };
  // Required, not optional: months later a bare number tells nobody what the
  // money was for, and this ledger is the only record of it.
  if (!note) return { ok: false as const, error: "اكتب الملاحظة — سبب الدَّين أو التسديد." };
  const svc = createSupabaseServiceClient();
  const { error } = await svc.from("debt_entries").insert({
    customer_name: name,
    kind: input.kind,
    amount,
    note,
    phone: input.phone?.trim() || null,
  });
  if (error) return { ok: false as const, error: error.message };
  revalidatePath("/debts");
  revalidatePath("/dashboard");
  return { ok: true as const };
}

/** Book one sale on a customer's tab — at most once, no matter how often it is
 *  called for the same order.
 *
 *  The till may retry a sale after it stopped waiting, and an attempt can die
 *  between paying the order and writing the debit. So the caller cannot decide
 *  whether to write: it asks for the debit to EXIST, and the key is the order
 *  itself — its printed code plus its business day. `orderCode` is a bijection
 *  over one day's sequences, so that pair names exactly one order.
 *
 *  business_day is set from the ORDER, not from now(): a sale rung before
 *  midnight and synced after it must land on the day it was sold, same as the
 *  order does.
 *
 *  ponytail: select-then-insert, so two retries of the same order landing in the
 *  same instant could still both insert. Closing it needs a unique index on
 *  (customer_name, business_day, note) — DDL on the live database, not done here.
 */
export async function ensureOrderDebit(input: {
  customer_name: string;
  amount: number;
  orderCode: string;
  businessDay: string;
}): Promise<{ ok: true } | { ok: false; error: string }> {
  await requireStaff();
  const name = input.customer_name.trim();
  const amount = Math.max(0, Math.round(input.amount || 0));
  if (!name) return { ok: false, error: "اسم العميل مفقود." };
  // A fully discounted sale owes nothing — and the ledger rejects a zero amount.
  if (amount <= 0) return { ok: true };
  const note = `طلب ${input.orderCode}`;
  const svc = createSupabaseServiceClient();
  const { data: existing, error: readErr } = await svc
    .from("debt_entries")
    .select("id")
    .eq("customer_name", name)
    .eq("kind", "debit")
    .eq("note", note)
    .eq("business_day", input.businessDay)
    .limit(1);
  if (readErr) return { ok: false, error: readErr.message };
  if (existing?.length) return { ok: true };
  const { error } = await svc.from("debt_entries").insert({
    customer_name: name,
    kind: "debit",
    amount,
    note,
    business_day: input.businessDay,
  });
  if (error) return { ok: false, error: error.message };
  revalidatePath("/debts");
  revalidatePath("/dashboard");
  return { ok: true };
}

/** All debtors with running balances, biggest owed first. */
export async function listDebtors(): Promise<Debtor[]> {
  await requireStaff();
  const svc = createSupabaseServiceClient();
  const { data } = await svc.from("debtor_balances").select("*").order("balance", { ascending: false });
  return (data ?? []) as Debtor[];
}

/** The movement history for one debtor. */
export async function listDebtEntries(name: string): Promise<DebtEntry[]> {
  await requireStaff();
  const svc = createSupabaseServiceClient();
  const { data } = await svc
    .from("debt_entries")
    .select("id, kind, amount, note, created_at")
    .eq("customer_name", name)
    .order("created_at", { ascending: false });
  return (data ?? []) as DebtEntry[];
}

/** Total money still owed to the shop (sum of positive balances) — for the dashboard. */
export async function getTotalOutstanding(): Promise<number> {
  await requireStaff();
  const svc = createSupabaseServiceClient();
  const { data } = await svc.from("debtor_balances").select("balance");
  return (data ?? []).reduce((s, d) => s + Math.max(0, d.balance || 0), 0);
}

/** Remove one wrong movement from the ledger. Admin only.
 *
 *  Until now nothing in the app could undo a debt entry, so a mistyped amount
 *  was permanent: a payment of 5,000,000 — typed as «5000» into a field that
 *  counts thousands — sat on one customer's account for seven weeks and drove
 *  his balance so far negative that he vanished from the list entirely. */
export async function deleteDebtEntry(id: string): Promise<{ ok: true } | { ok: false; error: string }> {
  await requireAdmin();
  if (!id) return { ok: false, error: "قيد غير محدّد." };
  const svc = createSupabaseServiceClient();
  const { error } = await svc.from("debt_entries").delete().eq("id", id);
  if (error) return { ok: false, error: error.message };
  revalidatePath("/debts");
  revalidatePath("/dashboard");
  return { ok: true };
}
