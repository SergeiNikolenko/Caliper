//! Line-delimited JSON-RPC 2.0 stdio transport with bounded concurrency and clean shutdown.

use std::any::Any;
use std::collections::VecDeque;
use std::io::{BufRead as _, BufReader, Read, Write};
use std::os::fd::{AsFd, BorrowedFd};
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, PoisonError};
use std::time::Duration;

use rustix::event::{PollFd, PollFlags, Timespec};
use rustix::fs::FileType;
use rustix::net::SendFlags;
use serde_json::Value;
use tokio::sync::{Notify, Semaphore, mpsc, oneshot, watch};
use tokio::task::JoinSet;

use crate::error::{McpError, McpResult};
use crate::server::{Request, Response, RpcError, Server, marshal_response_bytes};
use crate::tools::MAX_STDIO_LINE_BYTES;

const MAX_INFLIGHT_REQUESTS: usize = 64;
const MAX_STDIN_QUEUE_BYTES: usize = 32 << 20;
const STDIN_LINE_OVERHEAD_BYTES: usize = 64;
const STDOUT_CHANNEL_BOUND: usize = 64;
#[cfg(target_vendor = "apple")]
const PIPE_SAFE_WRITE_BYTES: usize = 512;
#[cfg(not(target_vendor = "apple"))]
const PIPE_SAFE_WRITE_BYTES: usize = 4096;
#[cfg(target_vendor = "apple")]
const SOCKET_MAX_WRITE_BYTES: usize = 64 * 1024;
#[cfg(target_os = "linux")]
const SOCKET_MAX_WRITE_BYTES: usize = 64;
#[cfg(not(any(target_vendor = "apple", target_os = "linux")))]
const SOCKET_MAX_WRITE_BYTES: usize = 4096;
const STREAM_WRITE_CHUNK_BYTES: usize = 64 * 1024;
const GENERIC_WRITE_CHUNK_BYTES: usize = 512;
const WRITER_POLL_SLICE_NS: i64 = 20_000_000;
const SPURIOUS_POLL_BACKOFF: Duration = Duration::from_millis(20);
const CANCEL_DRAIN_BUDGET: Duration = Duration::from_millis(750);
const EOF_DRAIN_GRACE_MS: u64 = 2_000;
const EOF_DRAIN_GRACE: Duration = Duration::from_millis(EOF_DRAIN_GRACE_MS);

#[derive(Clone, Copy)]
enum WriterFdKind {
    Fifo,
    Socket,
    PolledStream,
    Direct,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum StdinHupState {
    Open,
    Closed,
    Unsupported,
}

struct StdoutProgress {
    epoch: std::time::Instant,
    waiting: AtomicBool,
    seq: AtomicU64,
    last_advance_ms: AtomicU64,
}

impl StdoutProgress {
    fn new() -> Self {
        Self {
            epoch: std::time::Instant::now(),
            waiting: AtomicBool::new(false),
            seq: AtomicU64::new(0),
            last_advance_ms: AtomicU64::new(0),
        }
    }

    fn begin_io(&self) {
        self.waiting.store(true, Ordering::Release);
    }

    fn record_progress(&self) {
        let elapsed_ms = u64::try_from(self.epoch.elapsed().as_millis()).unwrap_or(u64::MAX);
        self.last_advance_ms.store(elapsed_ms, Ordering::Release);
        self.seq.fetch_add(1, Ordering::Release);
    }

    fn end_io(&self) {
        self.waiting.store(false, Ordering::Release);
    }

    fn snapshot(&self) -> (bool, u64) {
        let seq = self.seq.load(Ordering::Acquire);
        let waiting = self.waiting.load(Ordering::Acquire);
        (waiting, seq)
    }

    fn elapsed_ms(&self, at: std::time::Instant) -> u64 {
        u64::try_from(at.saturating_duration_since(self.epoch).as_millis()).unwrap_or(u64::MAX)
    }

    fn last_advance_ms(&self) -> u64 {
        self.last_advance_ms.load(Ordering::Acquire)
    }
}

struct IoGuard<'a>(&'a StdoutProgress);

impl<'a> IoGuard<'a> {
    fn begin(progress: &'a StdoutProgress) -> Self {
        progress.begin_io();
        Self(progress)
    }
}

impl Drop for IoGuard<'_> {
    fn drop(&mut self) {
        self.0.end_io();
    }
}

#[cfg(not(target_os = "linux"))]
struct SocketNonblockGuard<'a> {
    fd: BorrowedFd<'a>,
    restore: Option<rustix::fs::OFlags>,
}

#[cfg(not(target_os = "linux"))]
impl<'a> SocketNonblockGuard<'a> {
    fn enter(fd: BorrowedFd<'a>) -> Self {
        let restore = rustix::fs::fcntl_getfl(fd).ok().and_then(|flags| {
            if flags.contains(rustix::fs::OFlags::NONBLOCK) {
                None
            } else if rustix::fs::fcntl_setfl(fd, flags | rustix::fs::OFlags::NONBLOCK).is_ok() {
                Some(flags)
            } else {
                None
            }
        });
        Self { fd, restore }
    }
}

