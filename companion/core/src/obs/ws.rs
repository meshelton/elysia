//! A small client for OBS's WebSocket API (the obs-websocket v5 protocol).
//!
//! From `docs/generated/protocol.md` in obs-websocket:
//!
//! - Every message is JSON `{ "op": <number>, "d": { … } }`.
//! - The server opens with Hello (op 0). If it carries `authentication`
//!   (`challenge` and `salt`), the client answers Identify (op 1) with
//!   `base64(sha256(base64(sha256(password + salt)) + challenge))`.
//!   The server answers Identified (op 2), or closes with code 4009 when the
//!   password is wrong.
//! - A request is op 6 `{ requestType, requestId, requestData }`; its answer
//!   is op 7 `{ requestId, requestStatus: { result, code, comment },
//!   responseData }`. Events are op 5 `{ eventType, eventData }`.
//!
//! One thread owns the connection and asks one thing at a time. Events that
//! arrive while waiting for an answer are kept for [`ObsClient::take_events`].

use base64::Engine;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::VecDeque;
use std::fmt;
use std::net::{Ipv4Addr, SocketAddr, TcpStream};
use std::time::Duration;
use tungstenite::protocol::frame::coding::CloseCode;
use tungstenite::{Message, WebSocket};

/// The RPC version this client speaks. obs-websocket 5.x is version 1.
const RPC_VERSION: u64 = 1;
/// `EventSubscription::General | EventSubscription::Outputs`: OBS closing,
/// and the stream starting and stopping.
const EVENTS: u64 = (1 << 0) | (1 << 6);
/// `WebSocketCloseCode::AuthenticationFailed`.
const CLOSE_AUTH_FAILED: u16 = 4009;

/// `RequestStatus` codes this program looks at.
pub mod status {
    /// OBS is still loading; ask again shortly.
    pub const NOT_READY: u64 = 207;
    pub const OUTPUT_RUNNING: u64 = 500;
    pub const OUTPUT_NOT_RUNNING: u64 = 501;
    pub const RESOURCE_NOT_FOUND: u64 = 600;
    pub const RESOURCE_ALREADY_EXISTS: u64 = 601;
    pub const RESOURCE_CREATION_FAILED: u64 = 700;
}

#[derive(Debug)]
pub enum WsError {
    /// Nothing is listening: OBS is not running, or its server is off.
    NotListening(String),
    /// OBS wants a password and ours is wrong or missing.
    WrongPassword,
    /// The connection ended, which usually means OBS was closed.
    Closed,
    /// OBS did not answer in time.
    Timeout,
    /// OBS answered a request with an error.
    Refused { request: String, code: u64, comment: String },
    /// Something that is not the protocol.
    Protocol(String),
}

impl WsError {
    pub fn is_code(&self, wanted: u64) -> bool {
        matches!(self, WsError::Refused { code, .. } if *code == wanted)
    }
}

impl fmt::Display for WsError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            WsError::NotListening(why) => write!(f, "OBS's WebSocket server is not answering ({why})."),
            WsError::WrongPassword => f.write_str("OBS did not accept the WebSocket password."),
            WsError::Closed => f.write_str("OBS closed the connection."),
            WsError::Timeout => f.write_str("OBS did not answer in time."),
            WsError::Refused { request, code, comment } => write!(f, "OBS refused {request} ({code}): {comment}"),
            WsError::Protocol(why) => write!(f, "OBS sent something unexpected: {why}"),
        }
    }
}

impl std::error::Error for WsError {}

#[derive(Clone, Debug, PartialEq)]
pub struct Event {
    pub kind: String,
    pub data: Value,
}

pub struct ObsClient {
    socket: WebSocket<TcpStream>,
    next_id: u64,
    events: VecDeque<Event>,
    trace: bool,
}

/// The `authentication` string for Identify.
pub fn auth_string(password: &str, salt: &str, challenge: &str) -> String {
    let b64 = base64::engine::general_purpose::STANDARD;
    let secret = b64.encode(Sha256::digest(format!("{password}{salt}")));
    b64.encode(Sha256::digest(format!("{secret}{challenge}")))
}

