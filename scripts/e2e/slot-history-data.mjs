export const histories = [
  { id: "Prose", count: 10240, language: null, tokens: 1095276, sha256: "fe0a092ec09b1010bac5660c1dfbe0494158fb1300ad50f01af212b036548f79" },
  { id: "Parser", count: 12288, language: "js", tokens: 1337335, sha256: "c72eec23a61719066cd54914b8ec8e0c8d671303f697901d050a50a664ec12b4" },
  { id: "Formatter", count: 16384, language: "python", tokens: 1785327, sha256: "87ab4c02f7d4ee353dd75191fb27de4aa25232ae85404a2ef980ea653079c9cc" },
];

const paragraph = "The stream stayed responsive while the history loaded. The reader returned to the same reply. ".repeat(6);
const examples = {
  js: "```js\nconst names = rows.map(row => row.name.trim());\n```",
  python: "```python\nnames = [row.name.strip() for row in rows]\n```",
};

export function body({ count, language }, index) {
  if (index === count - 1) return "Checking boundary cases.";
  if (index === count - 2) return "What happens if the list is empty?";
  if (index === count - 3) return language ? `Trim each name before displaying the list.\n\n${examples[language]}` : "Keep the original order.";
  if (index === count - 4) return "How should we display the names?";
  const code = language && index >= 64 && index % 8 === 5 ? `\n\n${examples[language]}` : "";
  return `Record ${String(index).padStart(6, "0")}\n\n${paragraph.trimEnd()}${code}`;
}
