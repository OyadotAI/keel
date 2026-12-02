//! Where a child webview — the Preview tab, a lane's Browser tab — sits in the window. One
//! door for every move, because the platforms do not agree on what a move is.
//!
//! macOS and Windows: Tauri's own `set_bounds`. Linux: Tauri packs a child webview into the
//! window's vertical box beside the page (`tauri-runtime-wry` builds it with `build_gtk(vbox)`,
//! and wry's `set_bounds` only acts on a webview whose parent is a `GtkFixed`), so a child asked
//! to sit at a rectangle instead took half the window and every later move did nothing. Here the
//! page is wrapped once in a `GtkOverlay` with a `GtkFixed` above it, and each child is moved
//! into that layer, where a position and a size mean what they say.
use tauri::{LogicalPosition, LogicalSize, Rect};

/// Take a webview Tauri has just added to the window and put it at `rect`. Elsewhere it is
/// already there: `add_child` placed it.
pub(crate) fn adopt(view: &tauri::Webview, rect: Rect) -> Result<(), String> {
    if cfg!(target_os = "linux") {
        return set_bounds(view, rect);
    }
    Ok(())
}

/// Position and size in one step, in the page's logical pixels.
pub(crate) fn set_bounds(view: &tauri::Webview, rect: Rect) -> Result<(), String> {
    #[cfg(target_os = "linux")]
    {
        let scale = scale(view);
        let at = rect.position.to_logical::<f64>(scale);
        let size = rect.size.to_logical::<f64>(scale);
        linux::apply(view, Some((at.x, at.y)), Some((size.width, size.height)))
    }
    #[cfg(not(target_os = "linux"))]
    view.set_bounds(rect).map_err(|e| e.to_string())
}

/// Move without resizing.
pub(crate) fn set_position(view: &tauri::Webview, at: LogicalPosition<f64>) -> Result<(), String> {
    #[cfg(target_os = "linux")]
    {
        linux::apply(view, Some((at.x, at.y)), None)
    }
    #[cfg(not(target_os = "linux"))]
    view.set_position(at).map_err(|e| e.to_string())
}

/// Resize without moving.
pub(crate) fn set_size(view: &tauri::Webview, size: LogicalSize<u32>) -> Result<(), String> {
    #[cfg(target_os = "linux")]
    {
        linux::apply(
            view,
            None,
            Some((f64::from(size.width), f64::from(size.height))),
        )
    }
    #[cfg(not(target_os = "linux"))]
    view.set_size(size).map_err(|e| e.to_string())
}

#[cfg(target_os = "linux")]
fn scale(view: &tauri::Webview) -> f64 {
    view.window().scale_factor().unwrap_or(1.0)
}

#[cfg(target_os = "linux")]
mod linux {
    use gtk::prelude::*;
    use std::cell::RefCell;

    thread_local! {
        /// Each window's box and the layer built over its page. GTK is one thread, and every
        /// caller arrives on it through `with_webview`.
        static LAYERS: RefCell<Vec<(gtk::Box, gtk::Fixed)>> = const { RefCell::new(Vec::new()) };
    }

    /// Move and/or resize `view`'s widget in its window's layer, on the GTK thread.
    pub(super) fn apply(
        view: &tauri::Webview,
        at: Option<(f64, f64)>,
        size: Option<(f64, f64)>,
    ) -> Result<(), String> {
        view.with_webview(move |platform| {
            let widget: gtk::Widget = platform.inner().upcast();
            let Some(layer) = layer(&widget) else { return };
            if let Some((width, height)) = size {
                widget.set_size_request(
                    width.round().max(1.0) as i32,
                    height.round().max(1.0) as i32,
                );
            }
            if let Some((x, y)) = at {
                layer.move_(&widget, x.round() as i32, y.round() as i32);
            }
        })
        .map_err(|e| e.to_string())
    }

    /// The layer `widget` lives in, moving it there from the window's box the first time.
    fn layer(widget: &gtk::Widget) -> Option<gtk::Fixed> {
        let parent = widget.parent()?;
        if let Ok(fixed) = parent.clone().downcast::<gtk::Fixed>() {
            return Some(fixed);
        }
        let container = parent.downcast::<gtk::Box>().ok()?;
        let fixed = known(&container).or_else(|| build(&container, widget))?;
        container.remove(widget);
        fixed.put(widget, 0, 0);
        widget.show();
        Some(fixed)
    }

    fn known(container: &gtk::Box) -> Option<gtk::Fixed> {
        LAYERS.with_borrow(|all| {
            all.iter()
                .find(|(owner, _)| owner == container)
                .map(|(_, fixed)| fixed.clone())
        })
    }

    /// Wrap the page — the box's other webview — in an overlay, with an empty layer above it
    /// that lets every click it does not cover through to the page.
    fn build(container: &gtk::Box, child: &gtk::Widget) -> Option<gtk::Fixed> {
        let page = container
            .children()
            .into_iter()
            .find(|c| c != child && c.type_().name() == "WebKitWebView")?;
        let position = container.child_position(&page);
        // Taking a widget out of its window clears the window's focus, and putting it back does
        // not return it: someone typing in the composer when an agent's first browser step
        // opened the tab would have typed into nothing until they clicked.
        let focused = page.has_focus();
        container.remove(&page);
        let overlay = gtk::Overlay::new();
        overlay.add(&page);
        let fixed = gtk::Fixed::new();
        overlay.add_overlay(&fixed);
        overlay.set_overlay_pass_through(&fixed, true);
        container.pack_start(&overlay, true, true, 0);
        container.reorder_child(&overlay, position);
        overlay.show_all();
        if focused {
            page.grab_focus();
        }
        LAYERS.with_borrow_mut(|all| {
            // A closed window's box has no toplevel left; its entry goes when the next is built.
            all.retain(|(owner, _)| owner.toplevel().is_some_and(|t| t.is_toplevel()));
            all.push((container.clone(), fixed.clone()));
        });
        Some(fixed)
    }
}
