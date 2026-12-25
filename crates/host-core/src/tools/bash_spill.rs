//! Foreground Bash raw output. Pipe readers never wait for storage.
mod file;
use super::OutputBudget;
use file::SpillFile;
use std::fs::File;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{sync_channel, Receiver, SyncSender, TrySendError};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::oneshot;
use tokio::time::{timeout_at, Instant};

const RESERVE: u64 = 1024 * 1024 * 1024;
const QUEUE: usize = 512; // 4 MiB of 8 KiB reads plus the initial prefix.
pub(super) const FINISH_TIMEOUT: Duration = Duration::from_secs(2);

// Include every writer's queued and in-flight bytes, including while a
// filesystem query is outstanding. A dropped queue releases its reservations.
static PENDING: AtomicU64 = AtomicU64::new(0);

struct Chunk(Vec<u8>);
impl Chunk {
    fn new(bytes: Vec<u8>) -> Self {
        PENDING.fetch_add(bytes.len() as u64, Ordering::SeqCst);
        Self(bytes)
    }
}
impl Drop for Chunk {
    fn drop(&mut self) {
        PENDING.fetch_sub(self.0.len() as u64, Ordering::SeqCst);
    }
}

type Outcome = Result<(Arc<SpillFile>, u64, Option<String>), String>;

// A prefix may finish long before the command (low space or a full queue).
// Keep ownership with the writer until the foreground result accepts it.
// Dropping the result on abort, yield or timeout releases the writer instead.
struct Report {
    outcome: Outcome,
    keep: oneshot::Sender<()>,
}

fn publish(send: oneshot::Sender<Report>, outcome: Outcome) {
    let (keep, accepted) = oneshot::channel();
    let owned = outcome.as_ref().ok().map(|(file, _, _)| file.clone());
    let _ = send.send(Report { outcome, keep });
    if let Some(file) = owned {
        if accepted.blocking_recv().is_err() {
            file.discard();
        }
    }
}

#[derive(Default)]
pub(super) struct Spill {
    target: Option<PathBuf>,
    prefix: Vec<u8>,
    total: u64,
    decoded_bytes: usize,
    newlines: u64,
    partial_line: bool,
    tx: Option<SyncSender<Chunk>>,
    done: Option<oneshot::Receiver<Report>>,
    report: Option<Report>,
    keep: Option<oneshot::Sender<()>>,
    stopped: Option<&'static str>,
}

impl Spill {
    pub(super) fn new(scratch: Option<&Path>, label: &str) -> Self {
        Self {
            target: scratch.map(|dir| {
                dir.join("tool-output")
                    .join(format!("{label}-{}.log", uuid::Uuid::new_v4()))
            }),
            ..Self::default()
        }
    }

    pub(super) fn push(&mut self, raw: &[u8], decoded: &str, budget: OutputBudget) {
        self.total += raw.len() as u64;
        self.newlines += raw.iter().filter(|&&b| b == b'\n').count() as u64;
        if let Some(&last) = raw.last() {
            self.partial_line = last != b'\n';
        }
        if self.stopped.is_some() {
            return;
        }
        if self.done.is_none() {
            self.prefix.extend_from_slice(raw);
            // Invalid UTF-8 can expand during decoding. Spill in that case
            // too if the model would otherwise lose part of the result.
            self.decoded_bytes += decoded.len();
            if self.total <= budget.max_bytes as u64
                && self.decoded_bytes <= budget.max_bytes
                && self.lines() <= budget.max_lines as u64
            {
                return;
            }
            let bytes = std::mem::take(&mut self.prefix);
            let Some(path) = self.target.take() else {
                self.stopped = Some("session scratch unavailable");
                return;
            };
            let (tx, rx) = sync_channel(QUEUE);
            let (send, done) = oneshot::channel();
            if std::thread::Builder::new()
                .name("bash-spill".into())
                .spawn(move || {
                    let result = write_stream(&path, rx, &send, available);
                    publish(send, result);
                })
                .is_err()
            {
                self.stopped = Some("could not start output writer");
                return;
            }
            self.tx = Some(tx);
            self.done = Some(done);
            self.enqueue(bytes);
        } else if !raw.is_empty() {
            self.enqueue(raw.to_vec());
        }
    }

