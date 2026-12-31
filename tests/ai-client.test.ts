import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { APICallError } from "ai";

import { callBlogAiWithFailover, envAiConfig } from "../scripts/blog_ai_client.ts";
import { fetchAiSnapshot, runtimeSnapshot, loadRuntimeCredentials } from "../scripts/ai_runtime_config.ts";
import { generateJsonStageWithRetries } from "../scripts/ai_json_stage.ts";
import { selectRedditLifeCards } from "../scripts/reddit_life_video_cards.ts";
import { translateRedditTitles } from "../scripts/reddit_titles.ts";
import { tempDir, withMocks } from "./helpers/mocks.ts";

const CHAT_OK = JSON.stringify({ choices: [{ index: 0, message: { content: "## 标题\n\n" + "有效正文".repeat(80) } }] });
const JSON_HEADERS = { "Content-Type": "application/json" };

function configJson(model = "test-model", baseUrl = "https://api.example.com/v1", fallback = true, revision = 1) {
  return JSON.stringify({
    revision,
    config: {
      providers: {
        primary: { baseUrl, protocol: "chat", credential: "AI_API_KEY" },
        backup: { baseUrl: "https://fallback.example.com/v1", protocol: "chat", credential: "AI_FALLBACK_API_KEY" },
      },
      bindings: { blog: { primary: { provider: "primary", model }, fallback: fallback ? { provider: "backup", model: "fallback-model" } : null } },
    },
  });
}

