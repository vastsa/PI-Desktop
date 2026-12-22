use serde_json::{Map, Value};

const RETIRED_KEYS: &[&str] = &[
    "radialMenu",
    "sidebarRunningRail",
    "sidebarRecentSessionsFoldable",
    "autoCollapseSettledGroups",
    "smoothStreaming",
    "scheduledTasksEnabled",
    "recentSessionsPageSize",
];

fn invalid_mode(mode: &Value) -> bool {
    !matches!(mode.as_str(), Some("command-first" | "fully-folded"))
}

pub(crate) fn normalize(settings: &mut Map<String, Value>) {
    for key in RETIRED_KEYS {
        settings.remove(*key);
    }
    normalize_display_mode(settings);
}

pub(crate) fn normalize_display_mode(settings: &mut Map<String, Value>) {
    if let Some(mode) = settings.get_mut("transcriptDisplayMode") {
        if invalid_mode(mode) {
            *mode = Value::from("fully-folded");
        }
    }
}

pub(crate) fn invalid_field(settings: &Map<String, Value>) -> Option<&'static str> {
    if settings
        .get("transcriptDisplayMode")
        .is_some_and(invalid_mode)
    {
        return Some("transcriptDisplayMode");
    }
    RETIRED_KEYS
        .iter()
        .copied()
        .find(|key| settings.contains_key(*key))
}
