//! The Win32 and UI Automation surface the Windows backend is built on.
//!
//! Only the calls that decide *which* windows exist, *how* a call is bounded,
//! and *whether* a target is out of reach live here; what is refused and what a
//! tree looks like are in `mod.rs`, so a review of "what can this process do to
//! another app" reads both in one place.
//!
//! Two binding sets are in use, and the split is deliberate. The `windows` crate
//! is imported because UI Automation is a COM interface: the connection and
//! transaction timeouts that keep a hung provider from blocking a call live on
//! `IUIAutomation2`, reachable only through the `CUIAutomation8` coclass —
//! `QueryInterface` for `IUIAutomation2` on the legacy `CUIAutomation` object
//! fails with `E_NOINTERFACE` on every Windows version. The plain Win32 calls
//! below then come from that same crate so a window handle is one type
//! throughout the module rather than two.

use std::cell::OnceCell;
use std::ffi::c_void;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

use windows::core::{Error as WinError, Interface, BOOL};
use windows::Win32::Foundation::{CloseHandle, HANDLE, HWND, LPARAM, RECT, TRUE};
use windows::Win32::Graphics::Dwm::{
    DwmGetWindowAttribute, DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS,
};
use windows::Win32::Security::{GetTokenInformation, TokenElevation, TOKEN_ELEVATION, TOKEN_QUERY};
use windows::Win32::System::Com::COINIT_APARTMENTTHREADED;
use windows::Win32::System::Com::{
    CoCreateInstance, CoIncrementMTAUsage, CoInitializeEx, CLSCTX_INPROC_SERVER,
};
use windows::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
};
use windows::Win32::System::Threading::{
    OpenProcess, OpenProcessToken, PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows::Win32::UI::Accessibility::{CUIAutomation8, IUIAutomation, IUIAutomation2};
use windows::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GetAncestor, GetClassNameW, GetWindowLongPtrW, GetWindowRect, GetWindowTextW,
    GetWindowThreadProcessId, IsIconic, IsWindowVisible, GA_ROOT, GWL_EXSTYLE, WS_EX_NOACTIVATE,
    WS_EX_TOOLWINDOW,
};

use super::Rect;

/// `RPC_E_CHANGED_MODE`: the thread already lives in another apartment.
///
/// It is an expected condition, not a failure: the host's worker threads may
/// have initialised COM themselves, and the object is still usable afterwards.
const RPC_E_CHANGED_MODE: i32 = 0x8001_0106_u32 as i32;
/// `UIA_E_TIMEOUT` — the provider did not answer within the configured bound.
const UIA_E_TIMEOUT: i32 = 0x8013_1505_u32 as i32;
/// `ERROR_TIMEOUT` as an `HRESULT`, which is what a connection timeout surfaces
/// as. Both mean "the provider is not answering", not "the element is gone".
const HRESULT_ERROR_TIMEOUT: i32 = 0x8007_05B4_u32 as i32;

/// Bounds that decide whether a hung application can hang *us*.
///
/// Without them, a call into a window whose UI thread stopped pumping messages
/// blocks until that window recovers, which for the agent means a turn that
/// never ends. They are deliberately short: a provider that cannot answer
/// within two seconds is a provider this capability refuses to wait for.
const CONNECTION_TIMEOUT_MS: u32 = 2_000;
const TRANSACTION_TIMEOUT_MS: u32 = 5_000;

thread_local! {
    /// One automation object per thread, created on the thread that uses it.
    ///
    /// UI Automation is apartment-bound, so the object cannot be shared across
    /// threads without marshalling it. host-core reaches the backend from its
    /// RPC worker threads, so a per-thread object is both the cheapest and the
    /// only sound shape.
    ///
    /// Only a *successful* creation is stored. A failed one must not be
    /// memoised: UIA's first-touch initialisation in a process is not safe to
    /// race, so a momentary `E_FAIL` is a normal outcome under concurrency, and
    /// caching it would make that worker report "UI Automation is unavailable"
    /// for the rest of the process — long after the condition cleared.
    static AUTOMATION: OnceCell<IUIAutomation> = const { OnceCell::new() };
}

