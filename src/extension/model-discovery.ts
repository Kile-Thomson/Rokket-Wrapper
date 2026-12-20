import spawn from "cross-spawn";
import { readFile } from "fs/promises";
import { homedir } from "os";
import { join } from "path";
import { createCliEnvironment, resolveCliExecutable } from "./cli-executable";
import { resolveShellEnv } from "./shell-env";
import { claudeModels, codexModels, type SelectableModel } from "./model-catalog";

async function runProbe(binary: string, args: string[], input = ""): Promise<string> {
  const cwd = homedir();
  const env = createCliEnvironment(cwd, await resolveShellEnv());
  const executable = resolveCliExecutable(binary, env);
  if (!executable) throw new Error("Model discovery failed");
  return new Promise<string>((resolve, reject) => {
    const child = spawn(executable, args, { cwd, env, windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
    let output = "";
    const timer = setTimeout(fail, 8000);
    function fail() {
      clearTimeout(timer);
      child.kill();
      reject(new Error("Model discovery failed"));
    }
    child.once("error", fail);
    child.once("close", code => {
      clearTimeout(timer);
      if (code === 0) resolve(output);
      else reject(new Error("Model discovery stopped"));
    });
    child.stdout!.setEncoding("utf8");
    child.stdout!.on("data", (chunk: string) => {
      if (output.length + chunk.length > 8 * 1024 * 1024) return fail();
      output += chunk;
    });
    child.stdin!.on("error", fail);
    child.stdin!.end(input);
  });
}

function json(raw: string) {
  try { return JSON.parse(raw); } catch { return null; }
}

async function cachedCodexModels(): Promise<string> {
  const dir = process.env.CODEX_HOME || join(homedir(), ".codex");
  return readFile(join(dir, "models_cache.json"), "utf8");
}

export async function discoverModels(claude: string, codex: string, probe = runProbe,
  cache = cachedCodexModels): Promise<SelectableModel[]> {
  const request = { type: "control_request", request_id: "models", request: { subtype: "initialize" } };
  const [stream, catalog] = await Promise.all([
    probe(claude, ["-p", "--safe-mode", "--input-format", "stream-json", "--output-format", "stream-json",
      "--verbose", "--tools", "", "--strict-mcp-config"], JSON.stringify(request) + "\n").catch(() => ""),
    probe(codex, ["debug", "models"]).catch(() => ""),
  ]);
  const init = stream.split("\n").map(json).find(row =>
    row?.type === "control_response" && row.response?.request_id === request.request_id);
  let anthropic = claudeModels(init?.response?.response?.models);
  if (!anthropic.length) {
    anthropic = claudeModels([
      { value: "claude-opus-5-5", displayName: "Opus 5.5", supportsEffort: true },
      { value: "claude-sonnet-5-5", displayName: "Sonnet 5.5", supportsEffort: true },
      { value: "claude-haiku-5-5", displayName: "Haiku 5.5", supportsEffort: true },
      { value: "claude-fable-5-2", displayName: "Fable 5.2", supportsEffort: true },
    ]);
  }
  let openai = codexModels(json(catalog)?.models);
  if (!openai.length) openai = codexModels(json(await cache().catch(() => ""))?.models);
  if (!openai.length) openai = codexModels([{ slug: "codex", display_name: "Codex default" }]);
  return [...anthropic, ...openai];
}
