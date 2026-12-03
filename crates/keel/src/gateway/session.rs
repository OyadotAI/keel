//! One phone's session over the relay: a sealed connection carrying many requests at once.
//!
//! The rules a phone lives under are the gateway's network router and nothing else — a paired
//! token on every request, no pairing through a project, streams cut on revoke. So a relayed
//! request is not re-implemented here: each stream becomes a real HTTP connection over an
//! in-memory pipe, served by that same router, upgrades included. Whatever the router refuses a
//! phone on Wi-Fi, it refuses a phone on the relay, because it cannot tell them apart.
//!
//! Everything here is bounded, because the other side is a phone on a bad connection or
//! somebody who is not the phone at all: streams per session, bytes in flight per stream
//! (credit the phone grants as it reads), a request body's size, and how long a stream may wait
//! for credit before it is given up on.

use super::frame::{Frame, Head, Kind, Open, PAYLOAD};
use super::seal::{Identity, Sealer};
use axum::{
    Router,
    body::Body,
    http::{Request, StatusCode, header},
};
use base64::Engine;
use futures_util::{SinkExt, StreamExt};
use hyper_util::rt::TokioIo;
use std::{collections::HashMap, sync::Arc, time::Duration};
use tokio::sync::{Semaphore, mpsc};
use tokio_tungstenite::{
    WebSocketStream,
    tungstenite::{Message, protocol::Role},
};

/// Requests and sockets one phone may have open at once: a turn's events, the project's
/// events, approvals and a terminal are four.
const STREAMS: usize = 16;
/// Bytes that may be on their way to the phone, per stream, before it says it has read some.
/// Without it a phone that stops reading leaves the relay holding everything a daemon writes.
const WINDOW: usize = 256 * 1024;
/// How body bytes are cut up for the phone.
const CHUNK: usize = 16 * 1024;
/// The most a phone may send as one request's body. The daemon's own handlers cap theirs lower.
const BODY: usize = 1024 * 1024;
/// How long a stream waits for the phone to grant credit before it is reset.
const STALLED: Duration = Duration::from_secs(60);
/// Frames waiting between the session and one stream, or for the writer.
const QUEUE: usize = 32;
/// The in-memory pipe each stream's HTTP connection runs over.
const PIPE: usize = 64 * 1024;
/// How long a phone has to begin its handshake. A channel the relay opened and nothing ever
/// spoke on is not a phone, and is not kept.
const HELLO: Duration = Duration::from_secs(10);
/// How long a request's body may take to arrive. A body opened and never finished is memory
/// held for nothing, and the pairing route is open to a phone with no token.
const UPLOAD: Duration = Duration::from_secs(30);
/// How long a session may sit with no stream open. A phone that is using Keel has its event
/// streams open; one that is not is holding one of the relay's few places for a phone.
const IDLE: Duration = Duration::from_secs(60);
/// A WebSocket handshake's key is sixteen random bytes.
const WS_KEY: usize = 16;

/// Headers a phone's request may not carry in: they describe a connection, and this one is ours.
const NOT_FORWARDED: &[&str] = &[
    "host",
    "connection",
    "upgrade",
    "keep-alive",
    "te",
    "content-length",
    "transfer-encoding",
    "sec-websocket-key",
    "sec-websocket-version",
    "sec-websocket-accept",
    "sec-websocket-extensions",
    // Ours to set: it is how the gateway knows a request came through the relay.
    crate::pair::RELAY_SESSION,
];

/// Why a stream was reset, as the phone is told.
type Reason = &'static str;
const GONE: Reason = "the session ended";

/// What the session keeps for a stream it has open.
struct Stream {
    to: mpsc::Sender<Frame>,
    credit: Arc<Semaphore>,
    task: tokio::task::AbortHandle,
    /// Which opening of this id it is, so the end of an earlier one cannot close a later one.
    serial: u64,
}

