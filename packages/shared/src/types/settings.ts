/** Shared public types grouped by the owning application domain. */
import type { CommandShellId } from "../command-shells.js";
import type { KeybindingOverrides } from "../keyboard-shortcuts.js";
import type { NetworkProxySettings } from "../network-proxy.js";
import type { NetworkPolicySettings } from "../network-policy.js";
import type { ContextCompactionSettings } from "./sessions.js";
import type { Mode } from "./common.js";
import type { GlobalPermissionMode } from "./permissions.js";
import type { PluginMarketSource } from "./plugins.js";
import type { SpeechSettings } from "./speech.js";
import type { ThinkingLevel } from "./models.js";
import type { UpdatePreference } from "./platform.js";
import type { LiveVoiceSettings } from "./live-voice.js";

export type ThemePreference = "system" | "light" | "dark" | `plugin:${string}`;

/**
 * What a TypeSafe key check answered.
 *
 * `ok` means the classifier answered this key at its own address. A refusal
 * carries the HTTP `status` and `message` when TypeSafe sent one; `message` is
 * provider text with the key already redacted.
 */
export type JevKeyCheckResult = {
  ok: boolean;
  status?: number;
  message?: string;
};

/**
 * What closing the main window does on Windows/Linux. macOS keeps the native
 * Dock lifecycle and never consults this preference.
 * - `ask`: transient unset state — the first close prompts once; after a
 *   choice is made it is remembered permanently and cannot be reverted
 * - `tray`: hide to the system tray; the app keeps running in the background
 * - `quit`: close the window and exit the app (legacy behavior)
 */
export type CloseBehavior = "ask" | "tray" | "quit";

export type TranscriptDisplayMode = "flat" | "command-first" | "fully-folded";

/**
 * How subagents are presented in the transcript (issue #2549).
 *
 * - `transcript` (default, "Topology"): each fan-out is a main-agent card
 *   linked to one node per delegate.
 * - `rows` ("Single rows"): each delegation is its own card with the
 *   delegate's avatar, live status, model and description. Selecting it
 *   opens the delegate's Work panel record.
 *
 * The retired `bar` value (an avatar row above the composer) is still read
 * as `rows`, its closest transcript presentation, without rewriting the
 * stored value. Tool history, lifecycle rows and Work panel records are the
 * same in both styles.
 *
 * Presentation only: neither value changes what a delegate does or what the
 * host executes.
 */
export type SubagentStyle = "transcript" | "rows";

/**
 * Preferences for the user-supplied boot animation (D679 / ADR 0338).
 *
 * The file itself is never named here — it is discovered in
 * `<dataDir>/startup/` — so these are only the two choices discovery cannot
 * make: whether to play what it found, and whether a fast boot may cut the
 * playback short.
 */
export type StartupAnimationSettings = {
  /** `false` ignores a present file. Absent means play it. */
  enabled?: boolean;
  /**
   * End the animation as soon as the shell has its initial state, instead of
   * letting the video reach its last frame. Absent and `false` play it out,
   * which is the shipped behavior.
   */
  skipWhenReady?: boolean;
};

