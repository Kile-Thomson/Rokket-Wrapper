import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { createCliEnvironment, resolveCliExecutable } from "./cli-executable";
import { discoverModels } from "./model-discovery";

const { spawn, mergeShellEnv } = vi.hoisted(() => ({ spawn: vi.fn(), mergeShellEnv: vi.fn() }));
vi.mock("cross-spawn", () => ({ default: spawn }));
vi.mock("./shell-env", () => ({
  resolveShellEnv: async () => ({}),
  mergeShellEnv,
  getKnownBinDirs: () => [],
}));

const win = process.platform === "win32";
let root: string;
let binDir: string;
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "CLI fixtures "));
  binDir = join(root, "CLI install");
  mkdirSync(binDir);
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

it("ignores relative and empty PATH entries even when they contain a matching file", () => {
  const local = mkdtempSync(join(process.cwd(), "CLI test workspace "));
  try {
    const name = "fixture-cli";
    const file = win ? `${name}.cmd` : name;
    writeFileSync(join(local, file), "", { mode: 0o755 });
    const path = ["", ".", basename(local), ""].join(delimiter);
    expect(resolveCliExecutable(name, { PATH: path })).toBeUndefined();
    expect(resolveCliExecutable(`${basename(local)}/${file}`, { PATH: local })).toBeUndefined();
    expect(resolveCliExecutable(name, { PATH: path + local })).toBe(join(local, file));
    if (win && /^[A-Za-z]:/.test(local)) {
      const rooted = local.slice(2);
      expect(resolveCliExecutable(name, { PATH: rooted })).toBeUndefined();
      expect(resolveCliExecutable(join(rooted, file), { PATH: local })).toBeUndefined();
    }
  } finally {
    rmSync(local, { recursive: true, force: true });
  }
});

it("uses an explicit absolute override without falling back to PATH", () => {
  const name = win ? "override.exe" : "override";
  const fromPath = join(binDir, name);
  const override = join(root, name);
  writeFileSync(fromPath, "", { mode: 0o755 });
  writeFileSync(override, "", { mode: 0o755 });
  expect(resolveCliExecutable(name, { PATH: binDir })).toBe(fromPath);
  expect(resolveCliExecutable(override, { PATH: binDir })).toBe(override);
  rmSync(override);
  expect(resolveCliExecutable(override, { PATH: binDir })).toBeUndefined();
});

it.skipIf(win)("skips non-executable POSIX files and directories", () => {
  const name = "posix-fixture";
  writeFileSync(join(root, name), "", { mode: 0o644 });
  mkdirSync(join(binDir, name));
  expect(resolveCliExecutable(name, { PATH: [root, binDir].join(delimiter) })).toBeUndefined();
});

it.skipIf(!win)("hands space-containing Windows native and npm targets to cross-spawn without shell mode", () => {
  const fixture = "windows-fixture";
  const native = join(binDir, `${fixture}.exe`);
  const shim = join(binDir, `${fixture}.cmd`);
  const project = join(root, "Project with spaces");
  mkdirSync(project);
  writeFileSync(join(project, `${fixture}.cmd`), "");
  writeFileSync(native, "");
  writeFileSync(shim, "");
  const shimFirst = { Path: `"${binDir}"`, Pathext: ".CMD;.EXE" };
  const nativeFirst = { ...shimFirst, Pathext: ".EXE;.CMD" };
  // Inspect the installed adapter's final command and argv without spawning.
  const { _parse } = createRequire(join(process.cwd(), "package.json"))("cross-spawn") as {
    _parse: (command: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) => {
      command: string; args: string[]; file?: string; options: { shell?: boolean };
    };
  };
  const args = ["--model", "model with spaces"];
  const shimTarget = resolveCliExecutable(fixture, shimFirst);
  const nativeTarget = resolveCliExecutable(fixture, nativeFirst);
  expect(shimTarget).toBe(shim);
  expect(nativeTarget).toBe(native);
  const shimLaunch = _parse(shimTarget!, args, { cwd: project, env: shimFirst });
  const nativeLaunch = _parse(nativeTarget!, args, { cwd: project, env: nativeFirst });
  expect(shimLaunch.file).toBe(shim);
  expect(shimLaunch.args.at(-1)).toContain(`"${shim}"`);
  expect(shimLaunch.options.shell).toBeUndefined();
  expect(nativeLaunch.command).toBe(native);
  expect(nativeLaunch.args).toEqual(args);
  expect(nativeLaunch.options.shell).toBeUndefined();
});

