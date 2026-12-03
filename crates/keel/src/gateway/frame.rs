//! The frames inside a sealed relay session: many requests and streams over one connection.
//!
//! A phone has one WebSocket to the relay and wants several things at once — a turn's events,
//! an approval, a terminal — so each is a numbered stream. A frame is one byte of kind, the
//! stream's number, and a payload; the whole frame is sealed before it leaves (`seal.rs`).
//!
//! Self-contained (serde and nothing of Keel's): the tests' scripted phone includes this file.

use serde::{Deserialize, Serialize};

/// The most a frame's payload carries. With its header and tag a sealed frame stays well under
/// the relay's 64 KiB message limit.
pub const PAYLOAD: usize = 32 * 1024;
const HEADER: usize = 5;

/// What a frame is.
#[derive(Clone, Copy, Debug, PartialEq)]
#[repr(u8)]
pub enum Kind {
    /// Phone: start a request. Payload: [`Open`] as JSON.
    Open = 1,
    /// Computer: the response's status and headers. Payload: [`Head`] as JSON.
    Head = 2,
    /// Either: body bytes, or a WebSocket binary message.
    Data = 3,
    /// Either: a WebSocket text message. Kept apart from `Data` because for a terminal a text
    /// frame is the tab's title, not output.
    Text = 4,
    /// Either: this side has no more to send on the stream.
    End = 5,
    /// Either: the stream is over, now. Payload: a reason, as text.
    Reset = 6,
    /// Either: the other side may send this many more bytes on the stream. Payload: a `u32`.
    Window = 7,
}

impl Kind {
    fn from(byte: u8) -> Option<Self> {
        [
            Self::Open,
            Self::Head,
            Self::Data,
            Self::Text,
            Self::End,
            Self::Reset,
            Self::Window,
        ]
        .into_iter()
        .find(|k| *k as u8 == byte)
    }
}

/// One frame.
#[derive(Debug, PartialEq)]
pub struct Frame {
    pub kind: Kind,
    pub stream: u32,
    pub payload: Vec<u8>,
}

impl Frame {
    pub fn new(kind: Kind, stream: u32, payload: impl Into<Vec<u8>>) -> Self {
        Self {
            kind,
            stream,
            payload: payload.into(),
        }
    }

    /// A credit of `bytes` on `stream`.
    pub fn window(stream: u32, bytes: u32) -> Self {
        Self::new(Kind::Window, stream, bytes.to_be_bytes())
    }

    /// The credit a `Window` frame grants; nothing for a frame that is not one.
    pub fn credit(&self) -> u32 {
        match (self.kind, <[u8; 4]>::try_from(self.payload.as_slice())) {
            (Kind::Window, Ok(bytes)) => u32::from_be_bytes(bytes),
            _ => 0,
        }
    }

    pub fn encode(&self) -> Vec<u8> {
        let mut out = Vec::with_capacity(HEADER + self.payload.len());
        out.push(self.kind as u8);
        out.extend_from_slice(&self.stream.to_be_bytes());
        out.extend_from_slice(&self.payload);
        out
    }

    /// A frame from opened bytes; nothing for a kind this build does not know or a payload past
    /// the limit, which the caller treats as the session being broken.
    pub fn decode(bytes: &[u8]) -> Option<Self> {
        let (header, payload) = bytes.split_at_checked(HEADER)?;
        if payload.len() > PAYLOAD {
            return None;
        }
        Some(Self {
            kind: Kind::from(header[0])?,
            stream: u32::from_be_bytes(header[1..].try_into().ok()?),
            payload: payload.to_vec(),
        })
    }
}

/// A request, as a phone opens it.
#[derive(Serialize, Deserialize, Debug, Default)]
pub struct Open {
    pub method: String,
    /// Path and query, as it would be asked of the gateway directly: `/api/projects`, `/p/<id>/…`.
    pub path: String,
    #[serde(default)]
    pub headers: Vec<(String, String)>,
    /// Open a WebSocket at `path` rather than make a request.
    #[serde(default)]
    pub ws: bool,
}

/// A response's beginning.
#[derive(Serialize, Deserialize, Debug, Default)]
pub struct Head {
    pub status: u16,
    #[serde(default)]
    pub headers: Vec<(String, String)>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_frame_survives_the_wire() {
        let frame = Frame::new(Kind::Data, 7, b"hello".to_vec());
        assert_eq!(Frame::decode(&frame.encode()), Some(frame));
        assert_eq!(Frame::window(3, 4096).credit(), 4096);
        assert_eq!(Frame::new(Kind::Data, 3, vec![0; 4]).credit(), 0);
    }

    /// What cannot be a frame is nothing, and the session ends rather than guessing.
    #[test]
    fn nonsense_is_not_a_frame() {
        assert_eq!(Frame::decode(&[]), None);
        assert_eq!(Frame::decode(&[1, 0, 0]), None, "shorter than a header");
        assert_eq!(
            Frame::decode(&[99, 0, 0, 0, 1]),
            None,
            "a kind nobody sends"
        );
        let mut huge = Frame::new(Kind::Data, 1, vec![0; PAYLOAD]).encode();
        assert!(Frame::decode(&huge).is_some());
        huge.push(0);
        assert_eq!(Frame::decode(&huge), None, "past the limit");
    }
}
