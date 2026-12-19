//! Read persisted Codex history without starting or resuming a thread.
//! Nullable request fields follow the realtime API convention. None omits
//! the field, Some(None) sends null, and Some(Some(value)) sends a value.
use super::*;
use serde::{Deserialize, Deserializer, Serialize, de::DeserializeOwned};
use serde_json::Map;
use serde_with::skip_serializing_none;

pub type CodexNativeQueryOptions = QueryOptions;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum CodexThreadSortKey {
    CreatedAt,
    UpdatedAt,
    RecencyAt,
    SectionPosition,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum CodexThreadSortDirection {
    Asc,
    Desc,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum CodexThreadSourceKind {
    Cli,
    Vscode,
    Exec,
    AppServer,
    SubAgent,
    SubAgentReview,
    SubAgentCompact,
    SubAgentThreadSpawn,
    SubAgentOther,
    Unknown,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(untagged)]
pub enum CodexThreadCwd {
    One(String),
    Many(Vec<String>),
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum CodexThreadTurnItemsView {
    NotLoaded,
    Summary,
    Full,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(
    tag = "type",
    rename_all = "lowercase",
    rename_all_fields = "camelCase"
)]
pub enum CodexThreadItemAnchor {
    Item { item_id: String },
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(untagged)]
pub enum CodexThreadItemCursor {
    Cursor(String),
    Anchor(CodexThreadItemAnchor),
}

#[skip_serializing_none]
#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexThreadListOptions {
    #[serde(skip)]
    pub query: CodexNativeQueryOptions,
    pub current_account_only: Option<bool>,
    pub cursor: Option<Option<String>>,
    pub limit: Option<Option<u32>>,
    pub included_thread_ids: Option<Option<Vec<String>>>,
    pub excluded_thread_ids: Option<Option<Vec<String>>>,
    pub sort_key: Option<Option<CodexThreadSortKey>>,
    pub sort_direction: Option<Option<CodexThreadSortDirection>>,
    pub model_providers: Option<Option<Vec<String>>>,
    pub source_kinds: Option<Option<Vec<CodexThreadSourceKind>>>,
    pub originators: Option<Option<Vec<String>>>,
    pub archived: Option<Option<bool>>,
    pub section_id: Option<Option<String>>,
    pub cwd: Option<Option<CodexThreadCwd>>,
    pub use_state_db_only: Option<bool>,
    pub search_term: Option<Option<String>>,
}

#[skip_serializing_none]
#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexThreadReadOptions {
    #[serde(skip)]
    pub query: CodexNativeQueryOptions,
    pub thread_id: String,
    pub include_turns: Option<bool>,
}

#[skip_serializing_none]
#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexThreadTurnListOptions {
    #[serde(skip)]
    pub query: CodexNativeQueryOptions,
    pub thread_id: String,
    pub cursor: Option<Option<String>>,
    pub limit: Option<Option<u32>>,
    pub sort_direction: Option<Option<CodexThreadSortDirection>>,
    pub items_view: Option<Option<CodexThreadTurnItemsView>>,
}

#[skip_serializing_none]
#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexThreadItemListOptions {
    #[serde(skip)]
    pub query: CodexNativeQueryOptions,
    pub thread_id: String,
    pub turn_id: Option<Option<String>>,
    pub cursor: Option<Option<CodexThreadItemCursor>>,
    pub limit: Option<Option<u32>>,
    pub sort_direction: Option<Option<CodexThreadSortDirection>>,
    pub defer_output: Option<Option<Map<String, Value>>>,
}

/// Native items are open-ended JSON objects. Preserve future types verbatim.
pub type CodexNativeItem = Map<String, Value>;

// A missing collection was not loaded. A present collection must be an array.
fn collection<'de, D: Deserializer<'de>, T: Deserialize<'de>>(
    d: D,
) -> std::result::Result<Option<Vec<T>>, D::Error> {
    Vec::<T>::deserialize(d).map(Some)
}

#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CodexNativeTurn {
    pub id: String,
    #[serde(default, deserialize_with = "collection")]
    pub items: Option<Vec<CodexNativeItem>>,
    #[serde(flatten)]
    pub native: Map<String, Value>,
}

