//! Read-only project discovery. The remote Host owns documents but never
//! supplies activation, timestamps, absolute paths or local capability state.
use super::*;
use std::io::{ErrorKind, Read};

const MAX_ENTRIES: usize = 1024;
const MAX_RECORDS: usize = 256;
const MAX_LIST_BYTES: usize = 768 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Metadata {
    pub id: String,
    pub name: String,
    #[serde(
        default,
        deserialize_with = "present_description",
        skip_serializing_if = "Option::is_none"
    )]
    pub description: Option<String>,
    pub path: String,
    pub size_bytes: u64,
}

// Omitted description is valid, explicit null is not part of the wire shape.
fn present_description<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> std::result::Result<Option<String>, D::Error> {
    String::deserialize(deserializer).map(Some)
}

/// Both local and remote scans choose the first valid document in path order.
pub(super) fn parse_document(
    path: &Path,
    raw: &str,
    seen: &mut HashSet<String>,
) -> Option<(Metadata, String)> {
    let (front, body) = parse_front_matter(raw);
    if body.trim().is_empty() {
        return None;
    }
    let fallback = path_stem_for_id(path);
    let name = clip(
        front.get("name").map(String::as_str).unwrap_or(&fallback),
        MAX_NAME_CHARS,
    );
    if name.is_empty() {
        return None;
    }
    let id = capability_id(&name, path, 64);
    if !valid_id(&id) || !seen.insert(id.clone()) {
        return None;
    }
    let description = front
        .get("description")
        .map(|value| clip(value, MAX_DESCRIPTION_CHARS))
        .filter(|value| !value.is_empty());
    Some((
        Metadata {
            id,
            name,
            description,
            path: path.to_string_lossy().into_owned(),
            size_bytes: raw.len() as u64,
        },
        body,
    ))
}

fn valid_relative_path(path: &str) -> bool {
    let Some(tail) = path.strip_prefix(".agents/skills/") else {
        return false;
    };
    if path.len() > 4096 || tail.contains('\\') || tail.chars().any(char::is_control) {
        return false;
    }
    match tail.split_once('/') {
        Some((name, "SKILL.md")) => !matches!(name, "" | "." | ".."),
        Some(_) => false,
        None => tail.len() > 3 && tail.ends_with(".md"),
    }
}

fn validate(skills: &[Metadata]) -> Result<()> {
    if skills.len() > MAX_RECORDS
        || serde_json::to_vec(skills)?.len() + b"{\"skills\":}".len() > MAX_LIST_BYTES
    {
        bail!("SKILL_LIMIT_EXCEEDED: workspace catalog too large");
    }
    let mut ids = HashSet::new();
    let mut paths = HashSet::new();
    for skill in skills {
        if !valid_id(&skill.id)
            || !ids.insert(&skill.id)
            || !paths.insert(&skill.path)
            || !valid_relative_path(&skill.path)
            || skill.name.trim().is_empty()
            || skill.name.chars().count() > MAX_NAME_CHARS
            || skill
                .description
                .as_ref()
                .is_some_and(|s| s.chars().count() > MAX_DESCRIPTION_CHARS)
            || skill.size_bytes > MAX_SKILL_BYTES as u64
        {
            bail!("SKILL_INVALID: invalid workspace skill metadata");
        }
    }
    Ok(())
}

fn candidates(root: &Path) -> Result<Vec<PathBuf>> {
    let mut directory = root.to_owned();
    for component in [".agents", "skills"] {
        directory.push(component);
        match fs::symlink_metadata(&directory) {
            Err(e) if e.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
            Err(e) => return Err(e.into()),
            Ok(meta)
                if !meta.is_dir()
                    || crate::workspace::simple_canonicalize(&directory)? != directory =>
            {
                bail!("SKILL_INVALID: unsafe workspace skills directory")
            }
            _ => (),
        }
    }
    let mut paths = Vec::new();
    for (index, entry) in fs::read_dir(directory)?.enumerate() {
        if index >= MAX_ENTRIES {
            bail!("SKILL_LIMIT_EXCEEDED: too many workspace entries");
        }
        let entry = entry?;
        let kind = entry.file_type()?;
        let path = entry.path();
        if kind.is_file() && path.extension().is_some_and(|ext| ext == "md") {
            paths.push(path);
        } else if kind.is_dir() {
            let leaf = path.join("SKILL.md");
            match fs::symlink_metadata(&leaf) {
                Ok(meta) if meta.is_file() => paths.push(leaf),
                Err(e) if e.kind() != ErrorKind::NotFound => return Err(e.into()),
                _ => (),
            }
        }
    }
    paths.sort();
    Ok(paths)
}

