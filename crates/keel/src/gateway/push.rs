//! Telling paired phones that a lane needs them: the gateway's half of push notifications.
//!
//! Each open project's daemon says when a card is waiting or a chat turn ended (`notify.rs`, on
//! its `/api/events`). The gateway follows every open project's events and, for each such notice,
//! asks the relay to push to every paired phone that gave a push address (`pair::pushes`). The
//! relay is the one that holds Apple's and Google's keys; it is told the kind, the project's id,
//! the lane and the phones' tokens, and nothing that was said or run.
//!
//! This is a one-shot request out to the relay per notice, separate from the 4G connection: it
//! reaches phones paired on any reach, and opens nothing on this computer.

use super::{Gateway, Project};
use crate::pair;
use axum::{
    Json,
    body::Body,
    http::{HeaderMap, Request, StatusCode, header},
};
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use std::time::Duration;

/// How long the relay has to take a notice. One notice, no retry: a late push is worse than none.
const SEND: Duration = Duration::from_secs(10);
/// The pause before following a project's events again after the stream ended.
const AGAIN: Duration = Duration::from_secs(2);

/// A notice, as the daemon says it.
#[derive(Deserialize)]
struct Notice {
    kind: String,
    lane: String,
}

/// What the relay is asked to send.
#[derive(Serialize)]
pub struct Ask<'a> {
    kind: &'a str,
    project: &'a str,
    lane: &'a str,
    to: Vec<pair::Push>,
}

/// The relay's answer: tokens Apple or Google said reach nothing any more.
#[derive(Deserialize, Default)]
struct Sent {
    #[serde(default)]
    dead: Vec<String>,
}

/// The relay's web address for a `wss://` (or, developing, `ws://`) relay.
pub fn web(relay: &str) -> String {
    super::relay::link_origin(relay)
}

/// Follow `project`'s events until the task is aborted, passing on every notice.
pub async fn follow(gateway: Gateway, project: Project) {
    // no-blocking: a long-lived task, not a handler; network I/O only.
    loop {
        let _ = follow_once(&gateway, &project).await;
        tokio::time::sleep(AGAIN).await;
    }
}

async fn follow_once(gateway: &Gateway, project: &Project) -> Option<()> {
    let request = Request::get(format!("http://127.0.0.1:{}/api/events", project.port))
        .header(header::AUTHORIZATION, format!("Bearer {}", project.token))
        .body(Body::empty())
        .ok()?;
    let response = gateway.0.client.request(request).await.ok()?;
    if !response.status().is_success() {
        return None;
    }
    let mut body = Body::new(response.into_body()).into_data_stream();
    let mut pending = String::new();
    let mut event = String::new();
    while let Some(Ok(chunk)) = body.next().await {
        pending.push_str(&String::from_utf8_lossy(&chunk));
        while let Some(end) = pending.find('\n') {
            let line = pending[..end].trim_end_matches('\r').to_string();
            pending.drain(..=end);
            if let Some(name) = line.strip_prefix("event:") {
                event = name.trim().to_string();
            } else if let Some(data) = line.strip_prefix("data:")
                && event == "notify"
            {
                notice(gateway, project, data.trim()).await;
            } else if line.is_empty() {
                event.clear();
            }
        }
    }
    Some(())
}

/// One notice from a daemon, passed to the relay for every phone that can be told.
async fn notice(gateway: &Gateway, project: &Project, data: &str) {
    let Ok(envelope) = serde_json::from_str::<serde_json::Value>(data) else {
        return;
    };
    // The bus wraps what was emitted as `data`.
    let inner = envelope.get("data").cloned().unwrap_or(envelope);
    let Ok(notice) = serde_json::from_value::<Notice>(inner) else {
        return;
    };
    let to = crate::serve::in_blocking(pair::pushes).await;
    if to.is_empty() {
        return;
    }
    let ask = Ask {
        kind: &notice.kind,
        project: &project.id,
        lane: &notice.lane,
        to,
    };
    send(gateway, &ask).await;
}

/// Ask the relay to push. Its answer names tokens that no longer reach a phone; they are forgotten.
async fn send(gateway: &Gateway, ask: &Ask<'_>) {
    let (Some(relay), Ok(keys)) = (gateway.0.options.relay.clone(), gateway.keys().await) else {
        return;
    };
    let Ok(client) = reqwest::Client::builder()
        .timeout(SEND)
        .redirect(reqwest::redirect::Policy::none())
        .build()
    else {
        return;
    };
    let url = format!("{}/push/{}", web(&relay), keys.id);
    let sent = client
        .post(url)
        .bearer_auth(keys.secret())
        .json(ask)
        .send()
        .await;
    if let Ok(answer) = sent
        && answer.status().is_success()
        && let Ok(sent) = answer.json::<Sent>().await
    {
        crate::serve::in_blocking(move || pair::forget_pushes(&sent.dead)).await;
    }
}

/// `POST /api/push`, from a paired phone's app: where to notify it. `DELETE` stops it.
pub async fn register(
    headers: HeaderMap,
    body: Option<Json<pair::Push>>,
) -> Result<Json<bool>, (StatusCode, String)> {
    // no-blocking: the device list is changed off the executor.
    let push = body.map(|Json(p)| p);
    match crate::serve::in_blocking(move || pair::set_push(&headers, push)).await {
        Ok(true) => Ok(Json(true)),
        Ok(false) => Err((StatusCode::UNAUTHORIZED, "Pair this device first.".into())),
        Err(why) => Err((StatusCode::BAD_REQUEST, why)),
    }
}

/// Start following projects that opened and stop following those that closed.
pub fn track(gateway: &Gateway, projects: &[Project]) {
    use crate::lock::Locked;
    // Without a relay there is nobody to ask for a push.
    if gateway.0.options.relay.is_none() {
        return;
    }
    let mut followed = gateway.0.followers.locked();
    followed.retain(|id, task| {
        let open = projects.iter().any(|p| &p.id == id);
        if !open {
            task.abort();
        }
        open
    });
    for project in projects {
        if !followed.contains_key(&project.id) {
            let task = tokio::spawn(follow(gateway.clone(), project.clone()));
            followed.insert(project.id.clone(), task.abort_handle());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// What leaves this computer for a push is the kind, the ids and the phones' tokens: never a
    /// prompt, a path, a command or this computer's own token.
    #[test]
    fn a_push_carries_ids_and_tokens_only() {
        let ask = Ask {
            kind: "card",
            project: "3f9a1c0be2d44a71aa",
            lane: "8b2f6c1e-5d0e-4f43-9a0e-2f1f5a8f1c11",
            to: vec![pair::Push {
                platform: "ios".into(),
                token: "ab".repeat(32),
                sandbox: false,
            }],
        };
        let body = serde_json::to_value(&ask).unwrap();
        let mut keys: Vec<_> = body.as_object().unwrap().keys().cloned().collect();
        keys.sort();
        assert_eq!(keys, ["kind", "lane", "project", "to"]);
        assert_eq!(body["to"][0].as_object().unwrap().len(), 3);
    }

    #[test]
    fn the_relays_web_address_is_its_socket_address_over_https() {
        assert_eq!(
            web("wss://relay.oyabrowser.com"),
            "https://relay.oyabrowser.com"
        );
        assert_eq!(web("ws://127.0.0.1:8787/"), "http://127.0.0.1:8787");
    }
}