#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CodexNativeThread {
    pub id: String,
    #[serde(default, deserialize_with = "collection")]
    pub turns: Option<Vec<CodexNativeTurn>>,
    /// Metadata such as preview, cwd, modelProvider, lineage and timestamps.
    #[serde(flatten)]
    pub native: Map<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexNativeItemEntry {
    pub turn_id: String,
    pub item: CodexNativeItem,
    #[serde(flatten)]
    pub native: Map<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CodexThreadRead {
    pub thread: CodexNativeThread,
}

/// One page. Both cursors are required in native replies and may be null.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexThreadPage<T> {
    pub data: Vec<T>,
    #[serde(deserialize_with = "Option::deserialize")]
    pub next_cursor: Option<String>,
    #[serde(deserialize_with = "Option::deserialize")]
    pub backwards_cursor: Option<String>,
    #[serde(flatten)]
    pub native: Map<String, Value>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CodexNativeQueryUnsupportedReason {
    UnsupportedInstallation,
    EndpointUnavailable,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum CodexNativeQueryOutcome<T> {
    Ok(T),
    Unsupported {
        reason: CodexNativeQueryUnsupportedReason,
    },
}

pub type CodexThreadListPage = CodexThreadPage<CodexNativeThread>;
pub type CodexThreadTurnListPage = CodexThreadPage<CodexNativeTurn>;
pub type CodexThreadItemListPage = CodexThreadPage<CodexNativeItemEntry>;
pub type CodexThreadListOutcome = CodexNativeQueryOutcome<CodexThreadListPage>;
pub type CodexThreadTurnListOutcome = CodexNativeQueryOutcome<CodexThreadTurnListPage>;
pub type CodexThreadItemListOutcome = CodexNativeQueryOutcome<CodexThreadItemListPage>;
pub type CodexThreadReadOutcome = CodexNativeQueryOutcome<CodexThreadRead>;

fn missing(method: &str, e: &wire::NativeError) -> bool {
    static NOT_FOUND: std::sync::LazyLock<regex::Regex> =
        std::sync::LazyLock::new(|| regex::Regex::new(r"(?i)\bmethod not found\b").unwrap());
    !e.exited
        && (e.native["code"] == -32601
            || NOT_FOUND.is_match(&e.message)
            || e.message.contains(&format!("unknown variant `{method}`")))
}

async fn query<T: DeserializeOwned>(
    ins: &Installation,
    q: &QueryOptions,
    method: &str,
    params: Value,
) -> Result<CodexNativeQueryOutcome<T>> {
    use CodexNativeQueryOutcome as Outcome;
    use CodexNativeQueryUnsupportedReason as Unsupported;
    // QueryOptions validates the deadline even for unsupported installations.
    q.run(method, 15, async {
        if ins.command().is_err() {
            return Ok(Outcome::Unsupported {
                reason: Unsupported::UnsupportedInstallation,
            });
        }
        let options = q.session();
        let wire = discovery::codex_client(ins, &options, "oar-native-query").await?;
        let reply = wire.call(method, params).await;
        wire.close().await?;
        let mut value = match reply {
            Ok(v) => v,
            Err(e) if missing(method, &e) => {
                return Ok(Outcome::Unsupported {
                    reason: Unsupported::EndpointUnavailable,
                });
            }
            Err(e) => return Err(e.into()),
        };
        let redactor = Redactor::from_options(&options);
        redactor.remember_runtime("codex", &options.env);
        redactor.value(&mut value);
        // The outcome owns the discriminant, even if the native page adds one.
        let invalid = || Error::protocol(format!("unexpected Codex {method} response"));
        value
            .as_object_mut()
            .ok_or_else(invalid)?
            .shift_remove("kind");
        serde_json::from_value(value)
            .map(Outcome::Ok)
            .map_err(|_| invalid())
    })
    .await
}

fn validate_thread(id: &str) -> Result<()> {
    if id.trim().is_empty() {
        return Err(Error::invalid("threadId must not be empty"));
    }
    Ok(())
}

/// List exactly one page of persisted threads. Cursors remain opaque.
/// Optional nullable fields distinguish omission (`None`), null (`Some(None)`)
/// and a value (`Some(Some(value))`).
///
/// ```no_run
/// use oar::{Installation, Result, runtimes::codex::*};
/// # async fn read(installation: &Installation) -> Result<()> {
/// let options = CodexThreadListOptions {
///     limit: Some(Some(20)),
///     use_state_db_only: Some(true),
///     ..Default::default()
/// };
/// match experimental_codex_list_threads(installation, &options).await? {
///     CodexThreadListOutcome::Ok(page) => {
///         for thread in page.data { println!("{}", thread.id); }
///     }
///     CodexThreadListOutcome::Unsupported { reason } => eprintln!("{reason:?}"),
/// }
/// # Ok(())
/// # }
/// ```
pub async fn experimental_codex_list_threads(
    ins: &Installation,
    o: &CodexThreadListOptions,
) -> Result<CodexThreadListOutcome> {
    query(ins, &o.query, "thread/list", json!(o)).await
}

/// Read a persisted thread, optionally including all turns and items.
pub async fn experimental_codex_read_thread(
    ins: &Installation,
    o: &CodexThreadReadOptions,
) -> Result<CodexThreadReadOutcome> {
    validate_thread(&o.thread_id)?;
    query(ins, &o.query, "thread/read", json!(o)).await
}

/// List one page of turns without resuming the thread.
pub async fn experimental_codex_list_thread_turns(
    ins: &Installation,
    o: &CodexThreadTurnListOptions,
) -> Result<CodexThreadTurnListOutcome> {
    validate_thread(&o.thread_id)?;
    query(ins, &o.query, "thread/turns/list", json!(o)).await
}

/// Page across a thread, or within a turn using an item anchor.
pub async fn experimental_codex_list_thread_items(
    ins: &Installation,
    o: &CodexThreadItemListOptions,
) -> Result<CodexThreadItemListOutcome> {
    validate_thread(&o.thread_id)?;
    let turn = o.turn_id.as_ref().and_then(|id| id.as_deref());
    if turn.is_some_and(|id| id.trim().is_empty()) {
        return Err(Error::invalid("turnId must not be empty"));
    }
    if matches!(o.cursor, Some(Some(CodexThreadItemCursor::Anchor(_)))) && turn.is_none() {
        return Err(Error::invalid("item anchor requires turnId"));
    }
    query(ins, &o.query, "thread/items/list", json!(o)).await
}
