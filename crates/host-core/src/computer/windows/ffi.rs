//! The Win32 and UI Automation surface the Windows backend is built on.
//!
//! Pure classification, retry, and window-eligibility predicates live in
//! `windows_core` so they run on macOS and Linux too; this module owns the
//! Win32/COM/WTS calls.

use std::cell::OnceCell;
use std::ffi::c_void;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

use windows::core::{Error as WinError, Interface, BOOL};
use windows::Win32::Foundation::{CloseHandle, HWND, LPARAM, RECT, TRUE};
use windows::Win32::Graphics::Dwm::{
    DwmGetWindowAttribute, DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS,
};
use windows::Win32::System::Com::{
    CoCreateInstance, CoIncrementMTAUsage, CoInitializeEx, CLSCTX_INPROC_SERVER,
    COINIT_APARTMENTTHREADED,
};
use windows::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
};
use windows::Win32::System::RemoteDesktop::{
    ProcessIdToSessionId, WTSConnectState, WTSFreeMemory, WTSQuerySessionInformationW,
    WTS_CURRENT_SERVER_HANDLE, WTS_CURRENT_SESSION,
};
use windows::Win32::UI::Accessibility::{CUIAutomation8, IUIAutomation, IUIAutomation2};
use windows::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GetAncestor, GetClassNameW, GetWindowLongPtrW, GetWindowRect, GetWindowTextW,
    GetWindowThreadProcessId, IsIconic, IsWindowVisible, GA_ROOT, GWL_EXSTYLE,
};

pub(super) use super::super::windows_core::{classify_hresult as classify_code, Failure};
use super::super::windows_core::{
    is_window_eligible, retry_busy, WindowEligibility, BUSY_RETRY_PAUSES_MS,
};
use super::Rect;

/// `RPC_E_CHANGED_MODE`: the thread already lives in another apartment.
const RPC_E_CHANGED_MODE: i32 = 0x8001_0106_u32 as i32;

/// Bounds that decide whether a hung application can hang *us*.
const CONNECTION_TIMEOUT_MS: u32 = 2_000;
const TRANSACTION_TIMEOUT_MS: u32 = 5_000;

thread_local! {
    static AUTOMATION: OnceCell<IUIAutomation> = const { OnceCell::new() };
}

static UIA_FIRST_TOUCH: Mutex<()> = Mutex::new(());
static UIA_WARMED: AtomicBool = AtomicBool::new(false);

/// The thread's automation object, with both timeouts in force, or `None` when
/// this system does not offer one.
pub(super) fn automation() -> Option<IUIAutomation> {
    if let Some(object) = AUTOMATION.with(|cell| cell.get().cloned()) {
        return Some(object);
    }
    let object = if UIA_WARMED.load(Ordering::Acquire) {
        open_automation()
    } else {
        let _guard = UIA_FIRST_TOUCH
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let object = open_automation();
        if object.is_some() {
            UIA_WARMED.store(true, Ordering::Release);
        }
        object
    }?;
    AUTOMATION.with(|cell| {
        cell.get_or_init(|| object.clone());
        cell.get().cloned()
    })
}

