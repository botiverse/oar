//! Access to the app-server connection already owned by a Codex session.
use super::*;
use std::sync::Weak;
use tokio::sync::oneshot;

/// A native request channel. This handle does not keep the subprocess alive.
#[derive(Clone)]
pub struct CodexNativeSession {
    wire: Weak<Wire>,
    pub(super) kernel: SessionKernel,
}

/// Returns None for other runtimes.
pub fn experimental_codex_native(session: &Session) -> Option<CodexNativeSession> {
    session.driver_as::<Driver>().map(|d| d.native.clone())
}

fn response(reply: std::result::Result<Value, wire::NativeError>) -> ResponseBody {
    match reply {
        Ok(native) => ResponseBody::Accepted {
            native: Some(native),
            queued: None,
        },
        Err(e) => diagnostic::native_refusal(e),
    }
}

impl CodexNativeSession {
    pub(super) fn attach(wire: &Arc<Wire>, kernel: &SessionKernel) -> Self {
        Self {
            wire: Arc::downgrade(wire),
            kernel: kernel.clone(),
        }
    }

    /// Send a native method on this connection and record its request and
    /// response. Pass None for an empty parameter object. Native methods can
    /// change session state and use the permissions of the running app-server.
    pub async fn request(
        &self,
        method: &str,
        params: impl Into<Option<Value>>,
    ) -> Result<ControlOutcome> {
        if method.trim().is_empty() {
            return Err(Error::invalid("method must not be empty"));
        }
        let params = params.into().unwrap_or_else(|| json!({}));
        if !params.is_object() {
            return Err(Error::invalid("Codex native params must be an object"));
        }
        let method = method.to_owned();
        let channel = self.clone();
        // As for regular controls, a dropped caller must not strand a request.
        tokio::spawn(async move { channel.dispatch(method, params).await })
            .await
            .map_err(|_| Error::protocol("Codex native request task failed"))
    }

    async fn dispatch(self, method: String, params: Value) -> ControlOutcome {
        let k = self.kernel;
        let (request, _, blocked) = k.begin(RequestBody::Native {
            ty: method.clone(),
            native: params.clone(),
        });
        if let Some(body) = blocked {
            return k.finish(request, body);
        }
        let Some(wire) = self.wire.upgrade() else {
            return k.finish(
                request,
                ResponseBody::rejected(RejectionCode::RuntimeExited, "runtime exited"),
            );
        };
        // Commit in the reader before it can publish the next notification.
        // If the call ends without a native reply, dropping the observer
        // hands settlement back to this task (including on write failure).
        let (tx, rx) = oneshot::channel();
        let kernel = k.clone();
        let pending = request.clone();
        let result = wire
            .observed(&method, params, move |reply| {
                let _ = tx.send(kernel.finish(pending, response(reply.clone())));
            })
            .await;
        rx.await
            .unwrap_or_else(|_| k.finish(request, response(result)))
    }
}
