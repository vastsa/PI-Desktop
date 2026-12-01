use super::repository::Message;

/// Display one terminal delivery. Identity and authority live on the receipt,
/// never in this body. In particular a successful silent worker needs neither
/// an empty report section nor a manufactured explanation.
pub(super) fn report_content(message: &Message) -> String {
    let title = message
        .target_title
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let (title, status) = (
        if title.is_empty() { "Worker" } else { &title },
        message.status.as_str(),
    );
    let mut text = format!("{title} · {status}");
    let report = message.result.as_deref().unwrap_or_default().trim();
    if !report.is_empty() {
        text.push('\n');
        text.push_str(report);
    }
    if matches!(status, "failed" | "interrupted" | "cancelled") {
        if let Some(reason) = message
            .error
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty() && *s != report)
        {
            text.push('\n');
            text.push_str(reason);
        }
    }
    text
}
