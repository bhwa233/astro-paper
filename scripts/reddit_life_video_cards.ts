// Reddit 视频与图片消息共用的 AI 编辑层：一次选两个问题，各挑十条回答，超长的压到上限内。
// JSON 重试、模型调用与提示词寻址复用博客生成基础设施；本模块只持有这条管线的判断契约。
import { readPromptTemplate } from "./ai_blog_writer.ts";
import { generateJsonStageWithRetries, writeAiArtifact } from "./ai_json_stage.ts";
import { parseModelJsonObject } from "./compose_common.ts";
import {
  CARD_BODY_MAX_CHARS,
  REDDIT_LIFE_DAILY_SELECTION_COUNT,
  REDDIT_LIFE_VIDEO_ANSWER_COUNT,
  REDDIT_LIFE_VIDEO_TITLE_MAX_CHARS,
  questionEvidence,
  stripLatinGloss,
  validateRedditLifeVideoTitle,
  type RedditLifeVideoQuestion,
} from "./reddit_life_video_compose.ts";
import {
  redditLifeVideoTagVocabularyPrompt,
  resolveRedditLifeVideoTaxonomy,
  REDDIT_LIFE_VIDEO_PRIMARY_TAG_MIN,
  REDDIT_LIFE_VIDEO_SUMMARY_HARD_MAX_CHARS,
  REDDIT_LIFE_VIDEO_SUMMARY_MAX_CHARS,
  REDDIT_LIFE_VIDEO_SUMMARY_MIN_CHARS,
  REDDIT_LIFE_VIDEO_TAG_MAX,
  REDDIT_LIFE_VIDEO_TAG_MIN,
  type RedditLifeVideoTaxonomy,
} from "./reddit_life_video_taxonomy.ts";

const PROMPT_TASK = "reddit-life-video-cards";

export type RedditLifeVideoCard = {
  index: number;
  body: string;
  sourceIndex: number;
  /** 正文是否与归档原文逐字相同。由代码比对得出，不采信模型的自述。 */
  verbatim: boolean;
};

export type RedditLifeVideoIssueSelection = {
  questionIndex: number;
  title: string;
  question: string;
  cards: RedditLifeVideoCard[];
  /** 发布元数据。软校验，失败只降级不重试——不写进 video.json，见 generate_reddit_life_video.ts。 */
  taxonomy: RedditLifeVideoTaxonomy;
};

export type RedditLifeVideoSelection = {
  issues: RedditLifeVideoIssueSelection[];
};

/** 卡片批量不设回答数门槛：有几条用几条，最多十条。每日视频仍是固定十条。 */
export function redditLifeCardCount(question: RedditLifeVideoQuestion): number {
  return Math.min(question.answers.length, REDDIT_LIFE_VIDEO_ANSWER_COUNT);
}

