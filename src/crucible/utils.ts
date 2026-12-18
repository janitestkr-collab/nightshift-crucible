import fs from "node:fs";
import path from "node:path";

export type FileExistsFn = (candidatePath: string) => boolean;

export interface ParsedTapLine {
  readonly status: "ok" | "not ok";
  readonly rawName: string;
}

function isWhitespaceChar(ch: string): boolean {
  return ch.trim().length === 0;
}

function isDigitChar(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return code >= 48 && code <= 57;
}

function hasLineTerminator(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code === 0x0a || code === 0x0d || code === 0x2028 || code === 0x2029) {
      return true;
    }
  }
  return false;
}

function asciiUpper4(value: string, start: number): string {
  if (start + 4 > value.length) return "";
  let out = "";
  for (let i = start; i < start + 4; i += 1) {
    const code = value.charCodeAt(i);
    out += String.fromCharCode(code >= 97 && code <= 122 ? code - 32 : code);
  }
  return out;
}

export function compareCodeUnits(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

export function trimDashes(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value[start] === "-") {
    start += 1;
  }
  while (end > start && value[end - 1] === "-") {
    end -= 1;
  }
  return value.slice(start, end);
}

export function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === "/") {
    end -= 1;
  }
  return value.slice(0, end);
}

export function parseTapResultLine(line: string): ParsedTapLine | null {
  const trimmed = line.trim();
  let status: "ok" | "not ok";
  let pos: number;
  if (trimmed.startsWith("not ok")) {
    status = "not ok";
    pos = 6;
  } else if (trimmed.startsWith("ok")) {
    status = "ok";
    pos = 2;
  } else {
    return null;
  }

  const ws1Start = pos;
  while (pos < trimmed.length && isWhitespaceChar(trimmed[pos])) pos += 1;
  if (pos === ws1Start) return null;

  const digitStart = pos;
  while (pos < trimmed.length && isDigitChar(trimmed[pos])) pos += 1;
  if (pos === digitStart) return null;

  const ws2Start = pos;
  while (pos < trimmed.length && isWhitespaceChar(trimmed[pos])) pos += 1;
  if (pos === ws2Start) return null;

  if (pos >= trimmed.length || trimmed[pos] !== "-") return null;
  pos += 1;

  const ws3Start = pos;
  while (pos < trimmed.length && isWhitespaceChar(trimmed[pos])) pos += 1;
  if (pos === ws3Start || pos >= trimmed.length) return null;
  const rawName = trimmed.slice(pos);
  if (hasLineTerminator(rawName)) return null;
  return { status, rawName };
}

export function stripTapDirective(text: string): string {
  let searchFrom = 0;
  while (searchFrom < text.length) {
    const hashIdx = text.indexOf("#", searchFrom);
    if (hashIdx === -1) return text;
    let nextSearch = hashIdx + 1;
    if (hashIdx > 0 && isWhitespaceChar(text[hashIdx - 1])) {
      let afterHash = hashIdx + 1;
      while (afterHash < text.length && isWhitespaceChar(text[afterHash])) {
        afterHash += 1;
      }
      if (afterHash > hashIdx + 1) {
        const tag = asciiUpper4(text, afterHash);
        if ((tag === "SKIP" || tag === "TODO") && !hasLineTerminator(text.slice(afterHash + 4))) {
          let cutIdx = hashIdx - 1;
          while (cutIdx > 0 && isWhitespaceChar(text[cutIdx - 1])) {
            cutIdx -= 1;
          }
          return text.slice(0, cutIdx);
        }
        nextSearch = afterHash;
      }
    }
    searchFrom = nextSearch;
  }
  return text;
}

export function resolveExecutable(
  candidates: readonly string[],
  fallback: string,
  exists: FileExistsFn = fs.existsSync
): string {
  for (const candidate of candidates) {
    if (candidate.length > 0 && exists(candidate)) {
      return candidate;
    }
  }
  return fallback;
}

export function resolveGitExe(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  exists: FileExistsFn = fs.existsSync
): string {
  const candidates: string[] = [];
  if (platform === "win32") {
    const programFiles = env.ProgramFiles?.trim();
    if (programFiles) {
      candidates.push(
        path.join(programFiles, "Git", "cmd", "git.exe"),
        path.join(programFiles, "Git", "bin", "git.exe")
      );
    }
    const programFilesX86 = env["ProgramFiles(x86)"]?.trim();
    if (programFilesX86) {
      candidates.push(
        path.join(programFilesX86, "Git", "cmd", "git.exe"),
        path.join(programFilesX86, "Git", "bin", "git.exe")
      );
    }
  } else {
    candidates.push("/usr/bin/git", "/usr/local/bin/git", "/opt/homebrew/bin/git");
  }
  return resolveExecutable(candidates, "git", exists);
}

export function resolveTaskkillExe(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  exists: FileExistsFn = fs.existsSync
): string {
  const candidates: string[] = [];
  if (platform === "win32") {
    const systemRoot = env.SystemRoot?.trim();
    if (systemRoot) {
      candidates.push(path.join(systemRoot, "System32", "taskkill.exe"));
    }
  }
  return resolveExecutable(candidates, "taskkill.exe", exists);
}
