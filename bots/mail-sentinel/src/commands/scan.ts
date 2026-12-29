import { randomUUID } from "node:crypto";
import { buildExcerpt } from "../alerts/evidence.js";
import {
  buildDigestMessage,
  buildRedAlertMessage,
  DIGEST_VISIBLE_LIMIT,
  mapAlertToSummary,
} from "../alerts/format.js";
import { mintShortRef } from "../alerts/short-ref.js";
import type { MailSentinelRuntime } from "../config/runtime.js";
import {
  checkToolAvailability,
  createToolUnavailableError,
  isLlmRoutingRefusedError,
  isToolUnavailableError,
  resolveToolRuntime,
  reviewAttemptsOf,
  TOOL_UNAVAILABLE_ERROR_CODE,
} from "../config/runtime.js";
import {
  DEFAULT_IMAP_READ_MAX_BYTES,
  DEFAULT_IMAP_SEARCH_ATTEMPTS,
  DEFAULT_IMAP_SEARCH_LIMIT,
  DEFAULT_SCAN_BUDGET_MS,
  LLM_REVIEW_BREAKER_FAILURES,
  REVIEW_RETRY_WINDOW_MS,
} from "../constants.js";
import { deriveDegradationState } from "../health/degradation.js";
import { announceDegradationIfChanged } from "../health/notice.js";
import { parseAddressFromList, parseMessage } from "../imap/parse.js";
import { takeInventory } from "../ledger/inventory.js";
import {
  buildKeySpace,
  buildLedgerKey,
  flagDay,
  isUnaccountedState,
  LATE_VERDICT_REASON,
  localDay,
  type MailLedger,
  markOutageAffected,
  noteBelowWatermark,
  noteSearchTruncated,
  type Outcome,
  pendingGraceMs,
  pruneLedger,
  REVIEW_RETRY_REASON,
  recordOutcome,
  resolveOverduePending,
  resolveStuckReviewRetries,
} from "../ledger/ledger.js";
import { announceUnaccountedIfDue } from "../ledger/notice.js";
import { buildCoverageLine, summarizeIntegrity } from "../ledger/reconcile.js";
import { evaluatePolicy } from "../policy/engine.js";
import {
  hasOperatorFeedback,
  isPastRecoveryHorizon,
  isReviewRetryOver,
  selectReviewRecoveries,
  selectReviewRetries,
} from "../review/retry.js";
import { detectBulkSignals } from "../scoring/bulk.js";
import { scoreMessage } from "../scoring/heuristics.js";
import {
  buildLlmCandidate,
  buildUserFacingWhy,
  determineZone,
  isDefaultedLlmResult,
  REVIEW_SKIPPED_BULK_REASON,
} from "../scoring/llm.js";
import { withLockedState } from "../state/io.js";
import { queueAmberAlert, resolvePendingAmberAlerts } from "../state/thread.js";
import type {
  AlertSummary,
  CommandOptions,
  IntegrityDetail,
  LlmCandidate,
  LlmResult,
  MailSentinelState,
  PolicyEvaluationResult,
  ReviewRetryState,
  StoredAlert,
  StoredMessage,
} from "../types.js";
import { compactText } from "../util/normalize.js";
import { nowIso, parseDurationMs } from "../util/time.js";
import { announceBuildIfChanged } from "./announce-build.js";

interface DigestFlushResult {
  sent: boolean;
  count: number;
  alerts: AlertSummary[];
}

export const flushDigestIfDue = async (
  runtime: MailSentinelRuntime,
  state: MailSentinelState,
  scanAt: string,
  ledger?: MailLedger,
): Promise<DigestFlushResult> => {
  const pendingAlerts = resolvePendingAmberAlerts(state);
  if (pendingAlerts.length === 0) {
    return { sent: false, count: 0, alerts: [] };
  }
  const lastDigestAt = state.digest.lastDigestAt;
  if (lastDigestAt === undefined) {
    state.digest.lastDigestAt = scanAt;
    return { sent: false, count: 0, alerts: [] };
  }
  const dueAt = new Date(lastDigestAt).getTime() + parseDurationMs(runtime.digestInterval);
  if (Date.now() < dueAt) {
    return { sent: false, count: 0, alerts: [] };
  }
  const coverageLine =
    ledger === undefined ? undefined : buildCoverageLine(ledger, lastDigestAt, new Date());
  await runtime.sendMatrixRoomMessage(
    buildDigestMessage(pendingAlerts, runtime.digestInterval, coverageLine),
  );
  state.digest.lastDigestAt = scanAt;
  state.digest.pendingAmber = [];
  // Persist the order the user actually saw (the visible slice the digest
  // renders) so positional feedback resolves against this digest, not a
  // later re-render with shifted numbering.
  state.digest.lastDigestAlertIds = pendingAlerts
    .slice(0, DIGEST_VISIBLE_LIMIT)
    .map((alert) => alert.alertId);
  for (const alert of pendingAlerts) {
    alert.digestSentAt = scanAt;
  }
  return {
    sent: true,
    count: pendingAlerts.length,
    alerts: pendingAlerts.map((alert) => mapAlertToSummary(alert, "digest")),
  };
};

/**
 * `state.lastError.code` for a scan that was cut short by a termination signal
 * (systemd's `TimeoutStartSec`, an operator's Ctrl-C) rather than by a fault
 * of its own. It still counts as a failed scan — mail was not triaged — but
 * the code lets an operator tell "the supervisor killed us" from "IMAP threw".
 */
export const SCAN_INTERRUPTED_ERROR_CODE = "MAIL_SENTINEL_SCAN_INTERRUPTED";

/** Signals the scan turns into recorded failures instead of dying silently. */
const INTERRUPT_SIGNALS: readonly NodeJS.Signals[] = ["SIGTERM", "SIGINT"];

