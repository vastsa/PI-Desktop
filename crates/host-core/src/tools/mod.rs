use anyhow::{anyhow, Result};
use ignore::WalkBuilder;
use regex::RegexBuilder;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs::File;
use std::future::{pending, poll_fn, Future};
use std::io::{self, BufRead, BufReader, ErrorKind, Read};
use std::path::{Path, PathBuf};
use std::process::{ExitStatus, Stdio};
use std::sync::{
    atomic::{AtomicU64, Ordering},
    Arc,
};
use std::task::Poll;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
#[cfg(not(test))]
use tokio::io::AsyncWriteExt;
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::process::{ChildStderr, ChildStdin, ChildStdout, Command};
use tokio::sync::{mpsc, oneshot, watch};

use crate::background_tasks::{BackgroundTask, BackgroundTaskState};

use crate::workspace::{
    resolve_tool_path_with_external, simple_canonicalize, ContainedRoots, ToolRoot,
};

#[cfg(test)]
mod file_lease_tests;
mod grep_rg;
pub mod hashline;
pub mod ignore_rules;
mod image_dimensions;
#[cfg(any(unix, test))]
mod process_group;
pub mod shell;
#[cfg(windows)]
mod windows_process_tree;
pub(crate) mod write_scope;

pub use hashline::{HashlineContext, HashlineStore};

/// Ceiling on what the streaming capture retains per stream.
///
/// This is the *capture* bound, and it is deliberately larger than the
/// per-result budgets (`BUDGET_SHELL` and friends). The retained copy is what
/// spills to scratch, so capping capture at the result budget would leave the
/// spill file no fuller than the excerpt it exists to back. Bytes do the real
/// bounding here; the line ceiling is only a backstop against pathological
/// line counts, which is why it sits well above `BUDGET_SHELL.max_lines`.
pub const CAPTURE_MAX_BYTES: usize = SPILL_MAX_BYTES;
pub const CAPTURE_MAX_LINES: usize = 200_000;
pub const MAX_TIMEOUT_MS: u64 = 2_147_483_647;
pub const MIN_BASH_TIMEOUT_MS: u64 = 1_000;
pub const MAX_BASH_TIMEOUT_MS: u64 = 86_400_000;
pub const DEFAULT_BASH_TIMEOUT_MS: u64 = 60_000;
pub const YIELDED_BASH_DEFAULT_TIMEOUT_MS: u64 = 1_800_000;
const BASH_INITIAL_WAIT_MS: u64 = 10_000;
pub const INTERNAL_TOOL_RUNNER_FLAG: &str = "--internal-tool-runner";
// Windows inherits the parent process' Job Object unless the child is created
// with CREATE_BREAKAWAY_FROM_JOB. The hidden runner is immediately assigned to
// its own kill-on-close job, so leaving an outer launcher job keeps that job
// from becoming the runner's termination scope. The flag is only legal when the
// job the host is in grants JOB_OBJECT_LIMIT_BREAKAWAY_OK: `CreateProcess` fails
// the whole call with ERROR_ACCESS_DENIED otherwise.
#[cfg(any(windows, test))]
const WINDOWS_CREATE_NO_WINDOW: u32 = 0x0800_0000;
#[cfg(any(windows, test))]
const WINDOWS_CREATE_BREAKAWAY_FROM_JOB: u32 = 0x0100_0000;

#[cfg(any(windows, test))]
const fn windows_tool_runner_creation_flags(breakaway_allowed: bool) -> u32 {
    if breakaway_allowed {
        WINDOWS_CREATE_NO_WINDOW | WINDOWS_CREATE_BREAKAWAY_FROM_JOB
    } else {
        WINDOWS_CREATE_NO_WINDOW
    }
}

/// Whether the Job Object that contains this process grants breakaway.
///
/// Only the immediate job decides this; an ancestor in a nested chain that
/// withholds the grant leaves the child in that ancestor instead of failing the
/// call. A host that is not in a job never needs the flag, and one whose limits
/// cannot be read is treated as refusing it, because the host-owned job contains
/// the runner either way.
#[cfg(windows)]
fn windows_breakaway_allowed() -> bool {
    use windows_sys::Win32::System::JobObjects::{
        IsProcessInJob, JobObjectBasicLimitInformation, QueryInformationJobObject,
        JOBOBJECT_BASIC_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_BREAKAWAY_OK,
    };
    use windows_sys::Win32::System::Threading::GetCurrentProcess;

    let mut in_job = 0;
    if unsafe { IsProcessInJob(GetCurrentProcess(), std::ptr::null_mut(), &mut in_job) } == 0
        || in_job == 0
    {
        return false;
    }
    let mut limits = JOBOBJECT_BASIC_LIMIT_INFORMATION::default();
    let mut returned = 0u32;
    let queried = unsafe {
        QueryInformationJobObject(
            std::ptr::null_mut(),
            JobObjectBasicLimitInformation,
            (&mut limits as *mut JOBOBJECT_BASIC_LIMIT_INFORMATION).cast(),
            std::mem::size_of::<JOBOBJECT_BASIC_LIMIT_INFORMATION>() as u32,
            &mut returned,
        )
    };
    queried != 0 && limits.LimitFlags & JOB_OBJECT_LIMIT_BREAKAWAY_OK != 0
}

const PIPE_DRAIN_TIMEOUT: Duration = Duration::from_millis(750);
const PROCESS_TERMINATION_TIMEOUT: Duration = Duration::from_millis(2_000);
const OUTPUT_CHANNEL_CAPACITY: usize = 64;
const OUTPUT_NOTIFICATION_INTERVAL: Duration = Duration::from_millis(100);
const OUTPUT_NOTIFICATION_MAX_CHUNK_BYTES: usize = 16 * 1024;
const MAX_OUTPUT_NOTIFICATIONS: usize = 1024;
const RUNNER_CONFIG_MAX_BYTES: usize = 64 * 1024;
const RUNNER_SPAWN_BACKOFFS_MS: [u64; 3] = [50, 100, 250];
const INTERNAL_RUNNER_ERROR_PREFIX: &str = "PI_DESKTOP_RUNNER_ERROR\t";

#[cfg(windows)]
use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
#[cfg(windows)]
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
    SetInformationJobObject, TerminateJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
    JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
};

#[cfg(windows)]
#[derive(Debug, Default)]
pub(crate) struct ProcessOwnership {
    job: Option<HANDLE>,
}
#[cfg(not(windows))]
#[derive(Debug, Default)]
pub(crate) struct ProcessOwnership;

impl ProcessOwnership {
    #[cfg(windows)]
    fn assign(child: &tokio::process::Child) -> Result<Self, String> {
        let job = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
        if job.is_null() {
            return Err("CreateJobObjectW failed for the shell runner".into());
        }

        let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        let configured = unsafe {
            SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            ) != 0
        };
        if !configured {
            unsafe {
                CloseHandle(job);
            }
            return Err("SetInformationJobObject failed for the shell runner".into());
        }
        let Some(handle) = child.raw_handle() else {
            unsafe {
                CloseHandle(job);
            }
            return Err("shell runner has no process handle".into());
        };
        if unsafe { AssignProcessToJobObject(job, handle) == 0 } {
            unsafe {
                CloseHandle(job);
            }
            return Err("AssignProcessToJobObject failed for the shell runner".into());
        }
        Ok(Self { job: Some(job) })
    }

    #[cfg(unix)]
    fn assign(child: &tokio::process::Child) -> Result<Self, String> {
        let Some(pid) = child.id() else {
            return Err("shell runner has no process ID".into());
        };
        let process_group = unsafe { libc::getpgid(pid as libc::pid_t) };
        if process_group < 0 {
            return Err(format!(
                "getpgid failed for the shell runner: {}",
                io::Error::last_os_error()
            ));
        }
        if process_group != pid as libc::pid_t {
            return Err("shell runner was not placed in its own process group".into());
        }
        Ok(Self)
    }

    #[cfg(all(not(windows), not(unix)))]
    fn assign(_child: &tokio::process::Child) -> Result<Self, String> {
        Err("shell runner process-group ownership is unsupported on this platform".into())
    }

    #[cfg(windows)]
    fn terminate(&self, pid: u32) -> Result<(), String> {
        let Some(job) = self.job else {
            return Err("shell runner process ownership is unavailable".into());
        };
        let mut job_error = if unsafe { TerminateJobObject(job, 1) == 0 } {
            Some("TerminateJobObject failed for the shell runner".to_string())
        } else {
            None
        };

        // When a shell is spawned on Windows, child processes created by the
        // shell (and their descendants) might escape the Job Object if they
        // were spawned before or concurrently with AssignProcessToJobObject.
        // To guarantee clean termination of the entire tree, take a snapshot of
        // processes and explicitly terminate any descendants of `pid`.
        let tree_error = if pid != 0 {
            terminate_windows_process_tree(pid).err()
        } else {
            None
        };

        if let Some(err) = job_error.take().or(tree_error) {
            Err(err)
        } else {
            Ok(())
        }
    }

    #[cfg(unix)]
    fn terminate(&self, pid: u32) -> Result<(), String> {
        process_group::signal(pid, libc::SIGKILL)
            .map(|_| ())
            .map_err(|error| format!("killpg failed for the shell runner: {error}"))
    }

    #[cfg(all(not(windows), not(unix)))]
    fn terminate(&self, _pid: u32) -> Result<(), String> {
        Err("shell runner process-tree ownership is unsupported on this platform".into())
    }

    #[cfg(windows)]
    fn close_now(&mut self) {
        if let Some(job) = self.job.take() {
            unsafe {
                CloseHandle(job);
            }
        }
    }

    #[cfg(not(windows))]
    fn close_now(&mut self) {}

    /// Releases a normally-completed runner's job without terminating the
    /// remaining members. The runner has exited cleanly, so only descendants
    /// the command intentionally left behind (detached daemons, orphaned
    /// grandchildren) are still in the job; clearing KILL_ON_JOB_CLOSE before
    /// closing the handle turns the job into a passive container so they
    /// survive a normal exit. Timeout, cancellation, stop, and lifecycle-error
    /// paths keep the full kill semantics via terminate_fail_closed/close_now.
    #[cfg(windows)]
    pub(crate) fn release(&mut self) -> Result<(), String> {
        if let Some(job) = self.job.take() {
            // An all-zero limit set clears JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
            // the only flag this code ever sets. A failed call must be
            // diagnosable (#2738 review): the containment state is unknown, so
            // the supervisor marks the lifecycle failed instead of assuming
            // the release succeeded.
            let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
            let cleared = unsafe {
                SetInformationJobObject(
                    job,
                    JobObjectExtendedLimitInformation,
                    (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                    std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                ) != 0
            };
            unsafe {
                CloseHandle(job);
            }
            if !cleared {
                return Err(
                    "SetInformationJobObject failed while releasing the shell runner job".into(),
                );
            }
        }
        Ok(())
    }

    #[cfg(not(windows))]
    pub(crate) fn release(&mut self) -> Result<(), String> {
        Ok(())
    }

    /// On macOS distinguish a delivered stop from an already absent group.
    pub(crate) fn request_background_stop(&mut self, pid: u32) -> Result<bool, String> {
        #[cfg(target_os = "macos")]
        {
            process_group::signal(pid, libc::SIGKILL)
                .map_err(|error| format!("killpg failed for the shell runner: {error}"))
        }
        #[cfg(not(target_os = "macos"))]
        self.terminate_fail_closed(pid).map(|()| true)
    }

    pub(crate) async fn cleanup_after_stopped_exit(&mut self, pid: u32) -> Result<(), String> {
        #[cfg(target_os = "macos")]
        {
            process_group::confirm_cleanup(process_group::signal(pid, libc::SIGKILL), || {
                process_group::signal(pid, 0)
            })
            .await
            .map_err(|error| format!("killpg failed for the shell runner: {error}"))
        }
        #[cfg(not(target_os = "macos"))]
        self.terminate_fail_closed(pid)
    }

    pub(crate) fn terminate_fail_closed(&mut self, pid: u32) -> Result<(), String> {
        match self.terminate(pid) {
            Ok(()) => Ok(()),
            Err(error) => {
                // On Windows closing a configured kill-on-close job is the
                // final containment mechanism if an explicit termination call
                // fails. Unix has no ownership handle to close.
                self.close_now();
                Err(error)
            }
        }
    }
}
#[cfg(windows)]
// Windows kernel handles are process-wide and safe to move between Tokio
// worker threads; the ownership wrapper closes exactly one job handle.
unsafe impl Send for ProcessOwnership {}

#[cfg(windows)]
unsafe impl Sync for ProcessOwnership {}

#[cfg(windows)]
impl Drop for ProcessOwnership {
    fn drop(&mut self) {
        self.close_now();
    }
}

#[cfg(windows)]
fn terminate_windows_process_tree(root_pid: u32) -> Result<(), String> {
    windows_process_tree::terminate_tree(root_pid)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ToolRunnerStartConfig {
    pub(crate) program: PathBuf,
    pub(crate) args: Vec<String>,
    pub(crate) workspace: PathBuf,
    #[serde(default)]
    pub(crate) scratch_dir: Option<PathBuf>,
    #[serde(default)]
    pub(crate) env_path: Option<String>,
    /// Session-scoped variables such as `PI_PORT` for an isolated worktree
    /// (ADR 0329). Empty for every other call.
    #[serde(default)]
    pub(crate) extra_env: Vec<(String, String)>,
}

fn path_has_nul(path: &Path) -> bool {
    path.to_string_lossy().contains('\0')
}

fn validate_runner_config(config: &ToolRunnerStartConfig) -> Result<(), String> {
    if config.program.as_os_str().is_empty() || path_has_nul(&config.program) {
        return Err("runner config has an invalid shell program".into());
    }
    if config.workspace.as_os_str().is_empty() || path_has_nul(&config.workspace) {
        return Err("runner config has an invalid workspace path".into());
    }
    if config.args.iter().any(|argument| argument.contains('\0')) {
        return Err("runner config contains an argument with an embedded NUL".into());
    }
    if config
        .scratch_dir
        .as_deref()
        .is_some_and(|path| path.as_os_str().is_empty() || path_has_nul(path))
    {
        return Err("runner config has an invalid scratch directory".into());
    }
    if config
        .env_path
        .as_deref()
        .is_some_and(|path| path.contains('\0'))
    {
        return Err("runner config contains an environment PATH with an embedded NUL".into());
    }
    Ok(())
}

fn is_transient_spawn_error(error: &io::Error) -> bool {
    error.kind() == io::ErrorKind::WouldBlock || matches!(error.raw_os_error(), Some(11) | Some(35))
}

async fn spawn_with_retries(
    command: &mut Command,
) -> Result<tokio::process::Child, (String, String)> {
    let mut last_error = None;
    for (attempt, delay_ms) in RUNNER_SPAWN_BACKOFFS_MS.iter().copied().enumerate() {
        match command.spawn() {
            Ok(child) => return Ok(child),
            Err(error)
                if is_transient_spawn_error(&error)
                    && attempt + 1 < RUNNER_SPAWN_BACKOFFS_MS.len() =>
            {
                last_error = Some(error);
                tokio::time::sleep(Duration::from_millis(delay_ms)).await;
            }
            Err(error) => {
                last_error = Some(error);
                break;
            }
        }
    }

    let error = last_error.expect("runner spawn always records an error");
    let code = if is_transient_spawn_error(&error) {
        "PROCESS_RESOURCE_EXHAUSTED"
    } else {
        "TOOL_FAILED"
    };
    Err((code.into(), format!("shell runner spawn failed: {error}")))
}

fn encode_runner_config(config: &ToolRunnerStartConfig) -> Result<Vec<u8>, String> {
    validate_runner_config(config)?;
    let json = serde_json::to_vec(config)
        .map_err(|error| format!("failed to encode shell runner config: {error}"))?;
    if json.is_empty() || json.len() > RUNNER_CONFIG_MAX_BYTES || json.len() > u32::MAX as usize {
        return Err("shell runner config is too large".into());
    }
    let mut frame = Vec::with_capacity(4 + json.len());
    frame.extend_from_slice(&(json.len() as u32).to_le_bytes());
    frame.extend_from_slice(&json);
    Ok(frame)
}

fn decode_runner_config(frame: &[u8]) -> Result<ToolRunnerStartConfig, String> {
    if frame.len() < 4 {
        return Err("shell runner config frame is truncated".into());
    }
    let length = u32::from_le_bytes([frame[0], frame[1], frame[2], frame[3]]) as usize;
    if length == 0 || length > RUNNER_CONFIG_MAX_BYTES {
        return Err("shell runner config length is invalid".into());
    }
    let expected = 4usize
        .checked_add(length)
        .ok_or_else(|| "shell runner config length overflowed".to_string())?;
    if frame.len() != expected {
        return Err("shell runner config frame length does not match its payload".into());
    }
    let config: ToolRunnerStartConfig = serde_json::from_slice(&frame[4..])
        .map_err(|error| format!("invalid shell runner config JSON: {error}"))?;
    validate_runner_config(&config)?;
    Ok(config)
}

async fn read_runner_config<R>(reader: &mut R) -> Result<ToolRunnerStartConfig, String>
where
    R: AsyncRead + Unpin,
{
    let mut length_bytes = [0u8; 4];
    reader
        .read_exact(&mut length_bytes)
        .await
        .map_err(|error| format!("failed to read shell runner config length: {error}"))?;
    let length = u32::from_le_bytes(length_bytes) as usize;
    if length == 0 || length > RUNNER_CONFIG_MAX_BYTES {
        return Err("shell runner config length is invalid".into());
    }
    let mut payload = vec![0u8; length];
    reader
        .read_exact(&mut payload)
        .await
        .map_err(|error| format!("failed to read shell runner config payload: {error}"))?;
    let mut frame = Vec::with_capacity(4 + payload.len());
    frame.extend_from_slice(&length_bytes);
    frame.extend_from_slice(&payload);
    decode_runner_config(&frame)
}

#[cfg(unix)]
async fn monitor_runner_control_pipe(mut control: tokio::io::Stdin) -> io::Result<()> {
    let mut buffer = [0u8; 1024];
    loop {
        if control.read(&mut buffer).await? == 0 {
            return Ok(());
        }
    }
}

#[cfg(unix)]
fn kill_runner_process_group() -> io::Result<()> {
    let result = unsafe { libc::killpg(0, libc::SIGKILL) };
    if result == 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

fn runner_exit_code(status: ExitStatus) -> i32 {
    if let Some(code) = status.code() {
        return code;
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::ExitStatusExt;

        status.signal().map(|signal| 128 + signal).unwrap_or(1)
    }
    #[cfg(not(unix))]
    {
        1
    }
}

/// Entry point for the hidden child mode. It deliberately reads the config
/// before starting the shell, so the host can assign process ownership before
/// any command descendant exists.
pub async fn run_internal_tool_runner() -> Result<i32> {
    let mut control = tokio::io::stdin();
    let config = read_runner_config(&mut control)
        .await
        .map_err(|error| anyhow!(error))?;

    let mut command = Command::new(&config.program);
    command
        .args(&config.args)
        .current_dir(&config.workspace)
        .stdin(Stdio::null())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit())
        .kill_on_drop(true);
    if let Some(scratch_dir) = config.scratch_dir.as_deref() {
        command.env("PI_SCRATCH_DIR", scratch_dir);
    }
    if let Some(path) = config.env_path.as_deref() {
        command.env("PATH", path);
    }
    for (name, value) in &config.extra_env {
        command.env(name, value);
    }
    #[cfg(windows)]
    {
        command.creation_flags(0x0800_0000);
    }

    let mut child = match spawn_with_retries(&mut command).await {
        Ok(child) => child,
        Err((code, message)) if code == "PROCESS_RESOURCE_EXHAUSTED" => {
            eprintln!("{INTERNAL_RUNNER_ERROR_PREFIX}{code}\t{message}");
            return Ok(1);
        }
        Err((code, message)) => return Err(anyhow!("{code}: {message}")),
    };

    #[cfg(unix)]
    {
        let mut monitor = tokio::spawn(monitor_runner_control_pipe(control));
        let status = tokio::select! {
            status = child.wait() => {
                monitor.abort();
                let _ = monitor.await;
                status.map_err(|error| anyhow!("shell runner failed while waiting for shell: {error}"))?
            }
            control_result = &mut monitor => {
                let control_error = match control_result {
                    Ok(Ok(())) => None,
                    Ok(Err(error)) => Some(error),
                    Err(error) => Some(io::Error::other(error)),
                };
                let kill_result = kill_runner_process_group();
                if let Some(error) = control_error {
                    if let Err(kill_error) = kill_result {
                        let _ = child.kill().await;
                        let _ = child.wait().await;
                        return Err(anyhow!(
                            "shell runner control pipe failed: {error}; process-group kill failed: {kill_error}"
                        ));
                    }
                    let _ = child.wait().await;
                    return Err(anyhow!("shell runner control pipe failed: {error}"));
                }
                if let Err(error) = kill_result {
                    let _ = child.kill().await;
                    let _ = child.wait().await;
                    return Err(anyhow!("shell runner failed to kill its process group: {error}"));
                }
                let _ = child.wait().await;
                return Ok(1);
            }
        };
        Ok(runner_exit_code(status))
    }

    #[cfg(not(unix))]
    {
        let status = child
            .wait()
            .await
            .map_err(|error| anyhow!("shell runner failed while waiting for shell: {error}"))?;
        Ok(runner_exit_code(status))
    }
}
/// Which end of an over-budget payload survives.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Direction {
    Head,
    Tail,
}

/// Per-tool output budget (spec 03-runtime/16).
///
/// One shared 256KB cap used to govern every tool, which in practice meant no
/// cap at all: measured sessions averaged 154KB per `Read` and spent 56% of
/// their whole context on read/search results, which then forced compaction
/// and re-searching. Search and read results still get a tighter budget than
/// shell because they are re-fetchable on demand. 48KB was too tight: a 500-line
/// window of ordinary source or a spec table row already overflowed, so almost
/// every Read reported `truncated` and the agent re-searched what it had.
#[derive(Debug, Clone, Copy)]
pub struct OutputBudget {
    pub max_bytes: usize,
    pub max_lines: usize,
    pub direction: Direction,
}

/// Read / Glob / Grep. 128KB fits a 2000-line window of typical source; 4000
/// lines is the explicit ceiling so a default window is not also the max.
pub const BUDGET_SEARCH: OutputBudget = OutputBudget {
    max_bytes: 128 * 1024,
    max_lines: 4000,
    direction: Direction::Head,
};

/// Bash stdout: a command's output is usually the whole point of the call and
/// cannot be re-derived by narrowing a pattern, so it keeps a larger share.
pub const BUDGET_SHELL: OutputBudget = OutputBudget {
    max_bytes: 96 * 1024,
    max_lines: 4000,
    direction: Direction::Head,
};

/// Bash stderr keeps the tail: when a command fails, the actionable message is
/// the last thing it printed. Dropping it to retain 96KB of progress noise is
/// exactly what makes the model retry blindly.
pub const BUDGET_SHELL_ERR: OutputBudget = OutputBudget {
    max_bytes: 96 * 1024,
    max_lines: 4000,
    direction: Direction::Tail,
};

/// Upper bound on a spilled full-output copy. Bounded for two reasons: the
/// buffer is held in host memory before it lands on disk, and a runaway
/// command must not fill the user's disk. 512KB covers the realistic "grep the
/// full log" follow-up.
pub const SPILL_MAX_BYTES: usize = 512 * 1024;

/// Longest single line any tool hands to the model. Minified bundles and
/// sourcemaps are routinely one multi-megabyte line; 2000 chars also clipped
/// ordinary spec tables and JSONL, which then marked the whole Read truncated.
/// 16,384 still clips a minified one-liner while leaving a decision-log row
/// intact. The byte budget still bounds how many such lines a result can hold.
pub const MAX_LINE_CHARS: usize = 16_384;

/// Read window when the caller does not ask for one.
const DEFAULT_READ_LINES: usize = 2000;

/// Grep hits returned when the caller does not ask for a limit.
const GREP_DEFAULT_HEAD_LIMIT: usize = 200;

/// Bound on the file list Grep sorts before scanning, so a pathological tree
/// cannot make the candidate pass itself unbounded.
const GREP_MAX_CANDIDATE_FILES: usize = 20_000;

/// Glob entries returned when the caller does not ask for a limit, and the
/// ceiling it may ask for.
const GLOB_DEFAULT_LIMIT: usize = 100;
const GLOB_MAX_LIMIT: usize = 1000;

/// Internal-only classifier used to enrich a public INVALID_ARGUMENT result
/// with a machine-actionable Glob recovery. It never crosses the RPC boundary.
const READ_PATH_IS_DIRECTORY: &str = "READ_PATH_IS_DIRECTORY";

