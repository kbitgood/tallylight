use logging::log;
use std::{
    sync::mpsc,
    time::{Duration, Instant},
};
mod client;
mod http;
mod logging;
mod rate;
mod state;
use client::Result;
use state::{Calls, target};
use std::{
    fs,
    net::TcpListener,
    os::fd::AsRawFd,
    time::{SystemTime, UNIX_EPOCH},
};
fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}
#[derive(Default)]
struct Sync {
    previous: String,
    next_write: u64,
    zoom: client::Client,
    observed: Option<(String, Instant)>,
}
impl Sync {
    fn load() -> Self {
        let old = fs::read_to_string("restore").unwrap_or_default();
        let mut fields = old.lines();
        Self {
            next_write: fields.next().and_then(|n| n.parse().ok()).unwrap_or(0),
            previous: fields.next().unwrap_or("").to_string(),
            ..Default::default()
        }
    }
    fn save(&self) -> Result<()> {
        fs::write(
            "restore.new",
            format!("{}\n{}", self.next_write, self.previous),
        )?;
        fs::rename("restore.new", "restore")?;
        Ok(())
    }
    fn prepare(&mut self) -> Result<Duration> {
        if let Some((_, when)) = &self.observed
            && when.elapsed() < Duration::from_secs(20)
        {
            return Ok(Duration::from_millis(1100).saturating_sub(when.elapsed()));
        }
        self.observed = Some((self.zoom.request("read")?, Instant::now()));
        Ok(Duration::from_millis(1100))
    }
    fn apply(
        &mut self,
        active: bool,
        detected: Instant,
        reply: &mut Option<http::Reply>,
    ) -> Result<()> {
        if !needs_update(active, &self.previous) {
            return Ok(());
        };
        let current = self
            .observed
            .as_ref()
            .ok_or("missing prior presence")?
            .0
            .clone();
        if let Some(wanted) = target(active, &current, &self.previous) {
            let status = wanted.to_owned();
            let result = self.zoom.request(wanted);
            if result.is_ok() {
                self.next_write = 0;
                self.previous = if active { current } else { String::new() };
            }
            let saved = self.save();
            result?;
            if let Some(r) = reply.take() {
                r.confirmed(&status);
            }
            log(format_args!(
                "Zoom confirmed {} ms after detection, active={active}",
                detected.elapsed().as_millis()
            ));
            saved?;
        } else {
            log(format_args!(
                "No write needed, current={current} active={active}"
            ));
            if active {
                return Ok(());
            }
            self.previous.clear();
            self.save()?;
        }
        Ok(())
    }
}
fn needs_update(active: bool, previous: &str) -> bool {
    active == previous.is_empty()
}
fn worker(rx: mpsc::Receiver<(bool, Option<http::Reply>)>) {
    let mut reply = None;
    let mut sync = Sync::load();
    let mut failures = 0;
    let mut active = false;
    let mut detected = Instant::now();
    let mut pending = if sync.previous.is_empty() {
        None
    } else {
        Some(now() + 110)
    };
    loop {
        let event = match pending {
            Some(at) => {
                let wait = at.max(sync.next_write).saturating_sub(now());
                if wait > 0 {
                    log(format_args!("Waiting {wait}s for Zoom, active={active}"));
                }
                match rx.recv_timeout(Duration::from_secs(wait)) {
                    Ok(v) => Some(v),
                    Err(mpsc::RecvTimeoutError::Disconnected) => return,
                    Err(mpsc::RecvTimeoutError::Timeout) => None,
                }
            }
            None => match rx.recv() {
                Ok(v) => Some(v),
                Err(_) => return,
            },
        };
        if let Some((v, response)) = event {
            reply = response;
            sync.observed = None;
            failures = 0;
            detected = Instant::now();
            active = v;
            // Cancel a queued write if the call ended before we changed Zoom or a new call started.
            pending = if needs_update(active, &sync.previous) {
                Some(now())
            } else {
                None
            };
            if pending.is_none() {
                reply = None;
            }
            continue;
        }
        let attempt = sync.prepare().and_then(|wait| {
            if !wait.is_zero() {
                match rx.recv_timeout(wait) {
                    Ok((v, response)) => {
                        reply = response;
                        active = v;
                        detected = Instant::now();
                        sync.observed = None;
                        failures = 0;
                        return Ok(needs_update(active, &sync.previous).then(now));
                    }
                    Err(mpsc::RecvTimeoutError::Disconnected) => return Ok(None),
                    Err(mpsc::RecvTimeoutError::Timeout) => {}
                }
            }
            sync.apply(active, detected, &mut reply)?;
            sync.observed = None;
            Ok(None)
        });
        pending = match attempt {
            Ok(next) => {
                if next.is_none() {
                    reply = None;
                }
                next
            }
            Err(err) => {
                let retry = if let Some(limit) = err.downcast_ref::<rate::RateLimit>() {
                    limit.delay(failures)
                } else {
                    sync.observed = None;
                    65
                };
                failures = failures.saturating_add(1);
                log(format_args!("Sync failed: {err}. Retry in {retry}s"));
                sync.next_write = now().saturating_add(retry);
                if let Err(e) = sync.save() {
                    log(format_args!("Cannot save cooldown: {e}"))
                }
                Some(sync.next_write)
            }
        }
    }
}
fn serve(live: bool) -> Result<()> {
    let key = fs::read_to_string("key")?;
    if key.trim().len() < 32 {
        return Err("missing relay key".into());
    }
    let listener = TcpListener::bind("127.0.0.1:52937")?;
    let mut calls = Calls::default();
    let mut active = false;
    let (tx, rx) = mpsc::channel();
    if live {
        std::thread::spawn(move || worker(rx));
    }
    let mut response = None;
    log(format_args!("Relay started live={live}"));
    loop {
        let time = now();
        let count = calls.count(time);
        if active != (count > 0) {
            active = count > 0;
            log(format_args!("Meet active={active}, tabs={count}"));
            if live {
                tx.send((active, response.take()))?;
            }
        }
        drop(response.take());
        let deadline = calls.expiry();
        let timeout = deadline
            .map(|at| at.saturating_sub(time).min(3600) as i32 * 1000)
            .unwrap_or(-1);
        let mut fd = libc::pollfd {
            fd: listener.as_raw_fd(),
            events: libc::POLLIN,
            revents: 0,
        };
        // SAFETY: one initialized pollfd, and listener owns its descriptor throughout poll.
        let rc = unsafe { libc::poll(&mut fd, 1, timeout) };
        if rc < 0 {
            let e = std::io::Error::last_os_error();
            if e.kind() == std::io::ErrorKind::Interrupted {
                continue;
            }
            return Err(e.into());
        }
        if rc > 0 {
            let (stream, _) = listener.accept()?;
            response = http::handle(stream, key.trim(), &mut calls, now(), live)
                .ok()
                .flatten();
        }
    }
}
fn main() -> Result<()> {
    match std::env::args().nth(1).as_deref() {
        Some("login") => client::login(),
        Some("keychain-check") => client::check(),
        Some("serve") => serve(true),
        Some("dry-run") => serve(false),
        Some("check") => {
            println!("{}", client::Client::default().request("read")?);
            Ok(())
        }
        _ => Err("use login, serve, dry-run, check or keychain-check".into()),
    }
}

#[cfg(test)]
mod sync_tests {
    use super::*;
    #[test]
    fn retry_reuses_recent_read_without_another_request() {
        let mut sync = Sync {
            observed: Some(("Available".into(), Instant::now() - Duration::from_secs(2))),
            ..Default::default()
        };
        assert_eq!(sync.prepare().unwrap(), Duration::ZERO);
        sync.observed = Some(("Available".into(), Instant::now()));
        let delay = sync.prepare().unwrap();
        assert!(delay > Duration::from_secs(1) && delay <= Duration::from_millis(1100));
    }
    #[test]
    fn cancel_pending_updates_on_reversal() {
        assert!(needs_update(true, ""));
        assert!(!needs_update(false, ""));
        assert!(needs_update(false, "Available"));
        assert!(!needs_update(true, "Available"));
    }
}