#[cfg(not(target_os = "linux"))]
impl Drop for SocketNonblockGuard<'_> {
    fn drop(&mut self) {
        if let Some(flags) = self.restore {
            let _ = rustix::fs::fcntl_setfl(self.fd, flags);
        }
    }
}

fn writer_fd<W: 'static>(writer: &W) -> Option<BorrowedFd<'_>> {
    let any: &dyn Any = writer;
    if let Some(stdout) = any.downcast_ref::<std::io::Stdout>() {
        return Some(stdout.as_fd());
    }
    if let Some(file) = any.downcast_ref::<std::fs::File>() {
        return Some(file.as_fd());
    }
    if let Some(pipe) = any.downcast_ref::<std::io::PipeWriter>() {
        return Some(pipe.as_fd());
    }
    if let Some(sock) = any.downcast_ref::<std::os::unix::net::UnixStream>() {
        return Some(sock.as_fd());
    }
    None
}

fn classify_writer_fd(fd: BorrowedFd<'_>) -> WriterFdKind {
    match rustix::fs::fstat(fd).map(|st| FileType::from_raw_mode(st.st_mode)) {
        Ok(FileType::Fifo) => WriterFdKind::Fifo,
        Ok(FileType::Socket) => WriterFdKind::Socket,
        Ok(FileType::RegularFile) => WriterFdKind::Direct,
        _ => WriterFdKind::PolledStream,
    }
}

fn pipe_queued_bytes(fd: BorrowedFd<'_>) -> Option<u64> {
    #[cfg(target_vendor = "apple")]
    {
        let st = rustix::fs::fstat(fd).ok()?;
        u64::try_from(st.st_size).ok()
    }
    #[cfg(target_os = "linux")]
    {
        rustix::io::ioctl_fionread(fd).ok()
    }
    #[cfg(not(any(target_vendor = "apple", target_os = "linux")))]
    {
        let _ = fd;
        None
    }
}

enum PollWriteReady {
    Ready,
    NotReady,
    BrokenPipe,
}

fn poll_fd_writable(fd: BorrowedFd<'_>, timeout: &Timespec) -> std::io::Result<PollWriteReady> {
    let mut pfds = [PollFd::new(&fd, PollFlags::OUT)];
    loop {
        match rustix::event::poll(&mut pfds, Some(timeout)) {
            Ok(0) => return Ok(PollWriteReady::NotReady),
            Ok(_) => {
                let revents = pfds[0].revents();
                if revents.intersects(PollFlags::ERR | PollFlags::HUP | PollFlags::NVAL)
                    && !revents.contains(PollFlags::OUT)
                {
                    return Ok(PollWriteReady::BrokenPipe);
                }
                return Ok(PollWriteReady::Ready);
            }
            Err(rustix::io::Errno::INTR) => {}
            Err(err) => return Err(std::io::Error::from(err)),
        }
    }
}

fn write_socket_with_progress(
    fd: BorrowedFd<'_>,
    mut remaining: &[u8],
    progress: &StdoutProgress,
    cancel: &AtomicBool,
) -> std::io::Result<()> {
    if remaining.is_empty() {
        return Ok(());
    }
    #[cfg(target_os = "linux")]
    let send_flags = SendFlags::DONTWAIT | SendFlags::NOSIGNAL;
    #[cfg(not(target_os = "linux"))]
    let send_flags = SendFlags::DONTWAIT;

    let slice = Timespec {
        tv_sec: 0,
        tv_nsec: WRITER_POLL_SLICE_NS,
    };
    let mut probe_len = SOCKET_MAX_WRITE_BYTES;
    let mut poll_returned_ready = false;
    #[cfg(not(target_os = "linux"))]
    let _nonblock_guard = SocketNonblockGuard::enter(fd);
    let _io_guard = IoGuard::begin(progress);

    while !remaining.is_empty() {
        if cancel.load(Ordering::Relaxed) {
            return Err(std::io::Error::new(
                std::io::ErrorKind::Interrupted,
                "cancelled",
            ));
        }
        let chunk_len = remaining.len().min(probe_len).max(1);
        let Some((chunk, _)) = remaining.split_at_checked(chunk_len) else {
            break;
        };
        match rustix::net::send(fd, chunk, send_flags) {
            Ok(0) => {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::WriteZero,
                    "failed to write whole buffer",
                ));
            }
            Ok(n) => {
                poll_returned_ready = false;
                progress.record_progress();
                remaining = remaining.get(n.min(chunk.len())..).unwrap_or(&[]);
                probe_len = probe_len.saturating_mul(2).min(SOCKET_MAX_WRITE_BYTES);
            }
            Err(rustix::io::Errno::INTR) => {}
            Err(err) if err == rustix::io::Errno::AGAIN || err == rustix::io::Errno::WOULDBLOCK => {
                if chunk.len() > 1 {
                    probe_len = chunk.len() / 2;
                    continue;
                }
                probe_len = 1;
                if poll_returned_ready {
                    poll_returned_ready = false;
                    std::thread::sleep(SPURIOUS_POLL_BACKOFF);
                    continue;
                }
                match poll_fd_writable(fd, &slice)? {
                    PollWriteReady::Ready => {
                        probe_len = SOCKET_MAX_WRITE_BYTES;
                        poll_returned_ready = true;
                    }
                    PollWriteReady::NotReady => {}
                    PollWriteReady::BrokenPipe => {
                        return Err(std::io::Error::new(
                            std::io::ErrorKind::BrokenPipe,
                            "stdout closed",
                        ));
                    }
                }
            }
            Err(err) => return Err(std::io::Error::from(err)),
        }
    }
    Ok(())
}