test("AI client fails over to the fallback provider only when the primary is exhausted", async () => {
  // Failover path: primary 503s, fallback answers.
  const failoverCalls: string[] = [];
  const result = await withMocks(
    {
      // AI_PRIMARY_RETRY_ATTEMPTS=1 isolates failover from the transient-retry path.
      env: { AI_PRIMARY_RETRY_ATTEMPTS: "1", AI_FALLBACK_ENABLED: "true" },
      fetch: async (input, init) => {
        failoverCalls.push(String(input));
        const body = JSON.parse(String(init?.body || "{}")) as { model?: string };
        if (body.model === "primary-model") {
          return new Response(JSON.stringify({ error: { message: "upstream overloaded" } }), { status: 503 });
        }
        return new Response(CHAT_OK, { status: 200, headers: JSON_HEADERS });
      },
    },
    () =>
      callBlogAiWithFailover({
        prompt: "hello",
        primaryConfig: { apiKey: "primary-key", baseUrl: "https://primary.example.com/v1", model: "primary-model" },
        fallbackConfig: { apiKey: "fallback-key", baseUrl: "https://api.deepseek.com", model: "deepseek-v4-flash" },
        timeoutMs: 25,
      })
  );
  assert.equal(result.usedFallback, true);
  assert.equal(result.config.model, "deepseek-v4-flash");
  assert.equal(result.config.baseUrl, "https://api.deepseek.com");
  assert.match(result.content, /^## 标题/);
  assert.deepEqual(failoverCalls, ["https://primary.example.com/v1/chat/completions", "https://api.deepseek.com/chat/completions"]);

  // Fallback explicitly disabled: the run fails instead of silently degrading to a weaker model.
  const disabledCalls: string[] = [];
  await withMocks(
    {
      env: { AI_PRIMARY_RETRY_ATTEMPTS: "1", AI_FALLBACK_ENABLED: undefined },
      fetch: async input => {
        disabledCalls.push(String(input));
        return new Response(JSON.stringify({ error: { message: "upstream overloaded" } }), { status: 503 });
      },
    },
    () =>
      assert.rejects(
        () =>
          callBlogAiWithFailover({
            prompt: "hello",
            fallbackEnabled: false,
            primaryConfig: { apiKey: "primary-key", baseUrl: "https://primary.example.com/v1", model: "primary-model", apiStyle: "chat" },
            fallbackConfig: { apiKey: "fallback-key", baseUrl: "https://api.deepseek.com", model: "deepseek-v4-flash", apiStyle: "chat" },
          }),
        /AI provider HTTP 503/
      )
  );
  assert.deepEqual(disabledCalls, ["https://primary.example.com/v1/chat/completions"]);

  // A dropped connection is retried on the primary rather than handed to the fallback.
  const retryCalls: string[] = [];
  const retried = await withMocks(
    {
      env: { AI_PRIMARY_RETRY_DELAY_MS: "1" },
      fetch: async input => {
        retryCalls.push(String(input));
        if (retryCalls.length === 1) throw new TypeError("fetch failed");
        return new Response(CHAT_OK, { status: 200, headers: JSON_HEADERS });
      },
    },
    () =>
      callBlogAiWithFailover({
        prompt: "hello",
        primaryConfig: { apiKey: "primary-key", baseUrl: "https://primary.example.com/v1", model: "primary-model", apiStyle: "chat" },
        fallbackConfig: { apiKey: "fallback-key", baseUrl: "https://api.deepseek.com", model: "deepseek-v4-flash", apiStyle: "chat" },
      })
  );
  assert.equal(retried.usedFallback, false);
  assert.equal(retried.config.model, "primary-model");
  assert.deepEqual(retryCalls, ["https://primary.example.com/v1/chat/completions", "https://primary.example.com/v1/chat/completions"]);

  // 2026-08-19: 握手超时被 provider 包成没有状态码的 APICallError，曾被当成永久错误直接落到 fallback。
  const timeoutCalls: string[] = [];
  const recovered = await withMocks(
    {
      env: { AI_PRIMARY_RETRY_DELAY_MS: "1" },
      fetch: async input => {
        timeoutCalls.push(String(input));
        if (timeoutCalls.length === 1) {
          throw new APICallError({
            message: "Cannot connect to API: Headers Timeout Error",
            url: String(input),
            requestBodyValues: {},
            isRetryable: true,
          });
        }
        return new Response(CHAT_OK, { status: 200, headers: JSON_HEADERS });
      },
    },
    () =>
      callBlogAiWithFailover({
        prompt: "hello",
        primaryConfig: { apiKey: "primary-key", baseUrl: "https://primary.example.com/v1", model: "primary-model", apiStyle: "chat" },
        fallbackConfig: { apiKey: "fallback-key", baseUrl: "https://api.deepseek.com", model: "deepseek-v4-flash", apiStyle: "chat" },
      })
  );
  assert.equal(recovered.usedFallback, false);
  assert.deepEqual(timeoutCalls, ["https://primary.example.com/v1/chat/completions", "https://primary.example.com/v1/chat/completions"]);
});

test("AI client sends Gemini through its native provider and fails over to OpenAI Chat", async () => {
  const calls: Array<{ url: string; headers: HeadersInit | undefined }> = [];
  const result = await withMocks(
    {
      env: { AI_PRIMARY_RETRY_ATTEMPTS: "1", AI_FALLBACK_ENABLED: "true" },
      fetch: async (input, init) => {
        calls.push({ url: String(input), headers: init?.headers });
        if (String(input).includes("rightapi.ai/gemini")) {
          return new Response(JSON.stringify({ error: { message: "provider overloaded" } }), { status: 503 });
        }
        return new Response(CHAT_OK, { status: 200, headers: JSON_HEADERS });
      },
    },
    () =>
      callBlogAiWithFailover({
        prompt: "hello",
        primaryConfig: { apiKey: "primary-key", baseUrl: "https://rightapi.ai/gemini", model: "gemini-3.8-flash", apiStyle: "gemini" },
        fallbackConfig: { apiKey: "fallback-key", baseUrl: "https://rightapi.ai/codex/v1", model: "gpt-5.6-luna", apiStyle: "chat" },
      })
  );

  assert.equal(result.usedFallback, true);
  assert.equal(result.config.model, "gpt-5.6-luna");
  assert.match(result.content, /^## 标题/);
  assert.deepEqual(
    calls.map(call => call.url),
    ["https://rightapi.ai/gemini/v1beta/models/gemini-3.8-flash:generateContent", "https://rightapi.ai/codex/v1/chat/completions"]
  );
  assert.equal(new Headers(calls[0].headers).get("x-goog-api-key"), "primary-key");
});

// 2026-10-24: New Yorker item 17 returned non-JSON with HTTP 200. Invalid
// output must regenerate on the primary even when a fallback is configured.
test("JSON generation stages regenerate invalid output on the primary and retain diagnostics", async () => {
  const artifactsDir = tempDir("json-stage");
  const requestBodies: Record<string, unknown>[] = [];
  const requestUrls: string[] = [];
  let calls = 0;
  const result = await withMocks(
    {
      env: {
        AI_API_KEY: "test-key",
        AI_CONFIG_JSON: configJson(),
        AI_MODEL: "test-model",
        AI_API_STYLE: "chat",
        AI_FALLBACK_ENABLED: "true",
        AI_FALLBACK_API_KEY: "fallback-key",
        AI_FALLBACK_BASE_URL: "https://fallback.example.com/v1",
        AI_FALLBACK_MODEL: "fallback-model",
        AI_FALLBACK_API_STYLE: "chat",
        AI_SUCCESS_CACHE_DIR: undefined,
        AI_RETRY_ATTEMPTS: "2",
        AI_RETRY_DELAY_MS: "0",
      },
      fetch: async (input, init) => {
        requestUrls.push(String(input));
        requestBodies.push(JSON.parse(String(init?.body || "{}")) as Record<string, unknown>);
        calls += 1;
        const content = calls === 1 ? '{"summary":"unterminated}' : '{"summary":"valid"}';
        return new Response(JSON.stringify({ choices: [{ index: 0, message: { content } }] }), { status: 200, headers: JSON_HEADERS });
      },
    },
    () =>
      generateJsonStageWithRetries({
        task: "tech-daily",
        stage: "tech-daily item 7 summary",
        artifactPrefix: "item-007-summary",
        prompt: "Return one JSON object.",
        model: "test-model",
        artifactsDir,
        parse: (content: string) => JSON.parse(content) as { summary: string },
      })
  );

  assert.deepEqual(result, { summary: "valid" });
  assert.equal(calls, 2);
  assert.deepEqual(requestUrls, ["https://api.example.com/v1/chat/completions", "https://api.example.com/v1/chat/completions"]);
  assert.deepEqual(
    requestBodies.map(body => body.response_format),
    [{ type: "json_object" }, { type: "json_object" }]
  );
  assert.match(String((requestBodies[1].messages as { content: string }[])[1].content), /无法通过 JSON 解析/);
  const artifact = (name: string) => fs.readFileSync(path.join(artifactsDir, `tech-daily-item-007-summary-${name}`), "utf8");
  assert.equal(artifact("response-attempt-1.json").trim(), '{"summary":"unterminated}');
  assert.equal(artifact("response-attempt-2.json").trim(), '{"summary":"valid"}');
  assert.match(artifact("error-attempt-1.txt"), /Unterminated string/);
  assert.match(artifact("retry-prompt-attempt-2.md"), /完整、合法且字段齐全/);
});

test("Reddit batches repair only invalid ranks and cache the complete, ordered result", async () => {
  const titles = ["first $&", "skip", "duplicate", "missing", "last"].map((title, i) => ({ rank: i + 6, title }));
  const request = () =>
    translateRedditTitles({
      task: "reddit-top20",
      titles,
      template: "{titles}",
      model: "test-model",
      artifactsDir: "",
      allowSkip: true,
    });
  const prompts: [number, string][][] = [];
  await withMocks(
    {
      env: {
        AI_API_KEY: "test-key",
        AI_CONFIG_JSON: configJson("test-model", undefined, false),
        AI_RETRY_ATTEMPTS: "2",
        AI_RETRY_DELAY_MS: "0",
        REDDIT_TITLE_BATCH_SIZE: undefined,
        AI_SUCCESS_CACHE_DIR: tempDir("title-cache"),
      },
      fetch: async (_, init) => {
        const prompt = JSON.parse(String(init?.body)).messages.at(-1).content;
        prompts.push(JSON.parse(prompt.split("\n")[0]));
        const items =
          prompts.length === 1
            ? [
                { rank: 10, title_zh: "末" },
                { rank: 7, skip: true },
                { rank: 6, title_zh: "首" },
                { rank: 8, title_zh: "甲" },
                { rank: 8, title_zh: "乙" },
                { rank: 23, title_zh: "越界" },
              ]
            : [
                { rank: 9, title_zh: "补" },
                { rank: 8, title_zh: "正" },
                { rank: 6, title_zh: "不得覆盖" },
              ];
        return Response.json({ choices: [{ index: 0, message: { content: JSON.stringify({ items }) } }] });
      },
    },
    async () => {
      const result = await request();
      assert.deepEqual(
        result.map(row => row.translation?.rank ?? null),
        [6, null, 8, 9, 10]
      );
      assert.equal(result[0].translation?.title_zh, "首");
      assert.equal(result[1].error, undefined);
      assert.deepEqual(await request(), result);
      assert.deepEqual(
        prompts.map(rows => rows.map(([rank]) => rank)),
        [
          [6, 7, 8, 9, 10],
          [8, 9],
        ]
      );
      assert.equal(prompts[0][0][1], titles[0].title);
    }
  );
});

test("a failed title repair keeps valid translations and does not cache an incomplete batch", async () => {
  const cache = tempDir("incomplete-title");
  const request = () =>
    translateRedditTitles({
      task: "reddit-trending",
      titles: [
        { rank: 1, title: "one" },
        { rank: 2, title: "two" },
      ],
      template: "{titles}",
      model: "test-model",
      artifactsDir: "",
      allowSkip: false,
    });
  let calls = 0;
  await withMocks(
    {
      env: {
        AI_API_KEY: "test-key",
        AI_CONFIG_JSON: configJson("test-model", undefined, false),
        AI_SUCCESS_CACHE_DIR: cache,
        AI_RETRY_ATTEMPTS: "2",
        AI_RETRY_DELAY_MS: "0",
        REDDIT_TITLE_BATCH_SIZE: undefined,
      },
      fetch: async () => {
        calls++;
        if (calls === 2) return new Response("rejected", { status: 400 });
        const items = [{ rank: 1, title_zh: "甲" }, calls === 1 ? { rank: 2, skip: true } : { rank: 2, title_zh: "乙" }];
        return Response.json({ choices: [{ index: 0, message: { content: JSON.stringify({ items }) } }] });
      },
    },
    async () => {
      const first = await request();
      assert.equal(first[0].translation?.rank, 1);
      assert.ok(first[1].error);
      assert.equal((await request())[1].translation?.rank, 2);
      assert.equal(calls, 3);
    }
  );
});

// Overlong cards used to trigger a second selection, dropping otherwise valid answers.
test("only invalid long cards are sent for correction and the fixed issue is reusable", async () => {
  const short = "短".repeat(100);
  const long = "长".repeat(101);
  const question = {
    index: 1,
    question: "题目",
    answers: [
      { index: 4, answer: short },
      { index: 7, answer: long },
    ],
  };
  const request = () => selectRedditLifeCards({ question, model: "test-model", artifactsDir: "", promptDir: path.resolve("prompts/blog") });
  const prompts: string[] = [];
  await withMocks(
    {
      env: {
        AI_API_KEY: "test-key",
        AI_CONFIG_JSON: configJson("test-model", undefined, false),
        AI_RETRY_DELAY_MS: "0",
        AI_RETRY_ATTEMPTS: "2",
        AI_SUCCESS_CACHE_DIR: tempDir("cards-repair"),
      },
      fetch: async (_, init) => {
        prompts.push(JSON.parse(String(init?.body)).messages.at(-1).content);
        const content =
          prompts.length === 1
            ? { issues: [{ questionIndex: 1, title: "标题", cards: [{ sourceIndex: 7, body: long }, { sourceIndex: 4 }] }] }
            : { cards: [{ id: 1, sourceIndex: 4, body: "压缩" }] };
        return Response.json({ choices: [{ index: 0, message: { content: JSON.stringify(content) } }] });
      },
    },
    async () => {
      const result = await request();
      assert.ok(prompts[1].includes(long) && !prompts[1].includes(short));
      assert.deepEqual(
        result.cards.map(card => [card.sourceIndex, card.verbatim]),
        [
          [7, false],
          [4, true],
        ]
      );
      assert.deepEqual(await request(), result);
      assert.equal(prompts.length, 2);
    }
  );
});

// Gemini spent the entire 2026-12-15 Reddit card response budget on reasoning, leaving no JSON to parse.
test("a token-limited Gemini JSON stage retries with more output tokens", async () => {
  const requests: Array<{ maxOutputTokens: number; thinkingConfig: { thinkingLevel: string } }> = [];
  const model = "gemini-4-hydrogen";
  const result = await withMocks(
    {
      env: {
        AI_API_KEY: "test-key",
        AI_CONFIG_SCOPE: "reddit",
        AI_CONFIG_JSON: JSON.stringify({
          revision: 1,
          config: {
            providers: { primary: { baseUrl: "https://generativelanguage.googleapis.com/v1beta", protocol: "gemini", credential: "AI_API_KEY" } },
            bindings: { reddit: { primary: { provider: "primary", model }, fallback: null } },
          },
        }),
        AI_RETRY_ATTEMPTS: "2",
        AI_RETRY_DELAY_MS: "0",
        AI_SUCCESS_CACHE_DIR: undefined,
      },
      fetch: async (_input, init) => {
        requests.push(JSON.parse(String(init?.body)).generationConfig);
        const exhausted = requests.length === 1;
        return Response.json({
          candidates: [{ content: { role: "model", parts: exhausted ? [] : [{ text: '{"ok":true}' }] }, finishReason: exhausted ? "MAX_TOKENS" : "STOP" }],
        });
      },
    },
    () =>
      generateJsonStageWithRetries({
        task: "reddit-life-cards",
        stage: "Reddit life cards",
        artifactPrefix: "cards",
        prompt: "Return one JSON object.",
        model,
        artifactsDir: "",
        maxTokens: 4_096,
        geminiThinkingLevel: "low",
        parse: (content: string) => JSON.parse(content) as { ok: boolean },
      })
  );

  assert.equal(result.ok, true);
  assert.deepEqual(
    requests.map(request => request.maxOutputTokens),
    [4_096, 8_192]
  );
  assert.ok(requests.every(request => request.thinkingConfig.thinkingLevel.toLowerCase() === "low"));
});

test("JSON stage resumes validated successes, excludes failures and invalidates changed prompts", async () => {
  const cacheDir = tempDir("ai-success-cache");
  let calls = 0;
  await withMocks(
    {
      env: {
        AI_API_KEY: "test-key",
        AI_CONFIG_JSON: configJson("test-model", "https://api.example.com/v1", false),
        AI_API_STYLE: "chat",
        AI_FALLBACK_ENABLED: "false",
        AI_RETRY_ATTEMPTS: "1",
        AI_SUCCESS_CACHE_DIR: cacheDir,
      },
      fetch: async () => {
        calls += 1;
        const content = calls === 1 ? "invalid JSON" : JSON.stringify({ answer: calls });
        return new Response(JSON.stringify({ choices: [{ index: 0, message: { content } }] }), { headers: JSON_HEADERS });
      },
    },
    async () => {
      const options = {
        task: "reddit-life",
        stage: "refresh",
        artifactPrefix: "refresh",
        prompt: "original evidence",
        model: "test-model",
        artifactsDir: "",
        parse: (content: string) => JSON.parse(content) as { answer: number },
      };
      await assert.rejects(() => generateJsonStageWithRetries(options), /failed after 1 attempts/);
      assert.deepEqual(fs.readdirSync(cacheDir), []);
      const accepted = await generateJsonStageWithRetries(options);
      assert.equal(accepted.answer, 2);
      // A later upload/report may fail; the next invocation must reuse the paid result.
      assert.deepEqual(await generateJsonStageWithRetries(options), accepted);
      assert.equal(calls, 2);
      assert.equal((await generateJsonStageWithRetries({ ...options, prompt: "new evidence" })).answer, 3);
      const rejectedCache = {
        ...options,
        parse: () => {
          throw new Error("new validation rule");
        },
      };
      await assert.rejects(() => generateJsonStageWithRetries(rejectedCache), /new validation rule/);
      assert.equal(calls, 4);
    }
  );
});

// Exhausting the JSON retry budget must fail the task, even with fallback enabled.
test("JSON stage fails after repeated invalid output without invoking the fallback", async () => {
  const artifactsDir = tempDir("json-failover");
  const calls: string[] = [];
  await withMocks(
    {
      env: {
        AI_API_KEY: "primary-key",
        AI_CONFIG_JSON: configJson("primary-model", "https://primary.example.com/v1"),
        AI_API_STYLE: "chat",
        AI_FALLBACK_API_KEY: "fallback-key",
        AI_FALLBACK_BASE_URL: "https://fallback.example.com/v1",
        AI_FALLBACK_MODEL: "fallback-model",
        AI_FALLBACK_API_STYLE: "chat",
        AI_FALLBACK_ENABLED: "true",
        AI_PRIMARY_RETRY_ATTEMPTS: "3",
        AI_RETRY_ATTEMPTS: "3",
        AI_RETRY_DELAY_MS: "0",
        AI_SUCCESS_CACHE_DIR: undefined,
      },
      fetch: async input => {
        calls.push(String(input));
        const content = String(input).includes("primary.example.com") ? "The prompt could not be submitted." : '{"summary":"完整的中文摘要"}';
        return new Response(JSON.stringify({ choices: [{ index: 0, message: { content } }] }), { headers: JSON_HEADERS });
      },
    },
    async () => {
      const options = {
        task: "new-yorker-weekly",
        stage: "New Yorker item 17",
        artifactPrefix: "item-17-summary",
        prompt: "Summarize the article as JSON.",
        model: "primary-model",
        artifactsDir,
        parse: (content: string) => {
          const value = JSON.parse(content) as { summary?: string };
          if (!value.summary) throw new Error("summary required");
          return value;
        },
      };
      await assert.rejects(() => generateJsonStageWithRetries(options), /failed after 2 attempts/);
      assert.deepEqual(calls, ["https://primary.example.com/v1/chat/completions", "https://primary.example.com/v1/chat/completions"]);
      assert.match(fs.readFileSync(path.join(artifactsDir, "new-yorker-weekly-item-17-summary-response-attempt-1.json"), "utf8"), /The prompt/);
    }
  );
});

test("central snapshot wins over legacy variables and refuses missing or mismatched configuration", async () => {
  await withMocks(
    {
      env: {
        AI_CONFIG_JSON: configJson("admin-model", undefined, false, 7),
        AI_CONFIG_REVISION: "7",
        AI_API_KEY: "runtime-key",
        AI_MODEL: "old-model",
        AI_BASE_URL: "https://old.invalid",
      },
    },
    async () => {
      assert.equal(envAiConfig().model, "admin-model");
      assert.equal(envAiConfig().revision, 7);
      assert.ok(!JSON.stringify(runtimeSnapshot()).includes("runtime-key"));
      process.env.AI_CONFIG_REVISION = "8";
      assert.throws(() => envAiConfig(), /revision mismatch/);
      delete process.env.AI_CONFIG_JSON;
      assert.throws(() => envAiConfig(), /Central AI configuration is required/);
    }
  );
});

test("configuration service failures never fall back to local defaults", async () => {
  await withMocks(
    { env: { SPARKHUB_DASHBOARD_TOKEN: "test-token", AI_CONFIG_REVISION: "7" }, fetch: async () => new Response("Unauthorized", { status: 401 }) },
    async () => {
      await assert.rejects(fetchAiSnapshot, /401/);
    }
  );
});

test("managed keys are pinned, private, and never fall back to a task's legacy key", async () => {
  const ref = "managed:11111111-1111-4111-8111-111111111111";
  const config = JSON.parse(configJson("saved-model", undefined, false, 9));
  config.config.providers.primary.credential = ref;
  await withMocks(
    {
      env: {
        AI_CONFIG_JSON: JSON.stringify(config),
        AI_CONFIG_REVISION: "9",
        AI_API_KEY: "wrong-legacy-key",
        AI_RUNTIME_CREDENTIALS_JSON: "",
        SPARKHUB_DASHBOARD_TOKEN: "test-token",
      },
      fetch: async (input, init) => {
        assert.match(String(input), /\/runtime\/credentials$/);
        assert.deepEqual(JSON.parse(String(init?.body)), { revision: 9, scopes: ["blog"] });
        return new Response(JSON.stringify({ success: true, data: { revision: 9, credentials: { [ref]: "saved-runtime-key" } } }));
      },
    },
    async () => {
      assert.throws(() => envAiConfig(), /Saved model keys are missing/);
      await loadRuntimeCredentials(runtimeSnapshot());
      assert.equal(envAiConfig().apiKey, "saved-runtime-key");
      assert.ok(!JSON.stringify(runtimeSnapshot()).includes("saved-runtime-key"));
      process.env.AI_RUNTIME_CREDENTIALS_JSON = JSON.stringify({ revision: 8, credentials: { [ref]: "stale-key" } });
      assert.throws(() => envAiConfig(), /Saved model keys are missing/);
      process.env.AI_RUNTIME_CREDENTIALS_JSON = '{"secret":"never-print-this-key"';
      assert.throws(
        () => envAiConfig(),
        error => error instanceof Error && !error.message.includes("never-print-this-key")
      );
    }
  );
});