/// Serialises UIA creation and its first call across threads.
///
/// Creating `CUIAutomation8` and immediately using it from several threads at
/// once can fail with `E_FAIL`: UIA's per-process first-touch initialisation is
/// not safe to race. Holding this lock across creation *and* one warm-up call
/// means every later caller finds UIA already initialised.
static UIA_FIRST_TOUCH: Mutex<()> = Mutex::new(());
/// Set once any thread has completed the first touch, after which creation no
/// longer needs [`UIA_FIRST_TOUCH`].
static UIA_WARMED: AtomicBool = AtomicBool::new(false);

/// The thread's automation object, with both timeouts in force, or `None` when
/// this system does not offer one.
///
/// `None` is reported by the caller as a platform refusal rather than as an
/// empty desktop: a system that cannot provide UI Automation has no backend.
pub(super) fn automation() -> Option<IUIAutomation> {
    if let Some(object) = AUTOMATION.with(|cell| cell.get().cloned()) {
        return Some(object);
    }
    // The flag is read once, outside the lock, only to decide whether the lock is
    // needed at all. The decision that matters is taken again inside it: a thread
    // that observed `false` and then blocked on the mutex must not skip the
    // warm-up, which is the whole reason the lock exists.
    let object = if UIA_WARMED.load(Ordering::Acquire) {
        open_automation()
    } else {
        // A poisoned lock guards nothing but the warm-up ordering, so it is
        // recovered rather than propagated.
        let _guard = UIA_FIRST_TOUCH
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let object = open_automation();
        if object.is_some() {
            UIA_WARMED.store(true, Ordering::Release);
        }
        object
    }?;
    // Two threads can each create their own object; the cell keeps the first,
    // which is the one this thread will use from now on.
    let stored = AUTOMATION.with(|cell| {
        cell.get_or_init(|| object.clone());
        cell.get().cloned()
    });
    stored
}

fn open_automation() -> Option<IUIAutomation> {
    // SAFETY: `CoInitializeEx` takes no pointers, and only the apartment mode
    // matters for every call below it.
    unsafe {
        // An HRESULT, not a `Result`: an already-initialised thread is the
        // normal case, and only a different apartment mode is worth a log line.
        let init = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
        if init.is_err() && init.0 != RPC_E_CHANGED_MODE {
            tracing::warn!(
                hr = format!("0x{:08x}", init.0 as u32),
                "computer use: COM init failed"
            );
        }
        // Keep the process in the MTA for its whole life. This is unconditional
        // and once-only: a thread whose `CoInitializeEx` came back
        // `RPC_E_CHANGED_MODE` is already in another apartment, and the MTA
        // registration is what keeps the COM objects usable from the pool rather
        // than depending on which thread happened to warm UIA first.
        static MTA_PINNED: std::sync::Once = std::sync::Once::new();
        MTA_PINNED.call_once(|| {
            let _ = CoIncrementMTAUsage();
        });
        match CoCreateInstance::<_, IUIAutomation>(&CUIAutomation8, None, CLSCTX_INPROC_SERVER) {
            Ok(object) => {
                apply_timeouts(&object);
                // One warm-up call performs the per-process first touch. Whether
                // it is needed is decided here, inside the lock, so a thread that
                // queued behind the first one still warms its own object.
                if UIA_FIRST_TOUCH.try_lock().is_err() || !UIA_WARMED.load(Ordering::Acquire) {
                    // SAFETY: the object is live and the result is dropped.
                    let _ = object.GetRootElement();
                }
                Some(object)
            }
            Err(error) => {
                tracing::warn!(
                    error = %describe(&error),
                    "computer use: UI Automation unavailable"
                );
                None
            }
        }
    }
}

