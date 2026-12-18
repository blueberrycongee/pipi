//! Native Dock / taskbar app icon switcher for pipi (`pipi-app-icon`).
//!
//! Exposes a minimal flat JS module:
//! - `isAppIconSupported(): boolean`
//! - `setAppIcon(pngBytes: Uint8Array): boolean`
//! - `resetAppIcon(): boolean`
//!
//! Supported on desktop macOS (AppKit Dock icon) and Windows (Win32 `WM_SETICON`
//! for all top-level windows of the current process). Safely no-ops returning
//! `false` on Linux, iOS, Android, Web, terminal hosts, and headless `nsh test`.

#[cfg(target_os = "macos")]
mod macos;
#[cfg(target_os = "windows")]
mod windows;

#[cfg(any(target_os = "macos", target_os = "windows"))]
use nsh_core::platform::Os;
use nsh_core::{platform::Idiom, prelude::*};
// Keep Cargo feature unification for `nsh-engine/updater` (longbridge/nsh#6677)
// linked without triggering `cargo::unused_dependencies`.
#[cfg(not(target_arch = "wasm32"))]
use nsh_engine as _;

const PNG_MAGIC: &[u8; 8] = b"\x89PNG\r\n\x1a\n";
const MAX_ICON_BYTES: usize = 8 * 1024 * 1024;

fn is_valid_png(bytes: &[u8]) -> bool {
    bytes.len() >= PNG_MAGIC.len()
        && bytes.len() <= MAX_ICON_BYTES
        && &bytes[..PNG_MAGIC.len()] == PNG_MAGIC
}

fn is_desktop_host(sys: &System) -> bool {
    let desktop_idiom = nsh_core::element::try_os().is_none()
        || nsh_core::element::idiom() == Idiom::Desktop;
    if !desktop_idiom {
        return false;
    }
    #[cfg(target_os = "macos")]
    {
        sys.os == Os::MacOs && macos::is_supported()
    }
    #[cfg(target_os = "windows")]
    {
        sys.os == Os::Windows && windows::is_supported()
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = sys;
        false
    }
}

/// Native macOS Dock and Windows taskbar icon controls.
#[module]
pub(crate) struct AppIcon;

#[module(flat)]
impl AppIcon {
    /// Returns whether live Dock / taskbar icon switching is supported in this host.
    pub(crate) fn is_app_icon_supported(sys: System) -> bool {
        is_desktop_host(&sys)
    }

    /// Replaces the running app's Dock / taskbar icon with the given PNG bytes.
    pub(crate) fn set_app_icon(png_bytes: Vec<u8>, sys: System) -> bool {
        if !is_desktop_host(&sys) || !is_valid_png(&png_bytes) {
            return false;
        }
        #[cfg(target_os = "macos")]
        {
            macos::set_app_icon(&png_bytes)
        }
        #[cfg(target_os = "windows")]
        {
            windows::set_app_icon(&png_bytes)
        }
        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
        {
            let _ = png_bytes;
            false
        }
    }

    /// Restores the app's bundled default icon on the Dock / taskbar.
    pub(crate) fn reset_app_icon(sys: System) -> bool {
        if !is_desktop_host(&sys) {
            return false;
        }
        #[cfg(target_os = "macos")]
        {
            macos::reset_app_icon()
        }
        #[cfg(target_os = "windows")]
        {
            windows::reset_app_icon()
        }
        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
        {
            false
        }
    }
}

#[native_module("pipi-app-icon")]
fn native(registry: &mut Registry) {
    registry.module::<AppIcon>();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_png_magic_and_size() {
        assert!(!is_valid_png(&[]));
        assert!(!is_valid_png(b"not-a-png"));
        assert!(is_valid_png(b"\x89PNG\r\n\x1a\nrest"));
    }

    #[test]
    fn headless_unit_test_reports_unsupported_safely() {
        let sys = System::default();
        assert!(!is_desktop_host(&sys));
    }
}