/// Extensions we refuse to read as text even when the byte sniff is
/// inconclusive (a short archive header can look printable).
const BINARY_EXTENSIONS: &[&str] = &[
    "7z", "a", "bin", "class", "dat", "dll", "doc", "docx", "dylib", "exe", "gz", "ico", "jar",
    "lib", "o", "obj", "odp", "ods", "odt", "pdf", "png", "ppt", "pptx", "pyc", "pyo", "so", "tar",
    "wasm", "war", "webp", "xls", "xlsx", "zip",
];

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolsExecuteParams {
    pub session_id: String,
    pub turn_id: Option<String>,
    pub tool_call_id: String,
    pub tool_name: String,
    pub args: Value,
    /// Restrict an automatic composer Read to the local project.
    #[serde(default)]
    pub workspace_only: bool,
    /// Host-issued source-order binding, not a permission or resource claim.
    #[serde(default)]
    pub file_batch_ticket: Option<String>,
    #[serde(rename = "mode")]
    pub _mode: String,
    pub declared_risk: Option<String>,
    pub ptc_binding: Option<String>,
    /// Permission scope of a subagent's tool call (ADR 0089): when present,
    /// the call resolves under this mode instead of the session's effective
    /// permission mode. `inherit` and absent behave identically.
    #[serde(default)]
    pub permission_scope: Option<String>,
    /// Chain id of a Write/Edit subagent with its own worktree (ADR 0329).
    /// host-core resolves it against its registry; an unknown id is ignored.
    #[serde(default)]
    pub delegation_id: Option<String>,
    /// Frozen per-delegation restriction from the trusted runtime, not a tool
    /// argument or an approval. Omit for unscoped calls; `[]` denies every write.
    #[serde(default, deserialize_with = "write_scope::deserialize")]
    pub write_scope: Option<write_scope::WriteScope>,
    #[serde(default)]
    pub expected_command_shell_id: Option<String>,
    #[serde(default)]
    pub expected_command_shell_dialect: Option<String>,
    #[serde(default)]
    pub run_in_background: bool,
    #[serde(default)]
    pub yield_after_initial_wait: bool,
    pub timeout_ms: Option<u64>,
    /// Action names that may run in Plan or Goal mode (ADR 0211). When
    /// set and non-empty, host-core admits this `plugin_*` tool in
    /// contract modes even though plugins are otherwise Plan-denied; the
    /// plugin-runtime still enforces the per-action restriction at
    /// execute time.
    #[serde(default)]
    pub plan_safe_actions: Option<Vec<String>>,
    /// A Bash call that runs a staged mode's pending `run` exit gate (ADR
    /// mode-definitions). host-core verifies it against the run before
    /// executing and records the exit code for `modes.gateResult`.
    #[serde(default)]
    pub mode_gate: Option<ModeGateRef>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModeGateRef {
    pub run_id: String,
    pub gate_index: i64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolsExecuteResult {
    pub tool_call_id: String,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_error: Option<bool>,
    pub content: Value,
    pub duration_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub denied: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub command_shell_id: Option<String>,
}

fn fits(text: &str, budget: OutputBudget) -> bool {
    text.len() <= budget.max_bytes && text.lines().count() <= budget.max_lines
}

/// Truncate to `budget`, first spilling the fuller copy under `scratch` so the
/// marker can point the model at something it can Grep instead of re-running
/// the command. Best-effort: a failed spill costs the hint, never the result.
fn truncate_with_spill(
    text: &str,
    budget: OutputBudget,
    scratch: Option<&Path>,
    label: &str,
) -> (String, bool) {
    if fits(text, budget) {
        return (text.to_string(), false);
    }
    let spilled = spill_output(scratch, label, text);
    (truncate_to(text, budget, spilled.as_deref()), true)
}

fn truncate_to(text: &str, budget: OutputBudget, spilled: Option<&Path>) -> String {
    let lines: Vec<&str> = text.lines().collect();
    let window: &[&str] = match budget.direction {
        Direction::Head => &lines[..lines.len().min(budget.max_lines)],
        Direction::Tail => &lines[lines.len().saturating_sub(budget.max_lines)..],
    };

    let mut kept: Vec<&str> = Vec::new();
    let mut bytes = 0_usize;
    let mut single_line_clip = None;
    match budget.direction {
        Direction::Head => {
            for line in window {
                let size = line.len() + usize::from(!kept.is_empty());
                if bytes + size > budget.max_bytes {
                    break;
                }
                kept.push(line);
                bytes += size;
            }
        }
        Direction::Tail => {
            for line in window.iter().rev() {
                let size = line.len() + usize::from(!kept.is_empty());
                if bytes + size > budget.max_bytes {
                    break;
                }
                kept.push(line);
                bytes += size;
            }
            kept.reverse();
        }
    }

    // A single line longer than the entire budget (minified bundle, `tr`-style
    // one-shot output) fits no complete line, and returning nothing at all
    // would be worse than returning a prefix of it.
    if kept.is_empty() {
        if let Some(line) = match budget.direction {
            Direction::Head => window.first(),
            Direction::Tail => window.last(),
        } {
            let clipped = match budget.direction {
                Direction::Head => clip_head(line, budget.max_bytes),
                Direction::Tail => clip_tail(line, budget.max_bytes),
            };
            single_line_clip = Some(clipped.len());
            kept.push(clipped);
        }
    }

    let hint = match spilled {
        Some(path) => format!(
            " Full output saved to {} — Grep it, or Read it with offset/limit.",
            path.display()
        ),
        None => " Narrow the request to see more.".to_string(),
    };
    let marker = match single_line_clip {
        Some(bytes) => format!(
            "[truncated: no complete line fits the {}KB limit; kept {} bytes of a single {}-byte line.{}]",
            budget.max_bytes / 1024,
            bytes,
            match budget.direction {
                Direction::Head => window.first(),
                Direction::Tail => window.last(),
            }
            .map(|line| line.len())
            .unwrap_or(0),
            hint
        ),
        None => format!(
            "[truncated: kept the {} {} of {} lines; limit {} lines / {}KB.{}]",
            match budget.direction {
                Direction::Head => "first",
                Direction::Tail => "last",
            },
            kept.len(),
            lines.len(),
            budget.max_lines,
            budget.max_bytes / 1024,
            hint
        ),
    };

    let body = kept.join("\n");
    match budget.direction {
        Direction::Head => format!("{body}\n\n{marker}"),
        Direction::Tail => format!("{marker}\n\n{body}"),
    }
}

fn clip_head(text: &str, max_bytes: usize) -> &str {
    if text.len() <= max_bytes {
        return text;
    }
    let mut end = max_bytes;
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    &text[..end]
}

fn clip_tail(text: &str, max_bytes: usize) -> &str {
    if text.len() <= max_bytes {
        return text;
    }
    let mut start = text.len() - max_bytes;
    while start < text.len() && !text.is_char_boundary(start) {
        start += 1;
    }
    &text[start..]
}

/// Monotonic within the process; the timestamp covers restarts, and the path is
/// already namespaced per session by the scratch dir.
static SPILL_SEQ: AtomicU64 = AtomicU64::new(0);

fn spill_output(scratch: Option<&Path>, label: &str, text: &str) -> Option<PathBuf> {
    // Created here rather than up front in execute_tool: a session whose
    // commands all stayed under budget should not get an empty directory.
    let dir = scratch?.join("tool-output");
    std::fs::create_dir_all(&dir).ok()?;
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|since| since.as_millis())
        .unwrap_or(0);
    let seq = SPILL_SEQ.fetch_add(1, Ordering::Relaxed);
    let path = dir.join(format!("{label}-{stamp}-{seq}.log"));
    match std::fs::write(&path, text) {
        Ok(()) => Some(path),
        Err(error) => {
            tracing::warn!(path = %path.display(), %error, "tool output spill failed");
            None
        }
    }
}

pub struct BashExecutionOptions {
    pub session_id: String,
    pub tool_call_id: String,
    pub command_shell_id: String,
    pub timeout_ms: Option<u64>,
    pub cancellation: Option<watch::Receiver<bool>>,
    pub output_tx: Option<mpsc::UnboundedSender<String>>,
    /// Extra environment for the command, e.g. `PI_PORT` (ADR 0329).
    pub extra_env: Vec<(String, String)>,
    /// Start as a background task detached from the turn: no timeout, no
    /// abort wiring. The caller owns the registry; see `background_tasks`.
    pub run_in_background: bool,
    pub yield_after_initial_wait: bool,
    pub continuation_turn_id: Option<String>,
    /// Host state the background spawn registers into. Present for RPC-driven
    /// calls; `None` for test/`local` constructions that never go background.
    pub app_state: Option<Arc<tokio::sync::Mutex<crate::state::AppState>>>,
}

impl BashExecutionOptions {
    fn local(command_shell_id: String, timeout_ms: Option<u64>) -> Self {
        Self {
            session_id: "local".into(),
            tool_call_id: "local".into(),
            command_shell_id,
            timeout_ms,
            cancellation: None,
            output_tx: None,
            extra_env: Vec::new(),
            run_in_background: false,
            yield_after_initial_wait: false,
            continuation_turn_id: None,
            app_state: None,
        }
    }
}

pub struct ToolExecutionOptions<'a> {
    pub timeout_ms: Option<u64>,
    pub bash_options: Option<BashExecutionOptions>,
    pub allow_external_paths: bool,
    pub hashline: Option<HashlineContext<'a>>,
    /// Session visualization directory: a contained root for Read and for
    /// `.html`-only Write/Edit (D671). `None` for remote sessions (contract modes still deny writes).
    pub visualization_root: Option<&'a Path>,
    /// Additive restriction on the actual file mutation, after normal permissions.
    pub write_scope: Option<write_scope::BoundWriteScope>,
}

pub fn validate_timeout_ms(timeout_ms: Option<u64>) -> Result<(), (String, String)> {
    if let Some(timeout_ms) = timeout_ms {
        if timeout_ms == 0 || timeout_ms > MAX_TIMEOUT_MS {
            return Err((
                "INVALID_ARGUMENT".into(),
                format!("timeoutMs must be positive and no greater than {MAX_TIMEOUT_MS}"),
            ));
        }
    }
    Ok(())
}

pub(crate) fn validate_bash_timeout_ms(timeout_ms: u64) -> Result<(), (String, String)> {
    validate_timeout_ms(Some(timeout_ms))?;
    if !(MIN_BASH_TIMEOUT_MS..=MAX_BASH_TIMEOUT_MS).contains(&timeout_ms) {
        return Err((
            "INVALID_ARGUMENT".into(),
            format!("timeoutMs must be between {MIN_BASH_TIMEOUT_MS} and {MAX_BASH_TIMEOUT_MS}"),
        ));
    }
    Ok(())
}

pub fn effective_timeout_ms(tool_name: &str, timeout_ms: Option<u64>) -> Option<u64> {
    if tool_name == "Bash" {
        Some(timeout_ms.unwrap_or(DEFAULT_BASH_TIMEOUT_MS))
    } else {
        timeout_ms
    }
}

struct ScannedLine {
    text: String,
    /// The line was longer than the cap and got cut.
    clipped: bool,
}

/// Line reader that never materializes more than the per-line cap.
///
/// `read_to_string` (and `BufRead::read_until`) would pull a whole minified
/// bundle or sourcemap into memory just to throw almost all of it away, and
/// that is precisely the file shape the agent hits most often.
struct LineReader<R: BufRead> {
    reader: R,
}

impl LineReader<BufReader<File>> {
    fn open(path: &Path) -> std::io::Result<Self> {
        Ok(Self {
            reader: BufReader::with_capacity(64 * 1024, File::open(path)?),
        })
    }
}

impl<R: BufRead> LineReader<R> {
    /// Peek the buffered head of the stream and decide whether it is binary,
    /// without consuming anything. Cheaper than a second open, and it keeps
    /// Grep from matching lossy garbage inside object files.
    fn looks_binary(&mut self) -> bool {
        let Ok(head) = self.reader.fill_buf() else {
            return false;
        };
        if head.is_empty() {
            return false;
        }
        let sample = &head[..head.len().min(4096)];
        if sample.contains(&0) {
            return true;
        }
        // UTF-8 continuation bytes are >= 0x80, so text in any language stays
        // well under the threshold.
        let non_printable = sample
            .iter()
            .filter(|byte| **byte < 9 || (**byte > 13 && **byte < 32))
            .count();
        non_printable * 10 > sample.len() * 3
    }

    /// Next line with its trailing newline (and CR) stripped, clipped to
    /// `max_chars`. `Ok(None)` marks end of input.
    fn next_line(&mut self, max_chars: usize) -> std::io::Result<Option<ScannedLine>> {
        // Cap the raw read at the widest UTF-8 encoding of the char budget so
        // the char clip below never has to split a multi-byte sequence.
        let max_bytes = max_chars.saturating_mul(4);
        let mut buf: Vec<u8> = Vec::new();
        let mut clipped = false;
        let mut saw_input = false;
        loop {
            let chunk = match self.reader.fill_buf() {
                Ok(chunk) => chunk,
                Err(error) if error.kind() == ErrorKind::Interrupted => continue,
                Err(error) => return Err(error),
            };
            if chunk.is_empty() {
                break;
            }
            saw_input = true;
            let newline = chunk.iter().position(|byte| *byte == b'\n');
            let take = newline.unwrap_or(chunk.len());
            let room = max_bytes.saturating_sub(buf.len());
            if take > room {
                buf.extend_from_slice(&chunk[..room]);
                clipped = true;
            } else {
                buf.extend_from_slice(&chunk[..take]);
            }
            self.reader
                .consume(newline.map(|idx| idx + 1).unwrap_or(take));
            if newline.is_some() {
                break;
            }
        }
        if !saw_input {
            return Ok(None);
        }
        if buf.last() == Some(&b'\r') {
            buf.pop();
        }
        let text = String::from_utf8_lossy(&buf).into_owned();
        let (text, char_clipped) = clip_chars(text, max_chars);
        Ok(Some(ScannedLine {
            text,
            clipped: clipped || char_clipped,
        }))
    }
}

pub(super) fn clip_chars(text: String, max_chars: usize) -> (String, bool) {
    match text.char_indices().nth(max_chars) {
        Some((idx, _)) => (text[..idx].to_string(), true),
        None => (text, false),
    }
}

/// Fast line count without parsing content — counts newline bytes in 64KB
/// chunks. The cost is one sequential pass (~2ms for 10MB on SSD). A trailing
/// line without a final newline still counts as one line.
#[allow(dead_code)]
fn count_lines_fast(path: &Path) -> std::io::Result<usize> {
    let file = File::open(path)?;
    let mut reader = BufReader::with_capacity(64 * 1024, file);
    let mut count = 0_usize;
    let mut last_byte = 0_u8;
    let mut saw_any = false;
    loop {
        let buf = reader.fill_buf()?;
        if buf.is_empty() {
            break;
        }
        saw_any = true;
        count += buf.iter().filter(|&&b| b == b'\n').count();
        last_byte = buf[buf.len() - 1];
        let len = buf.len();
        reader.consume(len);
    }
    if !saw_any {
        // Empty file: 0 lines.
        Ok(0)
    } else if last_byte != b'\n' {
        // File does not end with a newline — the trailing content is one more line.
        Ok(count + 1)
    } else {
        // Each \n terminates exactly one line.
        Ok(count)
    }
}

/// Tools host-core gates but does not run itself: the plugin bridge and the
/// user's MCP servers both live in Electron main, so both are forwarded over
/// `plugins.execute` instead of being executed here.
///
/// `mcp_` is treated like `plugin_` for dispatch and read-only-mode purposes.
/// For risk it matches a plugin tool without a valid declaration (`medium`):
/// the user configured the server, but its tools and any risk they self-declare
/// are opaque, so they keep the normal approval path (`permissions.rs`).
pub fn is_desktop_dispatched(tool_name: &str) -> bool {
    tool_name.starts_with("plugin_") || tool_name.starts_with("mcp_")
}

/// How long host-core waits for Electron main to answer an approved
/// desktop-dispatched tool. It must outlast every budget Electron enforces
/// inside it — the plugin tool budget (110s), and the widest MCP leg: a lazy
/// handshake (10s) plus the whole `tools/list` traversal (30s) plus the call
/// (100s) — so the innermost layer reports its own timeout instead of being cut
/// off here (`07-plugins/12-plugin-ipc-and-host-services.md`, ADR 0038).
/// Mirrored by `DESKTOP_TOOL_DISPATCH_TIMEOUT_MS` in
/// `packages/shared/src/rpc-timeouts.ts`, which sizes the transport deadline
/// around it. The admission queue wait happens before this budget starts, so
/// that transport deadline carries it instead of this constant.
pub const DESKTOP_TOOL_DISPATCH_TIMEOUT_MS: u64 = 150_000;

/// Dispatch deadline for a desktop-dispatched tool. The sidecar sends no
/// `timeoutMs` for these tools, so the default is what normally applies.
pub fn desktop_dispatch_timeout_ms(requested: Option<u64>) -> u64 {
    requested.unwrap_or(DESKTOP_TOOL_DISPATCH_TIMEOUT_MS)
}

#[cfg(test)]
pub async fn execute_tool(
    workspace: Option<&Path>,
    scratch: Option<&Path>,
    tool_name: &str,
    args: &Value,
    timeout_ms: u64,
) -> ToolsExecuteResult {
    let command_shell_id = shell::catalog(None)
        .effective
        .map(|option| option.id)
        .unwrap_or_else(|| shell::default_shell_id().to_string());
    execute_tool_with_options(
        workspace,
        scratch,
        tool_name,
        args,
        Some(timeout_ms),
        if tool_name == "Bash" {
            Some(BashExecutionOptions::local(
                command_shell_id,
                Some(timeout_ms),
            ))
        } else {
            None
        },
    )
    .await
}

#[cfg(test)]
pub async fn execute_tool_with_options(
    workspace: Option<&Path>,
    scratch: Option<&Path>,
    tool_name: &str,
    args: &Value,
    timeout_ms: Option<u64>,
    bash_options: Option<BashExecutionOptions>,
) -> ToolsExecuteResult {
    execute_tool_with_path_access(
        workspace,
        scratch,
        tool_name,
        args,
        ToolExecutionOptions {
            timeout_ms,
            bash_options,
            allow_external_paths: false,
            hashline: None,
            visualization_root: None,
            write_scope: None,
        },
    )
    .await
}

struct FileToolPaths<'a> {
    workspace: Option<&'a Path>,
    roots: ContainedRoots,
    allow_external_paths: bool,
    write_scope: Option<write_scope::BoundWriteScope>,
}

/// Run a synchronous file-tool body on Tokio's blocking pool so a long
/// traversal, read, or rg child wait cannot occupy an async worker (#1071).
async fn run_file_tool(
    paths: FileToolPaths<'_>,
    tool_name: &str,
    args: &Value,
    hashline: Option<&HashlineContext<'_>>,
    lease: Option<(
        Arc<crate::tool_budget::ToolPermit>,
        Arc<crate::file_resources::FileResources>,
    )>,
) -> Result<Value, hashline::ToolError> {
    let FileToolPaths {
        workspace,
        roots,
        allow_external_paths,
        write_scope,
    } = paths;
    let workspace = workspace.map(Path::to_path_buf);
    let tool_name = tool_name.to_string();
    let args = args.clone();
    let hashline = hashline.map(|ctx| (ctx.session_id.to_string(), ctx.store.clone()));
    #[cfg(test)]
    let test_rg = grep_rg::current_test_rg();
    tokio::task::spawn_blocking(move || {
        // Dropping the transport future does not stop this closure. It must
        // retain the lease until the actual filesystem body has returned.
        let _file_lease = lease;
        #[cfg(test)]
        file_lease_tests::pause(
            workspace.as_deref(),
            args.get("path").and_then(Value::as_str),
        );
        if let Some((_, resources)) = &_file_lease {
            resources
                .validate(
                    workspace.as_deref(),
                    &roots,
                    &tool_name,
                    &args,
                    allow_external_paths,
                )
                .map_err(|e| hashline::ToolError::new("TOOL_FAILED", e))?;
        }
        // The test rg override is thread-local; carry it onto the blocking
        // thread for the duration of the body.
        #[cfg(test)]
        let _test_rg = test_rg.map(grep_rg::install_test_rg);
        let hashline = hashline.as_ref().map(|(id, store)| HashlineContext {
            session_id: id,
            store,
        });
        let (workspace, roots, hashline) = (workspace.as_deref(), &roots, hashline.as_ref());
        let args = &args;
        match tool_name.as_str() {
            "Read" => tool_read(workspace, roots, args, allow_external_paths, hashline)
                .map_err(Into::into),
            "Glob" => tool_glob(workspace, roots, args, allow_external_paths).map_err(Into::into),
            "Grep" => tool_grep(workspace, roots, args, allow_external_paths, hashline)
                .map_err(Into::into),
            "Write" => tool_write(
                workspace,
                roots,
                args,
                allow_external_paths,
                hashline,
                write_scope.as_ref(),
            ),
            // "Edit": the caller routes only these five file tools here.
            _ => tool_edit(
                workspace,
                roots,
                args,
                allow_external_paths,
                hashline,
                write_scope.as_ref(),
            ),
        }
    })
    .await
    .map_err(|error| hashline::ToolError::new("INTERNAL", format!("tool task failed: {error}")))?
}

/// Execute a builtin tool after the host permission gate has decided whether
/// an explicit outside-workspace path is allowed for this call.
pub async fn execute_tool_with_path_access(
    workspace: Option<&Path>,
    scratch: Option<&Path>,
    tool_name: &str,
    args: &Value,
    options: ToolExecutionOptions<'_>,
) -> ToolsExecuteResult {
    execute_tool_with_file_lease(workspace, scratch, tool_name, args, options, None, None).await
}

pub async fn execute_tool_with_file_lease(
    workspace: Option<&Path>,
    scratch: Option<&Path>,
    tool_name: &str,
    args: &Value,
    options: ToolExecutionOptions<'_>,
    file_lease: Option<Arc<crate::tool_budget::ToolPermit>>,
    resources: Option<Arc<crate::file_resources::FileResources>>,
) -> ToolsExecuteResult {
    let ToolExecutionOptions {
        timeout_ms: requested_timeout_ms,
        bash_options,
        allow_external_paths,
        hashline,
        visualization_root,
        write_scope,
    } = options;
    let started = Instant::now();
    let timeout_ms = effective_timeout_ms(tool_name, requested_timeout_ms);
    let tool_call_id = bash_options
        .as_ref()
        .map(|options| options.tool_call_id.clone())
        .unwrap_or_else(|| "local".into());
    let command_shell_id = bash_options
        .as_ref()
        .map(|options| options.command_shell_id.clone());
    // Scratch is created lazily, and only for tools that can produce files
    // there — Read/Glob/Grep on a session that never wrote scratch files
    // should not leave empty directories behind.
    if write_scope.is_none() && matches!(tool_name, "Write" | "Edit" | "Bash") {
        if let Some(dir) = scratch {
            let _ = std::fs::create_dir_all(dir);
        }
    }
    // The visualization dir is created only when a Write/Edit actually
    // targets it, so ordinary sessions never get an empty directory (D671).
    if write_scope.is_none() && matches!(tool_name, "Write" | "Edit") {
        if let (Some(dir), Some(path)) =
            (visualization_root, args.get("path").and_then(Value::as_str))
        {
            if crate::visualizations::contains_session_path(dir, path) {
                if let Err(error) = crate::visualizations::ensure_session_root(dir) {
                    tracing::warn!(%error, "failed to create visualization directory");
                }
            }
        }
    }
    let result: Result<Value, hashline::ToolError> = match tool_name {
        // Authorize the desktop-owned image request through the normal host gate.
        // Only the trusted desktop runner performs the external call.
        // Both run in Electron main after the host authorises them:
        // image generation needs a provider SDK, and computer use needs
        // a provider plus Chromium capture (ADR 0342).
        "GenerateImages" | "Computer" => Ok(serde_json::json!({ "authorized": true })),
        "Read" | "Glob" | "Grep" | "Write" | "Edit" => {
            run_file_tool(
                FileToolPaths {
                    workspace,
                    roots: ContainedRoots::scratch_only(scratch).with(
                        ToolRoot::Visualization,
                        visualization_root.map(Path::to_path_buf),
                    ),
                    allow_external_paths,
                    write_scope,
                },
                tool_name,
                args,
                hashline.as_ref(),
                file_lease.zip(resources),
            )
            .await
        }
        "Bash" => {
            let options = bash_options.unwrap_or_else(|| {
                let id = shell::catalog(None)
                    .effective
                    .map(|option| option.id)
                    .unwrap_or_else(|| shell::default_shell_id().to_string());
                BashExecutionOptions::local(id, timeout_ms)
            });
            tool_bash(workspace, scratch, args, options)
                .await
                .map_err(Into::into)
        }
        other if is_desktop_dispatched(other) => Err(hashline::ToolError::new(
            "TOOL_NOT_FOUND",
            format!("{other} requires the desktop runner (dispatched via plugins.execute)"),
        )),
        other => Err(hashline::ToolError::new(
            "TOOL_NOT_FOUND",
            format!("unknown tool: {other}"),
        )),
    };

    match result {
        Ok(content) => {
            // Preserve Bash stdout/stderr/exitCode for the model, but still
            // surface a non-zero command as a failed tool result. Previously
            // the shell process could exit 1/128 while the outer tool stayed
            // successful, which hid command failures from the UI and timing
            // logs and encouraged blind patch retries.
            let command_failed = tool_name == "Bash"
                && match content.get("exitCode") {
                    Some(Value::Number(code)) => code.as_i64() != Some(0),
                    Some(Value::Null) => true,
                    _ => false,
                };
            ToolsExecuteResult {
                tool_call_id,
                ok: !command_failed,
                is_error: command_failed.then_some(true),
                content,
                duration_ms: started.elapsed().as_millis() as u64,
                denied: None,
                error_code: command_failed.then_some("TOOL_FAILED".into()),
                command_shell_id,
            }
        }
        Err(err) => {
            let read_path_is_directory = err.code == READ_PATH_IS_DIRECTORY;
            let public_code = if read_path_is_directory {
                "INVALID_ARGUMENT".to_string()
            } else {
                err.code
            };
            let mut content = json!({ "error": err.message, "code": public_code.clone() });
            if let Some(extra) = err.extra.as_object() {
                for (key, value) in extra {
                    if key != "error" && key != "code" {
                        content[key] = value.clone();
                    }
                }
            }
            if read_path_is_directory {
                content["suggestedTool"] = json!("Glob");
                content["suggestedArgs"] = json!({
                    "path": args.get("path").and_then(Value::as_str).unwrap_or_default(),
                    "pattern": "**/*",
                });
            }
            ToolsExecuteResult {
                tool_call_id,
                ok: false,
                is_error: Some(true),
                content,
                duration_ms: started.elapsed().as_millis() as u64,
                denied: Some(matches!(
                    public_code.as_str(),
                    "TOOL_DENIED" | "PATH_OUTSIDE_WORKSPACE" | write_scope::VIOLATION
                )),
                error_code: Some(public_code),
                command_shell_id,
            }
        }
    }
}

fn require_workspace(workspace: Option<&Path>) -> Result<&Path, (String, String)> {
    workspace.ok_or_else(|| ("WORKSPACE_REQUIRED".into(), "No workspace is open".into()))
}

/// Path shown to the model and recorded downstream: workspace files keep the
/// familiar workspace-relative form; scratch files stay absolute so they are
/// unambiguous (the model addresses scratch by absolute path only).
fn display_tool_path(root_kind: ToolRoot, workspace_root: &Path, resolved: &Path) -> String {
    match root_kind {
        ToolRoot::Workspace => relative_display(workspace_root, resolved),
        ToolRoot::Scratch | ToolRoot::Visualization | ToolRoot::External => {
            resolved.to_string_lossy().to_string()
        }
    }
}

/// The visualization root holds only HTML fragments served to sandboxed
/// cards (D671): Write/Edit there must target an `.html` file.
fn ensure_visualization_fragment(
    roots: &ContainedRoots,
    root_kind: ToolRoot,
    resolved: &Path,
) -> Result<(), (String, String)> {
    if root_kind != ToolRoot::Visualization {
        return Ok(());
    }
    // The renderer can only address `<root>/<file>.html`, so nested paths and
    // other extensions would produce files no card can ever show.
    let direct_child = roots
        .iter()
        .find(|root| root.kind == ToolRoot::Visualization)
        .filter(|root| root.allows_implicit_access())
        .and_then(|root| crate::workspace::simple_canonicalize(&root.path).ok())
        .is_some_and(|root| resolved.parent() == Some(root.as_path()));
    if !direct_child || !crate::visualizations::is_fragment_path(resolved) {
        return Err((
            "VISUALIZATION_HTML_ONLY".into(),
            "Only .html fragments directly inside the visualization directory can be written there"
                .into(),
        ));
    }
    Ok(())
}

fn root_label(root_kind: ToolRoot) -> &'static str {
    match root_kind {
        ToolRoot::Workspace => "workspace",
        ToolRoot::Scratch => "scratch",
        ToolRoot::Visualization => "visualization",
        ToolRoot::External => "external",
    }
}

/// Image extensions Read returns as an inline image block instead of refusing
/// them as binary content. Mirrors the mime types pi-ai can attach to a tool
/// result for vision models (issue #1073); everything else, including svg,
/// keeps the text/binary refusal below.
fn inline_image_mime(extension: &str) -> Option<&'static str> {
    match extension {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "gif" => Some("image/gif"),
        "webp" => Some("image/webp"),
        _ => None,
    }
}

