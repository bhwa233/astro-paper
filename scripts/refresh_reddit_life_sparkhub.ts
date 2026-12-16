// 给 SparkHub 素材池里待用的问题重抓一次评论，补充回答。
//
// 初次只入库题目元数据。每天入库之后、视频选卡领题之前，先让 SparkHub 开一次刷新任务：
// 人工请求之外，只自动选择从未成功刷新的待用帖；已经生成好的素材不会按天过期。
// 这里深抓评论、用上游 life 栏目同一份提示词（reddit-item-summary，numbered 口径）重写回答，逐帖回报。
// 回报中文标题与正式回答；帖子在这期间被领走、或卡片已经发出去的，SparkHub 拒收、不改正文。
// 已有卡片但还没发出去的帖子，SparkHub 换回答的同时撤下卡片，排在后面的卡片批次当天按新回答重新出卡。
//
// SparkHub 接受（ok）之后不直接改博客文章。下一步的生成脚本从 SparkHub 读取这批刷新后的正文，
// 一次性生成 upstream-life.md 与 Astro Paper 文章，保证两个产物来自同一份内容。
//
// 单帖失败（帖子被删或锁、没有顶层评论、模型判定排除主题、重试后仍不合格）只回报 error，旧回答不动，
// 下次运行会再挑到它。逐帖回报并写交接文件，超时也保留已成功的结果供评分继续。
import path from "node:path";
import { writeJson } from "./committed_handoff.ts";
import { dateStringInTimeZone, envPositiveInt, mapWithConcurrency, parseArgs, repoRoot, stringArg, writeStderr, writeStdout } from "./blog_common.ts";
import { readPromptTemplate } from "./ai_blog_writer.ts";
import { generateJsonStageWithRetries } from "./ai_json_stage.ts";
import { envAiConfig } from "./blog_ai_client.ts";
import { type RedditEvidenceComment, type RedditPostEvidence, REDDIT_TRENDING_MAX_DETAIL_POSTS, fetchRedditPostDetail } from "./reddit_trending_api.ts";
import { parseRedditItemOutcome, redditCategoryByKey } from "./reddit_top20_compose.ts";
import { loadRedditLifeConfig } from "./reddit_life_config.ts";
import { finishRedditLifeRefreshRun, reportRedditLifeRefreshItem, sparkhubEndpoint, startRedditLifeRefreshRun } from "./sparkhub_client.ts";

const LABEL = "[reddit-life-refresh]";
const SOURCE_TIME_ZONE = "America/Los_Angeles";
const PROMPT_NAME = "reddit-item-summary";
const REDDIT_PROMPT_FRAGMENTS = { reddit_translation_rules: "_reddit-translation-rules" };
// 每帖单独一次模型调用，提示词里的排名固定为 1。
const PROMPT_RANK = 1;

type Outcome = { title: string; content: string } | { error: string };

/**
 * 把单帖深抓证据拼成 reddit-top20 v7 source block 的形状，这样上游的 reddit-item-summary 提示词不用改就能读。
 * 行格式与来源服务 app/reddit.py 渲染 v7 块的写法一致（没有栏目行：这里只有一个栏目）。
 */
export function redditLifeEvidenceBlock(post: RedditPostEvidence): string {
  const repliesByParent = new Map<string, RedditEvidenceComment[]>();
  for (const reply of post.replies) {
    if (!reply.parentId) continue;
    repliesByParent.set(reply.parentId, [...(repliesByParent.get(reply.parentId) ?? []), reply]);
  }
  const lines = [
    `${PROMPT_RANK}. [r/${post.subreddit}] ${post.title}`,
    `- 评论数：${post.numComments ?? "未知"}`,
    `- 来源：r/${post.subreddit}`,
    `- 发布时间：${post.publishedAt}`,
    `- 帖子链接：https://www.reddit.com${post.permalink}`,
    `- 正文类型：${post.body ? "作者正文" : "无正文"}`,
    `- 正文截断：${post.bodyTruncated ? "是" : "否"}`,
    `- 正文：${post.body || "（无正文）"}`,
    `- 顶层回答（共 ${post.topComments.length} 条）：`,
    "",
  ];
  post.topComments.forEach((comment, index) => {
    lines.push(`  ${index + 1}. ${comment.text}`);
    for (const reply of repliesByParent.get(comment.id) ?? []) lines.push(`    - 回复：${reply.text}`);
  });
  lines.push(`- 高赞直接回复：共 ${post.replies.length} 条，已附在对应顶层评论下。`);
  return lines.join("\n");
}

