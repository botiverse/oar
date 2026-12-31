//! One shared service per facade. Startup is serialized. A lease protects the
//! server from idle shutdown without holding any lock over an interaction.
use super::*;
use parking_lot::Mutex;
#[derive(Default)]
pub(super) struct Pool {
    state: Mutex<State>,
    opening: tokio::sync::Mutex<()>,
}
#[derive(Default)]
struct State {
    server: Option<Arc<Server>>,
    generation: u64,
    active: usize,
    idle_generation: u64,
    cancelled: CancellationToken,
}
pub(super) struct Lease {
    pub(super) server: Arc<Server>,
    pub(super) options: OpencodeProviderAuthOptions,
    pub(super) cancelled: CancellationToken,
    owner: std::sync::Weak<Pool>,
    generation: u64,
}
impl State {
    fn detach(&mut self) -> Option<Arc<Server>> {
        self.cancelled.cancel();
        self.cancelled = CancellationToken::new();
        self.generation = self.generation.wrapping_add(1);
        self.idle_generation = self.idle_generation.wrapping_add(1);
        self.active = 0;
        self.server.take()
    }
    fn lease(
        &mut self,
        server: Arc<Server>,
        owner: &Arc<Pool>,
        o: &OpencodeProviderAuthOptions,
    ) -> Lease {
        self.active += 1;
        self.idle_generation = self.idle_generation.wrapping_add(1);
        Lease {
            server,
            options: o.clone(),
            cancelled: self.cancelled.clone(),
            owner: Arc::downgrade(owner),
            generation: self.generation,
        }
    }
}
impl Drop for Lease {
    fn drop(&mut self) {
        let Some(pool) = self.owner.upgrade() else {
            return;
        };
        let generation = {
            let mut state = pool.state.lock();
            if state.generation != self.generation {
                return;
            }
            state.active -= 1;
            if state.active != 0 {
                return;
            }
            state.idle_generation
        };
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            let owner = self.owner.clone();
            let idle = self.options.idle;
            handle.spawn(async move {
                sleep(idle).await;
                let Some(pool) = owner.upgrade() else { return };
                let server = {
                    let mut state = pool.state.lock();
                    if state.idle_generation != generation || state.active != 0 {
                        return;
                    }
                    state.detach()
                };
                if let Some(s) = server {
                    let _ = s.close().await;
                }
            });
        }
    }
}
async fn launch(ins: &Installation, o: &OpencodeProviderAuthOptions) -> Result<Arc<Server>> {
    let s = Server::open(ins, &o.query.session(), false).await?;
    loop {
        if s.exited() {
            return Err(fail(
                Kind::StartupFailed,
                "OpenCode exited before loading integrations",
            ));
        }
        let mut ready = true;
        for path in ["/api/plugin", "/api/integration"] {
            let (status, response) = s.call(Method::GET, path, None).await?;
            if status == 401 {
                return Err(auth_failed());
            }
            if status != 200 {
                return Err(reject("could not load integrations", status));
            }
            ready &= !list(&response["data"]).is_empty();
        }
        if ready {
            return Ok(Arc::new(s));
        }
        sleep(Duration::from_millis(100)).await
    }
}
impl Pool {
    pub async fn close(&self) -> Result<()> {
        let server = self.state.lock().detach();
        if let Some(server) = server {
            server.close().await?
        }
        Ok(())
    }
}
impl OpencodeProviderAuth {
    pub(super) async fn lease(&self) -> Result<Lease> {
        let current = self.pool.state.lock().generation;
        let _opening = self.pool.opening.lock().await;
        let cancelled = {
            let mut state = self.pool.state.lock();
            if current != state.generation {
                return Err(fail(
                    Kind::StartupFailed,
                    "OpenCode was closed before startup",
                ));
            }
            if let Some(server) = state.server.clone() {
                if !server.exited() {
                    return Ok(state.lease(server, &self.pool, &self.options));
                }
                state.detach();
            }
            state.cancelled.clone()
        };
        let server = tokio::select! {
            biased;
            _=cancelled.cancelled()=>return Err(fail(Kind::StartupFailed,"OpenCode was closed during startup")),
            r=self.options.query.run("OpenCode server startup",30,launch(&self.installation,&self.options))=>r.map_err(|e|map_error(e,Kind::StartupFailed))?,
        };
        let mut state = self.pool.state.lock();
        if cancelled.is_cancelled() {
            return Err(fail(
                Kind::StartupFailed,
                "OpenCode was closed during startup",
            ));
        }
        state.server = Some(server.clone());
        Ok(state.lease(server, &self.pool, &self.options))
    }
}
