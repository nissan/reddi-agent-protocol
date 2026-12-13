import type { Metadata } from "next";
import { Suspense } from "react";

import BudgetClaim from "@/components/budget/BudgetClaim";

export const metadata: Metadata = {
  title: "Claim your agent's key",
  description: "Claim the agent key of a Budget you paid for by phone, with the wallet that paid.",
};

export default function BudgetClaimPage() {
  return (
    <div className="min-h-screen bg-page text-white">
      <div className="mx-auto max-w-2xl space-y-6 px-4 pb-16 pt-10 sm:px-6">
        <Suspense fallback={null}>
          <BudgetClaim />
        </Suspense>
      </div>
    </div>
  );
}
