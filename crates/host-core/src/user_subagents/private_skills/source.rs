use super::{PrivateSkill, SourceKind, DOCUMENT};
use crate::tools::write_scope::{open_workspace_file, pin_existing_artifact_directory};
use crate::user_skills::{
    package_relative_path, parse_import_document, MAX_SKILL_BYTES, MAX_SKILL_PACKAGE_BYTES,
    MAX_SKILL_PACKAGE_FILES, MAX_SKILL_RESOURCE_BYTES,
};
use anyhow::{bail, Context, Result};
use std::collections::HashSet;
use std::fs::{self, File, Metadata};
use std::io::Read;
use std::path::{Component, Path};

const MAX_PACKAGE_ENTRIES: usize = 1024;
const MAX_PACKAGE_DEPTH: usize = 32;

pub(super) struct Snapshot {
    pub(super) skill: PrivateSkill,
    pub(super) files: Vec<(String, Vec<u8>)>,
    pub(super) bytes: usize,
}

pub(super) fn is_link(metadata: &Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
        if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return true;
        }
    }
    metadata.file_type().is_symlink()
}

fn bounded_read(file: File, limit: usize) -> Result<Vec<u8>> {
    let mut bytes = Vec::new();
    file.take(limit as u64 + 1).read_to_end(&mut bytes)?;
    if bytes.len() > limit {
        bail!("a private skill file exceeds its size limit");
    }
    Ok(bytes)
}

impl Snapshot {
    pub(super) fn read(id: String, path: &Path, kind: SourceKind) -> Result<Self> {
        if !path.is_absolute() || path.components().any(|c| c == Component::ParentDir) {
            bail!("the source must be an absolute path without traversal");
        }
        let (bytes, resources) = match kind {
            SourceKind::File => {
                if !path.extension().is_some_and(|ext| {
                    ext.eq_ignore_ascii_case("md") || ext.eq_ignore_ascii_case("markdown")
                }) {
                    bail!("the source must be a Markdown (.md or .markdown) file");
                }
                let root = path.parent().context("the source file has no parent")?;
                let document = bounded_read(open_workspace_file(root, path)?, MAX_SKILL_BYTES)?;
                (document, None)
            }
            SourceKind::Dir => {
                let document = bounded_read(
                    open_workspace_file(path, &path.join(DOCUMENT))?,
                    MAX_SKILL_BYTES,
                )?;
                (document, Some(path))
            }
        };
        let document_path = if matches!(kind, SourceKind::Dir) {
            path.join(DOCUMENT)
        } else {
            path.to_path_buf()
        };
        let raw = std::str::from_utf8(&bytes)?;
        let (name, description, _) = parse_import_document(&document_path, raw)
            .context("the Markdown skill must have a valid name and a non-empty body")?;
        let skill = PrivateSkill {
            id,
            name,
            description,
        };
        let mut budget = PackageBudget::new(bytes.len());
        let mut files = vec![(DOCUMENT.to_owned(), bytes)];
        if let Some(root) = resources {
            budget.walk(root, root, 0, &mut |relative, file| {
                let data = bounded_read(file, MAX_SKILL_RESOURCE_BYTES)?;
                let len = data.len();
                files.push((relative, data));
                Ok(len)
            })?;
        }
        Ok(Self {
            skill,
            files,
            bytes: budget.bytes,
        })
    }
}

struct PackageBudget {
    entries: HashSet<String>,
    files: usize,
    bytes: usize,
}

impl PackageBudget {
    fn new(document_bytes: usize) -> Self {
        Self {
            entries: HashSet::new(),
            files: 1,
            bytes: document_bytes,
        }
    }

    fn walk(
        &mut self,
        root: &Path,
        dir: &Path,
        depth: usize,
        visit: &mut impl FnMut(String, File) -> Result<usize>,
    ) -> Result<()> {
        if depth > MAX_PACKAGE_DEPTH {
            bail!("the private skill package exceeds its depth limit");
        }
        let pin = pin_existing_artifact_directory(dir)?;
        for entry in fs::read_dir(dir)? {
            let path = entry?.path();
            let relative = package_relative_path(root, &path)?;
            if relative == DOCUMENT {
                continue;
            }
            if relative.eq_ignore_ascii_case(DOCUMENT)
                || relative.len() > 1024
                || relative
                    .chars()
                    .any(|c| c.is_control() || ":*?\"<>|".contains(c))
                || relative
                    .split('/')
                    .any(|part| part.ends_with(['.', ' ']) || part.eq_ignore_ascii_case(".git"))
                || !self.entries.insert(relative.to_lowercase())
            {
                bail!("the private skill package contains an unsafe or conflicting path");
            }
            if self.entries.len() > MAX_PACKAGE_ENTRIES {
                bail!("the private skill package contains too many entries");
            }
            let metadata = fs::symlink_metadata(&path)?;
            if is_link(&metadata) {
                bail!("private skill packages cannot contain links");
            }
            if metadata.is_dir() {
                self.walk(root, &path, depth + 1, visit)?;
                continue;
            }
            if !metadata.is_file() {
                bail!("the private skill package contains a non-file entry");
            }
            self.files += 1;
            if self.files > MAX_SKILL_PACKAGE_FILES {
                bail!("the private skill package contains too many files");
            }
            let file = open_workspace_file(root, &path)?;
            let len = file.metadata()?.len();
            if len > MAX_SKILL_RESOURCE_BYTES as u64
                || self.bytes + len as usize > MAX_SKILL_PACKAGE_BYTES
            {
                bail!("the private skill package exceeds its size limit");
            }
            self.bytes += visit(relative, file)?;
            if self.bytes > MAX_SKILL_PACKAGE_BYTES {
                bail!("the private skill package exceeds its size limit");
            }
        }
        pin.verify(dir)?;
        Ok(())
    }
}

pub(super) fn installed_body(root: &Path) -> Result<String> {
    let document = root.join(DOCUMENT);
    let bytes = bounded_read(open_workspace_file(root, &document)?, MAX_SKILL_BYTES)?;
    // Do not advertise a resource root that already contains an escape.
    PackageBudget::new(bytes.len()).walk(root, root, 0, &mut |_, file| {
        Ok(file.metadata()?.len() as usize)
    })?;
    let raw = std::str::from_utf8(&bytes)?;
    let (_, _, body) =
        parse_import_document(&document, raw).context("invalid installed Markdown skill")?;
    Ok(body)
}