/**
 * 与上游文章同一编号口径：每条回答一段，列表标记转义成 `N\.`，素材池和下游解析都按这个数。
 * 字面量 `\n` 的还原与「几条挤一行」的拦截在 parseRedditItemSummary 里，和上游共用。
 */
export function redditLifeRefreshedContent(summary: string): string {
  return summary
    .split(/\n+(?=\d+\\?\.\s)/)
    .map(item => item.trim().replace(/^(\d+)\.\s/, "$1\\. "))
    .filter(Boolean)
    .join("\n\n");
}

async function rewrite(post: RedditPostEvidence, template: string, date: string, model: string, artifactsDir: string): Promise<Outcome> {
  const category = redditCategoryByKey("life");
  if (category.mode !== "summary") throw new Error("Reddit life category must be a summary category");
  const prompt = template.replaceAll("{date}", date).replaceAll("{rank}", String(PROMPT_RANK)).replaceAll("{post_text}", redditLifeEvidenceBlock(post));
  const outcome = await generateJsonStageWithRetries<Outcome>({
    task: "reddit-life-refresh",
    stage: `Reddit life refresh ${post.postId}`,
    artifactPrefix: post.postId,
    prompt,
    model,
    artifactsDir,
    jitterMs: 1_000,
    maxTokens: 12_000,
    geminiThinkingLevel: "low",
    parse: raw => {
      const item = parseRedditItemOutcome(raw, PROMPT_RANK, category.summaryMinChars, category.summaryFormat);
      if (!item) return { error: "Model excluded this post by topic" };
      const content = redditLifeRefreshedContent(item.summary);
      if (!/^\d+\\\.\s/m.test(content)) throw new Error("Rewritten replies have no numbered items");
      return { title: item.title_zh, content };
    },
    onExhausted: error => ({ error }),
  });
  return outcome;
}

async function refreshItem(
  evidence: RedditPostEvidence | undefined,
  context: { template: string; date: string; model: string; artifactsDir: string }
): Promise<Outcome> {
  if (!evidence) return { error: "Missing from the fetch result" };
  if (evidence.status !== "ok") return { error: `Reddit post ${evidence.status}${evidence.errorCode ? ` (${evidence.errorCode})` : ""}` };
  if (!evidence.topComments.length) return { error: "No top-level comments" };
  return rewrite(evidence, context.template, context.date, context.model, context.artifactsDir);
}

function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let index = 0; index < items.length; index += size) out.push(items.slice(index, index + size));
  return out;
}

function githubRun(): { github_run_id: string | null; github_run_url: string | null } {
  const id = process.env.GITHUB_RUN_ID?.trim() || null;
  const server = process.env.GITHUB_SERVER_URL?.trim();
  const repository = process.env.GITHUB_REPOSITORY?.trim();
  return { github_run_id: id, github_run_url: id && server && repository ? `${server}/${repository}/actions/runs/${id}` : null };
}

