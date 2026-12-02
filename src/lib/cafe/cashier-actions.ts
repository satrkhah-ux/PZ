"use server";

import { revalidatePath } from "next/cache";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database, Json } from "@/lib/types";
import { requireStaff } from "./auth";
import { ensureOrderDebit } from "./debt-actions";
import { loyaltyConfig } from "./config";
import { orderCode } from "./order-code";
import { earnPoints } from "./points";
import type { OrderLineInput } from "./order-actions";

export type PendingItem = { name_ar: string; flavor_ar: string | null; qty: number; unit_price: number; line_total: number };
export type PendingOrder = {
  id: string;
  order_seq: number;
  channel: string;
  subtotal: number;
  table_no: string | null;
  note: string | null;
  created_at: string;
  items: PendingItem[];
};

/** Self-orders (qr/kiosk) awaiting the counter, oldest first. */
/** Pending self-orders, plus which build answered.
 *
 *  The build id rides along deliberately: every staff screen already polls this
 *  every 25s, so the update check costs no extra request. A separate endpoint
 *  for it would add an invocation per screen per tick — the exact idle burn that
 *  once exhausted the Netlify credits and paused the whole site. */
export async function listPendingOrders(): Promise<{ orders: PendingOrder[]; build: string }> {
  await requireStaff();
  const supabase = await createSupabaseServerClient();
  const { data: orders } = await supabase
    .from("orders")
    .select("id, order_seq, channel, subtotal, table_no, note, created_at")
    .eq("status", "pending")
    .order("created_at", { ascending: true });
  if (!orders?.length) return { orders: [], build: process.env.NEXT_PUBLIC_BUILD_ID ?? "dev" };

  const ids = orders.map((o) => o.id);
  const { data: items } = await supabase
    .from("order_items")
    .select("order_id, name_ar, flavor_ar, qty, unit_price, line_total")
    .in("order_id", ids);

  const byOrder = new Map<string, PendingItem[]>();
  for (const it of items ?? []) {
    const arr = byOrder.get(it.order_id) ?? [];
    arr.push({ name_ar: it.name_ar, flavor_ar: it.flavor_ar, qty: it.qty, unit_price: it.unit_price, line_total: it.line_total });
    byOrder.set(it.order_id, arr);
  }
  return {
    orders: orders.map((o) => ({
      id: o.id,
      order_seq: o.order_seq,
      channel: o.channel,
      subtotal: o.subtotal,
      table_no: o.table_no,
      note: o.note,
      created_at: o.created_at,
      items: byOrder.get(o.id) ?? [],
    })),
    build: process.env.NEXT_PUBLIC_BUILD_ID ?? "dev",
  };
}

async function payOrder(
  supabase: SupabaseClient<Database>,
  orderId: string,
  discount: number,
  customerId: string | null,
  extra = 0,
  extraNote: string | null = null,
): Promise<{ ok: true; total: number; awarded: number; businessDay: string } | { ok: false; error: string }> {
  const { data: ord, error: readErr } = await supabase
    .from("orders")
    .select("subtotal, customer_id, business_day")
    .eq("id", orderId)
    .maybeSingle();
  // A read that failed used to fall through as subtotal 0, and mark_order_paid
  // does not check the figure — so an unreachable order was booked as paid for
  // nothing. Worse now that the debt ledger asks this function what is owed:
  // «لم أستطع قراءة الطلب» would become «لا شيء عليه». Fail instead; the caller retries.
  if (readErr || !ord) return { ok: false, error: readErr?.message ?? "تعذّر قراءة الطلب." };
  const subtotal = ord.subtotal ?? 0;
  const disc = Math.max(0, Math.round(discount));
  const ext = Math.max(0, Math.round(extra));
  const net = Math.max(0, subtotal - disc + ext);
  const cfg = loyaltyConfig();
  // award points to whoever the order belongs to — the customer attached at the
  // counter OR the one the self-order already carries (phone entered on the menu)
  const beneficiary = customerId ?? ord.customer_id ?? null;
  const award = beneficiary ? earnPoints(net, cfg.pointsPerIqd) : 0;
  const { error } = await supabase.rpc("mark_order_paid", {
    p_order: orderId,
    p_discount: disc,
    p_customer: customerId,
    p_award_points: award,
    p_extra: ext,
    p_extra_note: extraNote?.trim() || null,
  });
  if (error) return { ok: false, error: error.message };
  return { ok: true, total: net, awarded: award, businessDay: ord.business_day };
}

export type CheckoutResult =
  | { ok: true; orderNumber: string; total: number; awarded: number; warning?: string }
  | { ok: false; error: string };

/** Cashier: create an order and mark it paid in one step (pay at counter).
 *  A table number means dine-in — it feeds the live tables screen. */