function validateIssue(
  raw: unknown,
  position: number,
  questions: RedditLifeVideoQuestion[],
  cardCount: (question: RedditLifeVideoQuestion) => number
): RedditLifeVideoIssueSelection {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`Reddit life issue ${position + 1} must be a JSON object`);
  const value = raw as Record<string, unknown>;
  const questionIndex = Number(value.questionIndex);
  const question = questions.find(entry => entry.index === questionIndex);
  if (!question) throw new Error(`Reddit life issue ${position + 1} picked question ${String(value.questionIndex)}, which is not in the candidate list`);
  const title = validateRedditLifeVideoTitle(value.title, question.question);

  if (!Array.isArray(value.cards)) throw new Error("Reddit life video selection must contain a cards array");
  const expected = cardCount(question);
  if (expected < 1 || expected > REDDIT_LIFE_VIDEO_ANSWER_COUNT) {
    throw new Error(`Reddit life cards must contain 1-${REDDIT_LIFE_VIDEO_ANSWER_COUNT} cards`);
  }
  if (value.cards.length !== expected) {
    throw new Error(`Reddit life video needs exactly ${expected} cards, got ${value.cards.length}`);
  }

  // 只认这道题下的回答。跨题混选会让封面上的问题和后面的内容对不上，
  // 而那正是这一版要消灭的东西。
  const answersByIndex = new Map(question.answers.map(entry => [entry.index, entry.answer]));
  const used = new Set<number>();

  const cards = value.cards.map((rawCard, position): RedditLifeVideoCard => {
    if (!rawCard || typeof rawCard !== "object" || Array.isArray(rawCard)) throw new Error(`Reddit life video card ${position + 1} is invalid`);
    const card = rawCard as Record<string, unknown>;

    const sourceIndex = Number(card.sourceIndex);
    const source = answersByIndex.get(sourceIndex);
    if (source === undefined) {
      throw new Error(
        `Reddit life video card ${position + 1} refers to answer ${String(card.sourceIndex)}, which does not belong to question ${questionIndex}`
      );
    }
    if (used.has(sourceIndex)) throw new Error(`Reddit life video card ${position + 1} reuses answer ${sourceIndex}`);
    used.add(sourceIndex);

    // 证据里已经没有英文括注了，模型正常不会写出来；这里再剥一次是为了让
    // 「模型自作主张补一个」的情况被静默修掉，而不是让整次生成因为多两个字失败。
    const body = stripLatinGloss(String(card.body || ""));
    if (!body) throw new Error(`Reddit life video card ${position + 1} has an empty body`);
    if (!/[一-鿿]/.test(body)) throw new Error(`Reddit life video card ${position + 1} body must be Chinese: ${body}`);
    if ([...body].length > CARD_BODY_MAX_CHARS) {
      throw new Error(`Reddit life video card ${position + 1} body is ${[...body].length} characters, at most ${CARD_BODY_MAX_CHARS} are allowed: ${body}`);
    }
    // 比原文还长说明模型在扩写，那不是这一步该做的事——它只负责挑和缩。
    if ([...body].length > [...source].length) {
      throw new Error(`Reddit life video card ${position + 1} body is longer than the archived answer; this stage only shortens`);
    }

    return { index: position + 1, body, sourceIndex, verbatim: body === source };
  });

  return { questionIndex, title, question: question.question, cards, taxonomy: resolveRedditLifeVideoTaxonomy(value, title) };
}

export function validateRedditLifeVideoSelection(
  raw: unknown,
  questions: RedditLifeVideoQuestion[],
  count = REDDIT_LIFE_DAILY_SELECTION_COUNT,
  cardCount: (question: RedditLifeVideoQuestion) => number = () => REDDIT_LIFE_VIDEO_ANSWER_COUNT
): RedditLifeVideoSelection {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Reddit life video selection must be a JSON object");
  const value = raw as Record<string, unknown>;
  if (!Array.isArray(value.issues) || value.issues.length !== count) {
    throw new Error(`Reddit life selection needs exactly ${count} issues`);
  }
  const issues = value.issues.map((issue, position) => validateIssue(issue, position, questions, cardCount));
  if (new Set(issues.map(issue => issue.questionIndex)).size !== issues.length) {
    throw new Error("Reddit life video selection must use different questions for its daily issues");
  }
  return { issues };
}

export function parseRedditLifeVideoSelection(
  raw: string,
  questions: RedditLifeVideoQuestion[],
  count = REDDIT_LIFE_DAILY_SELECTION_COUNT,
  cardCount?: (question: RedditLifeVideoQuestion) => number
): RedditLifeVideoSelection {
  return validateRedditLifeVideoSelection(parseModelJsonObject(raw, "Reddit life video selection"), questions, count, cardCount);
}

