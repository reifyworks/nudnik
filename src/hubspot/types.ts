/**
 * Normalized shapes that the engine consumes. Raw provider payloads never
 * reach the rule evaluator or templates — only this normalized context does.
 */
export interface ConsentStatus {
  /** false means we could NOT determine consent -> fail closed, do not send. */
  determined: boolean;
  /** true only when determined AND the contact may receive this email. */
  sendable: boolean;
  /** machine reason when not sendable: unsubscribed | bounced | invalid | dnc | undetermined | ... */
  reason?: string;
}

export interface NormalizedContact {
  id: string;
  email: string | null;
  /** Flat property bag used as the rule/template context (includes email). */
  properties: Record<string, string | null>;
  consent: ConsentStatus;
}

export interface Workflow {
  id: string;
  hubspot: { audience: string; required_properties: string[] };
  safety: { created_after?: string };
  consent: { email_type?: string };
}

export interface ContactSource {
  /** Candidate contacts for a workflow (pre-enrollment scan). */
  search(workflow: Workflow): Promise<NormalizedContact[]>;
  /** Fresh single contact for the pre-send re-check. null if not found. */
  get(contactId: string, workflow: Workflow): Promise<NormalizedContact | null>;
}
