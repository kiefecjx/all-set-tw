<script lang="ts">
  import type { LoanDetailRow } from "@/data/assets/types";
  import { formatCurrency } from "@/shared/format/financial";

  let {
    loans,
    compact = false,
  }: { loans: LoanDetailRow[]; compact?: boolean } = $props();

  const total = $derived(loans.reduce((sum, loan) => sum + loan.balance, 0));
</script>

<section aria-label="貸款明細" class={compact ? "" : "px-3 py-4"}>
  <header class="flex items-center justify-between gap-3 pb-2">
    <div>
      <h2 class="font-semibold">貸款明細</h2>
      <p class="mt-1 text-caption text-subtle">
        玉山依同步實扣本金更新；將來銀行手動確認
      </p>
    </div>
    <strong class="text-sm tabular-nums text-coral">
      {formatCurrency(total)}
    </strong>
  </header>
  <div class="grid gap-3">
    {#each loans as loan (loan.accountId)}
      <article class="rounded-xl border border-ink/10 px-4 py-3">
        <div class="flex items-start justify-between gap-3">
          <div class="min-w-0">
            <strong class="block truncate text-sm">
              {loan.institutionName ?? "貸款"}
            </strong>
            <small class="mt-1 block truncate text-caption text-subtle">
              {loan.accountName ?? ""}・{loan.balanceSource === "esun_sync"
                ? "玉山同步實扣"
                : `手動確認${loan.lastConfirmedAt ? `（${loan.lastConfirmedAt.slice(0, 10)}）` : ""}`}
            </small>
          </div>
          <strong class="text-sm tabular-nums text-coral">
            {formatCurrency(loan.balance)}
          </strong>
        </div>
        {#if loan.paidRatio != null}
          <div
            class="mt-3 h-1.5 overflow-hidden rounded-full bg-ink/10"
            role="progressbar"
            aria-valuenow={Math.round(loan.paidRatio * 100)}
            aria-valuemin="0"
            aria-valuemax="100"
            aria-label="已還本金比例"
          >
            <div
              class="h-full bg-moss"
              style={`width: ${(loan.paidRatio * 100).toFixed(1)}%`}
            ></div>
          </div>
        {/if}
        <dl
          class="mt-3 grid grid-cols-2 gap-x-4 gap-y-1 text-caption text-subtle sm:grid-cols-3"
        >
          <div>
            <dt class="inline">利率</dt>
            <dd class="inline tabular-nums text-ink">
              {(loan.annualRate * 100).toFixed(2)}%
            </dd>
          </div>
          <div>
            <dt class="inline">月付</dt>
            <dd class="inline tabular-nums text-ink">
              {formatCurrency(loan.monthlyPayment)}（每月 {loan.paymentDay} 日）
            </dd>
          </div>
          <div>
            <dt class="inline">剩餘期數</dt>
            <dd class="inline tabular-nums text-ink">
              {loan.remainingPeriods} 期
            </dd>
          </div>
          <div>
            <dt class="inline">預計還清</dt>
            <dd class="inline tabular-nums text-ink">
              {loan.payoffDate ?? "—"}
            </dd>
          </div>
          <div>
            <dt class="inline">已還本金</dt>
            <dd class="inline tabular-nums text-ink">
              {loan.paidRatio == null
                ? "—"
                : `${(loan.paidRatio * 100).toFixed(1)}%`}
            </dd>
          </div>
          <div>
            <dt class="inline">下次扣款</dt>
            <dd class="inline tabular-nums text-ink">
              {loan.nextPaymentDate ?? "—"}
            </dd>
          </div>
        </dl>
      </article>
    {/each}
  </div>
</section>
