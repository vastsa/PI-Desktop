//! Goal state, RPC parameters and wire shapes
//! (`packages/shared/src/types/session-goal.ts`).

use serde::Deserialize;
use serde_json::{json, Value};

use crate::db::ms_to_ts;

/// Character bound for `objective` and `acceptance`, mirrored by the table
/// `CHECK` constraints so Rust and SQLite agree on what is storable.
pub const MAX_TEXT_BYTES: usize = 8000;
/// Largest turn budget a caller may ask for.
pub const MAX_TURNS: i64 = 10_000;
/// Largest safe JavaScript integer; persisted counters never exceed it.
pub const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;
/// Upper bound of one `list_due_goals` page.
pub const DUE_LIST_LIMIT: usize = 50;

/// `active` and `paused` may still run; `achieved` and `abandoned` are final.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum GoalStatus {
    Active,
    Paused,
    Achieved,
    Abandoned,
}

impl GoalStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Active => "active",
            Self::Paused => "paused",
            Self::Achieved => "achieved",
            Self::Abandoned => "abandoned",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        Some(match value {
            "active" => Self::Active,
            "paused" => Self::Paused,
            "achieved" => Self::Achieved,
            "abandoned" => Self::Abandoned,
            _ => return None,
        })
    }

    /// A closed goal accepts no further status, edit or usage-driven decision.
    pub fn is_terminal(self) -> bool {
        matches!(self, Self::Achieved | Self::Abandoned)
    }
}

/// The session's single persisted goal.
#[derive(Debug, Clone, PartialEq)]
pub struct SessionGoal {
    pub session_id: String,
    pub objective: String,
    pub acceptance: Option<String>,
    pub acceptance_revision: i64,
    pub status: GoalStatus,
    /// Compare-and-swap token; every committed change bumps it.
    pub revision: i64,
    pub max_turns: Option<i64>,
    pub max_tokens: Option<i64>,
    pub turns_used: i64,
    pub tokens_used: i64,
    pub elapsed_ms: i64,
    /// Epoch ms after which the Host may resume the goal; `None` means never.
    pub next_due_at: Option<i64>,
    /// Identity of the scheduled checkpoint, independent of goal edits.
    pub due_id: Option<String>,
    /// The staged-mode run that last carried this goal.
    pub last_run_id: Option<String>,
    /// Usage counts of `last_run_id` at the last checkpoint. A new run starts
    /// from zero, so its usage must be measured against a zero baseline.
    pub run_base_turns: i64,
    pub run_base_tokens: i64,
    pub run_base_elapsed_ms: i64,
    /// The progress statement of the most recent checkpoint; `None` when the
    /// model never wrote one.
    pub last_note: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

impl SessionGoal {
    /// `SessionGoal` wire shape. Nullable fields stay present so a client never
    /// mistakes "cleared" for "not versioned by this Host".
    pub fn wire(&self) -> Value {
        json!({
            "sessionId": self.session_id,
            "objective": self.objective,
            "acceptance": self.acceptance,
            "acceptanceRevision": self.acceptance_revision,
            "status": self.status.as_str(),
            "revision": self.revision,
            "maxTurns": self.max_turns,
            "maxTokens": self.max_tokens,
            "turnsUsed": self.turns_used,
            "tokensUsed": self.tokens_used,
            "elapsedMs": self.elapsed_ms,
            "nextDueAt": self.next_due_at,
            "dueId": self.due_id,
            "lastRunId": self.last_run_id,
            "lastNote": self.last_note,
            "createdAt": ms_to_ts(self.created_at),
            "updatedAt": ms_to_ts(self.updated_at),
        })
    }
}

/// `goals.get` / `goals.clear`.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SessionParams {
    pub session_id: String,
}

/// `{ maxTurns, maxTokens }`; `null` is unlimited.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GoalBudget {
    #[serde(default)]
    pub max_turns: Option<i64>,
    #[serde(default)]
    pub max_tokens: Option<i64>,
}

/// `goals.start`.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StartParams {
    pub session_id: String,
    pub objective: String,
    #[serde(default)]
    pub acceptance: Option<String>,
    #[serde(default)]
    pub budget: Option<GoalBudget>,
}

/// `goals.update`: only the fields present are written; an explicit `null`
/// clears a nullable field while an omitted field is left alone.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UpdateParams {
    pub session_id: String,
    pub expected_revision: i64,
    #[serde(default)]
    pub objective: Option<String>,
    #[serde(default, deserialize_with = "nullable")]
    pub acceptance: Option<Option<String>>,
    #[serde(default, deserialize_with = "nullable")]
    pub max_turns: Option<Option<i64>>,
    #[serde(default, deserialize_with = "nullable")]
    pub max_tokens: Option<Option<i64>>,
}

/// Identity of the checkpoint observed by the scheduler. Setting a deadline
/// or recording the carrying run does not bump the goal revision.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DueSnapshot {
    pub revision: i64,
    pub next_due_at: i64,
    pub due_id: String,
    pub last_run_id: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ResumeDueParams {
    pub session_id: String,
    pub expected_due: DueSnapshot,
}

/// `goals.setStatus`.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SetStatusParams {
    pub session_id: String,
    pub expected_due: Option<DueSnapshot>,
    pub status: GoalStatus,
    pub expected_revision: i64,
    pub expected_idle_run: Option<ResumedGoalRun>,
}

/// The exact idle run resumed by a manual status change.
#[derive(Debug, Clone, PartialEq, Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ResumedGoalRun {
    pub id: String,
    pub revision: i64,
}

/// Distinguishes an omitted field (`None`) from an explicit `null`
/// (`Some(None)`) so clearing is expressible without a second method.
fn nullable<'de, T, D>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    T: Deserialize<'de>,
    D: serde::Deserializer<'de>,
{
    Option::<T>::deserialize(deserializer).map(Some)
}

/// `goals.checkpoint`: the model's "there is work left, but not now" signal.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CheckpointParams {
    pub session_id: String,
    pub run_id: String,
    /// The turn holding the run's claim. The Host refuses a checkpoint from
    /// any other turn, just as `modes.completeStage` does.
    pub turn_id: String,
    /// What this turn got done; it becomes the goal's `last_note`. An omitted
    /// note leaves the stored one alone.
    #[serde(default)]
    pub note: Option<String>,
    #[serde(default)]
    pub resume_in_minutes: Option<i64>,
}

/// `goals.setNextDue`: schedule or cancel the Host's next resumption.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SetDueParams {
    pub session_id: String,
    pub expected_due: Option<DueSnapshot>,
    #[serde(default)]
    pub next_due_at: Option<i64>,
}
