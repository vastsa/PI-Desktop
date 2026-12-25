//! Per-call narrowing for the host file tools. The runtime supplies the frozen
//! delegation scope outside model-controlled tool arguments.
use super::hashline::ToolError;
use crate::workspace::{
    lexically_inside, normalize_lexical, resolve_tool_path, simple_canonicalize, ContainedRoots,
    ToolRoot,
};
use crate::{scratch, visualizations};
use serde::{de, Deserialize, Deserializer};
use std::ffi::OsStr;
use std::fs;
use std::io::{self, Read, Write};
use std::path::{Component, Path, PathBuf};

#[cfg(unix)]
use unix as platform;
#[cfg(unix)]
mod unix;
#[cfg(windows)]
use windows as platform;
#[cfg(windows)]
mod windows;

pub(crate) const VIOLATION: &str = "WRITE_SCOPE_VIOLATION";

#[derive(Clone, Debug)]
pub(crate) struct WriteScope(Vec<String>);

/// The field is optional, but if present it must be an array (not null).
pub(super) fn deserialize<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<WriteScope>, D::Error> {
    let entries = Vec::<String>::deserialize(deserializer)?;
    if entries
        .iter()
        .any(|entry| entry.trim().is_empty() || entry.chars().any(char::is_control))
    {
        return Err(de::Error::custom(
            "writeScope entries must be non-empty paths without control characters",
        ));
    }
    Ok(Some(WriteScope(entries)))
}

pub(crate) struct BoundWriteScope {
    workspace: ScopedRoot,
    scratch: ScopedRoot,
    advertised_scratch: PathBuf,
    visualizations: PathBuf,
}

struct ScopedRoot {
    path: PathBuf,
    entries: Vec<PathBuf>,
}

struct Grant<'a> {
    kind: ToolRoot,
    create_from: &'a Path,
}

impl WriteScope {
    pub(crate) fn bind(
        &self,
        workspace: &Path,
        data_dir: &Path,
        session_id: &str,
    ) -> Option<BoundWriteScope> {
        let root = simple_canonicalize(workspace).ok()?;
        // The Host supplies a canonical registered worktree/project path. Do
        // not bind a redirected workspace and silently adopt its new target.
        if !root.is_dir() || !plain_path(&root) || normalize_lexical(workspace) != root {
            return None;
        }
        let data = simple_canonicalize(data_dir).ok()?;
        let mut bound = BoundWriteScope {
            workspace: ScopedRoot {
                path: root,
                entries: Vec::new(),
            },
            scratch: ScopedRoot {
                path: scratch::session_dir(&data, session_id)?,
                entries: Vec::new(),
            },
            advertised_scratch: normalize_lexical(&scratch::session_dir(data_dir, session_id)?),
            visualizations: visualizations::base_dir(&data),
        };
        for entry in &self.0 {
            let path = Path::new(entry.trim());
            if let Some(address) = bound.scratch_address(path) {
                bound.scratch.entries.push(address);
            } else if let Some(address) = scope_address(&bound.workspace.path, path) {
                bound.workspace.entries.push(address);
            }
        }
        Some(bound)
    }
}

impl BoundWriteScope {
    fn scratch_address(&self, path: &Path) -> Option<PathBuf> {
        if !path.is_absolute() || !plain_path(path) || !plain_path(&self.scratch.path) {
            return None;
        }
        let address = normalize_lexical(path);
        let relative = address
            .strip_prefix(&self.advertised_scratch)
            .or_else(|_| address.strip_prefix(&self.scratch.path))
            .ok()?;
        Some(self.scratch.path.join(relative))
    }

    pub(crate) fn resolve(
        &self,
        workspace: &Path,
        roots: &ContainedRoots,
        input: &str,
    ) -> Result<(PathBuf, ToolRoot), ToolError> {
        let path = Path::new(input);
        let (resolved, kind) = if let Some(address) = self.scratch_address(path) {
            (address, ToolRoot::Scratch)
        } else {
            if input.is_empty() || scope_address(&self.workspace.path, path).is_none() {
                return Err(denied(input));
            }
            let Ok((address, ToolRoot::Workspace)) = resolve_tool_path(workspace, roots, input)
            else {
                return Err(denied(input));
            };
            (address, ToolRoot::Workspace)
        };
        self.check(workspace, input, &resolved, kind)?;
        Ok((resolved, kind))
    }

