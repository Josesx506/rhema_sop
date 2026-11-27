//! Tauri commands for the Live Viewer: a read-only page phones on the same
//! network can open to follow the slide on air when the projector fails.

use std::sync::Mutex;

use tauri::State;

use rhema_api::{
    local_viewer_urls, start_live_server, LiveConfig, LiveFeed, LiveHandle, LiveSlide,
};

/// Port used when the frontend does not pass one.
const DEFAULT_LIVE_VIEWER_PORT: u16 = 8090;

/// Managed state for the Live Viewer.
///
/// The feed lives for the whole app session, so slides pushed while the
/// server is stopped are served as soon as it starts.
pub struct LiveViewerRuntime {
    handle: Option<LiveHandle>,
    bound_port: Option<u16>,
    feed: LiveFeed,
}

impl LiveViewerRuntime {
    pub fn new() -> Self {
        Self {
            handle: None,
            bound_port: None,
            feed: LiveFeed::new(),
        }
    }

    fn status(&self) -> LiveViewerStatus {
        match (self.handle.as_ref(), self.bound_port) {
            (Some(handle), Some(port)) if handle.is_active() => LiveViewerStatus {
                running: true,
                port: Some(port),
                urls: local_viewer_urls(port),
            },
            _ => LiveViewerStatus {
                running: false,
                port: None,
                urls: Vec::new(),
            },
        }
    }
}

impl Default for LiveViewerRuntime {
    fn default() -> Self {
        Self::new()
    }
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveViewerStatus {
    pub running: bool,
    pub port: Option<u16>,
    pub urls: Vec<String>,
}

/// Start the Live Viewer server (default port 8090).
#[tauri::command]
pub async fn start_live_viewer(
    state: State<'_, Mutex<LiveViewerRuntime>>,
    port: Option<u16>,
) -> Result<LiveViewerStatus, String> {
    let feed = {
        let runtime = state.lock().map_err(|e| e.to_string())?;
        if runtime.handle.is_some() {
            return Err("Live Viewer is already running".into());
        }
        runtime.feed.clone()
    };

    let config = LiveConfig {
        port: port.unwrap_or(DEFAULT_LIVE_VIEWER_PORT),
        host: "0.0.0.0".into(),
    };

    let result = start_live_server(config, feed)
        .await
        .map_err(|e| e.to_string())?;

    let mut runtime = state.lock().map_err(|e| e.to_string())?;
    if runtime.handle.is_some() {
        // Another start won the race while we were binding; dropping this
        // handle stops the server we just started.
        return Err("Live Viewer is already running".into());
    }
    runtime.handle = Some(result.handle);
    runtime.bound_port = Some(result.bound_port);

    log::info!("Live Viewer started on port {}", result.bound_port);
    Ok(runtime.status())
}

/// Stop the Live Viewer server.
#[tauri::command]
pub async fn stop_live_viewer(state: State<'_, Mutex<LiveViewerRuntime>>) -> Result<(), String> {
    let mut runtime = state.lock().map_err(|e| e.to_string())?;

    match runtime.handle.take() {
        Some(mut handle) => {
            handle.stop();
            runtime.bound_port = None;
            log::info!("Live Viewer stopped");
            Ok(())
        }
        None => Err("Live Viewer is not running".into()),
    }
}

/// Whether the Live Viewer is running, and the URLs phones can open.
#[tauri::command]
pub async fn get_live_viewer_status(
    state: State<'_, Mutex<LiveViewerRuntime>>,
) -> Result<LiveViewerStatus, String> {
    let runtime = state.lock().map_err(|e| e.to_string())?;
    Ok(runtime.status())
}

/// Set the slide shown on the Live Viewer (`None` clears it). Works whether
/// or not the server is running.
#[tauri::command]
pub async fn update_live_slide(
    state: State<'_, Mutex<LiveViewerRuntime>>,
    slide: Option<LiveSlide>,
) -> Result<(), String> {
    let runtime = state.lock().map_err(|e| e.to_string())?;
    runtime.feed.set_slide(slide);
    Ok(())
}
