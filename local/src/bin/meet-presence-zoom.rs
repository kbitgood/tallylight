#[path = "../logging.rs"]
mod logging;
#[path = "../rate.rs"]
mod rate;
#[path = "../zoom.rs"]
mod zoom;
use serde_json::json;
use std::io::{self, BufRead, Write};
use std::time::{SystemTime, UNIX_EPOCH};
fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

// Never send tokens across the pipe. Only accept the relay's fixed presence operations.
#[derive(Default)]
struct Session {
    token: String,
    expires: u64,
}
impl Session {
    fn execute(&mut self, op: &str) -> zoom::Result<String> {
        if !matches!(op, "read" | "Available" | "Away" | "In_A_Zoom_Meeting") {
            return Err("invalid operation".into());
        }
        if now() >= self.expires {
            self.token = zoom::refresh()?;
            self.expires = now() + 3300;
        }
        if op == "read" {
            return zoom::read(&self.token);
        }
        zoom::write(&self.token, op)?;
        Ok(String::new())
    }
}
fn main() -> zoom::Result<()> {
    match std::env::args().nth(1).as_deref() {
        Some("login") => return zoom::login(),
        Some("keychain-check") => return zoom::check_keychain(false),
        Some("authorize") => return zoom::check_keychain(true),
        Some("pipe") => {}
        _ => return Err("use the meet-presence command".into()),
    }
    let mut session = Session::default();
    for line in io::stdin().lock().lines() {
        let response = match session.execute(&line?) {
            Ok(status) => json!({"status":status}),
            Err(e) => {
                if let Some(limit) = e.downcast_ref::<rate::RateLimit>() {
                    json!({"limit":limit.message,"retry":limit.retry})
                } else {
                    if e.to_string().contains("HTTP 401") {
                        session.expires = 0;
                    }
                    json!({"error":e.to_string()})
                }
            }
        };
        println!("{response}");
        io::stdout().flush()?;
    }
    Ok(())
}
#[test]
fn invalid_operation_rejected_before_access() {
    let mut session = Session::default();
    assert!(session.execute("other").is_err());
    assert_eq!(session.expires, 0);
}
