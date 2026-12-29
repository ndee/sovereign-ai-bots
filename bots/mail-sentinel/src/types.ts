import type { IntegrityBlock } from "./ledger/reconcile.js";

export type Zone = "gray" | "amber" | "red";

export type Category = "decision-required" | "financial-relevance" | "risk-escalation";

export type FeedbackState =
  | "pending"
  | "important"
  | "not-important"
  | "less-often"
  | "always-like-this"
  | "reduce"
  | "digest-only"
  | "mute";

export type FeedbackAction =
  | "important"
  | "not-important"
  | "less-often"
  | "remind-later"
  | "always-like-this"
  | "reduce"
  | "digest-only"
  | "mute";

/**
 * What a feedback action applies to. Resolved explicitly for every feedback
 * call so the confirmation can name the scope and the user is never surprised
 * by a hidden one:
 * - `item`    — this one alert only; records feedbackState + learning, no policy.
 * - `sender`  — every message from the alert's sender address.
 * - `domain`  — every message from the alert's sender domain.
 * - `subject` — any message whose subject contains the derived/given token.
 * - `content` — any message whose body contains the given token.
 */
export type FeedbackScope = "item" | "sender" | "domain" | "subject" | "content";

export interface AmountSignal {
  amount: number;
}

export interface ParsedMessage {
  key: string;
  uid: number;
  messageId?: string | undefined;
  subject: string;
  normalizedThreadSubject: string;
  from: string;
  fromAddress?: string | undefined;
  domain?: string | undefined;
  date?: string | undefined;
  text: string;
  snippet: string;
  /**
   * The body as delivered, before whitespace compaction: line structure is
   * what lets `sanitizeSnippet` recognise quoted replies (`>` lines) and
   * signature separators (`-- `). Never persisted; only the semantic-review
   * payload is built from it.
   */
  bodyText?: string | undefined;
  headers: Record<string, string>;
  /**
   * Union of every recipient address (To + Cc fields and the to/cc/delivered-to
   * headers). Kept as the backward-compatible surface an untargeted receiver
   * rule matches against and the list `scan.ts` persists onto the message.
   */
  toAddresses: string[];
  /** Cc recipients only (Cc field + `cc` header). Matched by `target: "cc"`. */
  ccAddresses?: string[] | undefined;
  /**
   * Addresses from the `Delivered-To` header only — the mailbox the MTA handed
   * the message to. Matched by `target: "delivered_to"`.
   */
  deliveredToAddresses?: string[] | undefined;
  /**
   * Alias / catch-all the message was routed to, recovered from alias-revealing
   * headers (`x-original-to`, `envelope-to`, `x-forwarded-to`). Matched by
   * `target: "alias"`.
   */
  aliasTargets?: string[] | undefined;
  amountSignal: AmountSignal | null;
  deadlineDetected: boolean;
}

export interface StoredMessage {
  key: string;
  uid: number;
  messageId?: string | undefined;
  subject: string;
  normalizedThreadSubject?: string | undefined;
  from: string;
  fromAddress?: string | undefined;
  domain?: string | undefined;
  date?: string | undefined;
  snippet: string;
  toAddresses?: string[] | undefined;
  firstSeenAt: string;
  lastSeenAt: string;
  alertId?: string | undefined;
}

export interface StoredAlert {
  alertId: string;
  /**
   * Stable short handle for this alert — a lowercase prefix of `alertId`,
   * minted at alert creation and lengthened only on collision. Optional so
   * pre-existing persisted alerts (minted before this field existed) remain
   * valid; callers derive a fallback prefix when it is absent.
   */
  shortRef?: string | undefined;
  messageKey?: string | undefined;
  uid?: number | undefined;
  messageId?: string | undefined;
  zone: Zone;
  category: Category;
  subject: string;
  from: string;
  fromAddress?: string | undefined;
  domain?: string | undefined;
  toAddresses?: string[] | undefined;
  why: string;
  /**
   * Short, capped, message-evidence excerpt copied onto the alert at scan time
   * (not looked up at render). Derived solely from the local message snippet —
   * never a remote fetch — so the alert is self-contained and survives
   * `pruneState`. Optional: pre-existing persisted alerts (and alerts whose
   * message had no snippet) simply render without an excerpt block.
   */
  excerpt?: string | undefined;
  /** When the mail reached the mailbox. Absent when the mail tool gave no date. */
  receivedAt?: string | undefined;
  /** When the scan raised this alert, not when the mail arrived. */
  sentAt: string;
  score?: number | undefined;
  adjustedScore?: number | undefined;
  categoryScores?: Record<string, number> | undefined;
  reasons?: string[] | undefined;
  matchedRuleIds?: string[] | undefined;
  feedbackState?: FeedbackState | undefined;
  feedbackAt?: string | undefined;
  /**
   * What this alert's current feedback actually added to the learned weights,
   * after the caps. Changing the feedback reverses exactly this before the new
   * contribution is applied. Absent on alerts rated before it was recorded.
   */
  learnedContribution?: LearnedContribution | undefined;
  reminderDueAt?: string | undefined;
  lastReminderAt?: string | undefined;
  digestSentAt?: string | undefined;
  policyModifiers?: string[] | undefined;
  llmResult?: LlmResult | null | undefined;
  /** The reviewer's confidence; `null` while there is no verdict to take it from. */
  confidence?: number | null | undefined;
  /** Present when the first review gave no verdict and later scans review it again. */
  review?: ReviewRetryState | undefined;
}

