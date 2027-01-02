//! Self-contained Windows UIA/Win32 CI integration tests.
//!
//! Spawns a disposable pure-Rust Win32 window on a dedicated UI thread so UIA
//! COM calls from the test thread never deadlock and tests do not depend on
//! third-party windows or PowerShell/WinForms startup. Runs on GitHub Actions
//! `windows-latest` (`rust-windows` job) and fails diagnostically if the
//! runner lacks an interactive desktop.

use std::sync::mpsc;
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use windows::core::PCWSTR;
use windows::Win32::Foundation::{HINSTANCE, HWND, LPARAM, LRESULT, WPARAM};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::UI::Input::KeyboardAndMouse::EnableWindow;
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DispatchMessageW, GetMessageW, PostMessageW, PostQuitMessage,
    RegisterClassW, ShowWindow, TranslateMessage, BS_AUTOCHECKBOX, ES_PASSWORD, MSG,
    SW_SHOWNOACTIVATE, WINDOW_EX_STYLE, WINDOW_STYLE, WM_CLOSE, WM_DESTROY, WNDCLASSW, WS_CHILD,
    WS_OVERLAPPEDWINDOW, WS_TABSTOP, WS_VISIBLE,
};

use super::tests::desktop_lock;
use super::*;
use crate::computer::Point;

fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(std::iter::once(0)).collect()
}

unsafe extern "system" fn fixture_wnd_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    match msg {
        WM_DESTROY => {
            unsafe { PostQuitMessage(0) };
            LRESULT(0)
        }
        _ => unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) },
    }
}

struct Win32FixtureWindow {
    hwnd: isize,
    thread: Option<JoinHandle<()>>,
}