/// Put the connection and transaction bounds on the object.
///
/// A system that refuses the cast still gets a working object — just an
/// unbounded one — so this is logged rather than turned into "unsupported".
fn apply_timeouts(object: &IUIAutomation) {
    let Ok(bounded) = object.cast::<IUIAutomation2>() else {
        tracing::warn!("computer use: IUIAutomation2 unavailable; calls are unbounded in time");
        return;
    };
    // SAFETY: the interface is live for the duration of the call.
    unsafe {
        if let Err(error) = bounded.SetConnectionTimeout(CONNECTION_TIMEOUT_MS) {
            tracing::warn!(error = %describe(&error), "computer use: connection timeout not set");
        }
        if let Err(error) = bounded.SetTransactionTimeout(TRANSACTION_TIMEOUT_MS) {
            tracing::warn!(error = %describe(&error), "computer use: transaction timeout not set");
        }
    }
}

/// A COM error flattened into something a log line can carry without a BSTR.
pub(super) fn describe(error: &WinError) -> String {
    format!("{} (0x{:08x})", error.message(), error.code().0 as u32)
}

/// `UIA_E_ELEMENTNOTAVAILABLE` — the element went away between calls.
///
/// The value comes from `UIAutomationCoreApi.h`'s error table. It is not in the
/// .NET `COR_E_*` range: `0x80131500` is `COR_E_EXCEPTION`, which a provider
/// does not return for a destroyed element.
const UIA_E_ELEMENTNOTAVAILABLE: i32 = 0x8004_0201_u32 as i32;
/// `RO_E_CLOSED`, `RPC_E_CONNECTION_TERMINATED`, `RPC_E_SERVER_DIED`,
/// `RPC_E_DISCONNECTED`, `CO_E_OBJNOTCONNECTED`, `CO_E_RELEASED`: a COM object
/// or its server is gone, so retrying cannot help.
const DISCONNECTED: [i32; 6] = [
    0x8000_0013_u32 as i32,
    0x8001_0006_u32 as i32,
    0x8001_0007_u32 as i32,
    0x8001_0108_u32 as i32,
    0x8004_01FD_u32 as i32,
    0x8004_01FF_u32 as i32,
];
/// The provider refused this call for now: another client holds it, or the
/// message filter asked the caller to try again.
const BUSY: [i32; 4] = [
    0x8001_0001_u32 as i32,
    0x8001_0109_u32 as i32,
    0x8001_010A_u32 as i32,
    0x8001_010B_u32 as i32,
];

/// How a failed call should be treated.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Failure {
    /// The element is gone. Retrying cannot help; report it as missing.
    Gone,
    /// The provider is busy. Retrying shortly usually works.
    Busy,
    /// The provider exceeded the bound.
    Timeout,
    /// Anything else, reported verbatim.
    Other,
}

/// Classify one UIA failure.
///
/// The distinction the caller needs is "should I try again" versus "should I
/// report this as a missing element", and both differ from "the provider is
/// hung". Collapsing them makes a momentarily busy window indistinguishable from
/// a deleted button.
pub(super) fn classify(error: &WinError) -> Failure {
    classify_code(error.code().0)
}

/// Classify one raw `HRESULT`.
///
/// Split out from [`classify`] so the tables can be tested without a COM call
/// that produces the failure.
pub(super) fn classify_code(code: i32) -> Failure {
    if matches!(code, UIA_E_TIMEOUT | HRESULT_ERROR_TIMEOUT) {
        return Failure::Timeout;
    }
    if code == UIA_E_ELEMENTNOTAVAILABLE || DISCONNECTED.contains(&code) {
        return Failure::Gone;
    }
    if BUSY.contains(&code) {
        return Failure::Busy;
    }
    Failure::Other
}

/// Retry a call the provider refused as busy.
///
/// Only the busy class is retried, and only a few times with short pauses: the
/// window that refuses a call because another client holds it answers within
/// milliseconds, and anything longer is the connection timeout's job.
pub(super) fn with_retry<T>(
    mut call: impl FnMut() -> windows::core::Result<T>,
) -> windows::core::Result<T> {
    const PAUSES_MS: [u64; 2] = [30, 60];
    let mut attempt = 0;
    loop {
        match call() {
            Ok(value) => return Ok(value),
            Err(error) => {
                let busy = classify(&error) == Failure::Busy;
                if !busy || attempt >= PAUSES_MS.len() {
                    return Err(error);
                }
                std::thread::sleep(std::time::Duration::from_millis(PAUSES_MS[attempt]));
                attempt += 1;
            }
        }
    }
}

