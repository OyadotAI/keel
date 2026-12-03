//! The encryption between this computer and a phone that reaches it through the relay.
//!
//! The relay is a machine Oya runs, and it must not be able to read or change what passes: a
//! phone's token, a prompt, a file's contents. So each phone's connection is one sealed session:
//! a signed ephemeral key exchange pinned to the fingerprint the pairing QR carried, then every
//! frame under AES-256-GCM with a counter for a nonce. Anything altered, dropped, repeated or
//! reordered fails its tag, and a failed tag ends the session.
//!
//! P-256, HKDF-SHA256 and AES-GCM rather than X25519 and ChaCha20 for one reason: every one of
//! these is in WebCrypto in every phone browser, which the browser client will need.
//!
//! Self-contained on purpose — `ring`, `base64` and nothing of Keel's — because the tests'
//! scripted phone includes this file to speak the other half. The phone's half ([`Offer`]) is
//! kept here as the reference that client is checked against.

use base64::Engine;
use ring::{aead, agreement, digest, hkdf, rand, signature};

/// An uncompressed P-256 point: `0x04`, then x and y.
pub const POINT: usize = 65;
/// A fixed-length (r ‖ s) ECDSA P-256 signature, the form WebCrypto produces and checks.
pub const SIGNATURE: usize = 64;
/// The computer's answer: its ephemeral key, its long-term key, and its signature over both
/// ephemeral keys and the rendezvous id.
pub const ANSWER: usize = POINT + POINT + SIGNATURE;
/// What a sealed frame grows by: the AES-GCM tag.
#[cfg_attr(not(test), allow(dead_code))]
pub const TAG: usize = 16;

/// What is signed begins with this, so a signature made here means nothing anywhere else.
const CONTEXT: &[u8] = b"keel-relay-v2";
const TO_PHONE: &[u8] = b"keel-relay-v2 computer to phone";
const TO_COMPUTER: &[u8] = b"keel-relay-v2 phone to computer";
const CONFIRM: &[u8] = b"keel-relay-v2 confirm";
/// The confirmation code is this many decimal digits.
const CONFIRM_DIGITS: u32 = 6;
const KEY: usize = 32;
const NONCE: usize = 12;

/// Why a session could not start or could not go on. Deliberately says nothing more: every one
/// of these ends the session, and which check failed is no business of the other side's.
#[derive(Debug, PartialEq)]
pub struct Broken;

impl From<ring::error::Unspecified> for Broken {
    fn from(_: ring::error::Unspecified) -> Self {
        Broken
    }
}

fn b64(bytes: &[u8]) -> String {
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}

/// The computer's long-term key. Its fingerprint is what a pairing QR carries, and what a phone
/// checks every later session against.
pub struct Identity {
    pair: signature::EcdsaKeyPair,
}

impl Identity {
    /// A new key, as the PKCS#8 document to store.
    pub fn generate() -> Result<Vec<u8>, Broken> {
        let rng = rand::SystemRandom::new();
        let alg = &signature::ECDSA_P256_SHA256_FIXED_SIGNING;
        Ok(signature::EcdsaKeyPair::generate_pkcs8(alg, &rng)?
            .as_ref()
            .to_vec())
    }

    /// The key a stored document holds.
    pub fn from_pkcs8(document: &[u8]) -> Result<Self, Broken> {
        let rng = rand::SystemRandom::new();
        let alg = &signature::ECDSA_P256_SHA256_FIXED_SIGNING;
        let pair = signature::EcdsaKeyPair::from_pkcs8(alg, document, &rng).map_err(|_| Broken)?;
        Ok(Self { pair })
    }

    fn public(&self) -> &[u8] {
        use signature::KeyPair;
        self.pair.public_key().as_ref()
    }

    /// The SHA-256 of the public key, base64url: the pin in the pairing link.
    pub fn fingerprint(&self) -> String {
        b64(digest::digest(&digest::SHA256, self.public()).as_ref())
    }

    /// Answer a phone's ephemeral key: the bytes to send back, and the session's two halves.
    pub fn answer(&self, rendezvous: &str, phone: &[u8]) -> Result<Answered, Broken> {
        if phone.len() != POINT {
            return Err(Broken);
        }
        let rng = rand::SystemRandom::new();
        let mine = agreement::EphemeralPrivateKey::generate(&agreement::ECDH_P256, &rng)?;
        let ours = mine.compute_public_key()?;
        let transcript = transcript(rendezvous, phone, ours.as_ref(), self.public());
        let signed = self.pair.sign(&rng, &transcript)?;
        let (to_phone, to_computer) = keys(mine, phone, &transcript)?;
        let mut answer = Vec::with_capacity(ANSWER);
        answer.extend_from_slice(ours.as_ref());
        answer.extend_from_slice(self.public());
        answer.extend_from_slice(signed.as_ref());
        Ok(Answered {
            answer,
            sealer: Sealer::new(&to_phone)?,
            opener: Opener::new(&to_computer)?,
            confirm: confirmation(&transcript),
        })
    }
}

