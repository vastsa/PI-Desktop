import { type Ref, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { ThemedToken } from "shiki";
import { subscribeRendererPalette } from "../lib/renderer-palette";
import { type NumberedReviewLine, reviewLineNumber } from "../lib/review-history";
import { accessibleReviewColor, readReviewBackgrounds, type ReviewBackgrounds, sameReviewBackgrounds } from "../lib/review-syntax-contrast";
import { langForPath } from "../lib/tool-presentation";
import { TokenLine, useHighlightedTokens } from "./Markdown";
import { cx } from "./ui";

type Hunk = { header: string; lines: NumberedReviewLine[] };
type HunkProps = { hunk: Hunk; numbered: boolean };

/** Context belongs to both grammar streams; display it using the new side. */
function sourceViews(lines: Hunk["lines"]) {
  const before: string[] = [];
  const after: string[] = [];
  const indices = lines.map((line) => {
    const marker = line.text === "\\ No newline at end of file";
    return {
      before: marker || line.type === "add" ? undefined : before.push(line.text) - 1,
      after: marker || line.type === "del" ? undefined : after.push(line.text) - 1,
    };
  });
  return { before: before.join("\n"), after: after.join("\n"), indices };
}

export function ReviewDiffHunk({ hunk, numbered, syntaxPath }: HunkProps & { syntaxPath?: string }) {
  const lang = syntaxPath ? langForPath(syntaxPath) : "";
  return lang ? (
    <HighlightedHunk hunk={hunk} numbered={numbered} lang={lang} />
  ) : (
    <HunkLines hunk={hunk} numbered={numbered} />
  );
}

function HighlightedHunk({ hunk, numbered, lang }: HunkProps & { lang: string }) {
  const views = useMemo(() => sourceViews(hunk.lines), [hunk.lines]);
  const before = useHighlightedTokens(views.before, lang);
  const after = useHighlightedTokens(views.after, lang);
  const element = useRef<HTMLDivElement>(null);
  const [backgrounds, setBackgrounds] = useState<ReviewBackgrounds>({});
  useLayoutEffect(() => {
    const hunkElement = element.current;
    if (!hunkElement || (!before && !after)) return;
    const measure = () => {
      const measured = readReviewBackgrounds(hunkElement);
      setBackgrounds(previous => sameReviewBackgrounds(previous, measured) ? previous : measured);
    };
    measure();
    return subscribeRendererPalette(measure);
  }, [before, after, hunk.lines]);
  const tokens = useMemo(() => {
    const colors = new Map<string, string>();
    return hunk.lines.map((line, index) => {
      const position = views.indices[index];
      const row = line.type === "del" ? before?.[position.before ?? -1] : after?.[position.after ?? -1];
      const background = backgrounds[line.type];
      if (!row || !background) return row;
      return row.map(token => {
        if (!token.color) return token;
        const key = `${line.type}:${token.color}`;
        let color = colors.get(key);
        if (color === undefined) {
          color = accessibleReviewColor(token.color, background);
          colors.set(key, color);
        }
        return color === token.color ? token : { ...token, color };
      });
    });
  }, [after, backgrounds, before, hunk.lines, views.indices]);
  return <HunkLines hunk={hunk} numbered={numbered} tokens={tokens} elementRef={element} />;
}

function HunkLines({ hunk, numbered, tokens, elementRef }: HunkProps & {
  tokens?: (ThemedToken[] | undefined)[];
  elementRef?: Ref<HTMLDivElement>;
}) {
  const { t } = useTranslation();
  return (
    <div className="diff-hunk" ref={elementRef}>
      <div className="diff-line hunk"><span className="diff-line-text">{hunk.header}</span></div>
      {hunk.lines.map((line, index) => {
        const number = reviewLineNumber(line);
        const rowTokens = tokens?.[index];
        const isRemoved = line.type === "del";
        return (
          <div className={cx("diff-line", line.type)} key={index}>
            {numbered ? (
              <span className="review-line-number" data-side={isRemoved ? "old" : "new"}
                aria-label={number === null ? undefined : t(isRemoved ? "panel.review.oldLine" : "panel.review.newLine", { line: number })}>
                {number}
              </span>
            ) : (
              <span className="diff-line-sign" aria-hidden>
                {line.type === "add" ? "+" : isRemoved ? "−" : " "}
              </span>
            )}
            <span className="diff-line-text">{rowTokens ? <TokenLine line={rowTokens} /> : line.text}</span>
          </div>
        );
      })}
    </div>
  );
}