fn write_fd_with_progress(
    fd: BorrowedFd<'_>,
    kind: WriterFdKind,
    mut remaining: &[u8],
    progress: &StdoutProgress,
    cancel: &AtomicBool,
) -> std::io::Result<()> {
    if remaining.is_empty() {
        return Ok(());
    }
    if matches!(kind, WriterFdKind::Socket) {
        return write_socket_with_progress(fd, remaining, progress, cancel);
    }
    let _io_guard = IoGuard::begin(progress);
    if matches!(kind, WriterFdKind::Direct) {
        while !remaining.is_empty() {
            if cancel.load(Ordering::Relaxed) {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::Interrupted,
                    "cancelled",
                ));
            }
            let chunk_len = remaining.len().min(STREAM_WRITE_CHUNK_BYTES);
            let Some((chunk, _)) = remaining.split_at_checked(chunk_len) else {
                break;
            };
            match rustix::io::write(fd, chunk) {
                Ok(0) => {
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::WriteZero,
                        "failed to write whole buffer",
                    ));
                }
                Ok(n) => {
                    progress.record_progress();
                    remaining = remaining.get(n.min(chunk.len())..).unwrap_or(&[]);
                }
                Err(rustix::io::Errno::INTR) => {}
                Err(err)
                    if err == rustix::io::Errno::AGAIN || err == rustix::io::Errno::WOULDBLOCK =>
                {
                    std::thread::sleep(SPURIOUS_POLL_BACKOFF);
                }
                Err(err) => return Err(std::io::Error::from(err)),
            }
        }
        return Ok(());
    }

    let is_fifo = matches!(kind, WriterFdKind::Fifo);
    let zero = Timespec {
        tv_sec: 0,
        tv_nsec: 0,
    };
    let slice = Timespec {
        tv_sec: 0,
        tv_nsec: WRITER_POLL_SLICE_NS,
    };

    while !remaining.is_empty() {
        if cancel.load(Ordering::Relaxed) {
            return Err(std::io::Error::new(
                std::io::ErrorKind::Interrupted,
                "cancelled",
            ));
        }

        match poll_fd_writable(fd, &zero)? {
            PollWriteReady::Ready => {}
            PollWriteReady::BrokenPipe => {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::BrokenPipe,
                    "stdout closed",
                ));
            }
            PollWriteReady::NotReady => {
                let mut last_queued = if is_fifo { pipe_queued_bytes(fd) } else { None };
                loop {
                    if cancel.load(Ordering::Relaxed) {
                        return Err(std::io::Error::new(
                            std::io::ErrorKind::Interrupted,
                            "cancelled",
                        ));
                    }
                    match poll_fd_writable(fd, &slice)? {
                        PollWriteReady::Ready => break,
                        PollWriteReady::BrokenPipe => {
                            return Err(std::io::Error::new(
                                std::io::ErrorKind::BrokenPipe,
                                "stdout closed",
                            ));
                        }
                        PollWriteReady::NotReady => {
                            if is_fifo && let Some(cur_queued) = pipe_queued_bytes(fd) {
                                if last_queued.is_some_and(|prev| cur_queued < prev) {
                                    progress.record_progress();
                                }
                                last_queued = Some(cur_queued);
                            }
                        }
                    }
                }
            }
        }

        let chunk_len = remaining.len().min(PIPE_SAFE_WRITE_BYTES);
        let Some((chunk, _)) = remaining.split_at_checked(chunk_len) else {
            break;
        };
        match rustix::io::write(fd, chunk) {
            Ok(0) => {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::WriteZero,
                    "failed to write whole buffer",
                ));
            }
            Ok(n) => {
                progress.record_progress();
                remaining = remaining.get(n.min(chunk.len())..).unwrap_or(&[]);
            }
            Err(rustix::io::Errno::INTR) => {}
            Err(err) if err == rustix::io::Errno::AGAIN || err == rustix::io::Errno::WOULDBLOCK => {
                std::thread::sleep(SPURIOUS_POLL_BACKOFF);
            }
            Err(err) => return Err(std::io::Error::from(err)),
        }
    }
    Ok(())
}