impl Win32FixtureWindow {
    fn spawn(title: &str) -> Self {
        let title = title.to_string();
        let (tx, rx) = mpsc::channel::<Result<isize, String>>();
        let thread = thread::spawn(move || unsafe {
            let hmodule = match GetModuleHandleW(None) {
                Ok(m) => HINSTANCE(m.0),
                Err(err) => {
                    let _ = tx.send(Err(format!("GetModuleHandleW failed: {err}")));
                    return;
                }
            };
            let class_name = wide("PIComputerUseFixtureWindow");
            let wc = WNDCLASSW {
                lpfnWndProc: Some(fixture_wnd_proc),
                hInstance: hmodule,
                lpszClassName: PCWSTR(class_name.as_ptr()),
                ..Default::default()
            };
            let _ = RegisterClassW(&wc);

            let title_w = wide(&title);
            let hwnd = match CreateWindowExW(
                WINDOW_EX_STYLE(0),
                PCWSTR(class_name.as_ptr()),
                PCWSTR(title_w.as_ptr()),
                WS_OVERLAPPEDWINDOW,
                100,
                100,
                420,
                300,
                None,
                None,
                Some(hmodule),
                None,
            ) {
                Ok(h) => h,
                Err(err) => {
                    let _ = tx.send(Err(format!("CreateWindowExW failed: {err}")));
                    return;
                }
            };

            let btn_class = wide("BUTTON");
            let btn_text = wide("PI Fixture Click");
            let _ = CreateWindowExW(
                WINDOW_EX_STYLE(0),
                PCWSTR(btn_class.as_ptr()),
                PCWSTR(btn_text.as_ptr()),
                WS_CHILD | WS_VISIBLE | WS_TABSTOP,
                20,
                20,
                160,
                32,
                Some(hwnd),
                None,
                Some(hmodule),
                None,
            );

            let chk_text = wide("PI Fixture Toggle");
            let _ = CreateWindowExW(
                WINDOW_EX_STYLE(0),
                PCWSTR(btn_class.as_ptr()),
                PCWSTR(chk_text.as_ptr()),
                WS_CHILD | WS_VISIBLE | WS_TABSTOP | WINDOW_STYLE(BS_AUTOCHECKBOX as u32),
                200,
                20,
                180,
                32,
                Some(hwnd),
                None,
                Some(hmodule),
                None,
            );

            let edit_class = wide("EDIT");
            let edit_text = wide("initial");
            let _ = CreateWindowExW(
                WINDOW_EX_STYLE(0),
                PCWSTR(edit_class.as_ptr()),
                PCWSTR(edit_text.as_ptr()),
                WS_CHILD | WS_VISIBLE | WS_TABSTOP,
                20,
                70,
                240,
                28,
                Some(hwnd),
                None,
                Some(hmodule),
                None,
            );

            let pw_text = wide("");
            let _ = CreateWindowExW(
                WINDOW_EX_STYLE(0),
                PCWSTR(edit_class.as_ptr()),
                PCWSTR(pw_text.as_ptr()),
                WS_CHILD | WS_VISIBLE | WS_TABSTOP | WINDOW_STYLE(ES_PASSWORD as u32),
                20,
                116,
                240,
                28,
                Some(hwnd),
                None,
                Some(hmodule),
                None,
            );

            let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
            let _ = tx.send(Ok(hwnd.0 as isize));

            let mut msg = MSG::default();
            while GetMessageW(&mut msg, None, 0, 0).0 > 0 {
                let _ = TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
        });

        let hwnd = rx
            .recv_timeout(Duration::from_secs(10))
            .expect("fixture window thread timed out before reporting HWND")
            .expect("fixture window creation failed");
        Self {
            hwnd,
            thread: Some(thread),
        }
    }

    fn hwnd(&self) -> HWND {
        HWND(self.hwnd as *mut std::ffi::c_void)
    }

    fn close(mut self) {
        if let Some(handle) = self.thread.take() {
            unsafe {
                let _ = PostMessageW(Some(self.hwnd()), WM_CLOSE, WPARAM(0), LPARAM(0));
            }
            let _ = handle.join();
        }
    }
}

impl Drop for Win32FixtureWindow {
    fn drop(&mut self) {
        if let Some(handle) = self.thread.take() {
            unsafe {
                let _ = PostMessageW(Some(self.hwnd()), WM_CLOSE, WPARAM(0), LPARAM(0));
            }
            let _ = handle.join();
        }
    }
}

fn wait_for_fixture(desktop: &WindowsDesktop, hwnd: isize) -> RawTarget {
    let wanted = hwnd.to_string();
    let deadline = Instant::now() + Duration::from_secs(10);
    while Instant::now() < deadline {
        if let Ok(targets) = desktop.list_targets() {
            if let Some(found) = targets.into_iter().find(|t| t.target.target_id == wanted) {
                return found;
            }
        }
        thread::sleep(Duration::from_millis(50));
    }
    panic!(
        "fixture HWND {wanted} never appeared in EnumWindows \
         (session_id={:?}, wts_connect_state={:?}, input_desktop={:?})",
        super::ffi::process_session_id(std::process::id()),
        super::ffi::session_connect_state(),
        super::active_input_desktop_name(),
    );
}

#[test]
fn real_win32_fixture_verifies_uia_patterns_password_and_window_lifecycle() {
    let _guard = desktop_lock();
    let fixture = Win32FixtureWindow::spawn("PI Win32 CI Fixture");
    let desktop = WindowsDesktop::new();
    let raw = wait_for_fixture(&desktop, fixture.hwnd);

    let measured = desktop.measure(&raw.target).expect("measure fixture");
    assert!(measured.bounds.width > 0.0 && measured.bounds.height > 0.0);
    assert_eq!(measured.title, "PI Win32 CI Fixture");

    let tree = desktop.inspect(&raw.target, 64).expect("inspect fixture");
    assert!(
        tree.nodes.len() >= 4,
        "expected root + 3 child controls, got {} nodes",
        tree.nodes.len()
    );
    let button = tree
        .nodes
        .iter()
        .find(|n| n.role == "button" && n.label.as_deref() == Some("PI Fixture Click"))
        .expect("fixture button in UIA tree");
    let checkbox = tree
        .nodes
        .iter()
        .find(|n| n.role == "checkbox" && n.label.as_deref() == Some("PI Fixture Toggle"))
        .expect("fixture checkbox in UIA tree");
    assert!(
        checkbox.actions.contains(&ActionKind::Click),
        "checkbox with TogglePattern must advertise Click"
    );
    let edits: Vec<_> = tree.nodes.iter().filter(|n| n.role == "edit").collect();
    assert!(
        edits.len() >= 2,
        "expected normal edit and password edit in UIA tree, found {}",
        edits.len()
    );
    let normal_edit = edits
        .iter()
        .find(|n| n.has_value && n.actions.contains(&ActionKind::SetValue))
        .expect("normal edit advertises has_value + SetValue");
    let password_edit = edits
        .iter()
        .find(|n| !n.has_value && !n.actions.contains(&ActionKind::SetValue))
        .expect("password edit withholds has_value and SetValue");
    assert!(
        !password_edit.actions.contains(&ActionKind::LongPress),
        "password edit must not advertise long_press"
    );

    let invoke = Action {
        kind: Some(ActionKind::Click),
        uid: Some(button.uid.clone()),
        ..Default::default()
    };
    let dispatched = desktop
        .perform(&raw.target, Some(&button.uid), &invoke)
        .expect("invoke fixture button");
    assert!(matches!(
        dispatched,
        Dispatch::Complete(Dispatched::AccessibilityAction)
    ));

    let toggle = Action {
        kind: Some(ActionKind::Click),
        uid: Some(checkbox.uid.clone()),
        ..Default::default()
    };
    let dispatched = desktop
        .perform(&raw.target, Some(&checkbox.uid), &toggle)
        .expect("toggle fixture checkbox via TogglePattern");
    assert!(matches!(
        dispatched,
        Dispatch::Complete(Dispatched::AccessibilityAction)
    ));

    let set_ok = Action {
        kind: Some(ActionKind::SetValue),
        uid: Some(normal_edit.uid.clone()),
        text: Some("updated-from-uia".into()),
        ..Default::default()
    };
    let dispatched = desktop
        .perform(&raw.target, Some(&normal_edit.uid), &set_ok)
        .expect("set_value on normal edit");
    assert!(matches!(
        dispatched,
        Dispatch::Complete(Dispatched::AccessibilityAction)
    ));

    let set_pw = Action {
        kind: Some(ActionKind::SetValue),
        uid: Some(password_edit.uid.clone()),
        text: Some("secret".into()),
        ..Default::default()
    };
    assert_eq!(
        desktop
            .perform(&raw.target, Some(&password_edit.uid), &set_pw)
            .unwrap_err(),
        DesktopError::SecureInput
    );

    // Disabling the window (e.g. modal dialog) refuses physical coordinate click.
    unsafe {
        let _ = EnableWindow(fixture.hwnd(), false);
    }
    let coord_click = Action {
        kind: Some(ActionKind::Click),
        point: Some(Point { x: 40.0, y: 30.0 }),
        ..Default::default()
    };
    assert_eq!(
        desktop
            .perform(&raw.target, None, &coord_click)
            .unwrap_err(),
        DesktopError::NotActionable
    );
    unsafe {
        let _ = EnableWindow(fixture.hwnd(), true);
    }

    // Closing the window turns subsequent measure and perform into TargetGone.
    fixture.close();
    let deadline = Instant::now() + Duration::from_secs(5);
    while desktop.measure(&raw.target).is_ok() && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(25));
    }
    assert_eq!(
        desktop.measure(&raw.target).unwrap_err(),
        DesktopError::TargetGone
    );
    assert_eq!(
        desktop
            .perform(&raw.target, Some(&button.uid), &invoke)
            .unwrap_err(),
        DesktopError::TargetGone
    );
}
