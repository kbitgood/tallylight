use crate::rate::RateLimit;
use std::{
    io::{BufRead, BufReader, Write},
    process::{Child, ChildStdout, Command, Stdio},
};
pub type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

fn helper() -> Result<Command> {
    Ok(Command::new(
        std::env::current_exe()?.with_file_name("meet-presence-zoom"),
    ))
}
fn run(operation: &str) -> Result<()> {
    if !helper()?.arg(operation).status()?.success() {
        return Err("Zoom helper failed".into());
    }
    Ok(())
}
pub fn login() -> Result<()> {
    run("login")
}
pub fn check() -> Result<()> {
    run("keychain-check")
}

#[derive(Default)]
pub struct Client(Option<Pipe>);
struct Pipe {
    child: Child,
    reader: BufReader<ChildStdout>,
}
impl Drop for Pipe {
    fn drop(&mut self) {
        drop(self.child.stdin.take());
        let _ = self.child.wait();
    }
}
impl Client {
    pub fn request(&mut self, operation: &str) -> Result<String> {
        if self.0.is_none() {
            let mut child = helper()?
                .arg("pipe")
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .spawn()?;
            let reader = BufReader::new(child.stdout.take().ok_or("missing output pipe")?);
            self.0 = Some(Pipe { child, reader });
        }
        let pipe = self.0.as_mut().unwrap();
        let input = pipe.child.stdin.as_mut().ok_or("missing input pipe")?;
        let mut line = String::new();
        if writeln!(input, "{operation}").is_err()
            || !matches!(pipe.reader.read_line(&mut line),Ok(n) if n>0)
        {
            self.0 = None;
            return Err("Zoom helper disconnected".into());
        }
        let reply: serde_json::Value = serde_json::from_str(&line)?;
        if let Some(message) = reply["limit"].as_str() {
            return Err(Box::new(RateLimit {
                message: message.into(),
                retry: reply["retry"].as_u64(),
            }));
        }
        if let Some(error) = reply["error"].as_str() {
            return Err(error.to_owned().into());
        }
        Ok(reply["status"]
            .as_str()
            .ok_or("invalid Zoom reply")?
            .to_owned())
    }
}

impl RateLimit {
    pub fn delay(&self, failures: u32) -> u64 {
        let fallback = if self.message.to_ascii_lowercase().contains("per-second") {
            (2_u64 << failures.min(5)).min(60)
        } else {
            65
        };
        self.retry.unwrap_or(fallback).max(1)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn distinguish_limits() {
        let mut l = RateLimit {
            retry: None,
            message: "maximum per-second rate limit".into(),
        };
        assert_eq!(l.delay(0), 2);
        assert_eq!(l.delay(1), 4);
        assert_eq!(l.delay(10), 60);
        l.retry = Some(42);
        assert_eq!(l.delay(0), 42);
        l.retry = None;
        l.message.clear();
        assert_eq!(l.delay(0), 65);
    }
}
