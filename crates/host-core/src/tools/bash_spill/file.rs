//! Keep the object alive until the foreground result accepts it. A pathname
//! alone (even with the expected length) cannot prove which file we created.
use crate::tools::write_scope;
use std::fs::File;
use std::io;
use std::path::{Path, PathBuf};

#[derive(Debug)]
pub(super) struct SpillFile {
    pub(super) path: PathBuf,
    original: File,
}

impl SpillFile {
    pub(super) fn new(path: &Path, original: File) -> Self {
        Self {
            path: path.to_owned(),
            original,
        }
    }

    pub(super) fn matches(&self, saved: u64) -> bool {
        self.check(false).is_ok_and(|len| len == saved)
    }

    pub(super) fn discard(&self) {
        if let Err(error) = self.check(true) {
            if error.kind() != io::ErrorKind::NotFound {
                tracing::warn!(%error, "could not safely remove abandoned Bash spill");
            }
        }
    }

    #[cfg(unix)]
    fn check(&self, remove: bool) -> io::Result<u64> {
        let len = self.original.metadata()?.len();
        let target = write_scope::verify_spill(&self.path, &self.original)?;
        if remove {
            target.remove_spill(&self.original)?;
        }
        Ok(len)
    }

    #[cfg(windows)]
    fn check(&self, remove: bool) -> io::Result<u64> {
        use crate::file_resources::windows_file_id;
        use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Storage::FileSystem::{
            FileDispositionInfo, SetFileInformationByHandle, DELETE, FILE_ATTRIBUTE_REPARSE_POINT,
            FILE_DISPOSITION_INFO, FILE_FLAG_OPEN_REPARSE_POINT, FILE_READ_ATTRIBUTES,
        };
        let _pinned = write_scope::verify_spill(&self.path, &self.original)?;
        let file = std::fs::OpenOptions::new()
            .access_mode(FILE_READ_ATTRIBUTES | if remove { DELETE } else { 0 })
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
            .open(&self.path)?;
        let metadata = file.metadata()?;
        let id = windows_file_id(&self.original);
        if !metadata.is_file()
            || metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
            || id.is_none()
            || windows_file_id(&file) != id
        {
            return Err(io::Error::other(
                "Bash output file replaced or identity unavailable",
            ));
        }
        if remove {
            // SAFETY: delete through the verified open handle, never a second path lookup.
            let info = FILE_DISPOSITION_INFO { DeleteFile: true };
            if unsafe {
                SetFileInformationByHandle(
                    file.as_raw_handle(),
                    FileDispositionInfo,
                    (&info as *const FILE_DISPOSITION_INFO).cast(),
                    std::mem::size_of_val(&info) as u32,
                )
            } == 0
            {
                return Err(io::Error::last_os_error());
            }
        }
        Ok(metadata.len())
    }
}