    fn lines(&self) -> u64 {
        self.newlines + u64::from(self.partial_line)
    }

    fn enqueue(&mut self, bytes: Vec<u8>) {
        if let Some(tx) = &self.tx {
            if let Err(error) = tx.try_send(Chunk::new(bytes)) {
                self.stopped = Some(match error {
                    TrySendError::Full(_) => "output writer queue full",
                    TrySendError::Disconnected(_) => "output writer stopped",
                });
                self.tx = None;
            }
        }
    }

    pub(super) async fn drain(&mut self, deadline: Instant) {
        self.tx = None;
        if let Some(done) = self.done.take() {
            match timeout_at(deadline, done).await {
                Ok(Ok(report)) => self.report = Some(report),
                Ok(Err(_)) => self.stopped = Some("output writer failed"),
                Err(_) => self.stopped = Some("output writer timed out"),
            }
        }
    }

    pub(super) fn accept(&mut self) {
        if let Some(keep) = self.keep.take() {
            let _ = keep.send(());
        }
    }

    pub(super) async fn hint(&mut self, deadline: Instant, interrupted: bool) -> String {
        let total = self.total;
        let lines = self.lines();
        let status = match self.confirm(deadline).await {
            Ok((path, count, reason)) => {
                let issue = reason.as_deref().or(self.stopped);
                let status = match issue {
                    None if count == total && !interrupted => "Full output saved".into(),
                    _ => format!(
                        "Partial output saved (first {count} bytes; {})",
                        issue.unwrap_or("incomplete capture")
                    ),
                };
                format!(
                    "{status} to {} — Grep it, or Read it with offset/limit.",
                    path.display()
                )
            }
            Err(reason) => format!("Output file unavailable: {reason}."),
        };
        format!("Total received: {total} bytes, {lines} lines. {status}")
    }

    // A partial writer can finish well before the other stream or the command.
    // Recheck its path after both writers drain, off the async executor.
    async fn confirm(
        &mut self,
        deadline: Instant,
    ) -> Result<(PathBuf, u64, Option<String>), String> {
        let report = self
            .report
            .take()
            .ok_or(self.stopped.unwrap_or("session scratch unavailable"))?;
        let (file, count, reason) = report.outcome?;
        let path = file.path.clone();
        let check = tokio::task::spawn_blocking(move || file.matches(count));
        if !matches!(timeout_at(deadline, check).await, Ok(Ok(true))) {
            return Err("could not verify the output file".into());
        }
        self.keep = Some(report.keep);
        Ok((path, count, reason))
    }
}

fn check_space(dir: &Path, free: impl Fn(&Path) -> io::Result<u64>) -> Result<(), String> {
    let pending = PENDING.load(Ordering::SeqCst);
    let space = free(dir).map_err(|e| format!("free space check failed: {e}"))?;
    if space < RESERVE.saturating_add(pending) {
        return Err("low disk space".into());
    }
    Ok(())
}

