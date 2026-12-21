import rehypeKatex from "rehype-katex";
import rehypeRaw from "rehype-raw";
import rehypeSanitize, { defaultSchema } from "rehype-sanitize";
import type { Options } from "react-markdown";
import type { Transformer } from "unified";

type RawTree = ReturnType<ReturnType<typeof rehypeRaw>>;
type RawElement = Extract<RawTree["children"][number], { type: "element" }>;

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

const allowedTagNames = new Set(sanitizeSchema.tagNames);

function restorePlaceholder(node: RawElement, source: string, inPlaceholder: boolean) {
  const start = node.position?.start.offset;
  if (start === undefined || source[start] !== "<") return false;
  const nameEnd = start + 1 + node.tagName.length;
  const aliased = source[nameEnd] === "." || source[nameEnd] === "#";
  if (!aliased && (!inPlaceholder || allowedTagNames.has(node.tagName))) return false;
  if (source.slice(start + 1, nameEnd).toLowerCase() !== node.tagName) return false;
  const opener = /^<([^\s<>/]+)(\/?>)?/.exec(source.slice(start));
  if (!opener) return false;
  if (aliased) node.tagName = opener[1].toLowerCase();
  if (opener[2]) node.children.unshift({ type: "text", value: opener[0] });
  return aliased;
}

function rehypeNormalizeRawElements(): Transformer<RawTree> {
  return (tree, file) => {
    const source = file.toString();
    const parents: { parent: RawTree | RawElement; inPlaceholder: boolean }[] = [
      { parent: tree, inPlaceholder: false },
    ];
    while (parents.length) {
      const { parent: { children }, inPlaceholder } = parents.pop()!;
      for (let index = 0; index < children.length; index++) {
        const node = children[index];
        if (node.type !== "element") continue;
        const placeholder = restorePlaceholder(node, source, inPlaceholder);
        if (!node.children.length) continue;
        if (voidTagNames.has(node.tagName)) {
          children.splice(index + 1, 0, ...node.children);
          node.children = [];
        } else {
          parents.push({ parent: node, inPlaceholder: inPlaceholder || placeholder });
        }
      }
    }
  };
}

export const rehypePlugins = [
  rehypeRaw,
  rehypeNormalizeRawElements,
  [rehypeSanitize, sanitizeSchema],
  rehypeKatex,
] as NonNullable<Options["rehypePlugins"]>;