fn write_generic_with_progress<W: Write>(
    writer: &mut W,
    mut remaining: &[u8],
    progress: &StdoutProgress,
    cancel: &AtomicBool,
) -> std::io::Result<()> {
    if remaining.is_empty() {
        return Ok(());
    }
    let _io_guard = IoGuard::begin(progress);
    while !remaining.is_empty() {
        if cancel.load(Ordering::Relaxed) {
            return Err(std::io::Error::new(
                std::io::ErrorKind::Interrupted,
                "cancelled",
            ));
        }
        let chunk_len = remaining.len().min(GENERIC_WRITE_CHUNK_BYTES);
        let Some((chunk, _)) = remaining.split_at_checked(chunk_len) else {
            break;
        };
        match writer.write(chunk) {
            Ok(0) => {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::WriteZero,
                    "failed to write whole buffer",
                ));
            }
            Ok(n) => {
                progress.record_progress();
                let advance = n.min(chunk.len());
                remaining = remaining.get(advance..).unwrap_or(&[]);
            }
            Err(ref e) if e.kind() == std::io::ErrorKind::Interrupted => {}
            Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                std::thread::sleep(SPURIOUS_POLL_BACKOFF);
            }
            Err(e) => return Err(e),
        }
    }
    loop {
        if cancel.load(Ordering::Relaxed) {
            return Err(std::io::Error::new(
                std::io::ErrorKind::Interrupted,
                "cancelled",
            ));
        }
        match writer.flush() {
            Ok(()) => {
                progress.record_progress();
                return Ok(());
            }
            Err(ref e) if e.kind() == std::io::ErrorKind::Interrupted => {}
            Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                std::thread::sleep(SPURIOUS_POLL_BACKOFF);
            }
            Err(e) => return Err(e),
        }
    }
}

/// Broadcast cancellation handle shared between signal handlers, stdio transport, and blocking tasks.
#[derive(Clone)]
pub struct CancelHandle {
    flag: Arc<AtomicBool>,
    tx: Arc<watch::Sender<bool>>,
}

impl Default for CancelHandle {
    fn default() -> Self {
        Self::new()
    }
}

impl CancelHandle {
    #[must_use]
    pub fn new() -> Self {
        let (tx, _rx) = watch::channel(false);
        Self {
            flag: Arc::new(AtomicBool::new(false)),
            tx: Arc::new(tx),
        }
    }

    pub fn cancel(&self) {
        self.flag.store(true, Ordering::Relaxed);
        let _ = self.tx.send(true);
    }

    #[must_use]
    pub(crate) fn is_cancelled(&self) -> bool {
        self.flag.load(Ordering::Relaxed)
    }

    #[must_use]
    pub(crate) fn flag(&self) -> Arc<AtomicBool> {
        Arc::clone(&self.flag)
    }

    #[must_use]
    pub(crate) fn subscribe(&self) -> watch::Receiver<bool> {
        self.tx.subscribe()
    }
}

#[derive(Clone)]
struct StdinDone {
    at: tokio::time::Instant,
    err: Option<String>,
}

struct StdinQueueState {
    lines: VecDeque<String>,
    bytes: usize,
    pop_seq: u64,
    closed: bool,
}

struct StdinQueue {
    state: Mutex<StdinQueueState>,
    not_full: Condvar,
    not_empty: Notify,
}

impl StdinQueue {
    fn new() -> Self {
        Self {
            state: Mutex::new(StdinQueueState {
                lines: VecDeque::new(),
                bytes: 0,
                pop_seq: 0,
                closed: false,
            }),
            not_full: Condvar::new(),
            not_empty: Notify::new(),
        }
    }

    fn push_blocking<F>(
        &self,
        line: String,
        cancel: &AtomicBool,
        stdout_progress: &StdoutProgress,
        stdin_done_tx: &watch::Sender<Option<StdinDone>>,
        stdin_hup_probe: &F,
    ) -> bool
    where
        F: Fn() -> StdinHupState,
    {
        let cost = line.len().saturating_add(STDIN_LINE_OVERHEAD_BYTES);
        let mut stall_state: Option<(u64, u64, std::time::Instant)> = None;
        let mut guard = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        while !guard.closed
            && !guard.lines.is_empty()
            && guard.bytes.saturating_add(cost) > MAX_STDIN_QUEUE_BYTES
        {
            if cancel.load(Ordering::Relaxed) {
                return false;
            }
            let cur_pop_seq = guard.pop_seq;
            drop(guard);

            if stdin_done_tx.borrow().is_none() {
                match stdin_hup_probe() {
                    StdinHupState::Closed => {
                        publish_stdin_done(stdin_done_tx, None);
                        stall_state = None;
                    }
                    StdinHupState::Open => {
                        // Peer still holds stdin open (for example Node.js Readable
                        // buffering stdout in userspace): never drop an active client.
                        stall_state = None;
                    }
                    StdinHupState::Unsupported => {
                        let (writer_waiting, cur_writer) = stdout_progress.snapshot();
                        if writer_waiting {
                            let now = std::time::Instant::now();
                            match stall_state {
                                Some((w, p, started)) if w == cur_writer && p == cur_pop_seq => {
                                    if now.saturating_duration_since(started) >= EOF_DRAIN_GRACE {
                                        publish_stdin_done_at(
                                            stdin_done_tx,
                                            tokio::time::Instant::from_std(started),
                                            None,
                                        );
                                        stall_state = None;
                                    }
                                }
                                _ => {
                                    stall_state = Some((cur_writer, cur_pop_seq, now));
                                }
                            }
                        } else {
                            stall_state = None;
                        }
                    }
                }
            }

            guard = self.state.lock().unwrap_or_else(PoisonError::into_inner);
            if guard.closed
                || guard.lines.is_empty()
                || guard.bytes.saturating_add(cost) <= MAX_STDIN_QUEUE_BYTES
            {
                break;
            }
            if cancel.load(Ordering::Relaxed) {
                return false;
            }
            let (next_guard, _) = self
                .not_full
                .wait_timeout(guard, Duration::from_millis(25))
                .unwrap_or_else(PoisonError::into_inner);
            guard = next_guard;
        }
        if guard.closed || cancel.load(Ordering::Relaxed) {
            return false;
        }
        guard.bytes = guard.bytes.saturating_add(cost);
        guard.lines.push_back(line);
        drop(guard);
        self.not_empty.notify_one();
        true
    }

