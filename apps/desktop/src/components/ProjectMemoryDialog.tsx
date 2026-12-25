import { useEffect, useRef, useState } from "react";
import { portalToBody } from "../lib/portal-visibility";
import { useTranslation } from "react-i18next";
import { useBlockingOverlay } from "../lib/blocking-overlay";
import type { ProjectMemory, ProjectMemoryEntry } from "@pi-desktop/shared";
import { api } from "../lib/api";
import { OverlayBackdrop, Button, Input, Textarea, TooltipButton } from "./ui";
import { IconClose, IconPlus, IconSparkles, IconTrash } from "./icons";

function newEntry(): ProjectMemoryEntry {
  const id =
    globalThis.crypto?.randomUUID?.() ??
    "memory-" + Date.now() + "-" + Math.random().toString(36).slice(2);
  return { id, title: "", content: "" };
}

function entriesFromMemory(memory: ProjectMemory): ProjectMemoryEntry[] {
  if (memory.entries) return memory.entries;
  return memory.content.trim()
    ? [{ id: "legacy-project-memory", title: "", content: memory.content.trim() }]
    : [];
}

function normalizeEntries(entries: ProjectMemoryEntry[]): ProjectMemoryEntry[] {
  return entries
    .map((entry) => ({
      id: entry.id.trim(),
      title: entry.title.trim(),
      content: entry.content.trim(),
    }))
    .filter((entry) => entry.content.length > 0);
}

function entriesEqual(left: ProjectMemoryEntry[], right: ProjectMemoryEntry[]) {
  return JSON.stringify(left) === JSON.stringify(right);
}

