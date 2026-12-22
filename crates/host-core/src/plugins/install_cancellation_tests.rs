use super::*;
use std::net::TcpListener;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

struct TestObserver(CancelToken);

impl InstallObserver for TestObserver {
    fn progress(&mut self, _event: InstallProgress) {}

    fn stop_reason(&self) -> Option<InstallStop> {
        self.0.stop_reason()
    }
}

#[tokio::test]
async fn accepted_cancel_overrides_a_later_resolve_refusal() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let catalog_url = format!("http://{}/catalog.json", listener.local_addr().unwrap());
    let token = CancelToken::default();
    let cancel = token.clone();
    let data = tempfile::tempdir().unwrap();
    let (manager, info) = super::super::tests::with_local_market(|| {
        let manager = PluginManager::new(data.path(), MarketChannel::Official, None);
        let info = manager.market_download_info("demo.hello", None).unwrap();
        (manager, info)
    });
    let worker = tokio::task::spawn_blocking(move || {
        let mut observer = TestObserver(token);
        let mut report = DownloadReport::new(&mut observer, &info.plugin_id, &info.version);
        manager
            .download_market_package_via_resolve(&catalog_url, &info, &mut report, &mut Vec::new())
            .unwrap_err()
    });
    tokio::time::timeout(Duration::from_secs(5), async {
        let (mut stream, _) = listener.accept().await.unwrap();
        let mut request = String::new();
        BufReader::new(&mut stream)
            .read_line(&mut request)
            .await
            .unwrap();
        assert!(request.starts_with("POST /api/v1/download/resolve "));
        assert!(cancel.cancel());
        let body = r#"{"error":{"code":"NOT_PUBLISHED","message":"not published"}}"#;
        let response = format!(
            "HTTP/1.1 409 Conflict\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        stream.write_all(response.as_bytes()).await.unwrap();
    })
    .await
    .expect("the fixture should receive and answer Resolve");
    let error = worker.await.unwrap();
    assert_eq!(error.downcast_ref(), Some(&InstallStop::Cancelled));
}

#[test]
fn raw_http_read_stops_after_cancel_with_zero_body_bytes() {
    struct ReadObserver {
        token: CancelToken,
        checks: std::cell::Cell<usize>,
        reading: std::sync::mpsc::Sender<()>,
    }

    impl InstallObserver for ReadObserver {
        fn progress(&mut self, _event: InstallProgress) {}

        fn stop_reason(&self) -> Option<InstallStop> {
            let reason = self.token.stop_reason();
            let checks = self.checks.get() + 1;
            self.checks.set(checks);
            if checks == 3 {
                // Check after reading has started and the peer is still open.
                self.reading.send(()).unwrap();
            }
            reason
        }
    }

    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let mut stream = std::net::TcpStream::connect(listener.local_addr().unwrap()).unwrap();
    let (mut peer, _) = listener.accept().unwrap();
    peer.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 1\r\n\r\n")
        .unwrap();

    let token = CancelToken::default();
    let (reading, waiting) = std::sync::mpsc::channel();
    let (completed, outcome) = std::sync::mpsc::channel();
    let cancel = token.clone();
    let worker = std::thread::spawn(move || {
        let mut observer = ReadObserver {
            token,
            checks: std::cell::Cell::new(0),
            reading,
        };
        let report = DownloadReport::new(&mut observer, "demo.hello", "1.0.0");
        completed
            .send(read_http_response(&mut stream, &report))
            .unwrap();
    });
    let ready = waiting.recv_timeout(Duration::from_secs(2));
    assert!(cancel.cancel());
    let result = outcome.recv_timeout(Duration::from_secs(2));
    drop(peer);
    worker.join().unwrap();
    ready.expect("the worker should poll a stalled read");
    let error = result
        .expect("cancel should stop the raw HTTP read")
        .unwrap_err();
    assert_eq!(error.downcast_ref(), Some(&InstallStop::Cancelled));
}