impl ObsClient {
    /// Connects to the OBS on this machine and identifies.
    pub fn connect(port: u16, password: Option<&str>, timeout: Duration) -> Result<ObsClient, WsError> {
        let address = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
        let stream = TcpStream::connect_timeout(&address, timeout.min(Duration::from_secs(3))).map_err(|e| WsError::NotListening(e.to_string()))?;
        stream.set_read_timeout(Some(timeout)).and_then(|_| stream.set_write_timeout(Some(timeout))).map_err(|e| WsError::NotListening(e.to_string()))?;
        let _ = stream.set_nodelay(true);
        let (socket, _) = tungstenite::client(format!("ws://127.0.0.1:{port}/"), stream).map_err(|e| WsError::NotListening(e.to_string()))?;
        // Set SMASHCLIPS_COMPANION_TRACE to see every request on stderr.
        let trace = std::env::var_os("SMASHCLIPS_COMPANION_TRACE").is_some();
        let mut client = ObsClient { socket, next_id: 0, events: VecDeque::new(), trace };

        let hello = client.read_op(0)?;
        let mut identify = json!({ "rpcVersion": RPC_VERSION, "eventSubscriptions": EVENTS });
        if let Some(auth) = hello.get("authentication") {
            let password = password.ok_or(WsError::WrongPassword)?;
            let field = |name: &str| auth[name].as_str().ok_or_else(|| WsError::Protocol(format!("Hello has no {name}")));
            identify["authentication"] = json!(auth_string(password, field("salt")?, field("challenge")?));
        }
        client.send(1, identify)?;
        client.read_op(2)?;
        Ok(client)
    }

    /// Makes one request and waits for its answer.
    pub fn call(&mut self, request: &str, data: Value) -> Result<Value, WsError> {
        let result = self.call_quietly(request, data);
        if self.trace {
            // Names and outcomes only: request data can hold the stream key.
            match &result {
                Ok(_) => eprintln!("obs: {request} ok"),
                Err(error) => eprintln!("obs: {request} failed: {error}"),
            }
        }
        result
    }

    fn call_quietly(&mut self, request: &str, data: Value) -> Result<Value, WsError> {
        self.next_id += 1;
        let id = self.next_id.to_string();
        let mut message = json!({ "requestType": request, "requestId": id });
        if !data.is_null() {
            message["requestData"] = data;
        }
        self.send(6, message)?;
        loop {
            let answer = self.read_op(7)?;
            // An answer to an older request that timed out: not ours.
            if answer["requestId"].as_str() != Some(&id) {
                continue;
            }
            let status = &answer["requestStatus"];
            if status["result"].as_bool() == Some(true) {
                return Ok(answer.get("responseData").cloned().unwrap_or(Value::Null));
            }
            return Err(WsError::Refused {
                request: request.to_string(),
                code: status["code"].as_u64().unwrap_or(0),
                comment: status["comment"].as_str().unwrap_or("no reason given").to_string(),
            });
        }
    }

    /// The events that arrived since the last call, oldest first.
    pub fn take_events(&mut self) -> Vec<Event> {
        self.events.drain(..).collect()
    }

    fn send(&mut self, op: u64, data: Value) -> Result<(), WsError> {
        let text = json!({ "op": op, "d": data }).to_string();
        self.socket.send(Message::text(text)).map_err(lost)
    }

    /// Reads until a message with this op code arrives, keeping events.
    fn read_op(&mut self, wanted: u64) -> Result<Value, WsError> {
        loop {
            let text = match self.socket.read().map_err(lost)? {
                Message::Text(text) => text,
                Message::Close(frame) => {
                    let auth_failed = frame.is_some_and(|f| f.code == CloseCode::from(CLOSE_AUTH_FAILED));
                    return Err(if auth_failed { WsError::WrongPassword } else { WsError::Closed });
                }
                // Pings are answered by the library; nothing else is expected.
                _ => continue,
            };
            let message: Value = serde_json::from_str(text.as_str()).map_err(|e| WsError::Protocol(e.to_string()))?;
            let op = message["op"].as_u64().ok_or_else(|| WsError::Protocol("a message without an op code".into()))?;
            let data = message.get("d").cloned().unwrap_or(Value::Null);
            if op == 5 {
                self.events.push_back(Event {
                    kind: data["eventType"].as_str().unwrap_or_default().to_string(),
                    data: data.get("eventData").cloned().unwrap_or(Value::Null),
                });
            } else if op == wanted {
                return Ok(data);
            }
        }
    }
}

/// Say goodbye properly, so OBS's log shows a client leaving, not vanishing.
impl Drop for ObsClient {
    fn drop(&mut self) {
        let _ = self.socket.get_ref().set_read_timeout(Some(Duration::from_millis(500)));
        if self.socket.close(None).is_ok() {
            // The close is done when OBS has answered it.
            while self.socket.read().is_ok() {}
        }
    }
}

