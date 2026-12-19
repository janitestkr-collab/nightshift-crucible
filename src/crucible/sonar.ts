import { stripTrailingSlashes } from "./utils.js";

export type SonarGateStatus = "OK" | "ERROR" | "NONE" | "NOT_COMPUTED" | "WARN" | "UNAVAILABLE";

export interface SonarConfig {
  readonly hostUrl: string;
  readonly projectKey: string;
  readonly token: string;
  readonly pullRequest?: string;
  readonly branch?: string;
  readonly timeoutMs?: number;
}

export interface SonarBindingRecord {
  readonly projectKey: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly analyzedSha: string | null;
  readonly analysisId: string | null;
  readonly gateStatus: SonarGateStatus;
  readonly utc: string;
  readonly analysisUtc: string | null;
  readonly refKind: "pullRequest" | "branch";
  readonly refValue: string;
}

export interface SonarIssueSummary {
  readonly key: string;
  readonly rule: string;
  readonly severity: string;
  readonly type: string;
  readonly component: string;
  readonly line: number | null;
  readonly message: string;
}

export interface SonarHotspotSummary {
  readonly key: string;
  readonly ruleKey: string;
  readonly component: string;
  readonly line: number | null;
  readonly message: string;
  readonly status: string;
  readonly vulnerabilityProbability: string;
}

export interface SonarMeasuresSummary {
  readonly newCoverage: number | null;
  readonly newDuplicatedLinesDensity: number | null;
  readonly newBugs: number | null;
  readonly newVulnerabilities: number | null;
  readonly newMaintainabilityRating: string | null;
  readonly newLines: number | null;
}

export interface SonarGateEvaluation {
  readonly promoted: boolean;
  readonly status: "OK" | "BLOCKED" | "PENDING_LOCAL";
  readonly binding: SonarBindingRecord;
  readonly reasons: readonly string[];
  readonly unreviewedHotspots: number;
  readonly openIssuesCount: number;
  readonly issues: readonly SonarIssueSummary[];
  readonly hotspots: readonly SonarHotspotSummary[];
  readonly measures: SonarMeasuresSummary;
}

export interface EvaluateSonarGateParams {
  readonly config: SonarConfig | null;
  readonly baseSha: string;
  readonly expectedHeadSha: string;
  readonly currentBaseSha?: string;
  readonly localLcovNewCoveragePct?: number | null;
  readonly fetchImpl?: typeof fetch;
  readonly nowUtc?: string;
}

export function readSonarConfigFromEnv(env: NodeJS.ProcessEnv = process.env): SonarConfig | null {
  const projectKey = env.SONAR_PROJECT_KEY?.trim();
  const token = env.SONAR_TOKEN?.trim();
  if (!projectKey || !token) {
    return null;
  }
  const hostUrl = stripTrailingSlashes(env.SONAR_HOST_URL?.trim() || "https://sonarcloud.io");
  const pullRequest = env.SONAR_PR?.trim() || undefined;
  const branch = pullRequest ? undefined : env.SONAR_BRANCH?.trim() || "main";
  return {
    hostUrl,
    projectKey,
    token,
    pullRequest,
    branch,
    timeoutMs: 15_000,
  };
}

function buildRefQuery(config: SonarConfig): Record<string, string> {
  if (config.pullRequest) {
    return { pullRequest: config.pullRequest };
  }
  return { branch: config.branch ?? "main" };
}

function buildUrl(hostUrl: string, apiPath: string, params: Record<string, string>): string {
  const url = new URL(apiPath, `${stripTrailingSlashes(hostUrl)}/`);
  for (const [k, v] of Object.entries(params)) {
    url.searchParams.set(k, v);
  }
  return url.toString();
}