export type AppSettings = {
  imageGeneration?: import("../image-generation.js").ImageGenerationBinding | null;
  /** All models marked for image generation; absent falls back to imageGeneration. */
  imageGenerationModels?: import("../image-generation.js").ImageGenerationBinding[] | null;
  defaultProviderId?: string;
  defaultModelId?: string;
  /** Opt-in local Jarvis control; independent of the selected realtime voice. */
  jarvisEnabled?: boolean;
  /** Share a bounded read-only persistent queue snapshot at Live startup. */
  jarvisQueueEnabled?: boolean;
  /** Per-install update behavior; absent uses the package's safe default. */
  updatePreference?: UpdatePreference;
  /** Last manually announced release; kept local to avoid repeating notices. */
  lastNotifiedUpdateVersion?: string;
  /** Host speech bindings. Absent means voice actions stay disabled. */
  speech?: SpeechSettings;
  /** App-owned real-time voice bindings; separate from local dictation. */
  liveVoice?: LiveVoiceSettings;
  /** Granted native application control (ADR 0342); off and unbound by default. */
  computerUse?: import("../computer-use.js").ComputerUseSettings;
  defaultMode: Mode;
  /**
   * Keep retryable provider/network failures retrying until the request succeeds.
   * Absent and false use the bounded ten-retry policy.
   */
  infiniteProviderRetry?: boolean;
  /** Opt-in local background result delivery; absent means disabled. */
  backgroundJobContinuationEnabled?: boolean;
  /** Allow Agent mode to call TypeSafe Jev for explicit structured classifications. */
  jevEnabled?: boolean;
  /**
   * Offer the sandboxed `codemode` tool in Agent mode (ADR
   * codemode-sandbox-boundary). Off when absent.
   */
  codemodeEnabled?: boolean;
  /** Prevent idle system sleep while this desktop app runs; off when absent. */
  keepAwakeWhileRunning?: boolean;
  foregroundCacheWarmingEnabled?: boolean;
  /** Enable scheduled task UI, tools and new runs. Absent means enabled. */
  scheduledTasksEnabled?: boolean;
  /** Configured command shell for the agent Bash protocol tool. */
  defaultCommandShell?: CommandShellId;
  /** @deprecated Retained for one-time migration into pi.prompt-enhancement. */
  promptEnhancementCustomTemplate?: boolean;
  /** @deprecated Retained for one-time migration into pi.prompt-enhancement. */
  promptEnhancementUserTemplate?: string;
  /** @deprecated Retained for one-time migration into pi.prompt-enhancement. */
  promptEnhancementProviderId?: string;
  /** @deprecated Retained for one-time migration into pi.prompt-enhancement. */
  promptEnhancementModelId?: string;
  /** @deprecated Retained for one-time migration into pi.prompt-enhancement. */
  promptEnhancementThinkingLevel?: ThinkingLevel;
  defaultPermissionMode?: GlobalPermissionMode;
  theme: ThemePreference;
  /**
   * macOS only: keep the native `sidebar` vibrancy material behind a
   * transparent window surface. This is the shipped look, so absent and `true`
   * both mean translucent; `false` paints an opaque surface, which keeps the
   * window out of WindowServer's per-frame recomposition path (#1064) at the
   * cost of the desktop blur. Other platforms ignore it. Electron fixes
   * `transparent` when the window is created, so a change applies on the next
   * launch.
   */
  macosWindowTranslucency?: boolean;
  /**
   * User-supplied boot animation played from `<dataDir>/startup/` (D679).
   *
   * Absent means the feature is on but dormant: with no file in that directory
   * the boot surface stays the brand splash, which is why no field here has to
   * be written for an existing installation to behave as it always did.
   */
  startupAnimation?: StartupAnimationSettings;
  /** UI language; `auto` (and absent) follows the OS locale. */
  language?: "auto" | "en" | "zh-CN" | "zh-TW" | "tr" | "de" | "es" | "fr" | "ko" | "pt-BR";
  /**
   * Global UI font stack (CSS `font-family` value). Absent means the built-in
   * token stack; bundled open-source families and installed system families
   * are offered by the settings picker.
   */
  fontFamily?: string;
  /**
   * Transcript / markdown reply font stack (CSS `font-family` value) applied
   * to `--font-reply`. Absent and `""` both mean the built-in body stack —
   * system sans plus an explicit CJK tier — which is independent of
   * `fontFamily`, so choosing an interface font never changes the transcript.
   */
  replyFontFamily?: string;
  /**
   * Code/monospace font stack (CSS `font-family` value) applied to
   * `--font-mono`, independent of `fontFamily`, which styles the interface.
   * Absent and `""` both mean the bundled JetBrains Mono token stack, so a
   * stored value from an older build needs no migration.
   */
  codeFontFamily?: string;
  /**
   * Interface type scale (D343). `1` is the product `--text-*` ramp.
   * Absent means 1. Range 0.8–1.5 in 0.025 steps. Window zoom is independent.
   */
  fontScale?: number;
  /**
   * Reply type scale, applied only inside `.prose-chat` and the prompt
   * message bubbles. Absent inherits `fontScale`, so splitting the axes never
   * changes the size an existing installation already shows.
   */
  fontScaleReply?: number;
  /**
   * Show model reasoning in the transcript. Off keeps the live thinking
   * indicator visible and hides completed reasoning rows and excerpts; absent
   * falls back to the legacy `thinkingDisplayMode`. This is a presentation
   * preference only: it never changes model thinking levels, stored reasoning,
   * export, or execution, and it does not control turn-process folding.
   */
  showThinking?: boolean;
  /**
   * How the assistant turn's process is grouped in the transcript.
   *
   * - `flat`: one outer process disclosure, no nested activity groups.
   * - `command-first`: run rows stay standalone; other activity groups.
   * - `fully-folded`: the v0.20.0 layout; run rows join activity groups.
   *
   * Absent means `fully-folded`, preserving the released transcript layout.
   * This is presentation only and never changes tool execution or stored data.
   */
  transcriptDisplayMode?: TranscriptDisplayMode;
  /**
   * Fold a settled activity group by default (issue #2094).
   *
   * `false` keeps every settled group open; absent and `true` fold them, so a
   * completed turn expands to a compact list of what the agent did. There is no
   * other tier: the old "groups of up to four rows stay open" rule is gone,
   * because a switch labelled auto-collapse must not still collapse something.
   */
  autoCollapseSettledGroups?: boolean;
  /**
   * Fold reasoning that is no longer being generated (issue #2094).
   *
   * Only meaningful while `showThinking` renders reasoning rows. `false` keeps
   * every rendered Thinking row open; absent and `true` fold all of them except
   * the row the live turn is still streaming.
   */
  autoCollapseThinking?: boolean;
  /** Open the context card on entry to a local conversation. Missing means on. */
  sessionContextDefaultOpen?: boolean;
  /**
   * @deprecated Replaced by `transcriptDisplayMode`. Retained for persisted
   * settings and older clients; current rendering no longer reads it.
   */
  keepCommandsExpanded?: boolean;
  /**
   * @deprecated Retained for persisted-settings compatibility. New writes use
   * `showThinking`; this field is read only as a fallback when `showThinking`
   * is absent. An explicit `compact` hides reasoning; `detailed`, an unknown
   * value, or an absent field shows it.
   */
  thinkingDisplayMode?: "detailed" | "compact";
  /**
   * @deprecated Unreleased D343 px field. Reads migrate into `fontScale`
   * as `px / 14`; new writes persist `fontScale` instead.
   */
  fontSize?: number;
  enterToSend: boolean;
  /** Text length above which a plain-text paste becomes a session file reference. */
  largePasteThreshold?: number;
  /**
   * How many messages may wait in one chat's queue while it is already working.
   *
   * Absent means 8, the released RACP limit, so an existing installation keeps
   * the queue depth it has always had. The value is an integer in 1..50; a
   * persisted value that is not a number or falls outside that range reads as 8
   * rather than failing the settings read. Lowering it never discards messages
   * that are already queued — it only stops the next one from being admitted.
   */
  maxQueuedTurnsPerSession?: number;
  /**
   * @deprecated No longer read. Compaction derives its budgets from the model
   * window instead of exposing knobs; persisted values are ignored so a
   * session disabled long ago is not stuck without a switch to re-enable it.
   */
  contextCompaction?: ContextCompactionSettings;
  /** User overrides for the shared application shortcut map. */
  keybindings?: KeybindingOverrides;
  /** Unlocks the devtools console (settings button, F12, macOS View menu). */
  developerMode?: boolean;
  /** @deprecated Retained for persisted settings compatibility; the marketplace always uses the official source. */
  pluginMarketSource?: PluginMarketSource;
  /** @deprecated Retained for persisted settings compatibility and ignored by the marketplace. */
  pluginMarketCustomUrl?: string;
  /**
   * Outbound proxy for app-owned HTTP (D340). Absent means System: Chromium
   * follows the OS proxy; Node sidecar traffic stays direct unless Custom
   * is set. See `network-proxy.ts`.
   */
  networkProxy?: NetworkProxySettings;
  /**
   * Trust policy for the network endpoints the user enters themselves: how a
   * user-supplied model base URL, MCP server, or market source is judged.
   * Absent means the defaults in `network-policy.ts`.
   */
  networkPolicy?: NetworkPolicySettings;
  /**
   * Preferred destination when clicking HTTP/HTTPS links in chat messages.
   * `workpanel`: Preview in the Work Panel browser tab (default).
   * `external`: Open directly in the system's default web browser.
   */
  linkOpenTarget?: LinkOpenTarget;
  /**
   * Which context figure the composer ring and its summary lead with (D398).
   * `remaining` (default, absent) counts down from 100%; `used` counts up.
   * Color thresholds always follow remaining capacity, so the warning state
   * does not change meaning with this preference.
   */
  contextUsageDisplay?: ContextUsageDisplay;
  /**
   * Preferred centered chat band width in CSS px (D439). Absent means 760.
   * The live band is `min(available pane, this value)` so a squeezed sidebar
   * or work panel compresses without rewriting the preference.
   */
  chatContentMaxWidth?: number;
  /**
   * Opt-in smooth streaming display (D152 amendment). When enabled, incoming
   * stream chunks are released character-by-character through a
   * requestAnimationFrame loop instead of appearing as whole blocks.
   * Absent and true enable smooth rendering; false disables it. Automatically
   * disabled when the system prefers reduced motion.
   */
  smoothStreaming?: boolean;
  /**
   * Render inline interactive visualizations in the transcript (ADR
   * `gen-ui-inline-visualization`). Absent and false keep the feature off: the
   * system prompt carries no visualization directory, the
   * `pi-desktop/visualize` skill is withheld from the catalog and the `/` menu,
   * and an existing `::visualize` reference line is hidden without loading a
   * card. `true` opts in for local sessions; remote-host sessions stay without
   * it because their tools write on the remote machine.
   */
  inlineVisualizations?: boolean;
  /**
   * Subagent presentation; see `SubagentStyle`. An absent or unknown value
   * reads as `transcript` and a stored legacy `bar` reads as `rows`; reading
   * never persists either result.
   */
  subagentStyle?: SubagentStyle;
  /**
   * Prevent the display from sleeping while the app is running. Uses
   * Electron's `powerSaveBlocker` with `prevent-display-sleep` on all
   * platforms. Absent and false mean the system manages sleep normally.
   */
  preventScreenSleep?: boolean;
  /**
   * Sidebar project "running" affordances. The master switch gates both
   * sub-switches; absent means enabled — the renderer normalizes
   * `!== false` to on, so a fresh install shows the running badge and rail
   * until the user turns them off (#1749).
   */
  sidebarRunningIndicators?: boolean;
  /** Count badge beside a project name. On unless explicitly disabled. */
  sidebarRunningBadge?: boolean;
  /** Activity rail down the project group. On unless explicitly disabled. */
  sidebarRunningRail?: boolean;
  /**
   * Last-reply date shown at the right edge of session rows. Absent means
   * disabled, so a fresh install shows a clean sidebar until the user opts in.
   */
  sidebarSessionTime?: boolean;
  /**
   * How many recent sessions the sidebar lists per page (issue #2714).
   *
   * Absent means 10, the released page size, so an existing installation keeps
   * the list it has always shown. The value is an integer in 3..50; a persisted
   * value that is not a number or falls outside that range reads as 10 rather
   * than failing the settings read.
   */
  recentSessionsPageSize?: number;
  /**
   * Allow folding the sidebar's Recent sessions section (issues #2706 / #2811).
   *
   * Absent and `true` keep the fold control: the heading can fold the section,
   * and folding only hides the rows — it never changes which sessions exist, the
   * project groups below, or what the host has running. `false` removes the
   * control: the heading stays expanded and every row stays listed. The fold
   * itself is view state, so a section always opens expanded.
   */
  sidebarRecentSessionsFoldable?: boolean;
  /**
   * Per-module visibility for the left sidebar. Every module is shown unless
   * its key is explicitly `false`, so an absent object keeps the released
   * layout. Settings stays reachable regardless: it has no key here.
   */
  sidebarModules?: SidebarModulePreferences;
  /** Voice input settings (D-voice-runtime). */
  voice?: VoiceInputSettings;
  /**
   * Opt-in radial context menu for the empty transcript background. Absent
   * keeps the vertical menu; see `RadialMenuPreferences` for the direction
   * defaults.
   */
  radialMenu?: RadialMenuPreferences;
  onboardingDismissed: boolean;
};

