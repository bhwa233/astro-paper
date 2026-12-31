// Ask 和全站热搜只翻译原题。按原编号对齐结果，避免漏译、乱序或模型多返回一项时把译文配给另一篇帖子。
import { generateJsonStageWithRetries, writeAiArtifact } from "./ai_json_stage.ts";
import { chunks, envPositiveInt, mapWithConcurrency } from "./blog_common.ts";
import { parseModelJsonObject } from "./compose_common.ts";
import { parseRedditTitleOutcome, type RedditTitleTranslation } from "./reddit_top20_compose.ts";

type Title = { rank: number; title: string };
export type RedditTitleOutcome = { rank: number; translation: RedditTitleTranslation | null; error?: string };

function parseBatch(content: string, batch: Title[], allowSkip: boolean, previous?: RedditTitleOutcome[]): RedditTitleOutcome[] {
  const { items } = parseModelJsonObject(content, "Reddit title batch");
  if (!Array.isArray(items)) throw new Error("Reddit title batch needs an items array");
  const byRank = new Map<number, Record<string, unknown> | null>();
  for (const item of items) {
    if (!item || typeof item !== "object" || !Number.isSafeInteger(item.rank)) continue;
    // 重号时无法确认哪个译文可信，只有该编号需要重译。
    byRank.set(item.rank, byRank.has(item.rank) ? null : item);
  }
  return batch.map(({ rank }, index) => {
    const accepted = previous?.[index];
    if (accepted && !accepted.error) return accepted;
    const item = byRank.get(rank);
    try {
      if (!item) throw new Error(item === null ? "duplicate rank" : "missing rank");
      if (item.skip === true && (!allowSkip || "title_zh" in item)) throw new Error("unexpected skip");
      return { rank, translation: parseRedditTitleOutcome(item, rank) };
    } catch (error) {
      return { rank, translation: null, error: error instanceof Error ? error.message : String(error) };
    }
  });
}

export async function translateRedditTitles({
  task,
  titles,
  template,
  model,
  artifactsDir,
  allowSkip,
}: {
  task: "reddit-top20" | "reddit-trending";
  titles: Title[];
  template: string;
  model: string;
  artifactsDir: string;
  allowSkip: boolean;
}): Promise<RedditTitleOutcome[]> {
  if (!template.includes("{titles}")) throw new Error(`${task} title prompt needs {titles}`);
  if (new Set(titles.map(item => item.rank)).size !== titles.length) throw new Error("Duplicate Reddit source title rank");
  const promptFor = (rows: Title[]) => template.replaceAll("{titles}", () => JSON.stringify(rows.map(({ rank, title }) => [rank, title])));
  const batches = chunks(titles, envPositiveInt("REDDIT_TITLE_BATCH_SIZE", 10, 10));
  const results = await mapWithConcurrency(batches, envPositiveInt("REDDIT_AI_CONCURRENCY", 3), batch => {
    const prefix = `titles-${batch[0].rank}-${batch.at(-1)!.rank}`;
    const prompt = promptFor(batch);
    writeAiArtifact(artifactsDir, task, `${prefix}-prompt.md`, prompt);
    return generateJsonStageWithRetries<RedditTitleOutcome[]>({
      task,
      stage: `${task} ${prefix}`,
      artifactPrefix: prefix,
      prompt,
      model,
      artifactsDir,
      jitterMs: 1_000,
      maxTokens: 4_096,
      geminiThinkingLevel: "low",
      parse: (content, previous) => parseBatch(content, batch, allowSkip, previous),
      partial: {
        retry: outcomes => {
          const pending = batch.filter((_, index) => outcomes[index].error);
          if (!pending.length) return;
          return {
            prompt: promptFor(pending),
            reason: outcomes
              .filter(item => item.error)
              .map(item => `#${item.rank} ${item.error}`)
              .join(", "),
          };
        },
        serialize: outcomes => JSON.stringify({ items: outcomes.map(({ rank, translation }) => translation ?? { rank, skip: true }) }),
      },
      onExhausted: (error, previous) => previous ?? batch.map(({ rank }) => ({ rank, translation: null, error })),
    });
  });
  return results.flat();
}