/// One top-level window as Win32 describes it, before policy sees it.
pub(super) struct Win32Window {
    pub hwnd: HWND,
    pub pid: u32,
    pub title: String,
    pub class_name: String,
    /// The process image name, e.g. `Notepad.exe`.
    ///
    /// This is the application identity policy matches: the built-in denylist
    /// names executables (`consent.exe`) and products their executables carry
    /// (`1password`), neither of which a window class can satisfy.
    pub exe_name: Option<String>,
    pub bounds: RECT,
    pub elevated: bool,
}

impl Win32Window {
    /// The handle as the number policy stores in a target id.
    ///
    /// Windows handles are opaque pointers, so the address is the identity every
    /// Win32 call already uses; it is re-validated against the process id on
    /// every later use rather than trusted on its own.
    pub(super) fn handle(&self) -> isize {
        self.hwnd.0 as isize
    }

    /// The window's frame in the coordinates every action uses.
    pub(super) fn rect(&self) -> Rect {
        Rect {
            x: f64::from(self.bounds.left),
            y: f64::from(self.bounds.top),
            width: f64::from(self.bounds.right - self.bounds.left),
            height: f64::from(self.bounds.bottom - self.bounds.top),
        }
    }
}

/// Every window the desktop shows, in the order the window manager returns them.
///
/// The filters here answer *what is a window*; they never answer *what may be
/// operated*. A tool window, a cloaked window, a child surface, or a zero-area
/// one is not something a user could point at, so it never reaches the picker.
/// Whether a real window may be driven is policy's decision — including our own
/// windows, which are enumerated here exactly so policy can refuse them with a
/// reason instead of making them silently disappear.
pub(super) fn enumerate_windows() -> Vec<Win32Window> {
    let mut found: Vec<Win32Window> = Vec::new();
    let out = std::ptr::from_mut(&mut found) as isize;
    // SAFETY: `out` points at a local that outlives the call, and the callback
    // only pushes to it on this thread.
    unsafe {
        let _ = EnumWindows(Some(collect_window), LPARAM(out));
    }
    // One process snapshot for the whole enumeration: the executable name is
    // the application identity policy matches, and a window class such as
    // `Chrome_WidgetWin_1` names a toolkit, not an application.
    let names = process_image_names();
    for window in &mut found {
        window.exe_name = names.get(&window.pid).cloned();
    }
    found
}

unsafe extern "system" fn collect_window(hwnd: HWND, out: LPARAM) -> BOOL {
    // SAFETY: `out` is the pointer `enumerate_windows` handed to this enum.
    let found = unsafe { &mut *(out.0 as *mut Vec<Win32Window>) };
    // SAFETY: every call below takes the handle the enumerator produced.
    unsafe {
        if !IsWindowVisible(hwnd).as_bool() {
            return TRUE;
        }
        // A child surface reports an ancestor that is not itself; only the
        // window the user sees listed is a target.
        let root = GetAncestor(hwnd, GA_ROOT);
        if root.0 != hwnd.0 {
            return TRUE;
        }
        let ex_style = GetWindowLongPtrW(hwnd, GWL_EXSTYLE) as u32;
        if ex_style & WS_EX_TOOLWINDOW.0 != 0 || ex_style & WS_EX_NOACTIVATE.0 != 0 {
            return TRUE;
        }
        // A cloaked window belongs to another virtual desktop or a suspended
        // session: it exists but is not on the screen.
        if is_cloaked(hwnd) {
            return TRUE;
        }
        let mut pid: u32 = 0;
        GetWindowThreadProcessId(hwnd, Some(&mut pid));
        if pid == 0 {
            return TRUE;
        }
        // The visible frame, so a grant's rectangle is the window the user sees
        // and matches the accessibility rectangles elements report.
        let Some(rect) = visible_frame(hwnd) else {
            return TRUE;
        };
        // A minimised window reports a placeholder rectangle; every other window
        // must have area to be something a user can point at.
        if !IsIconic(hwnd).as_bool() && (rect.right - rect.left < 1 || rect.bottom - rect.top < 1) {
            return TRUE;
        }
        found.push(Win32Window {
            hwnd,
            pid,
            // Captions and class names are attacker-controlled text. They are
            // read whole here and bounded by policy before reaching a model.
            title: window_text(hwnd),
            class_name: class_name(hwnd),
            // Filled once for the whole enumeration, after the callback returns.
            exe_name: None,
            bounds: rect,
            elevated: process_is_elevated(pid),
        });
    }
    TRUE
}

