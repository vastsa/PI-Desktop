//! The staged import that waits for the user. It can hold megabytes of skill
//! files and stay for weeks, while every state read and scheduler tick needs
//! it under the application lock, so it is decoded once per change on disk.

use super::*;
use std::time::SystemTime;

#[derive(PartialEq, Eq)]
struct Source {
    path: PathBuf,
    modified: SystemTime,
    bytes: u64,
    key: [u8; 32],
}

#[derive(Default)]
pub(crate) struct PendingCache {
    entry: Option<(Source, PendingBundle)>,
    #[cfg(test)]
    pub(super) decodes: usize,
}

fn source(path: PathBuf, key: &VaultKey) -> Result<Option<Source>> {
    let metadata = match fs::metadata(&path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error).with_context(|| format!("read {}", path.display())),
    };
    Ok(Some(Source {
        modified: metadata.modified()?,
        bytes: metadata.len(),
        key: *key.as_bytes(),
        path,
    }))
}

fn cache(st: &AppState) -> std::sync::MutexGuard<'_, PendingCache> {
    // A poisoned cache is still only a cache: every hit is checked again.
    st.config_sync_pending
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

pub(super) fn load_pending(st: &AppState, key: &VaultKey) -> Result<Option<PendingBundle>> {
    let path = local_path(st, "pending.bin")?;
    let Some(current) = source(path.clone(), key)? else {
        cache(st).entry = None;
        return Ok(None);
    };
    if let Some((known, bundle)) = &cache(st).entry {
        if *known == current {
            return Ok(Some(bundle.clone()));
        }
    }
    let Some(mut bundle) = load_encrypted::<PendingBundle>(st, key, "local-pending", &path)? else {
        return Ok(None);
    };
    domains::retain_supported_entities(&mut bundle.manifest);
    if let Some(local) = &mut bundle.local_before {
        domains::retain_supported_entities(local);
    }
    bundle
        .approvals
        .retain(|item| domains::adapter_for(&item.entity.domain).is_some());
    bundle
        .conflicts
        .retain(|item| domains::adapter_for(&item.domain).is_some());
    let mut cache = cache(st);
    #[cfg(test)]
    {
        cache.decodes += 1;
    }
    cache.entry = Some((current, bundle.clone()));
    Ok(Some(bundle))
}

pub(super) fn store_pending(st: &AppState, key: &VaultKey, pending: &PendingBundle) -> Result<()> {
    cache(st).entry = None;
    persist_encrypted(
        st,
        key,
        "local-pending",
        &local_path(st, "pending.bin")?,
        pending,
    )
}

pub(super) fn clear_pending(st: &AppState) -> Result<()> {
    cache(st).entry = None;
    let path = local_path(st, "pending.bin")?;
    if path.exists() {
        fs::remove_file(path)?;
    }
    Ok(())
}
