//! Receives N plain-RTP streams (sent by scripts/rtp-blast.ts) and taps each with a
//! DirectTransport consumer, counting packets and bytes in the `on_rtp` callback.
//! Prints packets, bytes and the CPU time the whole process used (worker thread included).
//!
//!   cargo run --release -- <streams> <base port> <seconds>

use mediasoup::prelude::*;
use mediasoup::worker::WorkerSettings;
use mediasoup::worker_manager::WorkerManager;
use std::num::{NonZeroU32, NonZeroU8};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

fn opus() -> RtpCodecCapability {
    RtpCodecCapability::Audio {
        mime_type: MimeTypeAudio::Opus,
        preferred_payload_type: None,
        clock_rate: NonZeroU32::new(48000).unwrap(),
        channels: NonZeroU8::new(2).unwrap(),
        parameters: RtpCodecParametersParameters::default(),
        rtcp_feedback: vec![],
    }
}

/// User and system CPU seconds of this process, from /proc/self/stat.
fn cpu_seconds() -> f64 {
    let stat = std::fs::read_to_string("/proc/self/stat").unwrap();
    let after = stat.rsplit(')').next().unwrap();
    let fields: Vec<&str> = after.split_whitespace().collect();
    let ticks: u64 = fields[11].parse::<u64>().unwrap() + fields[12].parse::<u64>().unwrap();
    ticks as f64 / 100.0
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let streams: u16 = args[1].parse().unwrap();
    let base_port: u16 = args[2].parse().unwrap();
    let seconds: u64 = args[3].parse().unwrap();

    futures_lite::future::block_on(async move {
        let manager = WorkerManager::new();
        let worker = manager.create_worker(WorkerSettings::default()).await.unwrap();
        let router = worker.create_router(RouterOptions::new(vec![opus()])).await.unwrap();
        let direct = router
            .create_direct_transport(DirectTransportOptions::default())
            .await
            .unwrap();

        let packets = Arc::new(AtomicU64::new(0));
        let bytes = Arc::new(AtomicU64::new(0));
        let mut keep = Vec::new();

        for i in 0..streams {
            let mut options = PlainTransportOptions::new(ListenInfo {
                protocol: Protocol::Udp,
                ip: "127.0.0.1".parse().unwrap(),
                announced_address: None,
                expose_internal_ip: false,
                port: Some(base_port + i),
                port_range: None,
                flags: None,
                send_buffer_size: None,
                recv_buffer_size: None,
            });
            options.comedia = true;
            let plain = router.create_plain_transport(options).await.unwrap();
            let producer = plain
                .produce(ProducerOptions::new(
                    MediaKind::Audio,
                    RtpParameters {
                        codecs: vec![RtpCodecParameters::Audio {
                            mime_type: MimeTypeAudio::Opus,
                            payload_type: 100,
                            clock_rate: NonZeroU32::new(48000).unwrap(),
                            channels: NonZeroU8::new(2).unwrap(),
                            parameters: RtpCodecParametersParameters::default(),
                            rtcp_feedback: vec![],
                        }],
                        encodings: vec![RtpEncodingParameters {
                            ssrc: Some(1000 + u32::from(i)),
                            ..RtpEncodingParameters::default()
                        }],
                        ..RtpParameters::default()
                    },
                ))
                .await
                .unwrap();
            let consumer = direct
                .consume(ConsumerOptions::new(producer.id(), RtpCapabilities { codecs: vec![opus()], header_extensions: vec![] }))
                .await
                .unwrap();
            let (p, b) = (packets.clone(), bytes.clone());
            let handler = consumer.on_rtp(move |packet| {
                p.fetch_add(1, Ordering::Relaxed);
                b.fetch_add(packet.len() as u64, Ordering::Relaxed);
            });
            keep.push((plain, producer, consumer, handler));
        }

        println!("ready");
        // Let the sender start, then measure a steady stretch.
        std::thread::sleep(Duration::from_secs(3));
        let (p0, b0, c0) = (packets.load(Ordering::Relaxed), bytes.load(Ordering::Relaxed), cpu_seconds());
        std::thread::sleep(Duration::from_secs(seconds));
        let (p1, b1, c1) = (packets.load(Ordering::Relaxed), bytes.load(Ordering::Relaxed), cpu_seconds());
        let status = std::fs::read_to_string("/proc/self/status").unwrap();
        let rss = status.lines().find(|l| l.starts_with("VmRSS")).unwrap_or("");
        println!(
            "rust: {} packets/s, {:.2} Mbit/s, cpu {:.1}% of one core (whole process), {}",
            (p1 - p0) / seconds,
            (b1 - b0) as f64 * 8.0 / seconds as f64 / 1e6,
            (c1 - c0) / seconds as f64 * 100.0,
            rss
        );
        drop(keep);
    });
}
