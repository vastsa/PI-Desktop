import { Component, type ReactNode } from "react";
import { useTranslation } from "react-i18next";

export function MarkdownPlainText({ source, offset = 0, reason }: {
  source: string;
  offset?: number;
  reason: "size" | "error";
}) {
  const { t } = useTranslation();
  return (
    <div className="markdown-plain-fallback" data-source-start={offset} data-source-end={offset + source.length}>
      <div role="status">
        {reason === "error" ? t("chat.markdownRenderFailed") : t("chat.markdownPlainTextFallback")}
      </div>
      <pre>{source}</pre>
    </div>
  );
}

type BoundaryProps = { source: string; children: ReactNode };
type BoundaryState = { failed: boolean };

export class MarkdownBoundary extends Component<BoundaryProps, BoundaryState> {
  state = { failed: false };

  static getDerivedStateFromError(): BoundaryState {
    return { failed: true };
  }

  componentDidCatch(error: unknown) {
    console.warn("[markdown] Rendering failed; showing plain text", {
      sourceLength: this.props.source.length,
      errorType: error instanceof Error ? error.name : typeof error,
    });
  }

  componentDidUpdate(previous: BoundaryProps, previousState: BoundaryState) {
    if (previousState.failed && previous.source !== this.props.source) {
      this.setState({ failed: false });
    }
  }

  render() {
    return this.state.failed
      ? <MarkdownPlainText source={this.props.source} reason="error" />
      : this.props.children;
  }
}
