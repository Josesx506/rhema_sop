//! Live Viewer: a read-only web page that mirrors the slide currently on air.
//!
//! When the projector fails, people on the same network open this page on
//! their phones and keep reading along. It runs on its own port with its own
//! router, separate from the remote-control API in [`crate::http`]: that one
//! accepts commands, while this URL is handed to the whole congregation, so it
//! serves exactly three read-only routes and nothing else.

use std::convert::Infallible;
use std::net::{Ipv4Addr, SocketAddr};
use std::sync::Arc;
use std::time::Duration;

use axum::{
    extract::State as AxumState,
    http::{header, HeaderValue},
    response::{
        sse::{Event, KeepAlive, Sse},
        Html, IntoResponse, Response,
    },
    routing::get,
    Json, Router,
};
use futures_util::stream::{self, Stream};
use serde::{Deserialize, Serialize};
use tokio::sync::watch;

use crate::error::CommandError;

/// The viewer page, embedded so the server has no files to find at runtime.
pub const LIVE_VIEWER_HTML: &str = include_str!("live_viewer.html");

/// How often an idle SSE stream sends a keep-alive comment.
const SSE_KEEP_ALIVE: Duration = Duration::from_secs(15);

/// How long an `EventSource` waits before reconnecting after a drop.
const SSE_RETRY: Duration = Duration::from_secs(2);

// --- Data model ---

/// One run of text on a slide: a verse of scripture or a line of a song.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveSegment {
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verse_number: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub break_after: Option<bool>,
}

/// The text currently on air.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveSlide {
    pub reference: String,
    pub segments: Vec<LiveSegment>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub footer_label: Option<String>,
}

/// What the viewer shows. `seq` increases by one every time `slide` changes,
/// so clients can drop duplicates. `slide` is `null` when nothing is on air.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveState {
    pub seq: u64,
    pub slide: Option<LiveSlide>,
}

/// The shared, cheaply cloneable source of truth for the viewer.
///
/// Lives for the whole app session, independent of whether a server is
/// running, so a server started later serves the current slide immediately.
#[derive(Clone)]
pub struct LiveFeed {
    tx: Arc<watch::Sender<LiveState>>,
}

impl LiveFeed {
    pub fn new() -> Self {
        let (tx, _rx) = watch::channel(LiveState::default());
        Self { tx: Arc::new(tx) }
    }

    /// Replace the slide on air. Bumps `seq` and wakes subscribers only when
    /// the slide differs from the current one. Returns whether it changed.
    pub fn set_slide(&self, slide: Option<LiveSlide>) -> bool {
        self.tx.send_if_modified(|state| {
            if state.slide == slide {
                return false;
            }
            state.slide = slide;
            state.seq += 1;
            true
        })
    }

    /// A copy of the current state.
    pub fn current(&self) -> LiveState {
        self.tx.borrow().clone()
    }

    /// A receiver that is notified on every change.
    pub fn subscribe(&self) -> watch::Receiver<LiveState> {
        self.tx.subscribe()
    }
}

impl Default for LiveFeed {
    fn default() -> Self {
        Self::new()
    }
}

// --- Server ---

/// Configuration for the Live Viewer server.
#[derive(Debug, Clone)]
pub struct LiveConfig {
    pub port: u16,
    pub host: String,
}

impl Default for LiveConfig {
    fn default() -> Self {
        Self {
            port: 8090,
            host: "0.0.0.0".into(),
        }
    }
}

/// Handle to a running Live Viewer server. Call `stop()` to shut it down.
pub struct LiveHandle {
    shutdown_tx: Option<watch::Sender<bool>>,
}

impl LiveHandle {
    /// Signal the server to stop. Open SSE streams end, then it exits.
    pub fn stop(&mut self) {
        if let Some(tx) = self.shutdown_tx.take() {
            let _ = tx.send(true);
        }
    }

    /// Whether the server has not been told to stop yet.
    pub fn is_active(&self) -> bool {
        self.shutdown_tx.is_some()
    }
}

