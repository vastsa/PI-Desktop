import rehypeKatex from "rehype-katex";
import rehypeRaw from "rehype-raw";
import rehypeSanitize, { defaultSchema } from "rehype-sanitize";
import type { Options } from "react-markdown";

type HastNode = {
  type: string;
  tagName?: string;
  children?: HastNode[];
};

// Only explicitly rendered media elements and the code classes KaTeX needs
// extend the default schema. Raw HTML always passes through this sanitizer.
const sanitizeSchema = {
  ...defaultSchema,
  attributes: {
    ...defaultSchema.attributes,
    code: [["className", /^language-./, "math-inline", "math-display"]],
    img: [...(defaultSchema.attributes?.img || []), "src", "alt", "title", "className"],
    audio: ["src", "controls", "preload", "className"],
    video: ["src", "controls", "preload", "className", "poster"],
    source: ["src", "type"],
  },
  tagNames: [...(defaultSchema.tagNames || []), "audio", "video", "source"],
};

/*
 * Issue #2936: `rehype-raw` attaches the text that follows a malformed void
 * tag (for example `<input.json>` inside a pseudo-XML block parses as
 * `<input class="json">`) as children of that element. HTML void elements
 * cannot carry children and React rejects them with error #137, so hoist the
 * children to siblings before sanitization, matching how a browser parser
 * would leave the following text outside the void element.
 */
const voidTagNames = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);

export function rehypeHoistVoidChildren() {
  const hoist = (node: HastNode): HastNode[] => {
    if (!node.children) return [node];
    const expanded: HastNode[] = [];
    for (const child of node.children) {
      expanded.push(...hoist(child));
    }
    node.children = expanded;
    if (
      node.type === "element" &&
      node.tagName &&
      voidTagNames.has(node.tagName) &&
      expanded.length > 0
    ) {
      delete node.children;
      return [node, ...expanded];
    }
    return [node];
  };
  return (tree: HastNode) => {
    if (tree.children) tree.children = tree.children.flatMap(hoist);
  };
}

export const rehypePlugins = [
  rehypeRaw,
  rehypeHoistVoidChildren,
  [rehypeSanitize, sanitizeSchema],
  rehypeKatex,
] as NonNullable<Options["rehypePlugins"]>;
