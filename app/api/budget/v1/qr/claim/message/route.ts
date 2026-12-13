import { PublicKey } from "@solana/web3.js";
import { recordIdFor } from "@/lib/budget/custody";
import { budgetQrClaimMessage, budgetQrEnabled } from "@/lib/budget/qr";
import { BUDGET_NETWORK, budgetCustodyDeps, budgetGate } from "@/lib/budget/runtime";
import { rateLimited, readJsonBody, tryError, tryJson } from "@/lib/try/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * The text the paying wallet signs to claim a QR Budget's key (#1489): the
 * ordinary authorization, naming the payer's alert email and the hash of a
 * key the claim page made on the payer's device. The server never sees the key.
 */
export async function POST(request: Request) {
  if (!budgetQrEnabled(BUDGET_NETWORK)) return tryError(404, "qr_off", "Paying with a phone QR is not switched on here.");
  const limited = rateLimited(request, "call");
  if (limited) return limited;
  const body = await readJsonBody(request);
  let id: string | undefined;
  try {
    id = typeof body?.budget === "string" ? recordIdFor(BUDGET_NETWORK, new PublicKey(body.budget).toBase58()) : undefined;
  } catch {
    id = undefined;
  }
  if (!body || !id) return tryError(400, "invalid_request", "Send JSON with the Budget's address, the alert email and the key's hash.");
  const gated = await budgetGate(request, "qr_claim", { key: id });
  if (gated) return gated;
  const deps = budgetCustodyDeps();
  if (!deps) return tryError(503, "custody_not_configured", "Budgets are not switched on for this server yet.");
  let record;
  try {
    record = await deps.store.byId(id);
  } catch {
    return tryError(503, "store_unavailable", "The Budget could not be looked up; try again.");
  }
  const message = budgetQrClaimMessage(record, { email: body.email, agentKeySha256: body.agentKeySha256 });
  if (!message.ok) return tryError(message.status, message.code, message.message);
  return tryJson(message);
}