/// The computer's side of a session that has just begun.
pub struct Answered {
    /// What to send the phone.
    pub answer: Vec<u8>,
    pub sealer: Sealer,
    pub opener: Opener,
    /// The code this session shows on both screens; see [`confirmation`].
    pub confirm: String,
}

/// Six digits from the exchange itself, for a person to compare across two screens. They are
/// the same on the phone and the computer only if both ran *this* exchange with each other; a
/// session somebody else opened, even with the same pairing link, shows different ones.
fn confirmation(transcript: &[u8]) -> String {
    let hash = digest::digest(&digest::SHA256, &[CONFIRM, transcript].concat());
    let bytes: [u8; 4] = hash.as_ref()[..4].try_into().unwrap_or_default();
    let width = CONFIRM_DIGITS as usize;
    let code = u32::from_be_bytes(bytes) % 10u32.pow(CONFIRM_DIGITS);
    format!("{code:0width$}")
}

/// What both sides sign and salt with: the context, the rendezvous id, both ephemeral keys and
/// the computer's long-term key. Every field has a fixed length, so it reads one way only.
fn transcript(rendezvous: &str, phone: &[u8], computer: &[u8], identity: &[u8]) -> Vec<u8> {
    [CONTEXT, rendezvous.as_bytes(), phone, computer, identity].concat()
}

struct KeyLength;
impl hkdf::KeyType for KeyLength {
    fn len(&self) -> usize {
        KEY
    }
}

/// The two directions' keys from the shared secret, salted with the transcript's hash so keys
/// from one exchange are useless in another.
fn keys(
    mine: agreement::EphemeralPrivateKey,
    theirs: &[u8],
    transcript: &[u8],
) -> Result<([u8; KEY], [u8; KEY]), Broken> {
    let theirs = agreement::UnparsedPublicKey::new(&agreement::ECDH_P256, theirs);
    let salt = digest::digest(&digest::SHA256, transcript);
    agreement::agree_ephemeral(mine, &theirs, |shared| {
        let prk = hkdf::Salt::new(hkdf::HKDF_SHA256, salt.as_ref()).extract(shared);
        let mut to_phone = [0u8; KEY];
        let mut to_computer = [0u8; KEY];
        prk.expand(&[TO_PHONE], KeyLength)?.fill(&mut to_phone)?;
        prk.expand(&[TO_COMPUTER], KeyLength)?
            .fill(&mut to_computer)?;
        Ok::<_, ring::error::Unspecified>((to_phone, to_computer))
    })?
    .map_err(Broken::from)
}

/// The nonce for message number `count`: never reused, because the count only goes up and each
/// direction has its own key.
fn nonce(count: u64) -> aead::Nonce {
    let mut bytes = [0u8; NONCE];
    bytes[NONCE - 8..].copy_from_slice(&count.to_be_bytes());
    aead::Nonce::assume_unique_for_key(bytes)
}

fn key(bytes: &[u8; KEY]) -> Result<aead::LessSafeKey, Broken> {
    Ok(aead::LessSafeKey::new(aead::UnboundKey::new(
        &aead::AES_256_GCM,
        bytes,
    )?))
}

/// One direction's sending half.
pub struct Sealer {
    key: aead::LessSafeKey,
    count: u64,
}

impl Sealer {
    fn new(bytes: &[u8; KEY]) -> Result<Self, Broken> {
        Ok(Self {
            key: key(bytes)?,
            count: 0,
        })
    }

    /// Seal the next message.
    pub fn seal(&mut self, mut message: Vec<u8>) -> Result<Vec<u8>, Broken> {
        let nonce = nonce(self.count);
        self.count = self.count.checked_add(1).ok_or(Broken)?;
        self.key
            .seal_in_place_append_tag(nonce, aead::Aad::empty(), &mut message)?;
        Ok(message)
    }
}

/// One direction's receiving half.
pub struct Opener {
    key: aead::LessSafeKey,
    count: u64,
}

impl Opener {
    fn new(bytes: &[u8; KEY]) -> Result<Self, Broken> {
        Ok(Self {
            key: key(bytes)?,
            count: 0,
        })
    }

    /// Open the next message. It must be *the next*: one altered, repeated, skipped or out of
    /// order fails here, and the caller ends the session.
    pub fn open(&mut self, mut message: Vec<u8>) -> Result<Vec<u8>, Broken> {
        let nonce = nonce(self.count);
        let length = self
            .key
            .open_in_place(nonce, aead::Aad::empty(), &mut message)?
            .len();
        self.count = self.count.checked_add(1).ok_or(Broken)?;
        message.truncate(length);
        Ok(message)
    }
}

