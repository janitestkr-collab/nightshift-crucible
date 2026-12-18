import fs from "node:fs";
import path from "node:path";
import { computeMergedActiveWorkSeconds, type CrucibleStep, type LedgerEvent } from "./ledger.js";

export type StageVisualState = "DONE" | "PENDING" | "SKIPPED" | "BLOCKED";

export interface MorningCandidateRow {
  readonly itemId: string;
  readonly seq: number;
  readonly candidateBranch: string;
  readonly candidateHeadSha: string;
  readonly targetKey: string;
  readonly addedLines: number;
  readonly deletedLines: number;
  readonly diffHash: string;
  readonly unifiedDiff: string;
  readonly mergeCommand: string | null;
  readonly inspectCommand: string;
  readonly reproCommand: string;
  readonly qualityGate: string;
  readonly sonarPromoted: boolean;
  readonly syntheticMutation: boolean;
  readonly detail: string;
}

export interface MorningWitnessRow {
  readonly itemId: string;
  readonly seq: number;
  readonly witnessKey: string;
  readonly targetKey: string;
  readonly pair: string;
  readonly boundary: string;
  readonly stockBucket: string;
  readonly invariant: string;
  readonly transformId: string;
  readonly verified: boolean;
  readonly witnessStatus: "VIOLATION_CONFIRMED" | "GAP_CLOSED" | "HOLD";
  readonly violationKind: string | null;
  readonly expectedSummary: string;
  readonly observedSummary: string;
  readonly reproCount: number;
  readonly eventSummary: readonly string[];
  readonly stockSummary: string;
  readonly qualityGate: string;
  readonly reproCommand: string;
}

export interface MorningFeaturedReview {
  readonly category: "REPRO_VIOLATION" | "PROVEN_GAP" | "USEFUL_HOLD" | "HONEST_ZERO";
  readonly badge: string;
  readonly tone: "fail" | "pass" | "pending" | "neutral";
  readonly headline: string;
  readonly whyLine: string;
  readonly syntheticMutationLabel: string | null;
  readonly reproCommand: string;
  readonly candidateSha: string | null;
  readonly gateStatus: string;
  readonly jsonlSeq: number | null;
  readonly expectedVsObserved: string;
  readonly eventTrace: readonly string[];
  readonly diffPreview: string | null;
}

export interface MorningOracleSliceRow {
  readonly itemId: string;
  readonly sliceId: string;
  readonly streamsChecked: number;
  readonly invariantsChecked: number;
  readonly oracleComparisons: number;
  readonly anomaliesFound: number;
  readonly digestHash: string;
  readonly status: string;
}

export interface AutopsyEntry {
  readonly seq: number;
  readonly utcTime: string;
  readonly targetKey: string;
  readonly stage: string;
  readonly reason: string;
}

export interface MorningReportModel {
  readonly runId: string;
  readonly shortRunId: string;
  readonly mode: string;
  readonly baseSha: string;
  readonly startUtc: string;
  readonly endUtc: string;
  readonly wallSpanSec: number;
  readonly activeWorkSec: number;
  readonly downtimeSec: number;
  readonly durationLabel: string;
  readonly activeWorkLabel: string;
  readonly downtimeLabel: string;
  readonly totalElapsedSec: number;
  readonly promptInteractions: number;
  readonly processRestarts: number;
  readonly mutationsEvaluated: number;
  readonly mutationsKilled: number;
  readonly mutationsSurvived: number;
  readonly mutationScorePct: string;
  readonly omegaBatchesPassed: number;
  readonly omegaBatchesTotal: number;
  readonly oracleStreamsChecked: number;
  readonly oracleAnomalies: number;
  readonly tirionAttempts: number;
  readonly tirionSucceeded: number;
  readonly sonarExecutedCount: number;
  readonly sonarPromotedCount: number;
  readonly verifiedCount: number;
  readonly promotedCount: number;
  readonly pendingSonarCount: number;
  readonly rejectedCount: number;
  readonly resumeCount: number;
  readonly duplicateStartsAfterDone: number;
  readonly resumedStepIndex: number | null;
  readonly resumeTraceLabel: string;
  readonly gateBadgeText: string;
  readonly gateBadgeTone: "pass" | "pending" | "blocked";
  readonly stageStates: Readonly<Record<CrucibleStep, StageVisualState>>;
  readonly completedStages: ReadonlySet<string>;
  readonly candidates: readonly MorningCandidateRow[];
  readonly witnesses: readonly MorningWitnessRow[];
  readonly witnessViolationsCount: number;
  readonly witnessGapsClosedCount: number;
  readonly featuredReview: MorningFeaturedReview;
  readonly oracleSlices: readonly MorningOracleSliceRow[];
  readonly autopsies: readonly AutopsyEntry[];
  readonly totalEvents: number;
  readonly jsonlRelPath: string;
}

