export const EXIT_OK = 0;
export const EXIT_DOMAIN_ERROR = 1;
export const EXIT_USAGE_ERROR = 2;

export class CliError extends Error {
  public readonly exitCode: number;
  public readonly code: string;

  constructor(code: string, message: string, exitCode: number) {
    super(message);
    this.name = "CliError";
    this.code = code;
    this.exitCode = exitCode;
  }
}

export class CliUsageError extends CliError {
  constructor(message: string) {
    super("CLI_USAGE_ERROR", message, EXIT_USAGE_ERROR);
    this.name = "CliUsageError";
  }
}

export class JsonlParseError extends CliError {
  public readonly lineNumber: number;

  constructor(lineNumber: number, detail: string) {
    super("JSONL_PARSE_ERROR", `Line ${lineNumber}: ${detail}`, EXIT_USAGE_ERROR);
    this.name = "JsonlParseError";
    this.lineNumber = lineNumber;
  }
}

export class ReconciliationFailureError extends CliError {
  constructor(issueCount: number) {
    super(
      "RECONCILIATION_FAILED",
      `Ledger reconciliation failed with ${issueCount} issue(s).`,
      EXIT_DOMAIN_ERROR
    );
    this.name = "ReconciliationFailureError";
  }
}

export function formatCliError(err: unknown): { readonly exitCode: number; readonly message: string } {
  if (err instanceof CliError) {
    return {
      exitCode: err.exitCode,
      message: JSON.stringify({ error: err.code, message: err.message }),
    };
  }
  const text = err instanceof Error ? err.message : String(err);
  return {
    exitCode: EXIT_DOMAIN_ERROR,
    message: JSON.stringify({ error: "UNEXPECTED_ERROR", message: text }),
  };
}
