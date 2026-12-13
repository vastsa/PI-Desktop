//! Element identity shared by every platform backend.
//!
//! A `uid` encodes the path from the bound window's root to one element, plus a
//! digest of the role and label that element had when it was inspected. A later
//! action re-walks the path and re-checks the digest, so a tree that changed
//! underneath refuses instead of acting on whatever now sits at that position.
//! No native reference survives between calls, which is also why a uid cannot
//! outlive what it describes.
//!
//! The format is deliberately platform-neutral: macOS walks `AXChildren` and
//! Windows walks the UI Automation raw view, but both produce the same kind of
//! path, and policy treats every `uid` as opaque.

/// One element's uid: the child-index path from the window root, then the
/// identity digest of what was found there.
pub fn make_uid(path: &[usize], role: &str, label: Option<&str>) -> String {
    let joined = path
        .iter()
        .map(|index| index.to_string())
        .collect::<Vec<_>>()
        .join(".");
    format!("{joined}#{:x}", identity_digest(role, label))
}

/// FNV-1a over role and label. This is a change detector, not a secret.
pub fn identity_digest(role: &str, label: Option<&str>) -> u32 {
    let mut hash: u32 = 0x811c_9dc5;
    for byte in role.as_bytes().iter().chain(label.unwrap_or("").as_bytes()) {
        hash ^= u32::from(*byte);
        hash = hash.wrapping_mul(0x0100_0193);
    }
    hash
}

/// Split a uid back into the path and the digest it claims. A malformed uid is
/// `None`, which every caller reports as "that element does not exist" rather
/// than guessing at which element the caller meant.
pub fn parse_uid(uid: &str) -> Option<(Vec<usize>, u32)> {
    let (path, digest) = uid.split_once('#')?;
    let indices = path
        .split('.')
        .filter(|part| !part.is_empty())
        .map(|part| part.parse::<usize>().ok())
        .collect::<Option<Vec<_>>>()?;
    let digest = u32::from_str_radix(digest, 16).ok()?;
    Some((indices, digest))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_uid_round_trips_its_path_and_identity() {
        let uid = make_uid(&[0, 3, 2], "AXButton", Some("Save"));
        let (path, digest) = parse_uid(&uid).expect("parse");
        assert_eq!(path, vec![0, 3, 2]);
        assert_eq!(digest, identity_digest("AXButton", Some("Save")));
    }

    #[test]
    fn a_uid_whose_element_changed_identity_does_not_verify() {
        let uid = make_uid(&[1], "AXButton", Some("Save"));
        let (_, digest) = parse_uid(&uid).expect("parse");
        assert_ne!(digest, identity_digest("AXButton", Some("Delete")));
        assert_ne!(digest, identity_digest("AXTextField", Some("Save")));
    }

    #[test]
    fn malformed_uids_are_refused() {
        for uid in ["", "abc", "1.2", "1.x#ff", "1.2#zz", "-1#ff", "1.2#"] {
            assert!(parse_uid(uid).is_none(), "accepted {uid}");
        }
    }

    #[test]
    fn the_scope_root_has_an_empty_path() {
        // Both backends emit the bound window itself as the first node, so its
        // uid is a digest with no path. Acting on it is allowed and simply does
        // whatever the window offers, which is usually nothing.
        let uid = make_uid(&[], "AXWindow", Some("Document"));
        let (path, _) = parse_uid(&uid).expect("root uid");
        assert!(path.is_empty());
    }

    /// The path is a child-index chain, so it must survive a round trip for
    /// every backend's node count, not only the trivial case.
    #[test]
    fn a_deep_path_round_trips() {
        let path = (0..64).collect::<Vec<usize>>();
        let uid = make_uid(&path, "Pane", None);
        let (parsed, _) = parse_uid(&uid).expect("parse");
        assert_eq!(parsed, path);
    }
}
