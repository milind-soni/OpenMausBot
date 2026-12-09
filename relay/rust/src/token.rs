use crate::wire::{decode_b64u, parse_object};
use ed25519_dalek::{Signature, Verifier, VerifyingKey};
use serde_json::Value;
use std::collections::HashMap;

/// The control plane mints tokens with `exp = iat + 12 h`.
pub const TOKEN_LIFETIME_S: i64 = 12 * 60 * 60;
const MAX_TOKEN_CHARS: usize = 2048;
const MAX_KEYS: usize = 2;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TokenClaims {
    pub kid: String,
    pub hid: [u8; 16],
    pub hid_text: String,
    pub iid: String,
    pub iat: i64,
    pub exp: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TokenFailure {
    Malformed,
    Kid,
    Signature,
    Expired,
    Hid,
}

impl TokenFailure {
    pub fn as_str(&self) -> &'static str {
        match self {
            TokenFailure::Malformed => "malformed",
            TokenFailure::Kid => "kid",
            TokenFailure::Signature => "signature",
            TokenFailure::Expired => "expired",
            TokenFailure::Hid => "hid",
        }
    }
}

pub type TokenResult = Result<TokenClaims, TokenFailure>;

pub fn is_valid_kid(kid: &str) -> bool {
    let bytes = kid.as_bytes();
    if bytes.len() < 2 || bytes.len() > 4 || bytes[0] != b'k' {
        return false;
    }
    bytes[1..].iter().all(|b| b.is_ascii_digit())
}

/// `RELAY_TOKEN_KEYS`: `{"k1":"<b64u 32-byte Ed25519 public key>"}`, one or two entries so a key can be rotated.
pub fn parse_token_keys(json: &str) -> Result<HashMap<String, VerifyingKey>, String> {
    let object =
        parse_object(json).ok_or_else(|| "RELAY_TOKEN_KEYS must be a JSON object".to_owned())?;
    if object.is_empty() || object.len() > MAX_KEYS {
        return Err(format!("RELAY_TOKEN_KEYS must hold 1 to {MAX_KEYS} keys"));
    }
    let mut keys = HashMap::with_capacity(object.len());
    for (kid, value) in object {
        if !is_valid_kid(&kid) {
            return Err("RELAY_TOKEN_KEYS has a key id that is not k0 … k999".to_owned());
        }
        let s = value.as_str().ok_or_else(|| {
            format!("RELAY_TOKEN_KEYS.{kid} is not a base64url 32-byte Ed25519 public key")
        })?;
        let raw = decode_b64u(s, Some(32), 4096).ok_or_else(|| {
            format!("RELAY_TOKEN_KEYS.{kid} is not a base64url 32-byte Ed25519 public key")
        })?;
        let mut arr = [0u8; 32];
        arr.copy_from_slice(&raw);
        let key = VerifyingKey::from_bytes(&arr)
            .map_err(|_| format!("RELAY_TOKEN_KEYS.{kid} is not a valid Ed25519 public key"))?;
        keys.insert(kid, key);
    }
    Ok(keys)
}

const MAX_SAFE_INT: i64 = (1i64 << 53) - 1;

fn parse_positive_seconds(val: Option<&Value>) -> Option<i64> {
    match val? {
        Value::Number(n) => {
            // Reject floats like `1800000000.5`
            let i = n.as_i64()?;
            if i > 0 && i <= MAX_SAFE_INT {
                Some(i)
            } else {
                None
            }
        }
        _ => None,
    }
}