async function sonarGetJson<T>(
  config: SonarConfig,
  apiPath: string,
  params: Record<string, string>,
  fetchImpl: typeof fetch
): Promise<T> {
  const url = buildUrl(config.hostUrl, apiPath, params);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.timeoutMs ?? 15_000);
  try {
    const res = await fetchImpl(url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${config.token}`,
        Accept: "application/json",
      },
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`Sonar API ${apiPath} returned HTTP ${res.status}`);
    }
    const text = await res.text();
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new Error(`Sonar API ${apiPath} returned invalid JSON`);
    }
  } finally {
    clearTimeout(timer);
  }
}

interface RawQualityGateResponse {
  readonly projectStatus?: {
    readonly status?: string;
    readonly analysisId?: string;
    readonly ignoredConditions?: boolean;
    readonly conditions?: ReadonlyArray<{
      readonly status?: string;
      readonly metricKey?: string;
      readonly comparator?: string;
      readonly errorThreshold?: string;
      readonly actualValue?: string;
    }>;
  };
}

interface RawAnalysesResponse {
  readonly analyses?: ReadonlyArray<{
    readonly key?: string;
    readonly date?: string;
    readonly revision?: string;
  }>;
}

interface RawPullRequestsResponse {
  readonly pullRequests?: ReadonlyArray<{
    readonly key?: string;
    readonly branch?: string;
    readonly base?: string;
    readonly analysisDate?: string;
    readonly analysisId?: string;
    readonly commit?: { readonly sha?: string };
    readonly status?: { readonly qualityGateStatus?: string };
  }>;
}

interface RawIssuesResponse {
  readonly total?: number;
  readonly issues?: ReadonlyArray<{
    readonly key?: string;
    readonly rule?: string;
    readonly severity?: string;
    readonly type?: string;
    readonly component?: string;
    readonly line?: number;
    readonly message?: string;
  }>;
}

interface RawHotspotsResponse {
  readonly paging?: { readonly total?: number };
  readonly hotspots?: ReadonlyArray<{
    readonly key?: string;
    readonly ruleKey?: string;
    readonly component?: string;
    readonly line?: number;
    readonly message?: string;
    readonly status?: string;
    readonly vulnerabilityProbability?: string;
  }>;
}

interface RawMeasuresResponse {
  readonly component?: {
    readonly key?: string;
    readonly analysisId?: string;
    readonly measures?: ReadonlyArray<{
      readonly metric?: string;
      readonly value?: string | number | null;
      readonly period?: { readonly value?: string | number | null };
    }>;
  };
}

const SYNTHETIC_DATE_ANALYSIS_ID_RE = /^pr-[^-]+-\d{4}-\d{2}-\d{2}/i;
const RAW_ISO_DATE_ID_RE = /^\d{4}-\d{2}-\d{2}(?:[T\s]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?$/i;

function normalizeNonEmptyString(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Shared fail-closed validator used identically by both sonar.ts and crew.ts.
 * Rejects blank/whitespace-only IDs and synthetic date-like IDs such as "pr-4-2026-12-17".
 */
export function validAnalysisId(raw: unknown): raw is string {
  const normalized = normalizeNonEmptyString(raw);
  if (normalized === null) return false;
  if (SYNTHETIC_DATE_ANALYSIS_ID_RE.test(normalized)) return false;
  if (RAW_ISO_DATE_ID_RE.test(normalized)) return false;
  return true;
}

function normalizeGateStatus(raw: string | undefined, ignoredConditions: boolean, conditionCount: number): SonarGateStatus {
  const upper = (raw ?? "").toUpperCase();
  if (upper === "OK") {
    if (ignoredConditions && conditionCount === 0) {
      return "NOT_COMPUTED";
    }
    return "OK";
  }
  if (upper === "ERROR") return "ERROR";
  if (upper === "NONE") return "NONE";
  if (upper === "NOT_COMPUTED") return "NOT_COMPUTED";
  if (upper === "WARN") return "WARN";
  return "NOT_COMPUTED";
}

function parseStringMeasure(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "number") {
    return Number.isFinite(raw) ? String(raw) : null;
  }
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function parseNumericMeasure(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "number") {
    return Number.isFinite(raw) ? raw : null;
  }
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  const n = Number(trimmed);
  return Number.isFinite(n) ? n : null;
}

function extractMeasures(res: RawMeasuresResponse): SonarMeasuresSummary {
  const map = new Map<string, unknown>();
  for (const m of res.component?.measures ?? []) {
    if (!m.metric) continue;
    const val = m.period !== undefined && "value" in m.period ? m.period.value : m.value;
    if (val !== undefined) {
      map.set(m.metric, val);
    }
  }
  return {
    newCoverage: parseNumericMeasure(map.get("new_coverage")),
    newDuplicatedLinesDensity: parseNumericMeasure(map.get("new_duplicated_lines_density")),
    newBugs: parseNumericMeasure(map.get("new_bugs")),
    newVulnerabilities: parseNumericMeasure(map.get("new_vulnerabilities")),
    newMaintainabilityRating: parseStringMeasure(map.get("new_maintainability_rating")),
    newLines: parseNumericMeasure(map.get("new_lines")),
  };
}

export async function fetchSonarIssues(
  config: SonarConfig,
  opts?: { readonly inNewCodePeriod?: boolean; readonly fetchImpl?: typeof fetch }
): Promise<readonly SonarIssueSummary[]> {
  const fetchImpl = opts?.fetchImpl ?? fetch;
  const params: Record<string, string> = {
    componentKeys: config.projectKey,
    resolved: "false",
    ps: "100",
    ...buildRefQuery(config),
  };
  if (opts?.inNewCodePeriod) {
    params.inNewCodePeriod = "true";
  }
  const res = await sonarGetJson<RawIssuesResponse>(config, "/api/issues/search", params, fetchImpl);
  return (res.issues ?? []).map((i) => ({
    key: String(i.key ?? ""),
    rule: String(i.rule ?? ""),
    severity: String(i.severity ?? "UNKNOWN"),
    type: String(i.type ?? "CODE_SMELL"),
    component: String(i.component ?? ""),
    line: typeof i.line === "number" ? i.line : null,
    message: String(i.message ?? ""),
  }));
}

function emptyMeasures(): SonarMeasuresSummary {
  return {
    newCoverage: null,
    newDuplicatedLinesDensity: null,
    newBugs: null,
    newVulnerabilities: null,
    newMaintainabilityRating: null,
    newLines: null,
  };
}

export async function evaluateSonarPromotionGate(params: EvaluateSonarGateParams): Promise<SonarGateEvaluation> {
  const utc = params.nowUtc ?? new Date().toISOString();
  const refKind: "pullRequest" | "branch" = params.config?.pullRequest ? "pullRequest" : "branch";
  const refValue = params.config?.pullRequest ?? params.config?.branch ?? "main";

  // Fail-closed offline mode: zero network calls when credentials are not configured.
  if (params.config === null) {
    return {
      promoted: false,
      status: "PENDING_LOCAL",
      binding: {
        projectKey: "",
        baseSha: params.baseSha,
        headSha: params.expectedHeadSha,
        analyzedSha: null,
        analysisId: null,
        gateStatus: "NONE",
        utc,
        analysisUtc: null,
        refKind,
        refValue,
      },
      reasons: ["SonarQube Cloud not configured (SONAR_PROJECT_KEY/SONAR_TOKEN unset); candidate held pending CI analysis."],
      unreviewedHotspots: 0,
      openIssuesCount: 0,
      issues: [],
      hotspots: [],
      measures: emptyMeasures(),
    };
  }

  const config = params.config;
  const fetchImpl = params.fetchImpl ?? fetch;

  // Fail-closed guard: promotion requires a real candidate commit SHA strictly distinct from baseSha.
  if (!params.expectedHeadSha || params.expectedHeadSha === params.baseSha) {
    return {
      promoted: false,
      status: "BLOCKED",
      binding: {
        projectKey: config.projectKey,
        baseSha: params.baseSha,
        headSha: params.expectedHeadSha,
        analyzedSha: null,
        analysisId: null,
        gateStatus: "NONE",
        utc,
        analysisUtc: null,
        refKind,
        refValue,
      },
      reasons: [
        `Candidate head SHA must be present and strictly distinct from baseSha (${params.baseSha}); refusing to approve using baseSha.`,
      ],
      unreviewedHotspots: 0,
      openIssuesCount: 0,
      issues: [],
      hotspots: [],
      measures: emptyMeasures(),
    };
  }

  // Guard against base branch drift before calling remote API.
  if (params.currentBaseSha !== undefined && params.currentBaseSha !== params.baseSha) {
    return {
      promoted: false,
      status: "BLOCKED",
      binding: {
        projectKey: config.projectKey,
        baseSha: params.baseSha,
        headSha: params.expectedHeadSha,
        analyzedSha: null,
        analysisId: null,
        gateStatus: "NONE",
        utc,
        analysisUtc: null,
        refKind,
        refValue,
      },
      reasons: [`Base SHA drifted since run start (expected ${params.baseSha}, current ${params.currentBaseSha}).`],
      unreviewedHotspots: 0,
      openIssuesCount: 0,
      issues: [],
      hotspots: [],
      measures: emptyMeasures(),
    };
  }

  const resolveLatestAnalysis = async (
    refQuery: Record<string, string>
  ): Promise<{
    readonly analysisId: string | null;
    readonly analyzedSha: string | null;
    readonly analysisUtc: string | null;
    readonly bindingError: string | null;
  }> => {
    const analysesRes = await sonarGetJson<RawAnalysesResponse>(
      config,
      "/api/project_analyses/search",
      { project: config.projectKey, ps: "5", ...refQuery },
      fetchImpl
    );
    const latestAnalysis = analysesRes.analyses?.[0];

    // Require ONE single real analysis record containing BOTH real analysisId AND commit SHA.
    // Never stitch analysis A (missing SHA) with PR analysis B (candidate SHA), and never synthesize IDs from dates.
    if (latestAnalysis !== undefined) {
      const rawAnalysisId = normalizeNonEmptyString(latestAnalysis.key);
      const analysisId = validAnalysisId(rawAnalysisId) ? rawAnalysisId : null;
      const analyzedSha = normalizeNonEmptyString(latestAnalysis.revision);
      const analysisUtc = normalizeNonEmptyString(latestAnalysis.date);
      if (rawAnalysisId !== null && analysisId === null) {
        return {
          analysisId: null,
          analyzedSha: null,
          analysisUtc,
          bindingError: `Rejected synthetic/date-like Sonar analysisId "${rawAnalysisId}" in project_analyses record.`,
        };
      }
      if (!analysisId || !analyzedSha) {
        return {
          analysisId: null,
          analyzedSha: null,
          analysisUtc,
          bindingError:
            "Latest Sonar project_analyses record is incomplete (must provide both non-empty real analysisId and commit revision SHA in the same record; refusing to mix records).",
        };
      }
      return { analysisId, analyzedSha, analysisUtc, bindingError: null };
    }

    if (config.pullRequest) {
      const prListRes = await sonarGetJson<RawPullRequestsResponse>(
        config,
        "/api/project_pull_requests/list",
        { project: config.projectKey },
        fetchImpl
      );
      const matchedPr = (prListRes.pullRequests ?? []).find((pr) => String(pr.key ?? "") === config.pullRequest);
      if (!matchedPr) {
        return {
          analysisId: null,
          analyzedSha: null,
          analysisUtc: null,
          bindingError: `Matching Sonar pullRequest record (${config.pullRequest}) not found.`,
        };
      }
      const rawAnalysisId = normalizeNonEmptyString(matchedPr.analysisId);
      const analysisId = validAnalysisId(rawAnalysisId) ? rawAnalysisId : null;
      const analyzedSha = normalizeNonEmptyString(matchedPr.commit?.sha);
      const analysisUtc = normalizeNonEmptyString(matchedPr.analysisDate);
      if (rawAnalysisId !== null && analysisId === null) {
        return {
          analysisId: null,
          analyzedSha: null,
          analysisUtc,
          bindingError: `Rejected synthetic/date-like Sonar pullRequest analysisId "${rawAnalysisId}" (date-synthesized IDs are forbidden).`,
        };
      }
      if (!analysisId || !analyzedSha) {
        return {
          analysisId: null,
          analyzedSha: null,
          analysisUtc,
          bindingError:
            "Sonar pullRequest record is missing a real non-empty analysisId or commit SHA (date-synthesized IDs are forbidden).",
        };
      }
      return { analysisId, analyzedSha, analysisUtc, bindingError: null };
    }

    return { analysisId: null, analyzedSha: null, analysisUtc: null, bindingError: null };
  };

  try {
    const refQuery = buildRefQuery(config);
    const snapBefore = await resolveLatestAnalysis(refQuery);
    const analysisId = snapBefore.analysisId;
    const analyzedSha = snapBefore.analyzedSha;
    const analysisUtc = snapBefore.analysisUtc;

    const gateQuery: Record<string, string> = analysisId
      ? { analysisId }
      : { projectKey: config.projectKey, ...refQuery };

    const [gateRes, issues, hotspotsRes, measuresRes] = await Promise.all([
      sonarGetJson<RawQualityGateResponse>(
        config,
        "/api/qualitygates/project_status",
        gateQuery,
        fetchImpl
      ),
      fetchSonarIssues(config, { inNewCodePeriod: true, fetchImpl }),
      sonarGetJson<RawHotspotsResponse>(
        config,
        "/api/hotspots/search",
        { projectKey: config.projectKey, status: "TO_REVIEW", onlyMine: "false", ps: "100", ...refQuery },
        fetchImpl
      ),
      sonarGetJson<RawMeasuresResponse>(
        config,
        "/api/measures/component",
        {
          component: config.projectKey,
          metricKeys: "new_coverage,new_duplicated_lines_density,new_bugs,new_vulnerabilities,new_maintainability_rating,new_lines",
          ...refQuery,
        },
        fetchImpl
      ),
    ]);

    // Re-read latest analysis after fetching all endpoints to prove single-analysisId snapshot consistency.
    const snapAfter = await resolveLatestAnalysis(refQuery);

    const conditions = gateRes.projectStatus?.conditions ?? [];
    const ignoredConditions = Boolean(gateRes.projectStatus?.ignoredConditions);
    const gateStatus = normalizeGateStatus(gateRes.projectStatus?.status, ignoredConditions, conditions.length);
    const measures = extractMeasures(measuresRes);
    const hotspotsArrayValid = Array.isArray(hotspotsRes?.hotspots);
    const rawHotspotsTotal = hotspotsRes?.paging?.total;
    const hotspotsPagingValid =
      typeof rawHotspotsTotal === "number" &&
      Number.isInteger(rawHotspotsTotal) &&
      Number.isFinite(rawHotspotsTotal) &&
      rawHotspotsTotal >= 0;
    const hotspots: SonarHotspotSummary[] = hotspotsArrayValid
      ? hotspotsRes.hotspots!.map((h) => ({
          key: String(h.key ?? ""),
          ruleKey: String(h.ruleKey ?? ""),
          component: String(h.component ?? ""),
          line: typeof h.line === "number" ? h.line : null,
          message: String(h.message ?? ""),
          status: String(h.status ?? "TO_REVIEW"),
          vulnerabilityProbability: String(h.vulnerabilityProbability ?? "MEDIUM"),
        }))
      : [];
    const unreviewedHotspots =
      hotspotsArrayValid && hotspotsPagingValid ? Math.max(hotspots.length, rawHotspotsTotal) : 0;

    const reasons: string[] = [];

    const measuresComponentKey = normalizeNonEmptyString(measuresRes?.component?.key);
    if (measuresComponentKey === null) {
      reasons.push(
        `Missing component.key in Sonar measures response (expected "${config.projectKey}"; fail-closed).`
      );
    } else if (measuresComponentKey !== config.projectKey) {
      reasons.push(
        `Sonar measures component.key mismatch: got "${measuresComponentKey}", expected "${config.projectKey}" (fail-closed).`
      );
    }

    if (gateStatus !== "OK") {
      reasons.push(`Quality Gate status is ${gateStatus} (expected OK).`);
    }
    for (const cond of conditions) {
      if (cond.status && cond.status.toUpperCase() !== "OK") {
        reasons.push(
          `Quality Gate condition failed: ${cond.metricKey ?? "unknown"} (${cond.actualValue ?? "n/a"} vs threshold ${cond.errorThreshold ?? "n/a"}).`
        );
      }
    }
    if (snapBefore.bindingError) {
      reasons.push(snapBefore.bindingError);
    }
    if (snapAfter.bindingError && snapAfter.bindingError !== snapBefore.bindingError) {
      reasons.push(snapAfter.bindingError);
    }
    if (!validAnalysisId(analysisId)) {
      reasons.push("Missing or invalid SonarQube Cloud analysisId binding.");
    } else {
      if (!validAnalysisId(snapAfter.analysisId) || snapAfter.analysisId !== analysisId || snapAfter.analyzedSha !== analyzedSha) {
        reasons.push(
          `Inconsistent Sonar analysisId across requests (before=${analysisId}@${analyzedSha ?? "null"}, after=${snapAfter.analysisId ?? "null"}@${snapAfter.analyzedSha ?? "null"}).`
        );
      }
      if (gateRes.projectStatus?.analysisId !== undefined) {
        const gateAnalysisId = normalizeNonEmptyString(gateRes.projectStatus.analysisId);
        if (!validAnalysisId(gateAnalysisId) || gateAnalysisId !== analysisId) {
          reasons.push(
            `Quality Gate response analysisId (${gateAnalysisId ?? "empty"}) does not match expected analysisId (${analysisId}).`
          );
        }
      }
      if (measuresRes.component?.analysisId !== undefined) {
        const measuresAnalysisId = normalizeNonEmptyString(measuresRes.component.analysisId);
        if (!validAnalysisId(measuresAnalysisId) || measuresAnalysisId !== analysisId) {
          reasons.push(
            `Measures response analysisId (${measuresAnalysisId ?? "empty"}) does not match expected analysisId (${analysisId}).`
          );
        }
      }
    }
    if (!analyzedSha) {
      reasons.push("Missing analyzed commit SHA in SonarQube Cloud metadata.");
    } else if (analyzedSha !== params.expectedHeadSha) {
      reasons.push(`Stale analysis SHA: Sonar analyzed ${analyzedSha}, expected candidate head ${params.expectedHeadSha}.`);
    }
    if (!hotspotsArrayValid || !hotspotsPagingValid) {
      reasons.push(
        "Malformed or empty Sonar hotspots response (requires hotspots array and finite non-negative paging.total; fail-closed)."
      );
    } else if (unreviewedHotspots > 0) {
      reasons.push(`${unreviewedHotspots} unreviewed security hotspot(s) in TO_REVIEW state; auto-approval is forbidden.`);
    }

    // Fail-closed: require ALL 5 new-code metrics from the same analysisId (never promote when any metric is missing/null).
    if (measures.newCoverage === null) {
      reasons.push("Missing required Sonar metric: new_coverage (fail-closed).");
    } else if (measures.newCoverage < 80) {
      reasons.push(`New code coverage ${measures.newCoverage.toFixed(1)}% is below 80.0% floor.`);
    }
    if (params.localLcovNewCoveragePct !== undefined && params.localLcovNewCoveragePct !== null && params.localLcovNewCoveragePct < 80) {
      reasons.push(`Local LCOV new code coverage ${params.localLcovNewCoveragePct.toFixed(1)}% is below 80.0% floor.`);
    }

    if (measures.newDuplicatedLinesDensity === null) {
      reasons.push("Missing required Sonar metric: new_duplicated_lines_density (fail-closed).");
    } else if (measures.newDuplicatedLinesDensity > 3) {
      reasons.push(`New code duplication ${measures.newDuplicatedLinesDensity.toFixed(1)}% exceeds 3.0% limit.`);
    }

    if (measures.newBugs === null) {
      reasons.push("Missing required Sonar metric: new_bugs (fail-closed).");
    } else if (measures.newBugs > 0) {
      reasons.push(`New code contains ${measures.newBugs} bug(s) (limit 0).`);
    }

    if (measures.newVulnerabilities === null) {
      reasons.push("Missing required Sonar metric: new_vulnerabilities (fail-closed).");
    } else if (measures.newVulnerabilities > 0) {
      reasons.push(`New code contains ${measures.newVulnerabilities} vulnerability(ies) (limit 0).`);
    }

    if (measures.newMaintainabilityRating === null) {
      reasons.push("Missing required Sonar metric: new_maintainability_rating (fail-closed).");
    } else if (
      measures.newMaintainabilityRating !== "1" &&
      measures.newMaintainabilityRating !== "1.0" &&
      measures.newMaintainabilityRating.toUpperCase() !== "A"
    ) {
      reasons.push(`New code maintainability rating is ${measures.newMaintainabilityRating} (expected A / 1).`);
    }

    const binding: SonarBindingRecord = {
      projectKey: config.projectKey,
      baseSha: params.baseSha,
      headSha: params.expectedHeadSha,
      analyzedSha,
      analysisId,
      gateStatus,
      utc,
      analysisUtc,
      refKind,
      refValue,
    };

    const promoted = reasons.length === 0;
    return {
      promoted,
      status: promoted ? "OK" : "BLOCKED",
      binding,
      reasons,
      unreviewedHotspots,
      openIssuesCount: issues.length,
      issues,
      hotspots,
      measures,
    };
  } catch (err) {
    return {
      promoted: false,
      status: "BLOCKED",
      binding: {
        projectKey: config.projectKey,
        baseSha: params.baseSha,
        headSha: params.expectedHeadSha,
        analyzedSha: null,
        analysisId: null,
        gateStatus: "UNAVAILABLE",
        utc,
        analysisUtc: null,
        refKind,
        refValue,
      },
      reasons: [`SonarQube Cloud communication failed (fail-closed): ${(err as Error).message}`],
      unreviewedHotspots: 0,
      openIssuesCount: 0,
      issues: [],
      hotspots: [],
      measures: emptyMeasures(),
    };
  }
}
