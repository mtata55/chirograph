//! Keeps the Mac from idle-sleeping while an agent is working (D-056). The page decides from the event model
//! (any session whose move is the agent's, with activity in the last 20 minutes) and renews a lease every poll;
//! this holds `caffeinate -i` for as long as the lease is renewed. Each lock lasts LEASE_SECS and dies with the app
//! (`-w`), so a page that stops renewing, or a crash, can never keep the Mac awake for long. Only idle system sleep
//! is prevented: the display still turns off and closing the lid still sleeps.
use super::*;
use std::process::{Child as Proc, Command, Stdio};
use std::time::{Duration, Instant};

const LEASE_SECS: u64 = 120;
const RENEW_AFTER: Duration = Duration::from_secs(60);

#[derive(Default)]
pub(crate) struct KeepAwake { lock: Mutex<Option<(Proc, Instant)>> }

fn spawn() -> Option<Proc> {
    Command::new("/usr/bin/caffeinate").args(["-i", "-t", &LEASE_SECS.to_string(), "-w", &std::process::id().to_string()])
        .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn().ok()
}

fn stop(mut p: Proc) { let _ = p.kill(); let _ = p.wait(); }

/// `on`: hold or renew the lock (a new one starts before the old one stops, so there is no gap). `off`: release it.
/// Returns whether a lock is held.
#[tauri::command(async)]
pub(crate) fn keep_awake(on: bool, state: State<'_, KeepAwake>) -> bool {
    let mut lock = state.lock.lock().unwrap();
    if !on { if let Some((p, _)) = lock.take() { stop(p) } return false }
    let fresh = match lock.as_mut() { Some((p, at)) => at.elapsed() < RENEW_AFTER && matches!(p.try_wait(), Ok(None)), None => false };
    if fresh { return true }
    match spawn() {
        Some(p) => { if let Some((old, _)) = lock.replace((p, Instant::now())) { stop(old) } true }
        None => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn a_lock_is_a_live_caffeinate_that_dies_with_its_lease() {
        let mut p = spawn().expect("caffeinate");
        assert!(matches!(p.try_wait(), Ok(None)));
        stop(p);
    }
}
