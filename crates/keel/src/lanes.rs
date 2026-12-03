//! The lanes the window has open in this project, as the window last told the daemon.
//!
//! Lanes are the window's: which exist, what they are called and which agent each drives live
//! in the page's own storage, and the daemon learns of one only when it runs a turn. A paired
//! phone has no page to ask, so the window publishes its list here and the phone reads it,
//! joined with what only the daemon knows: whether each is running.
//!
//! In memory, never on disk: the window publishes again on every connect, so a restarted
//! daemon is told within a second, and a list nobody is publishing is a list of lanes nobody
//! has open. Names and identifiers only, never what was said in one (non-negotiable 7).

use crate::lock::Locked;
use crate::serve::AppState;
use axum::{Json, extract::State};
use serde::{Deserialize, Serialize};
use std::sync::{Arc, Mutex, OnceLock};

/// More lanes than a window draws; a list past this is cut, not refused.
const MOST: usize = 200;
/// A title is one line in a list.
const TITLE: usize = 200;

/// One lane as the window describes it. The fields are the ones a second client needs to send
/// a turn in the lane the way the window would.
#[derive(Serialize, Deserialize, Clone, Default)]
pub struct Lane {
    pub id: String,
    #[serde(default)]
    pub title: String,
    /// Which agent the lane drives, passed to `/api/chat/send` as `provider`.
    #[serde(default)]
    pub agent: String,
    /// `chat` or `terminal`. A terminal lane is an agent's own CLI in a PTY.
    #[serde(default)]
    pub interface: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session: Option<String>,
    /// Whether `session` is a conversation the agent has already started.
    #[serde(default)]
    pub known: bool,
    /// On its own branch and checkout, which is `wt` once the first send has created it.
    #[serde(default)]
    pub isolated: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wt: Option<String>,
    /// The conversation is being driven outside this lane, and the lane only follows it.
    #[serde(default)]
    pub elsewhere: bool,
    /// The window follows this lane's transcript (`/api/session/tail`), so a reader can too. The
    /// window's rule, published, so a phone needs no rule of its own about which agent is which.
    #[serde(default)]
    pub follows: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
}

/// A lane with what the daemon knows about it.
#[derive(Serialize)]
pub struct Listed {
    #[serde(flatten)]
    lane: Lane,
    /// A turn holds this lane, or its terminal session is busy.
    running: bool,
}

fn published() -> &'static Mutex<Vec<Lane>> {
    static LANES: OnceLock<Mutex<Vec<Lane>>> = OnceLock::new();
    LANES.get_or_init(Default::default)
}

/// The window's lanes for this project, replacing what it said before.
pub async fn publish(Json(mut lanes): Json<Vec<Lane>>) -> Json<serde_json::Value> {
    // no-blocking: replaces a list in memory.
    lanes.truncate(MOST);
    for lane in &mut lanes {
        lane.title = lane.title.chars().take(TITLE).collect();
    }
    *published().locked() = lanes;
    Json(serde_json::json!({ "ok": true }))
}

/// The lanes a window has open, each with whether it is running.
pub async fn list(State(state): State<Arc<AppState>>) -> Json<Vec<Listed>> {
    // no-blocking: two maps in memory.
    let lanes = published().locked().clone();
    Json(lanes.into_iter().map(|lane| listed(&state, lane)).collect())
}

fn listed(state: &AppState, lane: Lane) -> Listed {
    let terminal = lane
        .session
        .as_ref()
        .is_some_and(|session| state.has_turn(&format!("term:{session}")));
    Listed {
        running: state.has_turn(&lane.id) || terminal,
        lane,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// What the window published is what a phone reads, bounded, and replaced by the next one.
    #[tokio::test]
    async fn the_last_published_list_is_the_one_listed() {
        let lane = |id: &str, title: String| Lane {
            id: id.into(),
            title,
            agent: "codex".into(),
            interface: "chat".into(),
            ..Lane::default()
        };
        let _ = publish(Json(vec![lane("a", "x".repeat(TITLE * 2))])).await;
        let state = Arc::new(AppState::empty());
        let Json(first) = list(State(state.clone())).await;
        assert_eq!(first.len(), 1);
        assert_eq!(first[0].lane.title.chars().count(), TITLE);
        assert!(!first[0].running);
        let wire = serde_json::to_value(&first[0]).unwrap();
        assert_eq!(wire["agent"], "codex");
        assert_eq!(wire["running"], false);
        let _ = publish(Json(Vec::new())).await;
        assert!(
            list(State(state)).await.0.is_empty(),
            "a closed lane stayed"
        );
    }
}