fn write_stream(
    path: &Path,
    rx: Receiver<Chunk>,
    done: &oneshot::Sender<Report>,
    free: impl Fn(&Path) -> io::Result<u64>,
) -> Outcome {
    let dir = path.parent().ok_or("missing output directory")?;
    let first = rx.recv().map_err(|_| "capture stopped")?;
    if done.is_closed() {
        return Err("session scratch unavailable".into());
    }
    if !crate::scratch::ensure_output_directory(dir)
        .map_err(|e| format!("cannot prepare scratch: {e}"))?
    {
        return Err("unsafe scratch directory".into());
    }
    check_space(dir, &free)?;
    // macOS temporary paths commonly start with /var rather than /private/var.
    // Normalize only the trusted base, leaving both scratch components to
    // the no-follow traversal.
    #[cfg(target_os = "macos")]
    let canonical = {
        let base = dir
            .parent()
            .and_then(Path::parent)
            .ok_or("missing scratch base")?;
        crate::workspace::simple_canonicalize(base)
            .map_err(|e| format!("cannot resolve scratch base: {e}"))?
            .join(
                path.strip_prefix(base)
                    .map_err(|_| "invalid scratch path")?,
            )
    };
    #[cfg(target_os = "macos")]
    let path = canonical.as_path();
    let original = super::write_scope::create_spill(path)
        .map_err(|e| format!("cannot create output file: {e}"))?;
    #[cfg(windows)]
    if crate::file_resources::windows_file_id(&original).is_none() {
        return Err("cannot confirm output file identity".into());
    }
    let duplicate = original.try_clone();
    let owned = Arc::new(SpillFile::new(path, original));
    let mut file = duplicate.map_err(|e| {
        owned.discard();
        format!("cannot pin output file: {e}")
    })?;
    let mut saved = 0;
    let mut reason = None;
    for chunk in std::iter::once(first).chain(rx) {
        if done.is_closed() {
            break;
        }
        if saved > 0 {
            if let Err(error) = check_space(dir, &free) {
                reason = Some(error);
                break;
            }
        }
        if let Err(error) = append(&mut file, &chunk.0, &mut saved) {
            reason = Some(format!("write failed: {error}"));
            break;
        }
    }
    if done.is_closed() {
        drop(file);
        owned.discard();
        return Err("capture stopped".into());
    }
    let synced = file.sync_all();
    if let Err(error) = synced.and(close(file)) {
        owned.discard();
        return Err(format!("cannot confirm output file: {error}"));
    }
    if saved == 0 || !owned.matches(saved) {
        owned.discard();
        return Err(reason.unwrap_or_else(|| "output file unavailable".into()));
    }
    Ok((owned, saved, reason))
}

fn append(mut file: impl Write, mut bytes: &[u8], saved: &mut u64) -> io::Result<()> {
    while !bytes.is_empty() {
        match file.write(bytes) {
            Ok(0) => return Err(io::ErrorKind::WriteZero.into()),
            Ok(n) => {
                *saved += n as u64;
                bytes = &bytes[n..];
            }
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        }
    }
    Ok(())
}