/// Read an image file and return it as a structured image block. The runtime
/// converts a top-level `images` array into pi-ai `ImageContent` blocks, so a
/// vision-capable model receives the picture itself instead of a binary-file
/// refusal (issue #1073). Signature bytes are checked so a text file with an
/// image extension is never inlined as picture data.
fn read_image_block(
    resolved: &Path,
    display: &str,
    size: u64,
    mime: &str,
) -> Result<Value, (String, String)> {
    // Matches MAX_INLINE_IMAGE_BYTES in packages/shared/src/attachment-limits.ts;
    // host-core cannot import the TS constant.
    const MAX_INLINE_IMAGE_BYTES: usize = 10_000_000;
    if size > MAX_INLINE_IMAGE_BYTES as u64 {
        return Err((
            "TOOL_FAILED".into(),
            format!(
                "{display} is {size} bytes; images above {MAX_INLINE_IMAGE_BYTES} bytes are not inlined"
            ),
        ));
    }
    let file = File::open(resolved).map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            (
                "FILE_NOT_FOUND".into(),
                format!("File not found: {display}"),
            )
        } else {
            ("TOOL_FAILED".into(), format!("read failed: {e}"))
        }
    })?;
    let mut bytes = Vec::with_capacity(size as usize);
    file.take((MAX_INLINE_IMAGE_BYTES + 1) as u64)
        .read_to_end(&mut bytes)
        .map_err(|e| ("TOOL_FAILED".into(), format!("read failed: {e}")))?;
    if bytes.len() > MAX_INLINE_IMAGE_BYTES {
        return Err((
            "TOOL_FAILED".into(),
            format!(
                "{display} exceeds {MAX_INLINE_IMAGE_BYTES} bytes; images above this limit are not inlined"
            ),
        ));
    }
    let size = bytes.len();
    let signature_ok = match mime {
        "image/png" => bytes.starts_with(b"\x89PNG\r\n\x1a\n"),
        "image/jpeg" => bytes.starts_with(b"\xff\xd8\xff"),
        "image/gif" => bytes.starts_with(b"GIF8"),
        "image/webp" => bytes.len() >= 12 && &bytes[8..12] == b"WEBP",
        _ => false,
    };
    if !signature_ok {
        return Err((
            "TOOL_BINARY_CONTENT".into(),
            format!("{display} does not look like a valid {mime} image"),
        ));
    }
    // A small file can still exceed the pixel size providers accept; inlining
    // it would fail every later request that replays this result (#1913).
    if let Some((width, height)) = image_dimensions::probe_image_dimensions(&bytes) {
        let limit = image_dimensions::MAX_INLINE_IMAGE_EDGE_PX;
        if width.max(height) > limit {
            return Err((
                "TOOL_FAILED".into(),
                format!(
                    "{display} is {width}x{height} px; images whose longest edge exceeds {limit} px are not inlined"
                ),
            ));
        }
    }
    use base64::Engine as _;
    let data = base64::engine::general_purpose::STANDARD.encode(&bytes);
    Ok(json!({
        "path": display,
        "text": format!("Image file {display} ({size} bytes, {mime}); the image is attached to this result."),
        "images": [{ "data": data, "mimeType": mime }],
    }))
}

fn tool_read(
    workspace: Option<&Path>,
    roots: &ContainedRoots,
    args: &Value,
    allow_external_paths: bool,
    hashline: Option<&HashlineContext<'_>>,
) -> Result<Value, (String, String)> {
    let root = require_workspace(workspace)?;
    let path = args
        .get("path")
        .and_then(|v| v.as_str())
        .ok_or_else(|| ("INVALID_ARGUMENT".into(), "path required".into()))?;
    let (resolved, root_kind) =
        resolve_tool_path_with_external(root, roots, path, allow_external_paths)
            .map_err(|e| (e.clone(), e))?;
    if ignore_rules::is_sensitive_path(&resolved) {
        return Err(ignore_rules::denied_error(path));
    }
    let offset = args
        .get("offset")
        .and_then(|v| v.as_u64())
        .unwrap_or(0)
        .min(usize::MAX as u64) as usize;
    let limit = args
        .get("limit")
        .and_then(|v| v.as_u64())
        .map(|v| v.min(usize::MAX as u64) as usize)
        .filter(|v| *v > 0)
        .unwrap_or(DEFAULT_READ_LINES)
        .min(BUDGET_SEARCH.max_lines);

    let meta = std::fs::metadata(&resolved).map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            ("FILE_NOT_FOUND".into(), format!("File not found: {path}"))
        } else {
            ("TOOL_FAILED".into(), format!("read failed: {e}"))
        }
    })?;
    if meta.is_dir() {
        return Err((
            READ_PATH_IS_DIRECTORY.into(),
            format!(
                "Read requires a file, but {path} is a directory; use Glob with path={path:?} and pattern=\"**/*\" (activate Glob first if it is deferred)"
            ),
        ));
    }
    if !meta.is_file() {
        return Err((
            "INVALID_ARGUMENT".into(),
            format!("Read requires a regular file: {path}"),
        ));
    }
    let display = display_tool_path(root_kind, root, &resolved);
    let extension = resolved
        .extension()
        .map(|ext| ext.to_string_lossy().to_lowercase());
    if let Some(ext) = &extension {
        if let Some(mime) = inline_image_mime(ext) {
            return read_image_block(&resolved, &display, meta.len(), mime);
        }
        if BINARY_EXTENSIONS.contains(&ext.as_str()) {
            return Err((
                "TOOL_BINARY_CONTENT".into(),
                format!("{display} is a binary file (.{ext}) and has no text to read"),
            ));
        }
    }

    let bytes = std::fs::read(&resolved).map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            ("FILE_NOT_FOUND".into(), format!("File not found: {path}"))
        } else {
            ("TOOL_FAILED".into(), format!("read failed: {e}"))
        }
    })?;
    if hashline::looks_binary_bytes(&bytes) {
        return Err((
            "TOOL_BINARY_CONTENT".into(),
            format!("{display} looks like binary content and was not read as text"),
        ));
    }

    let file = hashline::normalize_file(&bytes);
    let tag = hashline::tag_of_lf_text(&file.text);
    let total_line_count = hashline::split_lines(&file.text).len();
    let window = hashline::format_read_window(
        &display,
        &file,
        &tag,
        offset,
        limit,
        MAX_LINE_CHARS,
        BUDGET_SEARCH.max_bytes,
    );
    hashline::record_read(
        hashline,
        &hashline::canonical_key(&resolved),
        &file,
        &tag,
        window.seen_lines.clone(),
    );

    let mut notes: Vec<String> = Vec::new();
    if window.line_count == 0 && offset > 0 {
        notes.push(format!(
            "offset {offset} is past the end of the file ({total_line_count} lines total)"
        ));
    }
    if window.budget_capped {
        notes.push(format!(
            "stopped at the {}KB result budget",
            BUDGET_SEARCH.max_bytes / 1024
        ));
    }
    if window.has_more {
        notes.push(format!(
            "{total_line_count} lines total; next offset is {}",
            offset + window.line_count
        ));
    } else if !(window.line_count == 0 && offset > 0) {
        notes.push(format!("end of file ({total_line_count} lines total)"));
    }
    if window.clipped_lines > 0 {
        notes.push(format!(
            "{} line(s) longer than {MAX_LINE_CHARS} characters were cut",
            window.clipped_lines
        ));
    }

    let mut out = json!({
        "path": display,
        "root": root_label(root_kind),
        "content": window.content,
        "tag": tag,
        "truncated": window.budget_capped || window.clipped_lines > 0,
        "offset": offset,
        "lineCount": window.line_count,
        "totalLines": total_line_count,
        "fileBytes": meta.len(),
    });
    if !notes.is_empty() {
        out["notice"] = json!(notes.join("; "));
    }
    Ok(out)
}

/// Resolve once with the usual permission policy, then check the exact path
/// the mutator will use (including Edit's parsed move destination).
fn resolve_mutation_path(
    root: &Path,
    roots: &ContainedRoots,
    input: &str,
    allow_external_paths: bool,
    scope: Option<&write_scope::BoundWriteScope>,
) -> Result<(PathBuf, ToolRoot), hashline::ToolError> {
    if let Some(scope) = scope {
        return scope.resolve(root, roots, input);
    }
    resolve_tool_path_with_external(root, roots, input, allow_external_paths)
        .map_err(|error| hashline::ToolError::new(error.clone(), error))
}

fn tool_write(
    workspace: Option<&Path>,
    roots: &ContainedRoots,
    args: &Value,
    allow_external_paths: bool,
    hashline: Option<&HashlineContext<'_>>,
    scope: Option<&write_scope::BoundWriteScope>,
) -> Result<Value, hashline::ToolError> {
    let root = require_workspace(workspace)?;
    let path = args
        .get("path")
        .and_then(|v| v.as_str())
        .ok_or_else(|| hashline::ToolError::new("INVALID_ARGUMENT", "path required"))?;
    let content = args
        .get("content")
        .and_then(|v| v.as_str())
        .ok_or_else(|| hashline::ToolError::new("INVALID_ARGUMENT", "content required"))?;
    let content = hashline::strip_write_markup(content);
    let (resolved, root_kind) =
        resolve_mutation_path(root, roots, path, allow_external_paths, scope)?;
    if ignore_rules::is_sensitive_path(&resolved) {
        return Err(ignore_rules::denied_error(path).into());
    }
    ensure_visualization_fragment(roots, root_kind, &resolved)?;
    let landed = if let Some(scope) = scope {
        let target = scope.target(path, &resolved, true)?;
        target
            .write(content.as_bytes(), true)
            .map_err(|e| scoped_io_error(path, "write", e))?;
        target
            .read()
            .map_err(|e| scoped_io_error(path, "read back", e))?
    } else {
        write_file(&resolved, root_kind, content.as_bytes()).map_err(|e| {
            if e.code == "FILE_NOT_FOUND" {
                hashline::ToolError::new("FILE_NOT_FOUND", format!("File not found: {path}"))
            } else {
                e
            }
        })?;
        std::fs::read(&resolved).map_err(|e| {
            hashline::ToolError::new("TOOL_FAILED", format!("read back failed: {e}"))
        })?
    };
    let file = hashline::normalize_file(&landed);
    let tag = hashline::tag_of_lf_text(&file.text);
    let display = display_tool_path(root_kind, root, &resolved);
    hashline::record_write(hashline, &hashline::canonical_key(&resolved), &file, &tag);
    Ok(json!({
        "path": display,
        "root": root_label(root_kind),
        "bytes": content.len(),
        "tag": tag,
        "header": hashline::section_header(&display, &tag),
    }))
}

fn write_file(resolved: &Path, root: ToolRoot, bytes: &[u8]) -> Result<(), hashline::ToolError> {
    if root != ToolRoot::Visualization {
        if let Some(parent) = resolved.parent() {
            std::fs::create_dir_all(parent).map_err(|e| {
                hashline::ToolError::new("TOOL_FAILED", format!("mkdir failed: {e}"))
            })?;
        }
    }
    std::fs::write(resolved, bytes).map_err(|e| {
        hashline::ToolError::new(
            if e.kind() == ErrorKind::NotFound {
                "FILE_NOT_FOUND"
            } else {
                "TOOL_FAILED"
            },
            format!("write failed: {e}"),
        )
    })
}

fn scoped_io_error(path: &str, operation: &str, error: io::Error) -> hashline::ToolError {
    if error.kind() == ErrorKind::NotFound {
        hashline::ToolError::new("FILE_NOT_FOUND", format!("File not found: {path}"))
    } else {
        hashline::ToolError::new(
            "TOOL_FAILED",
            format!("{operation} failed for `{path}`: {error}"),
        )
    }
}

/// Lower a legacy `old_string`/`new_string` replacement to one line-anchored op.
///
/// The match may start or end mid-line (#1106), so the op is derived from the
/// full substring result and anchors only the lines that actually differ;
/// returns `None` when the replacement changes nothing.
fn legacy_replace_ops(text: &str, start: usize, old: &str, new: &str) -> Option<String> {
    let replaced = format!("{}{new}{}", &text[..start], &text[start + old.len()..]);
    let old_lines = hashline::split_lines(text);
    let new_lines = hashline::split_lines(&replaced);
    let prefix = old_lines
        .iter()
        .zip(&new_lines)
        .take_while(|(old, new)| old == new)
        .count();
    let suffix = old_lines[prefix..]
        .iter()
        .rev()
        .zip(new_lines[prefix..].iter().rev())
        .take_while(|(old, new)| old == new)
        .count();
    let old_end = old_lines.len() - suffix;
    let new_span = &new_lines[prefix..new_lines.len() - suffix];
    let first = prefix + 1;
    let mut ops = if prefix == old_end {
        if new_span.is_empty() {
            return None;
        }
        if prefix == 0 {
            "PUT <1:\n".to_string()
        } else {
            format!("PUT >{prefix}:\n")
        }
    } else if new_span.is_empty() {
        return Some(format!("CUT {first}.={old_end}\n"));
    } else {
        format!("PUT {first}.={old_end}:\n")
    };
    for line in new_span {
        ops.push('+');
        ops.push_str(line);
        ops.push('\n');
    }
    Some(ops)
}

fn tool_edit(
    workspace: Option<&Path>,
    roots: &ContainedRoots,
    args: &Value,
    allow_external_paths: bool,
    hashline: Option<&HashlineContext<'_>>,
    scope: Option<&write_scope::BoundWriteScope>,
) -> Result<Value, hashline::ToolError> {
    let root = require_workspace(workspace).map_err(|(c, m)| hashline::ToolError::new(c, m))?;
    let path = args
        .get("path")
        .and_then(|v| v.as_str())
        .ok_or_else(|| hashline::ToolError::new("INVALID_ARGUMENT", "path required"))?;
    let (resolved, root_kind) =
        resolve_mutation_path(root, roots, path, allow_external_paths, scope)?;
    if ignore_rules::is_sensitive_path(&resolved) {
        let (code, message) = ignore_rules::denied_error(path);
        return Err(hashline::ToolError::new(code, message));
    }
    ensure_visualization_fragment(roots, root_kind, &resolved)
        .map_err(|(code, message)| hashline::ToolError::new(code, message))?;
    let scoped_target = scope
        .map(|scope| scope.target(path, &resolved, false))
        .transpose()?;
    let live = match &scoped_target {
        Some(target) => target.read(),
        None => std::fs::read(&resolved),
    }
    .map_err(|e| scoped_io_error(path, "read", e))?;
    let legacy_old = args.get("old_string").and_then(Value::as_str);
    let legacy_new = args.get("new_string").and_then(Value::as_str);
    let (tag, ops) = match (
        args.get("tag").and_then(Value::as_str),
        args.get("ops").and_then(Value::as_str),
        legacy_old,
        legacy_new,
    ) {
        (Some(tag), Some(ops), _, _) => (tag.to_string(), ops.to_string()),
        (None, None, Some(old), Some(new)) => {
            let file = hashline::normalize_file(&live);
            let tag = hashline::tag_of_lf_text(&file.text);
            let matches: Vec<_> = file
                .text
                .match_indices(old)
                .map(|(start, _)| start)
                .collect();
            if matches.is_empty() {
                return Err(hashline::ToolError::new(
                    "EDIT_LEGACY_MATCH_FAILED",
                    format!(
                        "old_string not found in {path}; re-read the file to verify the content"
                    ),
                ));
            }
            if matches.len() > 1 {
                return Err(hashline::ToolError::new(
                    "EDIT_LEGACY_MATCH_FAILED",
                    format!(
                        "old_string must match exactly once; found {} matches in {path}",
                        matches.len()
                    ),
                ));
            }
            let ops = legacy_replace_ops(&file.text, matches[0], old, new).ok_or_else(|| {
                hashline::ToolError::new(
                    "EDIT_NO_CHANGE",
                    "new_string is identical to old_string; nothing to change",
                )
            })?;
            (tag, ops)
        }
        (None, _, _, _) => {
            return Err(hashline::ToolError::new(
                "EDIT_TAG_REQUIRED",
                "tag required; pass the 4-hex tag from the latest Read, Grep, Write, or Edit",
            ));
        }
        (_, None, _, _) => {
            return Err(hashline::ToolError::new("INVALID_ARGUMENT", "ops required"));
        }
    };
    let display = display_tool_path(root_kind, root, &resolved);
    let canonical = hashline::canonical_key(&resolved);
    let (file, success) = hashline::apply_edit(
        &display,
        &canonical,
        &tag,
        &ops,
        &live,
        hashline.map(|c| c.session_id),
        hashline.map(|c| c.store),
    )?;

    if success.delete_file {
        ensure_visualization_fragment(roots, root_kind, &resolved)?;
        match &scoped_target {
            Some(target) => target.remove(),
            None => std::fs::remove_file(&resolved),
        }
        .map_err(|e| hashline::ToolError::new("TOOL_FAILED", format!("delete failed: {e}")))?;
        hashline::invalidate_path(hashline, &canonical);
        return Ok(json!({
            "path": display,
            "root": root_label(root_kind),
            "deleted": true,
            "ops": success.ops_echo,
            "warnings": success.warnings,
        }));
    }

    let bytes = hashline::encode_success(&file);
    if let Some(dest) = &success.moved_to {
        let (dest_resolved, dest_root) =
            resolve_mutation_path(root, roots, dest, allow_external_paths, scope)?;
        if scope.is_some() && dest_root != root_kind {
            return Err(write_scope::denied(dest));
        }
        if ignore_rules::is_sensitive_path(&dest_resolved) {
            let (code, message) = ignore_rules::denied_error(dest);
            return Err(hashline::ToolError::new(code, message));
        }
        ensure_visualization_fragment(roots, dest_root, &dest_resolved)
            .map_err(|(code, message)| hashline::ToolError::new(code, message))?;
        // Both paths have passed the same canonical, permission-aware resolver.
        // Writing then unlinking an alias of the source would delete the file.
        if dest_resolved == resolved {
            return Err(hashline::ToolError::new(
                "EDIT_NO_CHANGE",
                "MV destination resolves to the source file; choose a different destination",
            ));
        }
        ensure_visualization_fragment(roots, root_kind, &resolved)?;
        if let (Some(scope), Some(source)) = (scope, &scoped_target) {
            scope.check(root, path, &resolved, root_kind)?;
            let destination = scope.target(dest, &dest_resolved, true)?;
            destination
                .write(&bytes, true)
                .map_err(|e| scoped_io_error(dest, "write", e))?;
            source
                .remove()
                .map_err(|e| scoped_io_error(path, "move", e))?;
        } else {
            write_file(&dest_resolved, dest_root, &bytes)
                .map_err(|e| hashline::ToolError::new("TOOL_FAILED", e.message))?;
            std::fs::remove_file(&resolved).map_err(|e| {
                hashline::ToolError::new("TOOL_FAILED", format!("move failed: {e}"))
            })?;
        }
        hashline::invalidate_path(hashline, &canonical);
        let dest_display = display_tool_path(dest_root, root, &dest_resolved);
        let dest_file = hashline::normalize_file(&bytes);
        hashline::record_write(
            hashline,
            &hashline::canonical_key(&dest_resolved),
            &dest_file,
            &success.tag,
        );
        return Ok(json!({
            "path": dest_display,
            "root": root_label(dest_root),
            "tag": success.tag,
            "header": hashline::section_header(&dest_display, &success.tag),
            "movedFrom": display,
            "ops": success.ops_echo,
            "warnings": success.warnings,
        }));
    }

    ensure_visualization_fragment(roots, root_kind, &resolved)
        .map_err(|(code, message)| hashline::ToolError::new(code, message))?;
    match &scoped_target {
        Some(target) => target.write(&bytes, false),
        None => std::fs::write(&resolved, &bytes),
    }
    .map_err(|e| hashline::ToolError::new("TOOL_FAILED", format!("write failed: {e}")))?;
    hashline::record_write(hashline, &canonical, &file, &success.tag);
    Ok(json!({
        "path": display,
        "root": root_label(root_kind),
        "tag": success.tag,
        "header": hashline::section_header(&display, &success.tag),
        "ops": success.ops_echo,
        "warnings": success.warnings,
    }))
}

fn build_glob_set(pattern: &str) -> Result<globset::GlobSet, (String, String)> {
    let glob = globset::GlobBuilder::new(pattern)
        .literal_separator(true)
        .build()
        .map_err(|e| ("INVALID_ARGUMENT".into(), e.to_string()))?;
    let mut set = globset::GlobSetBuilder::new();
    set.add(glob);
    set.build()
        .map_err(|e| ("INVALID_ARGUMENT".into(), e.to_string()))
}

/// A pattern matches either the path relative to the search root or the bare
/// file name, so both `src/**/*.ts` and `*.ts` do what the caller meant.
/// Returning nothing for `*.ts` is what sends the model back to shell `find`.
fn glob_matches(set: &globset::GlobSet, relative: &Path) -> bool {
    if set.is_match(relative) {
        return true;
    }
    relative
        .file_name()
        .map(|name| set.is_match(Path::new(name)))
        .unwrap_or(false)
}

/// Resolve the optional `path` argument to a search root.
///
/// Returns the root plus whether it was explicitly scoped, which decides how
/// ignore files apply: an explicit path is an explicit request, so only ignore
/// files at or below it count. Otherwise a `path` pointing into an ignored tree
/// (`node_modules`, `dist`) would be filtered to zero matches by the
/// workspace's own `.gitignore` — again pushing the model back to the shell.
#[derive(Debug, Clone, Copy)]
enum SearchPathKind {
    DirectoryOnly,
    FileOrDirectory,
}

fn search_root(
    root: &Path,
    roots: &ContainedRoots,
    args: &Value,
    allow_external_paths: bool,
    expected: SearchPathKind,
) -> Result<(PathBuf, ToolRoot, bool), (String, String)> {
    match args
        .get("path")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|p| !p.is_empty())
    {
        Some(path) => {
            let (resolved, kind) =
                resolve_tool_path_with_external(root, roots, path, allow_external_paths)
                    .map_err(|e| (e.clone(), e))?;
            let accepted = resolved.is_dir()
                || matches!(expected, SearchPathKind::FileOrDirectory) && resolved.is_file();
            if !accepted {
                let expected_label = match expected {
                    SearchPathKind::DirectoryOnly => "a directory",
                    SearchPathKind::FileOrDirectory => "a file or directory",
                };
                return Err((
                    "INVALID_ARGUMENT".into(),
                    format!("path is not {expected_label}: {path}"),
                ));
            }
            Ok((resolved, kind, true))
        }
        None => Ok((root.to_path_buf(), ToolRoot::Workspace, false)),
    }
}

fn candidate_files(
    search_root: &Path,
    ignore_root: &Path,
    scoped: bool,
    include: Option<&globset::GlobSet>,
    max_files: usize,
) -> (Vec<PathBuf>, bool) {
    if search_root.is_file() {
        if ignore_rules::is_sensitive_path(search_root) {
            return (Vec::new(), false);
        }
        let relative = search_root
            .file_name()
            .map(Path::new)
            .unwrap_or(search_root);
        if include.is_some_and(|set| !glob_matches(set, relative)) {
            return (Vec::new(), false);
        }
        return (vec![search_root.to_path_buf()], false);
    }

    let mut walker = WalkBuilder::new(search_root);
    walker.hidden(false).git_ignore(true);
    if scoped {
        walker.parents(false);
    }
    ignore_rules::configure_walker(&mut walker, ignore_root, scoped);
    let mut candidates: Vec<(PathBuf, SystemTime)> = Vec::new();
    let mut capped = false;
    for entry in walker.build().flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let relative = path.strip_prefix(search_root).unwrap_or(path);
        if let Some(set) = include {
            if !glob_matches(set, relative) {
                continue;
            }
        }
        if candidates.len() >= max_files {
            capped = true;
            break;
        }
        let mtime = entry
            .metadata()
            .ok()
            .and_then(|meta| meta.modified().ok())
            .unwrap_or(UNIX_EPOCH);
        candidates.push((path.to_path_buf(), mtime));
    }
    // Most recently touched first: the file someone just edited is far more
    // likely to be the one the question is about than an alphabetically early
    // one, so a capped result keeps the useful half.
    candidates.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    (
        candidates.into_iter().map(|(path, _)| path).collect(),
        capped,
    )
}

fn tool_glob(
    workspace: Option<&Path>,
    roots: &ContainedRoots,
    args: &Value,
    allow_external_paths: bool,
) -> Result<Value, (String, String)> {
    let root = require_workspace(workspace)?;
    let pattern = args
        .get("pattern")
        .and_then(|v| v.as_str())
        .unwrap_or("**/*");
    let set = build_glob_set(pattern)?;
    let (search_dir, root_kind, scoped) = search_root(
        root,
        roots,
        args,
        allow_external_paths,
        SearchPathKind::DirectoryOnly,
    )?;
    let limit = args
        .get("limit")
        .and_then(|v| v.as_u64())
        .map(|v| v.min(GLOB_MAX_LIMIT as u64) as usize)
        .filter(|v| *v > 0)
        .unwrap_or(GLOB_DEFAULT_LIMIT);

    let ignore_root = if root_kind == ToolRoot::Workspace {
        root
    } else {
        search_dir.as_path()
    };
    let (files, mut truncated) = candidate_files(
        &search_dir,
        ignore_root,
        scoped,
        Some(&set),
        GLOB_MAX_LIMIT * 8,
    );
    let mut matches: Vec<String> = Vec::new();
    let mut bytes = 0_usize;
    for path in &files {
        if matches.len() >= limit {
            truncated = true;
            break;
        }
        let shown = display_tool_path(root_kind, root, path);
        bytes += shown.len() + 8;
        if bytes > BUDGET_SEARCH.max_bytes {
            truncated = true;
            break;
        }
        matches.push(shown);
    }

    let mut out = json!({
        "matches": matches,
        "count": matches.len(),
        "truncated": truncated,
    });
    if truncated {
        out["notice"] = json!(format!(
            "more files match; raise limit (max {GLOB_MAX_LIMIT}) or narrow pattern/path. Results are ordered by modification time, newest first"
        ));
    }
    Ok(out)
}

