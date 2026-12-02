import { getPublicMenu } from "@/lib/cafe/menu-data";
import { listDebtors } from "@/lib/cafe/debt-actions";
import { CashierClient } from "@/components/cafe/CashierClient";

export const dynamic = "force-dynamic";

export default async function CashierPage() {
  // The names already in the ledger, so booking a sale on a tab picks an
  // existing customer instead of spelling a second account into being.
  // demo mode (no session) throws → an empty list, the field still accepts a new name.
  const [menu, debtors] = await Promise.all([getPublicMenu(), listDebtors().catch(() => [])]);
  return <CashierClient menu={menu} debtors={debtors.map((d) => d.customer_name)} />;
}