/**
 * - `retrying` — later scans review the mail again within the bounds.
 * - `exhausted` — the bounds are used up; one recovery attempt may still follow.
 * - `reviewed` — a later scan got the reviewer's reply.
 * - `stopped` — no longer eligible: the operator gave feedback or the provider refused.
 */
export type ReviewRetryStatus = "retrying" | "exhausted" | "reviewed" | "stopped";

export interface ReviewRetryState {
  status: ReviewRetryStatus;
  /** Scans that sent this mail to the reviewer, the first one included; counted before the call. */
  attempts: number;
  /** When the first review failed or was postponed; the retry window starts here. */
  firstFailedAt: string;
  lastAttemptAt?: string | undefined;
  /** How the last attempt ended without a verdict (a call's reason, or `postponed`). */
  lastReason?: string | undefined;
  /** The one recovery attempt after exhaustion has been spent. */
  recoveryAttempted?: boolean | undefined;
  ledgerKey: string;
  /**
   * The minimised payload of the first review, sent again unchanged. Dropped
   * once no further attempt can follow.
   */
  candidate?: LlmCandidate | undefined;
  /** The policy evaluation of the first scan, so a late verdict is zoned the same way. */
  policy?: PolicyEvaluationResult | undefined;
}

export interface AlertSummary {
  alertId: string;
  shortRef: string;
  kind: "new-alert" | "reminder" | "digest" | "late";
  zone: Zone;
  category: Category;
  subject: string;
  from: string;
  why: string;
  sentAt: string;
  receivedAt?: string | undefined;
  confidence?: number | undefined;
  messageId?: string | undefined;
  feedbackState?: FeedbackState | undefined;
}

export interface FeedbackEntry {
  alertId: string;
  action: FeedbackAction;
  at: string;
  delay?: string | undefined;
  policyId?: string | undefined;
}

export interface LearningState {
  senderWeights: Record<string, number>;
  /**
   * Written by earlier versions only. Feedback no longer learns per domain and
   * scoring no longer reads it; it stays on disk so a downgrade keeps it.
   */
  domainWeights: Record<string, number>;
  ruleAdjustments: Record<string, number>;
}

export interface LearnedContribution {
  sender: number;
  rules: Record<string, number>;
}

export interface LearnedSenderChange {
  address: string;
  before: number;
  after: number;
  min: number;
  max: number;
}

export interface LearnedRuleChange {
  ruleId: string;
  before: number;
  after: number;
}

/** Every learned weight one feedback touched, so its confirmation can name them. */
export interface LearnedFeedbackChange {
  changed: boolean;
  sender?: LearnedSenderChange | undefined;
  rules: LearnedRuleChange[];
}

export interface DigestState {
  pendingAmber: string[];
  lastDigestAt?: string | undefined;
  /**
   * Ordered `alertId`s of the items shown in the most recently *sent* digest.
   * Persisted at flush so positional feedback ("item 3") resolves against the
   * order the user actually saw, not a freshly re-rendered digest.
   */
  lastDigestAlertIds?: string[] | undefined;
}

export interface MailboxState {
  lastSeenUid?: number | undefined;
  uidValidity?: string | undefined;
}

export interface StateErrorInfo {
  code: string;
  message: string;
  retryable: boolean;
}

export interface ZoneHistoryEntry {
  at: string;
  messageKey: string;
  zone: Zone;
  reason: string;
}

/**
 * Sender and subject of a message the outcome ledger counts as unaccounted,
 * kept only so the operator's own `integrity` reply can name it. Lives in the
 * content-bearing state file, never in the ledger or the `integrity` counts.
 */
