import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { callCodex } from "./codex-api";
import type { RunnerConfig } from "./types";

interface ProcessResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

async function runProcess(
  command: string[],
  cwd: string,
  timeoutMs: number,
  stdin?: string,
): Promise<ProcessResult> {
  const process = Bun.spawn(command, {
    cwd,
    stdin: stdin === undefined ? "ignore" : new Blob([stdin]),
    stdout: "pipe",
    stderr: "pipe",
    env: { ...globalThis.process.env, NO_COLOR: "1" },
  });
  const timer = setTimeout(() => process.kill(), timeoutMs);
  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(process.stdout).text(),
      new Response(process.stderr).text(),
      process.exited,
    ]);
    return { stdout, stderr, exitCode };
  } finally {
    clearTimeout(timer);
  }
}

function processError(runner: RunnerConfig, result: ProcessResult): Error {
  const detail = result.stderr.trim() || result.stdout.trim() || "no diagnostic output";
  return new Error(`${runner.id} exited with ${result.exitCode}: ${detail}`);
}

export function extractOpenAICompatibleText(payload: unknown): string {
  if (!payload || typeof payload !== "object") throw new Error("REST response is not an object");
  const value = payload as Record<string, any>;
  if (typeof value.output_text === "string" && value.output_text.trim()) return value.output_text;

  const content = value.choices?.[0]?.message?.content;
  if (typeof content === "string" && content.trim()) return content;
  if (Array.isArray(content)) {
    const text = content
      .map((part: any) => (typeof part === "string" ? part : part?.text))
      .filter((part: unknown): part is string => typeof part === "string")
      .join("");
    if (text.trim()) return text;
  }
  throw new Error("REST response did not contain choices[0].message.content or output_text");
}

// gcloud のアクセストークンは1時間で失効するので、50分でコマンドを再実行する
const TOKEN_TTL_MS = 50 * 60 * 1000;
const tokenCache = new Map<string, { token: Promise<string>; expiresAt: number }>();

async function runTokenCommand(command: string): Promise<string> {
  const proc = Bun.spawn(["sh", "-c", command], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  const token = stdout.trim();
  if (exitCode !== 0 || !token) {
    throw new Error(`api_key_command failed (${exitCode}): ${stderr.trim() || "empty output"}`);
  }
  return token;
}

function commandToken(command: string): Promise<string> {
  const cached = tokenCache.get(command);
  if (cached && cached.expiresAt > Date.now()) return cached.token;
  const token = runTokenCommand(command);
  tokenCache.set(command, { token, expiresAt: Date.now() + TOKEN_TTL_MS });
  token.catch(() => tokenCache.delete(command));
  return token;
}

async function runRest(runner: RunnerConfig, prompt: string, timeoutMs: number): Promise<string> {
  if (!runner.endpoint) throw new Error(`${runner.id}: endpoint is not configured`);
  const apiKey = runner.api_key_command
    ? await commandToken(runner.api_key_command)
    : runner.api_key_env
      ? process.env[runner.api_key_env]
      : undefined;
  if (runner.api_key_env && !apiKey) {
    throw new Error(`${runner.id}: environment variable ${runner.api_key_env} is not set`);
  }

  const headers = new Headers({ "content-type": "application/json" });
  if (apiKey) headers.set("authorization", `Bearer ${apiKey}`);
  const response = await fetch(runner.endpoint, {
    method: "POST",
    headers,
    body: JSON.stringify({
      model: runner.request_model ?? runner.model,
      reasoning_effort: runner.reasoning_effort,
      messages: [{ role: "user", content: prompt }],
      ...(runner.provider
        ? { provider: { only: [runner.provider], allow_fallbacks: false } }
        : {}),
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const body = await response.text();
  if (!response.ok) throw new Error(`${runner.id}: REST ${response.status}: ${truncate(body)}`);
  let payload: unknown;
  try {
    payload = JSON.parse(body);
    return extractOpenAICompatibleText(payload);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const finishReason = (payload as any)?.choices?.[0]?.finish_reason;
    const detail = [
      `REST ${response.status}`,
      ...(finishReason !== undefined ? [`finish_reason=${finishReason}`] : []),
    ].join(", ");
    throw new Error(`${runner.id}: ${message} (${detail})\nresponse: ${truncate(body)}`);
  }
}

const MAX_ERROR_BODY_CHARS = 4000;

function truncate(text: string): string {
  return text.length > MAX_ERROR_BODY_CHARS
    ? `${text.slice(0, MAX_ERROR_BODY_CHARS)}… (${text.length} chars total)`
    : text;
}

export async function invokeRunner(
  runner: RunnerConfig,
  prompt: string,
  workspaceRoot: string,
): Promise<string> {
  const timeoutMs = (runner.timeout_seconds ?? 600) * 1000;
  if (runner.adapter === "openai-compatible") return (await runRest(runner, prompt, timeoutMs)).trim();
  if (runner.adapter === "codex-api") {
    // ChatGPT サブスクリプションのトークンで Responses API を直接呼ぶ（LLM as Judge と同じ経路）
    try {
      const { text } = await callCodex({
        model: runner.request_model ?? runner.model,
        reasoningEffort: runner.reasoning_effort,
        instructions: "",
        input: prompt,
        timeoutMs,
      });
      return text.trim();
    } catch (error) {
      throw new Error(`${runner.id}: ${error instanceof Error ? error.message : error}`);
    }
  }

  const workspace = await mkdtemp(join(workspaceRoot, `${runner.adapter}-`));
  try {
    const result = await runProcess(
      [
        "claude",
        "--model",
        runner.model,
        "--effort",
        runner.reasoning_effort,
        "--print",
        "--tools",
        "",
        "--no-session-persistence",
        "--output-format",
        "text",
        prompt,
      ],
      workspace,
      timeoutMs,
    );
    if (result.exitCode !== 0) throw processError(runner, result);
    if (!result.stdout.trim()) throw new Error(`${runner.id}: Claude returned an empty response`);
    return result.stdout.trim();
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
}