fn tool_grep(
    workspace: Option<&Path>,
    roots: &ContainedRoots,
    args: &Value,
    allow_external_paths: bool,
    hashline: Option<&HashlineContext<'_>>,
) -> Result<Value, (String, String)> {
    let root = require_workspace(workspace)?;
    let pattern = args
        .get("pattern")
        .and_then(|v| v.as_str())
        .ok_or_else(|| ("INVALID_ARGUMENT".into(), "pattern required".into()))?;
    let re = RegexBuilder::new(pattern)
        .case_insensitive(
            args.get("caseInsensitive")
                .and_then(|v| v.as_bool())
                .unwrap_or(false),
        )
        .build()
        .map_err(|e| ("INVALID_ARGUMENT".into(), e.to_string()))?;
    let (search_dir, root_kind, scoped) = search_root(
        root,
        roots,
        args,
        allow_external_paths,
        SearchPathKind::FileOrDirectory,
    )?;
    let include = args
        .get("include")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|p| !p.is_empty())
        .map(build_glob_set)
        .transpose()?;
    let mode = match args.get("outputMode").and_then(|v| v.as_str()) {
        Some("files_with_matches") | Some("files-with-matches") => "filesWithMatches",
        Some(value) => value,
        None => "content",
    };
    if !matches!(mode, "content" | "filesWithMatches" | "count") {
        return Err((
            "INVALID_ARGUMENT".into(),
            format!("unknown outputMode: {mode} (content | filesWithMatches | count)"),
        ));
    }
    let head_limit = args
        .get("headLimit")
        .and_then(|v| v.as_u64())
        .map(|v| v.min(BUDGET_SEARCH.max_lines as u64) as usize)
        .filter(|v| *v > 0)
        .unwrap_or(GREP_DEFAULT_HEAD_LIMIT);
    let include_pattern = args
        .get("include")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|p| !p.is_empty());
    let case_insensitive = args
        .get("caseInsensitive")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    let ignore_root = if root_kind == ToolRoot::Workspace {
        root
    } else {
        search_dir.as_path()
    };

    // Prefer a system `rg` when one is installed (Codex's search default).
    // The result shape, budgets, newest-first order, and scoped-ignore rule
    // stay host-defined; a missing or failing binary falls through.
    if let Some(value) = grep_rg::try_system_rg(grep_rg::SystemGrep {
        pattern,
        search_dir: &search_dir,
        workspace_root: root,
        ignore_root,
        root_kind,
        scoped,
        include: include_pattern,
        mode,
        case_insensitive,
        head_limit,
    }) {
        return Ok(mint_grep_tags(
            root,
            roots,
            allow_external_paths,
            mode,
            value,
            hashline,
        ));
    }

    let (files, mut truncated) = candidate_files(
        &search_dir,
        ignore_root,
        scoped,
        include.as_ref(),
        GREP_MAX_CANDIDATE_FILES,
    );

    let mut hits: Vec<Value> = Vec::new();
    let mut counts: Vec<Value> = Vec::new();
    let mut matched_files: Vec<String> = Vec::new();
    let mut total_matches = 0_usize;
    let mut clipped_lines = 0_usize;
    let mut bytes = 0_usize;
    'files: for path in &files {
        let Ok(mut reader) = LineReader::open(path) else {
            continue;
        };
        // Skipped rather than lossily decoded: a regex over mangled bytes
        // produces hits nobody can act on.
        if reader.looks_binary() {
            continue;
        }
        let shown = display_tool_path(root_kind, root, path);
        let mut line_no = 0_usize;
        let mut file_matches = 0_usize;
        // A read error mid-file is treated as end of file: partial matches from
        // what was readable beat dropping the file entirely.
        while let Ok(Some(line)) = reader.next_line(MAX_LINE_CHARS) {
            line_no += 1;
            if !re.is_match(&line.text) {
                continue;
            }
            file_matches += 1;
            total_matches += 1;
            if line.clipped {
                clipped_lines += 1;
            }
            match mode {
                "content" => {
                    // 48 bytes covers the JSON envelope of one hit.
                    bytes += shown.len() + line.text.len() + 48;
                    if hits.len() >= head_limit || bytes > BUDGET_SEARCH.max_bytes {
                        truncated = true;
                        break 'files;
                    }
                    hits.push(json!({
                        "path": shown,
                        "line": line_no,
                        "text": line.text,
                    }));
                }
                // One hit settles it; no reason to read the rest of the file.
                "filesWithMatches" => break,
                _ => {}
            }
        }
        if file_matches == 0 {
            continue;
        }
        matched_files.push(shown.clone());
        if mode == "count" {
            counts.push(json!({ "path": shown, "count": file_matches }));
        }
        if mode != "content" && matched_files.len() >= head_limit {
            truncated = true;
            break;
        }
    }

    Ok(mint_grep_tags(
        root,
        roots,
        allow_external_paths,
        mode,
        grep_output(
            mode,
            hits,
            counts,
            matched_files,
            total_matches,
            clipped_lines,
            truncated,
        ),
        hashline,
    ))
}

pub(super) fn grep_output(
    mode: &str,
    hits: Vec<Value>,
    counts: Vec<Value>,
    matched_files: Vec<String>,
    total_matches: usize,
    clipped_lines: usize,
    truncated: bool,
) -> Value {
    let mut notes: Vec<String> = Vec::new();
    if truncated {
        notes.push(
            "results are truncated (ordered by modification time, newest first); narrow path/include or raise headLimit".into(),
        );
    }
    if clipped_lines > 0 {
        notes.push(format!(
            "{clipped_lines} matching line(s) longer than {MAX_LINE_CHARS} characters were cut"
        ));
    }

    let mut out = match mode {
        "filesWithMatches" => json!({
            "files": matched_files,
            "count": total_matches,
            "truncated": truncated,
        }),
        "count" => json!({
            "counts": counts,
            "count": total_matches,
            "truncated": truncated,
        }),
        _ => json!({
            "matches": hits,
            "count": hits.len(),
            "files": matched_files.len(),
            "truncated": truncated,
        }),
    };
    if !notes.is_empty() {
        out["notice"] = json!(notes.join("; "));
    }
    out
}

fn mint_grep_tags(
    root: &Path,
    roots: &ContainedRoots,
    allow_external_paths: bool,
    mode: &str,
    out: Value,
    hashline: Option<&HashlineContext<'_>>,
) -> Value {
    use std::collections::BTreeMap;
    let mut per_file: BTreeMap<String, Option<Vec<u64>>> = BTreeMap::new();
    match mode {
        "content" => {
            if let Some(matches) = out.get("matches").and_then(|v| v.as_array()) {
                for hit in matches {
                    let Some(path) = hit.get("path").and_then(|v| v.as_str()) else {
                        continue;
                    };
                    let line = hit.get("line").and_then(|v| v.as_u64());
                    let entry = per_file
                        .entry(path.to_string())
                        .or_insert_with(|| Some(Vec::new()));
                    if let (Some(list), Some(line)) = (entry.as_mut(), line) {
                        list.push(line);
                    }
                }
            }
        }
        "filesWithMatches" => {
            if let Some(files) = out.get("files").and_then(|v| v.as_array()) {
                for file in files {
                    if let Some(path) = file.as_str() {
                        per_file.insert(path.to_string(), Some(Vec::new()));
                    }
                }
            }
        }
        "count" => {
            if let Some(counts) = out.get("counts").and_then(|v| v.as_array()) {
                for row in counts {
                    if let Some(path) = row.get("path").and_then(|v| v.as_str()) {
                        per_file.insert(path.to_string(), Some(Vec::new()));
                    }
                }
            }
        }
        _ => {}
    }
    let mut tags = serde_json::Map::new();
    for (display, lines) in per_file {
        let Ok((resolved, _)) =
            resolve_tool_path_with_external(root, roots, &display, allow_external_paths)
        else {
            continue;
        };
        let matched = lines.as_deref();
        if let Some((path, tag)) =
            hashline::record_grep_file(hashline, &resolved, &display, matched)
        {
            tags.insert(path, json!(tag));
        }
    }
    hashline::attach_tags(out, tags)
}

#[derive(Debug, Clone, Copy)]
enum OutputStream {
    Stdout,
    Stderr,
}

impl OutputStream {
    fn as_str(self) -> &'static str {
        match self {
            Self::Stdout => "stdout",
            Self::Stderr => "stderr",
        }
    }
}

#[derive(Debug)]
struct OutputChunk {
    stream: OutputStream,
    bytes: Vec<u8>,
}

#[derive(Debug, Default)]
pub(crate) struct Utf8Decoder {
    pending: Vec<u8>,
}

impl Utf8Decoder {
    pub(crate) fn push(&mut self, bytes: &[u8]) -> String {
        self.pending.extend_from_slice(bytes);
        let mut output = String::new();
        loop {
            match std::str::from_utf8(&self.pending) {
                Ok(text) => {
                    output.push_str(text);
                    self.pending.clear();
                    break;
                }
                Err(error) => {
                    let valid = error.valid_up_to();
                    if valid > 0 {
                        output.push_str(
                            std::str::from_utf8(&self.pending[..valid])
                                .expect("valid UTF-8 prefix"),
                        );
                        self.pending.drain(..valid);
                        continue;
                    }
                    if let Some(error_len) = error.error_len() {
                        output.push('\u{FFFD}');
                        self.pending.drain(..error_len.max(1));
                        continue;
                    }
                    // An incomplete code point is retained for the next pipe
                    // chunk, so a notification never splits valid UTF-8.
                    break;
                }
            }
        }
        output
    }

    pub(crate) fn finish(&mut self) -> String {
        if self.pending.is_empty() {
            return String::new();
        }
        let output = String::from_utf8_lossy(&self.pending).to_string();
        self.pending.clear();
        output
    }
}

#[derive(Debug, Default)]
struct CapturedOutput {
    bytes: Vec<u8>,
    decoder: Utf8Decoder,
    retained_lines: usize,
    omitted_bytes: u64,
    omitted_lines: u64,
    truncated: bool,
}

impl CapturedOutput {
    fn push(&mut self, bytes: &[u8]) -> String {
        let decoded = self.decoder.push(bytes);
        self.retain(&decoded);
        decoded
    }

    fn finish(&mut self) -> String {
        let decoded = self.decoder.finish();
        self.retain(&decoded);
        decoded
    }

    fn retain(&mut self, text: &str) {
        if text.is_empty() {
            return;
        }
        if self.truncated && self.bytes.len() >= CAPTURE_MAX_BYTES {
            self.note_omitted(text);
            return;
        }

        let mut text_end = text.len();
        let mut lines = self.retained_lines;
        if lines >= CAPTURE_MAX_LINES {
            text_end = 0;
        } else {
            for (index, character) in text.char_indices() {
                if character == '\n' {
                    lines += 1;
                    if lines >= CAPTURE_MAX_LINES {
                        text_end = index + character.len_utf8();
                        break;
                    }
                }
            }
        }

        let capacity = CAPTURE_MAX_BYTES.saturating_sub(self.bytes.len());
        let mut byte_end = text_end.min(capacity);
        while byte_end > 0 && !text.is_char_boundary(byte_end) {
            byte_end -= 1;
        }
        self.bytes
            .extend_from_slice(text.as_bytes().get(..byte_end).unwrap_or_default());
        self.retained_lines += text[..byte_end]
            .bytes()
            .filter(|byte| *byte == b'\n')
            .count();

        if byte_end < text.len() {
            self.truncated = true;
            self.note_omitted(&text[byte_end..]);
        }
    }

    fn note_omitted(&mut self, text: &str) {
        self.omitted_bytes = self.omitted_bytes.saturating_add(text.len() as u64);
        self.omitted_lines = self.omitted_lines.saturating_add(
            text.bytes().filter(|byte| *byte == b'\n').count() as u64
                + u64::from(!text.is_empty() && !text.ends_with('\n')),
        );
    }

    fn result(&self) -> (String, bool) {
        let mut text = String::from_utf8_lossy(&self.bytes).to_string();
        if self.truncated {
            text.push_str(&format!(
                "\n\n[truncated: output exceeded {}KB or {} lines; omitted {} bytes and {} lines]",
                CAPTURE_MAX_BYTES / 1024,
                CAPTURE_MAX_LINES,
                self.omitted_bytes,
                self.omitted_lines
            ));
        }
        (text, self.truncated)
    }
}

#[derive(Debug)]
struct OutputNotifier {
    tx: Option<mpsc::UnboundedSender<String>>,
    session_id: String,
    tool_call_id: String,
    command_shell_id: String,
    stdout: String,
    stderr: String,
    sent: usize,
    dropped_bytes: u64,
    dropped_lines: u64,
    last_emit: Instant,
}

impl OutputNotifier {
    fn new(options: &BashExecutionOptions) -> Self {
        Self {
            tx: options.output_tx.clone(),
            session_id: options.session_id.clone(),
            tool_call_id: options.tool_call_id.clone(),
            command_shell_id: options.command_shell_id.clone(),
            stdout: String::new(),
            stderr: String::new(),
            sent: 0,
            dropped_bytes: 0,
            dropped_lines: 0,
            last_emit: Instant::now(),
        }
    }

    fn push(&mut self, stream: OutputStream, chunk: String) {
        if chunk.is_empty() {
            return;
        }
        if self.tx.is_none() || self.sent >= MAX_OUTPUT_NOTIFICATIONS {
            self.note_dropped(&chunk);
            return;
        }
        let pending = match stream {
            OutputStream::Stdout => &mut self.stdout,
            OutputStream::Stderr => &mut self.stderr,
        };
        pending.push_str(&chunk);
        if pending.len() >= OUTPUT_NOTIFICATION_MAX_CHUNK_BYTES
            || self.last_emit.elapsed() >= OUTPUT_NOTIFICATION_INTERVAL
        {
            self.flush_stream(stream);
        }
    }

    fn flush_stream(&mut self, stream: OutputStream) {
        let pending = match stream {
            OutputStream::Stdout => &mut self.stdout,
            OutputStream::Stderr => &mut self.stderr,
        };
        if pending.is_empty() {
            return;
        }
        if self.sent >= MAX_OUTPUT_NOTIFICATIONS {
            let dropped = std::mem::take(pending);
            self.note_dropped(&dropped);
            return;
        }
        let chunk = std::mem::take(pending);
        let notification = json!({
            "jsonrpc": "2.0",
            "method": "tools.output",
            "params": {
                "sessionId": self.session_id,
                "toolCallId": self.tool_call_id,
                "commandShellId": self.command_shell_id,
                "stream": stream.as_str(),
                "chunk": chunk,
            }
        });
        if let (Some(tx), Ok(raw)) = (self.tx.as_ref(), serde_json::to_string(&notification)) {
            let _ = tx.send(format!("{raw}\n"));
            self.sent += 1;
            self.last_emit = Instant::now();
        }
    }

    fn note_dropped(&mut self, text: &str) {
        self.dropped_bytes = self.dropped_bytes.saturating_add(text.len() as u64);
        self.dropped_lines = self.dropped_lines.saturating_add(
            text.bytes().filter(|byte| *byte == b'\n').count() as u64
                + u64::from(!text.is_empty() && !text.ends_with('\n')),
        );
    }

    fn finish(&mut self) {
        self.flush_stream(OutputStream::Stdout);
        self.flush_stream(OutputStream::Stderr);
        if self.dropped_bytes == 0 || self.sent >= MAX_OUTPUT_NOTIFICATIONS {
            return;
        }
        let marker = format!(
            "\n\n[tool output notifications truncated: omitted {} bytes and {} lines]",
            self.dropped_bytes, self.dropped_lines
        );
        self.stdout.push_str(&marker);
        self.flush_stream(OutputStream::Stdout);
    }

    fn flush_due(&mut self) {
        if self.last_emit.elapsed() < OUTPUT_NOTIFICATION_INTERVAL {
            return;
        }
        self.flush_stream(OutputStream::Stdout);
        self.flush_stream(OutputStream::Stderr);
    }
}

async fn read_pipe<R>(pipe: Option<R>, stream: OutputStream, tx: mpsc::Sender<OutputChunk>)
where
    R: tokio::io::AsyncRead + Unpin + Send + 'static,
{
    let Some(mut pipe) = pipe else {
        return;
    };
    let mut buffer = [0u8; 8192];
    loop {
        match pipe.read(&mut buffer).await {
            Ok(0) => break,
            Ok(read) => {
                if tx
                    .send(OutputChunk {
                        stream,
                        bytes: buffer[..read].to_vec(),
                    })
                    .await
                    .is_err()
                {
                    break;
                }
            }
            Err(_) => break,
        }
    }
}

async fn process_output_chunk(
    chunk: OutputChunk,
    stdout: &mut CapturedOutput,
    stderr: &mut CapturedOutput,
    notifier: &mut OutputNotifier,
    job: Option<&BackgroundTask>,
) {
    let decoded = match chunk.stream {
        OutputStream::Stdout => stdout.push(&chunk.bytes),
        OutputStream::Stderr => stderr.push(&chunk.bytes),
    };
    if let Some(job) = job {
        job.append_yielded_output(
            matches!(chunk.stream, OutputStream::Stdout),
            &decoded,
            false,
        )
        .await;
    } else {
        notifier.push(chunk.stream, decoded);
    }
}

async fn wait_for_cancellation(receiver: &mut Option<watch::Receiver<bool>>) -> bool {
    let Some(receiver) = receiver.as_mut() else {
        return pending::<bool>().await;
    };
    if *receiver.borrow() {
        return true;
    }
    loop {
        if receiver.changed().await.is_err() {
            return pending::<bool>().await;
        }
        if *receiver.borrow() {
            return true;
        }
    }
}

pub(crate) struct SpawnedToolRunner {
    pub(crate) pid: u32,
    pub(crate) ownership: ProcessOwnership,
    control: Option<ChildStdin>,
    pub(crate) stdout: Option<ChildStdout>,
    pub(crate) stderr: Option<ChildStderr>,
    pub(crate) wait_task: tokio::task::JoinHandle<std::io::Result<ExitStatus>>,
}

pub(crate) async fn spawn_tool_runner(
    config: &ToolRunnerStartConfig,
) -> Result<SpawnedToolRunner, (String, String)> {
    #[cfg(not(test))]
    let config_frame =
        encode_runner_config(config).map_err(|error| ("TOOL_FAILED".to_string(), error))?;

    #[cfg(not(test))]
    let mut command = {
        let executable = std::env::current_exe().map_err(|error| {
            (
                "TOOL_FAILED".to_string(),
                format!("failed to resolve host-core executable: {error}"),
            )
        })?;
        let mut command = Command::new(executable);
        command.arg(INTERNAL_TOOL_RUNNER_FLAG);
        command
    };

    // Unit tests run inside libtest's harness rather than the host binary. A
    // direct resolved-shell child keeps those tests focused on ownership and
    // descendant cleanup while production always uses the hidden runner mode.
    #[cfg(test)]
    let mut command = Command::new(&config.program);

    #[cfg(test)]
    {
        command.args(&config.args).current_dir(&config.workspace);
        if let Some(scratch_dir) = config.scratch_dir.as_deref() {
            command.env("PI_SCRATCH_DIR", scratch_dir);
        }
        if let Some(path) = config.env_path.as_deref() {
            command.env("PATH", path);
        }
        for (name, value) in &config.extra_env {
            command.env(name, value);
        }
    }

    #[cfg(not(test))]
    command.stdin(Stdio::piped());
    #[cfg(test)]
    command.stdin(Stdio::null());
    command
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(unix)]
    command.process_group(0);
    #[cfg(windows)]
    command.creation_flags(windows_tool_runner_creation_flags(
        windows_breakaway_allowed(),
    ));

    let mut child = spawn_with_retries(&mut command).await?;
    let pid = child.id().unwrap_or_default();
    #[allow(unused_mut)]
    let mut ownership = match ProcessOwnership::assign(&child) {
        Ok(ownership) => ownership,
        Err(error) => {
            let _ = child.kill().await;
            let _ = child.wait().await;
            return Err((
                "TOOL_FAILED".into(),
                format!("shell runner process ownership failed: {error}"),
            ));
        }
    };

    #[allow(unused_mut)]
    let mut control = child.stdin.take();
    #[cfg(not(test))]
    {
        let Some(mut control_pipe) = control.take() else {
            let _ = ownership.terminate_fail_closed(pid);
            let _ = child.kill().await;
            let _ = child.wait().await;
            return Err((
                "TOOL_FAILED".into(),
                "shell runner did not expose its control pipe".into(),
            ));
        };
        let write_result = control_pipe.write_all(&config_frame).await;
        let flush_result = if write_result.is_ok() {
            control_pipe.flush().await
        } else {
            Ok(())
        };
        if let Err(error) = write_result.and(flush_result) {
            let _ = ownership.terminate_fail_closed(pid);
            let _ = child.kill().await;
            let _ = child.wait().await;
            return Err((
                "TOOL_FAILED".into(),
                format!("failed to start shell runner: {error}"),
            ));
        }
        control = Some(control_pipe);
    }

    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let wait_task = tokio::spawn(async move { child.wait().await });
    Ok(SpawnedToolRunner {
        pid,
        ownership,
        control,
        stdout,
        stderr,
        wait_task,
    })
}

fn terminate_runner_tree(pid: u32, ownership: &mut ProcessOwnership) -> Result<(), String> {
    ownership.terminate_fail_closed(pid)
}

async fn kill_and_reap(
    pid: u32,
    ownership: &mut ProcessOwnership,
    control: &mut Option<ChildStdin>,
    wait_task: &mut tokio::task::JoinHandle<std::io::Result<ExitStatus>>,
) -> Result<(), String> {
    // Closing the control pipe lets the Unix runner apply its own process-group
    // cleanup. The host also terminates the owned tree and waits for the runner
    // so no child is left unreaped.
    control.take();
    let mut termination_error = terminate_runner_tree(pid, ownership).err();
    let mut waited = tokio::time::timeout(PROCESS_TERMINATION_TIMEOUT, &mut *wait_task).await;
    if waited.is_err() {
        if let Err(error) = terminate_runner_tree(pid, ownership) {
            termination_error.get_or_insert(error);
        }
        // A killed runner must eventually be reaped. Do not detach or abort
        // this wait task when the bounded grace period expires.
        waited = Ok((&mut *wait_task).await);
    }

    if let Some(error) = termination_error {
        return Err(error);
    }
    match waited {
        Ok(Ok(Ok(_))) => Ok(()),
        Ok(Ok(Err(error))) => Err(format!("shell runner wait failed: {error}")),
        Ok(Err(error)) => Err(format!("shell runner wait task failed: {error}")),
        Err(_) => Err("shell runner wait timed out".into()),
    }
}

#[allow(clippy::too_many_arguments)]
async fn drain_output(
    output_rx: &mut mpsc::Receiver<OutputChunk>,
    output_closed: &mut bool,
    stdout: &mut CapturedOutput,
    stderr: &mut CapturedOutput,
    notifier: &mut OutputNotifier,
    job: Option<&BackgroundTask>,
    stdout_task: &mut tokio::task::JoinHandle<()>,
    stderr_task: &mut tokio::task::JoinHandle<()>,
    pid: u32,
    ownership: &mut ProcessOwnership,
    control: &mut Option<ChildStdin>,
    terminate_on_stall: bool,
) -> Result<(), String> {
    let drain = async {
        while let Some(chunk) = output_rx.recv().await {
            process_output_chunk(chunk, stdout, stderr, notifier, job).await;
        }
        *output_closed = true;
    };
    if tokio::time::timeout(PIPE_DRAIN_TIMEOUT, drain)
        .await
        .is_err()
    {
        control.take();
        // A normally-exited runner has no tree left to terminate: only
        // descendants it intentionally detached may remain, and they must
        // survive a normal completion even when they keep the output pipes
        // open. Give up reading instead of killing them.
        let termination_error = if terminate_on_stall {
            terminate_runner_tree(pid, ownership).err()
        } else {
            None
        };
        stdout_task.abort();
        stderr_task.abort();
        let _ = stdout_task.await;
        let _ = stderr_task.await;
        if let Some(error) = termination_error {
            return Err(error);
        }
    } else {
        let _ = stdout_task.await;
        let _ = stderr_task.await;
    }
    Ok(())
}

enum BashStop {
    Exited(Result<Result<ExitStatus, std::io::Error>, tokio::task::JoinError>),
    TimedOut,
    Aborted,
    LifecycleFailed(String),
}

async fn tool_bash(
    workspace: Option<&Path>,
    scratch: Option<&Path>,
    args: &Value,
    options: BashExecutionOptions,
) -> Result<Value, (String, String)> {
    let root = require_workspace(workspace)?;
    let command = args
        .get("command")
        .and_then(|v| v.as_str())
        .ok_or_else(|| ("INVALID_ARGUMENT".into(), "command required".into()))?;

    // Background path: register the process with the detached registry and
    // return immediately. No timeout budget, no cancellation wiring — the
    // task outlives the turn by design and is reported via
    // `backgroundTasks.changed` / `backgroundTasks.*` RPC.
    if options.run_in_background {
        let Some(app_state) = options.app_state.as_ref() else {
            return Err((
                "INVALID_ARGUMENT".into(),
                "background execution requires host state (not available for local calls)".into(),
            ));
        };
        let started = crate::background_tasks::spawn_background_task_with_continuation(
            app_state,
            &options.session_id,
            command,
            &options.command_shell_id,
            root,
            scratch,
            options.continuation_turn_id.as_deref(),
        )
        .await?;
        return Ok(serde_json::json!({
            "backgroundTaskId": started,
            "continuationRequested": options.continuation_turn_id.is_some(),
            "job": { "kind": "bash", "id": started },
            "command": command,
            "commandShellId": options.command_shell_id,
        }));
    }

    let timeout_ms = options.timeout_ms.unwrap_or(DEFAULT_BASH_TIMEOUT_MS);
    validate_bash_timeout_ms(timeout_ms)?;

    let resolved = shell::resolve_shell(&options.command_shell_id)
        .map_err(|message| ("SHELL_NOT_FOUND".to_string(), message))?;
    let invocation = shell::build_invocation_for_platform(
        shell::current_platform(),
        &options.command_shell_id,
        resolved.program,
        command,
    )
    .map_err(|message| {
        let code = if message.contains("NUL") || message.contains("too long") {
            "INVALID_ARGUMENT"
        } else {
            "SHELL_NOT_FOUND"
        };
        (code.into(), message)
    })?;

    let config = ToolRunnerStartConfig {
        program: invocation.program,
        args: invocation.args,
        workspace: root.to_path_buf(),
        scratch_dir: scratch.map(|path| {
            shell::format_scratch_dir_for_shell(
                shell::dialect_for_id(&options.command_shell_id),
                path,
            )
        }),
        env_path: shell::user_login_path().map(str::to_string),
        extra_env: options.extra_env.clone(),
    };
    let (early, mut early_result) = oneshot::channel();
    let mut execution = Box::pin(run_foreground_bash(
        config,
        scratch.map(Path::to_path_buf),
        command.to_owned(),
        options,
        timeout_ms,
        early,
    ));
    let yielded = poll_fn(|cx| {
        // Observe the handoff in the same poll that performs it. Dropping an
        // outstanding request must not strand a registered job with no owner.
        if let Poll::Ready(result) = execution.as_mut().poll(cx) {
            return Poll::Ready(Err(result));
        }
        match std::pin::Pin::new(&mut early_result).poll(cx) {
            Poll::Ready(Ok(result)) => Poll::Ready(Ok(result)),
            Poll::Ready(Err(_)) | Poll::Pending => Poll::Pending,
        }
    })
    .await;
    match yielded {
        Ok(result) => {
            // The same future retains the process, pipes and original deadline.
            tokio::spawn(execution);
            Ok(result)
        }
        Err(finished) => finished,
    }
}

