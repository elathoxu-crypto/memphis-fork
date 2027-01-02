//! Host observations only. A single background read can be in flight, so
//! even a stalled data mount never blocks input or creates a thread backlog.
use std::{
    path::Path,
    sync::mpsc::{self, Receiver, TryRecvError},
    time::{Duration, Instant},
};

const INTERVAL: Duration = Duration::from_secs(2);

#[derive(Clone, Copy, Default)]
pub struct Resources {
    pub cpu: Option<u16>,
    pub ram: Option<Capacity>,
    pub disk: Option<Capacity>,
}

#[derive(Clone, Copy)]
pub struct Capacity {
    pub total: u64,
    pub available: u64,
}

impl Capacity {
    fn new(total: u64, available: u64) -> Option<Self> {
        (total > 0 && available <= total).then_some(Self { total, available })
    }

    pub fn percent_used(self) -> u16 {
        percent(self.total - self.available, self.total)
    }
}

fn percent(part: u64, total: u64) -> u16 {
    (100.0 * part as f64 / total as f64).round() as u16
}

#[derive(Clone, Copy)]
struct Cpu {
    total: u64,
    idle: u64,
}

impl Cpu {
    fn parse(stat: &str) -> Option<Self> {
        let mut fields = stat.lines().next()?.split_whitespace();
        if fields.next()? != "cpu" {
            return None;
        }
        // Guest counters are already included in user and nice.
        let mut ticks = [0u64; 8];
        for value in &mut ticks {
            *value = fields.next()?.parse().ok()?;
        }
        let total = ticks
            .iter()
            .try_fold(0u64, |sum, &tick| sum.checked_add(tick))?;
        Some(Self {
            total,
            idle: ticks[3] + ticks[4],
        })
    }

    fn usage_since(self, previous: Self) -> Option<u16> {
        let total = self.total.checked_sub(previous.total)?;
        let busy = total.checked_sub(self.idle.checked_sub(previous.idle)?)?;
        (total != 0).then(|| percent(busy, total))
    }
}

fn memory(info: &str) -> Option<Capacity> {
    let bytes = |key| {
        let mut fields = info
            .lines()
            .find_map(|line| line.strip_prefix(key))?
            .split_whitespace();
        let kib: u64 = fields.next()?.parse().ok()?;
        if fields.next()? != "kB" {
            return None;
        }
        kib.checked_mul(1024)
    };
    Capacity::new(bytes("MemTotal:")?, bytes("MemAvailable:")?)
}

#[cfg(unix)]
fn disk(path: &Path) -> Option<Capacity> {
    let stats = rustix::fs::statvfs(path).ok()?;
    Capacity::new(
        stats.f_blocks.checked_mul(stats.f_frsize)?,
        stats.f_bavail.checked_mul(stats.f_frsize)?,
    )
}

#[cfg(not(unix))]
fn disk(_: &Path) -> Option<Capacity> {
    None
}

#[derive(Default)]
pub struct Monitor {
    last: Option<Instant>,
    previous: Option<Cpu>,
    pending: Option<Receiver<(Resources, Option<Cpu>)>>,
    sample: Resources,
}

impl Monitor {
    pub fn poll(&mut self, visible: bool, path: &Path) -> Option<Resources> {
        if let Some(rx) = &self.pending {
            match rx.try_recv() {
                Ok((sample, previous)) => {
                    self.sample = sample;
                    self.previous = previous;
                    self.pending = None;
                }
                Err(TryRecvError::Disconnected) => *self = Self::default(),
                Err(TryRecvError::Empty) => (),
            }
        }
        if !visible {
            if self.pending.is_none() {
                *self = Self::default();
            }
            return None;
        }
        if self.last.is_some_and(|at| at.elapsed() > INTERVAL * 3) {
            self.sample = Resources::default();
            self.previous = None;
        }
        if self.pending.is_none() && self.last.is_none_or(|at| at.elapsed() >= INTERVAL) {
            let path = path.to_owned();
            let previous = self.previous;
            let (tx, rx) = mpsc::channel();
            self.last = Some(Instant::now());
            self.pending = Some(rx);
            std::thread::spawn(move || {
                let read = std::fs::read_to_string;
                let cpu = read("/proc/stat").ok().and_then(|s| Cpu::parse(&s));
                let sample = Resources {
                    cpu: cpu
                        .zip(previous)
                        .and_then(|(now, old)| now.usage_since(old)),
                    ram: read("/proc/meminfo").ok().and_then(|s| memory(&s)),
                    disk: disk(&path),
                };
                let _ = tx.send((sample, cpu));
            });
        }
        Some(self.sample)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cpu_uses_deltas_and_excludes_guest_and_iowait() {
        let start = Cpu::parse("cpu  10 0 10 60 20 0 0 0 2 0").unwrap();
        let end = Cpu::parse("cpu  30 0 10 130 30 0 0 0 18 0").unwrap();
        assert_eq!(end.usage_since(start), Some(20));
        assert_eq!(start.usage_since(end), None);
        assert_eq!(start.usage_since(start), None);
        assert!(Cpu::parse("cpu  12").is_none());
    }

    #[test]
    fn memory_uses_available_and_rejects_bad_samples() {
        let cap = memory("MemTotal: 4000 kB\nMemFree: 1 kB\nMemAvailable: 1000 kB").unwrap();
        assert_eq!(cap.available, 1024000);
        assert_eq!(cap.percent_used(), 75);
        assert!(memory("MemTotal: 0 kB\nMemAvailable: 1 kB").is_none());
        assert!(memory("MemFree: 100 kB").is_none());
        assert!(disk(Path::new("/nonexistent/memphis/fixture")).is_none());
    }
}
