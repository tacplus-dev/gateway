//! The gateway's publish of its own trace events (#101, tacplus-dev/tacplus#265).
//!
//! `proxy_grpc` builds an `EXTERNAL_REQUEST` and an `EXTERNAL_RESPONSE`
//! `TraceEvent` for every traced call it proxies. gateway.proto declares their
//! publish to eventbus's ephemeral trace topic (`TracePublisher`,
//! `eventbus.TraceEventBus.trace_events`, eventbus#63), so the generated
//! ServiceManager hands out the topic's publisher
//! (`ServiceManager::create_trace_publisher`): a bounded queue drained by a
//! background task that publishes each event to eventbus as the gateway.
//!
//! `non_blocking` puts that publisher behind the proxy's
//! `Fn(TraceEvent)`: a send never waits, and an event the queue does not take
//! (full while eventbus is slow or unreachable, or closed) is dropped and
//! counted, logged at most once per `LOG_INTERVAL` with how many were dropped
//! since the last line. A publish never fails or slows the proxied call: a
//! trace is a troubleshooting session, never a record. Neither the trace id
//! nor anything else of an event is logged.

use std::sync::atomic::{AtomicI64, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use gateway_model::types::sys::trace::TraceEvent;
use tokio::sync::mpsc::error::TrySendError;

/// The generated publisher's shape (`ServiceManager::create_trace_publisher`).
pub type Sink = Arc<dyn Fn(TraceEvent) -> Result<(), TrySendError<TraceEvent>> + Send + Sync>;

/// What `proxy_grpc::ProxyState` publishes through.
pub type Publish = Arc<dyn Fn(TraceEvent) + Send + Sync>;

/// How often a dropped event may be logged.
pub const LOG_INTERVAL: Duration = Duration::from_secs(60);

/// Counts the events the sink did not take, and says when to log it.
#[derive(Default)]
pub struct Dropped {
    /// Every event dropped since the process started.
    total: AtomicU64,
    /// Dropped since the last log line.
    unlogged: AtomicU64,
    /// When the last log line was written, in ms since the epoch (0: never).
    last_logged_ms: AtomicI64,
}

impl Dropped {
    /// Every event dropped so far.
    pub fn total(&self) -> u64 {
        self.total.load(Ordering::Relaxed)
    }

    /// Counts one dropped event at `now_ms`, and returns how many were dropped
    /// since the last line when this one is due a line (the first ever, then
    /// at most one per `interval`), `None` otherwise.
    fn count(&self, now_ms: i64, interval: Duration) -> Option<u64> {
        self.total.fetch_add(1, Ordering::Relaxed);
        self.unlogged.fetch_add(1, Ordering::Relaxed);
        let last = self.last_logged_ms.load(Ordering::Relaxed);
        if last != 0 && now_ms - last < interval.as_millis() as i64 {
            return None;
        }
        // One thread wins the line; the others' drops go into the next one.
        self.last_logged_ms
            .compare_exchange(last, now_ms.max(1), Ordering::Relaxed, Ordering::Relaxed)
            .ok()?;
        Some(self.unlogged.swap(0, Ordering::Relaxed))
    }
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

/// The proxy's publish over `sink`, never blocking and never failing; what it
/// drops is counted in `dropped`.
pub fn non_blocking(sink: Sink, dropped: Arc<Dropped>) -> Publish {
    Arc::new(move |event| {
        let why = match sink(event) {
            Ok(()) => return,
            Err(TrySendError::Full(_)) => "the queue to eventbus is full",
            Err(TrySendError::Closed(_)) => "the publisher to eventbus has stopped",
        };
        if let Some(since) = dropped.count(now_ms(), LOG_INTERVAL) {
            tracing::warn!(
                dropped = since,
                dropped_total = dropped.total(),
                "gateway trace events dropped: {why}"
            );
        }
    })
}

// A response can finish after a fleet policy change, including on an open stream.
pub fn gated(auth: Arc<crate::auth::GatewayAuth>, publish: Publish) -> Publish {
    Arc::new(move |event| {
        if !auth.trace_disabled() {
            publish(event);
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    const TRACE: &str = "Jp7xiQADgGIzqqKs6SJV9g";

    fn event() -> TraceEvent {
        TraceEvent {
            trace_id: TRACE.to_string(),
            ..Default::default()
        }
    }

    #[test]
    fn disabled_trace_suppresses_late_events_until_reenabled() {
        let auth = Arc::new(crate::auth::GatewayAuth::new(
            Arc::new(gateway_grpcserver::authorizer::JwkCache::seeded(vec![])),
            false,
        ));
        let events = Arc::new(Mutex::new(Vec::new()));
        let captured = Arc::clone(&events);
        let publish = gated(auth.clone(), Arc::new(move |e| captured.lock().unwrap().push(e)));
        auth.set_trace_disabled(true);
        publish(event());
        assert!(events.lock().unwrap().is_empty());
        auth.set_trace_disabled(false);
        publish(event());
        assert_eq!(events.lock().unwrap().len(), 1);
    }

    /// Every event the proxy publishes reaches the sink, as it was built.
    #[test]
    fn every_event_reaches_the_sink() {
        let got = Arc::new(Mutex::new(Vec::new()));
        let into = Arc::clone(&got);
        let dropped = Arc::new(Dropped::default());
        let publish = non_blocking(
            Arc::new(move |e| {
                into.lock().unwrap().push(e);
                Ok(())
            }),
            Arc::clone(&dropped),
        );
        publish(event());
        publish(TraceEvent {
            tid: "t0000001".into(),
            ..event()
        });
        let got = got.lock().unwrap();
        assert_eq!(got.len(), 2);
        assert_eq!(got[1].tid, "t0000001");
        assert_eq!(dropped.total(), 0);
    }

    /// A queue that does not take the event (full, or its publisher gone)
    /// never fails the caller and never waits: the event is dropped and counted.
    #[tokio::test]
    async fn a_full_or_closed_queue_drops_and_counts_without_waiting() {
        let (tx, rx) = tokio::sync::mpsc::channel::<TraceEvent>(1);
        let tx = Arc::new(tx);
        let dropped = Arc::new(Dropped::default());
        let publish = non_blocking(Arc::new(move |e| tx.try_send(e)), Arc::clone(&dropped));

        publish(event()); // the queue takes it
        publish(event()); // full
        publish(event()); // full
        assert_eq!(dropped.total(), 2);

        drop(rx);
        publish(event()); // closed
        assert_eq!(dropped.total(), 3);
    }

    /// The first drop is logged, then at most one line per interval, each
    /// saying how many were dropped since the last.
    #[test]
    fn a_drop_is_logged_once_per_interval() {
        let dropped = Dropped::default();
        let interval = Duration::from_secs(60);
        let t0 = 1_000_000;
        assert_eq!(dropped.count(t0, interval), Some(1), "the first drop is logged");
        assert_eq!(dropped.count(t0 + 1, interval), None);
        assert_eq!(dropped.count(t0 + 59_999, interval), None);
        assert_eq!(
            dropped.count(t0 + 60_000, interval),
            Some(3),
            "a minute on, one line for the three since"
        );
        assert_eq!(dropped.count(t0 + 60_001, interval), None);
        assert_eq!(dropped.total(), 5);
    }
}