it.skipIf(!win)("runs the approved Node runtime from a benign npm-style shim", () => {
  const cwd = join(root, "Runtime project with spaces");
  const cwdAlias = join(root, "Project alias");
  const runtimeDir = join(root, "Approved Node runtime");
  mkdirSync(cwd);
  symlinkSync(cwd, cwdAlias, "junction");
  symlinkSync(dirname(process.execPath), runtimeDir, "junction");
  try {
    const shim = join(binDir, "runtime check.cmd");
    writeFileSync(shim, '@echo off\r\nnode "%~dp0runtime check.cjs"\r\n');
    writeFileSync(join(binDir, "runtime check.cjs"),
      'process.stdout.write(JSON.stringify({ execPath: process.execPath, cwd: process.cwd() }));\n');
    mergeShellEnv.mockReturnValue({
      Path: [".", "", cwdAlias, `"${runtimeDir}"`].join(delimiter),
      PATHEXT: ".EXE;.CMD",
      SystemRoot: process.env.SystemRoot,
    });

    const env = createCliEnvironment(cwd, {});
    expect(env.PATH).toBe(`"${runtimeDir}"`);
    expect(resolveCliExecutable(shim, env)).toBe(shim);
    const { sync } = createRequire(join(process.cwd(), "package.json"))("cross-spawn") as typeof import("cross-spawn");
    const launched = sync(shim, [], { cwd, env, encoding: "utf8", timeout: 5000, windowsHide: true });
    expect(launched.error ?? null).toBeNull();
    expect(launched.status, launched.stderr).toBe(0);
    const observed = JSON.parse(launched.stdout) as { execPath: string; cwd: string };
    expect(realpathSync.native(observed.execPath)).toBe(realpathSync.native(process.execPath));
    expect(realpathSync.native(observed.cwd)).toBe(realpathSync.native(cwd));
  } finally {
    unlinkSync(runtimeDir);
    unlinkSync(cwdAlias);
  }
});

it("uses the merged absolute PATH for model probes and skips unavailable commands", async () => {
  const bin = join(binDir, win ? "codex.cmd" : "codex");
  writeFileSync(bin, "", { mode: 0o755 });
  const env = win ? {
    PATH: [".", "", "relative bin", `"${homedir()}"`, `"${binDir}"`].join(delimiter),
    Path: "C:\\Other Bin",
    pAtHeXt: ".CMD;.EXE",
    noDefaultCurrentDirectoryInExePath: "",
  } : { PATH: [".", "", binDir].join(delimiter) };
  mergeShellEnv.mockReturnValue(env);
  spawn.mockImplementation(() => {
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough() });
    queueMicrotask(() => {
      child.stdout.write(JSON.stringify({ models: [{ slug: "fixture-model" }] }));
      child.emit("close", 0);
    });
    return child;
  });

  const cache = vi.fn(async () => "");
  const models = await discoverModels("missing-claude", "codex", undefined, cache);
  expect(spawn).toHaveBeenCalledExactlyOnceWith(bin, ["debug", "models"], {
    cwd: homedir(), windowsHide: true, stdio: ["pipe", "pipe", "ignore"],
    env: win ? { PATH: `"${binDir}"`, PATHEXT: ".CMD;.EXE", NoDefaultCurrentDirectoryInExePath: "1" } : env,
  });
  expect(models.some(model => model.id === "fixture-model")).toBe(true);
  expect(cache).not.toHaveBeenCalled();
});