export interface IntegrityDetail {
  from: string;
  subject: string;
}

export interface MailSentinelState {
  version: number;
  lastPollAt?: string | undefined;
  lastAlertAt?: string | undefined;
  lastImapSuccessAt?: string | undefined;
  lastError?: StateErrorInfo | undefined;
  consecutiveFailures: number;
  /**
   * Candidates whose semantic review threw during the most recent scan (F-01).
   *
   * A failing LLM never increments `consecutiveFailures`, because the scan
   * itself completes — mail is still retrieved, it is just never escalated past
   * amber. Persisting the per-scan count is what makes that outage visible to
   * `doctor`, which otherwise sees a perfectly healthy state file.
   */
  lastScanLlmFailures?: number | undefined;
  /** Candidates that reached the semantic reviewer during the most recent scan. */
  lastScanCandidates?: number | undefined;
  /** Non-fatal warnings recorded during the most recent scan (F-13). */
  lastScanWarnings?: number | undefined;
  /** Last derived `DegradationState`, for notice dedup and `doctor` visibility. */
  degradationState?: string | undefined;
  mailbox: MailboxState;
  messages: Record<string, StoredMessage>;
  alerts: StoredAlert[];
  feedback: FeedbackEntry[];
  learning: LearningState;
  digest: DigestState;
  zoneHistory: ZoneHistoryEntry[];
  /** Per-day outcome counts, recomputed from the outcome ledger on every scan write. */
  integrity?: IntegrityBlock | undefined;
  /** Keyed by ledger key; only messages currently unaccounted for. */
  integrityDetails?: Record<string, IntegrityDetail> | undefined;
}

export type PolicyScope = "subject" | "body" | "snippet" | "any";

/**
 * Which recipient field a `receiver` policy matches against. Omitting the target
 * keeps the legacy union behaviour (match any recipient in `toAddresses`).
 */
export type ReceiverTarget = "to" | "cc" | "delivered_to" | "alias";

export interface PolicyEntryBase {
  id?: string | undefined;
  match?: string | undefined;
  pattern?: string | undefined;
  scope?: PolicyScope | undefined;
  target?: ReceiverTarget | undefined;
  flags?: string | undefined;
  category?: Category | string | undefined;
  schedule?: string | undefined;
  minZone?: Zone | undefined;
  maxZone?: Zone | undefined;
  reason?: string | undefined;
  boost?: number | undefined;
  amountThreshold?: number | undefined;
  minConfidence?: number | undefined;
  action?: "mute" | undefined;
  muted?: boolean | undefined;
}

export interface MailSentinelPolicy {
  version: number;
  senderPolicies: PolicyEntryBase[];
  domainPolicies: PolicyEntryBase[];
  categoryPolicies: PolicyEntryBase[];
  contentPolicies: PolicyEntryBase[];
  timePolicies: PolicyEntryBase[];
  receiverPolicies: PolicyEntryBase[];
  mutePolicies: PolicyEntryBase[];
}

export type PolicyType =
  | "sender"
  | "domain"
  | "receiver"
  | "category"
  | "content"
  | "time"
  | "mute";

export interface FlattenedPolicyEntry extends PolicyEntryBase {
  type: PolicyType;
}

export interface RuleEntry {
  id: string;
  field: "subject" | "text" | "from" | "domain" | "header";
  headerName?: string | undefined;
  pattern: string;
  flags?: string | undefined;
  weight: number;
  reason: string;
  categories?: string[] | undefined;
}

export interface RuleMatch {
  ruleId: string;
  reason: string;
  weight: number;
  categories: string[];
}

/**
 * Tunables for the bulk/newsletter suppression layer. The detector caps a
 * message's zone (never RED) *before* the user policy floor is applied, so an
 * explicit user floor always wins. Defaults are conservative (require ≥2
 * distinct signals) to protect transactional mail riding bulk infrastructure.
 */
export interface BulkConfig {
  /** Master switch; when false the detector is a no-op. */
  enabled: boolean;
  /** Minimum distinct bulk signals before a message is treated as bulk. */
  minSignals: number;
  /** Outbound-link count that counts as a "high link density" signal. */
  minLinks: number;
  /** Confidence at/above which the cap tightens from amber to gray. */
  grayConfidence: number;
}