export function ProjectMemoryDialog({
  project,
  onClose,
  onSaved,
  onError,
}: {
  project: { name: string; path: string; groupId?: string; legacy?: boolean };
  onClose: () => void;
  onSaved: () => void;
  onError: (error: unknown) => void;
}) {
  useBlockingOverlay();
  const { t } = useTranslation();
  const [memory, setMemory] = useState<ProjectMemory | null>(null);
  const [entries, setEntries] = useState<ProjectMemoryEntry[]>([]);
  const [savedEntries, setSavedEntries] = useState<ProjectMemoryEntry[]>([]);
  const [saving, setSaving] = useState(false);
  const listRef = useRef<HTMLDivElement | null>(null);
  const pendingFocusIdRef = useRef<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const load = project.groupId && !project.legacy
      ? api.getProjectGroupMemory(project.groupId)
      : api.getProjectMemory(project.path);
    void load.then((result) => {
      if (cancelled) return;
      const loadedEntries = entriesFromMemory(result.memory);
      setMemory(result.memory);
      setEntries(loadedEntries);
      setSavedEntries(loadedEntries);
    }).catch((error) => {
      if (!cancelled) onError(error);
    });
    return () => {
      cancelled = true;
    };
  }, [project.groupId, project.legacy, project.path]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !saving) onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose, saving]);

  const updateEntry = (id: string, patch: Partial<ProjectMemoryEntry>) => {
    setEntries((current) =>
      current.map((entry) => (entry.id === id ? { ...entry, ...patch } : entry)),
    );
  };

  const addEntry = () => {
    const created = newEntry();
    pendingFocusIdRef.current = created.id;
    setEntries((current) => [...current, created]);
  };

  useEffect(() => {
    const targetId = pendingFocusIdRef.current;
    if (!targetId) return;
    const selector = `[data-memory-entry="${CSS.escape(targetId)}"] input`;
    const input = listRef.current?.querySelector<HTMLInputElement>(selector);
    if (input) {
      input.focus();
      input.scrollIntoView({ block: "nearest" });
      pendingFocusIdRef.current = null;
    }
  }, [entries]);

  const save = async () => {
    const normalized = normalizeEntries(entries);
    setSaving(true);
    try {
      const result = project.groupId && !project.legacy
        ? await api.saveProjectGroupMemory(project.groupId, normalized)
        : await api.saveProjectMemory(project.path, normalized);
      const saved = entriesFromMemory(result.memory);
      setMemory(result.memory);
      setEntries(saved);
      setSavedEntries(saved);
      onSaved();
    } catch (error) {
      onError(error);
    } finally {
      setSaving(false);
    }
  };

  const dirty = memory !== null && !entriesEqual(entries, savedEntries);
  const dialog = (
    <OverlayBackdrop
      className="overlay project-instructions-dialog-overlay"
      role="presentation"
      onClick={() => {
        if (!saving) onClose();
      }}
    >
      <div
        className="dialog project-instructions-dialog project-memory-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="project-memory-dialog-title"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="project-instructions-dialog-head">
          <div className="project-memory-dialog-head-main">
            <span className="project-memory-dialog-icon" aria-hidden>
              <IconSparkles size={17} />
            </span>
            <div className="project-memory-dialog-head-copy">
              <div className="project-memory-dialog-title-row">
                <h3 id="project-memory-dialog-title" className="project-instructions-dialog-title">
                  {t("project.editMemory")}
                </h3>
                <span className="project-memory-dialog-project-pill" title={project.name}>
                  {project.name}
                </span>
              </div>
              <p className="project-memory-dialog-description">{t("project.memoryDescription")}</p>
            </div>
          </div>
          <TooltipButton
            type="button"
            className="project-instructions-dialog-close"
            tooltip={t("settings.cancel")}
            ariaLabel={t("settings.cancel")}
            disabled={saving}
            onClick={onClose}
          >
            <IconClose size={16} />
          </TooltipButton>
        </div>
        {memory === null ? (
          <div className="project-memory-dialog-empty is-loading" aria-live="polite">
            <span className="route-pending-indicator" aria-hidden />
            <span>{t("common.loading")}</span>
          </div>
        ) : entries.length > 0 ? (
          <>
            <div className="project-memory-dialog-toolbar">
              <span className="project-memory-dialog-count">
                {t("project.memoryCount", { count: entries.length })}
              </span>
              <Button
                type="button"
                size="sm"
                variant="secondary"
                disabled={saving}
                onClick={addEntry}
              >
                <IconPlus size={14} aria-hidden />
                {t("project.memoryAdd")}
              </Button>
            </div>
            <div className="project-memory-dialog-list" role="list" ref={listRef}>
              {entries.map((entry, index) => (
                <article
                  className="project-memory-card"
                  key={entry.id}
                  data-memory-entry={entry.id}
                  role="listitem"
                >
                  <div className="project-memory-card-head">
                    <span className="project-memory-entry-index" aria-hidden>
                      {index + 1}
                    </span>
                    <Input
                      value={entry.title}
                      placeholder={t("project.memoryEntryTitle")}
                      aria-label={t("project.memoryEntryTitle")}
                      disabled={saving}
                      onChange={(event) => updateEntry(entry.id, { title: event.target.value })}
                    />
                    <TooltipButton
                      type="button"
                      className="project-memory-remove"
                      tooltip={t("project.memoryRemove")}
                      ariaLabel={t("project.memoryRemove")}
                      disabled={saving}
                      onClick={() =>
                        setEntries((current) => current.filter((item) => item.id !== entry.id))
                      }
                    >
                      <IconTrash size={15} />
                    </TooltipButton>
                  </div>
                  <Textarea
                    className="project-memory-entry-content"
                    value={entry.content}
                    placeholder={t("project.memoryEntryContent")}
                    aria-label={t("project.memoryEntryContent")}
                    disabled={saving}
                    onChange={(event) => updateEntry(entry.id, { content: event.target.value })}
                  />
                </article>
              ))}
            </div>
          </>
        ) : (
          <div className="project-memory-dialog-empty">
            <span className="project-memory-dialog-empty-icon" aria-hidden>
              <IconSparkles size={18} />
            </span>
            <div className="project-memory-dialog-empty-title">{t("project.memoryEmpty")}</div>
            <Button
              type="button"
              size="sm"
              variant="secondary"
              disabled={saving}
              onClick={addEntry}
            >
              <IconPlus size={14} aria-hidden />
              {t("project.memoryAdd")}
            </Button>
          </div>
        )}
        <div className="project-memory-dialog-footer">
          <div className="project-memory-dialog-hint">{t("project.memoryHint")}</div>
          <div className="project-instructions-dialog-actions">
            <Button variant="ghost" disabled={saving} onClick={onClose}>
              {t("settings.cancel")}
            </Button>
            <Button variant="primary" disabled={!dirty || saving} onClick={() => void save()}>
              {saving ? t("project.memorySaving") : t("project.memorySave")}
            </Button>
          </div>
        </div>
      </div>
    </OverlayBackdrop>
  );

  return portalToBody(dialog);
}