impl Drop for LiveHandle {
    fn drop(&mut self) {
        self.stop();
    }
}

/// Result of starting the Live Viewer server.
pub struct LiveStartResult {
    pub handle: LiveHandle,
    pub bound_port: u16,
    /// Resolves when the server task has fully exited. Mostly for tests.
    pub finished: tokio::task::JoinHandle<()>,
}

#[derive(Clone)]
struct LiveAppState {
    feed: LiveFeed,
    shutdown_rx: watch::Receiver<bool>,
}

/// Start the Live Viewer server.
///
/// Routes: `GET /` (page), `GET /api/v1/live` (JSON), `GET /api/v1/live/events`
/// (SSE). Everything else is 404 (or 405 for the wrong method on a known path).
///
/// # Errors
///
/// Returns `CommandError::DispatchFailed` if the address is invalid or the
/// TCP listener cannot bind (for example, the port is in use).
pub async fn start_live_server(
    config: LiveConfig,
    feed: LiveFeed,
) -> Result<LiveStartResult, CommandError> {
    let bind_addr: SocketAddr = format!("{}:{}", config.host, config.port)
        .parse()
        .map_err(|e| CommandError::DispatchFailed(format!("Invalid bind address: {e}")))?;

    let listener = tokio::net::TcpListener::bind(bind_addr)
        .await
        .map_err(|e| {
            CommandError::DispatchFailed(format!("Failed to bind Live Viewer on {bind_addr}: {e}"))
        })?;

    let bound_port = listener.local_addr().map_or(config.port, |a| a.port());

    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let app = router(LiveAppState {
        feed,
        shutdown_rx: shutdown_rx.clone(),
    });

    let finished = tokio::spawn(async move {
        log::info!("Live Viewer started on {bind_addr} (port {bound_port})");

        let mut rx = shutdown_rx;
        axum::serve(listener, app)
            .with_graceful_shutdown(async move {
                wait_for_shutdown(&mut rx).await;
                log::info!("Live Viewer shutting down");
            })
            .await
            .unwrap_or_else(|e| log::error!("Live Viewer server error: {e}"));

        log::info!("Live Viewer stopped");
    });

    Ok(LiveStartResult {
        handle: LiveHandle {
            shutdown_tx: Some(shutdown_tx),
        },
        bound_port,
        finished,
    })
}

fn router(state: LiveAppState) -> Router {
    Router::new()
        .route("/", get(page_handler))
        .route("/api/v1/live", get(state_handler))
        .route("/api/v1/live/events", get(events_handler))
        .layer(axum::middleware::map_response(no_store))
        .with_state(state)
}

/// Resolves once shutdown is requested or the handle is gone.
async fn wait_for_shutdown(rx: &mut watch::Receiver<bool>) {
    while !*rx.borrow_and_update() {
        if rx.changed().await.is_err() {
            break;
        }
    }
}

async fn no_store(mut response: Response) -> Response {
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

async fn page_handler() -> Html<&'static str> {
    // `Html` sets `Content-Type: text/html; charset=utf-8`.
    Html(LIVE_VIEWER_HTML)
}

async fn state_handler(AxumState(state): AxumState<LiveAppState>) -> Json<LiveState> {
    Json(state.feed.current())
}

async fn events_handler(AxumState(state): AxumState<LiveAppState>) -> impl IntoResponse {
    let stream = live_event_stream(state.feed.subscribe(), state.shutdown_rx);
    Sse::new(stream).keep_alive(KeepAlive::new().interval(SSE_KEEP_ALIVE))
}

/// Phases of one SSE client's stream.
enum StreamPhase {
    /// Nothing sent yet: send the current state.
    Initial,
    /// Waiting for the next change.
    Following,
}