export interface RulesDocument {
  version: number;
  thresholds: {
    candidate: number;
    alert: number;
    category: number;
  };
  zoneThresholds: {
    redMinConfidence: number;
    amberMinConfidence: number;
    redMinHeuristicScore: number;
    amberMinHeuristicScore: number;
  };
  defaultReminderDelay?: string | undefined;
  senderWeights: Record<string, number>;
  domainWeights: Record<string, number>;
  bulk: BulkConfig;
  rules: RuleEntry[];
}

export interface ScoredMessage {
  candidate: boolean;
  relevant: boolean;
  score: number;
  category: Category;
  categoryScores: Record<string, number>;
  reasons: string[];
  matchedRuleIds: string[];
}

export interface PolicyEvaluationResult {
  scoreModifier: number;
  zoneFloor: Zone | null;
  zoneCeiling: Zone | null;
  muted: boolean;
  minConfidence: number | null;
  reasons: string[];
  matchedPolicyIds: string[];
}

export interface LlmResult {
  decisionRequired: boolean;
  financialRelevance: boolean;
  riskEscalation: boolean;
  confidence: number;
  urgency: "low" | "medium" | "high";
  reason: string;
  deadlineDetected: boolean;
  amountDetected: boolean;
  suggestedZone: Zone;
}

export interface ZoneDecision {
  zone: Zone;
  adjustedScore: number;
  reasons: string[];
}

export interface CommandOptions {
  json: boolean;
  subcommand?: string | undefined;
  instance?: string | undefined;
  configPath?: string | undefined;
  alertId?: string | undefined;
  ref?: string | undefined;
  action?: FeedbackAction | undefined;
  delay?: string | undefined;
  view?: "today" | "recent" | string | undefined;
  limit?: string | undefined;
  type?: PolicyType | string | undefined;
  match?: string | undefined;
  minZone?: Zone | string | undefined;
  maxZone?: Zone | string | undefined;
  boost?: string | undefined;
  reason?: string | undefined;
  id?: string | undefined;
  category?: string | undefined;
  schedule?: string | undefined;
  pattern?: string | undefined;
  scope?: PolicyScope | string | undefined;
  target?: ReceiverTarget | string | undefined;
  contains?: string | undefined;
  amountThreshold?: string | undefined;
  query?: string | undefined;
  announce?: boolean | undefined;
  latest?: boolean | undefined;
  /**
   * Compute the derived rule for a feedback action without persisting anything
   * (no state, no policy). Powers the control plane's confirmation preview.
   */
  dryRun?: boolean | undefined;
}

export interface KnownSender {
  from: string;
  fromAddress: string;
  domain?: string | undefined;
  messageCount: number;
  lastSeenAt: string;
}

export interface ScoredSenderCandidate extends KnownSender {
  score: number;
}

/**
 * How much of the sender the semantic reviewer is shown.
 * `address` sends the bare mailbox address (never the display name);
 * `domain` sends only the part after the `@`.
 */
export type LlmSenderDetail = "address" | "domain";

/**
 * The minimum-necessary payload the semantic reviewer receives.
 * Deliberately absent: thread context (other people's mail), policy hints
 * (the operator's own rules), matched rule ids (which embed sender
 * addresses), and the parsed amount (a boolean is all the reviewer needs).
 */
export interface LlmCandidate {
  subject: string;
  /** Bare address or bare domain, per {@link LlmSenderDetail}; never a display name. */
  from: string;
  /** Output of `sanitizeSnippet`: quotes/signatures stripped, URLs/phones/IBANs masked, 300 chars. */
  snippet: string;
  heuristicSignals: {
    candidateScore: number;
    category: string;
    categoryScores: Record<string, number>;
    reasons: string[];
  };
  extractedSignals: {
    deadlineDetected: boolean;
    hasAmount: boolean;
  };
}

export interface DerivedPolicy {
  id: string;
  type: PolicyType;
  entry: PolicyEntryBase;
}

/**
 * The exact rule a feedback action resolves to, surfaced in the command result
 * (and in `--dry-run` previews) so the confirmation can echo precisely what was
 * — or would be — created. `type: "none"` is the `item` scope: feedback that
 * touches only the single alert and writes no policy. This is the shared
 * confirmation contract the control plane renders; #108 (action vocabulary)
 * plugs its `mute` derivation into the same shape.
 */
export interface DerivedFeedbackRule {
  type: PolicyType | "none";
  scope: FeedbackScope;
  match?: string | undefined;
  pattern?: string | undefined;
  policyScope?: PolicyScope | undefined;
  minZone?: Zone | undefined;
  maxZone?: Zone | undefined;
  reason: string;
}
