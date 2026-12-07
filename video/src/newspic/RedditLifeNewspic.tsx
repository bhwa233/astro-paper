import React from "react";
import { PLATFORM_THEMES } from "../../../src/utils/platformTheme.ts";
import type { VideoManifest } from "../contract.ts";
import { OPPO_SANS_FAMILY, useOppoSans } from "../font.ts";
import { BODY_COLOR, DIVIDER_COLOR, fitFontSize, TITLE_COLOR } from "../layout.ts";
import { fitBalancedChineseTitle } from "../still/balancedTitle.ts";
import { StaticCardFrame } from "../still/StaticCardFrame.tsx";

const THEME = PLATFORM_THEMES.reddit;
const INNER_WIDTH = 864;
const COVER_TITLE_HEIGHT = 800;
const ANSWER_BODY_HEIGHT = 960;
const CAPTION_COLOR = "#777777";
const QUESTION_ECHO_COLOR = "#555555";

export type RedditLifeNewspicProps = { manifest: VideoManifest; cardIndex: number };

const Cover: React.FC<{ question: string; total: number }> = ({ question, total }) => {
  const title = fitBalancedChineseTitle({ text: question, width: INNER_WIDTH, height: COVER_TITLE_HEIGHT, lineHeight: 1.24, min: 56, max: 92 });
  return (
    <StaticCardFrame background={THEME.bg} surface={THEME.card} fontFamily={OPPO_SANS_FAMILY}>
      <div style={{ display: "flex", flexDirection: "column", flexShrink: 0 }}>
        <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", gap: 24 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 12, fontSize: 34, lineHeight: 1, fontWeight: 700, whiteSpace: "nowrap" }}>
            <span style={{ color: THEME.accent }}>人间观察</span>
            <span style={{ color: "#9A9A9A" }}>·</span>
            <span style={{ color: TITLE_COLOR }}>高赞问答</span>
          </div>
          <div style={{ fontSize: 28, lineHeight: 1, color: CAPTION_COLOR, whiteSpace: "nowrap" }}>共 {total} 个回答</div>
        </div>
        <div style={{ marginTop: 18, width: 64, height: 6, background: THEME.accent }} />
      </div>

      <div style={{ flexGrow: 1, display: "flex", alignItems: "flex-start", padding: "72px 0 36px" }}>
        <div
          style={{
            width: INNER_WIDTH,
            display: "flex",
            flexDirection: "column",
            fontSize: title.fontSize,
            lineHeight: 1.24,
            fontWeight: 700,
            color: TITLE_COLOR,
          }}
        >
          {title.lines.map((line, index) => (
            <div key={`${index}:${line}`} style={{ display: "flex" }}>
              {line}
            </div>
          ))}
        </div>
      </div>

      <div style={{ display: "flex", justifyContent: "flex-end", flexShrink: 0, fontSize: 28, lineHeight: 1, color: CAPTION_COLOR }}>滑动查看 →</div>
    </StaticCardFrame>
  );
};

const Answer: React.FC<{ question: string; body: string; index: number; total: number }> = ({ question, body, index, total }) => {
  const questionFontSize = fitFontSize({ text: question, width: Math.round(INNER_WIDTH * 1.03), height: 46, lineHeight: 1.2, min: 24, max: 36 });
  const fontSize = fitFontSize({ text: body, width: INNER_WIDTH, height: ANSWER_BODY_HEIGHT, lineHeight: 1.52, min: 38, max: 62 });
  return (
    <StaticCardFrame background={THEME.bg} surface={THEME.card} fontFamily={OPPO_SANS_FAMILY}>
      <div style={{ display: "flex", flexDirection: "column", flexShrink: 0 }}>
        <div
          style={{
            width: "100%",
            fontSize: questionFontSize,
            lineHeight: 1.2,
            fontWeight: 500,
            color: QUESTION_ECHO_COLOR,
            textAlign: "center",
            whiteSpace: "nowrap",
            overflow: "hidden",
            textOverflow: "ellipsis",
          }}
        >
          {question}
        </div>
        <div style={{ marginTop: 22, width: "100%", height: 2, background: DIVIDER_COLOR }} />
      </div>

      {/* 横向 flex 容器下正文盒必须带 `minWidth: 0`，避免不可断长英文串把盒子撑出卡片；
          `fitFontSize` 已为这种串压字号，`overflowWrap` 兜住连最小字号都塞不下的情况。 */}
      <div style={{ flexGrow: 1, display: "flex", alignItems: "flex-start", padding: "48px 0 32px" }}>
        <div style={{ width: "100%", minWidth: 0, fontSize, lineHeight: 1.52, color: BODY_COLOR, overflowWrap: "anywhere" }}>{body}</div>
      </div>

      <div style={{ display: "flex", alignItems: "baseline", justifyContent: "flex-end", flexShrink: 0 }}>
        <div style={{ fontSize: 36, lineHeight: 1, fontWeight: 700, color: THEME.accent }}>{String(index).padStart(2, "0")}</div>
        <div style={{ marginLeft: 8, fontSize: 26, lineHeight: 1, color: CAPTION_COLOR }}>/ {String(total).padStart(2, "0")}</div>
      </div>
    </StaticCardFrame>
  );
};

export const RedditLifeNewspic: React.FC<RedditLifeNewspicProps> = ({ manifest, cardIndex }) => {
  const { question, cards } = manifest;
  useOppoSans();
  if (cardIndex === 0) return <Cover question={question} total={cards.length} />;
  const card = cards[cardIndex - 1];
  if (!card) throw new Error(`missing Reddit image answer ${cardIndex}`);
  return <Answer question={question} body={card.body} index={card.index} total={cards.length} />;
};