const describeInterruption = (signal: NodeJS.Signals): string =>
  `Scan interrupted by ${signal} before it completed; mail was not triaged this run.`;

const createInterruptedError = (signal: NodeJS.Signals): Error =>
  Object.assign(new Error(describeInterruption(signal)), { code: SCAN_INTERRUPTED_ERROR_CODE });

const describeError = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

// Zones a late verdict when a stored review lost its policy evaluation (a
// hand-edited state file): as if no policy had matched.
const NO_POLICY_MATCH: PolicyEvaluationResult = {
  scoreModifier: 0,
  zoneFloor: null,
  zoneCeiling: null,
  muted: false,
  minConfidence: null,
  reasons: [],
  matchedPolicyIds: [],
};

/** Once no further attempt can follow, the mail content kept for it goes. */
const dropReviewPayload = (review: ReviewRetryState): void => {
  delete review.candidate;
  delete review.policy;
};

/** Degradation states during which newly seen mail is marked outage-affected. */
const OUTAGE_STATES = new Set<string>(["classification-degraded", "scans-failing"]);

// The search is day-granular (`since:<date of now - lookback - 24h>`), so mail
// older than lookback + 24 h may already be out of its reach.
const SEARCH_WINDOW_SLACK_MS = 24 * 60 * 60 * 1000;

const durationMsOr = (value: string, fallback: string): number => {
  try {
    return parseDurationMs(value);
  } catch {
    return parseDurationMs(fallback);
  }
};

/** A read the tool killed at its deadline, as opposed to one that failed outright. */
const READ_TIMEOUT_PATTERN = /killed by|timed? ?out|timeout/iu;

/**
 * The search that opens every scan, with one retry on a fresh connection
 * (bots#152). Only transient failures are retried: a tool that is missing
 * (`isToolUnavailableError`) can never succeed on a second try and must reach
 * the outer catch unchanged, and a scan that is being terminated stops here.
 * Each failed attempt is recorded as a warning so the scan output (and the
 * journal) shows that the mailbox answered late, not that it was never asked.
 */
const searchMailWithRetry = async (
  runtime: MailSentinelRuntime,
  warnings: string[],
  throwIfInterrupted: () => void,
): Promise<Awaited<ReturnType<MailSentinelRuntime["searchMail"]>>> => {
  let lastError: unknown;
  for (let attempt = 1; attempt <= DEFAULT_IMAP_SEARCH_ATTEMPTS; attempt += 1) {
    try {
      return await runtime.searchMail(DEFAULT_IMAP_SEARCH_LIMIT);
    } catch (error) {
      throwIfInterrupted();
      if (isToolUnavailableError(error)) {
        throw error;
      }
      lastError = error;
      if (attempt < DEFAULT_IMAP_SEARCH_ATTEMPTS) {
        warnings.push(
          `IMAP search attempt ${String(attempt)}/${String(DEFAULT_IMAP_SEARCH_ATTEMPTS)} failed (${describeError(error)}); retrying on a fresh connection.`,
        );
      }
    }
  }
  throw new Error(
    `IMAP search failed after ${String(DEFAULT_IMAP_SEARCH_ATTEMPTS)} attempts: ${describeError(lastError)}`,
  );
};

export interface ScanCommandResult {
  instanceId: string;
  configured: boolean;
  lookbackWindow: string;
  /**
   * The IMAP query the scan actually issued (`since:<date>`, derived from
   * `lookbackWindow`). Absent when IMAP is not configured. Lets an operator or
   * an e2e prove the search was bounded rather than a mailbox-wide `ALL`
   * (bots#142).
   */
  imapSearchQuery?: string;
  processedMessages: number;
  newMessages: number;
  redAlertsSent: number;
  amberQueued: number;
  digestsSent: number;
  remindersSent: number;
  /**
   * Messages the search returned above the watermark that this scan did NOT
   * read because its time budget ran out first. They stay above the watermark
   * and are picked up by the next timer tick. Present only when non-zero.
   */
  deferredMessages?: number;
  lastPollAt: string;
  note?: string;
  /**
   * Total non-fatal warnings this scan produced (F-13). `note` still carries
   * only the first one, so a scan that skipped 40 messages no longer reports
   * the same as one that skipped a single message.
   */
  warningCount?: number;
  alerts: AlertSummary[];
}