    pub(super) fn check(
        &self,
        workspace: &Path,
        input: &str,
        resolved: &Path,
        kind: ToolRoot,
    ) -> Result<(), ToolError> {
        let grant = self.grant(resolved).ok_or_else(|| denied(input))?;
        if normalize_lexical(workspace) != self.workspace.path || grant.kind != kind {
            return Err(denied(input));
        }
        // Check the canonical pathname the file operation will actually use.
        // Reject a binding that has changed since the tool's resolution and
        // files that have other (potentially out-of-scope) directory entries.
        check_binding(resolved, grant.create_from).map_err(|_| denied(input))
    }

    fn grant(&self, path: &Path) -> Option<Grant<'_>> {
        let (kind, root) = if path.starts_with(&self.scratch.path) {
            (ToolRoot::Scratch, &self.scratch)
        } else {
            let input = path.to_str()?;
            if lexically_inside(self.scratch.path.parent()?, input)
                || lexically_inside(&self.visualizations, input)
            {
                return None;
            }
            (ToolRoot::Workspace, &self.workspace)
        };
        let relative = path.strip_prefix(&root.path).ok()?;
        if relative.as_os_str().is_empty()
            || relative
                .components()
                .any(|part| part.as_os_str().eq_ignore_ascii_case(".git"))
        {
            return None;
        }
        let entry = root
            .entries
            .iter()
            .filter(|entry| path.starts_with(entry))
            .min_by_key(|entry| entry.as_os_str().len())?;
        let create_from = if kind == ToolRoot::Scratch
            && (entry == &root.path || entry.parent() == Some(&root.path))
        {
            root.path.parent()?
        } else {
            entry
        };
        Some(Grant { kind, create_from })
    }

    pub(super) fn target<'a>(
        &self,
        input: &str,
        path: &'a Path,
        create_parents: bool,
    ) -> Result<ScopedTarget<'a>, ToolError> {
        self.open_target(path, create_parents).map_err(|error| {
            if !create_parents && error.kind() == io::ErrorKind::NotFound {
                ToolError::new("FILE_NOT_FOUND", format!("File not found: {input}"))
            } else {
                denied(input)
            }
        })
    }

    fn open_target<'a>(
        &self,
        path: &'a Path,
        create_parents: bool,
    ) -> io::Result<ScopedTarget<'a>> {
        let grant = self.grant(path).ok_or(io::ErrorKind::PermissionDenied)?;
        open_pinned(path, create_parents.then_some(grant.create_from))
    }
}

/// Pin each component from the absolute volume root, not from a previously
/// resolved string. Never follow a link introduced by a concurrent namespace
/// change, even while creating missing parents below `create_from`.
fn open_pinned<'a>(path: &'a Path, create_from: Option<&Path>) -> io::Result<ScopedTarget<'a>> {
    if !path.is_absolute() || !plain_path(path) {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    let name = path.file_name().ok_or(io::ErrorKind::InvalidInput)?;
    let parent = path.parent().ok_or(io::ErrorKind::InvalidInput)?;
    let volume = path.ancestors().last().ok_or(io::ErrorKind::InvalidInput)?;
    let relative = parent.strip_prefix(volume).map_err(io::Error::other)?;
    let mut pinned = platform::Parent::open_root(volume)?;
    let mut address = volume.to_owned();
    for component in relative.components() {
        let Component::Normal(child) = component else {
            return Err(io::ErrorKind::InvalidInput.into());
        };
        address.push(child);
        let may_create = create_from.is_some_and(|from| address.starts_with(from));
        pinned.open_dir(child, may_create)?;
        pinned.verify_address(&address)?;
    }
    Ok(ScopedTarget {
        parent: pinned,
        name,
        path,
    })
}

/// Use the same no-follow parent traversal as workspace writes. A spill
/// must not create missing session directories or lock them for its lifetime.
pub(super) fn create_spill(path: &Path) -> io::Result<fs::File> {
    let target = open_pinned(path, None)?;
    #[cfg(unix)]
    let file = target.parent.open_write(target.name, true)?;
    #[cfg(windows)]
    let file = target.parent.create_spill(target.name)?;
    require_single_link(&file)?;
    platform::verify_file_address(&file, path)?;
    Ok(file)
}