export async function cashierCheckout(input: {
  lines: OrderLineInput[];
  discount?: number;
  extra?: number;
  extraNote?: string | null;
  customerId?: string | null;
  table?: string | null;
  note?: string | null;
  /** Name in «سجل الديون» to book this sale against instead of taking the money now. */
  debtor?: string | null;
  /** Identity of the SALE, minted by the till before it ever calls.
   *
   *  Every sale carries one, online or offline, and that is what makes the
   *  till's timeout safe: when the line is slow the till stops waiting and
   *  holds the sale, but this request may still land afterwards. Because the
   *  uid came first, the later replay recognises its own sale instead of
   *  booking a second one. */
  clientUid: string;
}): Promise<CheckoutResult> {
  await requireStaff();
  if (!input.lines?.length) return { ok: false, error: "لا توجد أصناف في الطلب." };
  if (!input.clientUid) return { ok: false, error: "بصمة الطلب مفقودة." };

  const supabase = await createSupabaseServerClient();
  const { data: idem, error } = await supabase.rpc("place_order_idem", {
    p_client_uid: input.clientUid,
    p_channel: "cashier",
    p_lines: input.lines as unknown as Json,
    p_customer: input.customerId ?? null,
    p_table: input.table?.trim() || null,
    p_note: input.note?.trim() || null,
  });
  const placed = idem as { order_id: string; order_seq: number; already: boolean }[] | null;
  if (error || !placed?.[0]) return { ok: false, error: error?.message ?? "تعذّر إنشاء الطلب." };

  const paid = await payOrder(supabase, placed[0].order_id, input.discount ?? 0, input.customerId ?? null, input.extra ?? 0, input.extraNote ?? null);
  if (!paid.ok) return paid;

  // The order's OWN business day, not this process's clock. place_order_idem
  // stamps it in Postgres; reading it back is what keeps the printed code and
  // the ledger key identical to what a later replay computes. Without it, a
  // sale whose insert lands at 23:59:59 and whose payment returns at 00:00:01
  // prints a code for the wrong day and writes a debit the replay cannot
  // recognise — so the customer is charged for it twice.
  const day = paid.businessDay;
  const code = orderCode(placed[0].order_seq, day);
  // The debit is written HERE, not by the till, so a request that lands after
  // the till stopped waiting still books the debt with its own order. Safe to
  // call on a replay: ensureOrderDebit is keyed on the order.
  // The amount is the order's own subtotal − discount + extra (what payOrder
  // recorded), never a figure the browser sent.
  const debtor = input.debtor?.trim();
  let warning: string | undefined;
  if (debtor) {
    const deb = await ensureOrderDebit({ customer_name: debtor, amount: paid.total, orderCode: code, businessDay: day });
    // The order IS paid and the receipt must print, so this is a warning, not a
    // failure: a second press would mint a new uid and book a second sale.
    // Deliberately NOT «أضفه يدوياً»: the till retries this automatically, and a
    // cashier who also adds it by hand writes a second debit under a different
    // note that the retry cannot recognise — the customer would owe it twice.
    // State the fact; the till decides what to ask for.
    if (!deb.ok) warning = `تعذّر تسجيل دَين ${debtor} بمبلغ ${paid.total} على الطلب ${code} (${deb.error}).`;
  }

  revalidatePath("/cashier");
  revalidatePath("/dashboard");
  return { ok: true, orderNumber: code, total: paid.total, awarded: paid.awarded, warning };
}

/** Accept & pay an existing pending self-order from the queue. */
export async function payPendingOrder(orderId: string, discount = 0, customerId: string | null = null) {
  await requireStaff();
  const supabase = await createSupabaseServerClient();
  const paid = await payOrder(supabase, orderId, discount, customerId);
  if (!paid.ok) return paid;
  revalidatePath("/cashier");
  revalidatePath("/dashboard");
  return { ok: true as const, awarded: paid.awarded };
}

export async function cancelOrder(orderId: string) {
  await requireStaff();
  const supabase = await createSupabaseServerClient();
  const { error } = await supabase.rpc("cancel_order", { p_order: orderId });
  if (error) return { ok: false as const, error: error.message };
  revalidatePath("/cashier");
  return { ok: true as const };
}

/** Send one sale that was taken while the cafe had no internet.
 *
 *  Safe to call repeatedly with the same `uid`: place_order_idem records the uid
 *  with the order in a single transaction, so a reply lost on the way back can
 *  never turn into a second sale. The till keeps the sale until THIS returns ok,
 *  because a lost sale is worse than a resend. */
