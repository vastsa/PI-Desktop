import { useTranslation } from "react-i18next";
import { IconFileText, IconGlobe, IconTrash } from "../../components/icons";
import {
  SCHEDULED_TEMPLATES,
  scheduledTemplateCadence,
  type ScheduledTemplate,
} from "./scheduled-templates";

const TEMPLATE_ICONS = {
  trash: IconTrash,
  file: IconFileText,
  globe: IconGlobe,
} as const;

/**
 * "Start from a template" cards under the empty scheduled workspace. Each card
 * is one button that opens the existing create form with the template filled
 * in; it never persists a task on its own. Rendered only by the page, and only
 * while the loaded task list is empty, the editor is closed, and no error is
 * showing.
 */
export function ScheduledTemplates({
  onUse,
}: {
  onUse: (template: ScheduledTemplate) => void;
}) {
  const { t } = useTranslation();
  return (
    <section className="scheduled-templates" aria-labelledby="scheduled-templates-title">
      <h3 className="scheduled-templates-title" id="scheduled-templates-title">
        {t("scheduled.templatesTitle")}
      </h3>
      <div className="scheduled-templates-grid">
        {SCHEDULED_TEMPLATES.map((template) => {
          const Icon = TEMPLATE_ICONS[template.icon];
          return (
            <button
              key={template.id}
              type="button"
              className="scheduled-template-card"
              data-template={template.id}
              onClick={() => onUse(template)}
            >
              <span className="scheduled-template-head">
                <span className="scheduled-template-icon" aria-hidden>
                  <Icon size={16} />
                </span>
                <span className="scheduled-template-title">{t(template.titleKey)}</span>
              </span>
              <span className="scheduled-template-cadence">
                {scheduledTemplateCadence(t, template)}
              </span>
              <span className="scheduled-template-desc">{t(template.descKey)}</span>
              <span className="scheduled-template-use">
                {t("scheduled.templateUse")} →
              </span>
            </button>
          );
        })}
      </div>
    </section>
  );
}
