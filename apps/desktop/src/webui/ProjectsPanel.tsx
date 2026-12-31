/**
 * Projects for a paired browser. Desktop's own page also arranges its sidebar
 * and opens folders in the file manager; pins, archive and conversations are on
 * the WebUI's home page. The dialogs are Desktop's.
 */
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import type { ProjectGroupRecord, SessionSummary } from "@pi-desktop/shared";
import { ProjectDeleteDialog } from "../components/ProjectDeleteDialog";
import { ProjectEditDialog } from "../components/ProjectEditDialog";
import { ProjectInstructionsDialog } from "../components/ProjectInstructionsDialog";
import { ProjectMemoryDialog } from "../components/ProjectMemoryDialog";
import { Button, Input } from "../components/ui";
import { SettingsCard, SettingsRow } from "../features/settings/primitives";
import { api } from "../lib/api";
import { useAppStore } from "../stores/app-store";

type Open = { kind: "edit" | "instructions" | "memory" | "delete"; group: ProjectGroupRecord };
const folderName = (path: string) => path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;

export function ProjectsPanel() {
  const { t } = useTranslation();
  const showToast = useAppStore((state) => state.showToast);
  const [groups, setGroups] = useState<ProjectGroupRecord[] | null>(null);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [open, setOpen] = useState<Open | null>(null);
  const [url, setUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const fail = useCallback((error: unknown) => showToast(error instanceof Error ? error.message : String(error), { variant: "error" }), [showToast]);
  const refresh = useCallback(async () => {
    try {
      const [listed, all] = await Promise.all([api.listProjectGroups(), api.listSessions()]);
      setGroups(listed.groups);
      setSessions(all.sessions);
    } catch (error) {
      fail(error);
    }
  }, [fail]);
  useEffect(() => {
    void refresh();
    return api.onSessionsChanged(() => void refresh());
  }, [refresh]);

  const run = async (work: (folder: string) => Promise<void>) => {
    setBusy(true);
    try {
      const { folders } = await api.pickProjectFolders();
      if (!folders[0]) return;
      await work(folders[0]);
      await refresh();
    } catch (error) {
      fail(error);
    } finally {
      setBusy(false);
    }
  };
  const add = () => run(async (folder) => { await api.createProjectGroup(folderName(folder), [folder]); });
  const clone = (event: FormEvent) => {
    event.preventDefault();
    void run(async (folder) => {
      const cloned = await api.cloneProjectInto(url.trim(), folder);
      await api.createProjectGroup(cloned.name, [cloned.path]);
      setUrl("");
    });
  };
  const target = open && { name: open.group.name, path: open.group.primaryPath, groupId: open.group.id, legacy: open.group.legacy };
  const close = () => setOpen(null);

  return (
    <div className="settings-stack">
      <SettingsCard>
        <SettingsRow title={t("project.add")}>
          <Button variant="primary" disabled={busy} onClick={() => void add()}>{t("project.createAddFolder")}</Button>
        </SettingsRow>
        <SettingsRow title={t("project.clone")} description={t("project.cloneUrlHint")}>
          <form className="webui-project-clone" onSubmit={clone}>
            <Input value={url} onChange={(event) => setUrl(event.target.value)} aria-label={t("project.clone")} placeholder={t("project.cloneUrlPlaceholder")}
              inputMode="url" autoComplete="off" autoCapitalize="off" spellCheck={false} disabled={busy} />
            <Button type="submit" variant="secondary" disabled={busy || !url.trim()}>{busy ? t("common.loading") : t("project.cloneAction")}</Button>
          </form>
        </SettingsRow>
      </SettingsCard>
      <SettingsCard>
        {groups?.length ? groups.map((group) => (
          <SettingsRow key={group.id} title={group.name} detail={group.roots.map(({ path }) => path).join("\n") || group.primaryPath}>
            <div className="webui-project-actions">
              <Button size="sm" variant="secondary" onClick={() => setOpen({ kind: "edit", group })}>{t("project.edit")}</Button>
              {group.remote ? null : <Button size="sm" variant="secondary" onClick={() => setOpen({ kind: "instructions", group })}>{t("project.editInstructions")}</Button>}
              <Button size="sm" variant="secondary" onClick={() => setOpen({ kind: "memory", group })}>{t("project.editMemory")}</Button>
              <Button size="sm" variant="ghost" onClick={() => setOpen({ kind: "delete", group })}>{t("project.delete")}</Button>
            </div>
          </SettingsRow>
        )) : <p className="settings-hint" role="status">{t(groups ? "project.noProjects" : "common.loading")}</p>}
      </SettingsCard>
      {open?.kind === "edit" ? <ProjectEditDialog project={{ ...target!, roots: open.group.roots }} onClose={close} onSaved={() => void refresh()} onError={fail} /> : null}
      {open?.kind === "instructions" ? <ProjectInstructionsDialog project={target!} onClose={close} onError={fail} onSaved={() => showToast(t("project.instructionsSaved"), { variant: "success" })} /> : null}
      {open?.kind === "memory" ? <ProjectMemoryDialog project={target!} onClose={close} onError={fail} onSaved={() => showToast(t("project.memorySaved"), { variant: "success" })} /> : null}
      {open?.kind === "delete" ? (
        <ProjectDeleteDialog
          project={{
            name: open.group.name, path: open.group.primaryPath, deleteGroup: !open.group.legacy && open.group.roots.length > 1,
            sessionCount: sessions.filter(({ projectPath }) => projectPath === open.group.primaryPath || open.group.roots.some(({ path }) => path === projectPath)).length,
          }}
          runningSessionIds={[]}
          onClose={close}
          onDeleted={() => { close(); showToast(t("project.deleted", { name: open.group.name }), { variant: "success" }); return refresh(); }}
          onError={fail}
        />
      ) : null}
    </div>
  );
}