/// Current state first, then one event per change, ending when the server
/// is told to shut down. Without that end, an open stream would keep
/// `with_graceful_shutdown` waiting forever.
fn live_event_stream(
    feed_rx: watch::Receiver<LiveState>,
    shutdown_rx: watch::Receiver<bool>,
) -> impl Stream<Item = Result<Event, Infallible>> {
    stream::unfold(
        (feed_rx, shutdown_rx, StreamPhase::Initial),
        |(mut feed_rx, mut shutdown_rx, phase)| async move {
            if *shutdown_rx.borrow() {
                return None;
            }
            match phase {
                StreamPhase::Initial => {
                    let current = feed_rx.borrow_and_update().clone();
                    let event = state_event(&current).retry(SSE_RETRY);
                    Some((Ok(event), (feed_rx, shutdown_rx, StreamPhase::Following)))
                }
                StreamPhase::Following => {
                    tokio::select! {
                        changed = feed_rx.changed() => {
                            changed.ok()?;
                            let current = feed_rx.borrow_and_update().clone();
                            let event = state_event(&current);
                            Some((Ok(event), (feed_rx, shutdown_rx, StreamPhase::Following)))
                        }
                        () = wait_for_shutdown(&mut shutdown_rx) => None,
                    }
                }
            }
        },
    )
}

fn state_event(state: &LiveState) -> Event {
    // Serializing these plain structs cannot fail; fall back to an empty
    // event rather than tearing down the stream if it somehow does.
    Event::default().json_data(state).unwrap_or_else(|e| {
        log::error!("Live Viewer: failed to serialize state: {e}");
        Event::default().comment("serialize-error")
    })
}

// --- Viewer URLs ---

/// Ordering rank for an address: lower is listed first. `None` means skip.
fn address_rank(ip: Ipv4Addr) -> Option<u8> {
    if ip.is_loopback() || ip.is_link_local() || ip.is_unspecified() || ip.is_multicast() {
        return None;
    }
    let [a, b, ..] = ip.octets();
    Some(match (a, b) {
        (192, 168) => 0,
        (10, _) => 1,
        (172, 16..=31) => 2,
        _ => 3,
    })
}

/// Viewer URLs for the given addresses: loopback, link-local (169.254.x),
/// unspecified and duplicate addresses are dropped, private ranges
/// (192.168/16, 10/8, 172.16/12) come first, and the input order is kept
/// within each group.
pub fn viewer_urls_for(ips: impl IntoIterator<Item = Ipv4Addr>, port: u16) -> Vec<String> {
    let mut ranked: Vec<(u8, Ipv4Addr)> = Vec::new();
    for ip in ips {
        if let Some(rank) = address_rank(ip) {
            if !ranked.iter().any(|&(_, seen)| seen == ip) {
                ranked.push((rank, ip));
            }
        }
    }
    ranked.sort_by_key(|&(rank, _)| rank);
    ranked
        .into_iter()
        .map(|(_, ip)| format!("http://{ip}:{port}/"))
        .collect()
}

/// IPv4 addresses of this machine's network interfaces. Reads the interface
/// table directly, so it works on a LAN with no internet route.
pub fn local_ipv4_addresses() -> Vec<Ipv4Addr> {
    match if_addrs::get_if_addrs() {
        Ok(interfaces) => interfaces
            .into_iter()
            .filter(|iface| iface.oper_status != if_addrs::IfOperStatus::Down)
            .filter_map(|iface| match iface.addr {
                if_addrs::IfAddr::V4(v4) => Some(v4.ip),
                if_addrs::IfAddr::V6(_) => None,
            })
            .collect(),
        Err(e) => {
            log::warn!("Live Viewer: could not list network interfaces: {e}");
            Vec::new()
        }
    }
}