pub(super) fn verify_spill<'a>(path: &'a Path, file: &fs::File) -> io::Result<ScopedTarget<'a>> {
    let target = open_pinned(path, None)?;
    require_single_link(file)?;
    platform::verify_file_address(file, path)?;
    Ok(target)
}

pub(crate) struct ArtifactDirectory(platform::Parent);

impl ArtifactDirectory {
    pub(crate) fn verify(&self, path: &Path) -> io::Result<()> {
        self.0.verify_address(path)
    }
}

pub(crate) fn pin_artifact_directory(
    directory: &Path,
    base: &Path,
) -> io::Result<ArtifactDirectory> {
    let anchor = directory.join(".anchor");
    Ok(ArtifactDirectory(open_pinned(&anchor, Some(base))?.parent))
}

pub(crate) fn check_artifact_directory(
    directory: &Path,
    create_from: Option<&Path>,
) -> io::Result<()> {
    open_pinned(&directory.join(".anchor"), create_from).map(drop)
}

/// Whether `path` currently names one ordinary, single-link file. This
/// classifies links before artifact capture so their rejection is treated as
/// intentional cleanup rather than a transient capture failure.
pub(crate) fn artifact_entry_single_link(path: &Path) -> io::Result<bool> {
    let target = open_pinned(path, None)?;
    let file = target.parent.open_read(target.name)?;
    platform::is_single_link(&file)
}

pub(crate) fn open_artifact_file(path: &Path) -> io::Result<fs::File> {
    let target = open_pinned(path, None)?;
    let file = target.parent.open_read(target.name)?;
    require_single_link(&file)?;
    platform::verify_file_address(&file, path)?;
    Ok(file)
}

pub(crate) fn create_artifact_object(path: &Path, base: &Path, bytes: &[u8]) -> io::Result<()> {
    write_new_file(path, Some(base), bytes)
}

pub(crate) fn save_artifact_copy(path: &Path, bytes: &[u8]) -> io::Result<()> {
    write_new_file(path, None, bytes)
}

fn write_new_file(path: &Path, base: Option<&Path>, bytes: &[u8]) -> io::Result<()> {
    let target = open_pinned(path, base)?;
    let mut file = target.parent.open_write(target.name, true)?;
    require_single_link(&file)?;
    platform::verify_file_address(&file, path)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        file.set_permissions(fs::Permissions::from_mode(0o600))?;
    }
    file.write_all(bytes)?;
    file.sync_data()
}

pub(crate) fn discard_artifact_object(path: &Path) -> io::Result<()> {
    open_pinned(path, None)?.remove()
}

/// Remove one non-directory entry beneath pinned artifact directories. The
/// final component is never followed, so a symlink or hard link is unlinked
/// as the entry itself, never through its target.
pub(crate) fn remove_artifact_entry(path: &Path) -> io::Result<()> {
    open_pinned(path, None)?.remove_entry()
}

/// Remove one ordinary directory beneath pinned artifact directories after
/// its contents have been reconciled. An ancestor swap fails the pin.
pub(crate) fn remove_artifact_directory(path: &Path) -> io::Result<()> {
    open_pinned(path, None)?.remove_directory()
}

/// A checked pathname anchored to its actual parent object, not a second
/// lookup through potentially replaced ancestor names.
pub(super) struct ScopedTarget<'a> {
    parent: platform::Parent,
    name: &'a OsStr,
    path: &'a Path,
}

impl ScopedTarget<'_> {
    fn open_read(&self) -> io::Result<fs::File> {
        let file = self.parent.open_read(self.name)?;
        require_single_link(&file)?;
        platform::verify_file_address(&file, self.path)?;
        Ok(file)
    }

    pub(super) fn read(&self) -> io::Result<Vec<u8>> {
        let mut file = self.open_read()?;
        let mut bytes = Vec::new();
        file.read_to_end(&mut bytes)?;
        Ok(bytes)
    }

    pub(super) fn write(&self, bytes: &[u8], allow_create: bool) -> io::Result<()> {
        // Never truncate before checking the opened object. Hard links have
        // no distinguished real address, so a multiply linked file is denied.
        let mut file = match self.parent.open_write(self.name, false) {
            Ok(file) => file,
            Err(error) if allow_create && error.kind() == io::ErrorKind::NotFound => {
                self.parent.open_write(self.name, true)?
            }
            Err(error) => return Err(error),
        };
        require_single_link(&file)?;
        platform::verify_file_address(&file, self.path)?;
        file.set_len(0)?;
        file.write_all(bytes)
    }

    pub(super) fn remove(&self) -> io::Result<()> {
        self.parent.remove_file(self.name, self.path)
    }

    #[cfg(unix)]
    pub(super) fn remove_spill(&self, original: &fs::File) -> io::Result<()> {
        self.parent.remove_spill(self.name, original)
    }

    fn remove_entry(&self) -> io::Result<()> {
        self.parent.remove_entry(self.name)
    }

    fn remove_directory(&self) -> io::Result<()> {
        self.parent.remove_directory(self.name)
    }
}

