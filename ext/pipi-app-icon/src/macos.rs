//! macOS AppKit Dock icon switching.
//!
//! Checks the AppKit `NSApp` global before touching the main queue so headless
//! tests and CLI processes without a running AppKit host return `false` safely
//! without initializing `NSApplication` or blocking on `DispatchQueue::main()`.

use dispatch2::DispatchQueue;
use objc2::{AnyThread as _, MainThreadMarker, runtime::AnyObject};
use objc2_app_kit::{NSApplication, NSImage};
use objc2_foundation::NSData;

unsafe extern "C" {
    static NSApp: *mut AnyObject;
}

/// Whether AppKit's `NSApplication` singleton has already been initialized by a GUI host.
pub(crate) fn is_supported() -> bool {
    // SAFETY: `NSApp` is AppKit's process-wide global pointer, null until a GUI host starts.
    unsafe { !NSApp.is_null() }
}

fn on_main_thread<R: Send>(f: impl FnOnce(MainThreadMarker) -> R + Send) -> R {
    if let Some(mtm) = MainThreadMarker::new() {
        f(mtm)
    } else {
        let mut slot = Some(f);
        let mut result: Option<R> = None;
        DispatchQueue::main().exec_sync(|| {
            let mtm = MainThreadMarker::new().expect("dispatch main queue runs on main thread");
            if let Some(task) = slot.take() {
                result = Some(task(mtm));
            }
        });
        result.expect("main queue closure executed")
    }
}

pub(crate) fn set_app_icon(png_bytes: &[u8]) -> bool {
    if !is_supported() {
        return false;
    }
    on_main_thread(|mtm| {
        let data = NSData::with_bytes(png_bytes);
        let Some(image) = NSImage::initWithData(NSImage::alloc(), &data) else {
            return false;
        };
        let app = NSApplication::sharedApplication(mtm);
        // SAFETY: Passing a valid `NSImage` updates the Dock tile icon on the main thread.
        unsafe { app.setApplicationIconImage(Some(&image)) };
        true
    })
}

pub(crate) fn reset_app_icon() -> bool {
    if !is_supported() {
        return false;
    }
    on_main_thread(|mtm| {
        let app = NSApplication::sharedApplication(mtm);
        // SAFETY: Passing `None` restores the bundle's default `.icns` icon on macOS.
        unsafe { app.setApplicationIconImage(None) };
        true
    })
}