export async function selectRedditLifeVideoCards({
  questions,
  date,
  model,
  promptDir,
  artifactsDir,
  evidence,
  count = REDDIT_LIFE_DAILY_SELECTION_COUNT,
}: {
  questions: RedditLifeVideoQuestion[];
  date: string;
  model: string;
  promptDir: string;
  artifactsDir: string;
  evidence: string;
  /** Issues to select: the day's larger of image messages and videos. */
  count?: number;
}): Promise<RedditLifeVideoSelection> {
  if (questions.length < count) {
    throw new Error(`Reddit life selection needs at least ${count} eligible questions`);
  }
  const prompt = readPromptTemplate(promptDir, PROMPT_TASK)
    .replaceAll("{date}", date)
    .replaceAll("{question_count}", String(questions.length))
    .replaceAll("{issue_count}", String(count))
    .replaceAll("{card_count}", String(REDDIT_LIFE_VIDEO_ANSWER_COUNT))
    .replaceAll("{body_max}", String(CARD_BODY_MAX_CHARS))
    .replaceAll("{title_max}", String(REDDIT_LIFE_VIDEO_TITLE_MAX_CHARS))
    .replaceAll("{tag_min}", String(REDDIT_LIFE_VIDEO_TAG_MIN))
    .replaceAll("{tag_max}", String(REDDIT_LIFE_VIDEO_TAG_MAX))
    .replaceAll("{primary_tag_min}", String(REDDIT_LIFE_VIDEO_PRIMARY_TAG_MIN))
    .replaceAll("{summary_min}", String(REDDIT_LIFE_VIDEO_SUMMARY_MIN_CHARS))
    .replaceAll("{summary_max}", String(REDDIT_LIFE_VIDEO_SUMMARY_MAX_CHARS))
    .replaceAll("{summary_hard_max}", String(REDDIT_LIFE_VIDEO_SUMMARY_HARD_MAX_CHARS))
    .replaceAll("{tag_vocabulary}", redditLifeVideoTagVocabularyPrompt())
    .replaceAll("{source_text}", evidence);
  writeAiArtifact(artifactsDir, PROMPT_TASK, "prompt.md", prompt);
  return generateJsonStageWithRetries({
    task: PROMPT_TASK,
    stage: "Reddit life video selection",
    artifactPrefix: "cards",
    prompt,
    model,
    artifactsDir,
    maxTokens: count * 4_096,
    geminiThinkingLevel: "low",
    parse: content => parseRedditLifeVideoSelection(content, questions, count),
  });
}

const CARDS_PROMPT_TASK = "reddit-life-cards";

/**
 * 卡片批量：题目已由 SparkHub 按分数排定，一次只喂一道题，模型不再选题，只挑回答、压缩并起标题。
 * 卡片数 = min(回答数, 10)，契约与每日选卡相同，所以沿用同一套校验。
 */
export async function selectRedditLifeCards({
  question,
  model,
  promptDir,
  artifactsDir,
}: {
  question: RedditLifeVideoQuestion;
  model: string;
  promptDir: string;
  artifactsDir: string;
}): Promise<RedditLifeVideoIssueSelection> {
  const cardCount = redditLifeCardCount(question);
  if (cardCount < 1) throw new Error("Reddit life cards need at least one answer");
  const prompt = readPromptTemplate(promptDir, CARDS_PROMPT_TASK)
    .replaceAll("{card_count}", String(cardCount))
    .replaceAll("{body_max}", String(CARD_BODY_MAX_CHARS))
    .replaceAll("{title_max}", String(REDDIT_LIFE_VIDEO_TITLE_MAX_CHARS))
    .replaceAll("{tag_min}", String(REDDIT_LIFE_VIDEO_TAG_MIN))
    .replaceAll("{tag_max}", String(REDDIT_LIFE_VIDEO_TAG_MAX))
    .replaceAll("{primary_tag_min}", String(REDDIT_LIFE_VIDEO_PRIMARY_TAG_MIN))
    .replaceAll("{summary_min}", String(REDDIT_LIFE_VIDEO_SUMMARY_MIN_CHARS))
    .replaceAll("{summary_max}", String(REDDIT_LIFE_VIDEO_SUMMARY_MAX_CHARS))
    .replaceAll("{summary_hard_max}", String(REDDIT_LIFE_VIDEO_SUMMARY_HARD_MAX_CHARS))
    .replaceAll("{tag_vocabulary}", redditLifeVideoTagVocabularyPrompt())
    .replaceAll("{source_text}", questionEvidence([question]));
  writeAiArtifact(artifactsDir, CARDS_PROMPT_TASK, "prompt.md", prompt);
  const selection = await generateJsonStageWithRetries({
    task: CARDS_PROMPT_TASK,
    stage: "Reddit life cards",
    artifactPrefix: "cards",
    prompt,
    model,
    artifactsDir,
    maxTokens: 4_096,
    geminiThinkingLevel: "low",
    parse: content => parseRedditLifeVideoSelection(content, [question], 1, redditLifeCardCount),
  });
  return selection.issues[0]!;
}
