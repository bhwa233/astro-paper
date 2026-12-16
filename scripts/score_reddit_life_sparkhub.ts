// Score already refreshed Reddit life posts without generating or archiving articles.
// This is intentionally separate from generate_reddit_life_wechat.ts so historical
// backfills cannot create replacement Markdown or WeChat drafts by accident.
import fs from "node:fs";
import path from "node:path";
import { writeJson } from "./committed_handoff.ts";
import {
  booleanArg,
  dateStringInTimeZone,
  envPositiveInt,
  mapWithConcurrency,
  parseArgs,
  repoRoot,
  stringArg,
  writeStderr,
  writeStdout,
} from "./blog_common.ts";
import { envAiConfig } from "./blog_ai_client.ts";
import { getRedditLifeScoringCandidates, reportRedditLifeScores, sparkhubEndpoint, type SparkhubRefreshItem } from "./sparkhub_client.ts";
import { rateRedditLifePost } from "./reddit_life_wechat_selection.ts";

function args(): { date: string; model: string; artifactsDir: string } {
  const parsed = parseArgs();
  const date = stringArg(parsed, "date") || dateStringInTimeZone(new Date(), "America/Los_Angeles");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error(`invalid --date: ${date}`);
  return {
    date,
    model: envAiConfig().model,
    artifactsDir: stringArg(parsed, "artifacts-dir") || "",
  };
}

async function main(): Promise<void> {
  const { date, model, artifactsDir } = args();
  if (!sparkhubEndpoint()) throw new Error("SPARKHUB_API_URL and SPARKHUB_DASHBOARD_TOKEN are required");
  const resultFile = stringArg(parseArgs(), "refresh-result");
  const resumePending = booleanArg(parseArgs(), "resume-pending");
  const refreshed: SparkhubRefreshItem[] | undefined = resultFile
    ? (JSON.parse(fs.readFileSync(resultFile, "utf8")) as { items: SparkhubRefreshItem[] }).items.filter(item => item.status === "ok")
    : undefined;
  // A prior run may have accepted answers and then timed out before scoring.
  // The server returns only missing/stale scores, so successful rows are reused
  // while unfinished work is recovered even when absent from this refresh artifact.
  const isolated = resumePending || refreshed !== undefined;
  const selectedIds = refreshed && !resumePending ? new Set(refreshed.map(item => item.post_id)) : undefined;
  const dates = resumePending ? [] : refreshed ? [...new Set(refreshed.map(item => item.archive_date))] : [date];
  const pending = resumePending
    ? await getRedditLifeScoringCandidates()
    : (await Promise.all(dates.map(archiveDate => getRedditLifeScoringCandidates(archiveDate))))
        .flat()
        .filter(post => !selectedIds || selectedIds.has(post.id));
  if (resumePending) dates.push(...new Set(pending.map(post => post.archive_date)));
  const results = [];
  for (const archiveDate of dates) {
    const posts = pending.filter(post => post.archive_date === archiveDate);
    const scored: string[] = [];
    const skipped: Array<{ post_id: string; reason: string }> = [];
    // Refresh batches isolate each post, so a model/report failure cannot block its neighbours.
    await mapWithConcurrency(posts, envPositiveInt("REDDIT_AI_CONCURRENCY", 3), async post => {
      try {
        const item = await rateRedditLifePost(post, model, path.join(repoRoot(), "prompts/blog"), artifactsDir);
        const report = await reportRedditLifeScores([item]);
        scored.push(...report.scored);
        skipped.push(...report.skipped);
      } catch (error) {
        if (!isolated) throw error;
        const reason = error instanceof Error ? error.message : String(error);

        skipped.push({ post_id: post.post_id, reason });
        // Keep failed scoring visible without allowing a stale hash to overwrite a newer refresh.
        if (post.content_sha256) {
          try {
            await reportRedditLifeScores([{ post_id: post.post_id, content_sha256: post.content_sha256, error: reason }]);
          } catch (reportError) {
            writeStderr(
              `[reddit-life-score] ${post.post_id}: failure report rejected: ${reportError instanceof Error ? reportError.message : String(reportError)}\n`
            );
          }
        }
        writeStderr(`[reddit-life-score] ${post.post_id}: ${reason}\n`);
      }
    });
    writeStderr(`[reddit-life-score] ${archiveDate}: ${scored.length} scored, ${skipped.length} skipped\n`);
    results.push({ date: archiveDate, candidates: posts.length, scored, skipped });
  }
  const result = isolated ? { archive_dates: dates, results } : results[0];
  const outputFile = stringArg(parseArgs(), "result-file");
  if (outputFile) writeJson(outputFile, result);
  writeStdout(JSON.stringify(result) + "\n");
}

if (import.meta.url === `file://${process.argv[1]}`)
  main().catch(error => {
    writeStderr(`ERROR: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
