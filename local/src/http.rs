use crate::state::Calls;
use std::{
    io::{Read, Write},
    net::TcpStream,
    time::Duration,
};
pub fn handle(
    mut s: TcpStream,
    key: &str,
    calls: &mut Calls,
    now: u64,
    live: bool,
) -> std::io::Result<Option<Reply>> {
    s.set_read_timeout(Some(Duration::from_secs(2)))?;
    let mut data = [0; 8192];
    let mut n = 0;
    while n < data.len() && !data[..n].windows(4).any(|x| x == b"\r\n\r\n") {
        let size = s.read(&mut data[n..])?;
        if size == 0 {
            return Ok(None);
        }
        n += size;
    }
    let mut headers = [httparse::EMPTY_HEADER; 64];
    let mut req = httparse::Request::new(&mut headers);
    if !matches!(req.parse(&data[..n]), Ok(httparse::Status::Complete(_))) {
        return Ok(None);
    }
    let header = |name: &str| {
        req.headers
            .iter()
            .find(|h| h.name.eq_ignore_ascii_case(name))
            .and_then(|h| std::str::from_utf8(h.value).ok())
            .unwrap_or("")
    };
    let origin = header("origin");
    let path = req.path.unwrap_or("");
    let allowed = origin == "https://meet.google.com"
        || origin.is_empty()
        || origin.starts_with("chrome-extension://");
    let before = calls.count(now);
    let mut code = "403 Forbidden";
    let mut msg = String::new();
    if allowed && header("Host") == "127.0.0.1:52937" {
        match req.method {
            Some("GET") if path == "/health" && origin.is_empty() => {
                code = "200 OK";
                msg = serde_json::json!({"active":calls.count(now),"live":live}).to_string();
            }
            Some("OPTIONS") => code = "204 No Content",
            Some("POST") if header("X-Meet-Key") == key => {
                let parts: Vec<_> = path.split('/').collect();
                if let ["", "v1", id, seq, event @ ("join" | "leave")] = parts.as_slice()
                    && id.len() == 36
                    && id.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-')
                    && let Ok(num) = seq.parse::<u64>()
                {
                    calls.update(id, num, *event == "join", now);
                    code = "204 No Content";
                }
            }
            _ => {}
        }
    }
    let cors = if allowed && !origin.is_empty() {
        format!(
            "Access-Control-Allow-Origin: {origin}\r\nAccess-Control-Allow-Methods: POST\r\nAccess-Control-Allow-Headers: X-Meet-Key\r\nAccess-Control-Allow-Private-Network: true\r\nAccess-Control-Max-Age: 600\r\n"
        )
    } else {
        String::new()
    };
    if live
        && code == "204 No Content"
        && req.method == Some("POST")
        && (before > 0) != (calls.count(now) > 0)
    {
        // Only the tab causing the transition waits for Zoom, never the listener.
        s.set_write_timeout(Some(Duration::from_millis(500)))?;
        return Ok(Some(Reply {
            socket: Some(s),
            cors,
        }));
    }
    send(&mut s, &cors, code, &msg)?;
    Ok(None)
}

pub struct Reply {
    socket: Option<TcpStream>,
    cors: String,
}
impl Reply {
    pub fn confirmed(mut self, status: &str) {
        if let Some(mut s) = self.socket.take() {
            let body = serde_json::json!({"confirmed":status}).to_string();
            let _ = send(&mut s, &self.cors, "200 OK", &body);
        }
    }
}
impl Drop for Reply {
    fn drop(&mut self) {
        if let Some(mut s) = self.socket.take() {
            let _ = send(&mut s, &self.cors, "204 No Content", "");
        }
    }
}
fn send(s: &mut TcpStream, cors: &str, code: &str, msg: &str) -> std::io::Result<()> {
    write!(
        s,
        "HTTP/1.1 {code}\r\n{cors}Connection: close\r\nContent-Type: application/json\r\nCache-Control: no-store\r\nContent-Length: {}\r\n\r\n{msg}",
        msg.len()
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;
    fn event(calls: &mut Calls, path: &str) -> (TcpStream, Option<Reply>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let mut client = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        client
            .set_read_timeout(Some(Duration::from_secs(1)))
            .unwrap();
        let (server, _) = listener.accept().unwrap();
        write!(client,"POST /v1/00000000-0000-0000-0000-000000000000/{path} HTTP/1.1\r\nHost: 127.0.0.1:52937\r\nOrigin: https://meet.google.com\r\nX-Meet-Key: test\r\n\r\n").unwrap();
        let reply = handle(server, "test", calls, 1, true).unwrap();
        (client, reply)
    }
    #[test]
    fn wait_for_confirmation_without_blocking_heartbeats() {
        let mut calls = Calls::default();
        let (mut join, reply) = event(&mut calls, "1/join");
        let (mut beat, no_reply) = event(&mut calls, "2/join");
        assert!(no_reply.is_none());
        let mut text = String::new();
        beat.read_to_string(&mut text).unwrap();
        assert!(text.starts_with("HTTP/1.1 204"));
        reply.unwrap().confirmed("In_A_Zoom_Meeting");
        text.clear();
        join.read_to_string(&mut text).unwrap();
        assert!(text.ends_with(r#"{"confirmed":"In_A_Zoom_Meeting"}"#));
        let (mut leave, reply) = event(&mut calls, "3/leave");
        drop(reply.unwrap());
        text.clear();
        leave.read_to_string(&mut text).unwrap();
        assert!(text.starts_with("HTTP/1.1 204"));
        assert!(!text.contains("confirmed"));
    }
}
