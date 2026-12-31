// 模型 JSON 阶段的通用重试与产物留存。
// 中间阶段和最终成文一样会拿到截断的 JSON，因此每次尝试的响应、重试提示词和错误都要落盘，
// 让 CI 产物能直接指认是哪一阶段、第几次尝试失败的。
import fs from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { ensureDir, envPositiveInt, sleep, writeStderr } from "./blog_common.ts";
import {
  type AiCallResult,
  AiOutputError,
  callBlogAiWithFailover,
  DEFAULT_MAX_TOKENS,
  envAiConfig,
  envFallbackAiConfig,
  envMaxTokens,
} from "./blog_ai_client.ts";

export function writeAiArtifact(artifactsDir: string, task: string, name: string, content: string): string {
  if (!artifactsDir) return "";
  ensureDir(artifactsDir);
  const file = path.join(artifactsDir, `${task}-${name}`);
  fs.writeFileSync(file, `${content.trim()}\n`, "utf8");
  return file;
}

export async function callAi(
  prompt: string,
  model: string,
  jsonMode = false,
  limits?: { maxRequests: number; maxTokens?: number; geminiThinkingLevel?: "low" }
): Promise<AiCallResult> {
  const result = await callBlogAiWithFailover({
    prompt,
    primaryConfig: envAiConfig(),
    fallbackConfig: envFallbackAiConfig(),
    jsonMode,
    ...limits,
  });
  if (result.usedFallback) {
    writeStderr(
      `WARN: primary AI request failed; using fallback model ${result.config.model} via ${result.config.baseUrl}${result.primaryError ? ` | primary failure: ${result.primaryError}` : ""}`
    );
  }
  return result;
}

export function retryAttempts(): number {
  return envPositiveInt("AI_RETRY_ATTEMPTS", 3);
}

// jitterMs：同一批条目并发提交时，固定退避会让所有重试撞在同一毫秒上；抖动把它们摊开。
export function retryDelayMs(attempt: number, jitterMs = 0): number {
  const raw = Number(process.env.AI_RETRY_DELAY_MS || "10000");
  const base = Number.isFinite(raw) && raw >= 0 ? raw : 10_000;
  const delay = attempt <= 1 ? 0 : base * (attempt - 1);
  return delay > 0 && jitterMs > 0 ? delay + Math.floor(Math.random() * jitterMs) : delay;
}

export type JsonStageOptions<T> = {
  task: string;
  stage: string;
  artifactPrefix: string;
  prompt: string;
  model: string;
  artifactsDir: string;
  parse: (content: string, previous?: NoInfer<T>) => T;
  /** 批量任务可只补发未通过的条目。parse 合并上轮结果，缓存始终按原请求校验和写入整批。 */
  partial?: {
    retry: (value: T) => { prompt: string; reason: string; maxTokens?: number } | undefined;
    serialize: (value: T) => string;
  };
  /** 逐条目并发调用时给一个上界，避开同批重试的惊群。 */
  jitterMs?: number;
  maxTokens?: number;
  geminiThinkingLevel?: "low";
  /** 不给就抛错；给了则由它把「重试用尽」翻译成一个可继续处理的值（Reddit 逐帖降级）。 */
  onExhausted?: (message: string, previous?: NoInfer<T>) => T;
};

