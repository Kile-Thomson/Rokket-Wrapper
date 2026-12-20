import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { delimiter, extname, isAbsolute, join, parse, resolve } from "node:path";
import { getKnownBinDirs, mergeShellEnv } from "./shell-env";

const windows = process.platform === "win32";
const windowsExtensions = [".com", ".exe", ".bat", ".cmd"];

function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const upper = name.toUpperCase();
  return env[name] ?? (windows ? Object.entries(env).find(([key]) => key.toUpperCase() === upper)?.[1] : undefined);
}

function isFullyQualified(file: string): boolean {
  // On Windows, a leading slash alone still depends on the current drive.
  return isAbsolute(file) && (!windows || parse(file).root.length > 1);
}

function pathDirectory(entry: string): string {
  return windows ? entry.replace(/^"(.*)"$/, "$1") : entry;
}

function normalizeWindowsLookupKeys(env: Record<string, string>): Record<string, string> {
  const result = { ...env };
  for (const name of ["PATH", "PATHEXT", "NoDefaultCurrentDirectoryInExePath"]) {
    const upper = name.toUpperCase();
    const value = envValue(env, name);
    for (const key of Object.keys(result)) {
      if (key.toUpperCase() === upper) delete result[key];
    }
    if (value !== undefined) result[name] = value;
  }
  return result;
}

function windowsDirectoryKey(dir: string): string {
  return resolve(dir).toLowerCase();
}

function realDirectoryKey(dir: string): string | undefined {
  try { return windowsDirectoryKey(realpathSync.native(dir)); } catch { return undefined; }
}

export function createCliEnvironment(cwd: string, shellEnv: Record<string, string>): Record<string, string> {
  const base = { ...process.env } as Record<string, string>;
  // Normalize before merging so known bin directories are appended to a mixed-case PATH.
  const merged = mergeShellEnv(windows ? normalizeWindowsLookupKeys(base) : base, shellEnv, getKnownBinDirs());
  if (!windows) return merged;

  const env = normalizeWindowsLookupKeys(merged);
  const cwdKey = windowsDirectoryKey(cwd);
  const realCwd = realDirectoryKey(cwd);
  env.PATH = (env.PATH ?? "").split(delimiter).filter(entry => {
    const dir = pathDirectory(entry);
    return isFullyQualified(dir) && windowsDirectoryKey(dir) !== cwdKey &&
      (realCwd === undefined || realDirectoryKey(dir) !== realCwd);
  }).join(delimiter);
  // Absolute npm shims can still invoke Node by name. Disable cmd.exe's implicit cwd lookup.
  env.NoDefaultCurrentDirectoryInExePath = "1";
  return env;
}

function isExecutable(file: string): boolean {
  try {
    if (!statSync(file).isFile()) return false;
    if (!windows) accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveCliExecutable(command: string, env: NodeJS.ProcessEnv): string | undefined {
  const extension = extname(command).toLowerCase();
  if (isFullyQualified(command)) {
    if ((!windows || windowsExtensions.includes(extension)) && isExecutable(command)) return command;
  } else if (command && command !== "." && command !== ".." &&
    !(windows ? /[\\/:"<>|?*]/.test(command) : command.includes("/"))) {
    const suffixes = !windows || windowsExtensions.includes(extension) ? [""] :
      (envValue(env, "PATHEXT") || windowsExtensions.join(";")).toLowerCase().split(";")
        .filter(suffix => windowsExtensions.includes(suffix));

    // Do not let the spawn library search the workspace or relative PATH entries.
    for (const entry of (envValue(env, "PATH") ?? "").split(delimiter)) {
      const directory = pathDirectory(entry);
      if (!isFullyQualified(directory)) continue;
      for (const suffix of suffixes) {
        const file = join(directory, command + suffix);
        if (isExecutable(file)) return file;
      }
    }
  }
  return undefined;
}
