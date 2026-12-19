use crate::rate::RateLimit;
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use curl::easy::{Easy, List};
use security_framework::passwords::{get_generic_password, set_generic_password};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    io::{Read, Write},
    net::TcpListener,
    time::Duration,
};

pub type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
const SERVICE: &str = "ca.kbit.tallylight.local";
#[cfg(not(test))]
const CLIENT: &str = env!("TALLYLIGHT_ZOOM_CLIENT_ID", "Set the public client ID of your Zoom app");
#[cfg(test)]
const CLIENT: &str = "test-client";
const REDIRECT: &str = "http://127.0.0.1:52936/callback";
const PRESENCE: &str = "https://api.zoom.us/v2/users/me/presence_status";

pub fn nonce() -> String {
    let mut b = [0; 32];
    getrandom::fill(&mut b).expect("OS random");
    URL_SAFE_NO_PAD.encode(b)
}
fn form(p: &[(&str, &str)]) -> String {
    form_urlencoded::Serializer::new(String::new())
        .extend_pairs(p)
        .finish()
}
fn retry_seconds(value: &str, now: std::time::SystemTime) -> Option<u64> {
    if let Ok(seconds) = value.parse::<u64>() {
        return Some(seconds);
    }
    let date = httpdate::parse_http_date(value).ok()?;
    Some(date.duration_since(now).unwrap_or_default().as_secs() + 1)
}
fn request(url: &str, bearer: Option<&str>, body: Option<&str>) -> Result<Value> {
    let mut h = Easy::new();
    h.url(url)?;
    h.timeout(Duration::from_secs(9))?;
    let mut headers = List::new();
    if let Some(token) = bearer {
        headers.append(&format!("Authorization: Bearer {token}"))?;
        headers.append("Content-Type: application/json")?;
    }
    h.http_headers(headers)?;
    if let Some(data) = body {
        h.post_fields_copy(data.as_bytes())?;
        if bearer.is_some() {
            h.custom_request("PUT")?;
        }
    }
    let mut bytes = Vec::new();
    let mut retry = None;
    let mut timing = Vec::new();
    let started = std::time::Instant::now();
    {
        let mut t = h.transfer();
        t.header_function(|line| {
            if let Ok(v) = std::str::from_utf8(line)
                && let Some((k, val)) = v.split_once(':')
            {
                let key = k.to_ascii_lowercase();
                if key.contains("retry") || key.contains("ratelimit") || key.contains("rate-limit")
                {
                    timing.push(key.clone());
                    if key == "retry-after" || key == "retry-in" || key == "retry-at" {
                        let value = val.trim();
                        let delay = if key == "retry-at"
                            && let Ok(epoch) = value.parse::<u64>()
                        {
                            Some(epoch.saturating_sub(crate::now()))
                        } else {
                            retry_seconds(value, std::time::SystemTime::now())
                        };
                        retry = retry.max(delay);
                    }
                }
            }
            true
        })?;
        t.write_function(|x| {
            bytes.extend_from_slice(x);
            Ok(x.len())
        })?;
        t.perform()?;
    }
    let code = h.response_code()?;
    let method = if bearer.is_none() {
        "OAuth"
    } else if body.is_some() {
        "PUT presence"
    } else {
        "GET presence"
    };
    crate::logging::log(format_args!(
        "{method} HTTP {code} in {} ms",
        started.elapsed().as_millis()
    ));
    if code == 429 {
        crate::logging::log(format_args!(
            "Rate limit headers: {timing:?}, parsed delay seconds: {retry:?}"
        ));
        let message = serde_json::from_slice::<Value>(&bytes)
            .ok()
            .and_then(|j| {
                j["message"]
                    .as_str()
                    .map(|s| s.chars().take(200).collect::<String>())
            })
            .unwrap_or_default();
        return Err(Box::new(RateLimit { retry, message }));
    }
    if code == 204 {
        return Ok(Value::Null);
    }
    let json: Value = serde_json::from_slice(&bytes)?;
    if code != 200 {
        return Err(format!(
            "Zoom HTTP {code}, code {}",
            json["code"].as_i64().unwrap_or_default()
        )
        .into());
    }
    Ok(json)
}
fn exchange(fields: &[(&str, &str)]) -> Result<String> {
    let params = format!("client_id={CLIENT}&{}", form(fields));
    let j = request("https://zoom.us/oauth/token", None, Some(&params))?;
    let refresh = j["refresh_token"].as_str().ok_or("missing refresh token")?;
    let access = j["access_token"].as_str().ok_or("missing access token")?;
    set_generic_password(SERVICE, CLIENT, refresh.as_bytes())?;
    Ok(access.to_owned())
}
pub fn login() -> Result<()> {
    let listener = TcpListener::bind("127.0.0.1:52936")?;
    let verifier = nonce();
    let state = nonce();
    let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
    println!(
        "https://zoom.us/oauth/authorize?{}",
        form(&[
            ("client_id", CLIENT),
            ("response_type", "code"),
            ("redirect_uri", REDIRECT),
            ("state", &state),
            ("code_challenge_method", "S256"),
            ("code_challenge", &challenge)
        ])
    );
    for conn in listener.incoming() {
        let mut stream = conn?;
        stream.set_read_timeout(Some(Duration::from_secs(3)))?;
        let mut buf = [0; 8192];
        let Ok(n) = stream.read(&mut buf) else {
            continue;
        };
        let req = String::from_utf8_lossy(&buf[..n]);
        let Some(q) = req
            .strip_prefix("GET /callback?")
            .and_then(|s| s.split_once(' '))
        else {
            continue;
        };
        let params =
            form_urlencoded::parse(q.0.as_bytes()).collect::<std::collections::HashMap<_, _>>();
        if params.get("state").map(|s| s.as_ref()) != Some(state.as_str()) {
            continue;
        }
        let result = (|| -> Result<String> {
            let code = params.get("code").ok_or("Zoom authorization declined")?;
            let token = exchange(&[
                ("grant_type", "authorization_code"),
                ("redirect_uri", REDIRECT),
                ("code", code),
                ("code_verifier", &verifier),
            ])?;
            read(&token)
        })();
        let msg = if result.is_ok() {
            "Tallylight Local connected. You can close this tab."
        } else {
            "Could not connect to Zoom. Check the relay log."
        };
        let _ = write!(
            stream,
            "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n{msg}"
        );
        println!("Connected. Current presence: {}", result?);
        return Ok(());
    }
    Err("listener stopped".into())
}
pub fn refresh() -> Result<String> {
    let r = get_generic_password(SERVICE, CLIENT)?;
    exchange(&[
        ("grant_type", "refresh_token"),
        ("refresh_token", std::str::from_utf8(&r)?),
    ])
}
pub fn read(token: &str) -> Result<String> {
    // The GET endpoint accepts a user ID. Resolve it through the self alias.
    let j = request(PRESENCE, Some(token), None)?;
    Ok(j["status"].as_str().ok_or("missing presence")?.to_owned())
}
pub fn write(token: &str, status: &str) -> Result<()> {
    request(
        PRESENCE,
        Some(token),
        Some(&serde_json::json!({"status":status}).to_string()),
    )?;
    Ok(())
}

pub fn check_keychain(interactive: bool) -> Result<()> {
    #[link(name = "Security", kind = "framework")]
    unsafe extern "C" {
        fn SecKeychainSetUserInteractionAllowed(allow: u8) -> i32;
    }
    // SAFETY: this setting only affects this short-lived check process.
    if !interactive && unsafe { SecKeychainSetUserInteractionAllowed(0) } != 0 {
        return Err("could not disable Keychain prompts".into());
    }
    let _ = get_generic_password(SERVICE, CLIENT)?;
    println!("Keychain access verified");
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn retry_headers() {
        let epoch = std::time::UNIX_EPOCH;
        assert_eq!(retry_seconds("8", epoch), Some(8));
        assert_eq!(
            retry_seconds("Thu, 01 Jan 1970 00:00:05 GMT", epoch),
            Some(6)
        );
        assert_eq!(retry_seconds("invalid", epoch), None);
    }
}
