use std::collections::HashMap;
const LEASE: u64 = 110;
pub const MEETING: &str = "In_A_Zoom_Meeting";
#[derive(Default)]
pub struct Calls(HashMap<String, (u64, u64, bool)>);
impl Calls {
    pub fn update(&mut self, id: &str, seq: u64, joined: bool, now: u64) {
        let row = self.0.entry(id.into()).or_default();
        if seq > row.0 {
            *row = (seq, now + LEASE, joined);
        }
    }
    pub fn count(&mut self, now: u64) -> usize {
        self.0.retain(|_, v| v.1 > now);
        self.0.values().filter(|v| v.2).count()
    }
    pub fn expiry(&self) -> Option<u64> {
        self.0.values().map(|v| v.1).min()
    }
}
pub fn target<'a>(active: bool, current: &str, previous: &'a str) -> Option<&'a str> {
    match (active, current, previous) {
        (true, "Available" | "Away", "") => Some(MEETING),
        // Zoom returned Offline while the desktop client displayed our meeting.
        // Only restore when we recorded a successful write and a prior state.
        (false, MEETING | "In_A_Meeting" | "Offline", "Available" | "Away") => Some(previous),
        _ => None,
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn overlap() {
        let mut c = Calls::default();
        c.update("a", 1, true, 0);
        c.update("b", 1, true, 3);
        c.update("a", 2, false, 5);
        c.update("a", 1, true, 6);
        assert_eq!(c.count(7), 1);
        c.update("b", 2, false, 8);
        assert_eq!(c.count(8), 0)
    }
    #[test]
    fn crash() {
        let mut c = Calls::default();
        c.update("a", 1, true, 1);
        c.update("a", 2, true, 90);
        assert_eq!(c.count(112), 1);
        assert_eq!(c.count(201), 0);
    }
    #[test]
    fn offline_readback_requires_a_saved_presence() {
        assert_eq!(target(false, "Offline", "Available"), Some("Available"));
        assert_eq!(target(false, "Offline", "Away"), Some("Away"));
        assert_eq!(target(false, "Offline", ""), None);
        assert_eq!(target(true, "Offline", ""), None);
        assert_eq!(
            target(false, "In_A_Meeting", "Available"),
            Some("Available")
        );
    }
    #[test]
    fn protect() {
        assert_eq!(target(true, "Available", ""), Some(MEETING));
        assert_eq!(target(false, MEETING, "Away"), Some("Away"));
        for v in ["Busy", "Do_Not_Disturb", "Presenting", "On_A_Call"] {
            assert_eq!(target(true, v, ""), None);
            assert_eq!(target(false, v, "Available"), None)
        }
        assert_eq!(target(true, MEETING, ""), None);
        assert_eq!(target(false, MEETING, ""), None);
    }
}