/// The phone's half of the exchange: an ephemeral key offered, then the computer's answer
/// checked against the fingerprint the pairing link carried.
#[cfg_attr(not(test), allow(dead_code))]
pub struct Offer {
    mine: agreement::EphemeralPrivateKey,
    public: Vec<u8>,
}

#[cfg_attr(not(test), allow(dead_code))]
impl Offer {
    /// A new offer, and the bytes to send first.
    pub fn new() -> Result<(Self, Vec<u8>), Broken> {
        let rng = rand::SystemRandom::new();
        let mine = agreement::EphemeralPrivateKey::generate(&agreement::ECDH_P256, &rng)?;
        let public = mine.compute_public_key()?.as_ref().to_vec();
        Ok((
            Self {
                mine,
                public: public.clone(),
            },
            public,
        ))
    }

    /// Check the computer's answer and finish. A computer whose key is not the one that was
    /// pinned, or a signature over anything but this exchange, is refused: that is the relay,
    /// or someone on the path, standing in for the computer.
    pub fn finish(
        self,
        rendezvous: &str,
        fingerprint: &str,
        answer: &[u8],
    ) -> Result<(Sealer, Opener, String), Broken> {
        if answer.len() != ANSWER {
            return Err(Broken);
        }
        let (computer, rest) = answer.split_at(POINT);
        let (identity, signed) = rest.split_at(POINT);
        if b64(digest::digest(&digest::SHA256, identity).as_ref()) != fingerprint {
            return Err(Broken);
        }
        let transcript = transcript(rendezvous, &self.public, computer, identity);
        signature::UnparsedPublicKey::new(&signature::ECDSA_P256_SHA256_FIXED, identity)
            .verify(&transcript, signed)?;
        let (to_phone, to_computer) = keys(self.mine, computer, &transcript)?;
        Ok((
            Sealer::new(&to_computer)?,
            Opener::new(&to_phone)?,
            confirmation(&transcript),
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn session() -> (Sealer, Opener, Sealer, Opener) {
        let identity = Identity::from_pkcs8(&Identity::generate().unwrap()).unwrap();
        let (offer, hello) = Offer::new().unwrap();
        let ours = identity.answer("rendezvous", &hello).unwrap();
        let (to_computer, from_computer, confirm) = offer
            .finish("rendezvous", &identity.fingerprint(), &ours.answer)
            .unwrap();
        assert_eq!(confirm, ours.confirm, "the two screens would not match");
        assert_eq!(confirm.len(), 6);
        (ours.sealer, ours.opener, to_computer, from_computer)
    }

    #[test]
    fn both_sides_read_what_the_other_sealed() {
        let (mut to_phone, mut from_phone, mut to_computer, mut from_computer) = session();
        let sealed = to_computer.seal(b"GET /api/state".to_vec()).unwrap();
        assert!(
            !sealed.windows(4).any(|w| w == b"/api"),
            "it travelled in clear"
        );
        assert_eq!(from_phone.open(sealed).unwrap(), b"GET /api/state");
        let sealed = to_phone.seal(b"200".to_vec()).unwrap();
        assert_eq!(sealed.len(), 3 + TAG);
        assert_eq!(from_computer.open(sealed).unwrap(), b"200");
    }

    /// The relay can do four things to a frame. Each one must end the session.
    #[test]
    fn a_frame_altered_repeated_skipped_or_reordered_is_refused() {
        let (_, mut from_phone, mut to_computer, _) = session();
        let first = to_computer.seal(b"one".to_vec()).unwrap();
        let second = to_computer.seal(b"two".to_vec()).unwrap();
        let mut altered = first.clone();
        altered[0] ^= 1;
        assert_eq!(from_phone.open(altered), Err(Broken));
        // A failed open does not use up the count: the true first frame still opens.
        assert_eq!(from_phone.open(second.clone()), Err(Broken), "out of order");
        assert_eq!(from_phone.open(first.clone()).unwrap(), b"one");
        assert_eq!(from_phone.open(first), Err(Broken), "repeated");
        assert_eq!(from_phone.open(second).unwrap(), b"two");
    }

    /// A relay that answers with its own key is not the computer that was paired.
    #[test]
    fn an_answer_from_another_key_is_refused() {
        let paired = Identity::from_pkcs8(&Identity::generate().unwrap()).unwrap();
        let relay = Identity::from_pkcs8(&Identity::generate().unwrap()).unwrap();
        let (offer, hello) = Offer::new().unwrap();
        let answer = relay.answer("r", &hello).unwrap().answer;
        assert!(offer.finish("r", &paired.fingerprint(), &answer).is_err());
    }

    /// An answer made for one rendezvous or one phone key proves nothing in another exchange.
    #[test]
    fn an_answer_replayed_into_another_exchange_is_refused() {
        let identity = Identity::from_pkcs8(&Identity::generate().unwrap()).unwrap();
        let (_, first_hello) = Offer::new().unwrap();
        let recorded = identity.answer("r", &first_hello).unwrap().answer;
        let (offer, _) = Offer::new().unwrap();
        assert!(
            offer
                .finish("r", &identity.fingerprint(), &recorded)
                .is_err()
        );
        let (offer, hello) = Offer::new().unwrap();
        let answer = identity.answer("another", &hello).unwrap().answer;
        assert!(offer.finish("r", &identity.fingerprint(), &answer).is_err());
    }

    /// Two sessions opened with the same link show different codes: that is how a person tells
    /// their own phone from whoever else redeemed it.
    #[test]
    fn another_session_shows_another_code() {
        let identity = Identity::from_pkcs8(&Identity::generate().unwrap()).unwrap();
        let code = || {
            let (_, hello) = Offer::new().unwrap();
            identity.answer("r", &hello).unwrap().confirm
        };
        let codes: std::collections::HashSet<_> = (0..8).map(|_| code()).collect();
        assert!(codes.len() > 1);
    }

    #[test]
    fn a_stored_key_keeps_its_fingerprint_and_nonsense_is_not_a_key() {
        let document = Identity::generate().unwrap();
        let a = Identity::from_pkcs8(&document).unwrap().fingerprint();
        assert_eq!(a, Identity::from_pkcs8(&document).unwrap().fingerprint());
        assert_eq!(a.len(), 43);
        assert!(Identity::from_pkcs8(b"not a key").is_err());
        let identity = Identity::from_pkcs8(&document).unwrap();
        assert!(identity.answer("r", b"short").is_err());
    }

    const VECTORS: &str = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../relay/phone/test/vectors.json"
    );
    const PHONE_KEY: &str = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../relay/phone/test/phone-key.json"
    );
    const RENDEZVOUS: &str = "vector-rendezvous-id-22";

    fn json(path: &str) -> serde_json::Value {
        serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
    }

    fn standard(value: &serde_json::Value) -> Vec<u8> {
        base64::engine::general_purpose::STANDARD
            .decode(value.as_str().unwrap())
            .unwrap()
    }

    /// Writes what the phone page's own test reads (`relay/phone/test/seal.test.ts`): this
    /// file's answer to a fixed phone key, and frames sealed to it. Run by hand when the
    /// exchange changes: `cargo test -p keel --bin keel writes_the_phone_vectors -- --ignored`.
    #[test]
    #[ignore = "rewrites the checked-in vectors"]
    fn writes_the_phone_vectors() {
        let hello: Vec<u8> = {
            let hex = json(PHONE_KEY)["public"].as_str().unwrap().to_string();
            (0..hex.len())
                .step_by(2)
                .map(|i| u8::from_str_radix(&hex[i..i + 2], 16).unwrap())
                .collect()
        };
        let identity = Identity::from_pkcs8(&Identity::generate().unwrap()).unwrap();
        let mut ours = identity.answer(RENDEZVOUS, &hello).unwrap();
        let encode = |bytes: &[u8]| base64::engine::general_purpose::STANDARD.encode(bytes);
        let frames: Vec<String> = ["one", "two", "three"]
            .iter()
            .map(|text| encode(&ours.sealer.seal(text.as_bytes().to_vec()).unwrap()))
            .collect();
        let vectors = serde_json::json!({
            "rendezvous": RENDEZVOUS,
            "pin": identity.fingerprint(),
            "hello": encode(&hello),
            "answer": encode(&ours.answer),
            "confirm": ours.confirm,
            "opened": ["one", "two", "three"],
            "sealed": frames,
        });
        let text = serde_json::to_string_pretty(&vectors).unwrap() + "\n";
        std::fs::write(VECTORS, text).unwrap();
    }

    /// The checked-in vectors are still what this file would accept: if the transcript or the
    /// confirmation code changes here, this fails until the vectors are written again, and the
    /// phone page's test then fails until the page follows.
    #[test]
    fn the_phone_vectors_are_this_exchange() {
        let vectors = json(VECTORS);
        let (hello, answer) = (standard(&vectors["hello"]), standard(&vectors["answer"]));
        let (computer, rest) = answer.split_at(POINT);
        let (identity, signed) = rest.split_at(POINT);
        let pin = b64(digest::digest(&digest::SHA256, identity).as_ref());
        assert_eq!(pin, vectors["pin"].as_str().unwrap());
        let transcript = transcript(RENDEZVOUS, &hello, computer, identity);
        signature::UnparsedPublicKey::new(&signature::ECDSA_P256_SHA256_FIXED, identity)
            .verify(&transcript, signed)
            .expect("the vectors' signature is not over this transcript");
        assert_eq!(
            confirmation(&transcript),
            vectors["confirm"].as_str().unwrap()
        );
    }
}