    fn close(&self) {
        let mut guard = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        guard.closed = true;
        drop(guard);
        self.not_full.notify_all();
        self.not_empty.notify_waiters();
    }

    async fn recv(&self) -> Option<String> {
        loop {
            let notified = self.not_empty.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            {
                let mut guard = self.state.lock().unwrap_or_else(PoisonError::into_inner);
                if let Some(line) = guard.lines.pop_front() {
                    let cost = line.len().saturating_add(STDIN_LINE_OVERHEAD_BYTES);
                    guard.bytes = guard.bytes.saturating_sub(cost);
                    guard.pop_seq = guard.pop_seq.wrapping_add(1);
                    drop(guard);
                    self.not_full.notify_one();
                    return Some(line);
                }
                if guard.closed {
                    return None;
                }
            }
            notified.await;
        }
    }
}

enum PollReadReady {
    Ready,
    NotReady,
}

fn poll_fd_readable(fd: BorrowedFd<'_>, timeout: &Timespec) -> std::io::Result<PollReadReady> {
    let mut pfds = [PollFd::new(&fd, PollFlags::IN)];
    match rustix::event::poll(&mut pfds, Some(timeout)) {
        Ok(0) | Err(rustix::io::Errno::INTR) => Ok(PollReadReady::NotReady),
        Ok(_) => Ok(PollReadReady::Ready),
        Err(err) => Err(std::io::Error::from(err)),
    }
}

enum ReadLineOutcome {
    Line(String),
    Eof,
    Cancelled,
}

fn read_line_capped<R: Read + 'static>(
    reader: &mut BufReader<R>,
    buf: &mut Vec<u8>,
    max_bytes: usize,
    cancel: &AtomicBool,
) -> McpResult<ReadLineOutcome> {
    buf.clear();
    let slice = Timespec {
        tv_sec: 0,
        tv_nsec: WRITER_POLL_SLICE_NS,
    };
    let mut poll_returned_ready = false;
    loop {
        if cancel.load(Ordering::Relaxed) {
            return Ok(ReadLineOutcome::Cancelled);
        }
        let available = match reader.fill_buf() {
            Ok(available) => {
                poll_returned_ready = false;
                available
            }
            Err(err) if err.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => {
                if cancel.load(Ordering::Relaxed) {
                    return Ok(ReadLineOutcome::Cancelled);
                }
                if let Some(fd) = reader_fd(reader.get_ref()) {
                    if poll_returned_ready {
                        poll_returned_ready = false;
                        std::thread::sleep(SPURIOUS_POLL_BACKOFF);
                        continue;
                    }
                    match poll_fd_readable(fd, &slice).map_err(|e| e.to_string())? {
                        PollReadReady::Ready => {
                            poll_returned_ready = true;
                        }
                        PollReadReady::NotReady => {}
                    }
                } else {
                    std::thread::sleep(SPURIOUS_POLL_BACKOFF);
                }
                continue;
            }
            Err(err) => return Err(McpError::from(err.to_string())),
        };
        if available.is_empty() {
            if buf.is_empty() {
                return Ok(ReadLineOutcome::Eof);
            }
            break;
        }
        if let Some(pos) = available.iter().position(|&b| b == b'\n') {
            if buf.len().saturating_add(pos) > max_bytes {
                return Err(McpError::from(format!(
                    "line exceeds {max_bytes}-byte limit"
                )));
            }
            if let Some((line_part, _)) = available.split_at_checked(pos) {
                buf.extend_from_slice(line_part);
            }
            reader.consume(pos + 1);
            break;
        }
        let avail_len = available.len();
        if buf.len().saturating_add(avail_len) > max_bytes {
            return Err(McpError::from(format!(
                "line exceeds {max_bytes}-byte limit"
            )));
        }
        buf.extend_from_slice(available);
        reader.consume(avail_len);
    }
    if buf.last() == Some(&b'\r') {
        buf.pop();
    }
    Ok(ReadLineOutcome::Line(
        String::from_utf8_lossy(buf).into_owned(),
    ))
}

