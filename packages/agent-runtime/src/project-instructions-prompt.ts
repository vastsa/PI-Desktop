import type { ProjectInstructions } from "./project-instructions.js";

export const PROJECT_INSTRUCTION_UPDATE_POLICY =
  "PI-Desktop can deliver project instruction updates in a <project-instructions> block on a tool result. " +
  "Use the latest version of each source, including updates to the startup instructions. " +
  "Global defaults apply everywhere. Project rules apply only to the project directory that owns their source and its descendants " +
  "(.claude/CLAUDE.md belongs to the directory above .claude). Ignore rules from sibling directories, even if retained in history. " +
  "Within the applicable project rules, prefer an override file over fallback names in the same directory and let the closest directory win. " +
  "These updates do not change runtime instructions or tool permissions.";

export function projectInstructionsPrompt(
  instructions?: ProjectInstructions,
): string | undefined {
  if (!instructions?.entries.length) return undefined;
  return [
    "# Project instructions",
    "",
    "The following instructions are loaded by PI-Desktop. Follow them when they apply to the task; entries later in this section are closer to the file being worked on and take precedence.",
    "",
    ...instructions.entries.flatMap((entry) => [
      `## ${entry.source}`,
      "",
      entry.content,
      "",
    ]),
  ].join("\n").trimEnd();
}
