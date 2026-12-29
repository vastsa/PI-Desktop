import type { TFunction } from "i18next";
import type { ScheduledTask } from "@pi-desktop/shared";
import { cadenceHasClock, cadenceLabel } from "./scheduled-labels";
import { formatScheduleClock } from "./scheduled-format";

/**
 * A starter recipe for the empty scheduled workspace. Templates only prefill
 * the existing create form: nothing is persisted until the user saves, and
 * execution settings (project, permission, model, conversation mode) keep the
 * editor defaults so a template never decides what the task may touch.
 */
export type ScheduledTemplate = {
  id: "worktree" | "weekly-report" | "github";
  icon: "trash" | "file" | "globe";
  titleKey: string;
  descKey: string;
  promptKey: string;
  cadence: ScheduledTask["cadence"];
  schedule: NonNullable<ScheduledTask["schedule"]>;
};

/** Monday = 0, matching the stored `schedule.weekdays` numbering. */
export const SCHEDULED_TEMPLATES: readonly ScheduledTemplate[] = [
  {
    id: "worktree",
    icon: "trash",
    titleKey: "scheduled.templateWorktreeTitle",
    descKey: "scheduled.templateWorktreeDesc",
    promptKey: "scheduled.templateWorktreePrompt",
    cadence: "weekly",
    schedule: { hour: 22, minute: 0, weekday: 6, weekdays: [6] },
  },
  {
    id: "weekly-report",
    icon: "file",
    titleKey: "scheduled.templateWeeklyTitle",
    descKey: "scheduled.templateWeeklyDesc",
    promptKey: "scheduled.templateWeeklyPrompt",
    cadence: "weekly",
    schedule: { hour: 19, minute: 0, weekday: 4, weekdays: [4] },
  },
  {
    id: "github",
    icon: "globe",
    titleKey: "scheduled.templateGithubTitle",
    descKey: "scheduled.templateGithubDesc",
    promptKey: "scheduled.templateGithubPrompt",
    cadence: "daily",
    schedule: { hour: 9, minute: 0, weekday: 0 },
  },
];

export type ScheduledTemplateDraft = Pick<ScheduledTask, "title" | "prompt" | "cadence" | "schedule">;

/** The create-form values a template prefills, localized at the moment of use. */
export function scheduledTemplateDraft(t: TFunction, template: ScheduledTemplate): ScheduledTemplateDraft {
  return {
    title: t(template.titleKey),
    prompt: t(template.promptKey),
    cadence: template.cadence,
    // Copy the schedule so the form state never aliases the read-only
    // template table with its `weekdays` array.
    schedule: {
      ...template.schedule,
      ...(template.schedule.weekdays ? { weekdays: [...template.schedule.weekdays] } : {}),
    },
  };
}

/**
 * The card's cadence line, derived from the template's own cadence/schedule
 * through the same labels the task rail uses, so the card cannot drift from
 * the values the editor saves.
 */
export function scheduledTemplateCadence(t: TFunction, template: ScheduledTemplate): string {
  const task = { cadence: template.cadence, schedule: template.schedule } as ScheduledTask;
  const cadence = cadenceLabel(t, task);
  const clock = cadenceHasClock(template.cadence) ? formatScheduleClock(template.schedule) : null;
  return clock ? `${cadence} · ${clock}` : cadence;
}

/**
 * Whether the empty-state template cards may render. Only a loaded, empty task
 * list with no open editor and no error shows them; a loading list, a failed
 * read, an existing task, or an open editor hides the whole section.
 */
export function scheduledTemplatesVisible(state: {
  loaded: boolean;
  taskCount: number;
  editorOpen: boolean;
  error: string;
}): boolean {
  return state.loaded && state.taskCount === 0 && !state.editorOpen && !state.error;
}
