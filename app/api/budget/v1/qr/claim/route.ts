import { PublicKey } from "@solana/web3.js";
import { recordIdFor } from "@/lib/budget/custody";
import { budgetQrClaimView, budgetQrEnabled, claimBudgetQr } from "@/lib/budget/qr";
import { BUDGET_NETWORK, BUDGET_PROGRAM_ID, budgetChain, budgetCustodyDeps, budgetGate } from "@/lib/budget/runtime";
import { rateLimited, readJsonBody, tryError, tryJson } from "@/lib/try/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function recordId(budget: unknown): string | undefined {
  if (typeof budget !== "string" || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(budget)) return undefined;
  try {
    return recordIdFor(BUDGET_NETWORK, new PublicKey(budget).toBase58());
  } catch {
    return undefined;
  }
}

/**
 * Claiming a phone-bought Budget's key with the paying wallet (#1489). GET
 * `?b=<budget>` answers what the claim page shows; POST takes the wallet's
 * signature (from `/claim/message`) and makes the record a signed one. The
 * page then polls `/activate` with the id, as the connect-wallet path does.
 */
export async function GET(request: Request) {
  if (!budgetQrEnabled(BUDGET_NETWORK)) return tryError(404, "qr_off", "Paying with a phone QR is not switched on here.");
  const limited = rateLimited(request, "call");
  if (limited) return limited;
  const id = recordId(new URL(request.url).searchParams.get("b"));
  if (!id) return tryError(400, "invalid_request", "Name the Budget's address.");
  const gated = await budgetGate(request, "read", { key: id });
  if (gated) return gated;
  const deps = budgetCustodyDeps();
  if (!deps) return tryError(503, "custody_not_configured", "Budgets are not switched on for this server yet.");
  let record;
  try {
    record = await deps.store.byId(id);
  } catch {
    return tryError(503, "store_unavailable", "The Budget could not be looked up; try again.");
  }
  const view = budgetQrClaimView(record);
  if ("ok" in view) return tryError(view.status, view.code, view.message);
  return tryJson({ ...view, id });
}

export async function POST(request: Request) {
  if (!budgetQrEnabled(BUDGET_NETWORK)) return tryError(404, "qr_off", "Paying with a phone QR is not switched on here.");
  const limited = rateLimited(request, "start");
  if (limited) return limited;
  const body = await readJsonBody(request);
  const id = recordId(body?.budget);
  if (!body || !id) return tryError(400, "invalid_request", "Send JSON with the Budget's address.");
  const deps = budgetCustodyDeps();
  if (!deps) return tryError(503, "custody_not_configured", "Budgets are not switched on for this server yet.");
  let chain;
  try {
    chain = budgetChain();
  } catch {
    return tryError(503, "chain_unavailable", "This server has no RPC for Budgets.");
  }
  const gated = await budgetGate(request, "qr_claim", { chain, key: id });
  if (gated) return gated;
  const claimed = await claimBudgetQr({ id, body, programId: BUDGET_PROGRAM_ID }, { ...deps, chain });
  if (!claimed.ok) return tryError(claimed.status, claimed.code, claimed.message);
  return tryJson(claimed);
}
