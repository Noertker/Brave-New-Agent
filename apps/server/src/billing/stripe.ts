import type { UsageRecord } from "@bna/shared";

export type StripeMeterValueMode = "turns" | "tokens" | "billable_micro_usd";

export interface StripeConfig {
  secretKey: string;
  /** Stripe Billing Meter event_name (e.g. "bna_audited_turn"). */
  meterEventName: string;
  /** What integer quantity to report in payload[value]. */
  valueMode: StripeMeterValueMode;
  apiBaseUrl?: string;
}

export interface StripeReportResult {
  reported: boolean;
  skippedReason?: string;
  error?: string;
}

/**
 * Dependency-free Stripe Billing Meter Events reporter using built-in fetch.
 * Uses `identifier = usageRecord.id` so duplicate deliveries are idempotent in Stripe.
 */
export class StripeMeterReporter {
  private readonly apiBaseUrl: string;

  constructor(
    private readonly config: StripeConfig,
    private readonly fetchFn: typeof fetch = fetch,
  ) {
    this.apiBaseUrl = (config.apiBaseUrl ?? "https://api.stripe.com").replace(/\/+$/, "");
  }

  private computeValue(record: UsageRecord): number {
    switch (this.config.valueMode) {
      case "turns":
        return 1;
      case "tokens":
        return (
          record.primaryInputTokens +
          record.primaryOutputTokens +
          record.redTeamInputTokens +
          record.redTeamOutputTokens
        );
      case "billable_micro_usd":
        return record.billableMicroUsd;
    }
  }

  async report(record: UsageRecord): Promise<StripeReportResult> {
    if (!record.stripeCustomerId) {
      return { reported: false, skippedReason: "no_stripe_customer_id" };
    }

    const value = this.computeValue(record);
    const body = new URLSearchParams({
      event_name: this.config.meterEventName,
      identifier: record.id,
      timestamp: String(Math.floor(record.ts / 1000)),
      "payload[stripe_customer_id]": record.stripeCustomerId,
      "payload[value]": String(value),
    });

    try {
      const res = await this.fetchFn(`${this.apiBaseUrl}/v1/billing/meter_events`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${this.config.secretKey}`,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: body.toString(),
      });

      if (!res.ok) {
        const text = await res.text();
        return { reported: false, error: `stripe ${res.status}: ${text.slice(0, 200)}` };
      }
      return { reported: true };
    } catch (err) {
      return {
        reported: false,
        error: err instanceof Error ? err.message : "stripe_network_error",
      };
    }
  }
}