/// Ends a task when its owner goes, so a stream that is reset takes its connection with it.
struct Owned(tokio::task::JoinHandle<()>);
impl Drop for Owned {
    fn drop(&mut self) {
        self.0.abort();
    }
}

/// Everything a stream needs to answer the phone.
#[derive(Clone)]
struct Back {
    id: u32,
    frames: mpsc::Sender<Frame>,
    credit: Arc<Semaphore>,
}

impl Back {
    async fn send(&self, kind: Kind, payload: impl Into<Vec<u8>>) -> Result<(), Reason> {
        let frame = Frame::new(kind, self.id, payload);
        self.frames.send(frame).await.map_err(|_| GONE)
    }

    /// Body bytes, in chunks, each waited for until the phone has room for it.
    async fn data(&self, bytes: &[u8]) -> Result<(), Reason> {
        for chunk in bytes.chunks(CHUNK) {
            let wait = self.credit.acquire_many(chunk.len() as u32);
            let permit = tokio::time::timeout(STALLED, wait)
                .await
                .map_err(|_| "the phone stopped reading")?
                .map_err(|_| GONE)?;
            permit.forget();
            self.send(Kind::Data, chunk).await?;
        }
        Ok(())
    }

    /// Tell the phone it may send `bytes` more.
    async fn grant(&self, bytes: usize) -> Result<(), Reason> {
        let frame = Frame::window(self.id, bytes as u32);
        self.frames.send(frame).await.map_err(|_| GONE)
    }

    async fn head(&self, status: StatusCode, headers: &header::HeaderMap) -> Result<(), Reason> {
        let headers = headers
            .iter()
            .filter_map(|(k, v)| Some((k.to_string(), v.to_str().ok()?.to_string())))
            .collect();
        let head = Head {
            status: status.as_u16(),
            headers,
        };
        let json = serde_json::to_vec(&head).map_err(|_| "an unreadable response")?;
        self.send(Kind::Head, json).await
    }
}

/// Run one phone's session until it ends, by any path: the phone leaves, the relay drops, a
/// frame fails to open. Returning drops every stream it had and the connections under them.
pub async fn run(
    app: Router,
    identity: Arc<Identity>,
    rendezvous: String,
    mut incoming: mpsc::Receiver<Vec<u8>>,
    outgoing: mpsc::Sender<Vec<u8>>,
) {
    // no-blocking: a long-lived task, not a handler; channels and in-memory pipes only.
    let Ok(Some(hello)) = tokio::time::timeout(HELLO, incoming.recv()).await else {
        return;
    };
    let Ok(answered) = identity.answer(&rendezvous, &hello) else {
        return;
    };
    let (sealer, mut opener) = (answered.sealer, answered.opener);
    // Every request this session makes says so, with the code its two screens show.
    let code: Arc<str> = answered.confirm.into();
    if outgoing.send(answered.answer).await.is_err() {
        return;
    }
    let (frames, queued) = mpsc::channel(QUEUE);
    let _writer = Owned(tokio::spawn(write(sealer, queued, outgoing)));
    let (done, mut finished) = mpsc::channel(QUEUE);
    let mut streams: HashMap<u32, Stream> = HashMap::new();
    let mut tasks = tokio::task::JoinSet::new();
    let mut serial = 0;
    loop {
        let idle = async {
            match streams.is_empty() {
                true => tokio::time::sleep(IDLE).await,
                false => std::future::pending().await,
            }
        };
        tokio::select! {
            _ = idle => break,
            Some((id, ended)) = finished.recv() => {
                if streams.get(&id).is_some_and(|stream: &Stream| stream.serial == ended) {
                    streams.remove(&id);
                }
            }
            message = incoming.recv() => {
                // Anything that does not open, or is not a frame, is the end of the session:
                // altered in transit, or not the phone.
                let frame = message
                    .and_then(|sealed| opener.open(sealed).ok())
                    .and_then(|opened| Frame::decode(&opened));
                let Some(frame) = frame else { break };
                while tasks.try_join_next().is_some() {}
                if frame.kind == Kind::Open {
                    serial += 1;
                    let begin = Begin {
                        app: &app,
                        code: &code,
                        frames: &frames,
                        done: &done,
                        serial,
                    };
                    let Some(stream) = open(begin, &frame, &streams, &mut tasks).await else {
                        break;
                    };
                    if let Some(stream) = stream {
                        streams.insert(frame.stream, stream);
                    }
                } else if !pass(frame, &mut streams).await {
                    break;
                }
            }
        }
    }
}

