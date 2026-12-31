import assert from "node:assert/strict";
import test from "node:test";
import {
  parseRedditItemOutcome,
  parseRedditItemSummary,
  parseSourceFacts,
  redditSummaryEvidence,
  redditItemStage,
  redditCategoryArticleFromSource,
  redditCategoryByKey,
} from "../scripts/reddit_top20_compose.ts";

function item(summary: string): string {
  return JSON.stringify({ rank: 1, title_zh: "一次失误如何失控", description: "当事人的选择引发了一连串后果。", summary });
}

test("Reddit life discussion summaries reject answer lists but accept continuous narrative", () => {
  assert.throws(() => parseRedditItemSummary(item("1\\. 第一条回答仍在按问答方式罗列。"), 1, 1, "narrative"), /narrative summary must not use lists/);

  const narrative = "事情从一次看似能蒙混过去的选择开始，当事人很快发现后果已经超出控制。\n\n评论里的质疑没有替他下结论，而是把他一直回避的矛盾推到了眼前。";
  assert.equal(parseRedditItemSummary(item(narrative), 1, 1, "narrative").summary, narrative);
});

test("Reddit numbered summaries restore escaped newlines and reject replies squeezed onto one line", () => {
  // 模型把换行写成字面量 \n 时，整段回答原本会挤成一行、只算 1 条（2026-08 起已有 8 帖这样发布）。
  const escaped = String.raw`1\. 第一条回答。\n\n2\. 第二条回答。`;
  assert.equal(parseRedditItemSummary(item(escaped), 1, 1, "numbered").summary, "1\\. 第一条回答。\n\n2\\. 第二条回答。");

  assert.throws(() => parseRedditItemSummary(item("1\\. 第一条回答。 2\\. 第二条回答。"), 1, 1, "numbered"), /several numbered replies on one line/);
});

// 2026-12-24: AMA replies escaped Markdown dots with a single slash in JSON. Two posts failed both attempts.
test("Reddit renders array answers and repairs only malformed legacy number markers", () => {
  const entries = ["第一段有 2.5 个单位。", "下一段。"];
  const asArray = JSON.stringify({ ...JSON.parse(item("")), summary: entries });
  const archived = parseRedditItemOutcome(asArray, 1, 1)!.summary;
  assert.deepEqual(
    archived.split("\n\n"),
    entries.map((text, index) => String(index + 1) + "\\. " + text)
  );
  const malformed = item(archived).replaceAll("\\\\.", "\\.");
  assert.equal(parseRedditItemOutcome(malformed, 1, 1)?.summary, archived);
  assert.equal(parseRedditItemOutcome(item(archived).replace("\\n\\n", "\n\n"), 1, 1)?.summary, archived);
  assert.throws(() => parseRedditItemOutcome(malformed.replace("2.5", "2\\.5"), 1, 1), /not valid JSON/);
  assert.throws(() => parseRedditItemOutcome(asArray, 1, 1, "narrative"));
  assert.throws(() => parseRedditItemOutcome(asArray, 1, 300), /too short/);
});

test("fixing an oversized title cannot change the approved body, skip the post or rescue an invalid summary", () => {
  const stage = redditItemStage(1, 10, "numbered", "Original");
  const title = "题".repeat(51);
  const body = "回答".repeat(20);
  const input = (text: string) => JSON.stringify({ rank: 1, title_zh: title, description: "题意", summary: [text] });
  const draft = stage.parse(input(body));
  const request = stage.partial.retry(draft);
  assert.ok(request && !request.prompt.includes(body));
  assert.throws(() => stage.parse(input("短")), /too short/);
  assert.throws(() => stage.parse(JSON.stringify({ rank: 1, skip: true }), draft));
  assert.throws(() => stage.parse(JSON.stringify({ rank: 2, title_zh: "题" }), draft));
  const result = stage.parse(JSON.stringify({ rank: 1, title_zh: "题", summary: ["篡改"] }), draft);
  assert.equal(result.summary?.summary, draft.summary?.summary);
  assert.deepEqual(stage.parse(stage.partial.serialize(result)), result);
});

test("Reddit prompt compression removes only source metadata and keeps comment structure", () => {
  const evidence = redditSummaryEvidence(
    [
      "7. [r/AMA] fixture",
      "- 帖子链接：https://example.org/unused",
      "- 正文：intro",
      "- 来源：inside the body",
      "- 顶层高赞回答（按赞数排序，共 2 条）：",
      "  1. [32 赞] $& first",
      "    - 回复 [2 赞] - 来源：reply",
      "  2. [12 赞] last",
    ].join("\n")
  );
  assert.doesNotMatch(evidence, /example.org|32 赞/);
  assert.match(evidence, /inside the body/);
  assert.ok(evidence.endsWith("- $& first\n  > - 来源：reply\n- last"));
});

test("Reddit source facts use the local subreddit split over a legacy category label", () => {
  const source = [
    "1. [r/confessions] I kept a secret too long",
    "- 栏目：life",
    "- 来源：r/confessions",
    "- 发布时间：2099-01-02T07:00:00Z",
    "- 帖子链接：https://www.reddit.com/r/confessions/comments/fixture/",
  ].join("\n");

  assert.equal(parseSourceFacts(source)[0]?.category, "life-discussions");
});

test("Reddit ask article keeps translated titles and source metadata without a summary", () => {
  const source = [
    "1. [r/AskHistorians] What was the vibe like in 1928 Germany, politically?",
    "- ⭐ 900 points · 210 评论",
    "- 来源：r/AskHistorians",
    "- 栏目：ask",
    "- 发布时间：2099-01-02T07:00:00Z",
    "- 帖子链接：https://www.reddit.com/r/AskHistorians/comments/fixture/",
    "- 正文：This body must not enter the article.",
    "- 顶层高赞回答（按赞数排序，共 1 条）：",
    "  1. [100 赞] This comment must not enter the article.",
    "- 中文标题：1928 年的德国，政治气氛究竟是什么样的？",
  ].join("\n");

  const article = redditCategoryArticleFromSource(source, redditCategoryByKey("ask"));

  assert.ok(article);
  // 标题栏目没有逐帖描述，frontmatter 回落到任务描述。
  assert.equal(article.description, "");
  assert.equal(
    article.markdown,
    [
      "1. 🔴 1928 年的德国，政治气氛究竟是什么样的？",
      "- ⭐ 900 points · 210 评论",
      "- 来源：r/AskHistorians",
      "- 帖子：https://www.reddit.com/r/AskHistorians/comments/fixture/",
      "",
    ].join("\n")
  );
});