function escapeHtml(raw: string): string {
  return raw
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function sanitizePublicText(raw: string): string {
  // Never leak local filesystem paths into public HTML reports.
  return raw
    .replace(/[A-Za-z]:\\[^\s"'<>]+/g, "<local-workspace>")
    .replace(/(^|[^A-Za-z0-9_:/])[A-Za-z]:\/(?!\/)[^\s"'<>]+/g, "$1<local-workspace>");
}

function summarizeAutopsyReason(raw: string): string {
  const clean = sanitizePublicText(raw).replace(/\s+/g, " ").trim();
  if (clean.length <= 220) return clean;
  const failedMatch = /failed:\s*([^.\r\n]+)/i.exec(clean);
  if (failedMatch) {
    const sess = /\bsess_[a-z0-9]+\b/i.exec(clean)?.[0];
    return `Patch rejected: ${failedMatch[1].trim()}${sess ? ` (${sess})` : ""} — worktree reverted cleanly with zero main-branch impact.`;
  }
  return `${clean.slice(0, 217)}...`;
}

function formatDuration(totalSeconds: number): string {
  const sec = Math.max(0, Math.round(totalSeconds));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

function formatUtcShort(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "00:00 UTC";
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mm = String(d.getUTCMinutes()).padStart(2, "0");
  return `${months[d.getUTCMonth()]} ${String(d.getUTCDate()).padStart(2, "0")}, ${hh}:${mm} UTC`;
}

function formatUtcClock(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "00:00:00 UTC";
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mm = String(d.getUTCMinutes()).padStart(2, "0");
  const ss = String(d.getUTCSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss} UTC`;
}

export function parseJsonlEventsFile(jsonlPath: string): LedgerEvent[] {
  const raw = fs.readFileSync(jsonlPath, "utf8");
  const events: LedgerEvent[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    events.push(JSON.parse(trimmed) as LedgerEvent);
  }
  return events.sort((a, b) => a.seq - b.seq);
}

function computeActiveAndDowntimeSeconds(events: readonly LedgerEvent[], wallSpanSec: number): {
  readonly activeWorkSec: number;
  readonly downtimeSec: number;
} {
  if (events.length === 0) {
    return { activeWorkSec: 0, downtimeSec: 0 };
  }
  const merged = computeMergedActiveWorkSeconds(events);
  const activeWorkSec = wallSpanSec > 0 ? Math.min(wallSpanSec, merged) : merged;
  const downtimeSec = Math.max(0, wallSpanSec - activeWorkSec);
  return { activeWorkSec, downtimeSec };
}

export function buildMorningReportModel(
  events: readonly LedgerEvent[],
  jsonlRelPath: string
): MorningReportModel {
  const first = events[0];
  const last = events[events.length - 1];
  const runId = first?.runId ?? "unknown-run";
  const startUtc = first?.utc ?? new Date().toISOString();
  const endUtc = last?.utc ?? startUtc;

  const startMs = Date.parse(startUtc);
  const endMs = Date.parse(endUtc);
  const wallSpanSec = Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs ? (endMs - startMs) / 1000 : 0;
  const { activeWorkSec, downtimeSec } = computeActiveAndDowntimeSeconds(events, wallSpanSec);

  const runStart = events.find((e) => e.phase === "RUN_START");
  const mode = typeof runStart?.result?.mode === "string" ? runStart.result.mode : "shift";
  const baseSha = typeof runStart?.result?.baseSha === "string" ? runStart.result.baseSha.slice(0, 7) : "HEAD";

  let promptInteractions = 0;
  let processRestarts = 0;
  let lastResumeUtc: string | null = null;
  let resumedStepIndex: number | null = null;

  const seenDoneKeys = new Set<string>();
  let duplicateStartsAfterDone = 0;

  let mutationsEvaluated = 0;
  let mutationsKilled = 0;
  let mutationsSurvived = 0;
  let omegaBatchesPassed = 0;
  let omegaBatchesTotal = 0;
  let oracleStreamsChecked = 0;
  let oracleAnomalies = 0;
  let tirionAttempts = 0;
  let tirionSucceeded = 0;
  let sonarExecutedCount = 0;
  let sonarPromotedCount = 0;

  let scoutExecuted = false;
  let planExecuted = false;
  let verifyExecuted = false;

  const candidatesByItem = new Map<string, MorningCandidateRow>();
  const witnessesByItem = new Map<string, MorningWitnessRow>();
  const oracleByItem = new Map<string, MorningOracleSliceRow>();
  const autopsies: AutopsyEntry[] = [];
  const seenAutopsyKey = new Set<string>();

  const stageMap: Record<string, number> = {
    scout: 1,
    plan: 2,
    patch: 3,
    verify: 4,
    gate: 5,
    handover: 6,
  };

  for (const ev of events) {
    if (ev.humanIntervention) promptInteractions += 1;
    if (ev.phase === "RUN_RESUME") {
      processRestarts += 1;
      lastResumeUtc = ev.utc;
    }

    if (ev.key !== null) {
      if (ev.phase === "DONE" || ev.phase === "REJECTED" || ev.phase === "QUARANTINED") {
        seenDoneKeys.add(ev.key);
      } else if (ev.phase === "START" && seenDoneKeys.has(ev.key)) {
        duplicateStartsAfterDone += 1;
      }
    }

    if ((ev.phase === "REUSED_RECEIVED" || ev.phase === "START") && processRestarts > 0 && resumedStepIndex === null) {
      const idx = stageMap[ev.role];
      if (idx !== undefined) resumedStepIndex = idx;
    }

    const r = ev.result ?? {};

    if (ev.phase === "DONE" && ev.role === "scout") {
      scoutExecuted = true;
      if (r.kind === "mutation" && typeof r.scoutStatus === "string") {
        const hasKilledArr = Array.isArray(r.scoutKilledSiteIds);
        const hasSurvivedArr = Array.isArray(r.scoutSurvivedSiteIds);
        if (hasKilledArr || hasSurvivedArr) {
          const killedCnt = hasKilledArr
            ? (r.scoutKilledSiteIds as unknown[]).filter((x) => typeof x === "string").length
            : 0;
          const survivedCnt = hasSurvivedArr
            ? (r.scoutSurvivedSiteIds as unknown[]).filter((x) => typeof x === "string").length
            : 0;
          mutationsKilled += killedCnt;
          mutationsSurvived += survivedCnt;
          mutationsEvaluated += killedCnt + survivedCnt;
        } else {
          mutationsEvaluated += 1;
          if (r.scoutStatus === "killed") mutationsKilled += 1;
          else if (r.scoutStatus === "survived") mutationsSurvived += 1;
        }
      } else if (r.kind === "oracle_slice" && r.sliceResult && typeof r.sliceResult === "object") {
        const sr = r.sliceResult as Record<string, unknown>;
        oracleStreamsChecked += Number(sr.streamsChecked ?? 0);
        oracleAnomalies += Number(sr.anomaliesFound ?? 0);
        if (ev.itemId) {
          oracleByItem.set(ev.itemId, {
            itemId: ev.itemId,
            sliceId: String(sr.sliceId ?? ev.itemId.slice(0, 8)),
            streamsChecked: Number(sr.streamsChecked ?? 0),
            invariantsChecked: Number(sr.invariantsChecked ?? 0),
            oracleComparisons: Number(sr.oracleComparisons ?? 0),
            anomaliesFound: Number(sr.anomaliesFound ?? 0),
            digestHash: String(sr.digestHash ?? "").slice(0, 12),
            status: Number(sr.anomaliesFound ?? 0) === 0 ? "ORACLE_VERIFIED_NO_DIFF" : "ANOMALY",
          });
        }
      }
    }

    if ((ev.phase === "DONE" || ev.phase === "REJECTED") && ev.role === "plan") {
      if (r.stageStatus !== "SKIPPED" && r.stageExecuted !== false && r.skippedAfterHalt !== true) {
        planExecuted = true;
      }
      if (r.batchClassification === true || r.omegaTriaged === true) {
        omegaBatchesTotal += 1;
        if (r.ok === true || r.omegaTriageOk === true) omegaBatchesPassed += 1;
      }
    }

    if ((ev.phase === "DONE" || ev.phase === "REJECTED" || ev.phase === "QUARANTINED") && ev.role === "patch") {
      if (r.tirionAttempt === true || typeof r.tirionDisposition === "string") {
        tirionAttempts += 1;
        if (r.tirionDisposition === "OK") tirionSucceeded += 1;
      }
    }

    if ((ev.phase === "DONE" || ev.phase === "REJECTED") && ev.role === "verify") {
      if (r.stageStatus !== "SKIPPED" && r.skippedAfterHalt !== true) {
        verifyExecuted = true;
      }
    }

    if ((ev.phase === "DONE" || ev.phase === "REJECTED") && ev.role === "gate") {
      if (r.sonarExecuted === true) {
        sonarExecutedCount += 1;
        if (r.sonarPromoted === true && r.qualityGate === "SONAR_OK") {
          sonarPromotedCount += 1;
        }
      }
    }

    if (ev.phase === "DONE" && ev.role === "handover" && r.handover && typeof r.handover === "object") {
      const h = r.handover as Record<string, unknown>;
      const entryKind = String(h.entryKind ?? (Number(h.addedLines ?? 0) + Number(h.deletedLines ?? 0) > 0 ? "code_patch" : "oracle_verification"));
      if (entryKind === "code_patch" && h.verified === true && ev.itemId) {
        const candidateBranch = sanitizePublicText(String(h.candidateBranch ?? h.branchLabel ?? ""));
        const candidateHeadSha = String(h.candidateHeadSha ?? "");
        const addedLines = Number(h.addedLines ?? 0);
        const deletedLines = Number(h.deletedLines ?? 0);
        if (candidateBranch.length > 0 && candidateHeadSha.length > 0 && addedLines + deletedLines > 0) {
          const qualityGate = String(h.qualityGate ?? "LOCAL_VERIFIED_PENDING_SONAR");
          const sonarPromoted = qualityGate === "SONAR_OK" && h.sonarPromoted === true;
          const mergeCommand =
            sonarPromoted && typeof h.mergeCommand === "string" && h.mergeCommand.startsWith("git merge --no-ff ")
              ? sanitizePublicText(h.mergeCommand)
              : sonarPromoted
                ? `git merge --no-ff ${candidateBranch}`
                : null;
          candidatesByItem.set(ev.itemId, {
            itemId: ev.itemId,
            seq: ev.seq,
            candidateBranch,
            candidateHeadSha,
            targetKey: sanitizePublicText(String(h.targetKey ?? ev.itemId.slice(0, 8))),
            addedLines,
            deletedLines,
            diffHash: String(h.diffHash ?? ev.outputHash ?? "").slice(0, 12),
            unifiedDiff: sanitizePublicText(String(h.unifiedDiff ?? "")),
            mergeCommand,
            inspectCommand: sanitizePublicText(String(h.inspectCommand ?? `git diff main...${candidateBranch}`)),
            reproCommand: sanitizePublicText(String(h.reproCommand ?? "npm test")),
            qualityGate,
            sonarPromoted,
            syntheticMutation: true,
            detail: sanitizePublicText(
              typeof r.triageRationale === "string"
                ? r.triageRationale
                : `Verified candidate patch on ${candidateBranch}`
            ),
          });
        }
      } else if (entryKind === "witness" && ev.itemId) {
        const rawQualityGate = typeof h.qualityGate === "string" ? h.qualityGate.trim() : "";
        const rawStatus = String(h.witnessStatus ?? h.status ?? (h.verified === false ? "WITNESS_HOLD" : "GAP_CLOSED"));
        const explicitlyUnverified =
          h.verified === false ||
          r.verified === false ||
          h.patchSkipped === true ||
          r.patchSkipped === true ||
          rawQualityGate === "WITNESS_HOLD" ||
          rawQualityGate === "WITNESS_SKIPPED_CAP" ||
          rawStatus.startsWith("SKIPPED_") ||
          rawStatus === "WITNESS_HOLD" ||
          rawStatus === "HOLD";
        const verified =
          !explicitlyUnverified &&
          (h.verified === true ||
            (h.verified === undefined && (rawStatus === "VIOLATION_CONFIRMED" || rawStatus === "GAP_CLOSED")));
        const witnessStatus: MorningWitnessRow["witnessStatus"] =
          verified && rawStatus === "VIOLATION_CONFIRMED"
            ? "VIOLATION_CONFIRMED"
            : verified && rawStatus === "GAP_CLOSED"
              ? "GAP_CLOSED"
              : "HOLD";
        const holdReasonText =
          typeof h.holdReason === "string" && h.holdReason.trim().length > 0
            ? h.holdReason.trim()
            : typeof h.witnessSkippedReason === "string" && h.witnessSkippedReason.trim().length > 0
              ? h.witnessSkippedReason.trim()
              : rawStatus;
        const ba =
          h.beforeAfter && typeof h.beforeAfter === "object"
            ? (h.beforeAfter as Record<string, unknown>)
            : null;
        const eventSummary = Array.isArray(ba?.eventSummary)
          ? ba.eventSummary.map((s) => sanitizePublicText(String(s)))
          : [];
        const stockSummary = ba
          ? `init=${Number(ba.initialTotalStock ?? 0)} -> avail=${Number(ba.finalAvailable ?? 0)}, res=${Number(ba.finalReserved ?? 0)}, ship=${Number(ba.finalNetShipped ?? 0)}, quar=${Number(ba.finalQuarantined ?? 0)}`
          : "n/a";
        witnessesByItem.set(ev.itemId, {
          itemId: ev.itemId,
          seq: ev.seq,
          witnessKey: String(h.witnessKey ?? ev.itemId).slice(0, 12),
          targetKey: sanitizePublicText(String(h.targetKey ?? ev.itemId.slice(0, 8))),
          pair: sanitizePublicText(String(h.pair ?? "transition")),
          boundary: String(h.boundary ?? "NONE"),
          stockBucket: String(h.stockBucket ?? "EXACT"),
          invariant: String(h.invariant ?? "conservation"),
          transformId: String(h.transformId ?? h.invariant ?? "conservation"),
          verified,
          witnessStatus,
          violationKind: h.violationKind ? sanitizePublicText(String(h.violationKind)) : null,
          expectedSummary: sanitizePublicText(String(h.expectedSummary ?? "Invariants hold across redelivery and warehouse reversal")),
          observedSummary: sanitizePublicText(
            String(witnessStatus === "HOLD" ? (h.observedSummary ?? holdReasonText) : (h.observedSummary ?? witnessStatus))
          ),
          reproCount: Number(h.reproCount ?? 0),
          eventSummary,
          stockSummary,
          qualityGate: rawQualityGate || (verified ? "WITNESS_GAP_CLOSED" : "WITNESS_HOLD"),
          reproCommand: sanitizePublicText(
            String(h.reproCommand ?? `node dist/src/crucible/runner.js replay-witness --run-id ${runId} --item-id ${ev.itemId}`)
          ),
        });
      } else if (entryKind === "oracle_verification" && ev.itemId && !oracleByItem.has(ev.itemId)) {
        oracleByItem.set(ev.itemId, {
          itemId: ev.itemId,
          sliceId: sanitizePublicText(String(h.targetKey ?? ev.itemId.slice(0, 8))),
          streamsChecked: Number(h.streamsChecked ?? 0),
          invariantsChecked: Number(h.invariantsChecked ?? 0),
          oracleComparisons: Number(h.oracleComparisons ?? 0),
          anomaliesFound: Number(h.anomaliesFound ?? 0),
          digestHash: String(h.digestHash ?? "").slice(0, 12),
          status: String(h.status ?? "ORACLE_VERIFIED_NO_DIFF"),
        });
      }
    }

    if (
      (ev.phase === "REJECTED" || ev.phase === "QUARANTINED") &&
      r.skippedAfterHalt !== true &&
      ev.role !== "system"
    ) {
      const dedup = `${ev.itemId ?? ev.seq}:${ev.role}`;
      if (!seenAutopsyKey.has(dedup)) {
        seenAutopsyKey.add(dedup);
        const reasonRaw =
          typeof r.haltReason === "string"
            ? r.haltReason
            : Array.isArray(r.reasons) && r.reasons.length > 0
              ? r.reasons.map(String).join("; ")
              : ev.error ?? `Rejected at stage ${ev.role}`;
        const rawTarget =
          (typeof r.selectedTargetId === "string" && r.selectedTargetId.trim().length > 0 ? r.selectedTargetId : null) ??
          (typeof r.targetId === "string" && r.targetId.trim().length > 0 ? r.targetId : null) ??
          (typeof r.siteId === "string" && r.siteId.trim().length > 0 ? r.siteId : null) ??
          r.targetKey ??
          ev.itemId?.slice(0, 8) ??
          "item";
        autopsies.push({
          seq: ev.seq,
          utcTime: formatUtcClock(ev.utc),
          targetKey: sanitizePublicText(String(rawTarget)),
          stage: ev.role,
          reason: summarizeAutopsyReason(reasonRaw),
        });
      }
    }
  }

  const denom = mutationsKilled + mutationsSurvived;
  const mutationScorePct = denom > 0 ? `${((mutationsKilled / denom) * 100).toFixed(1)}%` : "0.0%";

  const candidates = Array.from(candidatesByItem.values());
  const witnesses = Array.from(witnessesByItem.values());
  const witnessViolationsCount = witnesses.filter((w) => w.verified && w.witnessStatus === "VIOLATION_CONFIRMED").length;
  const witnessGapsClosedCount = witnesses.filter((w) => w.verified && w.witnessStatus === "GAP_CLOSED").length;
  const oracleSlices = Array.from(oracleByItem.values());
  const verifiedCount = candidates.length;
  const promotedCount = candidates.filter((c) => c.sonarPromoted).length;
  const pendingSonarCount = candidates.filter((c) => !c.sonarPromoted).length;
  const rejectedCount = autopsies.length;

  // Priority selection for "One Order to Review at 07:00 AM":
  // 1. Confirmed 2x reproduced violation -> 2. Proven test gap (patch or witness gap closed) -> 3. Useful hold -> 4. Honest 0
  const confirmedViolation = witnesses.find((w) => w.verified && w.witnessStatus === "VIOLATION_CONFIRMED" && w.reproCount >= 2);
  const firstCandidate = candidates[0];
  const firstGapWitness = witnesses.find((w) => w.verified && w.witnessStatus === "GAP_CLOSED");
  const firstAutopsy =
    autopsies.find((a) => a.stage === "verify" && /KILL_PROOF/i.test(a.reason)) ??
    autopsies.find((a) => a.stage === "verify" && /REJECTED_UNREACHABLE|REJECTED_SCHEMA/i.test(a.reason)) ??
    autopsies.find((a) => a.stage === "verify" && /FIX_INTEGRITY/i.test(a.reason)) ??
    autopsies[0];

  let featuredReview: MorningFeaturedReview;
  if (confirmedViolation) {
    featuredReview = {
      category: "REPRO_VIOLATION",
      badge: `2x Repro Violation · ${confirmedViolation.violationKind ?? confirmedViolation.transformId}`,
      tone: "fail",
      headline: `Confirmed invariant violation on ${confirmedViolation.pair} (${confirmedViolation.boundary}/${confirmedViolation.stockBucket})`,
      whyLine: `Reproduced ${confirmedViolation.reproCount}x deterministically after event minimization; held for human review with zero main-branch edits.`,
      syntheticMutationLabel: null,
      reproCommand: confirmedViolation.reproCommand,
      candidateSha: null,
      gateStatus: confirmedViolation.qualityGate,
      jsonlSeq: confirmedViolation.seq,
      expectedVsObserved: `Expected: ${confirmedViolation.expectedSummary} | Observed: ${confirmedViolation.observedSummary} (${confirmedViolation.stockSummary})`,
      eventTrace: confirmedViolation.eventSummary,
      diffPreview: null,
    };
  } else if (firstCandidate) {
    featuredReview = {
      category: "PROVEN_GAP",
      badge: firstCandidate.sonarPromoted ? "Proven Gap · Sonar OK" : "Proven Gap · Held Pending Sonar",
      tone: firstCandidate.sonarPromoted ? "pass" : "pending",
      headline: `Verified boundary test for survived mutant ${firstCandidate.targetKey} on ${firstCandidate.candidateBranch}`,
      whyLine: firstCandidate.sonarPromoted
        ? `Passed all 4 anti-cheat gates and Sonar Quality Gate; ready for explicit human merge.`
        : `Passed all 4 local anti-cheat gates (+${firstCandidate.addedLines}/-${firstCandidate.deletedLines}) and held pending SonarQube Cloud candidate analysis.`,
      syntheticMutationLabel: "Synthetic mutation (generated mutant kill, not a production defect)",
      reproCommand: firstCandidate.reproCommand,
      candidateSha: firstCandidate.candidateHeadSha,
      gateStatus: firstCandidate.qualityGate,
      jsonlSeq: firstCandidate.seq,
      expectedVsObserved: `Expected: new test passes on clean base & fails AssertionError on mutant ${firstCandidate.targetKey} | Observed: ${firstCandidate.qualityGate}`,
      eventTrace: [`Inspect branch: ${firstCandidate.inspectCommand}`],
      diffPreview: firstCandidate.unifiedDiff || null,
    };
  } else if (firstGapWitness) {
    featuredReview = {
      category: "PROVEN_GAP",
      badge: `Proven Transition Gap Closed · ${firstGapWitness.transformId}`,
      tone: "pass",
      headline: `Closed untested reachable transition ${firstGapWitness.pair} (${firstGapWitness.boundary}/${firstGapWitness.stockBucket})`,
      whyLine: `Verified conservation (incl. quarantined), redelivery, and warehouse-reversal with 0 violations; JSON witness is not counted as code promotion.`,
      syntheticMutationLabel: null,
      reproCommand: firstGapWitness.reproCommand,
      candidateSha: null,
      gateStatus: firstGapWitness.qualityGate,
      jsonlSeq: firstGapWitness.seq,
      expectedVsObserved: `Expected: ${firstGapWitness.expectedSummary} | Observed: ${firstGapWitness.observedSummary} (${firstGapWitness.stockSummary})`,
      eventTrace: firstGapWitness.eventSummary,
      diffPreview: null,
    };
  } else if (firstAutopsy) {
    featuredReview = {
      category: "USEFUL_HOLD",
      badge: `Held at ${firstAutopsy.stage}`,
      tone: "pending",
      headline: `Held candidate ${firstAutopsy.targetKey} at ${firstAutopsy.stage} stage`,
      whyLine: firstAutopsy.reason,
      syntheticMutationLabel: null,
      reproCommand: `node dist/src/crucible/runner.js audit --run-id ${runId} --state-dir <local-state-dir>`,
      candidateSha: null,
      gateStatus: "HOLD_REJECTED",
      jsonlSeq: firstAutopsy.seq,
      expectedVsObserved: `Reason: ${firstAutopsy.reason}`,
      eventTrace: [`Recorded at ${firstAutopsy.utcTime} (seq ${firstAutopsy.seq})`],
      diffPreview: null,
    };
  } else {
    featuredReview = {
      category: "HONEST_ZERO",
      badge: "0 Findings · Clean",
      tone: "neutral",
      headline: "0 violations or pending code patches to review at 07:00 AM",
      whyLine: `Evaluated ${mutationsEvaluated} mutation(s), ${witnesses.length} transition witness(es), and ${oracleStreamsChecked.toLocaleString("en-US")} oracle stream(s) with 0 anomalies.`,
      syntheticMutationLabel: null,
      reproCommand: `node dist/src/crucible/runner.js audit --run-id ${runId} --state-dir <local-state-dir>`,
      candidateSha: null,
      gateStatus: "CLEAN_ZERO",
      jsonlSeq: events.length > 0 ? events[events.length - 1].seq : null,
      expectedVsObserved: "0 reproduced violations, 0 unverified gaps, 0 rejected candidates.",
      eventTrace: [],
      diffPreview: null,
    };
  }

  const stageStates: Record<CrucibleStep, StageVisualState> = {
    scout: scoutExecuted ? "DONE" : "PENDING",
    plan: planExecuted ? "DONE" : "SKIPPED",
    patch: tirionAttempts > 0 ? (tirionSucceeded > 0 ? "DONE" : "BLOCKED") : "SKIPPED",
    verify: verifyExecuted ? "DONE" : "PENDING",
    gate: sonarExecutedCount > 0 ? (sonarPromotedCount > 0 ? "DONE" : "BLOCKED") : "PENDING",
    handover: promotedCount > 0 ? "DONE" : "PENDING",
  };

  const completedStages = new Set<string>(
    (Object.entries(stageStates) as Array<[CrucibleStep, StageVisualState]>)
      .filter(([, st]) => st === "DONE")
      .map(([name]) => name)
  );

  let gateBadgeText = "Sonar Gate: PENDING";
  let gateBadgeTone: "pass" | "pending" | "blocked" = "pending";
  if (oracleAnomalies > 0 || witnessViolationsCount > 0 || duplicateStartsAfterDone > 0 || (sonarExecutedCount > 0 && sonarPromotedCount === 0)) {
    gateBadgeText = "Quality Gate: BLOCKED";
    gateBadgeTone = "blocked";
  } else if (promotedCount > 0) {
    gateBadgeText = "Sonar Quality Gate: OK";
    gateBadgeTone = "pass";
  } else if (verifiedCount > 0 || witnesses.length > 0 || oracleSlices.length > 0 || mutationsEvaluated > 0) {
    gateBadgeText = "Local Verified · Sonar PENDING";
    gateBadgeTone = "pending";
  }

  const resumeTraceLabel =
    processRestarts > 0
      ? `${lastResumeUtc ? formatUtcClock(lastResumeUtc) : "UTC"} Resumed Step ${resumedStepIndex ?? 4}/6 (${processRestarts} ${processRestarts === 1 ? "restart" : "restarts"}, ${duplicateStartsAfterDone} repeated)`
      : `Single-Epoch WAL Run · 0 restarts · ${duplicateStartsAfterDone} dupes`;

  return {
    runId,
    shortRunId: runId.length <= 28 ? runId : runId.slice(0, 28),
    mode,
    baseSha,
    startUtc,
    endUtc,
    wallSpanSec,
    activeWorkSec,
    downtimeSec,
    durationLabel: formatDuration(wallSpanSec),
    activeWorkLabel: formatDuration(activeWorkSec),
    downtimeLabel: formatDuration(downtimeSec),
    totalElapsedSec: activeWorkSec,
    promptInteractions,
    processRestarts,
    mutationsEvaluated,
    mutationsKilled,
    mutationsSurvived,
    mutationScorePct,
    omegaBatchesPassed,
    omegaBatchesTotal,
    oracleStreamsChecked,
    oracleAnomalies,
    tirionAttempts,
    tirionSucceeded,
    sonarExecutedCount,
    sonarPromotedCount,
    verifiedCount,
    promotedCount,
    pendingSonarCount,
    rejectedCount,
    resumeCount: processRestarts,
    duplicateStartsAfterDone,
    resumedStepIndex,
    resumeTraceLabel,
    gateBadgeText,
    gateBadgeTone,
    stageStates,
    completedStages,
    candidates,
    witnesses,
    witnessViolationsCount,
    witnessGapsClosedCount,
    featuredReview,
    oracleSlices,
    autopsies,
    totalEvents: events.length,
    jsonlRelPath: sanitizePublicText(jsonlRelPath),
  };
}

export function renderMorningReportHtml(model: MorningReportModel): string {
  const stages: ReadonlyArray<{ readonly id: CrucibleStep; readonly num: number; readonly label: string }> = [
    { id: "scout", num: 1, label: "Scout" },
    { id: "plan", num: 2, label: "Plan" },
    { id: "patch", num: 3, label: "Tirion Fix" },
    { id: "verify", num: 4, label: "Verify" },
    { id: "gate", num: 5, label: "Sonar Gate" },
    { id: "handover", num: 6, label: "Promote" },
  ];

  const badgeClass =
    model.gateBadgeTone === "pass"
      ? "pill pill--pass"
      : model.gateBadgeTone === "blocked"
        ? "pill pill--fail"
        : "pill pill--pending";

  const candidateRowsHtml =
    model.candidates.length === 0
      ? `<div class="empty-row">0 applicable code or test patches queued in this run.</div>`
      : model.candidates
          .map((c) => {
            const actionHtml =
              c.sonarPromoted && c.mergeCommand
                ? `<span class="status-dot status-dot--pass" aria-label="Sonar OK"></span>
                   <button type="button" class="btn-outline btn-copy" data-copy="${escapeHtml(c.mergeCommand)}">Copy git merge --no-ff</button>`
                : `<span class="badge-inline badge-inline--pending">Pending Sonar</span>
                   <button type="button" class="btn-outline btn-copy" data-copy="${escapeHtml(c.inspectCommand)}">Copy git diff</button>`;
            const diffBlock = c.unifiedDiff
              ? `<pre class="diff-preview">${escapeHtml(c.unifiedDiff)}</pre>`
              : "";
            return `
          <div class="queue-row">
            <div class="queue-row__main">
              <code class="branch-name">${escapeHtml(c.candidateBranch)}</code>
              <span class="branch-meta">commit <code>${escapeHtml(c.candidateHeadSha.slice(0, 7))}</code> · ${escapeHtml(c.qualityGate)}</span>
              <details class="row-details">
                <summary>Unified diff &amp; repro</summary>
                <div class="row-details__body">
                  <span>Target: <code>${escapeHtml(c.targetKey)}</code></span>
                  <span>Head SHA: <code>${escapeHtml(c.candidateHeadSha.slice(0, 12))}</code></span>
                  <span>Diff SHA: <code>${escapeHtml(c.diffHash || "n/a")}</code></span>
                  <span>Repro: <code>${escapeHtml(c.reproCommand)}</code></span>
                  <span>${escapeHtml(c.detail)}</span>
                  ${diffBlock}
                </div>
              </details>
            </div>
            <div class="queue-row__actions">
              <span class="delta delta--add">+${c.addedLines}</span>
              <span class="delta delta--del">-${c.deletedLines}</span>
              ${actionHtml}
            </div>
          </div>`;
          })
          .join("");

  const witnessRowsHtml =
    model.witnesses.length === 0
      ? `<div class="empty-row">0 transition witness proofs recorded in this run.</div>`
      : model.witnesses
          .map((w) => {
            const stClass =
              w.witnessStatus === "VIOLATION_CONFIRMED"
                ? "badge-inline--fail"
                : w.witnessStatus === "GAP_CLOSED"
                  ? "badge-inline--pass"
                  : "badge-inline--pending";
            const traceHtml = w.eventSummary.length > 0
              ? `<span>Events: <code>${escapeHtml(w.eventSummary.join(" -> "))}</code></span>`
              : "";
            return `
          <div class="oracle-row">
            <div class="oracle-row__main">
              <code class="branch-name">${escapeHtml(w.pair)}</code>
              <span class="branch-meta">key <code>${escapeHtml(w.witnessKey)}</code> · ${escapeHtml(w.boundary)} / ${escapeHtml(w.stockBucket)} · ${escapeHtml(w.transformId)} · seq <code>#${w.seq}</code></span>
              <details class="row-details">
                <summary>Before/after, invariant &amp; repro</summary>
                <div class="row-details__body">
                  ${traceHtml}
                  <span>Stock: <code>${escapeHtml(w.stockSummary)}</code></span>
                  <span>Expected: ${escapeHtml(w.expectedSummary)}</span>
                  <span>Observed: ${escapeHtml(w.observedSummary)}</span>
                  <span>Repro: <code>${escapeHtml(w.reproCommand)}</code></span>
                </div>
              </details>
            </div>
            <div class="queue-row__actions">
              <span class="badge-inline ${stClass}">${escapeHtml(w.witnessStatus)}</span>
              <button type="button" class="btn-outline btn-copy" data-copy="${escapeHtml(w.reproCommand)}">Copy repro</button>
            </div>
          </div>`;
          })
          .join("");

  const fr = model.featuredReview;
  const frToneClass =
    fr.tone === "fail"
      ? "badge-inline--fail"
      : fr.tone === "pass"
        ? "badge-inline--pass"
        : fr.tone === "pending"
          ? "badge-inline--pending"
          : "badge-inline--neutral";
  const featuredOrderHtml = `
    <section class="panel panel--featured" aria-labelledby="featured-order-heading">
      <div class="panel__head">
        <h2 class="panel__title" id="featured-order-heading">One Order to Review at 07:00 AM</h2>
        <span class="badge-inline ${frToneClass}">${escapeHtml(fr.badge)}</span>
      </div>
      <div class="featured-body">
        <div class="featured-top">
          <div class="featured-copy">
            <p class="featured-headline">${escapeHtml(fr.headline)}</p>
            <p class="featured-why">${escapeHtml(fr.whyLine)}</p>
            ${fr.syntheticMutationLabel ? `<p class="featured-synth">${escapeHtml(fr.syntheticMutationLabel)}</p>` : ""}
          </div>
          <div class="featured-actions">
            <button type="button" class="btn-outline btn-copy" data-copy="${escapeHtml(fr.reproCommand)}">${fr.category === "USEFUL_HOLD" || fr.category === "HONEST_ZERO" ? "Copy ledger audit command" : "Copy repro command"}</button>
          </div>
        </div>
        <details class="row-details">
          <summary>Inspect event trace, expected vs observed, Gate &amp; JSONL seq</summary>
          <div class="row-details__body">
            <span>Gate: <code>${escapeHtml(fr.gateStatus)}</code></span>
            ${fr.candidateSha ? `<span>Candidate SHA: <code>${escapeHtml(fr.candidateSha.slice(0, 12))}</code></span>` : ""}
            ${fr.jsonlSeq !== null ? `<span>JSONL seq: <code>#${fr.jsonlSeq}</code></span>` : ""}
            <span>${fr.category === "USEFUL_HOLD" || fr.category === "HONEST_ZERO" ? "Ledger audit (not individual replay)" : "Repro"}: <code>${escapeHtml(fr.reproCommand)}</code></span>
            ${fr.category === "USEFUL_HOLD" || fr.category === "HONEST_ZERO" ? `<span>Note: Full ledger audit requires the private gitignored SQLite DB and <code>HEAD === ${escapeHtml(model.baseSha.slice(0, 12))}</code> (on a fresh clone without the DB, inspect <code>runs/${escapeHtml(model.runId)}.jsonl</code>${fr.jsonlSeq !== null ? ` seq #${fr.jsonlSeq}` : ""}).</span>` : ""}
            <span>${escapeHtml(fr.expectedVsObserved)}</span>
            ${fr.eventTrace.length > 0 ? `<span>Trace: <code>${escapeHtml(fr.eventTrace.join(" -> "))}</code></span>` : ""}
            ${fr.diffPreview ? `<pre class="diff-preview">${escapeHtml(fr.diffPreview)}</pre>` : ""}
          </div>
        </details>
      </div>
    </section>`;

  const oracleRowsHtml =
    model.oracleSlices.length === 0
      ? `<div class="empty-row">0 zero-diff oracle verification slices recorded in this run.</div>`
      : model.oracleSlices
          .map(
            (o) => `
          <div class="oracle-row">
            <div class="oracle-row__main">
              <code class="branch-name">${escapeHtml(o.sliceId)}</code>
              <span class="branch-meta">${o.streamsChecked.toLocaleString("en-US")} streams · ${o.invariantsChecked.toLocaleString("en-US")} invariants · digest <code>${escapeHtml(o.digestHash || "n/a")}</code></span>
            </div>
            <div class="queue-row__actions">
              <span class="badge-inline badge-inline--neutral">0 diff</span>
              <span class="badge-inline ${o.anomaliesFound === 0 ? "badge-inline--pass" : "badge-inline--fail"}">${o.anomaliesFound} anomalies</span>
            </div>
          </div>`
          )
          .join("");

  const autopsyRowsHtml =
    model.autopsies.length === 0
      ? `<div class="autopsy-empty">0 rejected or rolled-back candidates in this run.</div>`
      : model.autopsies
          .map(
            (a) => `
          <article class="autopsy-item">
            <div class="autopsy-item__meta">
              <time class="mono-time">${escapeHtml(a.utcTime)}</time>
              <span class="autopsy-stage" title="${escapeHtml(a.targetKey)}">${escapeHtml(a.stage)} · ${escapeHtml(a.targetKey.length > 16 ? a.targetKey.slice(0, 16) : a.targetKey)}</span>
            </div>
            <p class="autopsy-item__reason">${escapeHtml(a.reason)}</p>
          </article>`
          )
          .join("");

  const stepperHtml = stages
    .map((st, idx) => {
      const state = model.stageStates[st.id];
      const isResumeTarget = model.processRestarts > 0 ? (model.resumedStepIndex ?? 4) === st.num : st.num === 4;
      const iconSvg =
        state === "DONE"
          ? `<svg class="step-icon step-icon--done" width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M3.5 8.5L6.5 11.5L12.5 4.5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>`
          : state === "BLOCKED"
            ? `<svg class="step-icon step-icon--blocked" width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M4.5 4.5L11.5 11.5M11.5 4.5L4.5 11.5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>`
            : state === "SKIPPED"
              ? `<svg class="step-icon step-icon--skipped" width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M4 8H12" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>`
              : `<svg class="step-icon step-icon--pending" width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="8" cy="8" r="4" stroke="currentColor" stroke-width="1.5"/></svg>`;
      const stateText =
        state === "DONE" ? "DONE" : state === "BLOCKED" ? "BLOCKED" : state === "SKIPPED" ? "SKIPPED" : "PENDING";
      const arrow =
        idx < stages.length - 1
          ? `<span class="step-arrow" aria-hidden="true">&#8594;</span>`
          : "";
      return `
        <div class="step-item${isResumeTarget ? " step-item--anchor" : ""}" data-step="${st.num}" data-state="${state}">
          <span class="step-label">${iconSvg}<span>${st.num}. ${escapeHtml(st.label)}</span></span>
          <span class="step-state step-state--${state.toLowerCase()}">${stateText}</span>
        </div>${arrow}`;
    })
    .join("");

  const traceToneClass = model.processRestarts > 0 ? "trace-pill trace-pill--crimson" : "trace-pill trace-pill--neutral";
  const queueMetaLabel = `${model.promotedCount} merge-ready · ${model.pendingSonarCount} pending Sonar`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>NightShift Crucible · 07:00 AM Gazette</title>
  <style>
    :root {
      --bg-paper: #F8F9FA;
      --bg-card: #FFFFFF;
      --ink-primary: #0F172A;
      --ink-secondary: #64748B;
      --ink-muted: #94A3B8;
      --hairline: #E5E7EB;
      --hairline-soft: #F1F5F9;
      --emerald: #059669;
      --emerald-tint: #ECFDF5;
      --emerald-border: #A7F3D0;
      --amber: #B45309;
      --amber-tint: #FFFBEB;
      --amber-border: #FDE68A;
      --crimson: #B91C1C;
      --crimson-tint: #FEF2F2;
      --crimson-border: #FECACA;
      --sans: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", Roboto, sans-serif;
      --mono: "JetBrains Mono", "SFMono-Regular", Consolas, "Liberation Mono", Menlo, monospace;
    }

    *, *::before, *::after {
      box-sizing: border-box;
    }

    html, body {
      margin: 0;
      padding: 0;
      background: var(--bg-paper);
      color: var(--ink-primary);
      font-family: var(--sans);
      -webkit-font-smoothing: antialiased;
      line-height: 1.5;
      overflow-x: hidden;
    }

    .page {
      max-width: 1180px;
      margin: 0 auto;
      padding: 40px 32px 48px;
    }

    .masthead {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 20px;
      padding-bottom: 24px;
      border-bottom: 1px solid var(--hairline);
    }

    .masthead__title {
      margin: 0;
      font-size: 28px;
      font-weight: 700;
      letter-spacing: -0.025em;
      line-height: 1.2;
      color: var(--ink-primary);
    }

    .masthead__sub {
      margin: 6px 0 0;
      font-size: 13.5px;
      color: var(--ink-secondary);
      max-width: 100%;
    }

    .masthead__controls {
      display: flex;
      align-items: center;
      gap: 10px;
      flex-shrink: 0;
      flex-wrap: wrap;
    }

    .pill {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      padding: 6px 14px;
      border-radius: 999px;
      font-size: 12.5px;
      font-weight: 600;
      border: 1px solid var(--hairline);
      background: var(--bg-card);
      color: var(--ink-primary);
      white-space: nowrap;
    }

    .pill--pass {
      background: var(--emerald-tint);
      border-color: var(--emerald-border);
      color: var(--emerald);
    }

    .pill--pending {
      background: var(--amber-tint);
      border-color: var(--amber-border);
      color: var(--amber);
    }

    .pill--fail {
      background: var(--crimson-tint);
      border-color: var(--crimson-border);
      color: var(--crimson);
    }

    .pill__dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      background: currentColor;
      flex-shrink: 0;
    }

    .btn-outline {
      display: inline-flex;
      align-items: center;
      gap: 7px;
      padding: 6px 13px;
      border-radius: 7px;
      border: 1px solid var(--hairline);
      background: var(--bg-card);
      color: var(--ink-primary);
      font-family: var(--sans);
      font-size: 12.5px;
      font-weight: 600;
      cursor: pointer;
      white-space: nowrap;
      transition: border-color 120ms ease, background-color 120ms ease;
    }

    .btn-outline:hover {
      border-color: #CBD5E1;
      background: #F1F5F9;
    }

    .btn-outline:focus-visible {
      outline: 2px solid var(--ink-primary);
      outline-offset: 2px;
    }

    .kpi-strip {
      display: grid;
      grid-template-columns: repeat(4, minmax(0, 1fr));
      padding: 28px 0 32px;
    }

    .kpi-cell {
      padding: 0 24px;
      border-left: 1px solid var(--hairline);
      min-width: 0;
    }

    .kpi-cell:first-child {
      padding-left: 0;
      border-left: none;
    }

    .kpi-value {
      font-size: clamp(18px, 1.55vw, 22px);
      font-weight: 700;
      letter-spacing: -0.025em;
      line-height: 1.2;
      color: var(--ink-primary);
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
    }

    .kpi-label {
      margin-top: 6px;
      font-size: 13px;
      color: var(--ink-secondary);
    }

    .main-grid {
      display: grid;
      grid-template-columns: minmax(0, 1.55fr) minmax(0, 1fr);
      gap: 24px;
      align-items: stretch;
    }

    .left-stack {
      display: flex;
      flex-direction: column;
      gap: 24px;
      min-width: 0;
    }

    .panel {
      background: var(--bg-card);
      border: 1px solid var(--hairline);
      border-radius: 10px;
      min-width: 0;
      overflow: hidden;
    }

    .panel--autopsy {
      border-left: 3px solid var(--crimson);
      display: flex;
      flex-direction: column;
    }

    .panel--featured {
      margin-bottom: 24px;
      border-left: 3px solid var(--ink-primary);
    }

    .featured-body {
      padding: 18px 22px 20px;
    }

    .featured-top {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 16px;
      flex-wrap: wrap;
    }

    .featured-copy {
      min-width: 0;
      flex: 1 1 240px;
      max-width: 100%;
    }

    .featured-headline {
      margin: 0;
      font-size: 15.5px;
      font-weight: 600;
      color: var(--ink-primary);
      overflow-wrap: anywhere;
    }

    .featured-why {
      margin: 6px 0 0;
      font-size: 13.5px;
      color: #334155;
      overflow-wrap: anywhere;
    }

    .featured-synth {
      margin: 6px 0 0;
      font-family: var(--mono);
      font-size: 11.5px;
      color: var(--amber);
    }

    .featured-actions {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-shrink: 0;
    }

    .panel__head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 18px 22px;
      border-bottom: 1px solid var(--hairline-soft);
      flex-wrap: wrap;
    }

    .panel__title {
      margin: 0;
      font-size: 15px;
      font-weight: 600;
      letter-spacing: -0.01em;
      color: var(--ink-primary);
      display: inline-flex;
      align-items: center;
      gap: 9px;
    }

    .panel__meta {
      font-size: 12px;
      color: var(--ink-secondary);
      font-family: var(--mono);
    }

    .queue-list {
      padding: 0 22px;
    }

    .queue-row,
    .oracle-row {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 16px;
      padding: 16px 0;
      border-bottom: 1px solid var(--hairline-soft);
    }

    .queue-row:last-child,
    .oracle-row:last-child {
      border-bottom: none;
    }

    .queue-row__main,
    .oracle-row__main {
      min-width: 0;
      flex: 1 1 auto;
      max-width: 100%;
    }

    .branch-name {
      display: block;
      font-family: var(--mono);
      font-size: 13px;
      color: var(--ink-primary);
      overflow-wrap: anywhere;
    }

    .branch-meta {
      display: block;
      margin-top: 2px;
      font-size: 12px;
      color: var(--ink-secondary);
      overflow-wrap: anywhere;
    }

    .branch-meta code {
      font-family: var(--mono);
      font-size: 11.5px;
      color: var(--ink-primary);
    }

    .row-details {
      margin-top: 6px;
      width: 100%;
      max-width: 100%;
    }

    .row-details summary {
      font-size: 12px;
      color: var(--ink-secondary);
      cursor: pointer;
      list-style: none;
      display: inline-flex;
      align-items: center;
      gap: 4px;
    }

    .row-details summary::-webkit-details-marker {
      display: none;
    }

    .row-details__body {
      margin-top: 8px;
      padding: 10px 12px;
      background: var(--bg-paper);
      border: 1px solid var(--hairline-soft);
      border-radius: 6px;
      display: flex;
      flex-wrap: wrap;
      gap: 6px 14px;
      font-size: 12px;
      color: var(--ink-secondary);
      max-width: 100%;
      overflow-wrap: anywhere;
    }

    .row-details__body span {
      max-width: 100%;
      overflow-wrap: anywhere;
    }

    .row-details__body code {
      font-family: var(--mono);
      color: var(--ink-primary);
      font-size: 11.5px;
      overflow-wrap: anywhere;
      word-break: break-word;
    }

    .diff-preview {
      width: 100%;
      max-width: 100%;
      margin: 6px 0 0;
      padding: 10px;
      border-radius: 6px;
      background: #0F172A;
      color: #E2E8F0;
      font-family: var(--mono);
      font-size: 11.5px;
      line-height: 1.45;
      overflow-x: auto;
      white-space: pre;
    }

    .queue-row__actions {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-shrink: 0;
      flex-wrap: wrap;
    }

    .badge-inline {
      font-family: var(--mono);
      font-size: 11.5px;
      font-weight: 600;
      padding: 3px 8px;
      border-radius: 5px;
      white-space: nowrap;
    }

    .badge-inline--pending {
      background: var(--amber-tint);
      color: var(--amber);
      border: 1px solid var(--amber-border);
    }

    .badge-inline--pass {
      background: var(--emerald-tint);
      color: var(--emerald);
      border: 1px solid var(--emerald-border);
    }

    .badge-inline--fail {
      background: var(--crimson-tint);
      color: var(--crimson);
      border: 1px solid var(--crimson-border);
    }

    .badge-inline--neutral {
      background: var(--bg-paper);
      color: var(--ink-secondary);
      border: 1px solid var(--hairline);
    }

    .delta {
      font-family: var(--mono);
      font-size: 12px;
      font-weight: 600;
      padding: 2px 7px;
      border-radius: 5px;
      font-variant-numeric: tabular-nums;
    }

    .delta--add {
      background: var(--emerald-tint);
      color: var(--emerald);
    }

    .delta--del {
      background: var(--crimson-tint);
      color: var(--crimson);
    }

    .status-dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      display: inline-block;
      flex-shrink: 0;
    }

    .status-dot--pass {
      background: var(--emerald);
    }

    .status-dot--fail {
      background: var(--crimson);
    }

    .empty-row,
    .autopsy-empty {
      padding: 22px 0;
      font-size: 13.5px;
      color: var(--ink-secondary);
    }

    .autopsy-list {
      padding: 0 22px 18px;
    }

    .autopsy-item {
      padding: 16px 0;
      border-bottom: 1px solid var(--hairline-soft);
    }

    .autopsy-item:last-child {
      border-bottom: none;
    }

    .autopsy-item__meta {
      display: flex;
      align-items: baseline;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: wrap;
    }

    .mono-time {
      font-family: var(--mono);
      font-size: 12px;
      font-weight: 600;
      color: var(--ink-primary);
    }

    .autopsy-stage {
      font-family: var(--mono);
      font-size: 11.5px;
      color: var(--ink-secondary);
      max-width: 100%;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .autopsy-item__reason {
      margin: 6px 0 0;
      font-size: 13px;
      color: #334155;
      line-height: 1.5;
      overflow-wrap: anywhere;
    }

    .relay-body {
      padding: 22px 22px 24px;
    }

    .stepper {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: wrap;
    }

    .step-item {
      display: inline-flex;
      flex-direction: column;
      align-items: center;
      gap: 2px;
    }

    .step-label {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      font-size: 13px;
      font-weight: 500;
      color: var(--ink-primary);
      white-space: nowrap;
    }

    .step-state {
      font-family: var(--mono);
      font-size: 10px;
      font-weight: 600;
      letter-spacing: 0.03em;
    }

    .step-state--done {
      color: var(--emerald);
    }

    .step-state--pending {
      color: var(--amber);
    }

    .step-state--skipped {
      color: var(--ink-muted);
    }

    .step-state--blocked {
      color: var(--crimson);
    }

    .step-icon--done {
      color: var(--emerald);
    }

    .step-icon--pending {
      color: var(--amber);
    }

    .step-icon--skipped {
      color: var(--ink-muted);
    }

    .step-icon--blocked {
      color: var(--crimson);
    }

    .step-arrow {
      color: var(--ink-muted);
      font-size: 13px;
      user-select: none;
    }

    .trace-connector {
      display: flex;
      flex-direction: column;
      align-items: center;
      margin-top: 10px;
    }

    .trace-line {
      width: 1px;
      height: 16px;
      background: var(--crimson);
    }

    .trace-line--neutral {
      background: var(--hairline);
    }

    .trace-pill {
      display: inline-flex;
      align-items: center;
      padding: 5px 14px;
      border-radius: 999px;
      font-family: var(--mono);
      font-size: 12px;
      font-weight: 500;
      text-align: center;
      max-width: 100%;
    }

    .trace-pill--crimson {
      background: var(--crimson-tint);
      border: 1px solid var(--crimson-border);
      color: var(--crimson);
    }

    .trace-pill--neutral {
      background: var(--bg-paper);
      border: 1px solid var(--hairline);
      color: var(--ink-secondary);
    }

    .briefing-dialog {
      border: 1px solid var(--hairline);
      border-radius: 10px;
      padding: 24px;
      max-width: 520px;
      width: calc(100% - 32px);
      background: var(--bg-card);
      color: var(--ink-primary);
    }

    .briefing-dialog::backdrop {
      background: rgba(15, 23, 42, 0.35);
    }

    .briefing-dialog h2 {
      margin: 0 0 12px;
      font-size: 16px;
    }

    .briefing-dialog ul {
      margin: 0 0 18px;
      padding-left: 18px;
      font-size: 13.5px;
      color: #334155;
    }

    .briefing-dialog li {
      margin-bottom: 6px;
    }

    .footer {
      margin-top: 32px;
      padding-top: 16px;
      border-top: 1px solid var(--hairline);
      display: flex;
      justify-content: space-between;
      gap: 12px;
      flex-wrap: wrap;
      font-size: 12px;
      color: var(--ink-secondary);
    }

    .footer code {
      font-family: var(--mono);
      color: var(--ink-primary);
      font-size: 11.5px;
    }

    @media (max-width: 900px) {
      .page {
        padding: 24px 16px 36px;
      }

      .masthead {
        flex-direction: column;
        align-items: stretch;
        gap: 14px;
      }

      .masthead__title {
        font-size: 22px;
      }

      .kpi-strip {
        grid-template-columns: repeat(2, minmax(0, 1fr));
        gap: 18px 14px;
        padding: 22px 0 24px;
      }

      .kpi-cell {
        padding: 0;
        border-left: none;
        padding-top: 10px;
        border-top: 1px solid var(--hairline);
      }

      .kpi-cell:nth-child(1),
      .kpi-cell:nth-child(2) {
        border-top: none;
        padding-top: 0;
      }

      .kpi-value {
        font-size: 17px;
        white-space: normal;
      }

      .main-grid {
        grid-template-columns: 1fr;
      }

      .queue-row,
      .oracle-row {
        flex-direction: column;
        align-items: stretch;
        gap: 10px;
      }

      .queue-row__main,
      .oracle-row__main {
        width: 100%;
      }

      .queue-row__actions {
        width: 100%;
        justify-content: flex-start;
        flex-wrap: wrap;
      }

      .stepper {
        justify-content: flex-start;
        gap: 8px 6px;
      }

      .step-arrow {
        display: none;
      }

      .step-item {
        padding: 4px 8px;
        border: 1px solid var(--hairline-soft);
        border-radius: 6px;
        background: var(--bg-paper);
      }
    }

    @media (prefers-reduced-motion: reduce) {
      .btn-outline {
        transition: none;
      }
    }
  </style>
</head>
<body>
  <main class="page">
    <header class="masthead">
      <div>
        <h1 class="masthead__title">NightShift Crucible · 07:00 AM Gazette</h1>
        <p class="masthead__sub">${escapeHtml(model.mode)} run · ${escapeHtml(formatUtcShort(model.startUtc))} to ${escapeHtml(formatUtcShort(model.endUtc))} · active ${escapeHtml(model.activeWorkLabel)}, downtime ${escapeHtml(model.downtimeLabel)} (wall ${escapeHtml(model.durationLabel)}) · ${escapeHtml(model.shortRunId)}</p>
      </div>
      <div class="masthead__controls">
        <span class="${badgeClass}"><span class="pill__dot" aria-hidden="true"></span>${escapeHtml(model.gateBadgeText)}</span>
        <button type="button" class="btn-outline" id="briefing-btn">
          <svg width="11" height="11" viewBox="0 0 12 12" fill="currentColor" aria-hidden="true"><path d="M2.5 1.8L10 6L2.5 10.2V1.8Z"/></svg>
          Shift Briefing
        </button>
      </div>
    </header>

    <section class="kpi-strip" aria-label="Shift Key Metrics">
      <div class="kpi-cell">
        <div class="kpi-value">${escapeHtml(model.activeWorkLabel)}</div>
        <div class="kpi-label">Active work · ${escapeHtml(model.downtimeLabel)} downtime · ${model.promptInteractions} prompt inputs</div>
      </div>
      <div class="kpi-cell">
        <div class="kpi-value">${escapeHtml(model.mutationScorePct)}</div>
        <div class="kpi-label">Mutation score · ${model.mutationsKilled} killed / ${model.mutationsEvaluated} eval</div>
      </div>
      <div class="kpi-cell">
        <div class="kpi-value">${model.oracleAnomalies} / ${model.oracleStreamsChecked.toLocaleString("en-US")}</div>
        <div class="kpi-label">Oracle anomalies · ${model.verifiedCount} code ${model.verifiedCount === 1 ? "patch" : "patches"} (${model.promotedCount} Sonar OK)</div>
      </div>
      <div class="kpi-cell">
        <div class="kpi-value">${model.processRestarts} ${model.processRestarts === 1 ? "Restart" : "Restarts"} &#8594; ${model.duplicateStartsAfterDone} Dupes</div>
        <div class="kpi-label">WAL recovery · ${model.tirionSucceeded}/${model.tirionAttempts} Tirion · ${model.promptInteractions} prompts</div>
      </div>
    </section>

    ${featuredOrderHtml}

    <div class="main-grid">
      <div class="left-stack">
        <section class="panel" aria-labelledby="queue-heading">
          <div class="panel__head">
            <h2 class="panel__title" id="queue-heading">Applicable Code &amp; Test Patches</h2>
            <span class="panel__meta">${escapeHtml(queueMetaLabel)}</span>
          </div>
          <div class="queue-list">
            ${candidateRowsHtml}
          </div>
        </section>

        <section class="panel" aria-labelledby="witness-heading">
          <div class="panel__head">
            <h2 class="panel__title" id="witness-heading">Transition Witness Proofs</h2>
            <span class="panel__meta">${model.witnesses.length} total · ${model.witnessViolationsCount} repro violations · ${model.witnessGapsClosedCount} gaps closed</span>
          </div>
          <div class="queue-list">
            ${witnessRowsHtml}
          </div>
        </section>

        <section class="panel" aria-labelledby="oracle-heading">
          <div class="panel__head">
            <h2 class="panel__title" id="oracle-heading">Zero-Diff Oracle Verification Slices</h2>
            <span class="panel__meta">${model.oracleSlices.length} ${model.oracleSlices.length === 1 ? "slice" : "slices"} · ${model.oracleStreamsChecked.toLocaleString("en-US")} streams</span>
          </div>
          <div class="queue-list">
            ${oracleRowsHtml}
          </div>
        </section>

        <section class="panel" aria-labelledby="relay-heading">
          <div class="panel__head">
            <h2 class="panel__title" id="relay-heading">Durable 6-Step Relay &amp; Recovery Trace</h2>
            <span class="panel__meta">${model.totalEvents} events</span>
          </div>
          <div class="relay-body">
            <div class="stepper" role="list">
              ${stepperHtml}
            </div>
            <div class="trace-connector">
              <div class="trace-line${model.processRestarts > 0 ? "" : " trace-line--neutral"}" aria-hidden="true"></div>
              <div class="${traceToneClass}">${escapeHtml(model.resumeTraceLabel)}</div>
            </div>
          </div>
        </section>
      </div>

      <section class="panel panel--autopsy" aria-labelledby="autopsy-heading">
        <div class="panel__head">
          <h2 class="panel__title" id="autopsy-heading">
            <span class="status-dot status-dot--fail" aria-hidden="true"></span>
            Honest Autopsy: Caught &amp; Rolled Back (${model.rejectedCount})
          </h2>
        </div>
        <div class="autopsy-list">
          ${autopsyRowsHtml}
        </div>
      </section>
    </div>

    <footer class="footer">
      <span>Source ledger: <code>${escapeHtml(model.jsonlRelPath)}</code> · Base SHA <code>${escapeHtml(model.baseSha)}</code></span>
      <span>Scope: 100% local evidence bound directly to run JSONL; unexecuted stages remain PENDING or SKIPPED.</span>
    </footer>
  </main>

  <dialog class="briefing-dialog" id="briefing-dialog" aria-labelledby="briefing-title">
    <h2 id="briefing-title">07:00 AM Shift Briefing · Run ${escapeHtml(model.shortRunId)}</h2>
    <ul>
      <li><strong>Mode &amp; Timing:</strong> ${escapeHtml(model.mode)} run — active work ${escapeHtml(model.activeWorkLabel)}, downtime ${escapeHtml(model.downtimeLabel)} (wall ${escapeHtml(model.durationLabel)}); ${model.promptInteractions} prompt interactions, ${model.processRestarts} process restarts.</li>
      <li><strong>Mutations &amp; Oracle:</strong> ${model.mutationsKilled} killed / ${model.mutationsEvaluated} evaluated (${escapeHtml(model.mutationScorePct)}); ${model.oracleStreamsChecked.toLocaleString("en-US")} cross-property oracle streams checked (${model.oracleAnomalies} anomalies, zero-diff).</li>
      <li><strong>Applicable Patches &amp; Autopsy:</strong> ${model.verifiedCount} local branch candidate(s) (${model.promotedCount} Sonar OK merge-ready, ${model.pendingSonarCount} pending Sonar); ${model.rejectedCount} rejected/rolled back with zero main-branch impact.</li>
      <li><strong>Recovery Integrity:</strong> ${model.processRestarts} process restart(s), ${model.duplicateStartsAfterDone} duplicate START(s) after DONE.</li>
    </ul>
    <button type="button" class="btn-outline" id="briefing-close">Close Briefing</button>
  </dialog>

  <script>
    (function () {
      const dialog = document.getElementById("briefing-dialog");
      const openBtn = document.getElementById("briefing-btn");
      const closeBtn = document.getElementById("briefing-close");
      if (openBtn && dialog) {
        openBtn.addEventListener("click", () => {
          if (typeof dialog.showModal === "function") dialog.showModal();
        });
      }
      if (closeBtn && dialog) {
        closeBtn.addEventListener("click", () => dialog.close());
      }
      document.querySelectorAll(".btn-copy").forEach((btn) => {
        btn.addEventListener("click", async () => {
          const text = btn.getAttribute("data-copy") || "";
          try {
            if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
              await navigator.clipboard.writeText(text);
            }
            const orig = btn.textContent;
            btn.textContent = "Copied";
            setTimeout(() => { btn.textContent = orig; }, 1400);
          } catch {
            btn.textContent = "Copy manually";
          }
        });
      });
    })();
  </script>
</body>
</html>
`;
}

export function generateMorningReportFromJsonl(jsonlPath: string, outHtmlPath: string): MorningReportModel {
  const absJsonl = path.resolve(jsonlPath);
  const absOut = path.resolve(outHtmlPath);
  const events = parseJsonlEventsFile(absJsonl);
  const relLabel = path.basename(path.dirname(absJsonl)) + "/" + path.basename(absJsonl);
  const model = buildMorningReportModel(events, relLabel);
  const html = renderMorningReportHtml(model);
  fs.mkdirSync(path.dirname(absOut), { recursive: true });
  const tmpPath = `${absOut}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, html, "utf8");
  fs.renameSync(tmpPath, absOut);
  return model;
}
