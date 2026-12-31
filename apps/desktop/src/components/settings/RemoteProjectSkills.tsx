import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import type { UserSkillRecord } from "@pi-desktop/shared";
import { useHostCollection } from "../../hooks/use-host-collection";
import { api } from "../../lib/api";
import { IconBookOpen, IconRefresh } from "../icons";
import { CapabilityButton, CapabilityEmpty, CapabilityGroupHeader, CapabilityRow, projectCapabilityPath } from "./AgentCapabilityLayout";

type RemoteList = { projectPath: string; skills: UserSkillRecord[]; error?: string };

/** Load independently so an offline Host never blocks the local settings. */
export function useRemoteProjectSkills(projectPath: string | null) {
  const fetchRemote = useCallback(async (): Promise<RemoteList | null> => {
    if (!projectPath) return null;
    try {
      const { skills } = await api.listUserSkills({ level: "project", projectPath });
      return { projectPath, skills };
    } catch (error) {
      return { projectPath, skills: [], error: error instanceof Error ? error.message : String(error) };
    }
  }, [projectPath]);
  const { data, loading, refreshing, reload } = useHostCollection(fetchRemote, null, console.error);
  const current = data?.projectPath === projectPath ? data : null;
  return { skills: current?.skills ?? [], error: current?.error, busy: !current || loading || refreshing, reload };
}

export function RemoteProjectSkills({ directory, visible, remote }: {
  directory?: string;
  visible: UserSkillRecord[];
  remote: ReturnType<typeof useRemoteProjectSkills>;
}) {
  const { t } = useTranslation();
  const { busy, error, reload } = remote;
  const label = t("settings.remoteSkillsReadOnly");
  return (
    <>
      <CapabilityGroupHeader
        label={label}
        path={directory ? projectCapabilityPath(directory, "skills") : undefined}
        count={visible.length}
        action={
          <CapabilityButton busy={busy} onClick={() => void reload()}>
            <IconRefresh size={14} />
            {t(error ? "settings.remoteSkillsRetry" : "settings.remoteSkillsRefresh")}
          </CapabilityButton>
        }
      />
      {busy ? (
        <CapabilityEmpty message={t("settings.loadingCapabilities")} />
      ) : error !== undefined ? (
        <CapabilityEmpty
          message={t(error === "REMOTE_SKILLS_UNSUPPORTED" ? "settings.remoteSkillsUpgrade" : "settings.remoteSkillsFailed")}
          hint={/^[A-Z_]{1,64}$/.test(error) && error !== "REMOTE_SKILLS_UNSUPPORTED" ? error : undefined}
        />
      ) : !visible.length ? (
        <CapabilityEmpty message={t(remote.skills.length ? "settings.capabilityNoMatches" : "settings.skillsEmpty")} />
      ) : visible.map((skill) => (
        <CapabilityRow
          key={skill.id}
          glyph={<IconBookOpen size={16} />}
          name={skill.name || skill.id}
          off={!skill.enabled}
          badges={<span className="agent-capability-badge is-level">{label}</span>}
          description={skill.description || t("settings.noCapabilityDescription")}
          actions={null}
        />
      ))}
    </>
  );
}