async fn wait_cancelled(rx: &mut watch::Receiver<bool>) {
    if *rx.borrow() {
        return;
    }
    while rx.changed().await.is_ok() {
        if *rx.borrow() {
            return;
        }
    }
}

async fn wait_drain_stall(since: tokio::time::Instant, stdout_progress: &StdoutProgress) {
    let since_ms = stdout_progress.elapsed_ms(since.into_std());
    let mut deadline_ms = since_ms
        .max(stdout_progress.last_advance_ms())
        .saturating_add(EOF_DRAIN_GRACE_MS);
    loop {
        let Some(std_target) = stdout_progress
            .epoch
            .checked_add(Duration::from_millis(deadline_ms))
        else {
            return;
        };
        tokio::time::sleep_until(tokio::time::Instant::from_std(std_target)).await;
        let last_ms = stdout_progress.last_advance_ms();
        if last_ms > since_ms {
            let next_deadline_ms = last_ms.saturating_add(EOF_DRAIN_GRACE_MS);
            if next_deadline_ms > deadline_ms {
                deadline_ms = next_deadline_ms;
                continue;
            }
        }
        return;
    }
}

async fn wait_eof_deadline(
    rx: &mut watch::Receiver<Option<StdinDone>>,
    stdout_progress: &StdoutProgress,
) -> Option<String> {
    let done = loop {
        if let Some(done) = rx.borrow().clone() {
            break done;
        }
        if rx.changed().await.is_err() {
            if let Some(done) = rx.borrow().clone() {
                break done;
            }
            std::future::pending::<()>().await;
        }
    };
    wait_drain_stall(done.at, stdout_progress).await;
    rx.borrow().as_ref().and_then(|d| d.err.clone())
}

fn publish_stdin_done(tx: &watch::Sender<Option<StdinDone>>, err: Option<String>) {
    publish_stdin_done_at(
        tx,
        tokio::time::Instant::from_std(std::time::Instant::now()),
        err,
    );
}

fn publish_stdin_done_at(
    tx: &watch::Sender<Option<StdinDone>>,
    at: tokio::time::Instant,
    err: Option<String>,
) {
    tx.send_modify(|slot| match slot {
        Some(existing) => {
            if existing.err.is_none() && err.is_some() {
                existing.err = err;
            }
        }
        None => {
            *slot = Some(StdinDone { at, err });
        }
    });
}

fn poll_fd_hup(fd: BorrowedFd<'_>) -> StdinHupState {
    let is_peer_stream = matches!(
        rustix::fs::fstat(fd).map(|st| FileType::from_raw_mode(st.st_mode)),
        Ok(FileType::Fifo | FileType::Socket)
    );
    if !is_peer_stream {
        return StdinHupState::Unsupported;
    }

    #[cfg(target_os = "linux")]
    let events = PollFlags::IN | PollFlags::RDHUP;
    #[cfg(not(target_os = "linux"))]
    let events = PollFlags::IN;

    let mut fds = [PollFd::new(&fd, events)];
    let zero = Timespec {
        tv_sec: 0,
        tv_nsec: 0,
    };
    let Ok(ready) = rustix::event::poll(&mut fds, Some(&zero)) else {
        return StdinHupState::Open;
    };
    if ready == 0 {
        return StdinHupState::Open;
    }
    let revents = fds[0].revents();
    #[cfg(target_os = "linux")]
    let hup = revents.contains(PollFlags::HUP) || revents.contains(PollFlags::RDHUP);
    #[cfg(not(target_os = "linux"))]
    let hup = revents.contains(PollFlags::HUP);
    if hup {
        StdinHupState::Closed
    } else {
        StdinHupState::Open
    }
}

fn reader_fd<R: 'static>(reader: &R) -> Option<BorrowedFd<'_>> {
    let any: &dyn Any = reader;
    if let Some(stdin) = any.downcast_ref::<std::io::Stdin>() {
        return Some(stdin.as_fd());
    }
    if let Some(file) = any.downcast_ref::<std::fs::File>() {
        return Some(file.as_fd());
    }
    if let Some(pipe) = any.downcast_ref::<std::io::PipeReader>() {
        return Some(pipe.as_fd());
    }
    if let Some(sock) = any.downcast_ref::<std::os::unix::net::UnixStream>() {
        return Some(sock.as_fd());
    }
    None
}

fn probe_reader_hup<R: 'static>(reader: &R) -> StdinHupState {
    reader_fd(reader).map_or(StdinHupState::Unsupported, poll_fd_hup)
}

enum DispatchSendOutcome {
    Sent,
    Cancelled,
    EofTimedOut(Option<String>),
}

async fn send_response_or_eof(
    out_tx: &mpsc::Sender<Vec<u8>>,
    resp: &Response,
    cancel: &CancelHandle,
    cancel_rx: &mut watch::Receiver<bool>,
    stdin_done_rx: &mut watch::Receiver<Option<StdinDone>>,
    stdout_progress: &StdoutProgress,
) -> DispatchSendOutcome {
    if cancel.is_cancelled() {
        return DispatchSendOutcome::Cancelled;
    }
    let data = marshal_response_bytes(resp);
    tokio::select! {
        biased;
        () = wait_cancelled(cancel_rx) => DispatchSendOutcome::Cancelled,
        err = wait_eof_deadline(stdin_done_rx, stdout_progress) => DispatchSendOutcome::EofTimedOut(err),
        res = out_tx.send(data) => {
            if res.is_err() {
                cancel.cancel();
                DispatchSendOutcome::Cancelled
            } else {
                DispatchSendOutcome::Sent
            }
        }
    }
}