fn open_automation() -> Option<IUIAutomation> {
    // SAFETY: `CoInitializeEx` takes no pointers; MTA pinning keeps COM usable
    // across worker threads.
    unsafe {
        let init = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
        if init.is_err() && init.0 != RPC_E_CHANGED_MODE {
            tracing::warn!(
                hr = format!("0x{:08x}", init.0 as u32),
                "computer use: COM init failed"
            );
        }
        static MTA_PINNED: std::sync::Once = std::sync::Once::new();
        MTA_PINNED.call_once(|| {
            let _ = CoIncrementMTAUsage();
        });
        match CoCreateInstance::<_, IUIAutomation>(&CUIAutomation8, None, CLSCTX_INPROC_SERVER) {
            Ok(object) => {
                apply_timeouts(&object);
                if UIA_FIRST_TOUCH.try_lock().is_err() || !UIA_WARMED.load(Ordering::Acquire) {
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

/// Classify one UIA failure.
pub(super) fn classify(error: &WinError) -> Failure {
    classify_code(error.code().0)
}

/// Retry a call the provider refused as busy.
pub(super) fn with_retry<T>(
    call: impl FnMut() -> windows::core::Result<T>,
) -> windows::core::Result<T> {
    retry_busy(
        &BUSY_RETRY_PAUSES_MS,
        call,
        |error| classify(error) == Failure::Busy,
        |ms| std::thread::sleep(std::time::Duration::from_millis(ms)),
    )
}

/// Read the current Windows Terminal Services session connect state
/// (`WTSConnectState`, where `0` is `WTSActive`), or `None` when unreadable.
pub(super) fn session_connect_state() -> Option<i32> {
    let mut buffer = windows::core::PWSTR::null();
    let mut bytes: u32 = 0;
    // SAFETY: `WTSQuerySessionInformationW` allocates `buffer` which is freed
    // unconditionally via `WTSFreeMemory` on success.
    let ok = unsafe {
        WTSQuerySessionInformationW(
            Some(WTS_CURRENT_SERVER_HANDLE),
            WTS_CURRENT_SESSION,
            WTSConnectState,
            &mut buffer,
            &mut bytes,
        )
    };
    if ok.is_err() || buffer.0.is_null() {
        return None;
    }
    let state = if (bytes as usize) >= std::mem::size_of::<i32>() {
        // SAFETY: `WTSConnectState` returns a 32-bit `WTS_CONNECTSTATE_CLASS`.
        Some(unsafe { *buffer.0.cast::<i32>() })
    } else {
        None
    };
    // SAFETY: `buffer` came from `WTSQuerySessionInformationW`.
    unsafe {
        WTSFreeMemory(buffer.0.cast::<c_void>());
    }
    state
}

/// Read the WTS session id of `pid`, or `None` when unavailable.
pub(super) fn process_session_id(pid: u32) -> Option<u32> {
    let mut session_id: u32 = 0;
    // SAFETY: `ProcessIdToSessionId` writes into a local `u32`.
    unsafe { ProcessIdToSessionId(pid, &mut session_id) }
        .ok()
        .map(|_| session_id)
}

/// One top-level window as Win32 describes it, before policy sees it.
pub(super) struct Win32Window {
    pub hwnd: HWND,
    pub pid: u32,
    pub title: String,
    pub class_name: String,
    pub exe_name: Option<String>,
    pub bounds: RECT,
}

impl Win32Window {
    pub(super) fn handle(&self) -> isize {
        self.hwnd.0 as isize
    }

    pub(super) fn rect(&self) -> Rect {
        Rect {
            x: f64::from(self.bounds.left),
            y: f64::from(self.bounds.top),
            width: f64::from(self.bounds.right - self.bounds.left),
            height: f64::from(self.bounds.bottom - self.bounds.top),
        }
    }
}

struct EnumContext {
    current_session_id: Option<u32>,
    found: Vec<Win32Window>,
}

/// Every eligible top-level window in front-to-back order.
pub(super) fn enumerate_windows() -> Vec<Win32Window> {
    let mut ctx = EnumContext {
        current_session_id: process_session_id(std::process::id()),
        found: Vec::new(),
    };
    let out = std::ptr::from_mut(&mut ctx) as isize;
    // SAFETY: `out` points at a local that outlives the call, and the callback
    // runs synchronously on this thread.
    unsafe {
        let _ = EnumWindows(Some(collect_window), LPARAM(out));
    }
    let names = process_image_names();
    for window in &mut ctx.found {
        window.exe_name = names.get(&window.pid).cloned();
    }
    ctx.found
}

unsafe extern "system" fn collect_window(hwnd: HWND, out: LPARAM) -> BOOL {
    // SAFETY: `out` is the pointer `enumerate_windows` handed to `EnumWindows`.
    let ctx = unsafe { &mut *(out.0 as *mut EnumContext) };
    // SAFETY: every call below takes the handle `EnumWindows` produced.
    unsafe {
        let visible = IsWindowVisible(hwnd).as_bool();
        if !visible {
            return TRUE;
        }
        let is_root = GetAncestor(hwnd, GA_ROOT).0 == hwnd.0;
        let ex_style = GetWindowLongPtrW(hwnd, GWL_EXSTYLE) as u32;
        let cloaked = is_cloaked(hwnd);
        let mut pid: u32 = 0;
        GetWindowThreadProcessId(hwnd, Some(&mut pid));
        if pid == 0 {
            return TRUE;
        }
        let Some(rect) = visible_frame(hwnd) else {
            return TRUE;
        };
        let iconic = IsIconic(hwnd).as_bool();
        let win_class = class_name(hwnd);
        let eligibility = WindowEligibility {
            visible,
            is_root,
            ex_style,
            cloaked,
            pid,
            session_id: process_session_id(pid),
            current_session_id: ctx.current_session_id,
            class_name: &win_class,
            iconic,
            width: rect.right - rect.left,
            height: rect.bottom - rect.top,
        };
        if !is_window_eligible(&eligibility) {
            return TRUE;
        }
        ctx.found.push(Win32Window {
            hwnd,
            pid,
            title: window_text(hwnd),
            class_name: win_class,
            exe_name: None,
            bounds: rect,
        });
    }
    TRUE
}

unsafe fn is_cloaked(hwnd: HWND) -> bool {
    let mut cloaked: u32 = 0;
    let size = std::mem::size_of::<u32>() as u32;
    let result = unsafe {
        DwmGetWindowAttribute(
            hwnd,
            DWMWA_CLOAKED,
            std::ptr::from_mut(&mut cloaked).cast::<c_void>(),
            size,
        )
    };
    result.is_ok() && cloaked != 0
}

unsafe fn window_text(hwnd: HWND) -> String {
    let mut buffer = [0u16; 512];
    let length = unsafe { GetWindowTextW(hwnd, &mut buffer) };
    if length <= 0 {
        return String::new();
    }
    String::from_utf16_lossy(&buffer[..length as usize])
}

unsafe fn class_name(hwnd: HWND) -> String {
    let mut buffer = [0u16; 256];
    let length = unsafe { GetClassNameW(hwnd, &mut buffer) };
    if length <= 0 {
        return String::new();
    }
    String::from_utf16_lossy(&buffer[..length as usize])
}

/// The pid of the process that spawned this one.
pub(super) fn parent_process_id() -> Option<u32> {
    let self_pid = std::process::id();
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

pub(super) fn read_window_title(hwnd: HWND) -> String {
    unsafe { window_text(hwnd) }
}

pub(super) fn process_image_names() -> std::collections::HashMap<u32, String> {
    let mut names = std::collections::HashMap::new();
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

pub(super) fn process_image_name(pid: u32) -> Option<String> {
    process_image_names().remove(&pid)
}

/// A window's visible frame, in physical desktop pixels.
pub(super) fn visible_frame(hwnd: HWND) -> Option<RECT> {
    let mut frame = RECT::default();
    let size = std::mem::size_of::<RECT>() as u32;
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
    let rect = unsafe { GetWindowRect(hwnd, &mut fallback) };
    rect.ok().map(|_| fallback)
}

pub(super) fn read_window_class(hwnd: HWND) -> String {
    unsafe { class_name(hwnd) }
}