/// Seals and sends frames in the one order they were queued: the count in the nonce is the
/// order, so one task does both.
async fn write(mut sealer: Sealer, mut queued: mpsc::Receiver<Frame>, out: mpsc::Sender<Vec<u8>>) {
    while let Some(frame) = queued.recv().await {
        let Ok(sealed) = sealer.seal(frame.encode()) else {
            return;
        };
        if out.send(sealed).await.is_err() {
            return;
        }
    }
}

/// What starting a stream needs from its session.
struct Begin<'a> {
    app: &'a Router,
    code: &'a Arc<str>,
    frames: &'a mpsc::Sender<Frame>,
    done: &'a mpsc::Sender<(u32, u64)>,
    serial: u64,
}

/// Start the stream an `Open` frame asks for. `None` ends the session (a stream opened twice,
/// or an `Open` that is not one); `Some(None)` means the stream was refused and said so.
async fn open(
    begin: Begin<'_>,
    frame: &Frame,
    streams: &HashMap<u32, Stream>,
    tasks: &mut tokio::task::JoinSet<()>,
) -> Option<Option<Stream>> {
    let id = frame.stream;
    if streams.contains_key(&id) {
        return None;
    }
    let request: Open = serde_json::from_slice(&frame.payload).ok()?;
    if streams.len() >= STREAMS {
        let refusal = Frame::new(Kind::Reset, id, "too many streams open");
        begin.frames.send(refusal).await.ok()?;
        return Some(None);
    }
    let (to, from) = mpsc::channel(QUEUE);
    let credit = Arc::new(Semaphore::new(WINDOW));
    let back = Back {
        id,
        frames: begin.frames.clone(),
        credit: credit.clone(),
    };
    let (app, done, code, serial) = (
        begin.app.clone(),
        begin.done.clone(),
        begin.code.clone(),
        begin.serial,
    );
    let task = tasks.spawn(async move {
        if let Err(reason) = serve(app, request, &code, from, &back).await {
            let _ = back.send(Kind::Reset, reason).await;
        }
        let _ = done.send((id, serial)).await;
    });
    Some(Some(Stream {
        to,
        credit,
        task,
        serial,
    }))
}

/// Hand a frame to the stream it is for. False ends the session: a frame only the computer sends.
async fn pass(frame: Frame, streams: &mut HashMap<u32, Stream>) -> bool {
    let id = frame.stream;
    match frame.kind {
        Kind::Window => {
            if let Some(stream) = streams.get(&id) {
                // Never past a full window, however much a phone claims to have read.
                let room = WINDOW.saturating_sub(stream.credit.available_permits());
                stream.credit.add_permits(room.min(frame.credit() as usize));
            }
        }
        Kind::Reset => {
            if let Some(stream) = streams.remove(&id) {
                stream.task.abort();
            }
        }
        Kind::Data | Kind::Text | Kind::End => {
            // A frame for a stream that has ended is late, not wrong.
            let gone = match streams.get(&id) {
                Some(stream) => stream.to.send(frame).await.is_err(),
                None => false,
            };
            // Nothing is reading it any more: its task goes too, not just its entry.
            if gone && let Some(stream) = streams.remove(&id) {
                stream.task.abort();
            }
        }
        Kind::Open | Kind::Head => return false,
    }
    true
}