/// Reuse the platform-specific component pins for bounded workspace reads.
/// No creation or mutation capability leaves this module.
pub(crate) fn open_workspace_file(root: &Path, path: &Path) -> io::Result<fs::File> {
    if !root.is_absolute() || !plain_path(path) {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    // Same containment as a scoped write grant: inside the root, never
    // through `.git`, and never creating a missing component.
    let inside = path.strip_prefix(root).is_ok_and(|relative| {
        !relative.as_os_str().is_empty()
            && !relative
                .components()
                .any(|part| part.as_os_str().eq_ignore_ascii_case(".git"))
    });
    if !inside {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    open_pinned(path, None)?.open_read()
}

fn require_single_link(file: &fs::File) -> io::Result<()> {
    if platform::is_single_link(file)? {
        Ok(())
    } else {
        Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "not a single-link regular file",
        ))
    }
}

fn scope_address(root: &Path, path: &Path) -> Option<PathBuf> {
    if !plain_path(path) {
        return None;
    }
    let address = normalize_lexical(&root.join(path));
    // Freeze lexical addresses, not link targets. A link inside the scope may
    // name another allowed target, but a link used as a scope entry must not
    // make its target (or a swapped-in target) part of the boundary.
    address.starts_with(root).then_some(address)
}

#[cfg(not(windows))]
fn plain_path(path: &Path) -> bool {
    path.to_str().is_some_and(|name| !name.contains('\0'))
}

#[cfg(windows)]
fn plain_path(path: &Path) -> bool {
    use std::path::Prefix;

    // Drive-relative, network/device namespaces, alternate streams and DOS
    // name rewrites are not provably ordinary workspace addresses.
    let mut components = path.components().peekable();
    if let Some(Component::Prefix(prefix)) = components.peek() {
        if !matches!(prefix.kind(), Prefix::Disk(_)) || !path.is_absolute() {
            return false;
        }
        components.next();
    } else if path.has_root() {
        return false;
    }
    components.all(|part| match part {
        Component::Normal(name) => name.to_str().is_some_and(|name| {
            let stem = name.split('.').next().unwrap_or("").trim_end();
            !name.contains([':', '\0'])
                && !name.ends_with([' ', '.'])
                && !matches!(
                    stem.to_ascii_uppercase().as_str(),
                    "CON"
                        | "PRN"
                        | "AUX"
                        | "NUL"
                        | "CONIN$"
                        | "CONOUT$"
                        | "CLOCK$"
                        | "COM1"
                        | "COM2"
                        | "COM3"
                        | "COM4"
                        | "COM5"
                        | "COM6"
                        | "COM7"
                        | "COM8"
                        | "COM9"
                        | "LPT1"
                        | "LPT2"
                        | "LPT3"
                        | "LPT4"
                        | "LPT5"
                        | "LPT6"
                        | "LPT7"
                        | "LPT8"
                        | "LPT9"
                        | "COM¹"
                        | "COM²"
                        | "COM³"
                        | "LPT¹"
                        | "LPT²"
                        | "LPT³"
                )
        }),
        _ => true,
    })
}

fn check_binding(path: &Path, create_from: &Path) -> io::Result<()> {
    let mut ancestor = path;
    loop {
        match fs::symlink_metadata(ancestor) {
            Ok(metadata) => {
                if simple_canonicalize(ancestor)? != ancestor
                    || if ancestor == path {
                        !metadata.is_file() || !platform::is_single_link_path(ancestor, &metadata)?
                    } else {
                        !metadata.is_dir()
                    }
                {
                    return Err(io::Error::other("unverifiable write target"));
                }
                return Ok(());
            }
            Err(error)
                if error.kind() == io::ErrorKind::NotFound && ancestor.starts_with(create_from) =>
            {
                ancestor = ancestor.parent().ok_or(error)?;
            }
            Err(error) => return Err(error),
        }
    }
}

