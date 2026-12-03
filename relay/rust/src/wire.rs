use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use std::collections::HashSet;

/// The relay's WebSocket subprotocol. Every path requires it.
pub const SUBPROTOCOL: &str = "omb-relay.v1";

/// Close codes the relay sends (wire spec §3.9).
pub mod close {
    pub const MALFORMED: u16 = 4400;
    pub const TOKEN_INVALID: u16 = 4401;
    pub const NOT_FOUND: u16 = 4404;
    pub const NO_DATA_SOCKET: u16 = 4408;
    pub const REPLACED: u16 = 4409;
    pub const LIMITED: u16 = 4429;
    pub const UNAVAILABLE: u16 = 4503;
}

/// Codes the two ends of a spliced session use with each other; the relay passes these through unchanged.
pub fn is_pass_through_code(code: u16) -> bool {
    matches!(code, 1000 | 1001 | 4000 | 4001 | 4002)
}

/// Strict base64url without padding, canonical re-encode check, optional exact byte length.
pub fn decode_b64u(text: &str, expected_bytes: Option<usize>, max_chars: usize) -> Option<Vec<u8>> {
    if text.len() > max_chars {
        return None;
    }
    if !text
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return None;
    }
    let out = URL_SAFE_NO_PAD.decode(text).ok()?;
    if URL_SAFE_NO_PAD.encode(&out) != text {
        return None;
    }
    if let Some(n) = expected_bytes
        && out.len() != n
    {
        return None;
    }
    Some(out)
}

pub fn encode_b64u(bytes: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(bytes)
}

pub fn sha256(data: &[u8]) -> [u8; 32] {
    let digest = Sha256::digest(data);
    let mut out = [0u8; 32];
    out.copy_from_slice(&digest);
    out
}

/// A JSON object, or None for anything else (array, null, primitive, or invalid JSON).
pub fn parse_object(text: &str) -> Option<Map<String, Value>> {
    match serde_json::from_str::<Value>(text).ok()? {
        Value::Object(map) => Some(map),
        _ => None,
    }
}

fn is_v1(msg: &Map<String, Value>) -> bool {
    match msg.get("v") {
        Some(Value::Number(n)) => n.as_u64() == Some(1) && n.as_f64() == Some(1.0),
        _ => false,
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PhoneHello {
    pub hid: [u8; 16],
    pub hid_text: String,
    pub adm: [u8; 32],
}

/// `{"t":"phone","v":1,"hid":"<b64u 16 bytes>","adm":"<b64u 32 bytes>"}`
pub fn parse_phone_hello(message: &Map<String, Value>) -> Option<PhoneHello> {
    if message.get("t")?.as_str()? != "phone" || !is_v1(message) {
        return None;
    }
    let hid_text = message.get("hid")?.as_str()?;
    let adm_text = message.get("adm")?.as_str()?;
    let hid_vec = decode_b64u(hid_text, Some(16), 4096)?;
    let adm_vec = decode_b64u(adm_text, Some(32), 4096)?;
    let mut hid = [0u8; 16];
    hid.copy_from_slice(&hid_vec);
    let mut adm = [0u8; 32];
    adm.copy_from_slice(&adm_vec);
    Some(PhoneHello {
        hid,
        hid_text: hid_text.to_owned(),
        adm,
    })
}

/// `{"t":"auth","v":1,"token":"…"}`
pub fn parse_auth(message: &Map<String, Value>) -> Option<String> {
    if message.get("t")?.as_str()? != "auth" || !is_v1(message) {
        return None;
    }
    Some(message.get("token")?.as_str()?.to_owned())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DataClaim {
    pub sid: String,
    pub token: String,
}

/// `{"t":"data","v":1,"sid":"<b64u 16 bytes>","token":"…"}`
pub fn parse_data(message: &Map<String, Value>) -> Option<DataClaim> {
    if message.get("t")?.as_str()? != "data" || !is_v1(message) {
        return None;
    }
    let sid = message.get("sid")?.as_str()?;
    let token = message.get("token")?.as_str()?;
    decode_b64u(sid, Some(16), 4096)?;
    Some(DataClaim {
        sid: sid.to_owned(),
        token: token.to_owned(),
    })
}

/// `{"t":"admit","set":["<b64u SHA256(adm)>", …]}`, at most `max` distinct 32-byte entries.
pub fn parse_admit(message: &Map<String, Value>, max: usize) -> Option<Vec<[u8; 32]>> {
    if message.get("t")?.as_str()? != "admit" {
        return None;
    }
    let arr = message.get("set")?.as_array()?;
    if arr.len() > max {
        return None;
    }
    let mut seen = HashSet::with_capacity(arr.len());
    let mut set = Vec::with_capacity(arr.len());
    for entry in arr {
        let s = entry.as_str()?;
        let hash_vec = decode_b64u(s, Some(32), 4096)?;
        if !seen.insert(s) {
            continue;
        }
        let mut hash = [0u8; 32];
        hash.copy_from_slice(&hash_vec);
        set.push(hash);
    }
    Some(set)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn b64(bytes: usize, fill: u8) -> String {
        encode_b64u(&vec![fill; bytes])
    }

    #[test]
    fn decode_b64u_is_strict() {
        assert_eq!(decode_b64u("AAEC", None, 4096), Some(vec![0, 1, 2]));
        assert_eq!(decode_b64u("AAE=", None, 4096), None);
        assert_eq!(decode_b64u("+/8", None, 4096), None);
        assert_eq!(decode_b64u("_-8", None, 4096).map(|v| v.len()), Some(2));
        assert_eq!(decode_b64u("AB", None, 4096), None);
        assert_eq!(decode_b64u("AA", None, 4096).map(|v| v.len()), Some(1));
        assert_eq!(decode_b64u("A", None, 4096), None);
        assert_eq!(
            decode_b64u(&b64(16, 1), Some(16), 4096).map(|v| v.len()),
            Some(16)
        );
        assert_eq!(decode_b64u(&b64(16, 1), Some(32), 4096), None);
        assert_eq!(decode_b64u(&"A".repeat(5000), None, 4096), None);
    }

    #[test]
    fn parse_object_only_objects() {
        assert!(parse_object(r#"{"a":1}"#).is_some());
        for bad in ["[]", "null", "1", "\"x\"", "{", "", r#"{"a":1}x"#] {
            assert!(parse_object(bad).is_none(), "expected None for {bad}");
        }
    }

    #[test]
    fn parse_admit_dedups_and_caps() {
        let entries: Vec<Value> = (1..=32u8).map(|i| Value::String(b64(32, i))).collect();
        let mut m = Map::new();
        m.insert("t".into(), Value::String("admit".into()));
        m.insert("set".into(), Value::Array(entries.clone()));
        assert_eq!(parse_admit(&m, 32).map(|v| v.len()), Some(32));

        let mut over = entries.clone();
        over.push(Value::String(b64(32, 99)));
        m.insert("set".into(), Value::Array(over));
        assert!(parse_admit(&m, 32).is_none());

        m.insert(
            "set".into(),
            Value::Array(vec![entries[0].clone(), entries[0].clone()]),
        );
        assert_eq!(parse_admit(&m, 32).map(|v| v.len()), Some(1));
    }
}