pub(crate) fn scan(root: &Path, wanted: Option<&str>) -> Result<(Vec<Metadata>, Option<String>)> {
    if !root.is_absolute()
        || root
            .components()
            .any(|c| c == std::path::Component::ParentDir)
        || wanted.is_some_and(|id| !valid_id(id))
        || !fs::symlink_metadata(root)?.is_dir()
    {
        bail!("SKILL_INVALID: invalid workspace root or skill id");
    }
    // The Host already resolved and authorized this root. Never adopt a
    // replacement symlink target between that decision and the Rust scan.
    if crate::workspace::simple_canonicalize(root)? != root {
        bail!("SKILL_INVALID: workspace root changed");
    }
    let mut skills = Vec::new();
    let mut body = None;
    let mut seen = HashSet::new();
    for path in candidates(root)? {
        let relative = package_relative_path(root, &path)?;
        if !valid_relative_path(&relative) {
            bail!("SKILL_INVALID: unsafe workspace skill path");
        }
        // Enumeration is not authorization: pin every component again and
        // parse the same bounded bytes used for both metadata and body.
        let file = crate::tools::write_scope::open_workspace_file(root, &path)?;
        let mut bytes = Vec::new();
        file.take(MAX_SKILL_BYTES as u64 + 1)
            .read_to_end(&mut bytes)?;
        // Like the local scan, one oversized or non-UTF-8 document is skipped
        // rather than hiding every other Skill in the project. The entry and
        // record limits below still fail the whole catalog.
        if bytes.len() > MAX_SKILL_BYTES {
            continue;
        }
        let Ok(raw) = std::str::from_utf8(&bytes) else {
            continue;
        };
        if let Some((skill, content)) = parse_document(Path::new(&relative), raw, &mut seen) {
            if wanted == Some(skill.id.as_str()) {
                body = Some(content);
            }
            skills.push(skill);
            if skills.len() > MAX_RECORDS {
                bail!("SKILL_LIMIT_EXCEEDED: too many workspace skills");
            }
        }
    }
    validate(&skills)?;
    skills.sort_by_cached_key(|s| (s.name.to_lowercase(), s.id.clone()));
    Ok((skills, body))
}

impl UserSkillRegistry {
    /// A remote list may be a single revalidated document. It never proves
    /// absence and must not prune any project activation entries.
    pub(crate) fn remote_catalog(
        &mut self,
        project_path: &str,
        skills: Vec<Metadata>,
    ) -> Result<(Vec<UserSkillRecord>, Vec<UserSkillRecord>)> {
        if !project_path
            .strip_prefix(crate::db::REMOTE_PROJECT_PREFIX)
            .is_some_and(|id| {
                !id.is_empty()
                    && !id.contains(['/', '\\'])
                    && id.len() <= 256
                    && id.trim() == id
                    && !id.chars().any(char::is_control)
            })
        {
            bail!("SKILL_INVALID: expected remote project identity");
        }
        validate(&skills)?;
        let selected = Some(project_path);
        let global = self.scan_level(CapabilityLevel::Global, None, selected)?;
        let level = CapabilityLevel::Project;
        let project: Vec<_> = skills
            .into_iter()
            .map(|s| UserSkillRecord {
                enabled: self.state.enabled(SKILL_KIND, level, &s.id, selected),
                id: s.id,
                name: s.name,
                description: s.description,
                path: s.path,
                size_bytes: s.size_bytes,
                level: Some(level.as_str().into()),
                project_path: Some(project_path.into()),
                scope: scope_for(level, selected),
                source: "imported".into(),
                created_at: "1970-01-01T00:00:00+00:00".into(),
                updated_at: "1970-01-01T00:00:00+00:00".into(),
            })
            .collect();
        Ok((merge_active_records(global, project.clone()), project))
    }
}