async function main(): Promise<void> {
  const args = parseArgs();
  const date = stringArg(args, "date") || dateStringInTimeZone(new Date(), SOURCE_TIME_ZONE);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error(`invalid --date: ${date}`);
  const model = envAiConfig().model;
  const artifactsDir = stringArg(args, "artifacts-dir");
  if (!sparkhubEndpoint()) throw new Error("SPARKHUB_API_URL and SPARKHUB_DASHBOARD_TOKEN are required");

  const rawIds = stringArg(args, "post-ids");
  const resultFile = stringArg(args, "result-file");
  const requestedIds = rawIds ? [...new Set(rawIds.split(",").map(value => Number(value.trim())))] : undefined;
  if (requestedIds && (requestedIds.length > 20 || requestedIds.some(id => !Number.isSafeInteger(id) || id <= 0))) {
    throw new Error("--post-ids must contain 1–20 positive pool IDs");
  }

  const repo = repoRoot();
  const template = readPromptTemplate(path.join(repo, "prompts/blog"), PROMPT_NAME, REDDIT_PROMPT_FRAGMENTS);
  const run = await startRedditLifeRefreshRun({ ...githubRun(), ids: requestedIds });
  if (requestedIds && run.items.some(item => !requestedIds.includes(item.post_id))) {
    await finishRedditLifeRefreshRun(run.id, "API did not honour explicit pool IDs; no posts were refreshed");
    throw new Error("Refresh API must support explicit pool IDs before running a manual backfill");
  }
  writeStderr(
    `${LABEL} run #${run.id}: ${run.manual_count} manual + ${run.auto_count} auto (K=${run.top_k}, automatic refresh once): ${run.items.map(item => item.reddit_post_id).join(", ") || "nothing to refresh"}\n`
  );
  const progress = { runId: run.id, status: "running", items: [...run.items] };
  if (resultFile) writeJson(resultFile, progress);
  if (!run.items.length) {
    const result = { runId: run.id, refreshed: 0, failed: 0, rejected: 0, items: [] };
    if (resultFile) writeJson(resultFile, result);
    writeStdout(`${JSON.stringify(result)}\n`);
    return;
  }

  let runError: string | null = null;
  // 深抓多深来自 SparkHub 的 Reddit 问答配置（refresh_* 三项）。
  const { config } = await loadRedditLifeConfig();
  const detailLimits = {
    topLevelCommentLimit: config.refresh_top_level_comment_limit,
    directReplyLimit: config.refresh_direct_reply_limit,
    maxCommentCharsPerPost: config.refresh_max_comment_chars,
  };
  try {
    const context = { template, date, model, artifactsDir };
    const maxItems = envPositiveInt("REDDIT_REFRESH_MAX_ITEMS", 10);
    const items = requestedIds ? run.items : run.items.slice(0, maxItems);
    if (items.length < run.items.length) {
      writeStderr(`${LABEL} processing ${items.length}/${run.items.length} items within the run budget\n`);
    }
    for (const batch of chunks(items, REDDIT_TRENDING_MAX_DETAIL_POSTS)) {
      const withPermalink = batch.filter(item => item.permalink);
      let evidence: RedditPostEvidence[] = [];
      let fetchError = "";
      try {
        evidence = withPermalink.length
          ? await fetchRedditPostDetail(
              date,
              withPermalink.map(item => item.permalink as string),
              detailLimits
            )
          : [];
      } catch (error) {
        fetchError = `Comment fetch failed: ${error instanceof Error ? error.message : String(error)}`;
        writeStderr(`WARN: ${LABEL} ${fetchError}\n`);
      }
      const byPostId = new Map(evidence.map(post => [post.postId, post]));
      await mapWithConcurrency(batch, envPositiveInt("REDDIT_AI_CONCURRENCY", 3), async item => {
        try {
          const post = byPostId.get(item.reddit_post_id);
          const outcome: Outcome = !item.permalink
            ? { error: "Post has no Reddit permalink" }
            : fetchError
              ? { error: fetchError }
              : await refreshItem(post, { ...context, date: item.archive_date });
          if ("error" in outcome) writeStderr(`WARN: ${LABEL} ${item.reddit_post_id}: ${outcome.error}\n`);
          const reported = await reportRedditLifeRefreshItem(
            run.id,
            item.post_id,
            "content" in outcome
              ? { title: outcome.title, content_md: outcome.content, fetched_at: post?.fetchedAt ?? null }
              : { error: outcome.error, fetched_at: post?.fetchedAt ?? null }
          );
          progress.items[progress.items.findIndex(entry => entry.post_id === item.post_id)] = reported;
          if (resultFile) writeJson(resultFile, progress);
          writeStderr(
            `${LABEL} ${item.reddit_post_id} (${item.source}): ${reported.status}, replies ${reported.reply_count_before} -> ${reported.reply_count_after ?? "-"}${reported.error && reported.status !== "failed" ? ` (${reported.error})` : ""}\n`
          );
        } catch (error) {
          writeStderr(`WARN: ${LABEL} ${item.reddit_post_id}: ${error instanceof Error ? error.message : String(error)}\n`);
        }
      });
    }
  } catch (error) {
    runError = error instanceof Error ? error.message : String(error);
    throw error;
  } finally {
    const finished = await finishRedditLifeRefreshRun(run.id, runError);
    writeStderr(
      `${LABEL} run #${run.id} ${finished.status}: ${finished.refreshed_count} refreshed, ${finished.failed_count} failed, ${finished.rejected_count} skipped\n`
    );
    const result = {
      runId: run.id,
      status: finished.status,
      refreshed: finished.refreshed_count,
      failed: finished.failed_count,
      rejected: finished.rejected_count,
      items: finished.items,
    };
    if (resultFile) writeJson(resultFile, result);
    writeStdout(`${JSON.stringify(result)}\n`);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch(error => {
    writeStderr(`ERROR: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