export type ChineseVariant = "simplified" | "traditional-taiwan" | "traditional-hong-kong";

export type VoiceInputSettings = {
  enabled: boolean;
  /** Microphone device ID; null means system default. */
  deviceId: string | null;
  /** Language codes for recognition, e.g. ["zh", "en"]. */
  languages: string[];
  /** Chinese output variant. */
  chineseVariant: ChineseVariant;
  /** Catalog model ID. Empty string means no model selected yet. */
  modelId: string;
};

export type LinkOpenTarget = "workpanel" | "external";

export type ContextUsageDisplay = "remaining" | "used";

/**
 * Hideable sidebar modules. Child modules (a section's toolbar buttons) only
 * render while their parent section is visible.
 */
export type SidebarModuleId =
  | "newTask"
  | "scheduled"
  | "pluginMarket"
  | "pinnedSessions"
  | "sessions"
  | "sessionSort"
  | "newSession"
  | "projects"
  | "newProject"
  | "projectNewTask"
  | "buildVersion";

/** `false` hides a module; absent or `true` shows it. */
export type SidebarModulePreferences = Partial<Record<SidebarModuleId, boolean>>;

/**
 * One action the transcript background radial menu can place on a direction.
 * `none` leaves that direction empty, so a ring can carry fewer than four
 * actions without inventing a fifth one.
 */
export type RadialMenuAction =
  | "copy-conversation"
  | "select-conversation"
  | "copy-last-answer"
  | "scroll-top"
  | "scroll-bottom"
  | "open-browser"
  | "open-work-panel"
  | "open-project-folder"
  | "none";

export type RadialMenuDirection = "up" | "right" | "down" | "left";

/**
 * Per-direction placement for the transcript background radial menu.
 * Absent fields fall back to the released defaults; `enabled` is opt-in, so an
 * absent object keeps the vertical context menu every existing build ships.
 */
export type RadialMenuPreferences = {
  enabled?: boolean;
  up?: RadialMenuAction;
  right?: RadialMenuAction;
  down?: RadialMenuAction;
  left?: RadialMenuAction;
};
