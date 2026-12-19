use std::time::SystemTime;
pub fn log(args: std::fmt::Arguments<'_>) {
    let elapsed = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .unwrap_or_default();
    let local = elapsed.as_secs() as libc::time_t - 7 * 3600;
    let mut t = std::mem::MaybeUninit::uninit();
    // SAFETY: gmtime_r writes a complete tm on success into caller-owned storage.
    let t = unsafe {
        if libc::gmtime_r(&local, t.as_mut_ptr()).is_null() {
            return;
        }
        t.assume_init()
    };
    eprintln!(
        "{:04}-{:02}-{:02} {:02}:{:02}:{:02}.{:03} PDT {args}",
        t.tm_year + 1900,
        t.tm_mon + 1,
        t.tm_mday,
        t.tm_hour,
        t.tm_min,
        t.tm_sec,
        elapsed.subsec_millis()
    );
}
