import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { compareCodeUnits } from "./utils.js";

export interface FileCoverageSummary {
  readonly filePath: string;
  readonly linesFound: number;
  readonly linesHit: number;
  readonly linePct: number;
}

export interface CoverageAggregate {
  readonly linesFound: number;
  readonly linesHit: number;
  readonly linePct: number;
}

export interface CoverageSummaryReport {
  readonly files: readonly FileCoverageSummary[];
  readonly domainAndCli: CoverageAggregate;
  readonly overallSrc: CoverageAggregate;
}

function toPosixRelative(rawSf: string, rootDir: string): string {
  const trimmed = rawSf.trim();
  const absCandidate = path.isAbsolute(trimmed) ? trimmed : path.resolve(rootDir, trimmed);
  const rel = path.relative(rootDir, absCandidate).replaceAll("\\", "/").replace(/^\.\//, "");
  const distMatch = /^dist\/(src\/.+)\.js$/i.exec(rel);
  if (distMatch) {
    const mappedTs = `${distMatch[1]}.ts`;
    if (fs.existsSync(path.join(rootDir, mappedTs))) {
      return mappedTs;
    }
  }
  return rel;
}

export function normalizeLcovToSourcePaths(
  rawLcov: string,
  rootDir: string
): { readonly lcov: string; readonly report: CoverageSummaryReport } {
  const chunks = rawLcov
    .split("end_of_record")
    .map((c) => c.trim())
    .filter((c) => c.length > 0);

  const normalizedRecords: string[] = [];
  const files: FileCoverageSummary[] = [];

  for (const chunk of chunks) {
    const lines = chunk.split(/\r?\n/);
    let sfRel: string | null = null;
    let lf = 0;
    let lh = 0;
    const outLines: string[] = [];

    for (const line of lines) {
      if (line.startsWith("SF:")) {
        sfRel = toPosixRelative(line.slice(3), rootDir);
        outLines.push(`SF:${sfRel}`);
      } else {
        if (line.startsWith("LF:")) {
          lf = Number.parseInt(line.slice(3), 10) || 0;
        } else if (line.startsWith("LH:")) {
          lh = Number.parseInt(line.slice(3), 10) || 0;
        }
        outLines.push(line);
      }
    }

    if (!sfRel || !sfRel.startsWith("src/") || !sfRel.endsWith(".ts")) {
      continue;
    }

    normalizedRecords.push(`${outLines.join("\n")}\nend_of_record`);
    const linePct = lf > 0 ? Number(((lh / lf) * 100).toFixed(2)) : 100;
    files.push({ filePath: sfRel, linesFound: lf, linesHit: lh, linePct });
  }

  files.sort((a, b) => a.filePath.localeCompare(b.filePath));

  const aggregate = (subset: readonly FileCoverageSummary[]): CoverageAggregate => {
    const linesFound = subset.reduce((sum, f) => sum + f.linesFound, 0);
    const linesHit = subset.reduce((sum, f) => sum + f.linesHit, 0);
    const linePct = linesFound > 0 ? Number(((linesHit / linesFound) * 100).toFixed(2)) : 0;
    return { linesFound, linesHit, linePct };
  };

  const domainAndCliFiles = files.filter(
    (f) => f.filePath.startsWith("src/domain/") || f.filePath.startsWith("src/cli/")
  );

  return {
    lcov: normalizedRecords.length > 0 ? `${normalizedRecords.join("\n")}\n` : "",
    report: {
      files,
      domainAndCli: aggregate(domainAndCliFiles),
      overallSrc: aggregate(files),
    },
  };
}

function main(): void {
  const rootDir = process.cwd();
  const unitOnly = process.argv.includes("--unit-only");
  const minPctIdx = process.argv.indexOf("--min-pct");
  const minDomainCliPct =
    minPctIdx !== -1 && process.argv[minPctIdx + 1]
      ? Number.parseFloat(process.argv[minPctIdx + 1])
      : 80;

  const distTestDir = path.join(rootDir, "dist", "test");
  const testFiles = fs
    .readdirSync(distTestDir)
    .filter((name) => name.endsWith(".test.js") && (!unitOnly || name !== "crucible-recovery.test.js"))
    .sort(compareCodeUnits)
    .map((name) => path.join(distTestDir, name));

  const coverageDir = path.join(rootDir, "coverage");
  fs.mkdirSync(coverageDir, { recursive: true });
  const rawLcovPath = path.join(coverageDir, "raw.lcov");
  const finalLcovPath = path.join(coverageDir, "lcov.info");

  const run = spawnSync(
    process.execPath,
    [
      "--enable-source-maps",
      "--test",
      "--experimental-test-coverage",
      "--test-reporter=lcov",
      `--test-reporter-destination=${rawLcovPath}`,
      "--test-reporter=spec",
      "--test-reporter-destination=stdout",
      ...testFiles,
    ],
    {
      cwd: rootDir,
      stdio: "inherit",
      env: { ...process.env, NODE_NO_WARNINGS: "1" },
    }
  );

  if (run.status !== 0) {
    if (fs.existsSync(rawLcovPath)) fs.rmSync(rawLcovPath, { force: true });
    process.exit(run.status ?? 1);
  }

  const rawLcov = fs.readFileSync(rawLcovPath, "utf8");
  const { lcov, report } = normalizeLcovToSourcePaths(rawLcov, rootDir);
  fs.writeFileSync(finalLcovPath, lcov, "utf8");
  fs.rmSync(rawLcovPath, { force: true });

  console.log(
    JSON.stringify(
      {
        lcovPath: "coverage/lcov.info",
        testFilesCount: testFiles.length,
        domainAndCli: report.domainAndCli,
        overallSrc: report.overallSrc,
        thresholdPct: minDomainCliPct,
        passedThreshold: report.domainAndCli.linePct >= minDomainCliPct,
        files: report.files,
      },
      null,
      2
    )
  );

  if (report.domainAndCli.linePct < minDomainCliPct) {
    console.error(
      `Domain+CLI line coverage ${report.domainAndCli.linePct}% is below required ${minDomainCliPct}% threshold.`
    );
    process.exit(1);
  }
}

const isDirectEntry =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectEntry) {
  main();
}