fn lost(error: tungstenite::Error) -> WsError {
    use std::io::ErrorKind;
    match error {
        tungstenite::Error::Io(e) if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => WsError::Timeout,
        tungstenite::Error::ConnectionClosed | tungstenite::Error::AlreadyClosed | tungstenite::Error::Io(_) => WsError::Closed,
        tungstenite::Error::Protocol(_) => WsError::Closed,
        other => WsError::Protocol(other.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testkit::FakeObs;

    const SHORT: Duration = Duration::from_secs(5);

    #[test]
    fn the_authentication_string_matches_the_protocol_documents_example() {
        // The password, salt and challenge are the example in protocol.md,
        // "Creating an authentication string". The document does not give
        // the result; this one was worked out separately with Python's
        // hashlib, and a real OBS accepts what this function makes.
        let auth = auth_string("supersecretpassword", "lM1GncleQOaCu9lT1yeUZhFYnqhsLLP1G5lAGo3ixaI=", "+IxH4CnCiqpX1rM9scsNynZzbOe4KhDeYcTNS3PDaeY=");
        assert_eq!(auth, "1Ct943GAT+6YQUUX47Ia/ncufilbe6+oD6lY+5kaCu4=");
    }

    #[test]
    fn connects_with_the_right_password_and_makes_requests() {
        let obs = FakeObs::start(Some("correct horse"));
        let mut client = ObsClient::connect(obs.port(), Some("correct horse"), SHORT).unwrap();
        let version = client.call("GetVersion", Value::Null).unwrap();
        assert_eq!(version["obsVersion"], "33.0.3");
        assert_eq!(version["rpcVersion"], 1);
    }

    #[test]
    fn a_wrong_or_missing_password_is_told_apart_from_other_failures() {
        let obs = FakeObs::start(Some("correct horse"));
        assert!(matches!(ObsClient::connect(obs.port(), Some("wrong"), SHORT), Err(WsError::WrongPassword)));
        assert!(matches!(ObsClient::connect(obs.port(), None, SHORT), Err(WsError::WrongPassword)));
    }

    #[test]
    fn connects_without_a_password_when_none_is_asked_for() {
        let obs = FakeObs::start(None);
        let mut client = ObsClient::connect(obs.port(), None, SHORT).unwrap();
        assert!(client.call("GetVersion", Value::Null).is_ok());
        // A password we have but the server does not want is no problem.
        assert!(ObsClient::connect(obs.port(), Some("unused"), SHORT).is_ok());
    }

    #[test]
    fn nothing_listening_is_its_own_error() {
        let port = crate::testkit::free_port();
        assert!(matches!(ObsClient::connect(port, None, SHORT), Err(WsError::NotListening(_))));
    }

    #[test]
    fn a_refused_request_carries_obs_reason() {
        let obs = FakeObs::start(None);
        let mut client = ObsClient::connect(obs.port(), None, SHORT).unwrap();
        let error = client.call("NoSuchRequest", Value::Null).unwrap_err();
        assert!(matches!(&error, WsError::Refused { request, code: 204, .. } if request == "NoSuchRequest"), "{error:?}");
        let error = client.call("StopStream", Value::Null).unwrap_err();
        assert!(error.is_code(status::OUTPUT_NOT_RUNNING));
    }

    #[test]
    fn events_are_kept_while_waiting_for_answers() {
        let obs = FakeObs::start(None);
        let mut client = ObsClient::connect(obs.port(), None, SHORT).unwrap();
        client.call("StartStream", Value::Null).unwrap();
        client.call("GetStreamStatus", Value::Null).unwrap();
        let events = client.take_events();
        assert!(events.iter().any(|e| e.kind == "StreamStateChanged" && e.data["outputState"] == "OBS_WEBSOCKET_OUTPUT_STARTED"), "{events:?}");
        assert!(client.take_events().is_empty());
    }

    #[test]
    fn obs_closing_ends_the_connection_cleanly() {
        let obs = FakeObs::start(None);
        let mut client = ObsClient::connect(obs.port(), None, SHORT).unwrap();
        obs.quit();
        let error = client.call("GetVersion", Value::Null).unwrap_err();
        assert!(matches!(error, WsError::Closed), "{error:?}");
    }
}