unsafe fn is_cloaked(hwnd: HWND) -> bool {
    let mut cloaked: u32 = 0;
    let size = std::mem::size_of::<u32>() as u32;
    // SAFETY: the out pointer is sized for `DWMWA_CLOAKED`, which is a `DWORD`.
    let result = unsafe {
        DwmGetWindowAttribute(
            hwnd,
            DWMWA_CLOAKED,
            std::ptr::from_mut(&mut cloaked).cast::<c_void>(),
            size,
        )
    };
    // A failed query is not evidence of cloaking: the window stays.
    result.is_ok() && cloaked != 0
}

unsafe fn window_text(hwnd: HWND) -> String {
    let mut buffer = [0u16; 512];
    // SAFETY: the buffer is sized and lives for the call.
    let length = unsafe { GetWindowTextW(hwnd, &mut buffer) };
    if length <= 0 {
        return String::new();
    }
    String::from_utf16_lossy(&buffer[..length as usize])
}

unsafe fn class_name(hwnd: HWND) -> String {
    let mut buffer = [0u16; 256];
    // SAFETY: the buffer is sized and lives for the call.
    let length = unsafe { GetClassNameW(hwnd, &mut buffer) };
    if length <= 0 {
        return String::new();
    }
    String::from_utf16_lossy(&buffer[..length as usize])
}

/// Whether a process at this pid runs with an elevated token.
///
/// Windows has no accessibility grant to ask for: a higher-integrity window
/// silently ignores synthetic input (UIPI), which is exactly the kind of failure
/// that looks like a broken agent. It is therefore turned into an explicit
/// refusal before any action is attempted. A process whose token cannot be read
/// is treated the same way, because the usual cause is a protection boundary.
pub(super) fn process_is_elevated(pid: u32) -> bool {
    if pid == std::process::id() {
        return false;
    }
    // SAFETY: `OpenProcess` takes no pointers, and the handle is closed below on
    // every path that obtained one.
    unsafe {
        let Ok(process) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else {
            return true;
        };
        let mut token = HANDLE::default();
        let opened = OpenProcessToken(process, TOKEN_QUERY, &mut token).is_ok();
        let _ = CloseHandle(process);
        if !opened {
            return true;
        }
        let elevated = token_is_elevated(token);
        let _ = CloseHandle(token);
        elevated
    }
}

/// Read `TokenElevation.TokenIsElevated` for one token.
fn token_is_elevated(token: HANDLE) -> bool {
    let mut elevation = TOKEN_ELEVATION::default();
    let mut returned: u32 = 0;
    let length = std::mem::size_of::<TOKEN_ELEVATION>() as u32;
    // SAFETY: the out pointer is sized for the class being queried and the
    // buffer outlives the call.
    let result = unsafe {
        GetTokenInformation(
            token,
            TokenElevation,
            Some(std::ptr::from_mut(&mut elevation).cast::<c_void>()),
            length,
            &mut returned,
        )
    };
    // An unreadable elevation is reported as elevated: refusing is the safe
    // answer, and the alternative is input into a window that will drop it.
    result.is_err() || elevation.TokenIsElevated != 0
}

/// The pid of the process that spawned this one.
///
/// Windows has no `getppid`, and the parent is exactly what the self-target
/// refusal needs: host-core draws no windows, and the windows that must never be
/// driven belong to the Electron process that launched this sidecar.
pub(super) fn parent_process_id() -> Option<u32> {
    let self_pid = std::process::id();
    // SAFETY: the snapshot handle is closed below; the enumeration only writes
    // into the entry buffer owned here.
    unsafe {
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0).ok()?;
        let mut entry = PROCESSENTRY32W {
            dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
            ..Default::default()
        };
        let mut parent = None;
        if Process32FirstW(snapshot, &mut entry).is_ok() {
            loop {
                if entry.th32ProcessID == self_pid {
                    parent = Some(entry.th32ParentProcessID);
                    break;
                }
                if Process32NextW(snapshot, &mut entry).is_err() {
                    break;
                }
            }
        }
        let _ = CloseHandle(snapshot);
        parent.filter(|pid| *pid != 0 && *pid != self_pid)
    }
}

