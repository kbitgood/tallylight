#[derive(Debug)]
pub struct RateLimit {
    pub retry: Option<u64>,
    pub message: String,
}
impl std::fmt::Display for RateLimit {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "Zoom HTTP 429 {:?}, retry-after seconds: {:?}",
            self.message, self.retry
        )
    }
}
impl std::error::Error for RateLimit {}
