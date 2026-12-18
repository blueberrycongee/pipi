//! Windows taskbar & window icon switching via Win32 `CreateIconFromResourceEx`
//! and `WM_SETICON` across every top-level window belonging to the current process.

use std::sync::Mutex;

use windows::{
    Win32::{
        Foundation::{HINSTANCE, HWND, LPARAM, WPARAM},
        System::{LibraryLoader::GetModuleHandleW, Threading::GetCurrentProcessId},
        UI::WindowsAndMessaging::{
            CreateIconFromResourceEx, DestroyIcon, EnumWindows, GetSystemMetrics,
            GetWindowThreadProcessId, HICON, ICON_BIG, ICON_SMALL, IMAGE_FLAGS, IMAGE_ICON,
            LR_DEFAULTSIZE, LR_SHARED, LoadImageW, SM_CXICON, SM_CXSMICON, SM_CYICON, SM_CYSMICON,
            SendMessageW, WM_SETICON,
        },
    },
    core::{BOOL, PCWSTR},
};

const ICON_RESOURCE_VERSION: u32 = 0x0003_0000;

#[derive(Default)]
struct ActiveIcons {
    big: usize,
    small: usize,
}

static ACTIVE_ICONS: Mutex<ActiveIcons> = Mutex::new(ActiveIcons { big: 0, small: 0 });

struct ProbeState {
    pid: u32,
    found: bool,
}

unsafe extern "system" fn probe_window_proc(hwnd: HWND, lparam: LPARAM) -> BOOL {
    let state = unsafe { &mut *(lparam.0 as *mut ProbeState) };
    let mut win_pid = 0u32;
    unsafe { GetWindowThreadProcessId(hwnd, Some(&mut win_pid)) };
    if win_pid == state.pid {
        state.found = true;
        return BOOL(0);
    }
    BOOL(1)
}

struct ApplyState {
    pid: u32,
    big: isize,
    small: isize,
    updated: usize,
}

unsafe extern "system" fn apply_icon_proc(hwnd: HWND, lparam: LPARAM) -> BOOL {
    let state = unsafe { &mut *(lparam.0 as *mut ApplyState) };
    let mut win_pid = 0u32;
    unsafe { GetWindowThreadProcessId(hwnd, Some(&mut win_pid)) };
    if win_pid == state.pid {
        unsafe {
            SendMessageW(
                hwnd,
                WM_SETICON,
                Some(WPARAM(ICON_BIG as usize)),
                Some(LPARAM(state.big)),
            );
            SendMessageW(
                hwnd,
                WM_SETICON,
                Some(WPARAM(ICON_SMALL as usize)),
                Some(LPARAM(state.small)),
            );
        }
        state.updated += 1;
    }
    BOOL(1)
}

fn destroy_handle(raw: usize) {
    if raw != 0 {
        // SAFETY: `raw` was created by `CreateIconFromResourceEx` and is no longer referenced by any window.
        let _ = unsafe { DestroyIcon(HICON(raw as *mut core::ffi::c_void)) };
    }
}

fn create_png_icon(png_bytes: &[u8], cx: i32, cy: i32) -> Option<usize> {
    let flags = if cx > 0 && cy > 0 {
        IMAGE_FLAGS(0)
    } else {
        LR_DEFAULTSIZE
    };
    // SAFETY: `CreateIconFromResourceEx` accepts raw PNG data on Windows Vista+.
    let hicon = unsafe {
        CreateIconFromResourceEx(png_bytes, true, ICON_RESOURCE_VERSION, cx, cy, flags).ok()?
    };
    let raw = hicon.0 as usize;
    if raw == 0 { None } else { Some(raw) }
}

fn load_default_exe_icon(cx: i32, cy: i32) -> isize {
    let Ok(module) = (unsafe { GetModuleHandleW(PCWSTR::null()) }) else {
        return 0;
    };
    let instance = HINSTANCE::from(module);
    let flags = if cx > 0 && cy > 0 {
        LR_SHARED
    } else {
        LR_SHARED | LR_DEFAULTSIZE
    };
    // Resource ID 1 is the primary executable icon embedded by Windows app packaging.
    // SAFETY: `LR_SHARED` returns a system-managed handle that must not be destroyed.
    match unsafe { LoadImageW(Some(instance), PCWSTR(1 as *const u16), IMAGE_ICON, cx, cy, flags) }
    {
        Ok(handle) => handle.0 as isize,
        Err(_) => 0,
    }
}

/// Whether this Windows process owns at least one top-level window (false in headless tests).
pub(crate) fn is_supported() -> bool {
    let mut state = ProbeState {
        pid: unsafe { GetCurrentProcessId() },
        found: false,
    };
    let _ = unsafe {
        EnumWindows(
            Some(probe_window_proc),
            LPARAM(&mut state as *mut ProbeState as isize),
        )
    };
    state.found
}

pub(crate) fn set_app_icon(png_bytes: &[u8]) -> bool {
    let cx_big = unsafe { GetSystemMetrics(SM_CXICON) }.max(32);
    let cy_big = unsafe { GetSystemMetrics(SM_CYICON) }.max(32);
    let cx_small = unsafe { GetSystemMetrics(SM_CXSMICON) }.max(16);
    let cy_small = unsafe { GetSystemMetrics(SM_CYSMICON) }.max(16);

    let Some(big) = create_png_icon(png_bytes, cx_big, cy_big) else {
        return false;
    };
    let Some(small) = create_png_icon(png_bytes, cx_small, cy_small) else {
        destroy_handle(big);
        return false;
    };

    let mut state = ApplyState {
        pid: unsafe { GetCurrentProcessId() },
        big: big as isize,
        small: small as isize,
        updated: 0,
    };
    let _ = unsafe {
        EnumWindows(
            Some(apply_icon_proc),
            LPARAM(&mut state as *mut ApplyState as isize),
        )
    };

    if state.updated == 0 {
        destroy_handle(big);
        destroy_handle(small);
        return false;
    }

    let mut guard = ACTIVE_ICONS.lock().unwrap_or_else(|e| e.into_inner());
    let prev_big = std::mem::replace(&mut guard.big, big);
    let prev_small = std::mem::replace(&mut guard.small, small);
    drop(guard);

    destroy_handle(prev_big);
    destroy_handle(prev_small);
    true
}

pub(crate) fn reset_app_icon() -> bool {
    let cx_big = unsafe { GetSystemMetrics(SM_CXICON) }.max(32);
    let cy_big = unsafe { GetSystemMetrics(SM_CYICON) }.max(32);
    let cx_small = unsafe { GetSystemMetrics(SM_CXSMICON) }.max(16);
    let cy_small = unsafe { GetSystemMetrics(SM_CYSMICON) }.max(16);

    let default_big = load_default_exe_icon(cx_big, cy_big);
    let default_small = load_default_exe_icon(cx_small, cy_small);

    let mut state = ApplyState {
        pid: unsafe { GetCurrentProcessId() },
        big: default_big,
        small: default_small,
        updated: 0,
    };
    let _ = unsafe {
        EnumWindows(
            Some(apply_icon_proc),
            LPARAM(&mut state as *mut ApplyState as isize),
        )
    };

    let mut guard = ACTIVE_ICONS.lock().unwrap_or_else(|e| e.into_inner());
    let prev_big = std::mem::replace(&mut guard.big, 0);
    let prev_small = std::mem::replace(&mut guard.small, 0);
    drop(guard);

    destroy_handle(prev_big);
    destroy_handle(prev_small);
    state.updated > 0
}
