/**
 * Real HubSpot source. HubSpot is the reference system for contact data and
 * consent — it does NOT send these emails. Every network ambiguity fails closed.
 *
 * Confirm before production (see spec open questions): the internal property
 * name for `account_id`, the right anchor timestamp, and the subscription id.
 */
import { log } from "../logger";
import type { ContactSource, NormalizedContact, Workflow, ConsentStatus } from "./types";

const BASE = "https://api.hubapi.com";

// HubSpot properties that, on their own, make a contact unsendable.
const HARD_BOUNCE = "hs_email_hard_bounce_reason";
const OPT_OUT = "hs_email_optout";

export class HubSpotClient implements ContactSource {
  constructor(
    private token: string,
    private subscriptionId: string | null,
  ) {}

  private async api(path: string, init?: RequestInit, attempt = 0): Promise<Response> {
    const res = await fetch(BASE + path, {
      ...init,
      headers: {
        Authorization: `Bearer ${this.token}`,
        "Content-Type": "application/json",
        ...(init?.headers ?? {}),
      },
    });
    // Bounded backoff on rate limit / transient 5xx.
    if ((res.status === 429 || res.status >= 500) && attempt < 4) {
      const wait = Math.min(2000 * 2 ** attempt, 16000);
      log.warn("hubspot_retry", { path, status: res.status, attempt, wait });
      await new Promise((r) => setTimeout(r, wait));
      return this.api(path, init, attempt + 1);
    }
    return res;
  }

  private requiredProps(workflow: Workflow): string[] {
    const base = new Set([
      "email",
      "createdate",
      HARD_BOUNCE,
      OPT_OUT,
      ...workflow.hubspot.required_properties,
    ]);
    return [...base];
  }

  private toContact(hs: { id: string; properties: Record<string, string | null> }): NormalizedContact {
    const properties = { ...hs.properties };
    return {
      id: hs.id,
      email: properties.email ?? null,
      properties,
      consent: this.deriveConsent(properties),
    };
  }

  /** Property-derived consent. Subscription-API check happens later in get(). */
  private deriveConsent(props: Record<string, string | null>): ConsentStatus {
    if (!props.email) return { determined: true, sendable: false, reason: "missing_email" };
    if (props[HARD_BOUNCE]) return { determined: true, sendable: false, reason: "hard_bounce" };
    if (props[OPT_OUT] === "true") return { determined: true, sendable: false, reason: "opt_out" };
    return { determined: true, sendable: true };
  }

  async search(workflow: Workflow): Promise<NormalizedContact[]> {
    const properties = this.requiredProps(workflow);
    const filters: Array<{ propertyName: string; operator: string; value?: string }> = [];
    if (workflow.safety.created_after) {
      filters.push({
        propertyName: "createdate",
        operator: "GTE",
        value: String(Date.parse(workflow.safety.created_after)),
      });
    }

    const out: NormalizedContact[] = [];
    let after: string | undefined;
    do {
      const res = await this.api(`/crm/v3/objects/contacts/search`, {
        method: "POST",
        body: JSON.stringify({
          filterGroups: filters.length ? [{ filters }] : [],
          properties,
          limit: 100,
          ...(after ? { after } : {}),
        }),
      });
      if (!res.ok) {
        log.error("hubspot_search_failed", { status: res.status });
        throw new Error(`HubSpot search failed: ${res.status}`);
      }
      const body = (await res.json()) as {
        results: Array<{ id: string; properties: Record<string, string | null> }>;
        paging?: { next?: { after: string } };
      };
      out.push(...body.results.map((r) => this.toContact(r)));
      after = body.paging?.next?.after;
    } while (after);
    return out;
  }

  async get(contactId: string, workflow: Workflow): Promise<NormalizedContact | null> {
    const properties = this.requiredProps(workflow).join(",");
    const res = await this.api(`/crm/v3/objects/contacts/${contactId}?properties=${properties}`);
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`HubSpot get failed: ${res.status}`);
    const body = (await res.json()) as { id: string; properties: Record<string, string | null> };
    const contact = this.toContact(body);

    // Layer subscription/consent state on top of property-derived consent.
    if (contact.consent.sendable && contact.email && this.subscriptionId) {
      contact.consent = await this.checkSubscription(contact.email, contact.consent);
    }
    return contact;
  }

  private async checkSubscription(email: string, current: ConsentStatus): Promise<ConsentStatus> {
    try {
      const res = await this.api(
        `/communication-preferences/v4/statuses/${encodeURIComponent(email)}`,
      );
      if (!res.ok) return { determined: false, sendable: false, reason: "subscription_lookup_failed" };
      const body = (await res.json()) as {
        subscriptionStatuses?: Array<{ id: string; status: string }>;
      };
      const sub = body.subscriptionStatuses?.find((s) => s.id === this.subscriptionId);
      if (!sub) return current; // no explicit status -> rely on property-derived consent
      if (sub.status !== "SUBSCRIBED") {
        return { determined: true, sendable: false, reason: `subscription_${sub.status.toLowerCase()}` };
      }
      return current;
    } catch (e) {
      log.error("hubspot_consent_error", { error: (e as Error).message });
      return { determined: false, sendable: false, reason: "subscription_error" };
    }
  }
}