/// A window's caption, for the `measure` path that has no `Win32Window` struct.
pub(super) fn read_window_title(hwnd: HWND) -> String {
    // SAFETY: the caller passes a validated handle and the buffer is sized.
    unsafe { window_text(hwnd) }
}

/// The executable file names of the running processes, by process id.
///
/// The application denylist names executables (`consent.exe`) and product names
/// their executables carry (`1password`); a window class such as
/// `Chrome_WidgetWin_1` can satisfy neither. One snapshot answers every window
/// in an enumeration.
pub(super) fn process_image_names() -> std::collections::HashMap<u32, String> {
    let mut names = std::collections::HashMap::new();
    // SAFETY: the snapshot handle is closed below; the enumeration only writes
    // into the entry buffer owned here.
    unsafe {
        let Ok(snapshot) = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) else {
            return names;
        };
        let mut entry = PROCESSENTRY32W {
            dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
            ..Default::default()
        };
        if Process32FirstW(snapshot, &mut entry).is_ok() {
            loop {
                // `szExeFile` is NUL-terminated inside its fixed buffer.
                let end = entry
                    .szExeFile
                    .iter()
                    .position(|unit| *unit == 0)
                    .unwrap_or(entry.szExeFile.len());
                if end > 0 {
                    names
                        .entry(entry.th32ProcessID)
                        .or_insert_with(|| String::from_utf16_lossy(&entry.szExeFile[..end]));
                }
                if Process32NextW(snapshot, &mut entry).is_err() {
                    break;
                }
            }
        }
        let _ = CloseHandle(snapshot);
    }
    names
}

/// The executable file name of one process, for the `measure` path.
pub(super) fn process_image_name(pid: u32) -> Option<String> {
    process_image_names().remove(&pid)
}

/// A window's visible frame, in physical desktop pixels.
///
/// `GetWindowRect` includes the invisible resize border DWM draws around a
/// window since Windows 10, so it reports a rectangle several pixels larger than
/// what the user sees and larger than the accessibility `BoundingRectangle` this
/// backend uses for elements. Both numbers describe the same window, and mixing
/// them makes a grant accept a point that is outside the visible window and puts
/// the capture crop off by the border width. `DWMWA_EXTENDED_FRAME_BOUNDS` is the
/// visible frame, so it is the one that agrees with accessibility.
///
/// A system that refuses the query falls back to `GetWindowRect`: a slightly
/// large rectangle is better than no geometry, and the mismatch is only the
/// border.
pub(super) fn visible_frame(hwnd: HWND) -> Option<RECT> {
    let mut frame = RECT::default();
    let size = std::mem::size_of::<RECT>() as u32;
    // SAFETY: the out pointer is sized for `DWMWA_EXTENDED_FRAME_BOUNDS`.
    let result = unsafe {
        DwmGetWindowAttribute(
            hwnd,
            DWMWA_EXTENDED_FRAME_BOUNDS,
            std::ptr::from_mut(&mut frame).cast::<c_void>(),
            size,
        )
    };
    if result.is_ok() && frame.right > frame.left && frame.bottom > frame.top {
        return Some(frame);
    }
    let mut fallback = RECT::default();
    // SAFETY: the out pointer is sized and the caller passes a live handle.
    let rect = unsafe { GetWindowRect(hwnd, &mut fallback) };
    rect.ok().map(|_| fallback)
}

/// A window's class name, which is the closest thing Win32 has to a bundle id.
pub(super) fn read_window_class(hwnd: HWND) -> String {
    // SAFETY: the caller passes a validated handle and the buffer is sized.
    unsafe { class_name(hwnd) }
}