async fn run_foreground_bash(
    config: ToolRunnerStartConfig,
    scratch: Option<PathBuf>,
    command: String,
    options: BashExecutionOptions,
    mut timeout_ms: u64,
    early: oneshot::Sender<Value>,
) -> Result<Value, (String, String)> {
    let SpawnedToolRunner {
        pid,
        mut ownership,
        mut control,
        stdout,
        stderr,
        mut wait_task,
    } = spawn_tool_runner(&config).await?;

    // Drain both pipes in small chunks while the child is running. Waiting for
    // the process first can deadlock once a command exceeds the OS pipe size.
    let (chunk_tx, mut output_rx) = mpsc::channel(OUTPUT_CHANNEL_CAPACITY);
    let stdout_task = tokio::spawn(read_pipe(stdout, OutputStream::Stdout, chunk_tx.clone()));
    let stderr_task = tokio::spawn(read_pipe(stderr, OutputStream::Stderr, chunk_tx.clone()));
    drop(chunk_tx);

    let explicit_timeout = options.timeout_ms.is_some();
    let started_at = Instant::now();
    let timeout_future = tokio::time::sleep(Duration::from_millis(timeout_ms));
    tokio::pin!(timeout_future);
    let initial_wait = tokio::time::sleep(Duration::from_millis(BASH_INITIAL_WAIT_MS));
    tokio::pin!(initial_wait);
    let mut may_yield = options.yield_after_initial_wait && timeout_ms > BASH_INITIAL_WAIT_MS;
    let mut early = Some(early);
    let mut job: Option<BackgroundTask> = None;
    let mut background_stop = None;
    let mut cancellation = options.cancellation.clone();
    let mut stdout = CapturedOutput::default();
    let mut stderr = CapturedOutput::default();
    let mut notifier = OutputNotifier::new(&options);
    let mut output_tick = tokio::time::interval(OUTPUT_NOTIFICATION_INTERVAL);
    let mut output_closed = false;

    let stop = loop {
        tokio::select! {
            biased;
            waited = &mut wait_task => {
                break BashStop::Exited(waited);
            }
            _ = &mut timeout_future => {
                match kill_and_reap(pid, &mut ownership, &mut control, &mut wait_task).await {
                    Ok(()) => break BashStop::TimedOut,
                    Err(error) => break BashStop::LifecycleFailed(error),
                }
            }
            _ = wait_for_cancellation(&mut cancellation), if job.is_none() => {
                match kill_and_reap(pid, &mut ownership, &mut control, &mut wait_task).await {
                    Ok(()) => break BashStop::Aborted,
                    Err(error) => break BashStop::LifecycleFailed(error),
                }
            }
            _ = wait_for_cancellation(&mut background_stop), if job.is_some() => {
                match kill_and_reap(pid, &mut ownership, &mut control, &mut wait_task).await {
                    Ok(()) => break BashStop::Aborted,
                    Err(error) => break BashStop::LifecycleFailed(error),
                }
            }
            _ = &mut initial_wait, if may_yield => {
                may_yield = false;
                let Some(state) = options.app_state.as_ref() else { continue };
                let Some(early) = early.take() else { continue };
                match crate::background_tasks::yielded::register_yielded_task(
                    state, &options.session_id, &command, &options.command_shell_id,
                    started_at, cancellation.as_ref(), [stdout.result(), stderr.result()],
                    options.continuation_turn_id.as_deref(),
                ).await {
                    Ok(Some((task, stop_rx, result))) => {
                        if !explicit_timeout {
                            timeout_ms = YIELDED_BASH_DEFAULT_TIMEOUT_MS;
                            timeout_future.as_mut().reset(tokio::time::Instant::now() + Duration::from_millis(timeout_ms));
                        }
                        background_stop = Some(stop_rx);
                        job = Some(task);
                        notifier.finish();
                        notifier.tx = None;
                        let _ = early.send(result);
                        tokio::task::yield_now().await;
                    }
                    Ok(None) => {}
                    Err(error) => tracing::warn!(%error, "Bash could not publish a job; continuing to wait"),
                }
            }
            chunk = output_rx.recv(), if !output_closed => {
                match chunk {
                    Some(chunk) => process_output_chunk(chunk, &mut stdout, &mut stderr, &mut notifier, job.as_ref()).await,
                    None => output_closed = true,
                }
            }
            _ = output_tick.tick(), if job.is_none() => {
                notifier.flush_due();
            }
        }
    };

    let mut stdout_task = stdout_task;
    let mut stderr_task = stderr_task;
    let runner_exited_normally = matches!(stop, BashStop::Exited(Ok(Ok(_))));
    // A normal exit must not kill detached descendants the command left
    // behind: drop the job's kill-on-close containment instead of closing a
    // still-armed job (Drop would terminate the remaining members).
    if runner_exited_normally {
        // A failed release leaves the containment state unknown; the error is
        // diagnosable but the drain must proceed (#2738 review). Logging it
        // mirrors the background path's cleanup-error report; mapping it to
        // `LifecycleFailed` here would reroute the drain into the kill path
        // after the containment is already gone.
        if let Err(error) = ownership.release() {
            tracing::warn!(pid, %error, "bash release after a normal exit failed; kill-on-close state unknown");
        }
    }
    let drain_result = drain_output(
        &mut output_rx,
        &mut output_closed,
        &mut stdout,
        &mut stderr,
        &mut notifier,
        job.as_ref(),
        &mut stdout_task,
        &mut stderr_task,
        pid,
        &mut ownership,
        &mut control,
        !runner_exited_normally,
    )
    .await;
    let stop = match drain_result {
        Ok(()) => stop,
        Err(error) => BashStop::LifecycleFailed(error),
    };
    let stdout_tail = stdout.finish();
    let stderr_tail = stderr.finish();
    if let Some(job) = job.as_ref() {
        job.append_yielded_output(true, &stdout_tail, false).await;
        job.append_yielded_output(false, &stderr_tail, false).await;
    } else {
        notifier.push(OutputStream::Stdout, stdout_tail);
        notifier.push(OutputStream::Stderr, stderr_tail);
        notifier.finish();
    }

    let was_stopped = matches!(stop, BashStop::Aborted);
    let result = finish_foreground_bash(
        stop,
        timeout_ms,
        stdout,
        stderr,
        scratch.as_deref(),
        &options.command_shell_id,
    );
    if let Some(job) = job {
        let (state, exit_code, error) = match &result {
            Ok(value) => {
                let code = value["exitCode"]
                    .as_i64()
                    .and_then(|code| i32::try_from(code).ok());
                let state = if code == Some(0) {
                    BackgroundTaskState::Exited
                } else {
                    BackgroundTaskState::Failed
                };
                (state, code, None)
            }
            Err((_, error)) if was_stopped => {
                (BackgroundTaskState::Stopped, None, Some(error.as_str()))
            }
            Err((_, error)) => (BackgroundTaskState::Failed, None, Some(error.as_str())),
        };
        job.finish_yielded(state, exit_code, error).await;
    }
    result
}

fn finish_foreground_bash(
    stop: BashStop,
    timeout_ms: u64,
    stdout: CapturedOutput,
    stderr: CapturedOutput,
    scratch: Option<&Path>,
    command_shell_id: &str,
) -> Result<Value, (String, String)> {
    match stop {
        BashStop::TimedOut => Err((
            "TOOL_TIMEOUT".into(),
            format!(
                "bash timed out after {timeout_ms}ms and was stopped; \
                 the command did not finish within the Bash tool's timeoutMs budget. \
                 Raise timeoutMs for a legitimately long command, or split the work \
                 into shorter commands that each finish inside the budget"
            ),
        )),
        BashStop::Aborted => Err(("TOOL_ABORTED".into(), "bash aborted".into())),
        BashStop::LifecycleFailed(error) => Err((
            "TOOL_FAILED".into(),
            format!("bash process lifecycle failed: {error}"),
        )),
        BashStop::Exited(waited) => {
            let status = waited
                .map_err(|error| ("TOOL_FAILED".into(), format!("bash wait failed: {error}")))?
                .map_err(|error| ("TOOL_FAILED".into(), format!("bash failed: {error}")))?;
            let (stdout, stream_trunc_out) = stdout.result();
            let (stderr, stream_trunc_err) = stderr.result();
            if let Some(error) = stderr
                .split_once(INTERNAL_RUNNER_ERROR_PREFIX)
                .and_then(|(_, value)| value.lines().next())
            {
                if let Some((code, message)) = error.split_once('\t') {
                    return Err((code.to_string(), message.to_string()));
                }
            }
            // The streaming capture above bounds what the host holds in memory;
            // these budgets bound what reaches the model's context, which is far
            // smaller. stderr keeps its tail because a failing command's
            // actionable message is the last thing it prints, and the
            // over-budget copy spills to scratch so the marker can name a real
            // file to Grep instead of just apologizing. The runner-error probe
            // runs first: the marker must be found before the tail budget can
            // cut it away.
            let (stdout, budget_trunc_out) =
                truncate_with_spill(&stdout, BUDGET_SHELL, scratch, "bash-stdout");
            let (stderr, budget_trunc_err) =
                truncate_with_spill(&stderr, BUDGET_SHELL_ERR, scratch, "bash-stderr");
            let trunc_out = stream_trunc_out || budget_trunc_out;
            let trunc_err = stream_trunc_err || budget_trunc_err;
            Ok(json!({
                "exitCode": status.code(),
                "stdout": stdout,
                "stderr": stderr,
                "truncated": trunc_out || trunc_err,
                "commandShellId": command_shell_id,
            }))
        }
    }
}

fn relative_display(root: &Path, path: &Path) -> String {
    // `path` comes back canonicalized from the resolver; strip against the
    // canonical root spelling too, or symlinked roots (macOS /var vs
    // /private/var) would render absolute.
    //
    // The resolver spells paths with `simple_canonicalize`, so the root must
    // use that same spelling: std `Path::canonicalize` keeps the Windows
    // `\\?\` prefix, which never matches a resolved path and made every
    // workspace-relative label fall back to an absolute one.
    let canonical_root = simple_canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
    let display = path
        .strip_prefix(&canonical_root)
        .or_else(|_| path.strip_prefix(root))
        .unwrap_or(path)
        .to_string_lossy()
        .to_string();

    // Tool results are protocol-visible: Windows separators are normalized to
    // POSIX spelling, while POSIX filenames may legally contain a literal
    // backslash that must remain round-trippable through Read/Edit.
    #[cfg(windows)]
    {
        display.replace('\\', "/")
    }
    #[cfg(not(windows))]
    {
        display
    }
}

pub fn builtin_tool_defs() -> Value {
    // Descriptions carry the real limits and the scoping parameters on purpose:
    // when a tool looks like it can only do the naive thing, the model routes
    // around it through Bash, and hand-rolled shell pipelines are what blew up
    // context in the first place.
    json!([
        {
            "name": "Read",
            "description": format!(
                "Read a window of an existing regular text file inside the workspace or the session scratch directory. \
                 Read never accepts a directory; activate and use Glob when a directory must be listed or the file name is uncertain. \
                 Returns at most {} lines ({}KB) starting at `offset`; lines longer than {} characters are cut. \
                 `content` is line-numbered (`N:`) under a `[path#TAG]` header; `tag` is the whole-file 4-hex Edit anchor. \
                 `totalLines` is always reported so you know the file scale upfront. \
                 `truncated` is true only when this window was cut short (budget or a clipped line), not merely because the file continues. \
                 For files beyond the default window, Grep to locate the target, then Read the range with offset/limit. \
                 Prefer this over `cat`/`sed`/`head` in Bash.",
                DEFAULT_READ_LINES,
                BUDGET_SEARCH.max_bytes / 1024,
                MAX_LINE_CHARS
            ),
            "risk": "low",
            "parameters": {
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "Existing regular file only, never a directory; workspace-relative or absolute inside the scratch directory" },
                    "offset": { "type": "integer", "description": "0-based line to start at (default 0)", "minimum": 0 },
                    "limit": { "type": "integer", "description": format!("Lines to read (default {}, max {})", DEFAULT_READ_LINES, BUDGET_SEARCH.max_lines), "minimum": 1 }
                },
                "required": ["path"]
            }
        },
        {
            "name": "Glob",
            "description": format!(
                "List files by glob pattern, newest first. Returns at most `limit` entries (default {}, max {}). \
                 The pattern matches either the path relative to the search root or the bare file name, so both \
                 `src/**/*.ts` and `*.ts` work. Prefer this over `find`/`ls` in Bash.",
                GLOB_DEFAULT_LIMIT, GLOB_MAX_LIMIT
            ),
            "risk": "low",
            "parameters": {
                "type": "object",
                "properties": {
                    "pattern": { "type": "string", "description": "Glob pattern, e.g. `**/*.rs`" },
                    "path": { "type": "string", "description": "Directory to search in; defaults to the workspace root. Pass it explicitly to search inside a git-ignored tree such as node_modules or dist" },
                    "limit": { "type": "integer", "description": format!("Max entries (default {}, max {})", GLOB_DEFAULT_LIMIT, GLOB_MAX_LIMIT), "minimum": 1 }
                },
                "required": ["pattern"]
            }
        },
        {
            "name": "Grep",
            "description": format!(
                "Search file contents by regex, results ordered by file modification time (newest first). \
                 Uses the system's `rg` when installed, otherwise an in-process searcher; the result shape is the same. \
                 `path` may name one file or a directory tree. \
                 Returns at most `headLimit` matches (default {}, hard budget {}KB) and cuts matching lines at \
                 {} characters. Scope with `path` and `include` rather than filtering shell `grep`/`rg` output; use \
                 `outputMode: \"filesWithMatches\"` or `\"count\"` when you only need the file list or tallies.",
                GREP_DEFAULT_HEAD_LIMIT,
                BUDGET_SEARCH.max_bytes / 1024,
                MAX_LINE_CHARS
            ),
            "risk": "low",
            "parameters": {
                "type": "object",
                "properties": {
                    "pattern": { "type": "string", "description": "Rust-regex pattern matched per line" },
                    "path": { "type": "string", "description": "File or directory to search; defaults to the workspace root. Pass it explicitly to search inside a git-ignored tree such as node_modules or dist" },
                    "include": { "type": "string", "description": "Glob filter on file path or name, e.g. `*.{ts,tsx}`" },
                    "outputMode": { "type": "string", "enum": ["content", "filesWithMatches", "count"], "description": "content (default): matching lines; filesWithMatches: matching file paths; count: per-file match counts" },
                    "headLimit": { "type": "integer", "description": format!("Max matches (content) or files (other modes); default {}", GREP_DEFAULT_HEAD_LIMIT), "minimum": 1 },
                    "caseInsensitive": { "type": "boolean" }
                },
                "required": ["pattern"]
            }
        },
        {
            "name": "TodoWrite",
            "description": "Replace the current session's task checklist in display order, so the user can follow multi-step work. \
                 Send `{ todos: [...] }`; every call replaces the whole list (at most 50 items) and an empty array clears it. \
                 At most one item may be `in_progress` — later ones become `pending`; content is trimmed, must be non-empty, and is truncated at 500 characters. \
                 The owner session and turn come from the transport, so any other argument is rejected.",
            "risk": "low",
            "parameters": {
                "type": "object",
                "additionalProperties": false,
                "properties": {
                    "todos": {
                        "type": "array",
                        "maxItems": 50,
                        "description": "The full checklist in display order",
                        "items": {
                            "type": "object",
                            "properties": {
                                "content": { "type": "string", "minLength": 1 },
                                "status": { "type": "string", "enum": ["pending", "in_progress", "completed", "cancelled"] },
                                "priority": { "type": "string", "enum": ["high", "medium", "low"], "description": "Defaults to medium" }
                            },
                            "required": ["content", "status"]
                        }
                    }
                },
                "required": ["todos"]
            }
        },
        {
            "name": "Write",
            "description": "Create or overwrite a file inside the workspace or the session scratch directory. Strips a pasted `[path#TAG]` header and `N:` line prefixes. Returns the post-write `tag` so a following Edit needs no extra Read.",
            "risk": "high",
            "parameters": {
                "type": "object",
                "properties": {
                    "path": { "type": "string" },
                    "content": { "type": "string" }
                },
                "required": ["path", "content"]
            }
        },
        {
            "name": "Edit",
            "description": "Replace, insert, or delete lines in an existing file. Names positions and supplies new content only — never old_string. Required args: path, tag (4 hex from the latest Read/Grep/Write/Edit), ops. \
    Ops: `PUT N.=M:` replace inclusive lines N–M (body rows required); `PUT <N:` insert before N; `PUT >N:` insert after N; `PUT >$:` append; `CUT N.=M` delete; `REM` delete the file; `MV DEST` rename after other ops. \
    Delete with `CUT`, not an empty `PUT`. Do not paste unified-diff or Markdown wrappers into ops. Body rows are `+TEXT` with no separator: `+---` writes `---` at column one, `+ ---` writes one leading space, and a bare `+` is an empty line. Every PUT with body rows must include the trailing colon, for example `PUT 48.=48:` followed by a `+replacement` row; `PUT 48.=48` followed by `+` rows is invalid. A colonless PUT is only for a register paste such as `PUT <1 @name`. No `-old` or context rows. Ranges name only the lines being changed — a pure insert uses a gap locator, not a widened PUT that restates survivors. \
    All line numbers refer to the tagged snapshot and are 1-indexed. Re-ground on the tag returned by every successful write. After one failed Edit, classify the error: Read the live file for a stale tag or unseen lines (or retry unchanged on a complete EDIT_LINES_UNSEEN reveal), but correct syntax or range errors directly; do not guess.",
            "risk": "high",
            "parameters": {
                "type": "object",
                "properties": {
                    "path": { "type": "string" },
                    "tag": { "type": "string", "description": "4 uppercase hex from the latest Read, Grep, Write, or Edit for this path" },
                    "ops": { "type": "string", "description": "One or more operation headers with + body rows, newline separated" }
                },
                "required": ["path", "tag", "ops"]
            }
        },
        {
            "name": "Bash",
            "description": format!(
                "Run a non-interactive shell command in the workspace. stdout keeps its first {}KB, stderr its \
                 last {}KB, and anything over budget is spilled to a file named in the truncation marker. \
                 Use Read/Glob/Grep for reading and searching instead of shell equivalents; when a shell search \
                 is genuinely needed prefer `rg` and exclude build output.",
                BUDGET_SHELL.max_bytes / 1024,
                BUDGET_SHELL_ERR.max_bytes / 1024
            ),
            "risk": "high",
            "parameters": {
                "type": "object",
                "properties": { "command": { "type": "string" } },
                "required": ["command"]
            }
        }
    ])
}

#[cfg(test)]
mod tests {
    use super::*;

    fn plain_read(content: &str) -> String {
        hashline::strip_write_markup(content)
    }