/// One stream: a connection to the gateway's own router over a pipe, and the request made on it.
async fn serve(
    app: Router,
    open: Open,
    code: &str,
    from: mpsc::Receiver<Frame>,
    back: &Back,
) -> Result<(), Reason> {
    let (ours, theirs) = tokio::io::duplex(PIPE);
    let _server = Owned(tokio::spawn(super::serve_connection(theirs, app)));
    let (mut sender, connection) = hyper::client::conn::http1::handshake(TokioIo::new(ours))
        .await
        .map_err(|_| "the gateway did not answer")?;
    let _client = Owned(tokio::spawn(async move {
        let _ = connection.with_upgrades().await;
    }));

    let mut request = Request::builder()
        .method(open.method.as_str())
        .uri(open.path.as_str())
        .header(header::HOST, "gateway")
        .header(crate::pair::RELAY_SESSION, code);
    for (name, value) in &open.headers {
        if !NOT_FORWARDED.contains(&name.to_ascii_lowercase().as_str()) {
            request = request.header(name, value);
        }
    }
    if open.ws {
        return socket(request, &mut sender, from, back).await;
    }
    let (body, sent) = mpsc::channel::<Result<Vec<u8>, std::io::Error>>(1);
    let _upload = Owned(tokio::spawn(upload(from, body, back.clone())));
    let body = futures_util::stream::unfold(sent, |mut sent| async {
        sent.recv().await.map(|chunk| (chunk, sent))
    });
    let request = request
        .body(Body::from_stream(body))
        .map_err(|_| "not a request")?;
    let response = sender
        .send_request(request)
        .await
        .map_err(|_| "the gateway did not answer")?;
    back.head(response.status(), response.headers()).await?;
    download(Body::new(response.into_body()), back).await
}

/// A request's body, from the phone's frames. Each chunk taken is credit given back. The whole
/// of it has [`UPLOAD`] to arrive; a body left open is ended as an error, which fails the request.
async fn upload(
    mut from: mpsc::Receiver<Frame>,
    body: mpsc::Sender<Result<Vec<u8>, std::io::Error>>,
    back: Back,
) {
    let arrive = async {
        let mut total = 0;
        while let Some(frame) = from.recv().await {
            if frame.kind != Kind::Data {
                return Ok(());
            }
            let length = frame.payload.len();
            total += length;
            if total > BODY {
                return Err("that request is too large");
            }
            if body.send(Ok(frame.payload)).await.is_err() || back.grant(length).await.is_err() {
                return Ok(());
            }
        }
        Ok(())
    };
    let refused = match tokio::time::timeout(UPLOAD, arrive).await {
        Ok(Ok(())) => return,
        Ok(Err(reason)) => reason,
        Err(_) => "that request took too long to arrive",
    };
    let _ = body.send(Err(std::io::Error::other(refused))).await;
    let _ = back.send(Kind::Reset, refused).await;
}

/// A response's body to the phone, then the end of the stream.
async fn download(body: Body, back: &Back) -> Result<(), Reason> {
    let mut chunks = body.into_data_stream();
    while let Some(chunk) = chunks.next().await {
        // A body cut short (a revoke, a daemon that went away) is not a body that ended: the
        // phone is told, so half an answer is never taken for a whole one.
        let chunk = chunk.map_err(|_| "the answer was cut short")?;
        back.data(&chunk).await?;
    }
    back.send(Kind::End, []).await
}