/// Viewer URLs for this machine on `port`.
pub fn local_viewer_urls(port: u16) -> Vec<String> {
    viewer_urls_for(local_ipv4_addresses(), port)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    fn slide(reference: &str, text: &str) -> LiveSlide {
        LiveSlide {
            reference: reference.into(),
            segments: vec![LiveSegment {
                text: text.into(),
                verse_number: Some(16),
                break_after: None,
            }],
            footer_label: None,
        }
    }

    async fn start(feed: LiveFeed) -> LiveStartResult {
        let config = LiveConfig {
            port: 0,
            host: "127.0.0.1".into(),
        };
        let result = start_live_server(config, feed).await.expect("should bind");
        tokio::time::sleep(Duration::from_millis(50)).await;
        result
    }

    /// Send a raw HTTP request and return the whole response.
    async fn raw_http_request(port: u16, method: &str, path: &str) -> String {
        let mut stream = tokio::net::TcpStream::connect(format!("127.0.0.1:{port}"))
            .await
            .expect("connect");
        let request = format!(
            "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
        );
        stream.write_all(request.as_bytes()).await.expect("write");
        let mut response = String::new();
        stream.read_to_string(&mut response).await.expect("read");
        response
    }

    fn body_of(response: &str) -> &str {
        response.split_once("\r\n\r\n").map_or("", |(_, body)| body)
    }

    /// An open SSE connection that reads `data:` lines one at a time.
    struct SseClient {
        stream: tokio::net::TcpStream,
        buf: String,
    }

    impl SseClient {
        async fn connect(port: u16) -> Self {
            let mut stream = tokio::net::TcpStream::connect(format!("127.0.0.1:{port}"))
                .await
                .expect("connect");
            let request = format!(
                "GET /api/v1/live/events HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAccept: text/event-stream\r\n\r\n"
            );
            stream.write_all(request.as_bytes()).await.expect("write");
            Self {
                stream,
                buf: String::new(),
            }
        }

        /// Read until the buffer holds `needle`, or panic after a timeout.
        async fn read_until(&mut self, needle: &str) {
            let deadline = Duration::from_secs(3);
            tokio::time::timeout(deadline, async {
                let mut chunk = [0u8; 4096];
                while !self.buf.contains(needle) {
                    let n = self.stream.read(&mut chunk).await.expect("read");
                    assert!(
                        n > 0,
                        "connection closed before {needle:?}; got {}",
                        self.buf
                    );
                    self.buf.push_str(&String::from_utf8_lossy(&chunk[..n]));
                }
            })
            .await
            .unwrap_or_else(|_| panic!("timed out waiting for {needle:?}; got {}", self.buf));
        }

        /// Parsed `LiveState`s from every `data:` line received so far.
        fn states(&self) -> Vec<LiveState> {
            self.buf
                .lines()
                .filter_map(|line| line.strip_prefix("data:"))
                .map(|data| serde_json::from_str(data.trim()).expect("valid LiveState json"))
                .collect()
        }
    }

    // --- Feed ---

    #[test]
    fn seq_increments_on_change_only() {
        let feed = LiveFeed::new();
        assert_eq!(
            feed.current(),
            LiveState {
                seq: 0,
                slide: None
            }
        );

        assert!(feed.set_slide(Some(slide("John 3:16", "For God so loved"))));
        assert_eq!(feed.current().seq, 1);

        // Identical re-push: no bump, no wake-up.
        let rx = feed.subscribe();
        assert!(!feed.set_slide(Some(slide("John 3:16", "For God so loved"))));
        assert_eq!(feed.current().seq, 1);
        assert!(!rx.has_changed().unwrap());

        assert!(feed.set_slide(Some(slide("John 3:17", "For God sent not"))));
        assert_eq!(feed.current().seq, 2);
        assert!(rx.has_changed().unwrap());

        assert!(feed.set_slide(None));
        assert_eq!(
            feed.current(),
            LiveState {
                seq: 3,
                slide: None
            }
        );
        assert!(!feed.set_slide(None));
        assert_eq!(feed.current().seq, 3);
    }

    #[test]
    fn json_is_camel_case_and_omits_none() {
        let state = LiveState {
            seq: 7,
            slide: Some(LiveSlide {
                reference: "Amazing Grace".into(),
                segments: vec![
                    LiveSegment {
                        text: "Amazing grace".into(),
                        verse_number: None,
                        break_after: Some(true),
                    },
                    LiveSegment {
                        text: "In the beginning".into(),
                        verse_number: Some(1),
                        break_after: None,
                    },
                ],
                footer_label: Some("Hymn".into()),
            }),
        };
        let json = serde_json::to_string(&state).unwrap();
        assert_eq!(
            json,
            r#"{"seq":7,"slide":{"reference":"Amazing Grace","segments":[{"text":"Amazing grace","breakAfter":true},{"text":"In the beginning","verseNumber":1}],"footerLabel":"Hymn"}}"#
        );

        let bare = LiveSlide {
            reference: "R".into(),
            segments: vec![LiveSegment {
                text: "t".into(),
                verse_number: None,
                break_after: None,
            }],
            footer_label: None,
        };
        assert_eq!(
            serde_json::to_string(&bare).unwrap(),
            r#"{"reference":"R","segments":[{"text":"t"}]}"#
        );

        let empty = serde_json::to_string(&LiveState::default()).unwrap();
        assert_eq!(empty, r#"{"seq":0,"slide":null}"#);
    }

    #[test]
    fn slide_deserializes_from_frontend_shape() {
        let parsed: LiveSlide = serde_json::from_str(
            r#"{"reference":"Ps 23:1","segments":[{"text":"The Lord","verseNumber":1,"breakAfter":false}],"footerLabel":null}"#,
        )
        .unwrap();
        assert_eq!(parsed.segments[0].verse_number, Some(1));
        assert_eq!(parsed.segments[0].break_after, Some(false));
        assert_eq!(parsed.footer_label, None);
    }

    // --- Page ---

    #[test]
    fn embedded_page_has_no_external_resources() {
        let page = LIVE_VIEWER_HTML.to_ascii_lowercase();
        assert!(!page.contains("http://"), "page references http://");
        assert!(!page.contains("https://"), "page references https://");
        assert!(
            !page.contains("src=\"//"),
            "page has a protocol-relative src"
        );
        assert!(
            !page.contains("href=\"//"),
            "page has a protocol-relative href"
        );
        assert!(!page.contains("@import"), "page imports a stylesheet");
        assert!(page.contains("<meta name=\"viewport\""));
        assert!(page.contains("/api/v1/live/events"));
        assert!(!page.contains("innerhtml"), "page must not use innerHTML");
    }

    // --- Server ---

    #[tokio::test]
    async fn live_server_binds_and_stops() {
        let mut result = start(LiveFeed::new()).await;
        assert!(result.bound_port > 0);
        assert!(result.handle.is_active());

        result.handle.stop();
        assert!(!result.handle.is_active());
        tokio::time::timeout(Duration::from_secs(3), result.finished)
            .await
            .expect("server should exit after stop")
            .unwrap();
    }

    #[tokio::test]
    async fn root_serves_viewer_page() {
        let result = start(LiveFeed::new()).await;
        let resp = raw_http_request(result.bound_port, "GET", "/").await;
        assert!(resp.starts_with("HTTP/1.1 200"), "got: {resp}");
        let lower = resp.to_ascii_lowercase();
        assert!(
            lower.contains("content-type: text/html; charset=utf-8"),
            "got: {resp}"
        );
        assert!(lower.contains("cache-control: no-store"), "got: {resp}");
        assert!(
            !lower.contains("access-control-allow-origin"),
            "no CORS: {resp}"
        );
        assert_eq!(body_of(&resp), LIVE_VIEWER_HTML);
    }

    #[tokio::test]
    async fn state_endpoint_reflects_feed() {
        let feed = LiveFeed::new();
        let result = start(feed.clone()).await;
        let port = result.bound_port;

        let resp = raw_http_request(port, "GET", "/api/v1/live").await;
        assert!(resp.starts_with("HTTP/1.1 200"), "got: {resp}");
        assert!(resp
            .to_ascii_lowercase()
            .contains("cache-control: no-store"));
        assert!(resp
            .to_ascii_lowercase()
            .contains("content-type: application/json"));
        assert_eq!(body_of(&resp), r#"{"seq":0,"slide":null}"#);

        feed.set_slide(Some(slide("John 3:16", "For God so loved")));
        let resp = raw_http_request(port, "GET", "/api/v1/live").await;
        assert_eq!(
            body_of(&resp),
            r#"{"seq":1,"slide":{"reference":"John 3:16","segments":[{"text":"For God so loved","verseNumber":16}]}}"#
        );
    }

    #[tokio::test]
    async fn slide_set_before_start_is_served() {
        let feed = LiveFeed::new();
        feed.set_slide(Some(slide("Gen 1:1", "In the beginning")));
        let result = start(feed).await;
        let resp = raw_http_request(result.bound_port, "GET", "/api/v1/live").await;
        assert!(body_of(&resp).contains("In the beginning"), "got: {resp}");
    }

    #[tokio::test]
    async fn sse_sends_initial_state_then_updates_then_clear() {
        let feed = LiveFeed::new();
        feed.set_slide(Some(slide("John 3:16", "For God so loved")));
        let result = start(feed.clone()).await;

        let mut client = SseClient::connect(result.bound_port).await;
        client
            .read_until(r#""For God so loved","verseNumber":16}]}}"#)
            .await;
        let head = client.buf.to_ascii_lowercase();
        assert!(head.starts_with("http/1.1 200"), "got: {}", client.buf);
        assert!(head.contains("content-type: text/event-stream"));
        assert!(head.contains("cache-control: no-store"));
        assert!(head.contains("retry:"), "initial event sets retry");

        // Identical push must not produce an event; the next real change must.
        feed.set_slide(Some(slide("John 3:16", "For God so loved")));
        feed.set_slide(Some(slide("John 3:17", "For God sent not")));
        client
            .read_until(r#""For God sent not","verseNumber":16}]}}"#)
            .await;

        feed.set_slide(None);
        client.read_until(r#"{"seq":3,"slide":null}"#).await;

        let states = client.states();
        assert_eq!(
            states,
            vec![
                LiveState {
                    seq: 1,
                    slide: Some(slide("John 3:16", "For God so loved")),
                },
                LiveState {
                    seq: 2,
                    slide: Some(slide("John 3:17", "For God sent not")),
                },
                LiveState {
                    seq: 3,
                    slide: None
                },
            ]
        );
    }

    #[tokio::test]
    async fn shutdown_completes_with_open_sse_client() {
        let result = start(LiveFeed::new()).await;
        let LiveStartResult {
            mut handle,
            bound_port,
            finished,
        } = result;

        let mut client = SseClient::connect(bound_port).await;
        client.read_until(r#"{"seq":0,"slide":null}"#).await;

        handle.stop();
        tokio::time::timeout(Duration::from_secs(3), finished)
            .await
            .expect("server must exit while an SSE client is connected")
            .unwrap();

        // The client's connection is closed rather than left hanging.
        let mut rest = Vec::new();
        tokio::time::timeout(Duration::from_secs(3), client.stream.read_to_end(&mut rest))
            .await
            .expect("client connection should close")
            .ok();

        // And nothing is listening any more.
        assert!(
            tokio::net::TcpStream::connect(format!("127.0.0.1:{bound_port}"))
                .await
                .is_err()
        );
    }

    #[tokio::test]
    async fn dropping_handle_stops_server() {
        let result = start(LiveFeed::new()).await;
        let LiveStartResult {
            handle, finished, ..
        } = result;
        drop(handle);
        tokio::time::timeout(Duration::from_secs(3), finished)
            .await
            .expect("server should exit when its handle is dropped")
            .unwrap();
    }

    #[tokio::test]
    async fn command_and_unknown_routes_are_not_served() {
        let result = start(LiveFeed::new()).await;
        let port = result.bound_port;

        for (method, path) in [
            ("POST", "/api/v1/command"),
            ("POST", "/api/v1/control"),
            ("GET", "/api/v1/command"),
            ("GET", "/api/v1/status"),
            ("GET", "/api/v1/health"),
            ("GET", "/index.html"),
            ("GET", "/api/v1/live/other"),
        ] {
            let resp = raw_http_request(port, method, path).await;
            assert!(resp.starts_with("HTTP/1.1 404"), "{method} {path}: {resp}");
            assert!(
                resp.to_ascii_lowercase()
                    .contains("cache-control: no-store"),
                "{method} {path}: {resp}"
            );
        }

        for (method, path) in [
            ("POST", "/"),
            ("POST", "/api/v1/live"),
            ("PUT", "/api/v1/live"),
            ("DELETE", "/api/v1/live"),
            ("POST", "/api/v1/live/events"),
        ] {
            let resp = raw_http_request(port, method, path).await;
            assert!(resp.starts_with("HTTP/1.1 405"), "{method} {path}: {resp}");
        }
    }

    #[tokio::test]
    async fn port_conflict_returns_error() {
        let first = start(LiveFeed::new()).await;
        let config = LiveConfig {
            port: first.bound_port,
            host: "127.0.0.1".into(),
        };
        let second = start_live_server(config, LiveFeed::new()).await;
        let Err(err) = second else {
            panic!("second server on the same port should fail");
        };
        assert!(
            err.to_string().contains("Failed to bind Live Viewer"),
            "{err}"
        );

        // The first server is unaffected.
        let resp = raw_http_request(first.bound_port, "GET", "/api/v1/live").await;
        assert!(resp.starts_with("HTTP/1.1 200"), "got: {resp}");
    }

    #[tokio::test]
    async fn invalid_host_returns_error() {
        let config = LiveConfig {
            port: 0,
            host: "not an address".into(),
        };
        assert!(start_live_server(config, LiveFeed::new()).await.is_err());
    }

    #[test]
    fn default_config_is_public_8090() {
        let config = LiveConfig::default();
        assert_eq!(config.port, 8090);
        assert_eq!(config.host, "0.0.0.0");
    }

    // --- URLs ---

    #[test]
    fn viewer_urls_put_private_ranges_first_and_skip_unusable() {
        let ips = [
            Ipv4Addr::new(100, 64, 1, 2),   // CGNAT / VPN
            Ipv4Addr::LOCALHOST,            // loopback
            Ipv4Addr::new(172, 20, 0, 5),   // private 172.16/12
            Ipv4Addr::new(169, 254, 10, 1), // link-local
            Ipv4Addr::new(10, 0, 0, 7),     // private 10/8
            Ipv4Addr::new(192, 168, 1, 20), // private 192.168/16
            Ipv4Addr::new(172, 32, 0, 1),   // NOT private
            Ipv4Addr::UNSPECIFIED,          // unspecified
            Ipv4Addr::new(192, 168, 1, 20), // duplicate
            Ipv4Addr::new(192, 168, 50, 3), // second 192.168, keeps order
        ];
        assert_eq!(
            viewer_urls_for(ips, 8090),
            vec![
                "http://192.168.1.20:8090/",
                "http://192.168.50.3:8090/",
                "http://10.0.0.7:8090/",
                "http://172.20.0.5:8090/",
                "http://100.64.1.2:8090/",
                "http://172.32.0.1:8090/",
            ]
        );
    }

    #[test]
    fn viewer_urls_empty_when_only_loopback() {
        assert!(viewer_urls_for([Ipv4Addr::LOCALHOST], 8090).is_empty());
        assert!(viewer_urls_for([], 8090).is_empty());
    }

    #[test]
    fn local_viewer_urls_never_include_loopback() {
        // Machine-dependent contents, but these invariants always hold.
        for url in local_viewer_urls(8090) {
            assert!(url.starts_with("http://"));
            assert!(url.ends_with(":8090/"));
            assert!(!url.contains("127.0.0.1"));
            assert!(!url.contains("169.254."));
        }
    }
}