    #[test]
    fn desktop_dispatch_outlasts_every_electron_budget_it_wraps() {
        // Copies of the Electron budgets, bound to their sources by
        // `apps/desktop/test/plugin-timeout-budgets.test.mjs`, which reads both
        // sides: the plugin tool budget (`PLUGIN_TOOL_TIMEOUT_MS`, 110s) and the
        // widest MCP leg (`MCP_CONNECT_TIMEOUT_MS` + `MCP_TOOL_DISCOVERY_TIMEOUT_MS`
        // + `MCP_CALL_TIMEOUT_MS`). host-core must not give up first, or a tool
        // that is still inside its own budget (e.g. an `agent.complete` call, or
        // an MCP call that first pays a lazy handshake and a catalog traversal)
        // gets TOOL_TIMEOUT.
        const PLUGIN_TOOL_TIMEOUT_MS: u64 = 110_000;
        const MCP_CONNECT_TIMEOUT_MS: u64 = 10_000;
        const MCP_TOOL_DISCOVERY_TIMEOUT_MS: u64 = 30_000;
        const MCP_CALL_TIMEOUT_MS: u64 = 100_000;

        assert_eq!(
            desktop_dispatch_timeout_ms(None),
            DESKTOP_TOOL_DISPATCH_TIMEOUT_MS
        );
        assert!(desktop_dispatch_timeout_ms(None) > PLUGIN_TOOL_TIMEOUT_MS);
        assert!(
            desktop_dispatch_timeout_ms(None)
                > MCP_CONNECT_TIMEOUT_MS + MCP_TOOL_DISCOVERY_TIMEOUT_MS + MCP_CALL_TIMEOUT_MS
        );
        assert_eq!(desktop_dispatch_timeout_ms(Some(5_000)), 5_000);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 1)]
    async fn glob_traversal_does_not_occupy_the_async_worker() {
        let dir = tempfile::tempdir().unwrap();
        for directory in 0..60 {
            let path = dir.path().join(format!("dir-{directory}"));
            std::fs::create_dir(&path).unwrap();
            for file in 0..100 {
                std::fs::File::create(path.join(format!("file-{file}.txt"))).unwrap();
            }
        }

        let root = dir.path().to_path_buf();
        let glob = tokio::spawn(async move {
            execute_tool(
                Some(&root),
                None,
                "Glob",
                &serde_json::json!({ "pattern": "**/*.zzz" }),
                30_000,
            )
            .await
        });
        // With one worker, the probe can only be polled during the Glob while
        // the Glob task is parked at an await. An inline synchronous traversal
        // never yields, so the probe cannot complete until the traversal ends.
        let probe = tokio::spawn(async {
            tokio::task::yield_now().await;
        });
        probe.await.unwrap();
        assert!(
            !glob.is_finished(),
            "probe could only run after Glob finished: the Glob body blocked the only async worker (#1071)"
        );

        let result = glob.await.unwrap();
        assert!(result.ok, "glob failed: {:?}", result.content);
        assert_eq!(result.content["count"].as_u64(), Some(0));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn grep_preserves_posix_literal_backslashes_in_workspace_paths() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("src")).unwrap();
        let file = dir.path().join("src").join(r"util\test.ts");
        std::fs::write(&file, "const needle = 1;\n").unwrap();

        let result = execute_tool(
            Some(dir.path()),
            None,
            "Grep",
            &serde_json::json!({ "pattern": "needle" }),
            5_000,
        )
        .await;
        assert!(result.ok, "grep failed: {:?}", result.content);
        assert_eq!(
            result.content["matches"][0]["path"].as_str(),
            Some(r"src/util\test.ts")
        );
        assert_eq!(
            result.content["tags"][r"src/util\test.ts"]
                .as_str()
                .map(str::len),
            Some(4)
        );

        let read = execute_tool(
            Some(dir.path()),
            None,
            "Read",
            &serde_json::json!({ "path": r"src/util\test.ts" }),
            5_000,
        )
        .await;
        assert!(read.ok, "read failed: {:?}", read.content);
        assert_eq!(read.content["path"].as_str(), Some(r"src/util\test.ts"));
    }

    #[test]
    fn bash_timeout_defaults_at_the_tool_boundary() {
        assert_eq!(
            effective_timeout_ms("Bash", None),
            Some(DEFAULT_BASH_TIMEOUT_MS)
        );
        assert_eq!(
            effective_timeout_ms("Bash", Some(MIN_BASH_TIMEOUT_MS)),
            Some(MIN_BASH_TIMEOUT_MS)
        );
        assert_eq!(effective_timeout_ms("Read", None), None);
    }

    #[test]
    fn bash_timeout_accepts_one_through_six_hour_bound() {
        assert!(validate_bash_timeout_ms(MIN_BASH_TIMEOUT_MS).is_ok());
        assert!(validate_bash_timeout_ms(MAX_BASH_TIMEOUT_MS).is_ok());
        assert!(validate_bash_timeout_ms(MIN_BASH_TIMEOUT_MS - 1).is_err());
        assert!(validate_bash_timeout_ms(MAX_BASH_TIMEOUT_MS + 1).is_err());
    }

    #[test]
    fn runner_config_frame_validation_rejects_malformed_payloads() {
        let config = ToolRunnerStartConfig {
            program: PathBuf::from("resolved-shell"),
            args: vec!["-c".into(), "printf test".into()],
            workspace: PathBuf::from("workspace"),
            scratch_dir: None,
            env_path: None,
            extra_env: Vec::new(),
        };
        let frame = encode_runner_config(&config).unwrap();
        assert_eq!(decode_runner_config(&frame).unwrap().args, config.args);

        let mut wrong_length = frame.clone();
        wrong_length[0] = wrong_length[0].saturating_add(1);
        assert!(decode_runner_config(&wrong_length).is_err());

        let mut invalid_json = (8u32).to_le_bytes().to_vec();
        invalid_json.extend_from_slice(b"not-json");
        assert!(decode_runner_config(&invalid_json).is_err());

        let nul_config = ToolRunnerStartConfig {
            program: PathBuf::from("resolved-shell"),
            args: vec!["bad\0arg".into()],
            workspace: PathBuf::from("workspace"),
            scratch_dir: None,
            env_path: None,
            extra_env: Vec::new(),
        };
        assert!(encode_runner_config(&nul_config).is_err());
    }

    #[test]
    fn windows_tool_runner_flags_follow_the_host_job_capability() {
        assert_eq!(
            windows_tool_runner_creation_flags(true),
            WINDOWS_CREATE_NO_WINDOW | WINDOWS_CREATE_BREAKAWAY_FROM_JOB,
        );
        // A job that withholds JOB_OBJECT_LIMIT_BREAKAWAY_OK rejects the
        // breakaway outright, so the flag must not be requested there.
        assert_eq!(
            windows_tool_runner_creation_flags(false),
            WINDOWS_CREATE_NO_WINDOW,
        );
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn windows_bash_termination_does_not_reach_the_host_job() {
        // Whatever job the harness runs in, stopping a Bash command must stay
        // inside the job host-core created for it: a sibling in the harness job
        // must outlive the termination. That is the #1642 contract, where runner
        // cleanup took the Desktop tree with it. Under `cargo test` the harness
        // job withholds JOB_OBJECT_LIMIT_BREAKAWAY_OK, so this also covers the
        // fallback where the runner cannot leave that job.
        use std::os::windows::process::CommandExt;

        let mut sibling = std::process::Command::new("cmd")
            .args(["/c", "ping -n 60 127.0.0.1 >NUL"])
            .creation_flags(WINDOWS_CREATE_NO_WINDOW)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("host-job sibling must start");

        let dir = tempfile::tempdir().unwrap();
        let dialect = shell::catalog(None)
            .effective
            .and_then(|shell| shell::dialect_for_id(&shell.id))
            .unwrap_or("posix");
        let command = match dialect {
            "powershell" => "Start-Sleep -Seconds 30",
            "cmd" => "ping -n 31 127.0.0.1 >NUL",
            _ => "sleep 30",
        };
        let result = execute_tool(
            Some(dir.path()),
            None,
            "Bash",
            &serde_json::json!({ "command": command }),
            1_000,
        )
        .await;
        // Without a real termination the sibling check below would be vacuous.
        assert_eq!(
            result.error_code.as_deref(),
            Some("TOOL_TIMEOUT"),
            "a command in a job without breakaway must still run: {:?}",
            result.content,
        );

        tokio::time::sleep(Duration::from_millis(500)).await;
        assert!(
            sibling.try_wait().unwrap().is_none(),
            "stopping a Bash command must not terminate the host's job",
        );
        let _ = sibling.kill();
        let _ = sibling.wait();
    }

    #[tokio::test]
    async fn bash_large_output_does_not_deadlock() {
        // >64KB (OS pipe buffer) must not deadlock the child; reader tasks
        // drain concurrently with wait(). Single line under BUDGET_SHELL so
        // full drainage is observable in the returned stdout.
        let dir = tempfile::tempdir().unwrap();
        #[cfg(windows)]
        let command = "[Console]::Out.Write('a' * 80000)";
        #[cfg(not(windows))]
        let command = "head -c 80000 /dev/zero | tr '\\0' 'a'";
        let result = execute_tool(
            Some(dir.path()),
            None,
            "Bash",
            &serde_json::json!({ "command": command }),
            15_000,
        )
        .await;
        assert!(result.ok, "bash tool failed: {:?}", result.content);
        let stdout = result.content["stdout"].as_str().unwrap_or_default();
        assert_eq!(stdout.len(), 80_000, "stdout fully drained");
        assert_eq!(result.content["truncated"].as_bool(), Some(false));
    }

    #[tokio::test]
    async fn bash_nonzero_exit_preserves_output_and_marks_failure() {
        let dir = tempfile::tempdir().unwrap();
        #[cfg(windows)]
        let command = "[Console]::Error.Write('diagnostic'); exit 7";
        #[cfg(not(windows))]
        let command = "printf 'diagnostic' >&2; exit 7";
        let result = execute_tool(
            Some(dir.path()),
            None,
            "Bash",
            &serde_json::json!({ "command": command }),
            15_000,
        )
        .await;

        assert!(!result.ok);
        assert_eq!(result.is_error, Some(true));
        assert_eq!(result.error_code.as_deref(), Some("TOOL_FAILED"));
        assert_eq!(result.content["exitCode"].as_i64(), Some(7));
        assert_eq!(result.content["stderr"].as_str(), Some("diagnostic"));
    }

    #[tokio::test]
    async fn bash_normal_exit_returns_the_command_result() {
        // The user-facing normal-return path the review asked to cover: a
        // foreground Bash command that exits 0 comes back as a successful
        // result. The release-failure handling on this path (tracing::warn,
        // c38a1999) must not change what the user sees for a normal command.
        let dir = tempfile::tempdir().unwrap();
        #[cfg(windows)]
        let command = "Write-Output foreground-ok";
        #[cfg(not(windows))]
        let command = "echo foreground-ok";
        let result = execute_tool(
            Some(dir.path()),
            None,
            "Bash",
            &serde_json::json!({ "command": command }),
            15_000,
        )
        .await;

        assert!(result.ok, "bash failed: {:?}", result.content);
        assert_eq!(result.is_error, None);
        assert_eq!(result.error_code, None);
        assert_eq!(result.content["exitCode"].as_i64(), Some(0));
        assert_eq!(result.content["stdout"].as_str(), Some("foreground-ok\n"));
    }

    #[tokio::test]
    async fn bash_over_budget_output_spills_to_scratch() {
        let ws = tempfile::tempdir().unwrap();
        let data = tempfile::tempdir().unwrap();
        let scratch = data.path().join("scratch/session-spill");
        let lines = BUDGET_SHELL.max_lines + 500;
        #[cfg(windows)]
        let command = format!("1..{lines} | ForEach-Object {{ [Console]::Out.WriteLine($_) }}");
        #[cfg(not(windows))]
        let command = format!("seq 1 {lines}");
        let result = execute_tool(
            Some(ws.path()),
            Some(&scratch),
            "Bash",
            &serde_json::json!({ "command": command }),
            30_000,
        )
        .await;
        assert!(result.ok, "bash tool failed: {:?}", result.content);
        assert_eq!(result.content["truncated"].as_bool(), Some(true));
        let stdout = result.content["stdout"].as_str().unwrap();
        assert_eq!(
            stdout.lines().take(2).collect::<Vec<_>>(),
            ["1", "2"],
            "head retained"
        );
        assert!(stdout.contains("[truncated:"), "marker present");

        // The marker names a spill file that holds the whole output.
        let spill_dir = scratch.join("tool-output");
        let spilled: Vec<_> = std::fs::read_dir(&spill_dir).unwrap().flatten().collect();
        assert_eq!(spilled.len(), 1, "one spill file per truncated stream");
        let spill_path = spilled[0].path();
        assert!(
            stdout.contains(&spill_path.display().to_string()),
            "marker points at the spill file: {stdout:?}"
        );
        let full = std::fs::read_to_string(&spill_path).unwrap();
        assert_eq!(full.lines().count(), lines, "spill kept every line");
    }

    #[tokio::test]
    async fn bash_stderr_keeps_the_tail() {
        // A failing command's actionable message is its last line.
        let ws = tempfile::tempdir().unwrap();
        let lines = BUDGET_SHELL_ERR.max_lines + 200;
        #[cfg(windows)]
        let command = format!(
            "1..{lines} | ForEach-Object {{ [Console]::Error.WriteLine($_) }}; [Console]::Error.WriteLine('error: the real problem'); exit 2"
        );
        #[cfg(not(windows))]
        let command = format!("seq 1 {lines} >&2; printf 'error: the real problem\\n' >&2; exit 2");
        let result = execute_tool(
            Some(ws.path()),
            None,
            "Bash",
            &serde_json::json!({ "command": command }),
            30_000,
        )
        .await;
        assert!(!result.ok);
        assert_eq!(result.content["exitCode"].as_i64(), Some(2));
        assert_eq!(result.content["truncated"].as_bool(), Some(true));
        let stderr = result.content["stderr"].as_str().unwrap();
        assert!(
            stderr.trim_end().ends_with("error: the real problem"),
            "tail retained: {:?}",
            &stderr[stderr.len().saturating_sub(120)..]
        );
        assert!(stderr.starts_with("[truncated:"), "marker leads a tail cut");
    }

    #[test]
    fn single_oversized_line_keeps_a_prefix() {
        // Minified bundles are one enormous line: keeping nothing would be
        // worse than keeping a clipped prefix.
        let text = "x".repeat(BUDGET_SEARCH.max_bytes * 2);
        let (out, truncated) = truncate_with_spill(&text, BUDGET_SEARCH, None, "test");
        assert!(truncated);
        assert!(out.starts_with(&"x".repeat(1000)));
        assert!(out.contains("no complete line fits"));
        assert!(out.len() < BUDGET_SEARCH.max_bytes + 512);
    }

    #[tokio::test]
    async fn read_paginates_instead_of_refusing_large_files() {
        let dir = tempfile::tempdir().unwrap();
        let big = dir.path().join("big.txt");
        // Comfortably past the 512KB the old implementation refused outright.
        let body: String = (1..=70_000).map(|n| format!("line {n}\n")).collect();
        assert!(body.len() > 512 * 1024);
        std::fs::write(&big, &body).unwrap();

        let first = execute_tool(
            Some(dir.path()),
            None,
            "Read",
            &serde_json::json!({ "path": "big.txt" }),
            5_000,
        )
        .await;
        assert!(first.ok, "read failed: {:?}", first.content);
        assert_eq!(
            first.content["lineCount"].as_u64(),
            Some(DEFAULT_READ_LINES as u64)
        );
        assert_eq!(first.content["totalLines"].as_u64(), Some(70_000));
        let content = first.content["content"].as_str().unwrap();
        assert!(content.starts_with("[big.txt#"), "{content}");
        assert_eq!(first.content["tag"].as_str().unwrap().len(), 4);
        let plain = plain_read(content);
        assert!(plain.starts_with("line 1\nline 2\n"));
        assert!(plain.ends_with(&format!("line {DEFAULT_READ_LINES}")));
        assert!(content.len() <= BUDGET_SEARCH.max_bytes);
        assert_eq!(
            first.content["truncated"].as_bool(),
            Some(false),
            "a full default window is pagination, not truncation: {:?}",
            first.content["notice"]
        );
        let notice = first.content["notice"].as_str().unwrap();
        assert!(notice.contains("70000 lines total"));
        assert!(notice.contains(&format!("next offset is {DEFAULT_READ_LINES}")));

        let tail = execute_tool(
            Some(dir.path()),
            None,
            "Read",
            &serde_json::json!({ "path": "big.txt", "offset": 69_998, "limit": 10 }),
            5_000,
        )
        .await;
        assert!(tail.ok, "read failed: {:?}", tail.content);
        assert_eq!(
            plain_read(tail.content["content"].as_str().unwrap()),
            "line 69999\nline 70000"
        );
        assert_eq!(tail.content["totalLines"].as_u64(), Some(70_000));
        assert!(tail.content["notice"]
            .as_str()
            .unwrap()
            .contains("end of file"));
    }

    #[tokio::test]
    async fn read_clips_overlong_lines() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join("bundle.min.js"),
            format!("{}\nshort\n", "a".repeat(MAX_LINE_CHARS * 3)),
        )
        .unwrap();
        let result = execute_tool(
            Some(dir.path()),
            None,
            "Read",
            &serde_json::json!({ "path": "bundle.min.js" }),
            5_000,
        )
        .await;
        assert!(result.ok, "read failed: {:?}", result.content);
        let content = result.content["content"].as_str().unwrap();
        let plain = plain_read(content);
        let first_line = plain.lines().next().unwrap();
        assert_eq!(first_line.chars().count(), MAX_LINE_CHARS);
        assert!(plain.ends_with("\nshort"), "later lines survive: {plain:?}");
        assert!(result.content["notice"]
            .as_str()
            .unwrap()
            .contains(&format!("longer than {MAX_LINE_CHARS} characters")));
        assert_eq!(result.content["truncated"].as_bool(), Some(true));
    }

    #[tokio::test]
    async fn read_does_not_mark_a_filled_window_truncated() {
        let dir = tempfile::tempdir().unwrap();
        let body: String = (1..=120).map(|n| format!("line {n}\n")).collect();
        std::fs::write(dir.path().join("notes.txt"), &body).unwrap();

        let window = execute_tool(
            Some(dir.path()),
            None,
            "Read",
            &serde_json::json!({ "path": "notes.txt", "offset": 10, "limit": 20 }),
            5_000,
        )
        .await;
        assert!(window.ok, "read failed: {:?}", window.content);
        assert_eq!(window.content["lineCount"].as_u64(), Some(20));
        assert_eq!(window.content["totalLines"].as_u64(), Some(120));
        assert_eq!(window.content["truncated"].as_bool(), Some(false));
        let window_lines: Vec<&str> = window.content["content"]
            .as_str()
            .unwrap()
            .lines()
            .collect();
        assert!(window_lines[0].starts_with("[notes.txt#"));
        assert_eq!(window_lines[1], "11:line 11");
        let notice = window.content["notice"].as_str().unwrap();
        assert!(notice.contains("next offset is 30"), "{notice}");
        assert!(!notice.contains("use Grep"), "{notice}");

        let whole = execute_tool(
            Some(dir.path()),
            None,
            "Read",
            &serde_json::json!({ "path": "notes.txt" }),
            5_000,
        )
        .await;
        assert!(whole.ok, "read failed: {:?}", whole.content);
        assert_eq!(whole.content["lineCount"].as_u64(), Some(120));
        assert_eq!(whole.content["truncated"].as_bool(), Some(false));
        assert!(whole.content["notice"]
            .as_str()
            .unwrap()
            .contains("end of file"));
    }

    #[tokio::test]
    async fn read_rejects_binary_content() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("blob.dat"), b"\x00\x01\x02binary").unwrap();
        std::fs::write(dir.path().join("blob"), b"text\x00\x00\x00\x01\x02\x03").unwrap();
        for name in ["blob.dat", "blob"] {
            let result = execute_tool(
                Some(dir.path()),
                None,
                "Read",
                &serde_json::json!({ "path": name }),
                5_000,
            )
            .await;
            assert!(!result.ok, "{name} should be refused");
            assert_eq!(
                result.error_code.as_deref(),
                Some("TOOL_BINARY_CONTENT"),
                "{name}"
            );
        }
    }

    #[tokio::test]
    async fn read_powershell_utf16le_log() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("build.log");
        let mut log = vec![0xff, 0xfe];
        log.extend(
            "build passed\r\nnext line\r\n"
                .encode_utf16()
                .flat_map(u16::to_le_bytes),
        );
        std::fs::write(&path, log).unwrap();

        let result = execute_tool(
            Some(dir.path()),
            None,
            "Read",
            &serde_json::json!({ "path": "build.log" }),
            5_000,
        )
        .await;
        assert!(
            result.ok,
            "UTF-16LE log should be readable: {:?}",
            result.content
        );
        assert!(result.content["content"]
            .as_str()
            .unwrap()
            .contains("build passed"));
        assert!(result.content["content"]
            .as_str()
            .unwrap()
            .contains("2:next line"));

        let tag = result.content["tag"].as_str().unwrap();
        let edit = execute_tool(
            Some(dir.path()),
            None,
            "Edit",
            &serde_json::json!({
                "path": "build.log",
                "tag": tag,
                "ops": "PUT 2.=2:\n+final line\n"
            }),
            5_000,
        )
        .await;
        assert!(edit.ok, "UTF-16LE edit failed: {:?}", edit.content);
        let written = std::fs::read(path).unwrap();
        let mut expected = vec![0xff, 0xfe];
        expected.extend(
            "build passed\r\nfinal line\r\n"
                .encode_utf16()
                .flat_map(u16::to_le_bytes),
        );
        assert_eq!(written, expected);
        assert_eq!(
            hashline::normalize_file(&written).text,
            "build passed\nfinal line\n"
        );
    }

    #[tokio::test]
    async fn read_and_edit_utf16be_chinese_text() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("status.log");
        let mut log = vec![0xfe, 0xff];
        log.extend("开始\n完成\n".encode_utf16().flat_map(u16::to_be_bytes));
        std::fs::write(&path, log).unwrap();

        let read = execute_tool(
            Some(dir.path()),
            None,
            "Read",
            &serde_json::json!({ "path": "status.log" }),
            5_000,
        )
        .await;
        assert!(read.ok, "UTF-16BE Read failed: {:?}", read.content);
        let content = read.content["content"].as_str().unwrap();
        assert!(content.contains("1:开始"));
        assert!(content.contains("2:完成"));

        let edit = execute_tool(
            Some(dir.path()),
            None,
            "Edit",
            &serde_json::json!({
                "path": "status.log",
                "tag": read.content["tag"],
                "ops": "PUT 2.=2:\n+已完成\n"
            }),
            5_000,
        )
        .await;
        assert!(edit.ok, "UTF-16BE Edit failed: {:?}", edit.content);
        let written = std::fs::read(path).unwrap();
        let mut expected = vec![0xfe, 0xff];
        expected.extend("开始\n已完成\n".encode_utf16().flat_map(u16::to_be_bytes));
        assert_eq!(written, expected);
        assert_eq!(hashline::normalize_file(&written).text, "开始\n已完成\n");
    }

    #[tokio::test]
    async fn read_returns_image_blocks_for_image_files() {
        // Minimal real signatures so the sniffing branch is exercised.
        let png = b"\x89PNG\r\n\x1a\nfake-png-body";
        let jpeg = b"\xff\xd8\xff\xe0fake-jpeg-body";
        let gif = b"GIF89a\x01\x00\x01\x00fake-gif-body";
        let webp = b"RIFF\x00\x00\x00\x00WEBPVP8 fake-webp-body";
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("a.png"), png).unwrap();
        std::fs::write(dir.path().join("b.jpeg"), jpeg).unwrap();
        std::fs::write(dir.path().join("c.gif"), gif).unwrap();
        std::fs::write(dir.path().join("d.webp"), webp).unwrap();

        let result = execute_tool(
            Some(dir.path()),
            None,
            "Read",
            &serde_json::json!({ "path": "a.png" }),
            5_000,
        )
        .await;
        assert!(
            result.ok,
            "png should read as an image block: {:?}",
            result.error_code
        );
        let content = result.content.as_object().expect("object result");
        let images = content["images"].as_array().expect("images array");
        assert_eq!(images.len(), 1);
        assert_eq!(images[0]["mimeType"], "image/png");
        use base64::Engine as _;
        assert_eq!(
            base64::engine::general_purpose::STANDARD
                .decode(images[0]["data"].as_str().unwrap())
                .unwrap(),
            png
        );
        assert!(content["text"].as_str().unwrap().contains("a.png"));

        for name in ["b.jpeg", "c.gif", "d.webp"] {
            let result = execute_tool(
                Some(dir.path()),
                None,
                "Read",
                &serde_json::json!({ "path": name }),
                5_000,
            )
            .await;
            assert!(result.ok, "{name} should read as an image block");
        }
    }

    #[tokio::test]
    async fn read_refuses_image_extension_with_non_image_bytes() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("fake.png"), b"plain text, not a png").unwrap();
        let result = execute_tool(
            Some(dir.path()),
            None,
            "Read",
            &serde_json::json!({ "path": "fake.png" }),
            5_000,
        )
        .await;
        assert!(!result.ok);
        assert_eq!(result.error_code.as_deref(), Some("TOOL_BINARY_CONTENT"));
    }

    #[tokio::test]
    async fn read_refuses_oversized_images() {
        let dir = tempfile::tempdir().unwrap();
        let mut big = vec![0u8; 10_000_001];
        big[..8].copy_from_slice(b"\x89PNG\r\n\x1a\n");
        let path = dir.path().join("big.png");
        std::fs::write(&path, &big).unwrap();
        let result = execute_tool(
            Some(dir.path()),
            None,
            "Read",
            &serde_json::json!({ "path": "big.png" }),
            5_000,
        )
        .await;
        assert!(!result.ok);
        assert_eq!(result.error_code.as_deref(), Some("TOOL_FAILED"));

        // Simulate the file growing after metadata was checked: the bounded
        // read must still reject it without trusting the stale size argument.
        let error = read_image_block(&path, "big.png", 1, "image/png").unwrap_err();
        assert_eq!(error.0, "TOOL_FAILED");
    }

    #[tokio::test]
    async fn read_refuses_images_past_the_pixel_limit() {
        // A small, valid PNG header for a 780 x 14182 full-page screenshot.
        let mut tall = b"\x89PNG\r\n\x1a\n\x00\x00\x00\x0dIHDR".to_vec();
        tall.extend(780u32.to_be_bytes());
        tall.extend(14182u32.to_be_bytes());
        tall.extend([8, 2, 0, 0, 0]);
        let mut wide = tall.clone();
        wide[16..24].copy_from_slice(&[0, 0, 0x1f, 0x40, 0, 0, 0x03, 0x0c]);
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("page.png"), &tall).unwrap();
        std::fs::write(dir.path().join("edge.png"), &wide).unwrap();

        let result = execute_tool(
            Some(dir.path()),
            None,
            "Read",
            &serde_json::json!({ "path": "page.png" }),
            5_000,
        )
        .await;
        assert!(!result.ok);
        assert_eq!(result.error_code.as_deref(), Some("TOOL_FAILED"));
        assert!(result.content.to_string().contains("780x14182 px"));

        // Exactly at the limit is still inlined.
        let result = execute_tool(
            Some(dir.path()),
            None,
            "Read",
            &serde_json::json!({ "path": "edge.png" }),
            5_000,
        )
        .await;
        assert!(result.ok, "8000 x 780 should inline: {}", result.content);
    }

    #[tokio::test]
    async fn security_denylist_blocks_read_write_edit_and_hides_search_results() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join(".env"), "SECRET_TOKEN=needle\n").unwrap();
        std::fs::write(dir.path().join(".env.example"), "SECRET_TOKEN=needle\n").unwrap();
        std::fs::write(dir.path().join("server.pem"), "needle\n").unwrap();
        std::fs::write(dir.path().join(".npmrc"), "//registry/:_authToken=needle\n").unwrap();
        std::fs::write(
            dir.path().join(".git-credentials"),
            "https://user:needle@example.com\n",
        )
        .unwrap();
        std::fs::create_dir_all(dir.path().join(".aws")).unwrap();
        std::fs::write(
            dir.path().join(".aws/credentials"),
            "[default]\naws_secret_access_key=needle\n",
        )
        .unwrap();
        std::fs::write(dir.path().join("notes.txt"), "needle\n").unwrap();

        let read = execute_tool(
            Some(dir.path()),
            None,
            "Read",
            &serde_json::json!({ "path": ".env" }),
            5_000,
        )
        .await;
        assert!(!read.ok);
        assert_eq!(read.error_code.as_deref(), Some("WORKSPACE_PATH_DENIED"));

        // An explicit outside-path grant does not lift the denylist either.
        let external = execute_tool_with_path_access(
            Some(dir.path()),
            None,
            "Read",
            &serde_json::json!({ "path": ".env" }),
            ToolExecutionOptions {
                timeout_ms: Some(5_000),
                bash_options: None,
                allow_external_paths: true,
                hashline: None,
                visualization_root: None,
                write_scope: None,
            },
        )
        .await;
        assert_eq!(
            external.error_code.as_deref(),
            Some("WORKSPACE_PATH_DENIED")
        );

        let npmrc = execute_tool(
            Some(dir.path()),
            None,
            "Read",
            &serde_json::json!({ "path": ".npmrc" }),
            5_000,
        )
        .await;
        assert!(!npmrc.ok);
        assert_eq!(npmrc.error_code.as_deref(), Some("WORKSPACE_PATH_DENIED"));

        let git_credentials = execute_tool(
            Some(dir.path()),
            None,
            "Read",
            &serde_json::json!({ "path": ".git-credentials" }),
            5_000,
        )
        .await;
        assert!(!git_credentials.ok);
        assert_eq!(
            git_credentials.error_code.as_deref(),
            Some("WORKSPACE_PATH_DENIED")
        );

        let aws_credentials = execute_tool(
            Some(dir.path()),
            None,
            "Read",
            &serde_json::json!({ "path": ".aws/credentials" }),
            5_000,
        )
        .await;
        assert!(!aws_credentials.ok);
        assert_eq!(
            aws_credentials.error_code.as_deref(),
            Some("WORKSPACE_PATH_DENIED")
        );

        let example = execute_tool(
            Some(dir.path()),
            None,
            "Read",
            &serde_json::json!({ "path": ".env.example" }),
            5_000,
        )
        .await;
        assert!(example.ok, "templates stay readable: {:?}", example.content);

        let write = execute_tool(
            Some(dir.path()),
            None,
            "Write",
            &serde_json::json!({ "path": "keys/id_rsa", "content": "x" }),
            5_000,
        )
        .await;
        assert_eq!(write.error_code.as_deref(), Some("WORKSPACE_PATH_DENIED"));
        assert!(!dir.path().join("keys/id_rsa").exists());

        let grep = execute_tool(
            Some(dir.path()),
            None,
            "Grep",
            &serde_json::json!({ "pattern": "needle" }),
            5_000,
        )
        .await;
        let shown = grep.content.to_string();
        assert!(shown.contains("notes.txt"), "{shown}");
        assert!(shown.contains(".env.example"), "{shown}");
        assert!(!shown.contains("\".env\""), "{shown}");
        assert!(!shown.contains("server.pem"), "{shown}");
        assert!(!shown.contains(".npmrc"), "{shown}");
        assert!(!shown.contains(".git-credentials"), "{shown}");
        assert!(!shown.contains(".aws"), "{shown}");

        let glob = execute_tool(
            Some(dir.path()),
            None,
            "Glob",
            &serde_json::json!({ "pattern": "**/*" }),
            5_000,
        )
        .await;
        let shown = glob.content.to_string();
        assert!(shown.contains("notes.txt"), "{shown}");
        assert!(!shown.contains("server.pem"), "{shown}");
        assert!(!shown.contains("\".env\""), "{shown}");
        assert!(!shown.contains(".npmrc"), "{shown}");
        assert!(!shown.contains(".git-credentials"), "{shown}");
        assert!(!shown.contains(".aws"), "{shown}");
    }

    #[tokio::test]
    async fn default_ignores_and_workspace_ignore_file_hide_unscoped_walks_only() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("node_modules/pkg")).unwrap();
        std::fs::write(dir.path().join("node_modules/pkg/index.js"), "needle\n").unwrap();
        std::fs::create_dir_all(dir.path().join("generated")).unwrap();
        std::fs::write(dir.path().join("generated/out.txt"), "needle\n").unwrap();
        std::fs::write(dir.path().join("debug.log"), "needle\n").unwrap();
        std::fs::write(dir.path().join("src.txt"), "needle\n").unwrap();
        std::fs::write(dir.path().join(".pi-desktopignore"), "generated/\n").unwrap();

        let unscoped = execute_tool(
            Some(dir.path()),
            None,
            "Grep",
            &serde_json::json!({ "pattern": "needle", "outputMode": "filesWithMatches" }),
            5_000,
        )
        .await;
        let shown = unscoped.content.to_string();
        assert!(shown.contains("src.txt"), "{shown}");
        assert!(
            !shown.contains("node_modules"),
            "app defaults hide dependency trees: {shown}"
        );
        assert!(
            !shown.contains("generated"),
            ".pi-desktopignore is honored: {shown}"
        );
        assert!(
            !shown.contains("debug.log"),
            "*.log is an app default: {shown}"
        );

        for path in ["node_modules/pkg", "generated"] {
            let scoped = execute_tool(
                Some(dir.path()),
                None,
                "Grep",
                &serde_json::json!({ "pattern": "needle", "path": path }),
                5_000,
            )
            .await;
            assert_eq!(
                scoped.content["count"].as_u64(),
                Some(1),
                "an explicit path opts back in for {path}: {:?}",
                scoped.content
            );
        }
    }

    #[tokio::test]
    async fn read_rejects_directories_as_invalid_arguments_with_glob_guidance() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("src/nested")).unwrap();

        let result = execute_tool(
            Some(dir.path()),
            None,
            "Read",
            &serde_json::json!({ "path": "src" }),
            5_000,
        )
        .await;

        assert!(!result.ok);
        assert_eq!(result.error_code.as_deref(), Some("INVALID_ARGUMENT"));
        let error = result.content["error"].as_str().unwrap_or_default();
        assert!(error.contains("Read requires a file"));
        assert!(error.contains("use Glob"));
        assert!(error.contains("pattern=\"**/*\""));
        assert_eq!(result.content["suggestedTool"].as_str(), Some("Glob"));
        assert_eq!(
            result.content["suggestedArgs"]["path"].as_str(),
            Some("src")
        );
        assert_eq!(
            result.content["suggestedArgs"]["pattern"].as_str(),
            Some("**/*")
        );
    }

    #[tokio::test]
    async fn approved_external_paths_work_for_read_and_search_tools() {
        let workspace = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(outside.path().join("src")).unwrap();
        let file = outside.path().join("src/outside.rs");
        std::fs::write(&file, "const needle = 1;\n").unwrap();
        let canonical_file = simple_canonicalize(&file).unwrap();

        let read = execute_tool_with_path_access(
            Some(workspace.path()),
            None,
            "Read",
            &serde_json::json!({ "path": file.to_str().unwrap() }),
            ToolExecutionOptions {
                timeout_ms: None,
                bash_options: None,
                allow_external_paths: true,
                hashline: None,
                visualization_root: None,
                write_scope: None,
            },
        )
        .await;
        assert!(read.ok, "external read failed: {:?}", read.content);
        assert_eq!(read.content["root"].as_str(), Some("external"));
        assert_eq!(
            plain_read(read.content["content"].as_str().unwrap()),
            "const needle = 1;"
        );

        let grep = execute_tool_with_path_access(
            Some(workspace.path()),
            None,
            "Grep",
            &serde_json::json!({
                "pattern": "needle",
                "path": outside.path().to_str().unwrap(),
            }),
            ToolExecutionOptions {
                timeout_ms: None,
                bash_options: None,
                allow_external_paths: true,
                hashline: None,
                visualization_root: None,
                write_scope: None,
            },
        )
        .await;
        assert!(grep.ok, "external grep failed: {:?}", grep.content);
        assert_eq!(grep.content["count"].as_u64(), Some(1));
        assert_eq!(
            grep.content["matches"][0]["path"].as_str(),
            Some(canonical_file.to_str().unwrap())
        );

        let exact_grep = execute_tool_with_path_access(
            Some(workspace.path()),
            None,
            "Grep",
            &serde_json::json!({
                "pattern": "needle",
                "path": file.to_str().unwrap(),
            }),
            ToolExecutionOptions {
                timeout_ms: None,
                bash_options: None,
                allow_external_paths: true,
                hashline: None,
                visualization_root: None,
                write_scope: None,
            },
        )
        .await;
        assert!(
            exact_grep.ok,
            "external exact-file grep failed: {:?}",
            exact_grep.content
        );
        assert_eq!(exact_grep.content["count"].as_u64(), Some(1));
        assert_eq!(
            exact_grep.content["matches"][0]["path"].as_str(),
            Some(canonical_file.to_str().unwrap())
        );

        let glob = execute_tool_with_path_access(
            Some(workspace.path()),
            None,
            "Glob",
            &serde_json::json!({
                "pattern": "*.rs",
                "path": outside.path().join("src").to_str().unwrap(),
            }),
            ToolExecutionOptions {
                timeout_ms: None,
                bash_options: None,
                allow_external_paths: true,
                hashline: None,
                visualization_root: None,
                write_scope: None,
            },
        )
        .await;
        assert!(glob.ok, "external glob failed: {:?}", glob.content);
        assert_eq!(glob.content["count"].as_u64(), Some(1));
        assert_eq!(
            glob.content["matches"][0].as_str(),
            Some(canonical_file.to_str().unwrap())
        );
    }

    #[tokio::test]
    async fn approved_external_paths_work_for_write_and_edit() {
        let workspace = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let file = outside.path().join("outside.txt");

        let write = execute_tool_with_path_access(
            Some(workspace.path()),
            None,
            "Write",
            &serde_json::json!({ "path": file.to_str().unwrap(), "content": "before" }),
            ToolExecutionOptions {
                timeout_ms: None,
                bash_options: None,
                allow_external_paths: true,
                hashline: None,
                visualization_root: None,
                write_scope: None,
            },
        )
        .await;
        assert!(write.ok, "external write failed: {:?}", write.content);
        assert_eq!(write.content["root"].as_str(), Some("external"));

        let tag = write.content["tag"].as_str().unwrap();
        let edit = execute_tool_with_path_access(
            Some(workspace.path()),
            None,
            "Edit",
            &serde_json::json!({
                "path": file.to_str().unwrap(),
                "tag": tag,
                "ops": "PUT 1.=1:\n+after\n",
            }),
            ToolExecutionOptions {
                timeout_ms: None,
                bash_options: None,
                allow_external_paths: true,
                hashline: None,
                visualization_root: None,
                write_scope: None,
            },
        )
        .await;
        assert!(edit.ok, "external edit failed: {:?}", edit.content);
        assert_eq!(edit.content["root"].as_str(), Some("external"));
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "after");
    }

    #[tokio::test]
    async fn grep_scopes_clips_and_bounds_results() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("src")).unwrap();
        std::fs::create_dir_all(dir.path().join("dist")).unwrap();
        std::fs::write(dir.path().join("src/a.ts"), "const needle = 1;\n").unwrap();
        std::fs::write(dir.path().join("src/b.md"), "needle in markdown\n").unwrap();
        std::fs::write(
            dir.path().join("dist/bundle.js"),
            format!("needle{}\n", "!".repeat(MAX_LINE_CHARS * 4)),
        )
        .unwrap();

        let scoped = execute_tool(
            Some(dir.path()),
            None,
            "Grep",
            &serde_json::json!({ "pattern": "needle", "path": "src", "include": "*.ts" }),
            5_000,
        )
        .await;
        assert!(scoped.ok, "grep failed: {:?}", scoped.content);
        assert_eq!(scoped.content["count"].as_u64(), Some(1));
        assert_eq!(
            scoped.content["matches"][0]["path"].as_str(),
            Some("src/a.ts")
        );

        // An overlong minified hit is clipped instead of carrying the bundle.
        let clipped = execute_tool(
            Some(dir.path()),
            None,
            "Grep",
            &serde_json::json!({ "pattern": "needle", "path": "dist" }),
            5_000,
        )
        .await;
        assert!(clipped.ok, "grep failed: {:?}", clipped.content);
        let text = clipped.content["matches"][0]["text"].as_str().unwrap();
        assert_eq!(text.chars().count(), MAX_LINE_CHARS);
        assert!(clipped.content["notice"]
            .as_str()
            .unwrap()
            .contains("were cut"));

        let files = execute_tool(
            Some(dir.path()),
            None,
            "Grep",
            &serde_json::json!({ "pattern": "needle", "outputMode": "filesWithMatches" }),
            5_000,
        )
        .await;
        assert!(files.ok, "grep failed: {:?}", files.content);
        let listed: Vec<&str> = files.content["files"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap())
            .collect();
        // `dist/` is an app-default ignore (spec 15 §4): the unscoped walk
        // lists the two source files, and the explicit `path: dist` search
        // above is how a caller opts back in.
        assert_eq!(listed.len(), 2, "every file listed once: {listed:?}");

        // Providers sometimes normalize the camel-case enum into a shell-style
        // spelling. Keep the canonical schema while accepting those harmless
        // compatibility aliases at the host boundary.
        let aliased_files = execute_tool(
            Some(dir.path()),
            None,
            "Grep",
            &serde_json::json!({
                "pattern": "needle",
                "outputMode": "files_with_matches",
            }),
            5_000,
        )
        .await;
        assert!(
            aliased_files.ok,
            "grep alias failed: {:?}",
            aliased_files.content
        );
        assert_eq!(aliased_files.content["files"].as_array().unwrap().len(), 2);

        let counts = execute_tool(
            Some(dir.path()),
            None,
            "Grep",
            &serde_json::json!({ "pattern": "needle", "path": "src", "outputMode": "count" }),
            5_000,
        )
        .await;
        assert!(counts.ok, "grep failed: {:?}", counts.content);
        assert_eq!(counts.content["count"].as_u64(), Some(2));
        assert_eq!(counts.content["counts"].as_array().unwrap().len(), 2);

        let single_file = execute_tool(
            Some(dir.path()),
            None,
            "Grep",
            &serde_json::json!({
                "pattern": "needle",
                "path": "src/a.ts",
                "include": "*.ts",
            }),
            5_000,
        )
        .await;
        assert!(
            single_file.ok,
            "single-file grep failed: {:?}",
            single_file.content
        );
        assert_eq!(single_file.content["count"].as_u64(), Some(1));
        assert_eq!(
            single_file.content["matches"][0]["path"].as_str(),
            Some("src/a.ts")
        );

        let excluded_file = execute_tool(
            Some(dir.path()),
            None,
            "Grep",
            &serde_json::json!({
                "pattern": "needle",
                "path": "src/a.ts",
                "include": "*.md",
            }),
            5_000,
        )
        .await;
        assert!(excluded_file.ok);
        assert_eq!(excluded_file.content["count"].as_u64(), Some(0));
    }

    #[tokio::test]
    async fn grep_head_limit_bounds_hits() {
        let dir = tempfile::tempdir().unwrap();
        let body: String = (0..500).map(|_| "needle\n").collect();
        std::fs::write(dir.path().join("many.txt"), body).unwrap();
        let result = execute_tool(
            Some(dir.path()),
            None,
            "Grep",
            &serde_json::json!({ "pattern": "needle", "headLimit": 5 }),
            5_000,
        )
        .await;
        assert!(result.ok, "grep failed: {:?}", result.content);
        assert_eq!(result.content["count"].as_u64(), Some(5));
        assert_eq!(result.content["truncated"].as_bool(), Some(true));
        assert!(result.content["notice"]
            .as_str()
            .unwrap()
            .contains("headLimit"));
    }

    fn write_fake_rg(dir: &std::path::Path, script: &str) -> std::path::PathBuf {
        #[cfg(windows)]
        {
            let path = dir.join("rg.cmd");
            std::fs::write(&path, script.replace('\n', "\r\n")).unwrap();
            path
        }
        #[cfg(not(windows))]
        {
            use std::os::unix::fs::PermissionsExt;
            let path = dir.join("rg");
            std::fs::write(&path, format!("#!/bin/sh\n{script}")).unwrap();
            let mut perms = std::fs::metadata(&path).unwrap().permissions();
            perms.set_mode(0o755);
            std::fs::set_permissions(&path, perms).unwrap();
            path
        }
    }

    #[tokio::test]
    async fn grep_uses_injected_rg_when_present() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("a.txt"), "needle in workspace\n").unwrap();
        let fake_dir = tempfile::tempdir().unwrap();
        let rg = write_fake_rg(
            fake_dir.path(),
            if cfg!(windows) {
                "@echo off\necho {\"type\":\"match\",\"data\":{\"path\":{\"text\":\"from-rg.txt\"},\"line_number\":1,\"lines\":{\"text\":\"hello from rg\"}}}\nexit /b 0\n"
            } else {
                "printf '%s\\n' '{\"type\":\"match\",\"data\":{\"path\":{\"text\":\"from-rg.txt\"},\"line_number\":1,\"lines\":{\"text\":\"hello from rg\"}}}'\n"
            },
        );
        let _guard = grep_rg::install_test_rg(rg);
        let result = execute_tool(
            Some(dir.path()),
            None,
            "Grep",
            &serde_json::json!({ "pattern": "needle" }),
            5_000,
        )
        .await;
        assert!(result.ok, "grep failed: {:?}", result.content);
        assert_eq!(result.content["count"].as_u64(), Some(1));
        assert_eq!(
            result.content["matches"][0]["path"].as_str(),
            Some("from-rg.txt")
        );
        assert_eq!(
            result.content["matches"][0]["text"].as_str(),
            Some("hello from rg")
        );
    }

    #[tokio::test]
    async fn grep_falls_back_when_rg_exits_with_error() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("a.txt"), "needle in workspace\n").unwrap();
        let fake_dir = tempfile::tempdir().unwrap();
        let rg = write_fake_rg(
            fake_dir.path(),
            if cfg!(windows) {
                "@echo off\nexit /b 2\n"
            } else {
                "exit 2\n"
            },
        );
        let _guard = grep_rg::install_test_rg(rg);
        let result = execute_tool(
            Some(dir.path()),
            None,
            "Grep",
            &serde_json::json!({ "pattern": "needle" }),
            5_000,
        )
        .await;
        assert!(result.ok, "grep failed: {:?}", result.content);
        assert_eq!(result.content["count"].as_u64(), Some(1));
        assert_eq!(result.content["matches"][0]["path"].as_str(), Some("a.txt"));
    }

    #[tokio::test]
    async fn grep_system_rg_honors_scoped_ignore_and_head_limit() {
        let Some(rg) = super::shell::find_user_program("rg") else {
            return;
        };
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join(".ignore"), "node_modules\n").unwrap();
        std::fs::create_dir_all(dir.path().join("node_modules/pkg")).unwrap();
        std::fs::write(
            dir.path().join("node_modules/pkg/index.js"),
            "export const needle = 1;\n",
        )
        .unwrap();
        let body: String = (0..50).map(|_| "needle\n").collect();
        std::fs::write(dir.path().join("many.txt"), body).unwrap();

        let _guard = grep_rg::install_test_rg(rg);
        let unscoped = execute_tool(
            Some(dir.path()),
            None,
            "Grep",
            &serde_json::json!({ "pattern": "needle" }),
            5_000,
        )
        .await;
        assert_eq!(
            unscoped.content["count"].as_u64(),
            Some(50),
            "ignored tree stays hidden: {:?}",
            unscoped.content
        );

        let scoped = execute_tool(
            Some(dir.path()),
            None,
            "Grep",
            &serde_json::json!({ "pattern": "needle", "path": "node_modules/pkg" }),
            5_000,
        )
        .await;
        assert_eq!(
            scoped.content["count"].as_u64(),
            Some(1),
            "named ignored tree is searchable: {:?}",
            scoped.content
        );

        let limited = execute_tool(
            Some(dir.path()),
            None,
            "Grep",
            &serde_json::json!({ "pattern": "needle", "path": "many.txt", "headLimit": 5 }),
            5_000,
        )
        .await;
        assert_eq!(limited.content["count"].as_u64(), Some(5));
        assert_eq!(limited.content["truncated"].as_bool(), Some(true));
    }

    #[tokio::test]
    async fn security_denylist_hides_credentials_on_rg_and_walker_paths() {
        // Mixed-case names prove the exclusions stay case-insensitive on the
        // real subprocess, not only in the in-process output filter.
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join(".AWS")).unwrap();
        std::fs::write(dir.path().join(".AWS/Credentials"), "needle aws\n").unwrap();
        std::fs::write(dir.path().join(".AWS/credentials.bak"), "needle backup\n").unwrap();
        std::fs::create_dir_all(dir.path().join(".KUBE")).unwrap();
        std::fs::write(dir.path().join(".KUBE/config"), "needle kube\n").unwrap();
        std::fs::write(dir.path().join(".KUBE/config.yaml"), "needle kube near\n").unwrap();
        std::fs::write(dir.path().join(".GIT-CREDENTIALS"), "needle git\n").unwrap();
        std::fs::write(dir.path().join("_NETRC"), "needle netrc\n").unwrap();
        std::fs::write(dir.path().join("notes.txt"), "needle notes\n").unwrap();

        fn match_paths(value: &serde_json::Value) -> Vec<String> {
            value["matches"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|hit| hit["path"].as_str().map(str::to_string))
                .collect()
        }

        fn assert_denylist_parity(label: &str, value: &serde_json::Value) {
            let listed = match_paths(value);
            let has = |suffix: &str| listed.iter().any(|path| path.ends_with(suffix));
            assert!(
                has("notes.txt"),
                "{label}: allowed file missing: {listed:?}"
            );
            assert!(
                has("credentials.bak"),
                "{label}: allowed near miss missing: {listed:?}"
            );
            assert!(
                has("config.yaml"),
                "{label}: allowed near miss missing: {listed:?}"
            );
            for denied in ["Credentials", "config", ".GIT-CREDENTIALS", "_NETRC"] {
                assert!(
                    !has(denied),
                    "{label}: denied {denied} leaked into results: {listed:?}"
                );
            }
        }

        async fn run(root: &Path, args: serde_json::Value) -> serde_json::Value {
            let result = execute_tool(Some(root), None, "Grep", &args, 5_000).await;
            assert!(result.ok, "grep failed: {:?}", result.content);
            result.content
        }

        async fn assert_near_miss(label: &str, root: &Path, path: &str, near: &str) {
            let result = run(
                root,
                serde_json::json!({ "pattern": "needle", "path": path }),
            )
            .await;
            let listed = match_paths(&result);
            assert_eq!(
                listed.len(),
                1,
                "{label}: named denied directory must only return the near miss: {listed:?}"
            );
            assert!(
                listed[0].ends_with(near),
                "{label}: unexpected near-miss path: {listed:?}"
            );
        }

        // In-process walker path first, while no test ripgrep is installed.
        let walker_unscoped = run(dir.path(), serde_json::json!({ "pattern": "needle" })).await;
        assert_denylist_parity("walker unscoped", &walker_unscoped);
        assert_near_miss("walker", dir.path(), ".AWS", "credentials.bak").await;
        assert_near_miss("walker", dir.path(), ".KUBE", "config.yaml").await;

        // Same searches through the real ripgrep binary.
        let Some(rg) = super::shell::find_user_program("rg") else {
            return;
        };
        let _guard = grep_rg::install_test_rg(rg);
        let rg_unscoped = run(dir.path(), serde_json::json!({ "pattern": "needle" })).await;
        assert_denylist_parity("rg unscoped", &rg_unscoped);
        assert_near_miss("rg", dir.path(), ".AWS", "credentials.bak").await;
        assert_near_miss("rg", dir.path(), ".KUBE", "config.yaml").await;
    }

    #[tokio::test]
    async fn search_reaches_explicitly_named_ignored_directories() {
        // The measured failure: the agent asked about a package under
        // node_modules, got nothing back because the workspace ignore rules
        // filtered it, and fell back to hand-rolled shell pipelines. Uses
        // `.ignore` rather than `.gitignore` because the `ignore` crate only
        // honors the latter inside a real git repo; `parents(false)` governs
        // both the same way.
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join(".ignore"), "node_modules\n").unwrap();
        std::fs::create_dir_all(dir.path().join("node_modules/pkg")).unwrap();
        std::fs::write(
            dir.path().join("node_modules/pkg/index.js"),
            "export const needle = 1;\n",
        )
        .unwrap();

        let unscoped = execute_tool(
            Some(dir.path()),
            None,
            "Grep",
            &serde_json::json!({ "pattern": "needle" }),
            5_000,
        )
        .await;
        assert_eq!(
            unscoped.content["count"].as_u64(),
            Some(0),
            "ignored by default"
        );

        let scoped = execute_tool(
            Some(dir.path()),
            None,
            "Grep",
            &serde_json::json!({ "pattern": "needle", "path": "node_modules/pkg" }),
            5_000,
        )
        .await;
        assert_eq!(
            scoped.content["count"].as_u64(),
            Some(1),
            "reachable when named"
        );

        let globbed = execute_tool(
            Some(dir.path()),
            None,
            "Glob",
            &serde_json::json!({ "pattern": "*.js", "path": "node_modules/pkg" }),
            5_000,
        )
        .await;
        assert_eq!(globbed.content["count"].as_u64(), Some(1));
        assert_eq!(
            globbed.content["matches"][0].as_str(),
            Some("node_modules/pkg/index.js")
        );
    }

    #[tokio::test]
    async fn glob_orders_by_mtime_and_bounds_entries() {
        let dir = tempfile::tempdir().unwrap();
        for name in ["old.rs", "mid.rs", "new.rs"] {
            std::fs::write(dir.path().join(name), "fn main() {}\n").unwrap();
            // Coarse filesystem mtime resolution needs a real gap.
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        let result = execute_tool(
            Some(dir.path()),
            None,
            "Glob",
            &serde_json::json!({ "pattern": "*.rs" }),
            5_000,
        )
        .await;
        assert!(result.ok, "glob failed: {:?}", result.content);
        let matches: Vec<&str> = result.content["matches"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap())
            .collect();
        assert_eq!(matches, vec!["new.rs", "mid.rs", "old.rs"]);

        let limited = execute_tool(
            Some(dir.path()),
            None,
            "Glob",
            &serde_json::json!({ "pattern": "*.rs", "limit": 1 }),
            5_000,
        )
        .await;
        assert_eq!(limited.content["count"].as_u64(), Some(1));
        assert_eq!(limited.content["truncated"].as_bool(), Some(true));

        let file_path = execute_tool(
            Some(dir.path()),
            None,
            "Glob",
            &serde_json::json!({ "pattern": "*.rs", "path": "new.rs" }),
            5_000,
        )
        .await;
        assert!(!file_path.ok);
        assert_eq!(file_path.error_code.as_deref(), Some("INVALID_ARGUMENT"));
        assert!(file_path.content["error"]
            .as_str()
            .unwrap_or_default()
            .contains("not a directory"));
    }

    #[test]
    fn tool_defs_advertise_the_scoping_parameters() {
        // The model only reaches for these instead of Bash if it can see them.
        let defs = builtin_tool_defs();
        let by_name = |name: &str| -> Value {
            defs.as_array()
                .unwrap()
                .iter()
                .find(|def| def["name"] == name)
                .unwrap()
                .clone()
        };
        let read = by_name("Read");
        assert!(read["parameters"]["properties"]["offset"].is_object());
        assert!(read["parameters"]["properties"]["limit"].is_object());
        let grep = by_name("Grep");
        for param in ["path", "include", "outputMode", "headLimit"] {
            assert!(
                grep["parameters"]["properties"][param].is_object(),
                "Grep advertises {param}"
            );
        }
        assert!(by_name("Glob")["parameters"]["properties"]["limit"].is_object());
        assert!(read["description"].as_str().unwrap().contains("2000 lines"));
        let edit = by_name("Edit");
        assert!(edit["parameters"]["properties"]["tag"].is_object());
        assert!(edit["parameters"]["properties"]["ops"].is_object());
        let description = edit["description"].as_str().unwrap();
        assert!(description.contains("`+---` writes `---` at column one"));
        assert!(description.contains("`+ ---` writes one leading space"));
        assert!(edit["description"]
            .as_str()
            .unwrap()
            .contains("PUT 48.=48:` followed by a `+replacement` row"));
        assert!(edit["description"]
            .as_str()
            .unwrap()
            .contains("PUT 48.=48` followed by `+` rows is invalid"));
        assert!(edit["description"]
            .as_str()
            .unwrap()
            .contains("Delete with `CUT`, not an empty `PUT`"));
        assert!(edit["description"]
            .as_str()
            .unwrap()
            .contains("unified-diff or Markdown wrappers"));
        assert!(edit["description"]
            .as_str()
            .unwrap()
            .contains("survivors. All line numbers"));
        assert!(edit["description"]
            .as_str()
            .unwrap()
            .contains("classify the error"));
        assert!(edit["parameters"]["required"]
            .as_array()
            .unwrap()
            .iter()
            .any(|v| v == "tag"));
        assert!(read["description"]
            .as_str()
            .unwrap()
            .contains("truncated` is true only when this window was cut"));
        assert!(read["description"]
            .as_str()
            .unwrap()
            .contains("never accepts a directory"));
        assert!(grep["parameters"]["properties"]["path"]["description"]
            .as_str()
            .unwrap()
            .contains("File or directory"));
    }

    #[tokio::test]
    async fn write_and_read_in_scratch_root() {
        let ws = tempfile::tempdir().unwrap();
        let data = tempfile::tempdir().unwrap();
        // Not created up front: execute_tool creates it lazily for Write.
        let scratch = data.path().join("scratch/session-1");
        let target = scratch.join("notes/tmp.txt");
        let write = execute_tool(
            Some(ws.path()),
            Some(&scratch),
            "Write",
            &serde_json::json!({ "path": target.to_str().unwrap(), "content": "scratch!" }),
            5_000,
        )
        .await;
        assert!(write.ok, "scratch write failed: {:?}", write.content);
        assert_eq!(write.content["root"].as_str(), Some("scratch"));
        // Workspace stayed clean.
        assert_eq!(std::fs::read_dir(ws.path()).unwrap().count(), 0);

        let read = execute_tool(
            Some(ws.path()),
            Some(&scratch),
            "Read",
            &serde_json::json!({ "path": target.to_str().unwrap() }),
            5_000,
        )
        .await;
        assert!(read.ok, "scratch read failed: {:?}", read.content);
        assert_eq!(
            plain_read(read.content["content"].as_str().unwrap()),
            "scratch!"
        );
        assert_eq!(read.content["root"].as_str(), Some("scratch"));
    }

    #[tokio::test]
    async fn workspace_write_reports_workspace_root() {
        let ws = tempfile::tempdir().unwrap();
        let scratch = tempfile::tempdir().unwrap();
        let result = execute_tool(
            Some(ws.path()),
            Some(scratch.path()),
            "Write",
            &serde_json::json!({ "path": "a.txt", "content": "hi" }),
            5_000,
        )
        .await;
        assert!(result.ok);
        assert_eq!(result.content["root"].as_str(), Some("workspace"));
        assert_eq!(result.content["path"].as_str(), Some("a.txt"));
    }

    #[tokio::test]
    async fn edit_rejects_a_stale_tag_and_applies_a_live_one() {
        let ws = tempfile::tempdir().unwrap();
        let target = ws.path().join("note.txt");
        std::fs::write(&target, "before\nafter\n").unwrap();

        let missing_tag = execute_tool(
            Some(ws.path()),
            None,
            "Edit",
            &serde_json::json!({
                "path": "note.txt",
                "ops": "PUT 1.=1:\n+BEFORE\n"
            }),
            5_000,
        )
        .await;
        assert!(!missing_tag.ok);
        assert_eq!(missing_tag.error_code.as_deref(), Some("EDIT_TAG_REQUIRED"));

        let stale = execute_tool(
            Some(ws.path()),
            None,
            "Edit",
            &serde_json::json!({
                "path": "note.txt",
                "tag": "0000",
                "ops": "PUT 1.=1:\n+BEFORE\n"
            }),
            5_000,
        )
        .await;
        assert!(!stale.ok);
        assert_eq!(stale.error_code.as_deref(), Some("EDIT_TAG_MISMATCH"));

        let read = execute_tool(
            Some(ws.path()),
            None,
            "Read",
            &serde_json::json!({ "path": "note.txt" }),
            5_000,
        )
        .await;
        let tag = read.content["tag"].as_str().unwrap();
        let ok = execute_tool(
            Some(ws.path()),
            None,
            "Edit",
            &serde_json::json!({
                "path": "note.txt",
                "tag": tag,
                "ops": "PUT 1.=1:\n+BEFORE\n"
            }),
            5_000,
        )
        .await;
        assert!(ok.ok, "live-tag edit failed: {:?}", ok.content);
        assert_eq!(std::fs::read_to_string(&target).unwrap(), "BEFORE\nafter\n");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn bash_inherits_user_login_path() {
        // D181: the Bash tool runs with the user's login-shell PATH so nvm /
        // Homebrew tools resolve; when no probe is possible it falls back to
        // the host PATH (still non-empty for the spawned bash).
        let dir = tempfile::tempdir().unwrap();
        let result = execute_tool(
            Some(dir.path()),
            None,
            "Bash",
            &serde_json::json!({ "command": "printf %s \"$PATH\"" }),
            15_000,
        )
        .await;
        assert!(result.ok, "bash failed: {:?}", result.content);
        let stdout = result.content["stdout"].as_str().unwrap_or_default();
        if let Some(user_path) = shell::user_login_path() {
            // `bash -lc` re-runs the bash profile at startup; conda/brew
            // hooks may prepend, dedupe, or reorder entries, so assert every
            // injected entry survives rather than the exact ordering.
            let injected: std::collections::HashSet<&str> = user_path.split(':').collect();
            let actual: std::collections::HashSet<&str> = stdout.split(':').collect();
            assert!(
                injected.is_subset(&actual),
                "every injected login-PATH entry is present"
            );
        } else {
            assert!(!stdout.is_empty(), "falls back to host PATH");
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn bash_exposes_scratch_dir_env() {
        let ws = tempfile::tempdir().unwrap();
        let data = tempfile::tempdir().unwrap();
        let scratch = data.path().join("scratch/session-2");
        let result = execute_tool(
            Some(ws.path()),
            Some(&scratch),
            "Bash",
            &serde_json::json!({ "command": "printf %s \"$PI_SCRATCH_DIR\"" }),
            15_000,
        )
        .await;
        assert!(result.ok, "bash failed: {:?}", result.content);
        assert_eq!(
            result.content["stdout"].as_str(),
            Some(scratch.to_str().unwrap())
        );
        assert!(scratch.is_dir(), "scratch dir created for Bash");
    }

    #[tokio::test]
    async fn bash_timeout_error_names_the_budget() {
        let dir = tempfile::tempdir().unwrap();
        let shell_id = shell::catalog(None)
            .effective
            .expect("test platform must have a command shell")
            .id;
        let dialect = shell::dialect_for_id(&shell_id).unwrap_or("posix");
        let command = match dialect {
            "powershell" => "Start-Sleep -Seconds 5",
            "cmd" => "ping -n 6 127.0.0.1 >NUL",
            _ => "sleep 5",
        };
        let result = execute_tool_with_options(
            Some(dir.path()),
            None,
            "Bash",
            &serde_json::json!({ "command": command }),
            Some(1_000),
            Some(BashExecutionOptions {
                session_id: "timeout-session".into(),
                tool_call_id: "timeout-call".into(),
                command_shell_id: shell_id,
                timeout_ms: Some(1_000),
                cancellation: None,
                output_tx: None,
                extra_env: Vec::new(),
                run_in_background: false,
                yield_after_initial_wait: false,
                continuation_turn_id: None,
                app_state: None,
            }),
        )
        .await;
        assert!(!result.ok, "expected a timeout, got: {:?}", result.content);
        assert_eq!(result.is_error, Some(true));
        assert_eq!(result.error_code.as_deref(), Some("TOOL_TIMEOUT"));
        let message = result.content["error"].as_str().unwrap_or_default();
        assert!(
            message.contains("1000ms"),
            "timeout message names the budget: {message:?}"
        );
        assert!(
            message.contains("timeoutMs"),
            "timeout message says how to extend the budget: {message:?}"
        );
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn bash_scratch_dir_env_is_posix_formatted_for_git_bash() {
        if shell::resolve_shell(shell::GIT_BASH_ID).is_err() {
            eprintln!("git-bash is not installed; skipping the posix scratch env test");
            return;
        }
        let ws = tempfile::tempdir().unwrap();
        let data = tempfile::tempdir().unwrap();
        let scratch = data.path().join("scratch").join("session-dialect");
        std::fs::create_dir_all(&scratch).unwrap();
        let result = execute_tool_with_options(
            Some(ws.path()),
            Some(&scratch),
            "Bash",
            &serde_json::json!({ "command": "printf %s \"$PI_SCRATCH_DIR\"" }),
            Some(15_000),
            Some(BashExecutionOptions {
                session_id: "dialect-session".into(),
                tool_call_id: "dialect-call".into(),
                command_shell_id: shell::GIT_BASH_ID.into(),
                timeout_ms: Some(15_000),
                cancellation: None,
                output_tx: None,
                extra_env: Vec::new(),
                run_in_background: false,
                yield_after_initial_wait: false,
                continuation_turn_id: None,
                app_state: None,
            }),
        )
        .await;
        assert!(result.ok, "bash failed: {:?}", result.content);
        let stdout = result.content["stdout"].as_str().unwrap_or_default();
        let expected = scratch.to_str().unwrap().replace('\\', "/");
        assert_eq!(
            stdout, expected,
            "PI_SCRATCH_DIR must be a path the posix shell can use directly"
        );
    }

    #[tokio::test]
    async fn bash_output_accumulator_is_bounded_and_reports_omissions() {
        let dir = tempfile::tempdir().unwrap();
        #[cfg(windows)]
        let command = "[Console]::Out.Write(('x' * 600000) -join '')";
        #[cfg(not(windows))]
        let command = "head -c 600000 /dev/zero | tr '\\0' 'x'";
        let shell_id = shell::catalog(None)
            .effective
            .expect("test platform must have a command shell")
            .id;
        let result = execute_tool_with_options(
            Some(dir.path()),
            None,
            "Bash",
            &serde_json::json!({ "command": command }),
            Some(15_000),
            Some(BashExecutionOptions {
                session_id: "bounded-session".into(),
                tool_call_id: "bounded-call".into(),
                command_shell_id: shell_id,
                timeout_ms: Some(15_000),
                cancellation: None,
                output_tx: None,
                extra_env: Vec::new(),
                run_in_background: false,
                yield_after_initial_wait: false,
                continuation_turn_id: None,
                app_state: None,
            }),
        )
        .await;
        assert!(result.ok, "bounded output failed: {:?}", result.content);
        assert_eq!(result.content["truncated"], true);
        let stdout = result.content["stdout"].as_str().unwrap_or_default();
        // Two layers bound this. The streaming capture keeps at most
        // CAPTURE_MAX_BYTES in memory, then BUDGET_SHELL bounds what reaches the
        // model. The marker the model sees is the budget layer's: 600KB arrives
        // as a single line, so head-clipping it drops the capture layer's
        // trailing note. The capture layer's own accounting is asserted directly
        // in captured_output_reports_what_it_omitted.
        assert!(
            stdout.contains("[truncated:"),
            "marker present: {:?}",
            &stdout[..stdout.len().min(200)]
        );
        assert!(
            stdout.len() < BUDGET_SHELL.max_bytes + 512,
            "budget bounds what the model sees, got {} bytes",
            stdout.len()
        );
    }

    #[test]
    fn captured_output_reports_what_it_omitted() {
        // The capture layer is what backs the spill file, so its ceiling and its
        // omission accounting are asserted here rather than through a tool call,
        // where the per-result budget would clip the evidence away.
        let mut captured = CapturedOutput::default();
        let line = "y".repeat(1023);
        let mut pushed_lines = 0_usize;
        while pushed_lines * 1024 < CAPTURE_MAX_BYTES + 64 * 1024 {
            captured.push(format!("{line}\n").as_bytes());
            pushed_lines += 1;
        }
        let (text, truncated) = captured.result();
        assert!(truncated, "capture must report hitting its ceiling");
        assert!(
            captured.omitted_bytes > 0 && captured.omitted_lines > 0,
            "omissions accounted: {} bytes / {} lines",
            captured.omitted_bytes,
            captured.omitted_lines
        );
        assert!(
            text.contains(&format!(
                "output exceeded {}KB or {} lines",
                CAPTURE_MAX_BYTES / 1024,
                CAPTURE_MAX_LINES
            )),
            "marker names the real ceilings"
        );
        // Retention is bounded by bytes, and the ceiling sits above the result
        // budget so a spilled copy can be fuller than the excerpt it backs.
        assert!(captured.bytes.len() <= CAPTURE_MAX_BYTES);
        const { assert!(CAPTURE_MAX_BYTES > BUDGET_SHELL.max_bytes) };
        const { assert!(CAPTURE_MAX_LINES > BUDGET_SHELL.max_lines) };
    }

    #[test]
    fn output_notifications_have_a_per_call_cap() {
        let (tx, rx) = mpsc::unbounded_channel();
        let options = BashExecutionOptions {
            session_id: "notification-session".into(),
            tool_call_id: "notification-call".into(),
            command_shell_id: shell::default_shell_id().into(),
            timeout_ms: None,
            cancellation: None,
            output_tx: Some(tx),
            extra_env: Vec::new(),
            run_in_background: false,
            yield_after_initial_wait: false,
            continuation_turn_id: None,
            app_state: None,
        };
        let mut notifier = OutputNotifier::new(&options);
        for _ in 0..(MAX_OUTPUT_NOTIFICATIONS + 100) {
            notifier.push(
                OutputStream::Stdout,
                "x".repeat(OUTPUT_NOTIFICATION_MAX_CHUNK_BYTES),
            );
        }
        notifier.finish();
        assert!(rx.len() <= MAX_OUTPUT_NOTIFICATIONS);
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn powershell_preserves_utf8_errors_quotes_cwd_and_native_exit_codes() {
        let root = tempfile::tempdir().unwrap();
        let workspace = root.path().join("cwd with spaces");
        std::fs::create_dir_all(&workspace).unwrap();
        let options = || BashExecutionOptions {
            session_id: "powershell-session".into(),
            tool_call_id: "powershell-call".into(),
            command_shell_id: shell::WINDOWS_POWERSHELL_ID.into(),
            timeout_ms: Some(5_000),
            cancellation: None,
            output_tx: None,
            extra_env: Vec::new(),
            run_in_background: false,
            yield_after_initial_wait: false,
            continuation_turn_id: None,
            app_state: None,
        };

        let output = execute_tool_with_options(
            Some(&workspace),
            None,
            "Bash",
            &serde_json::json!({
                "command": "[Console]::Out.Write('stdout π \"quoted\" & <meta>'); [Console]::Error.Write('stderr π \"quoted\" & <meta>')"
            }),
            Some(5_000),
            Some(options()),
        )
        .await;
        assert!(output.ok, "PowerShell output failed: {:?}", output.content);
        assert!(output.content["stdout"]
            .as_str()
            .unwrap()
            .contains("stdout π"));
        assert!(output.content["stderr"]
            .as_str()
            .unwrap()
            .contains("stderr π"));
        assert!(output.content["stdout"]
            .as_str()
            .unwrap()
            .contains("<meta>"));

        let cwd = execute_tool_with_options(
            Some(&workspace),
            None,
            "Bash",
            &serde_json::json!({ "command": "[Console]::Out.Write((Get-Location).Path)" }),
            Some(5_000),
            Some(options()),
        )
        .await;
        assert!(cwd.ok, "PowerShell cwd failed: {:?}", cwd.content);
        let cwd_stdout = cwd.content["stdout"].as_str().unwrap_or_default();
        let normalize_windows_path =
            |path: &str| path.trim().replace("\\\\?\\", "").replace('/', "\\");
        assert!(
            normalize_windows_path(cwd_stdout).ends_with("\\cwd with spaces"),
            "cwd stdout={cwd_stdout:?}, expected suffix for {:?}",
            workspace
        );

        let error = execute_tool_with_options(
            Some(&workspace),
            None,
            "Bash",
            &serde_json::json!({
                "command": "Get-Item -LiteralPath 'missing file for pi desktop'"
            }),
            Some(5_000),
            Some(options()),
        )
        .await;
        assert_eq!(error.content["exitCode"], 1);
        let stderr = error.content["stderr"].as_str().unwrap_or_default();
        assert!(
            stderr.contains("missing file for pi desktop"),
            "PowerShell error text was {stderr:?}"
        );
        assert!(!stderr.contains("CLIXML"));
        assert!(!stderr.contains("<Objs"));

        let native = execute_tool_with_options(
            Some(&workspace),
            None,
            "Bash",
            &serde_json::json!({ "command": "cmd /c exit 7" }),
            Some(5_000),
            Some(options()),
        )
        .await;
        assert_eq!(native.content["exitCode"], 7);
    }

    #[cfg(windows)]
    async fn run_windows_powershell(workspace: &Path, command: &str) -> ToolsExecuteResult {
        let options = BashExecutionOptions {
            session_id: "powershell-output-session".into(),
            tool_call_id: "powershell-output-call".into(),
            command_shell_id: shell::WINDOWS_POWERSHELL_ID.into(),
            timeout_ms: Some(30_000),
            cancellation: None,
            output_tx: None,
            extra_env: Vec::new(),
            run_in_background: false,
            yield_after_initial_wait: false,
            continuation_turn_id: None,
            app_state: None,
        };
        execute_tool_with_options(
            Some(workspace),
            None,
            "Bash",
            &serde_json::json!({ "command": command }),
            Some(30_000),
            Some(options),
        )
        .await
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn powershell_formats_pipeline_objects_like_the_console() {
        // Cmdlets return objects. The agent must read them the way a console
        // shows them, not as the bare type names that string conversion gives.
        let workspace = tempfile::tempdir().unwrap();
        let output = run_windows_powershell(
            workspace.path(),
            "[pscustomobject]@{ PiName = 'alpha'; PiSize = 42 } | Format-Table; \
             @{ piKey = 'piValue' }; 1, 2, 3 | Measure-Object -Sum",
        )
        .await;
        assert!(output.ok, "PowerShell output failed: {:?}", output.content);
        let stdout = output.content["stdout"].as_str().unwrap_or_default();
        let has_line = |predicate: &dyn Fn(&str) -> bool| stdout.lines().any(predicate);
        assert!(
            has_line(&|line| line.contains("alpha") && line.contains("42")),
            "Format-Table row missing: {stdout:?}"
        );
        assert!(
            has_line(&|line| line.contains("piKey") && line.contains("piValue")),
            "hashtable entry missing: {stdout:?}"
        );
        assert!(
            has_line(&|line| line.starts_with("Sum") && line.trim_end().ends_with(": 6")),
            "Measure-Object sum missing: {stdout:?}"
        );
        for type_name in [
            "Microsoft.PowerShell.Commands.Internal.Format",
            "System.Collections.Hashtable",
            "GenericMeasureInfo",
        ] {
            assert!(
                !stdout.contains(type_name),
                "{type_name} replaced real output: {stdout:?}"
            );
        }
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn powershell_native_stderr_keeps_the_native_exit_code() {
        // Git, cargo, npm and most build tools write progress to stderr. That
        // text stays on stderr, but only the command's own exit code decides
        // whether it failed.
        let workspace = tempfile::tempdir().unwrap();
        let progress = run_windows_powershell(
            workspace.path(),
            "cmd /c \"(echo first progress line 1>&2) & (echo second progress line 1>&2)\"",
        )
        .await;
        assert!(
            progress.ok,
            "successful command failed: {:?}",
            progress.content
        );
        assert_eq!(progress.content["exitCode"], 0);
        let stderr = progress.content["stderr"].as_str().unwrap_or_default();
        assert!(
            stderr.contains("first progress line") && stderr.contains("second progress line"),
            "stderr was {stderr:?}"
        );

        let failure = run_windows_powershell(
            workspace.path(),
            "cmd /c \"echo native failure 1>&2 & exit 3\"",
        )
        .await;
        assert_eq!(failure.content["exitCode"], 3, "{:?}", failure.content);
        assert!(failure.content["stderr"]
            .as_str()
            .unwrap_or_default()
            .contains("native failure"));
    }
    #[tokio::test]
    async fn edit_move_to_self_preserves_source_bytes() {
        let dir = tempfile::tempdir().unwrap();
        // macOS temp roots may spell /private/var as /var. Use the same
        // canonical spelling for the workspace and its absolute destination.
        let root = crate::workspace::simple_canonicalize(dir.path()).unwrap();
        let target = root.join("source.txt");
        let input = b"original\r\n";
        std::fs::write(&target, input).unwrap();
        let mut destinations = vec![
            "source.txt".to_string(),
            "./source.txt".to_string(),
            "sub/../source.txt".to_string(),
            target.to_string_lossy().into_owned(),
        ];
        // Probe this directory rather than assuming case sensitivity by OS.
        if root.join("SOURCE.TXT").try_exists().unwrap() {
            destinations.push("SOURCE.TXT".to_string());
        }
        let mut failures = Vec::new();
        for dest in destinations {
            std::fs::write(&target, input).unwrap();
            let read = execute_tool(
                Some(&root),
                None,
                "Read",
                &json!({"path": "source.txt"}),
                5_000,
            )
            .await;
            assert!(read.ok, "Read failed: {:?}", read.content);
            // A mixed call must reject the move before even the PUT bytes land.
            let result = execute_tool(
                Some(&root),
                None,
                "Edit",
                &json!({"path": "source.txt", "tag": read.content["tag"],
                    "ops": format!("PUT 1.=1:\n+changed\nMV \"{dest}\"\n")}),
                5_000,
            )
            .await;
            if result.ok || result.error_code.as_deref() != Some("EDIT_NO_CHANGE") {
                failures.push(format!("{dest}: expected EDIT_NO_CHANGE, got {result:?}"));
            }
            if std::fs::read(&target).ok().as_deref() != Some(input.as_slice()) {
                failures.push(format!("{dest}: source bytes changed or file disappeared"));
            }
        }
        assert!(failures.is_empty(), "{}", failures.join("\n"));
    }

    #[tokio::test]
    async fn edit_move_through_directory_link_preserves_source_bytes() {
        let dir = tempfile::tempdir().unwrap();
        let real = dir.path().join("real");
        let alias = dir.path().join("alias");
        std::fs::create_dir(&real).unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&real, &alias).unwrap();
        #[cfg(windows)]
        {
            // Junctions exercise real filesystem aliases without symlink privilege.
            let output = std::process::Command::new("cmd.exe")
                .args(["/d", "/c", "mklink", "/J"])
                .arg(&alias)
                .arg(&real)
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "junction creation failed: {output:?}"
            );
        }
        let target = real.join("source.txt");
        std::fs::write(&target, b"original\n").unwrap();
        let read = execute_tool(
            Some(dir.path()),
            None,
            "Read",
            &json!({"path": "real/source.txt"}),
            5_000,
        )
        .await;
        assert!(read.ok, "Read failed: {:?}", read.content);
        let result = execute_tool(
            Some(dir.path()),
            None,
            "Edit",
            &json!({"path": "real/source.txt", "tag": read.content["tag"],
                "ops": "MV alias/source.txt\n"}),
            5_000,
        )
        .await;
        assert!(
            !result.ok,
            "Move through alias succeeded: {:?}",
            result.content
        );
        assert_eq!(result.error_code.as_deref(), Some("EDIT_NO_CHANGE"));
        assert_eq!(std::fs::read(&target).unwrap(), b"original\n");
        #[cfg(windows)]
        std::fs::remove_dir(&alias).unwrap();
    }

    #[tokio::test]
    async fn edit_move_to_different_path_applies_edits_and_removes_source() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("source.txt");
        std::fs::write(&target, b"original\r\n").unwrap();
        let read = execute_tool(
            Some(dir.path()),
            None,
            "Read",
            &json!({"path": "source.txt"}),
            5_000,
        )
        .await;
        assert!(read.ok, "Read failed: {:?}", read.content);
        let result = execute_tool(
            Some(dir.path()),
            None,
            "Edit",
            &json!({"path": "source.txt", "tag": read.content["tag"],
                "ops": "PUT 1.=1:\n+changed\nMV nested/destination.txt\n"}),
            5_000,
        )
        .await;
        assert!(result.ok, "Move failed: {:?}", result.content);
        assert!(!target.exists());
        assert_eq!(
            std::fs::read(dir.path().join("nested/destination.txt")).unwrap(),
            b"changed\r\n"
        );
        assert_eq!(result.content["movedFrom"], "source.txt");
        assert_eq!(result.content["tag"].as_str().unwrap().len(), 4);
    }

    async fn assert_edit_bytes(root: &Path, input: &str, ops: &str, expected: &str) {
        let path = "agent.md";
        std::fs::write(root.join(path), input).unwrap();
        let read = execute_tool(Some(root), None, "Read", &json!({ "path": path }), 5_000).await;
        assert!(read.ok, "Read failed: {:?}", read.content);
        let args = json!({ "path": path, "tag": read.content["tag"], "ops": ops });
        let edit = execute_tool(Some(root), None, "Edit", &args, 5_000).await;
        assert!(edit.ok, "Edit failed for {ops:?}: {:?}", edit.content);
        assert_eq!(edit.content["tag"].as_str().unwrap().len(), 4);
        let written = std::fs::read(root.join(path)).unwrap();
        assert_eq!(written, expected.as_bytes(), "{ops:?}");
    }

    #[tokio::test]
    async fn edit_preserves_crlf_line_endings() {
        let dir = tempfile::tempdir().unwrap();
        let input = "line one\r\nline two\r\nline three\r\n";
        let ops = "PUT 2.=2:\n+line TWO replaced\n";
        let expected = "line one\r\nline TWO replaced\r\nline three\r\n";
        assert_edit_bytes(dir.path(), input, ops, expected).await;
    }

    #[tokio::test]
    async fn edit_ops_preserve_leading_whitespace() {
        let dir = tempfile::tempdir().unwrap();
        let before = "\u{feff}old\r\n";
        for (input, ops, expected) in [
            (before, "PUT 1.=1:\n+---\n", "\u{feff}---\r\n"),
            (before, "PUT 1.=1:\n+ ---\n", "\u{feff} ---\r\n"),
            (before, "PUT 1.=1:\n+  indented\n", "\u{feff}  indented\r\n"),
            ("old\n", "PUT <1:\n+---\n+ ---\n", "---\n ---\nold\n"),
        ] {
            assert_edit_bytes(dir.path(), input, ops, expected).await;
        }
    }

    #[tokio::test]
    async fn edit_accepts_legacy_old_string_new_string_shape() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("legacy.txt");
        std::fs::write(&target, "fn main() {\n    println!(\"hello\");\n}\n").unwrap();

        // Model sends old_string and new_string without tag or ops
        let result = execute_tool(
            Some(dir.path()),
            None,
            "Edit",
            &serde_json::json!({
                "path": "legacy.txt",
                "old_string": "    println!(\"hello\");",
                "new_string": "    println!(\"world\");"
            }),
            5_000,
        )
        .await;
        assert!(
            result.ok,
            "Edit with legacy shape should succeed: {:?}",
            result.content
        );
        assert_eq!(result.content["tag"].as_str().unwrap().len(), 4);

        let written = std::fs::read_to_string(&target).unwrap();
        assert_eq!(written, "fn main() {\n    println!(\"world\");\n}\n");

        // Fails cleanly when old_string is not found
        let not_found = execute_tool(
            Some(dir.path()),
            None,
            "Edit",
            &serde_json::json!({
                "path": "legacy.txt",
                "old_string": "non_existent_text",
                "new_string": "replacement"
            }),
            5_000,
        )
        .await;
        assert!(!not_found.ok);
        assert_eq!(
            not_found.error_code.as_deref(),
            Some("EDIT_LEGACY_MATCH_FAILED")
        );
    }

    #[tokio::test]
    async fn edit_legacy_replacement_preserves_unmatched_bytes() {
        let cases = [
            (
                "1: partial-line suffix match keeps prefix",
                "let x = foo;\nnext\n",
                "= foo;",
                "= bar;",
                "let x = bar;\nnext\n",
            ),
            (
                "2: partial-line prefix match keeps trailing comment",
                "value = 1; // keep me\n",
                "value = 1;",
                "value = 2;",
                "value = 2; // keep me\n",
            ),
            (
                "3: mid-line match keeps both sides",
                "call(alpha, beta);\n",
                "alpha",
                "gamma",
                "call(gamma, beta);\n",
            ),
            (
                "4: multi-line match keeps both partial boundary lines",
                "fn a() { one();\n    two(); } // end\n",
                "one();\n    two();",
                "uno();",
                "fn a() { uno(); } // end\n",
            ),
            (
                "5: multi-line replacement keeps partial-match boundaries",
                "let x = foo;\n",
                "foo",
                "bar(\n    1,\n)",
                "let x = bar(\n    1,\n);\n",
            ),
            (
                "6: empty replacement removes only matched text",
                "keep remove keep\nz\n",
                " remove",
                "",
                "keep keep\nz\n",
            ),
            (
                "7: whole-line deletion including newline leaves no blank line",
                "a\nfoo\nb\n",
                "foo\n",
                "",
                "a\nb\n",
            ),
            (
                "8: partial match preserves CRLF and unmatched text",
                "let x = foo;\r\nnext\r\n",
                "= foo;",
                "= bar;",
                "let x = bar;\r\nnext\r\n",
            ),
            (
                "9: whole-line multi-line replacement stays compatible",
                "a\nb\nc\nd\n",
                "b\nc",
                "B\nC",
                "a\nB\nC\nd\n",
            ),
            (
                "10: pure insertion after a whole line",
                "a\nc\n",
                "a\n",
                "a\nb\n",
                "a\nb\nc\n",
            ),
            (
                "11: joining two lines preserves unmatched text",
                "ab\ncd\n",
                "b\nc",
                "b c",
                "ab cd\n",
            ),
        ];
        let mut failures = Vec::new();
        for (label, input, old_string, new_string, expected) in cases {
            let dir = tempfile::tempdir().unwrap();
            let target = dir.path().join("legacy.txt");
            std::fs::write(&target, input).unwrap();

            let result = execute_tool(
                Some(dir.path()),
                None,
                "Edit",
                &serde_json::json!({
                    "path": "legacy.txt",
                    "old_string": old_string,
                    "new_string": new_string
                }),
                5_000,
            )
            .await;
            // Collect every failed check so one regression cannot hide another case.
            if !result.ok {
                failures.push(format!(
                    "{label}: Edit should succeed: {:?}",
                    result.content
                ));
            }
            if result.content["tag"]
                .as_str()
                .map(|tag| tag.chars().count())
                != Some(4)
            {
                failures.push(format!(
                    "{label}: expected a 4-character tag, got {:?}",
                    result.content["tag"]
                ));
            }
            match std::fs::read(&target) {
                Ok(written) if written == expected.as_bytes() => {}
                Ok(written) => failures.push(format!(
                    "{label}: file bytes differ: expected {expected:?}, got {:?}",
                    String::from_utf8_lossy(&written)
                )),
                Err(error) => {
                    failures.push(format!("{label}: could not read edited file: {error}"))
                }
            }
        }
        assert!(failures.is_empty(), "{}", failures.join("\n"));
    }

    #[tokio::test]
    async fn edit_legacy_identical_replacement_leaves_file_unchanged() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("legacy.txt");
        let input = "keep foo keep\n";
        std::fs::write(&target, input).unwrap();
        let result = execute_tool(
            Some(dir.path()),
            None,
            "Edit",
            &json!({"path": "legacy.txt", "old_string": "foo", "new_string": "foo"}),
            5_000,
        )
        .await;
        assert!(!result.ok);
        assert_eq!(result.error_code.as_deref(), Some("EDIT_NO_CHANGE"));
        assert_eq!(std::fs::read(&target).unwrap(), input.as_bytes());
    }

    #[tokio::test]
    async fn edit_legacy_terminal_newline_only_change_reports_no_change() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("legacy.txt");
        let input = "keep\n";
        std::fs::write(&target, input).unwrap();
        let result = execute_tool(
            Some(dir.path()),
            None,
            "Edit",
            &json!({"path": "legacy.txt", "old_string": "\n", "new_string": ""}),
            5_000,
        )
        .await;
        assert!(!result.ok);
        assert_eq!(result.error_code.as_deref(), Some("EDIT_NO_CHANGE"));
        assert_eq!(std::fs::read(&target).unwrap(), input.as_bytes());
    }

    #[tokio::test]
    async fn read_missing_file_reports_file_not_found() {
        let dir = tempfile::tempdir().unwrap();
        let result = execute_tool(
            Some(dir.path()),
            None,
            "Read",
            &serde_json::json!({ "path": "no-such-file.txt" }),
            5_000,
        )
        .await;
        assert!(!result.ok, "read of missing file must fail");
        assert_eq!(result.error_code.as_deref(), Some("FILE_NOT_FOUND"));
        // execute_tool_with_path_access serializes tool errors under content["error"]
        let msg = result.content["error"].as_str().unwrap_or_default();
        assert!(
            msg.contains("no-such-file.txt"),
            "diagnostic should name the path: {msg}"
        );
    }

    #[tokio::test]
    async fn write_creates_missing_parent_directories() {
        // Write intentionally creates missing parent dirs (create_dir_all),
        // so a missing parent is not FILE_NOT_FOUND.
        let dir = tempfile::tempdir().unwrap();
        let result = execute_tool(
            Some(dir.path()),
            None,
            "Write",
            &serde_json::json!({ "path": "no/such/dir/file.txt", "content": "x" }),
            5_000,
        )
        .await;
        assert!(
            result.ok,
            "write under missing parent should create dirs: {:?}",
            result.content
        );
        assert!(dir.path().join("no/such/dir/file.txt").is_file());
    }

    #[tokio::test]
    async fn edit_missing_file_reports_file_not_found() {
        let dir = tempfile::tempdir().unwrap();
        let result = execute_tool(
            Some(dir.path()),
            None,
            "Edit",
            &serde_json::json!({
                "path": "no-such-file.txt",
                "tag": "abcd",
                "ops": "..."
            }),
            5_000,
        )
        .await;
        assert!(!result.ok, "edit of missing file must fail");
        assert_eq!(result.error_code.as_deref(), Some("FILE_NOT_FOUND"));
        let msg = result.content["error"].as_str().unwrap_or_default();
        assert!(
            msg.contains("no-such-file.txt"),
            "diagnostic should name the path: {msg}"
        );
    }
}
