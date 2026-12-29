import { memo, useContext, useLayoutEffect, useRef, useState } from "react";
import { Markdown } from "../../../components/Markdown";
import { observeTranscriptContent } from "../../../lib/transcript-content-observer";
import { hasStatefulTranscriptContent } from "../../../lib/transcript-content-window";
import { ScopeContext } from "./disclosure-scope";

/** Keep the existing prose shell and message anchors while releasing its renderer. */
export const TranscriptProse = memo(function TranscriptProse({ source, streaming }: {
  source: string;
  streaming: boolean;
}) {
  const elementRef = useRef<HTMLDivElement>(null);
  const { visible } = useContext(ScopeContext);
  const [window, setWindow] = useState({ source, mounted: true, height: 0 });
  const mounted = visible && (streaming || window.source !== source || window.mounted);
  const mountedRef = useRef(mounted);
  useLayoutEffect(() => { mountedRef.current = mounted; });
  useLayoutEffect(() => {
    const element = elementRef.current;
    if (!element || streaming || !visible || hasStatefulTranscriptContent(source)) return;
    return observeTranscriptContent(element, {
      committed: () => mountedRef.current,
      update: (next, height) => setWindow({ source, mounted: next, height }),
    });
  }, [source, streaming, visible]);
  return <div
    ref={elementRef}
    className="prose-chat"
    data-transcript-content={mounted ? "mounted" : "placeholder"}
    style={mounted ? undefined : { height: window.height }}
  >
    {mounted ? <Markdown source={source} streaming={streaming} /> : null}
  </div>;
});
