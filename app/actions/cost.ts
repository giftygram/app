"use server";

import { revalidatePath } from "next/cache";
import { requireRole } from "@/lib/auth";
import { setDeliveryCost } from "@/lib/earnings";

/**
 * Recording and correcting what a delivery cost.
 *
 * Operations-only: this is money. The rules live in lib/earnings so the
 * append-only behaviour is the same wherever it is called from — the first
 * amount on a negotiated delivery is written in, and every change after that
 * becomes an adjustment with a reason attached rather than an edit.
 */
export type CostOutcome = { ok: true } | { ok: false; error: string };

export async function setDeliveryCostAction(
  orderId: string,
  formData: FormData
): Promise<CostOutcome> {
  const session = await requireRole("OPERATIONS");

  const raw = String(formData.get("amountAed") ?? "").trim();
  if (!raw) return { ok: false, error: "Enter an amount." };
  const amountAed = Number(raw);
  if (!Number.isFinite(amountAed)) return { ok: false, error: "That isn't a number." };

  const outcome = await setDeliveryCost(
    orderId,
    amountAed,
    session.employeeId,
    String(formData.get("reason") ?? "")
  );
  if (!outcome.ok) return outcome;

  revalidatePath(`/ops/orders/${orderId}`);
  revalidatePath("/ops/routes");
  revalidatePath("/ops/reports/drivers/earnings");
  revalidatePath("/ops/drivers");
  revalidatePath("/driver/earnings");
  return { ok: true };
}