/// A WebSocket stream: upgrade on the pipe, then messages both ways. Text stays text, because
/// for a terminal a text frame is the tab's title and not output.
async fn socket(
    request: axum::http::request::Builder,
    sender: &mut hyper::client::conn::http1::SendRequest<Body>,
    mut from: mpsc::Receiver<Frame>,
    back: &Back,
) -> Result<(), Reason> {
    let mut key = [0u8; WS_KEY];
    getrandom::fill(&mut key).map_err(|_| "no randomness")?;
    let request = request
        .header(header::CONNECTION, "Upgrade")
        .header(header::UPGRADE, "websocket")
        .header(header::SEC_WEBSOCKET_VERSION, "13")
        .header(
            header::SEC_WEBSOCKET_KEY,
            base64::engine::general_purpose::STANDARD.encode(key),
        )
        .body(Body::empty())
        .map_err(|_| "not a request")?;
    let response = sender
        .send_request(request)
        .await
        .map_err(|_| "the gateway did not answer")?;
    back.head(response.status(), response.headers()).await?;
    if response.status() != StatusCode::SWITCHING_PROTOCOLS {
        return download(Body::new(response.into_body()), back).await;
    }
    let upgraded = hyper::upgrade::on(response)
        .await
        .map_err(|_| "the socket did not open")?;
    let mut socket =
        WebSocketStream::from_raw_socket(TokioIo::new(upgraded), Role::Client, None).await;
    loop {
        tokio::select! {
            message = socket.next() => match message {
                Some(Ok(Message::Binary(bytes))) => back.data(&bytes).await?,
                Some(Ok(Message::Text(text))) if text.len() <= PAYLOAD => {
                    back.send(Kind::Text, text.as_bytes()).await?;
                }
                Some(Ok(Message::Ping(_) | Message::Pong(_))) => {}
                _ => break,
            },
            frame = from.recv() => {
                let sent = match frame {
                    Some(Frame { kind: Kind::Data, payload, .. }) => {
                        let length = payload.len();
                        let sent = socket.send(Message::Binary(payload.into())).await;
                        back.grant(length).await?;
                        sent
                    }
                    Some(Frame { kind: Kind::Text, payload, .. }) => {
                        let text = String::from_utf8_lossy(&payload).into_owned();
                        socket.send(Message::Text(text.into())).await
                    }
                    _ => {
                        let _ = socket.close(None).await;
                        break;
                    }
                };
                if sent.is_err() {
                    break;
                }
            }
        }
    }
    back.send(Kind::End, []).await
}

#[cfg(test)]
mod tests {
    use super::super::seal::{Offer, Opener};
    use super::*;
    use axum::{
        extract::ws::{Message as Ws, WebSocketUpgrade},
        routing::{get, post},
    };

    const BIG: usize = 1024 * 1024;

    /// A scripted phone: the other half of the session, speaking frames.
    struct Phone {
        to: mpsc::Sender<Vec<u8>>,
        from: mpsc::Receiver<Vec<u8>>,
        sealer: Sealer,
        opener: Opener,
    }

    impl Phone {
        async fn send(&mut self, frame: Frame) {
            let sealed = self.sealer.seal(frame.encode()).unwrap();
            self.to.send(sealed).await.unwrap();
        }

        async fn open(&mut self, stream: u32, method: &str, path: &str, ws: bool) {
            let open = Open {
                method: method.into(),
                path: path.into(),
                headers: vec![
                    ("x-from".into(), "the phone".into()),
                    (crate::pair::RELAY_SESSION.into(), "the phone's own".into()),
                ],
                ws,
            };
            let json = serde_json::to_vec(&open).unwrap();
            self.send(Frame::new(Kind::Open, stream, json)).await;
        }

        /// The next frame, or nothing if none comes within `wait` or the session has ended.
        async fn next(&mut self, wait: Duration) -> Option<Frame> {
            let sealed = tokio::time::timeout(wait, self.from.recv()).await.ok()??;
            Frame::decode(&self.opener.open(sealed).unwrap())
        }

        async fn frame(&mut self) -> Frame {
            self.next(Duration::from_secs(5)).await.expect("a frame")
        }
    }