// File::drop ignores close errors. Check the final handle before advertising a copy.
#[cfg(windows)]
fn close(file: File) -> io::Result<()> {
    use std::os::windows::io::IntoRawHandle;
    // SAFETY: ownership transfers once, so Drop will not close the handle again.
    if unsafe { windows_sys::Win32::Foundation::CloseHandle(file.into_raw_handle()) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(unix)]
fn close(file: File) -> io::Result<()> {
    use std::os::unix::io::IntoRawFd;
    // SAFETY: consume the owned descriptor exactly once, even on EINTR.
    if unsafe { libc::close(file.into_raw_fd()) } != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(windows)]
fn available(dir: &Path) -> io::Result<u64> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;
    let path: Vec<u16> = dir.as_os_str().encode_wide().chain([0]).collect();
    let mut bytes = 0;
    // SAFETY: NUL-terminated path, valid output pointer, unused outputs optional.
    if unsafe {
        GetDiskFreeSpaceExW(
            path.as_ptr(),
            &mut bytes,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    Ok(bytes)
}

#[cfg(unix)]
fn available(dir: &Path) -> io::Result<u64> {
    use std::os::unix::ffi::OsStrExt;
    let path = std::ffi::CString::new(dir.as_os_str().as_bytes())?;
    let mut stat = std::mem::MaybeUninit::uninit();
    // SAFETY: path is NUL terminated and statvfs initializes stat on success.
    if unsafe { libc::statvfs(path.as_ptr(), stat.as_mut_ptr()) } != 0 {
        return Err(io::Error::last_os_error());
    }
    let stat = unsafe { stat.assume_init() };
    Ok((stat.f_bavail as u64).saturating_mul(stat.f_frsize as u64))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tools::{CapturedOutput, BUDGET_SHELL, BUDGET_SHELL_ERR};
    use std::cell::Cell;
    use std::fs;

    #[tokio::test]
    async fn exact_limits_and_one_more_byte_preserve_raw_chunks() {
        for mut raw in [
            vec![b'x'; BUDGET_SHELL.max_bytes],
            vec![b'\n'; BUDGET_SHELL.max_lines],
        ] {
            let scratch = tempfile::tempdir().unwrap();
            let dir = scratch.path().join("tool-output");
            let mut capture = CapturedOutput::stream(BUDGET_SHELL, Some(scratch.path()), "stdout");
            for part in raw.chunks(8192) {
                capture.push(part);
            }
            assert!(!dir.exists());
            capture.push(b"!");
            raw.push(b'!');
            for part in [&[0xe9, 0x94][..], &[0x99, 0xff, b'\n']] {
                capture.push(part);
                raw.extend_from_slice(part);
            }
            capture.finish();
            let (preview, cut) = capture.preview().await.unwrap();
            assert!(cut && preview.contains("Full output saved"));
            let path = fs::read_dir(dir).unwrap().next().unwrap().unwrap().path();
            assert_eq!(fs::read(path).unwrap(), raw);
        }
    }

    #[tokio::test]
    async fn spill_crosses_capture_line_limit_and_preserves_split_utf8() {
        let scratch = tempfile::tempdir().unwrap();
        let mut stream = CapturedOutput::stream(BUDGET_SHELL_ERR, Some(scratch.path()), "stderr");
        let raw = "a\n".repeat(200_001) + "错";
        for chunk in raw.as_bytes().chunks(8192) {
            let (first, last) = chunk.split_at(chunk.len() - 1);
            stream.push(first);
            stream.push(last);
        }
        let (preview, cut) = stream.preview().await.unwrap();
        assert!(cut && preview.ends_with('错') && preview.contains("200002 lines"));
        let path = fs::read_dir(scratch.path().join("tool-output"))
            .unwrap()
            .next()
            .unwrap()
            .unwrap()
            .path();
        assert_eq!(fs::read_to_string(path).unwrap(), raw);
    }

    #[test]
    fn space_checks_include_other_writers_and_stop_at_a_prefix() {
        let scratch = tempfile::tempdir().unwrap();
        let path = scratch.path().join("tool-output/test.log");
        let other = Chunk::new(vec![0; 1024]);
        assert!(check_space(scratch.path(), |_| Ok(RESERVE + 1023)).is_err());
        drop(other);
        let (tx, rx) = sync_channel(2);
        let (done, _result) = oneshot::channel();
        tx.send(Chunk::new(b"before".to_vec())).unwrap();
        tx.send(Chunk::new(b"after".to_vec())).unwrap();
        drop(tx);
        let initial = Cell::new(true);
        let (_, count, reason) = write_stream(&path, rx, &done, |_| {
            Ok(if initial.replace(false) { u64::MAX } else { 0 })
        })
        .unwrap();
        assert_eq!(count, 6);
        assert_eq!(fs::read(&path).unwrap(), b"before");
        assert_eq!(reason.as_deref(), Some("low disk space"));
    }

    #[test]
    fn refused_or_failed_space_probe_never_opens_a_file() {
        let scratch = tempfile::tempdir().unwrap();
        let path = scratch.path().join("tool-output/test.log");
        for free in [Ok(0), Err(io::ErrorKind::PermissionDenied)] {
            let (tx, rx) = sync_channel(1);
            let (done, _result) = oneshot::channel();
            tx.send(Chunk::new(vec![1])).unwrap();
            drop(tx);
            let reason =
                write_stream(&path, rx, &done, |_| free.map_err(io::Error::from)).unwrap_err();
            assert!(reason.contains("space"));
            assert!(!path.exists());
        }
    }

    #[test]
    fn failed_write_counts_only_confirmed_bytes() {
        let mut buffer = [0; 3];
        let mut saved = 0;
        assert!(append(&mut buffer[..], b"abcdef", &mut saved).is_err());
        assert_eq!(saved, 3);
        assert_eq!(&buffer, b"abc");
    }

    #[tokio::test]
    async fn stalled_writer_stops_at_queue_bound_without_claiming_a_full_copy() {
        let (tx, rx) = sync_channel(1);
        let (done, result) = oneshot::channel();
        let mut spill = Spill {
            tx: Some(tx),
            done: Some(result),
            ..Spill::default()
        };
        for _ in 0..1000 {
            spill.push(b"xx", "xx", BUDGET_SHELL);
        }
        assert_eq!(rx.recv().unwrap().0, b"xx");
        assert!(rx.recv().is_err());
        let tmp = tempfile::NamedTempFile::new().unwrap();
        fs::write(tmp.path(), b"xx").unwrap();
        let file = Arc::new(SpillFile::new(
            &crate::workspace::simple_canonicalize(tmp.path()).unwrap(),
            tmp.reopen().unwrap(),
        ));
        let (keep, accepted) = oneshot::channel();
        assert!(done
            .send(Report {
                outcome: Ok((file, 2, None)),
                keep
            })
            .is_ok());
        let deadline = Instant::now() + FINISH_TIMEOUT;
        spill.drain(deadline).await;
        let hint = spill.hint(deadline, false).await;
        spill.accept();
        accepted.await.unwrap();
        assert!(
            hint.contains("2000 bytes")
                && hint.contains("first 2 bytes")
                && hint.contains("queue full")
        );
        assert!(!hint.contains("Full output saved"));
    }

    #[test]
    fn cancellation_after_early_partial_write_removes_unclaimed_file() {
        let scratch = tempfile::tempdir().unwrap();
        let path = crate::workspace::simple_canonicalize(scratch.path())
            .unwrap()
            .join("prefix.log");
        fs::write(&path, b"first").unwrap();
        let (send, done) = oneshot::channel();
        let prefix = Arc::new(SpillFile::new(&path, File::open(&path).unwrap()));
        let worker = std::thread::spawn(move || {
            publish(send, Ok((prefix, 5, Some("low disk space".into()))));
        });
        let report = done.blocking_recv().unwrap();
        assert!(path.exists());
        drop(report);
        worker.join().unwrap();
        assert!(!path.exists());
    }

    #[tokio::test]
    async fn late_writer_cannot_recreate_retired_scratch() {
        let data = tempfile::tempdir().unwrap();
        let dir = crate::scratch::session_dir(data.path(), "retired").unwrap();
        fs::create_dir_all(&dir).unwrap();
        let mut capture = CapturedOutput::stream(BUDGET_SHELL_ERR, Some(&dir), "stderr");
        crate::scratch::retire_session_dir(data.path(), "retired");
        capture.push("x\n".repeat(4001).as_bytes());
        capture.push(b"FINAL");
        let (preview, cut) = capture.preview().await.unwrap();
        assert!(cut && preview.contains("Output file unavailable") && preview.ends_with("FINAL"));
        assert!(!dir.exists());
    }

    #[tokio::test]
    async fn short_interrupted_read_keeps_body_and_marks_loss() {
        let mut stream = CapturedOutput::stream(BUDGET_SHELL, None, "stdout");
        stream.push(b"received");
        stream.interrupted();
        let (text, cut) = stream.preview().await.unwrap();
        assert!(cut && text.contains("received") && text.contains("pipe read interrupted"));
    }

    #[test]
    fn same_length_replacement_is_never_published_or_removed() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("tool-output/test.log");
        let (tx, rx) = sync_channel(2);
        let (done, _result) = oneshot::channel();
        tx.send(Chunk::new(b"first".to_vec())).unwrap();
        tx.send(Chunk::new(b"last".to_vec())).unwrap();
        drop(tx);
        let initial = Cell::new(true);
        let outcome = write_stream(&path, rx, &done, |_| {
            if !initial.replace(false) {
                fs::rename(&path, dir.path().join("moved.log"))?;
                fs::write(&path, b"unrelated")?;
            }
            Ok(u64::MAX)
        });
        assert!(outcome.is_err());
        assert_eq!(fs::read(path).unwrap(), b"unrelated");
    }

    #[tokio::test]
    async fn drain_timeout_only_marks_the_still_open_pipe() {
        use crate::tools::{
            drain_output, read_pipe, BashExecutionOptions, OutputNotifier, OutputStream,
            ProcessOwnership,
        };
        let dir = tempfile::tempdir().unwrap();
        let mut stdout = CapturedOutput::stream(BUDGET_SHELL, Some(dir.path()), "stdout");
        let mut stderr = CapturedOutput::stream(BUDGET_SHELL_ERR, Some(dir.path()), "stderr");
        let (tx, mut rx) = tokio::sync::mpsc::channel(32);
        let payload = vec![b'x'; BUDGET_SHELL.max_bytes + 1];
        let mut out_task = tokio::spawn(read_pipe(
            Some(std::io::Cursor::new(payload)),
            OutputStream::Stdout,
            tx.clone(),
        ));
        let (_held_open, reader) = tokio::io::duplex(64);
        let mut err_task = tokio::spawn(read_pipe(Some(reader), OutputStream::Stderr, tx));
        let mut notifier = OutputNotifier::new(&BashExecutionOptions::local("test".into(), None));
        let mut closed = false;
        let mut ownership = ProcessOwnership::default();
        drain_output(
            &mut rx,
            &mut closed,
            &mut stdout,
            &mut stderr,
            &mut notifier,
            None,
            &mut out_task,
            &mut err_task,
            0,
            &mut ownership,
            &mut None,
            false,
        )
        .await
        .unwrap();
        let (out, _) = stdout.preview().await.unwrap();
        let (err, cut) = stderr.preview().await.unwrap();
        assert!(out.contains("Full output saved") && !out.contains("interrupted"));
        assert!(cut && err.contains("pipe read interrupted"));
    }

    #[tokio::test]
    async fn replacement_after_drain_is_rejected_and_survives_cancellation() {
        let dir = tempfile::tempdir().unwrap();
        let path = crate::workspace::simple_canonicalize(dir.path())
            .unwrap()
            .join("first.log");
        fs::write(&path, b"first").unwrap();
        let original = Arc::new(SpillFile::new(&path, File::open(&path).unwrap()));
        let (send, done) = oneshot::channel();
        let worker = std::thread::spawn(move || publish(send, Ok((original, 5, None))));
        let mut spill = Spill {
            done: Some(done),
            total: 5,
            ..Spill::default()
        };
        let deadline = Instant::now() + FINISH_TIMEOUT;
        spill.drain(deadline).await;
        fs::rename(&path, dir.path().join("moved.log")).unwrap();
        fs::write(&path, b"other").unwrap();
        let hint = spill.hint(deadline, false).await;
        assert!(hint.contains("unavailable") && !hint.contains("first.log"));
        drop(spill);
        worker.join().unwrap();
        assert_eq!(fs::read(path).unwrap(), b"other");
    }

    #[tokio::test]
    async fn rendering_a_preview_does_not_commit_an_abandoned_call() {
        let dir = tempfile::tempdir().unwrap();
        let path = crate::workspace::simple_canonicalize(dir.path())
            .unwrap()
            .join("abandoned.log");
        fs::write(&path, b"first").unwrap();
        let original = Arc::new(SpillFile::new(&path, File::open(&path).unwrap()));
        let (send, done) = oneshot::channel();
        let worker = std::thread::spawn(move || publish(send, Ok((original, 5, None))));
        let mut spill = Spill {
            done: Some(done),
            total: 5,
            ..Spill::default()
        };
        let deadline = Instant::now() + FINISH_TIMEOUT;
        spill.drain(deadline).await;
        assert!(spill
            .hint(deadline, false)
            .await
            .contains("Full output saved"));
        drop(spill);
        worker.join().unwrap();
        assert!(!path.exists());
    }
}