/// Checks `b64u(payloadJSON) "." b64u(Ed25519 signature over the ASCII of the first part)`.
pub fn verify_token(
    token: &str,
    keys: &HashMap<String, VerifyingKey>,
    now_seconds: f64,
    expect_hid: Option<&str>,
) -> TokenResult {
    if token.len() > MAX_TOKEN_CHARS {
        return Err(TokenFailure::Malformed);
    }
    let mut parts = token.split('.');
    let body = parts.next().ok_or(TokenFailure::Malformed)?;
    let sig_text = parts.next().ok_or(TokenFailure::Malformed)?;
    if parts.next().is_some() {
        return Err(TokenFailure::Malformed);
    }

    let payload_bytes = decode_b64u(body, None, MAX_TOKEN_CHARS).ok_or(TokenFailure::Malformed)?;
    let sig_bytes = decode_b64u(sig_text, Some(64), 4096).ok_or(TokenFailure::Malformed)?;

    let payload_str = std::str::from_utf8(&payload_bytes).map_err(|_| TokenFailure::Malformed)?;
    let payload = parse_object(payload_str).ok_or(TokenFailure::Malformed)?;

    let v_ok = match payload.get("v") {
        Some(Value::Number(n)) => n.as_u64() == Some(1) && n.as_f64() == Some(1.0),
        _ => false,
    };
    if !v_ok {
        return Err(TokenFailure::Malformed);
    }
    let kid = payload
        .get("kid")
        .and_then(|v| v.as_str())
        .ok_or(TokenFailure::Malformed)?;
    if !is_valid_kid(kid) {
        return Err(TokenFailure::Malformed);
    }

    let key = keys.get(kid).ok_or(TokenFailure::Kid)?;

    let mut sig_arr = [0u8; 64];
    sig_arr.copy_from_slice(&sig_bytes);
    let signature = Signature::from_bytes(&sig_arr);
    key.verify(body.as_bytes(), &signature)
        .map_err(|_| TokenFailure::Signature)?;

    let hid_text = payload
        .get("hid")
        .and_then(|v| v.as_str())
        .ok_or(TokenFailure::Malformed)?;
    let hid_vec = decode_b64u(hid_text, Some(16), 4096).ok_or(TokenFailure::Malformed)?;
    let mut hid = [0u8; 16];
    hid.copy_from_slice(&hid_vec);

    let iid = payload
        .get("iid")
        .and_then(|v| v.as_str())
        .ok_or(TokenFailure::Malformed)?;
    if iid.is_empty() || iid.len() > 64 {
        return Err(TokenFailure::Malformed);
    }

    let iat = parse_positive_seconds(payload.get("iat")).ok_or(TokenFailure::Malformed)?;
    let exp = parse_positive_seconds(payload.get("exp")).ok_or(TokenFailure::Malformed)?;
    if exp <= iat || exp - iat > TOKEN_LIFETIME_S {
        return Err(TokenFailure::Malformed);
    }
    if now_seconds >= exp as f64 {
        return Err(TokenFailure::Expired);
    }
    if let Some(expected) = expect_hid
        && hid_text != expected
    {
        return Err(TokenFailure::Hid);
    }

    Ok(TokenClaims {
        kid: kid.to_owned(),
        hid,
        hid_text: hid_text.to_owned(),
        iid: iid.to_owned(),
        iat,
        exp,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    #[test]
    fn shared_v8_vectors_pass() {
        let raw = include_str!("../../test/vectors/e2e-v1.json");
        let parsed: Value = serde_json::from_str(raw).unwrap();
        let v8 = &parsed["V8"];
        let expected_hid = v8["claims"]["hid"].as_str().unwrap();

        for vec in v8["verify"].as_array().unwrap() {
            let name = vec["name"].as_str().unwrap();
            let token = vec["token"].as_str().unwrap();
            let keys_str = serde_json::to_string(&vec["keys"]).unwrap();
            let keys = parse_token_keys(&keys_str).unwrap();
            let now = vec["now"].as_f64().unwrap();
            let expect_hid = vec.get("expectHid").and_then(|v| v.as_str());
            let ok = vec["ok"].as_bool().unwrap();

            let res = verify_token(token, &keys, now, expect_hid);
            assert_eq!(res.is_ok(), ok, "vector {name}");
            match res {
                Ok(claims) => assert_eq!(claims.hid_text, expected_hid, "vector {name}"),
                Err(reason) => {
                    assert_eq!(
                        reason.as_str(),
                        vec["error"].as_str().unwrap(),
                        "vector {name}"
                    );
                }
            }
        }
    }
}