    fn app() -> Router {
        let socket = |upgrade: WebSocketUpgrade| async {
            upgrade.on_upgrade(|mut socket| async move {
                let _ = socket.send(Ws::Text("the title".into())).await;
                while let Some(Ok(Ws::Binary(bytes))) = socket.recv().await {
                    if socket.send(Ws::Binary(bytes)).await.is_err() {
                        break;
                    }
                }
            })
        };
        Router::new()
            .route(
                "/hello",
                get(|headers: header::HeaderMap| async move {
                    let said = |name: &str| headers[name].to_str().unwrap().to_string();
                    let code = said(crate::pair::RELAY_SESSION);
                    format!("hi, {} ({})", said("x-from"), code.len())
                }),
            )
            .route("/echo", post(|body: axum::body::Bytes| async move { body }))
            .route("/big", get(|| async { vec![b'x'; BIG] }))
            .route("/ws", get(socket))
    }

    async fn phone() -> Phone {
        let document = Identity::generate().unwrap();
        let identity = Arc::new(Identity::from_pkcs8(&document).unwrap());
        let (to, incoming) = mpsc::channel(QUEUE);
        let (outgoing, mut from) = mpsc::channel(QUEUE);
        tokio::spawn(run(app(), identity.clone(), "r".into(), incoming, outgoing));
        let (offer, hello) = Offer::new().unwrap();
        to.send(hello).await.unwrap();
        let answer = from.recv().await.unwrap();
        let (sealer, opener, _) = offer.finish("r", &identity.fingerprint(), &answer).unwrap();
        Phone {
            to,
            from,
            sealer,
            opener,
        }
    }

    #[tokio::test]
    async fn a_request_is_answered_through_the_router() {
        let mut phone = phone().await;
        phone.open(1, "GET", "/hello", false).await;
        phone.send(Frame::new(Kind::End, 1, [])).await;
        let head = phone.frame().await;
        assert_eq!(head.kind, Kind::Head);
        let parsed: Head = serde_json::from_slice(&head.payload).unwrap();
        assert_eq!(parsed.status, 200);
        // The session's own six-digit code rides in on every request; the phone's is not taken.
        assert_eq!(
            phone.frame().await,
            Frame::new(Kind::Data, 1, "hi, the phone (6)")
        );
        assert_eq!(phone.frame().await.kind, Kind::End);

        // A path the router does not have is the router's own answer, not a broken stream.
        phone.open(3, "GET", "/nowhere", false).await;
        phone.send(Frame::new(Kind::End, 3, [])).await;
        let head: Head = serde_json::from_slice(&phone.frame().await.payload).unwrap();
        assert_eq!(head.status, 404);
    }

    #[tokio::test]
    async fn a_body_goes_up_and_its_credit_comes_back() {
        let mut phone = phone().await;
        phone.open(1, "POST", "/echo", false).await;
        phone.send(Frame::new(Kind::Data, 1, "abc")).await;
        phone.send(Frame::new(Kind::End, 1, [])).await;
        let mut seen = Vec::new();
        loop {
            let frame = phone.frame().await;
            let last = frame.kind == Kind::End;
            seen.push(frame);
            if last {
                break;
            }
        }
        assert!(seen.contains(&Frame::window(1, 3)), "{seen:?}");
        assert!(seen.contains(&Frame::new(Kind::Data, 1, "abc")), "{seen:?}");
    }

    /// For a terminal a text frame is the tab's title, so text and bytes must arrive apart.
    #[tokio::test]
    async fn a_socket_carries_text_and_bytes_apart() {
        let mut phone = phone().await;
        phone.open(1, "GET", "/ws", true).await;
        let head: Head = serde_json::from_slice(&phone.frame().await.payload).unwrap();
        assert_eq!(head.status, 101);
        assert_eq!(phone.frame().await, Frame::new(Kind::Text, 1, "the title"));
        phone.send(Frame::new(Kind::Data, 1, "ls\n")).await;
        let mut echoed = None;
        while echoed.is_none() {
            let frame = phone.frame().await;
            if frame.kind == Kind::Data {
                echoed = Some(frame.payload);
            }
        }
        assert_eq!(echoed.unwrap(), b"ls\n");
        phone.send(Frame::new(Kind::End, 1, [])).await;
        while phone.frame().await.kind != Kind::End {}
    }