export async function syncOfflineSale(sale: {
  uid: string;
  lines: OrderLineInput[];
  discount?: number;
  extra?: number;
  extraNote?: string | null;
  table?: string | null;
  note?: string | null;
  /** carried from the till so a held credit sale still reaches the ledger */
  debtor?: string | null;
  /** what the paper receipt actually said — the customer already paid this */
  printedTotal?: number;
  /** ms epoch when the till rang it, so an outage crossing midnight still books
   *  the sale on the day it was sold */
  rangAt?: number;
}): Promise<{ ok: true; orderNumber: string; already: boolean } | { ok: false; error: string }> {
  await requireStaff();
  if (!sale.uid) return { ok: false, error: "بصمة الطلب مفقودة." };
  if (!sale.lines?.length) return { ok: false, error: "طلب بلا أصناف." };

  const supabase = await createSupabaseServerClient();
  const args = {
    p_client_uid: sale.uid,
    p_channel: "cashier" as const,
    p_lines: sale.lines as unknown as Json,
    p_customer: null,
    p_table: sale.table?.trim() || null,
    p_note: sale.note?.trim() || null,
  };
  let { data, error } = await supabase.rpc("place_order_idem", {
    ...args,
    p_rang_at: sale.rangAt ? new Date(sale.rangAt).toISOString() : null,
  });
  // 0022 adds p_rang_at (so a sale across midnight keeps its own day). If that
  // migration has not been applied yet, PostgREST cannot find a function with
  // this signature — fall back rather than strand the sale on the till. The
  // sale then lands on the day it SYNCED, which is the old behaviour, not a
  // loss, and the deploy order stops being load-bearing.
  if (error && /PGRST202|p_rang_at|does not exist|Could not find/i.test(`${error.code ?? ""} ${error.message}`)) {
    ({ data, error } = await supabase.rpc("place_order_idem", args));
  }
  if (error) return { ok: false, error: error.message };
  const row = data?.[0];
  if (!row) return { ok: false, error: "تعذّر تسجيل الطلب." };

  // Which day the order actually belongs to — a sale synced after midnight still
  // belongs to the shift that rang it, and its code is derived from that day.
  const { data: ord, error: ordErr } = await supabase
    .from("orders")
    .select("business_day, status, subtotal, discount, extra")
    .eq("id", row.order_id)
    .maybeSingle();
  // Without this row we cannot tell whether the order is already paid, which
  // day it belongs to, or how much is owed — and every wrong guess costs
  // money: the sale gets dropped unpaid, or booked on the wrong day, or its
  // debt silently valued at zero. The till keeps the sale, so say so and let
  // the next flush retry.
  if (ordErr || !ord) return { ok: false, error: ordErr?.message ?? "تعذّر قراءة الطلب — المبيعة ما زالت محفوظة." };
  const day = ord.business_day;
  const code = orderCode(row.order_seq, day);
  const debtor = sale.debtor?.trim();

  // `already` means an earlier attempt created it. It may still be unpaid if
  // that attempt died between the two steps, so settle it rather than assume.
  if (row.already && ord.status !== "pending") {
    // An earlier attempt may have paid the order and died before writing the
    // debit. The till drops the sale on this ok, so the debt has to be made
    // certain BEFORE that — from the order's own recorded figures.
    if (debtor) {
      const booked = Math.max(0, ord.subtotal - ord.discount + ord.extra);
      const deb = await ensureOrderDebit({ customer_name: debtor, amount: booked, orderCode: code, businessDay: day });
      if (!deb.ok) return { ok: false, error: deb.error }; // stays queued, retries
    }
    return { ok: true, orderNumber: code, already: true };
  }

  // place_order prices the lines from the LIVE menu at replay time. If a price
  // was edited during the outage, the order's subtotal no longer matches the
  // paper the customer paid against. The receipt is the truth — the money is
  // already in the drawer — so absorb the difference into discount/extra, which
  // is exactly how the project's own formula (subtotal − discount + extra)
  // records a paid amount.
  let discount = Math.max(0, Math.round(sale.discount ?? 0));
  let extra = Math.max(0, Math.round(sale.extra ?? 0));
  let extraNote = sale.extraNote ?? null;
  if (typeof sale.printedTotal === "number" && sale.printedTotal >= 0) {
    const { data: fresh } = await supabase.from("orders").select("subtotal").eq("id", row.order_id).maybeSingle();
    const subtotal = fresh?.subtotal ?? 0;
    const wouldRecord = subtotal - discount + extra;
    const drift = sale.printedTotal - wouldRecord;
    if (drift > 0) extra += drift;
    else if (drift < 0) discount += -drift;
    if (drift !== 0) {
      const mark = `تسعيرة تغيّرت أثناء الانقطاع (${drift > 0 ? "+" : ""}${drift})`;
      extraNote = extraNote ? `${extraNote} — ${mark}` : mark;
    }
  }

  const paid = await payOrder(supabase, row.order_id, discount, null, extra, extraNote);
  if (!paid.ok) return paid;

  // The sale stays in the till's queue until this returns ok, so a debit that
  // fails here is retried rather than lost.
  if (debtor) {
    const deb = await ensureOrderDebit({ customer_name: debtor, amount: paid.total, orderCode: code, businessDay: day });
    if (!deb.ok) return { ok: false, error: deb.error };
  }

  revalidatePath("/cashier");
  revalidatePath("/dashboard");
  return { ok: true, orderNumber: code, already: !!row.already };
}