export const scan = async (
  options: Pick<CommandOptions, "instance" | "configPath">,
): Promise<ScanCommandResult> => {
  if (options.instance === undefined) {
    throw new Error("Expected --instance <id>");
  }
  // The budget clock starts with the process, not with the mailbox work: the
  // supervisor's TimeoutStartSec is already running through the build
  // announcement and the state-lock wait below.
  const scanDeadline = Date.now() + DEFAULT_SCAN_BUDGET_MS;
  const runtime = await resolveToolRuntime(options.instance, options.configPath);
  // Announce a changed build before the scan body, and outside the state lock
  // (it locks its own record). It runs even when IMAP is unconfigured, because
  // an operator verifying an update needs the notice regardless — and it never
  // throws, so it cannot stop a scan.
  await announceBuildIfChanged(runtime);
  return withLockedState(runtime.statePath, async () => {
    const state = await runtime.readState();
    const policy = await runtime.readPolicy();
    const scanAt = nowIso();
    state.lastPollAt = scanAt;

    if (!runtime.imapConfigured) {
      state.lastError = undefined;
      state.consecutiveFailures = 0;
      // Nothing was scanned, so nothing is degraded. Clearing the counters here
      // stops a node that had IMAP removed from sitting on a stale "degraded"
      // record forever, and lets the recovery notice fire once.
      state.lastScanLlmFailures = 0;
      state.lastScanCandidates = 0;
      state.lastScanWarnings = 0;
      state.degradationState = "healthy";
      await runtime.writeState(state);
      await announceDegradationIfChanged(runtime, "healthy");
      return {
        instanceId: runtime.instanceId,
        configured: false,
        lookbackWindow: runtime.lookbackWindow,
        processedMessages: 0,
        newMessages: 0,
        redAlertsSent: 0,
        amberQueued: 0,
        digestsSent: 0,
        remindersSent: 0,
        lastPollAt: scanAt,
        note: "IMAP is not configured yet.",
        alerts: [],
      };
    }

    // Preflight (#324): a Pro install can ship without the sovereign-tool
    // binary, and a scan without it can NEVER succeed — so it must not take
    // three timer ticks to degrade, and it must never be misnamed as a mailbox
    // failure. This runs after the unconfigured-IMAP short-circuit on purpose:
    // an unconfigured host keeps today's behaviour.
    const availability = await checkToolAvailability();
    if (!availability.ok) {
      state.lastError = {
        code: TOOL_UNAVAILABLE_ERROR_CODE,
        message: availability.reason,
        // The condition clears itself the moment the tool is installed or the
        // override is corrected; the next timer tick then scans normally.
        retryable: true,
      };
      // Deliberately NOT incrementing consecutiveFailures: those count mailbox
      // scans that threw, and letting a missing binary push them toward the
      // scans-failing threshold would mislabel an install defect as a mailbox
      // outage in every counter-based surface (doctor, workspace-state checks).
      const degradation = deriveDegradationState({
        consecutiveFailures: state.consecutiveFailures,
        lastScanLlmFailures: state.lastScanLlmFailures ?? 0,
        lastScanCandidates: state.lastScanCandidates ?? 0,
        toolUnavailable: true,
        previousState: state.degradationState,
      });
      state.degradationState = degradation;
      await runtime.writeState(state);
      await announceDegradationIfChanged(runtime, degradation);
      // Rethrow like the outer catch does: the CLI turns this into a JSON
      // error payload and a non-zero exit code. There is no path where the
      // tool is missing and the scan reports ok.
      throw createToolUnavailableError(availability.reason);
    }

    // Every message this scan sees ends in exactly one ledger outcome. The
    // ledger is persisted on every path out of the scan, success or failure,
    // and its writes never decide whether the scan itself succeeded.
    const ledger = await runtime.readLedger(new Date());
    const outageAtStart = OUTAGE_STATES.has(state.degradationState ?? "");
    const createdThisScan = new Set<string>();
    let ledgerWriteError: string | undefined;
    const writeLedgerSafely = async (): Promise<void> => {
      try {
        await runtime.writeLedger(ledger);
      } catch (error) {
        ledgerWriteError = describeError(error);
      }
    };
    const record = (key: string, outcome: Outcome, attempt = false): void => {
      if (
        recordOutcome(ledger, key, outcome, new Date(), { attempt, outageAffected: outageAtStart })
      ) {
        createdThisScan.add(key);
      }
    };
    const integrityDetails: Record<string, IntegrityDetail> = { ...state.integrityDetails };
    const finalizeLedger = (degradation: string): void => {
      const now = new Date();
      if (OUTAGE_STATES.has(degradation)) {
        markOutageAffected(ledger, createdThisScan);
      }
      pruneLedger(ledger, now);
      state.integrityDetails = Object.fromEntries(
        Object.entries(integrityDetails).filter(([key]) =>
          isUnaccountedState(ledger.entries[key]?.state),
        ),
      );
      state.integrity = summarizeIntegrity(ledger, now);
    };

    // Failure bookkeeping is shared by the ordinary catch below and the
    // termination-signal path, and it must run at most once per scan: the
    // signal handler and the unwinding body would otherwise both bump
    // `consecutiveFailures` for the same failed scan.
    let failureRecorded = false;
    let interruptSignal: NodeJS.Signals | undefined;
    const recordScanFailure = async (error: unknown): Promise<void> => {
      if (failureRecorded) {
        return;
      }
      failureRecorded = true;
      // A tool that vanished mid-scan (preflight passed, then searchMail or
      // readMail hit ENOENT) gets the same honest treatment as the preflight:
      // its own error code, retryable, no mailbox-failure counter increment.
      const toolUnavailable = isToolUnavailableError(error);
      const interrupted = interruptSignal !== undefined;
      state.lastError = {
        code: toolUnavailable
          ? TOOL_UNAVAILABLE_ERROR_CODE
          : interrupted
            ? SCAN_INTERRUPTED_ERROR_CODE
            : "MAIL_SENTINEL_SCAN_FAILED",
        message: interrupted
          ? describeInterruption(interruptSignal as NodeJS.Signals)
          : error instanceof Error
            ? error.message
            : String(error),
        retryable: toolUnavailable,
      };
      if (!toolUnavailable) {
        state.consecutiveFailures += 1;
      }
      // The notice has to run here too, or `scans-failing` — the state that
      // means no mail is being retrieved at all — could never be announced.
      const degradation = deriveDegradationState({
        consecutiveFailures: state.consecutiveFailures,
        lastScanLlmFailures: state.lastScanLlmFailures ?? 0,
        lastScanCandidates: state.lastScanCandidates ?? 0,
        toolUnavailable,
        previousState: state.degradationState,
      });
      state.degradationState = degradation;
      finalizeLedger(degradation);
      await writeLedgerSafely();
      await runtime.writeState(state);
      await announceDegradationIfChanged(runtime, degradation);
    };
    // Without a handler, SIGTERM (systemd's TimeoutStartSec,
    // 90s ahead of its SIGKILL) ends the process before any of the above runs,
    // so a scan that hangs long enough to be killed is exactly the one that
    // never gets counted. Persist the failure the moment the signal lands —
    // independently of whatever the body is stuck on — then let the body
    // unwind (its children die with the same signal) so the lock is released
    // and the CLI exits non-zero on its own.
    const onInterrupt = (signal: NodeJS.Signals): void => {
      interruptSignal = signal;
      // Best effort by design: if even the state write fails now there is
      // nothing left to fall back to, and an unhandled rejection would only
      // replace one silent death with another.
      recordScanFailure(createInterruptedError(signal)).catch(() => undefined);
    };
    const throwIfInterrupted = (): void => {
      if (interruptSignal !== undefined) {
        throw createInterruptedError(interruptSignal);
      }
    };
    for (const signal of INTERRUPT_SIGNALS) {
      process.once(signal, onInterrupt);
    }

    let scanResult: ScanCommandResult;
    try {
      const rules = await runtime.readRules();
      let previousLastSeenUid = state.mailbox.lastSeenUid;
      const reminderAlerts: AlertSummary[] = [];
      for (const alert of state.alerts) {
        if (
          alert.zone === "red" &&
          alert.reminderDueAt !== undefined &&
          alert.feedbackState === "pending" &&
          new Date(alert.reminderDueAt).getTime() <= Date.now()
        ) {
          await runtime.sendMatrixRoomMessage(buildRedAlertMessage(alert, "reminder"));
          alert.lastReminderAt = scanAt;
          alert.reminderDueAt = undefined;
          state.lastAlertAt = scanAt;
          reminderAlerts.push(mapAlertToSummary(alert, "reminder"));
        }
      }

      const warnings: string[] = [];
      // The independent inventory runs before the search, and its result is
      // persisted before the search too, so a scan that dies later still keeps
      // the record of what was in the mailbox.
      const inventory = await takeInventory(runtime, ledger, new Date(), {
        searchWindowMs: durationMsOr(runtime.lookbackWindow, "1h") + SEARCH_WINDOW_SLACK_MS,
        outageAffected: outageAtStart,
      });
      if (inventory.kind === "failed") {
        warnings.push(`Mail inventory failed (${inventory.message}); coverage is partial.`);
      }
      for (const key of inventory.kind === "listed" ? inventory.created : []) {
        createdThisScan.add(key);
      }
      await writeLedgerSafely();
      throwIfInterrupted();
      const searchResult = await searchMailWithRetry(runtime, warnings, throwIfInterrupted);
      throwIfInterrupted();
      // The mail tool can annotate a structurally impaired mailbox view (e.g.
      // a POP3 window stuck in the past that hides recent mail). Without
      // surfacing it, such a scan is indistinguishable from a healthy quiet
      // mailbox — the silent-mail-loss shape this bot must never present.
      if (typeof searchResult.note === "string" && searchResult.note.length > 0) {
        warnings.push(searchResult.note);
      }
      const searchMessages = Array.isArray(searchResult.messages)
        ? searchResult.messages.slice().sort((left, right) => left.uid - right.uid)
        : [];
      const observedUidValidity = searchResult.uidValidity;
      if (observedUidValidity !== undefined) {
        const previousUidValidity = state.mailbox.uidValidity;
        if (previousUidValidity !== undefined && previousUidValidity !== observedUidValidity) {
          warnings.push(
            `IMAP UIDVALIDITY changed from ${previousUidValidity} to ${observedUidValidity}; resetting lastSeenUid to re-scan the mailbox.`,
          );
          state.mailbox.lastSeenUid = undefined;
          previousLastSeenUid = undefined;
          // Identifiers restart in a new key space; the same mail may be
          // counted again under new keys, so the day carries no clean claim.
          flagDay(ledger, localDay(new Date()), "coverage-break");
        }
        state.mailbox.uidValidity = observedUidValidity;
      }
      const keySpace = buildKeySpace(runtime.mailProtocol, observedUidValidity);
      const keyFor = (uid: number): string => buildLedgerKey(keySpace, uid);
      if (
        typeof searchResult.totalMatches === "number" &&
        searchResult.totalMatches > searchMessages.length
      ) {
        noteSearchTruncated(
          ledger,
          keySpace,
          searchMessages[0]?.uid ?? Number.POSITIVE_INFINITY,
          new Date(),
        );
      }
      let redAlertsSent = 0;
      let amberQueued = 0;
      // F-01: a failing semantic reviewer never reaches the outer catch, so it
      // leaves `consecutiveFailures` at 0 and looks identical to a healthy scan.
      // These two counters are the only evidence that survives the loop.
      let llmFailures = 0;
      let llmCandidates = 0;
      // once the provider refused to route a review under the
      // configured privacy constraints, no further candidate is sent this
      // scan. The refusal is a policy outcome, not a transient fault, and
      // re-sending other mail would not change it. Every candidate that would
      // have been reviewed still counts as a failure so the scan degrades.
      let llmRoutingRefused: string | undefined;
      // Reviews in a row that ended without a verdict. At the breaker limit the
      // reviewer is taken to be down for the rest of the scan: the remaining
      // candidates are postponed instead of each waiting out its own calls.
      let consecutiveReviewFailures = 0;
      // A reply the zone logic can use, from new mail or a re-review. Only such
      // a scan shows the reviewer is back, so only it runs the recovery pass.
      let reviewerAnswered = false;
      // Alerts opened by this scan's new mail: their next review is on a later scan.
      const openedThisScan = new Set<string>();
      const alerts: AlertSummary[] = [...reminderAlerts];
      // Watermark only ever advances past mail we actually reckoned with —
      // messages processed this scan or already seen in a prior one. Messages
      // skipped here without being read (too large, unreadable) must NOT push it
      // forward, or their UID would gate every lower-UID unprocessed message out
      // forever (silent, permanent mail loss). Seeded from the prior watermark so
      // it never moves backward.
      let highestConsideredUid = state.mailbox.lastSeenUid ?? 0;
      let deferredMessages = 0;

      for (const [index, summary] of searchMessages.entries()) {
        throwIfInterrupted();
        // The search is bounded by a day-granular `SINCE`, so it
        // returns the same 24–48h of mail on every 30-minute tick. Reading each
        // of those messages again — a fresh IMAP connection and a full body
        // download per message — is what ramped scan time past the supervisor's
        // ceiling on a busy mailbox. Anything at or below the watermark was
        // reckoned with by an earlier scan (`shouldConsider` below would ignore
        // it anyway), so it is not worth a read. Ascending-UID order means every
        // message from here on is new. The watermark is already `undefined`
        // here when UIDVALIDITY changed, so a reset mailbox is re-read in full.
        if (state.mailbox.lastSeenUid !== undefined && summary.uid <= state.mailbox.lastSeenUid) {
          noteBelowWatermark(ledger, keyFor(summary.uid));
          continue;
        }
        const key = keyFor(summary.uid);
        const summaryDetail = (): IntegrityDetail => ({
          from: parseAddressFromList(summary.from),
          subject: compactText(summary.subject ?? "(no subject)"),
        });
        // Stop reading once the budget is spent and finish on our own terms.
        // The watermark only advances past what was actually read, so the
        // messages left here are simply the first ones the next tick reads —
        // deferred, not dropped.
        if (Date.now() >= scanDeadline) {
          deferredMessages = searchMessages.length - index;
          for (const deferred of searchMessages.slice(index)) {
            record(keyFor(deferred.uid), { state: "deferred" });
          }
          warnings.push(
            `Scan time budget (${String(Math.round(DEFAULT_SCAN_BUDGET_MS / 1000))}s) exhausted; deferred ${String(deferredMessages)} unread message(s) to the next scan.`,
          );
          break;
        }
        if (typeof summary.size === "number" && summary.size > DEFAULT_IMAP_READ_MAX_BYTES) {
          warnings.push(
            `Skipped UID ${String(summary.uid)} because it exceeds the IMAP read limit.`,
          );
          record(key, { state: "too-large" });
          integrityDetails[key] = summaryDetail();
          continue;
        }
        let readResult: Awaited<ReturnType<MailSentinelRuntime["readMail"]>>;
        try {
          readResult = await runtime.readMail(summary.uid);
        } catch (error) {
          // A read that died because the whole unit is being terminated is not
          // a per-message problem either: the scan is over.
          throwIfInterrupted();
          // A tool that disappeared mid-scan (after the preflight and the
          // search succeeded) must not be downgraded to a per-message warning:
          // the scan would then finish "ok" with a quiet-inbox result while
          // scanning is actually impossible. Escalate to the outer catch,
          // which maps it to the tool-unavailable degradation.
          if (isToolUnavailableError(error)) {
            throw error;
          }
          const readError = describeError(error);
          warnings.push(
            `Skipped UID ${String(summary.uid)} because it could not be read: ${readError}`,
          );
          record(
            key,
            {
              state: "read-failed",
              reason: READ_TIMEOUT_PATTERN.test(readError) ? "timeout" : "other",
            },
            true,
          );
          integrityDetails[key] = summaryDetail();
          continue;
        }
        const parsed = parseMessage(summary, readResult);
        // The message was read successfully, so it is one we have reckoned with —
        // either already known (processed in a prior scan) or a new one we are
        // about to consider below. Either way its UID may hold the watermark.
        highestConsideredUid = Math.max(highestConsideredUid, parsed.uid);
        const knownMessage = state.messages[parsed.key];
        const shouldConsider =
          knownMessage === undefined &&
          (state.mailbox.lastSeenUid === undefined || parsed.uid > state.mailbox.lastSeenUid);
        state.messages[parsed.key] = {
          key: parsed.key,
          uid: parsed.uid,
          ...(parsed.messageId === undefined ? {} : { messageId: parsed.messageId }),
          subject: parsed.subject,
          normalizedThreadSubject: parsed.normalizedThreadSubject,
          from: parsed.from,
          ...(parsed.fromAddress === undefined ? {} : { fromAddress: parsed.fromAddress }),
          ...(parsed.domain === undefined ? {} : { domain: parsed.domain }),
          ...(parsed.date === undefined ? {} : { date: parsed.date }),
          snippet: parsed.snippet,
          toAddresses: parsed.toAddresses,
          firstSeenAt: knownMessage?.firstSeenAt ?? scanAt,
          lastSeenAt: scanAt,
          ...(knownMessage?.alertId === undefined ? {} : { alertId: knownMessage.alertId }),
        };
        if (!shouldConsider) {
          // Same Message-ID already handled under another identifier: it
          // inherits that outcome rather than being left without one.
          const entry = ledger.entries[key];
          if (entry === undefined || entry.state === "pending") {
            const knownAlertId = (knownMessage as StoredMessage).alertId;
            const knownZone =
              state.alerts.find((alert) => alert.alertId === knownAlertId)?.zone ?? "gray";
            record(key, { state: knownZone, review: "duplicate" }, true);
          }
          continue;
        }

        const scored = scoreMessage(parsed, state, rules);
        const policyResult = evaluatePolicy(parsed, scored, policy, new Date(scanAt));
        if (
          !scored.candidate &&
          policyResult.zoneFloor === null &&
          scored.score + policyResult.scoreModifier < rules.thresholds.candidate
        ) {
          state.zoneHistory.push({
            at: scanAt,
            messageKey: parsed.key,
            zone: "gray",
            reason: "candidate threshold not reached",
          });
          record(key, { state: "gray", review: "rules-only" }, true);
          continue;
        }
        // everything that can suppress a mail locally is evaluated
        // BEFORE the semantic reviewer sees it. A muted sender or a detected
        // newsletter never leaves the node.
        const bulk = detectBulkSignals(parsed, rules.bulk);
        let llmResult: LlmResult | null = null;
        let reviewSkippedReason: string | undefined;
        let reviewRefused = false;
        // Never sent to the reviewer, so no review attempt is counted for it.
        let reviewPostponed = false;
        let reviewFailureReason: string | undefined;
        const reviewCandidate = buildLlmCandidate(parsed, scored, {
          senderDetail: runtime.llmSenderDetail,
        });
        if (policyResult.muted) {
          // determineZone returns gray for a muted mail regardless of the
          // reviewer, so nothing is lost by not asking.
          reviewSkippedReason = "semantic review skipped: sender muted by policy";
        } else if (bulk.isBulk) {
          reviewSkippedReason = REVIEW_SKIPPED_BULK_REASON;
        } else if (llmRoutingRefused !== undefined) {
          llmCandidates += 1;
          llmFailures += 1;
          reviewRefused = true;
        } else if (
          consecutiveReviewFailures >= LLM_REVIEW_BREAKER_FAILURES ||
          Date.now() >= scanDeadline
        ) {
          // Postponed mail still counts as a reviewer failure, so a scan whose
          // reviewer is down degrades even when most of it was never sent.
          llmCandidates += 1;
          llmFailures += 1;
          reviewPostponed = true;
          if (consecutiveReviewFailures < LLM_REVIEW_BREAKER_FAILURES) {
            warnings.push(
              `Scan time budget (${String(Math.round(DEFAULT_SCAN_BUDGET_MS / 1000))}s) exhausted before the semantic review of UID ${String(parsed.uid)}; review postponed.`,
            );
          }
        } else {
          llmCandidates += 1;
          try {
            llmResult = await runtime.classifyCandidate(reviewCandidate, {
              deadline: scanDeadline,
            });
            consecutiveReviewFailures = 0;
            reviewerAnswered ||= !isDefaultedLlmResult(llmResult);
          } catch (error) {
            llmFailures += 1;
            const message = error instanceof Error ? error.message : String(error);
            if (isLlmRoutingRefusedError(error)) {
              llmRoutingRefused = message;
              reviewRefused = true;
              warnings.push(
                `Semantic review refused by the model provider under the configured privacy routing; no further mail is sent to the reviewer this scan: ${message}`,
              );
            } else {
              consecutiveReviewFailures += 1;
              reviewFailureReason = reviewAttemptsOf(error)?.at(-1)?.reason;
              warnings.push(`Semantic review failed for UID ${String(parsed.uid)}: ${message}`);
              if (consecutiveReviewFailures === LLM_REVIEW_BREAKER_FAILURES) {
                warnings.push(
                  `Semantic review failed for ${String(LLM_REVIEW_BREAKER_FAILURES)} messages in a row; no further mail is sent to the reviewer this scan.`,
                );
              }
            }
          }
        }

        const zoneDecision = determineZone({
          scored,
          policyResult,
          llmResult,
          rules,
          bulk,
          reviewSkippedReason,
        });
        // determineZone always populates at least one reason.
        state.zoneHistory.push({
          at: scanAt,
          messageKey: parsed.key,
          zone: zoneDecision.zone,
          reason: zoneDecision.reasons[0] as string,
        });
        // The reviewer gave no verdict and nothing excludes the mail: later
        // scans review it again. A fallback gray opens no alert, and no
        // verdict could lift it (the threshold or a policy ceiling holds it).
        const retryReview =
          llmResult === null &&
          !policyResult.muted &&
          !bulk.isBulk &&
          !reviewRefused &&
          zoneDecision.zone !== "gray";
        // A fallback zone still drives the alert as before, but without a
        // review verdict it is counted as `no-verdict:*` (or in progress while
        // it is retried), never as a verdict.
        const outcome: Outcome = policyResult.muted
          ? { state: zoneDecision.zone, review: "policy-skipped" }
          : bulk.isBulk
            ? { state: zoneDecision.zone, review: "rules-only" }
            : reviewRefused
              ? { state: "no-verdict:refused" }
              : retryReview
                ? { state: "deferred", reason: REVIEW_RETRY_REASON }
                : llmResult === null
                  ? {
                      state: "no-verdict:reviewer-unavailable",
                      reason: reviewPostponed ? "postponed" : reviewFailureReason,
                    }
                  : isDefaultedLlmResult(llmResult)
                    ? { state: "no-verdict:defaulted" }
                    : { state: zoneDecision.zone, review: "reviewer" };
        record(key, outcome, !reviewPostponed);
        if (isUnaccountedState(outcome.state)) {
          integrityDetails[key] = { from: parsed.from, subject: parsed.subject };
        }
        if (zoneDecision.zone === "gray") {
          continue;
        }

        const alertId = randomUUID();
        // Copy a capped excerpt onto the alert now, from the local snippet only,
        // so the alert is self-contained and survives pruning (#102). Omitted
        // cleanly when the message had no usable snippet.
        const excerpt = buildExcerpt(parsed.snippet);
        const alert: StoredAlert = {
          alertId,
          // Mint a stable short handle, lengthening past the default only if a
          // shorter prefix would collide with an existing live alert's ref.
          shortRef: mintShortRef(
            alertId,
            state.alerts
              .map((existing) => existing.shortRef)
              .filter((ref): ref is string => typeof ref === "string"),
          ),
          messageKey: parsed.key,
          uid: parsed.uid,
          ...(parsed.messageId === undefined ? {} : { messageId: parsed.messageId }),
          zone: zoneDecision.zone,
          category: scored.category,
          subject: parsed.subject,
          from: parsed.from,
          ...(parsed.fromAddress === undefined ? {} : { fromAddress: parsed.fromAddress }),
          ...(parsed.domain === undefined ? {} : { domain: parsed.domain }),
          toAddresses: parsed.toAddresses,
          why: buildUserFacingWhy(zoneDecision, llmResult),
          ...(excerpt === undefined ? {} : { excerpt }),
          ...(parsed.date === undefined ? {} : { receivedAt: parsed.date }),
          sentAt: scanAt,
          score: scored.score,
          adjustedScore: zoneDecision.adjustedScore,
          categoryScores: scored.categoryScores,
          reasons: scored.reasons,
          matchedRuleIds: scored.matchedRuleIds,
          feedbackState: "pending",
          policyModifiers: policyResult.reasons,
          llmResult,
          confidence: llmResult?.confidence ?? null,
          ...(retryReview
            ? {
                review: {
                  status: "retrying" as const,
                  attempts: reviewPostponed ? 0 : 1,
                  firstFailedAt: scanAt,
                  ...(reviewPostponed ? {} : { lastAttemptAt: scanAt }),
                  lastReason: reviewPostponed ? "postponed" : reviewFailureReason,
                  ledgerKey: key,
                  candidate: reviewCandidate,
                  policy: policyResult,
                },
              }
            : {}),
        };
        state.alerts.push(alert);
        openedThisScan.add(alert.alertId);
        const storedMessage = state.messages[parsed.key];
        if (storedMessage !== undefined) {
          storedMessage.alertId = alert.alertId;
        }
        alerts.push(mapAlertToSummary(alert, "new-alert"));
        if (alert.zone === "red") {
          await runtime.sendMatrixRoomMessage(buildRedAlertMessage(alert, "new-alert"));
          redAlertsSent += 1;
          state.lastAlertAt = scanAt;
        } else {
          queueAmberAlert(state, alert.alertId);
          amberQueued += 1;
        }
      }

      const canSendReview = (): boolean =>
        llmRoutingRefused === undefined &&
        consecutiveReviewFailures < LLM_REVIEW_BREAKER_FAILURES &&
        Date.now() < scanDeadline;
      const noteUnchecked = (alert: StoredAlert, key: string): void => {
        integrityDetails[key] = { from: alert.from, subject: alert.subject };
      };
      const exhaustReview = (alert: StoredAlert, review: ReviewRetryState, attempt: boolean) => {
        review.status = "exhausted";
        record(
          review.ledgerKey,
          { state: "no-verdict:reviewer-unavailable", reason: "retries-exhausted" },
          attempt,
        );
        noteUnchecked(alert, review.ledgerKey);
        warnings.push(
          `No semantic review verdict for UID ${String(alert.uid)} after ${String(review.attempts)} attempt(s); it stays not reviewed until the reviewer answers again.`,
        );
      };

      // A late verdict updates the alert it belongs to in place: same alertId,
      // same short ref. Only a change to red is announced, once; a downgrade
      // is silent and just leaves the pending digest.
      const applyLateVerdict = async (
        alert: StoredAlert,
        review: ReviewRetryState,
        result: LlmResult,
      ): Promise<void> => {
        const decision = determineZone({
          scored: {
            score: alert.score ?? 0,
            categoryScores: alert.categoryScores ?? {},
            category: alert.category,
          },
          policyResult: review.policy ?? NO_POLICY_MATCH,
          llmResult: result,
          rules,
        });
        const previousZone = alert.zone;
        alert.zone = decision.zone;
        alert.adjustedScore = decision.adjustedScore;
        alert.why = buildUserFacingWhy(decision, result);
        alert.llmResult = result;
        alert.confidence = result.confidence;
        review.status = "reviewed";
        dropReviewPayload(review);
        state.zoneHistory.push({
          at: nowIso(),
          messageKey: alert.messageKey ?? review.ledgerKey,
          zone: decision.zone,
          reason: decision.reasons[0] as string,
        });
        const outcome: Outcome = isDefaultedLlmResult(result)
          ? { state: "no-verdict:defaulted" }
          : { state: decision.zone, review: "reviewer", reason: LATE_VERDICT_REASON };
        record(review.ledgerKey, outcome, true);
        if (isUnaccountedState(outcome.state)) {
          noteUnchecked(alert, review.ledgerKey);
        }
        if (decision.zone !== "amber") {
          state.digest.pendingAmber = state.digest.pendingAmber.filter(
            (alertId) => alertId !== alert.alertId,
          );
        }
        if (decision.zone === "red" && previousZone !== "red") {
          await runtime.sendMatrixRoomMessage(buildRedAlertMessage(alert, "late"));
          redAlertsSent += 1;
          state.lastAlertAt = scanAt;
          alerts.push(mapAlertToSummary(alert, "late"));
        }
      };

      const reviewAgain = async (alert: StoredAlert, recovery: boolean): Promise<void> => {
        const review = alert.review as ReviewRetryState;
        // Counted and written before the call, so a scan that dies in the
        // call (even by SIGKILL) has still used up the attempt.
        review.attempts += 1;
        review.lastAttemptAt = nowIso();
        if (recovery) {
          review.recoveryAttempted = true;
        }
        await runtime.writeState(state);
        llmCandidates += 1;
        let result: LlmResult;
        try {
          result = await runtime.classifyCandidate(review.candidate as LlmCandidate, {
            deadline: scanDeadline,
          });
        } catch (error) {
          throwIfInterrupted();
          llmFailures += 1;
          const message = describeError(error);
          if (isLlmRoutingRefusedError(error)) {
            llmRoutingRefused = message;
            warnings.push(
              `Semantic review refused by the model provider under the configured privacy routing; no further mail is sent to the reviewer this scan: ${message}`,
            );
            review.status = "stopped";
            dropReviewPayload(review);
            record(review.ledgerKey, { state: "no-verdict:refused" }, true);
            noteUnchecked(alert, review.ledgerKey);
            return;
          }
          consecutiveReviewFailures += 1;
          review.lastReason = reviewAttemptsOf(error)?.at(-1)?.reason;
          warnings.push(
            `Semantic review failed again for UID ${String(alert.uid)} (attempt ${String(review.attempts)}): ${message}`,
          );
          if (consecutiveReviewFailures === LLM_REVIEW_BREAKER_FAILURES) {
            warnings.push(
              `Semantic review failed for ${String(LLM_REVIEW_BREAKER_FAILURES)} messages in a row; no further mail is sent to the reviewer this scan.`,
            );
          }
          if (recovery) {
            dropReviewPayload(review);
            record(
              review.ledgerKey,
              { state: "no-verdict:reviewer-unavailable", reason: "recovery-failed" },
              true,
            );
            noteUnchecked(alert, review.ledgerKey);
          } else if (isReviewRetryOver(review, new Date())) {
            exhaustReview(alert, review, true);
          } else {
            record(review.ledgerKey, { state: "deferred", reason: REVIEW_RETRY_REASON }, true);
          }
          return;
        }
        consecutiveReviewFailures = 0;
        reviewerAnswered ||= !isDefaultedLlmResult(result);
        await applyLateVerdict(alert, review, result);
      };

      // Close what can no longer be retried before choosing what to send.
      for (const alert of state.alerts) {
        const review = alert.review;
        if (review === undefined || openedThisScan.has(alert.alertId)) {
          continue;
        }
        const now = new Date();
        if (review.status === "exhausted" && isPastRecoveryHorizon(review, now)) {
          dropReviewPayload(review);
        } else if (review.status === "retrying" && hasOperatorFeedback(alert)) {
          review.status = "stopped";
          dropReviewPayload(review);
          record(review.ledgerKey, {
            state: "no-verdict:reviewer-unavailable",
            reason: "operator-feedback",
          });
          noteUnchecked(alert, review.ledgerKey);
        } else if (review.status === "retrying" && isReviewRetryOver(review, now)) {
          exhaustReview(alert, review, false);
        }
      }
      // Re-reviews come after the new mail and share its breaker and budget.
      for (const alert of selectReviewRetries(state.alerts, new Date(), openedThisScan)) {
        throwIfInterrupted();
        if (!canSendReview()) {
          break;
        }
        await reviewAgain(alert, false);
      }
      if (reviewerAnswered) {
        for (const alert of selectReviewRecoveries(state.alerts, new Date())) {
          throwIfInterrupted();
          if (!canSendReview()) {
            break;
          }
          await reviewAgain(alert, true);
        }
      }
      resolveStuckReviewRetries(
        ledger,
        new Date(),
        REVIEW_RETRY_WINDOW_MS + durationMsOr(runtime.pollInterval, "30m"),
      );

      // Last checkpoint before the success write: an interrupt that landed
      // during the final read must not turn into a "healthy" scan record.
      throwIfInterrupted();
      resolveOverduePending(
        ledger,
        new Date(),
        pendingGraceMs(durationMsOr(runtime.pollInterval, "30m")),
      );
      const digestResult = await flushDigestIfDue(runtime, state, scanAt, ledger);
      if (digestResult.sent) {
        state.lastAlertAt = scanAt;
      }

      // Advance only to the highest UID we actually reckoned with this scan, not
      // the max of every searched UID — a skipped (too-large/unreadable) message
      // at a high UID must not bury lower-UID unprocessed mail behind the
      // watermark. `highestConsideredUid` is seeded from the prior value, so this
      // never moves the watermark backward.
      state.mailbox.lastSeenUid = highestConsideredUid;
      state.lastImapSuccessAt = scanAt;
      state.lastError = undefined;
      state.consecutiveFailures = 0;
      // Record what this scan actually observed *before* the state is written,
      // so `doctor` reads the same counters the notice below is derived from.
      state.lastScanLlmFailures = llmFailures;
      state.lastScanCandidates = llmCandidates;
      const degradation = deriveDegradationState({
        consecutiveFailures: state.consecutiveFailures,
        lastScanLlmFailures: llmFailures,
        lastScanCandidates: llmCandidates,
        // #151: a quiet scan must not clear a degraded reviewer; only a scan
        // that classified something without failure does.
        previousState: state.degradationState,
      });
      state.degradationState = degradation;
      finalizeLedger(degradation);
      // Only the final write decides whether this scan's outcomes are on disk.
      ledgerWriteError = undefined;
      await writeLedgerSafely();
      if (ledgerWriteError !== undefined) {
        warnings.push(`Outcome ledger could not be written: ${ledgerWriteError}`);
      }
      state.lastScanWarnings = warnings.length;
      await runtime.writeState(state);
      // Outside the send-bearing loop but still inside the state lock, matching
      // how the digest and alert sends already work. It never throws.
      await announceDegradationIfChanged(runtime, degradation);
      if (await announceUnaccountedIfDue(runtime, ledger, new Date())) {
        await writeLedgerSafely();
      }
      scanResult = {
        instanceId: runtime.instanceId,
        configured: true,
        lookbackWindow: runtime.lookbackWindow,
        imapSearchQuery: searchResult.query,
        processedMessages: searchMessages.length,
        newMessages: searchMessages.filter((message) => (previousLastSeenUid ?? 0) < message.uid)
          .length,
        redAlertsSent,
        amberQueued,
        digestsSent: digestResult.sent ? 1 : 0,
        remindersSent: reminderAlerts.length,
        ...(deferredMessages === 0 ? {} : { deferredMessages }),
        lastPollAt: scanAt,
        ...(warnings.length === 0
          ? {}
          : { note: warnings[0] as string, warningCount: warnings.length }),
        alerts,
      };
    } catch (error) {
      await recordScanFailure(error);
      throw error;
    } finally {
      for (const signal of INTERRUPT_SIGNALS) {
        process.off(signal, onInterrupt);
      }
    }
    return scanResult;
  });
};