    /// A phone that stops reading must stop being sent to: what it has not acknowledged is
    /// what the relay would otherwise be left holding.
    #[tokio::test]
    async fn a_phone_that_stops_reading_stops_being_sent_to() {
        let mut phone = phone().await;
        phone.open(1, "GET", "/big", false).await;
        phone.send(Frame::new(Kind::End, 1, [])).await;
        let quiet = Duration::from_millis(400);
        let mut received = 0;
        while let Some(frame) = phone.next(quiet).await {
            if frame.kind == Kind::Data {
                received += frame.payload.len();
            }
        }
        // Up to the window and no further: the next chunk waits until all of it fits.
        assert!(received <= WINDOW, "sent {received} bytes without credit");
        assert!(received > WINDOW - CHUNK, "stopped early, at {received}");
        // Credit, and the rest follows.
        while received < BIG {
            phone.send(Frame::window(1, WINDOW as u32)).await;
            while let Some(frame) = phone.next(quiet).await {
                if frame.kind == Kind::Data {
                    received += frame.payload.len();
                }
            }
        }
        assert_eq!(received, BIG);
    }

    #[tokio::test]
    async fn one_phone_cannot_open_streams_without_end() {
        let mut phone = phone().await;
        for stream in 0..STREAMS as u32 {
            phone.open(stream, "GET", "/ws", true).await;
        }
        phone.open(99, "GET", "/ws", true).await;
        loop {
            let frame = phone.frame().await;
            if frame.stream == 99 {
                assert_eq!(frame.kind, Kind::Reset);
                assert_eq!(frame.payload, b"too many streams open");
                break;
            }
        }
    }

    /// A channel nobody speaks on is given up, rather than held for as long as the relay likes.
    #[tokio::test(start_paused = true)]
    async fn a_session_that_never_begins_is_dropped() {
        let document = Identity::generate().unwrap();
        let identity = Arc::new(Identity::from_pkcs8(&document).unwrap());
        let (_to, incoming) = mpsc::channel(QUEUE);
        let (outgoing, _from) = mpsc::channel(QUEUE);
        let session = run(app(), identity, "r".into(), incoming, outgoing);
        tokio::time::timeout(HELLO + Duration::from_secs(1), session)
            .await
            .expect("a silent channel was held open");
    }

    /// A session with nothing open is a place held for nothing, and is let go.
    #[tokio::test(start_paused = true)]
    async fn a_session_with_nothing_open_is_let_go() {
        let mut phone = phone().await;
        let ended = tokio::time::timeout(IDLE + Duration::from_secs(1), async {
            while phone.from.recv().await.is_some() {}
        });
        ended.await.expect("an idle session was held open");
    }

    /// A body opened and never finished fails its request instead of being held.
    #[tokio::test(start_paused = true)]
    async fn a_body_that_never_finishes_is_given_up_on() {
        let mut phone = phone().await;
        phone.open(1, "POST", "/echo", false).await;
        phone.send(Frame::new(Kind::Data, 1, "half")).await;
        loop {
            let wait = UPLOAD + Duration::from_secs(5);
            let frame = phone.next(wait).await.expect("a reset");
            if frame.kind == Kind::Reset {
                assert_eq!(frame.payload, b"that request took too long to arrive");
                break;
            }
        }
    }

    /// Bytes the relay made up, or changed, are not a frame; the session ends there.
    #[tokio::test]
    async fn a_frame_that_does_not_open_ends_the_session() {
        let mut phone = phone().await;
        phone.open(1, "GET", "/ws", true).await;
        while phone.frame().await.kind != Kind::Text {}
        phone
            .to
            .send(b"not a sealed frame at all".to_vec())
            .await
            .unwrap();
        let ended = tokio::time::timeout(Duration::from_secs(5), async {
            while phone.from.recv().await.is_some() {}
        });
        ended
            .await
            .expect("the session went on after a frame that failed its tag");
    }
}
