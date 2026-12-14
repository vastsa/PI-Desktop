//! Structural audit of a Goal artifact (issue #1995).
//!
//! This is an existence and shape check, never a truth check. It counts the
//! acceptance criteria a document declares and the evidence lines it offers
//! under `# Evidence`, and decides whether the document *reports* evidence for
//! every criterion. A `reported` verdict is not verification: the Host cannot
//! prove a model-written claim, and nothing may present this audit as proof
//! that the objective is met.

use crate::mode_runs::artifacts::heading_text;

/// The `# Acceptance criteria` heading, compared case-insensitively.
const CRITERIA_HEADING: &str = "acceptance criteria";
/// The `# Evidence` heading, compared case-insensitively.
const EVIDENCE_HEADING: &str = "evidence";
/// Longest reason kept, so a stored gate record stays well inside the 8 KiB
/// `mode_gate_results.evidence` column.
const MAX_REASON_CHARS: usize = 300;

/// What the artifact shows about its own evidence.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GoalAuditVerdict {
    /// The document does not report evidence for every criterion.
    Insufficient,
    /// Every criterion carries an evidence line. Structure only, not truth.
    Reported,
}

impl GoalAuditVerdict {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Insufficient => "insufficient",
            Self::Reported => "reported",
        }
    }
}

/// Result of auditing one goal artifact.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GoalAudit {
    pub criteria_count: usize,
    pub evidence_lines: usize,
    pub verdict: GoalAuditVerdict,
    pub reason: String,
}

impl GoalAudit {
    pub fn is_insufficient(&self) -> bool {
        self.verdict == GoalAuditVerdict::Insufficient
    }

    /// The `mode_gate_results.evidence` text of this audit: verdict, both
    /// counts and the reason. It states structure, never verification.
    pub fn gate_evidence(&self) -> String {
        format!(
            "verdict={}; criteria={}; evidenceLines={}; reason={}",
            self.verdict.as_str(),
            self.criteria_count,
            self.evidence_lines,
            self.reason
        )
    }
}

fn bounded(reason: &str) -> String {
    if reason.chars().count() <= MAX_REASON_CHARS {
        return reason.to_string();
    }
    let kept: String = reason.chars().take(MAX_REASON_CHARS).collect();
    format!("{kept}…")
}

/// The lines of the section whose ATX heading is `heading`, without the
/// heading itself. Heading detection is `artifacts::heading_text`, so the audit
/// and a `require` gate agree on what a section is; fenced lines are not
/// headings, exactly as there.
fn section<'a>(markdown: &'a str, heading: &str) -> Option<Vec<&'a str>> {
    let mut body: Option<Vec<&'a str>> = None;
    let mut fenced = false;
    for line in markdown.lines() {
        let trimmed = line.trim_start();
        if trimmed.starts_with("```") || trimmed.starts_with("~~~") {
            fenced = !fenced;
            continue;
        }
        if !fenced {
            if let Some(text) = heading_text(line) {
                // Any heading ends the section being collected.
                if body.is_some() {
                    break;
                }
                if text.trim().eq_ignore_ascii_case(heading) {
                    body = Some(Vec::new());
                }
                continue;
            }
        }
        if let Some(lines) = body.as_mut() {
            lines.push(line);
        }
    }
    body
}

/// The content of a bullet (`-`, `*`, `+`) or ordered (`1.`, `1)`) list item.
fn item_content(line: &str) -> Option<&str> {
    let trimmed = line.trim_start();
    if let Some(rest) = ["-", "*", "+"]
        .iter()
        .find_map(|marker| trimmed.strip_prefix(marker))
    {
        return (rest.is_empty() || rest.starts_with(|ch: char| ch.is_whitespace()))
            .then(|| rest.trim());
    }
    let digits = trimmed.chars().take_while(|ch| ch.is_ascii_digit()).count();
    let rest = trimmed.get(digits..)?;
    let rest = rest.strip_prefix('.').or_else(|| rest.strip_prefix(')'))?;
    Some(rest.trim())
}

fn count_criteria(lines: &[&str]) -> usize {
    lines
        .iter()
        .filter(|line| item_content(line).is_some_and(|text| !text.is_empty()))
        .count()
}

/// A `TODO`-style line says nothing about what was observed.
fn is_placeholder(text: &str) -> bool {
    let lower = text.to_lowercase();
    let lower = lower.trim_matches(|ch: char| !ch.is_alphanumeric() && ch != '/');
    if matches!(
        lower,
        "n/a" | "na" | "todo" | "tbd" | "tba" | "fixme" | "pending"
    ) {
        return true;
    }
    ["todo", "tbd", "tba", "fixme"].iter().any(|marker| {
        lower
            .strip_prefix(marker)
            .is_some_and(|rest| !rest.starts_with(|ch: char| ch.is_alphanumeric()))
    })
}

/// Whether a line offers evidence: it carries a word and is not a placeholder.
fn offers_evidence(line: &str) -> bool {
    let text = item_content(line).unwrap_or_else(|| line.trim());
    text.chars().any(|ch| ch.is_alphanumeric()) && !is_placeholder(text)
}

/// Audit a goal artifact's Markdown text. Pure: no I/O, no clock.
pub fn audit_goal_artifact(markdown: &str) -> GoalAudit {
    let criteria = section(markdown, CRITERIA_HEADING);
    let evidence = section(markdown, EVIDENCE_HEADING);
    let criteria_count = criteria.as_deref().map(count_criteria).unwrap_or(0);
    let evidence_lines = evidence
        .as_deref()
        .map(|lines| lines.iter().filter(|line| offers_evidence(line)).count())
        .unwrap_or(0);
    // The spec's rule, in order: no evidence section, no evidence line, fewer
    // evidence lines than criteria. Criteria that are not list items are not
    // counted, so a prose-only criteria section makes no claim to match.
    let (verdict, reason) = if evidence.is_none() {
        (
            GoalAuditVerdict::Insufficient,
            "the goal artifact has no `# Evidence` section".to_string(),
        )
    } else if evidence_lines == 0 {
        (
            GoalAuditVerdict::Insufficient,
            "the `# Evidence` section holds no evidence line".to_string(),
        )
    } else if evidence_lines < criteria_count {
        (
            GoalAuditVerdict::Insufficient,
            format!(
                "{evidence_lines} evidence lines for {criteria_count} acceptance criteria; \
                 show one evidence line per criterion"
            ),
        )
    } else {
        (
            GoalAuditVerdict::Reported,
            format!(
                "{evidence_lines} evidence lines report {criteria_count} acceptance criteria \
                 (structural check, not independent verification)"
            ),
        )
    };
    GoalAudit {
        criteria_count,
        evidence_lines,
        verdict,
        reason: bounded(&reason),
    }
}
