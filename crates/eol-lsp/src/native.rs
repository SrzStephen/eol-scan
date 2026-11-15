//! Native transport: drives a [`Server`] from an `lsp_server` channel on the current thread with
//! a minimal single-threaded executor (spawned tasks + timers), so the same `async` core that runs
//! under `wasm_bindgen_futures` on WASM runs here without threads or tokio.

use std::cell::{Cell, RefCell};
use std::collections::{HashMap, VecDeque};
use std::future::Future;
use std::pin::Pin;
use std::rc::Rc;
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll, Wake, Waker};
use std::time::{Duration, Instant};

use crossbeam_channel::{select, Receiver, Sender};
use eol_core::host::Host;
use lsp_server::{Connection, Message};

use crate::server::{Flow, LocalFuture, Server, ServerDeps};

pub type Error = Box<dyn std::error::Error + Send + Sync>;
pub type Result<T> = std::result::Result<T, Error>;

struct TimerSlot {
    fired: Cell<bool>,
    waker: RefCell<Option<Waker>>,
}

thread_local! {
    static TIMERS: RefCell<Vec<(Instant, Rc<TimerSlot>)>> = const { RefCell::new(Vec::new()) };
}

struct Sleep {
    ms: u64,
    slot: Option<Rc<TimerSlot>>,
}

impl Future for Sleep {
    type Output = ();
    fn poll(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<()> {
        let slot = match &self.slot {
            Some(s) => s.clone(),
            None => {
                let s = Rc::new(TimerSlot {
                    fired: Cell::new(false),
                    waker: RefCell::new(None),
                });
                let deadline = Instant::now() + Duration::from_millis(self.ms);
                TIMERS.with(|t| t.borrow_mut().push((deadline, s.clone())));
                self.slot = Some(s.clone());
                s
            }
        };
        if slot.fired.get() {
            return Poll::Ready(());
        }
        *slot.waker.borrow_mut() = Some(cx.waker().clone());
        Poll::Pending
    }
}

/// A real-time sleep for [`ServerDeps::sleep`]. Only meaningful inside [`run_server`] /
/// [`run_server_with_output`], whose loop fires the timers of its own thread.
pub fn sleep(ms: u64) -> impl Future<Output = ()> {
    Sleep { ms, slot: None }
}

/// Fire due timers; returns the next deadline.
fn fire_timers() -> Option<Instant> {
    let now = Instant::now();
    let due: Vec<Rc<TimerSlot>> = TIMERS.with(|t| {
        let mut t = t.borrow_mut();
        let (due, keep): (Vec<_>, Vec<_>) = std::mem::take(&mut *t)
            .into_iter()
            .partition(|(d, _)| *d <= now);
        *t = keep;
        due.into_iter().map(|(_, s)| s).collect()
    });
    for s in due {
        s.fired.set(true);
        let w = s.waker.borrow_mut().take();
        if let Some(w) = w {
            w.wake();
        }
    }
    TIMERS.with(|t| t.borrow().iter().map(|(d, _)| *d).min())
}

struct TaskWaker {
    id: u64,
    ready: Arc<Mutex<VecDeque<u64>>>,
    tx: Sender<()>,
}

impl Wake for TaskWaker {
    fn wake(self: Arc<Self>) {
        self.wake_by_ref();
    }
    fn wake_by_ref(self: &Arc<Self>) {
        self.ready
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .push_back(self.id);
        let _ = self.tx.send(());
    }
}

struct Executor {
    tasks: RefCell<HashMap<u64, LocalFuture<()>>>,
    next: Cell<u64>,
    ready: Arc<Mutex<VecDeque<u64>>>,
    tx: Sender<()>,
}

impl Executor {
    fn spawn(&self, f: LocalFuture<()>) {
        let id = self.next.get();
        self.next.set(id + 1);
        self.tasks.borrow_mut().insert(id, f);
        self.ready
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .push_back(id);
    }

    fn pop_ready(&self) -> Option<u64> {
        self.ready
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .pop_front()
    }

    fn has_ready(&self) -> bool {
        !self
            .ready
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .is_empty()
    }

    fn run_ready(&self) {
        while let Some(id) = self.pop_ready() {
            // Taken out of the map while polling, so the task may spawn others.
            let Some(mut f) = self.tasks.borrow_mut().remove(&id) else {
                continue;
            };
            let waker = Waker::from(Arc::new(TaskWaker {
                id,
                ready: self.ready.clone(),
                tx: self.tx.clone(),
            }));
            if f.as_mut()
                .poll(&mut Context::from_waker(&waker))
                .is_pending()
            {
                self.tasks.borrow_mut().insert(id, f);
            }
        }
    }
}

/// Serve `conn` until the client sends `exit` or disconnects.
pub fn run_server(conn: Connection, host: Rc<dyn Host>, deps: ServerDeps) -> Result<()> {
    let Connection { sender, receiver } = conn;
    run_server_with_output(receiver, host, deps, move |m| {
        sender.send(m).map_err(|e| e.to_string())
    })
}

/// [`run_server`] with a custom output (tests use it to inject failing sends).
pub fn run_server_with_output(
    receiver: Receiver<Message>,
    host: Rc<dyn Host>,
    deps: ServerDeps,
    out: impl Fn(Message) -> std::result::Result<(), String> + 'static,
) -> Result<()> {
    let (tx, wake_rx) = crossbeam_channel::unbounded::<()>();
    let exec = Rc::new(Executor {
        tasks: RefCell::new(HashMap::new()),
        next: Cell::new(0),
        ready: Arc::new(Mutex::new(VecDeque::new())),
        tx,
    });
    let spawner = {
        let exec = exec.clone();
        Rc::new(move |f: LocalFuture<()>| exec.spawn(f))
    };
    let server = Server::new(host, deps, Rc::new(out), spawner);
    let result = loop {
        exec.run_ready();
        let next = fire_timers();
        if exec.has_ready() {
            continue;
        }
        let timer = match next {
            Some(d) => crossbeam_channel::at(d),
            None => crossbeam_channel::never(),
        };
        select! {
            recv(receiver) -> m => match m {
                Ok(m) => if server.handle(m) == Flow::Exit { break Ok(()) },
                Err(_) => break Ok(()),
            },
            recv(wake_rx) -> _ => while wake_rx.try_recv().is_ok() {},
            recv(timer) -> _ => {},
        }
    };
    // Drop pending tasks (they hold the server, which holds the spawner: break the cycle).
    let tasks = std::mem::take(&mut *exec.tasks.borrow_mut());
    drop(tasks);
    TIMERS.with(|t| t.borrow_mut().clear());
    result
}