export async function generateJsonStageWithRetries<T>({
  task,
  stage,
  artifactPrefix,
  prompt,
  model,
  artifactsDir,
  parse,
  partial,
  jitterMs = 0,
  maxTokens,
  geminiThinkingLevel,
  onExhausted,
}: JsonStageOptions<T>): Promise<T> {
  const attempts = Math.min(retryAttempts(), 2);
  // Reuse the existing stage parser and artifact writer: only validated responses are
  // cached. Substack's translation cache has a different article contract; no new
  // cache dependency is needed for these small, immutable JSON responses.
  const cacheDir = process.env.AI_SUCCESS_CACHE_DIR?.trim();
  const primary = envAiConfig();
  const fallback = envFallbackAiConfig();
  const cacheKey = createHash("sha256")
    .update(
      JSON.stringify([
        2,
        primary.revision,
        task,
        primary.baseUrl,
        primary.model,
        primary.apiStyle,
        fallback.baseUrl,
        fallback.model,
        fallback.apiStyle,
        prompt,
        ...(geminiThinkingLevel ? [geminiThinkingLevel] : []),
      ])
    )
    .digest("hex");
  const cacheFile = cacheDir ? path.join(cacheDir, `${cacheKey}.json`) : "";
  if (cacheFile && fs.existsSync(cacheFile)) {
    try {
      const content = fs.readFileSync(cacheFile, "utf8");
      const value = parse(content);
      const incomplete = partial?.retry(value);
      if (incomplete) throw new Error(incomplete.reason);
      writeAiArtifact(artifactsDir, task, `${artifactPrefix}-response-cached.json`, content);
      writeStderr(`[ai-cache] ${stage}: reused validated response`);
      return value;
    } catch (error) {
      writeStderr(`WARN: [ai-cache] ${stage}: cached response rejected: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  let lastError = "";
  let attemptPrompt = prompt;
  let previous: T | undefined;
  const ceiling = envMaxTokens();
  let attemptMaxTokens = maxTokens === undefined || ceiling === null ? undefined : Math.min(maxTokens, ceiling);
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    await sleep(retryDelayMs(attempt, jitterMs));
    if (attempt > 1) writeAiArtifact(artifactsDir, task, `${artifactPrefix}-retry-prompt-attempt-${attempt}.md`, attemptPrompt);
    let content: string;
    let finishReason: string | undefined;
    try {
      ({ content, finishReason } = await callAi(attemptPrompt, model, true, {
        maxRequests: attempt === 1 ? 2 : 1,
        maxTokens: attemptMaxTokens,
        geminiThinkingLevel,
      }));
    } catch (error) {
      if (!(error instanceof AiOutputError)) {
        const message = error instanceof Error ? error.message : String(error);
        writeAiArtifact(artifactsDir, task, `${artifactPrefix}-error-attempt-${attempt}.txt`, message);
        if (onExhausted) return onExhausted(message, previous);
        throw error;
      }
      // Some gateways wrap a valid object in prose. The stage parser still validates the full contract.
      content = error.responseText || "";
      finishReason = error.finishReason;
    }
    try {
      writeAiArtifact(artifactsDir, task, `${artifactPrefix}-response-attempt-${attempt}.json`, content);
      if (finishReason === "length" && attemptMaxTokens !== undefined) {
        throw new Error(`AI response reached the output limit of ${attemptMaxTokens} tokens (finishReason=length)`);
      }
      const value = parse(content, previous);
      const incomplete = partial?.retry(value);
      if (incomplete) {
        previous = value;
        attemptPrompt = incomplete.prompt;
        if (incomplete.maxTokens && attemptMaxTokens !== undefined) attemptMaxTokens = Math.min(attemptMaxTokens, incomplete.maxTokens);
        throw new Error(incomplete.reason);
      }
      if (cacheFile) {
        try {
          const temporary = writeAiArtifact(path.dirname(cacheFile), cacheKey, `${randomUUID()}.tmp`, partial ? partial.serialize(value) : content);
          fs.renameSync(temporary, cacheFile);
        } catch (error) {
          writeStderr(`WARN: [ai-cache] ${stage}: could not save response: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      return value;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
      writeAiArtifact(artifactsDir, task, `${artifactPrefix}-error-attempt-${attempt}.txt`, lastError);
      if (attempt < attempts) {
        if (finishReason === "length" && attemptMaxTokens !== undefined && ceiling !== null && attemptMaxTokens < Math.min(ceiling, DEFAULT_MAX_TOKENS)) {
          attemptMaxTokens = Math.min(attemptMaxTokens * 2, ceiling, DEFAULT_MAX_TOKENS);
          writeStderr(`WARN: ${stage} attempt ${attempt}/${attempts} reached the output limit; retrying with ${attemptMaxTokens} tokens`);
          continue;
        }
        attemptPrompt = `${attemptPrompt.trim()}\n\n---\n\n上一轮 ${stage} 输出无法通过 JSON 解析或质量校验，原因：${lastError}\n请重新返回完整、合法且字段齐全的 JSON 对象，不要输出解释或代码围栏。`;
        writeStderr(`WARN: ${stage} attempt ${attempt}/${attempts} failed; retrying with JSON validation feedback: ${lastError}`);
      }
    }
  }
  const message = `${stage} failed after ${attempts} attempts: ${lastError}`;
  if (onExhausted) return onExhausted(message, previous);
  throw new Error(message);
}