async fn send_response_cancellable(
    out_tx: &mpsc::Sender<Vec<u8>>,
    resp: &Response,
    cancel: &CancelHandle,
    cancel_rx: &mut watch::Receiver<bool>,
) -> bool {
    if cancel.is_cancelled() {
        return false;
    }
    let data = marshal_response_bytes(resp);
    tokio::select! {
        biased;
        () = wait_cancelled(cancel_rx) => false,
        res = out_tx.send(data) => {
            if res.is_err() {
                cancel.cancel();
                return false;
            }
            true
        }
    }
}

async fn drain_tasks_and_writer(
    join_set: &mut JoinSet<()>,
    writer_done: &mut Option<oneshot::Receiver<()>>,
) {
    while join_set.join_next().await.is_some() {}
    if let Some(rx) = writer_done.as_mut() {
        let _ = rx.await;
        *writer_done = None;
    }
}

async fn drain_bounded(
    join_set: &mut JoinSet<()>,
    writer_done: &mut Option<oneshot::Receiver<()>>,
    budget: Duration,
) {
    if tokio::time::timeout(budget, drain_tasks_and_writer(join_set, writer_done))
        .await
        .is_err()
    {
        join_set.abort_all();
    }
}

/// Serves JSON-RPC 2.0 MCP requests over line-delimited stdio until EOF or cancellation.
pub async fn serve_stdio<R, W>(
    server: Arc<Server>,
    reader: R,
    writer: W,
    cancel: CancelHandle,
) -> McpResult<()>
where
    R: Read + Send + 'static,
    W: Write + Send + 'static,
{
    let stdin_queue = Arc::new(StdinQueue::new());
    let reader_queue = Arc::clone(&stdin_queue);
    let (stdin_done_tx, mut stdin_done_rx) = watch::channel::<Option<StdinDone>>(None);
    let reader_cancel = cancel.flag();
    let stdout_progress = Arc::new(StdoutProgress::new());
    let reader_stdout_progress = Arc::clone(&stdout_progress);

    // Detached stdin reader thread: shutdown never blocks waiting to join stdin.
    std::thread::spawn(move || {
        let mut buf_reader = BufReader::with_capacity(64 * 1024, reader);
        let mut raw_buf = Vec::with_capacity(4096);
        loop {
            if reader_cancel.load(Ordering::Relaxed) {
                reader_queue.close();
                return;
            }
            match read_line_capped(
                &mut buf_reader,
                &mut raw_buf,
                MAX_STDIO_LINE_BYTES,
                &reader_cancel,
            ) {
                Ok(ReadLineOutcome::Line(line)) => {
                    let probe = || probe_reader_hup(buf_reader.get_ref());
                    if !reader_queue.push_blocking(
                        line,
                        &reader_cancel,
                        &reader_stdout_progress,
                        &stdin_done_tx,
                        &probe,
                    ) {
                        return;
                    }
                }
                Ok(ReadLineOutcome::Eof) => {
                    publish_stdin_done(&stdin_done_tx, None);
                    reader_queue.close();
                    return;
                }
                Ok(ReadLineOutcome::Cancelled) => {
                    reader_queue.close();
                    return;
                }
                Err(err) => {
                    publish_stdin_done(&stdin_done_tx, Some(err.to_string()));
                    reader_queue.close();
                    return;
                }
            }
        }
    });

    let (out_tx, mut out_rx) = mpsc::channel::<Vec<u8>>(STDOUT_CHANNEL_BOUND);
    let (writer_done_tx, writer_done_rx) = oneshot::channel::<()>();
    let writer_cancel = cancel.clone();
    let writer_cancel_flag = cancel.flag();
    let writer_progress = Arc::clone(&stdout_progress);

    // Detached stdout writer thread: stalled pipes never block Tokio workers or process exit.
    std::thread::spawn(move || {
        let mut writer = writer;
        let _ = writer.flush();
        let fd_kind = writer_fd(&writer).map(classify_writer_fd);
        while let Some(data) = out_rx.blocking_recv() {
            let write_res = if let Some((fd, kind)) = writer_fd(&writer).zip(fd_kind) {
                write_fd_with_progress(fd, kind, &data, &writer_progress, &writer_cancel_flag)
            } else {
                write_generic_with_progress(
                    &mut writer,
                    &data,
                    &writer_progress,
                    &writer_cancel_flag,
                )
            };
            if write_res.is_err() {
                writer_cancel.cancel();
                break;
            }
        }
        let _ = writer_done_tx.send(());
    });

    let sem = Arc::new(Semaphore::new(MAX_INFLIGHT_REQUESTS));
    let mut join_set: JoinSet<()> = JoinSet::new();
    let mut cancel_rx = cancel.subscribe();
    let mut scan_err: Option<String> = None;
    let mut cancelled = cancel.is_cancelled();
    let mut eof_timed_out = false;

    if !cancelled {
        loop {
            while join_set.try_join_next().is_some() {}
            tokio::select! {
                biased;
                () = wait_cancelled(&mut cancel_rx) => {
                    cancelled = true;
                    break;
                }
                err = wait_eof_deadline(&mut stdin_done_rx, &stdout_progress) => {
                    if scan_err.is_none() {
                        scan_err = err;
                    }
                    eof_timed_out = true;
                    break;
                }
                Some(_) = join_set.join_next(), if !join_set.is_empty() => {}
                item = stdin_queue.recv() => {
                    let Some(raw_line) = item else {
                        break;
                    };
                    let line = raw_line.trim();
                    if line.is_empty() {
                        continue;
                    }
                    let Ok(req) = serde_json::from_str::<Request>(line) else {
                        let parse_err = Response {
                            jsonrpc: "2.0",
                            id: None,
                            result: None,
                            error: Some(RpcError {
                                code: -32700,
                                message: "parse error".to_owned(),
                            }),
                        };
                        match send_response_or_eof(
                            &out_tx,
                            &parse_err,
                            &cancel,
                            &mut cancel_rx,
                            &mut stdin_done_rx,
                            &stdout_progress,
                        )
                        .await
                        {
                            DispatchSendOutcome::Sent => continue,
                            DispatchSendOutcome::Cancelled => {
                                cancelled = true;
                                break;
                            }
                            DispatchSendOutcome::EofTimedOut(err) => {
                                if scan_err.is_none() {
                                    scan_err = err;
                                }
                                eof_timed_out = true;
                                break;
                            }
                        }
                    };
                    if matches!(req.id, None | Some(Value::Null)) {
                        continue;
                    }

                    let permit = tokio::select! {
                        biased;
                        () = wait_cancelled(&mut cancel_rx) => {
                            cancelled = true;
                            break;
                        }
                        err = wait_eof_deadline(&mut stdin_done_rx, &stdout_progress) => {
                            if scan_err.is_none() {
                                scan_err = err;
                            }
                            eof_timed_out = true;
                            break;
                        }
                        res = Arc::clone(&sem).acquire_owned() => match res {
                            Ok(permit) => permit,
                            Err(_) => break,
                        },
                    };
                    let srv = Arc::clone(&server);
                    let task_out = out_tx.clone();
                    let task_cancel = cancel.clone();
                    let mut task_cancel_rx = cancel.subscribe();
                    let flag = cancel.flag();

                    join_set.spawn(async move {
                        let _permit = permit;
                        let req_id = req.id.clone();
                        let handle_res = tokio::task::spawn_blocking(move || {
                            catch_unwind(AssertUnwindSafe(|| {
                                srv.handle_request(&req, Some(&flag))
                            }))
                        })
                        .await;
                        let resp = match handle_res {
                            Ok(Ok(resp)) => resp,
                            _ => Response {
                                jsonrpc: "2.0",
                                id: req_id,
                                result: None,
                                error: Some(RpcError {
                                    code: -32603,
                                    message: "operation failed".to_owned(),
                                }),
                            },
                        };
                        let _ = send_response_cancellable(
                            &task_out,
                            &resp,
                            &task_cancel,
                            &mut task_cancel_rx,
                        )
                        .await;
                    });
                }
            }
        }
    }

    stdin_queue.close();
    drop(out_tx);
    let mut writer_done = Some(writer_done_rx);

    if cancelled || cancel.is_cancelled() {
        cancel.cancel();
        drain_bounded(&mut join_set, &mut writer_done, CANCEL_DRAIN_BUDGET).await;
        return Ok(());
    }

    let done = stdin_done_rx.borrow().clone();
    if scan_err.is_none() {
        scan_err = done.as_ref().and_then(|d| d.err.clone());
    }

    if eof_timed_out {
        cancel.cancel();
        drain_bounded(&mut join_set, &mut writer_done, Duration::from_millis(500)).await;
        if let Some(err) = scan_err {
            return Err(McpError::from(err));
        }
        return Ok(());
    }

    let done_at = done.map_or_else(tokio::time::Instant::now, |d| d.at);

    tokio::select! {
        () = drain_tasks_and_writer(&mut join_set, &mut writer_done) => {
            if let Some(err) = scan_err {
                return Err(McpError::from(err));
            }
            Ok(())
        }
        () = wait_cancelled(&mut cancel_rx) => {
            cancel.cancel();
            drain_bounded(&mut join_set, &mut writer_done, Duration::from_millis(500)).await;
            Ok(())
        }
        () = wait_drain_stall(done_at, &stdout_progress) => {
            cancel.cancel();
            drain_bounded(&mut join_set, &mut writer_done, Duration::from_millis(500)).await;
            if let Some(err) = scan_err {
                return Err(McpError::from(err));
            }
            Ok(())
        }
    }
}