pub(super) fn denied(input: &str) -> ToolError {
    ToolError::new(
        VIOLATION,
        format!("Cannot verify `{input}` is an allowed file in this delegation's write scope. Report the path you needed and why instead of retrying."),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session_worktrees::test_support::link_dir;

    #[test]
    fn write_scope_keeps_managed_roots_out_of_broad_workspace_grants() {
        let dir = tempfile::tempdir().unwrap();
        let root = simple_canonicalize(dir.path()).unwrap();
        let data = root.join("data");
        fs::create_dir(&data).unwrap();
        let scope = WriteScope(vec![".".into(), "data/scratch/session".into()])
            .bind(&root, &data, "session")
            .unwrap();
        for relative in [
            "data/scratch/session/out",
            "data/scratch/other/out",
            "data/visualizations/session/out.html",
        ] {
            for path in [PathBuf::from(relative), root.join(relative)] {
                assert!(scope
                    .resolve(&root, &ContainedRoots::new(), path.to_str().unwrap())
                    .is_err());
            }
        }
        assert_eq!(fs::read_dir(data).unwrap().count(), 0);
    }

    #[test]
    fn write_scope_pins_scratch_base_session_and_children() {
        let dir = tempfile::tempdir().unwrap();
        let root = simple_canonicalize(dir.path()).unwrap();
        let outside = root.join("outside");
        fs::create_dir(&outside).unwrap();
        for component in ["scratch", "scratch/session", "scratch/session/reports"] {
            let data = tempfile::tempdir_in(&root).unwrap();
            let scratch = data.path().join("scratch/session");
            let path = scratch.join("reports/out.md");
            let input = path.to_str().unwrap();
            let scope = WriteScope(vec![".".into(), scratch.display().to_string()])
                .bind(&root, data.path(), "session")
                .unwrap();
            let link = data.path().join(component);
            fs::create_dir_all(link.parent().unwrap()).unwrap();
            let roots = ContainedRoots::scratch_only(Some(&scratch));
            let (resolved, _) = scope.resolve(&root, &roots, input).unwrap();
            link_dir(&outside, &link);
            assert!(scope.resolve(&root, &roots, input).is_err());
            assert!(scope.target(input, &resolved, true).is_err());
            assert_eq!(fs::read_dir(&outside).unwrap().count(), 0);
        }
    }

    #[test]
    fn write_scope_does_not_follow_replaced_ancestor_or_create_under_it() {
        let dir = tempfile::tempdir().unwrap();
        let root = simple_canonicalize(dir.path()).unwrap();
        let allowed = root.join("allowed");
        let outside = root.join("outside");
        fs::create_dir(&allowed).unwrap();
        fs::create_dir(&outside).unwrap();
        let scope = WriteScope(vec!["allowed".into()])
            .bind(&root, &root, "session")
            .unwrap();
        let path = allowed.join("missing/leaf.txt");
        scope
            .check(
                &root,
                "allowed/missing/leaf.txt",
                &path,
                ToolRoot::Workspace,
            )
            .unwrap();
        fs::rename(&allowed, root.join("original")).unwrap();
        link_dir(&outside, &allowed);
        assert!(scope
            .target("allowed/missing/leaf.txt", &path, true)
            .is_err());
        assert!(!outside.join("missing").exists());
    }

    #[test]
    fn write_scope_checks_hard_links_after_open_before_truncating() {
        let dir = tempfile::tempdir().unwrap();
        let root = simple_canonicalize(dir.path()).unwrap();
        let scope = WriteScope(vec!["inside.txt".into()])
            .bind(&root, &root, "session")
            .unwrap();
        let path = root.join("inside.txt");
        fs::write(&path, "inside").unwrap();
        scope
            .check(&root, "inside.txt", &path, ToolRoot::Workspace)
            .unwrap();
        let target = scope.target("inside.txt", &path, false).unwrap();
        let outside = root.join("outside.txt");
        fs::hard_link(&path, &outside).unwrap();
        assert!(target.write(b"not written", false).is_err());
        assert_eq!(fs::read_to_string(outside).unwrap(), "inside");
    }
}
