use crate::*;
use indexmap::{IndexMap, IndexSet};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionGraph {
    pub nodes: Vec<SessionNode>,
    pub edges: Vec<SessionEdge>,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionNode {
    pub id: String,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionEdge {
    pub parent: String,
    pub child: String,
    pub via: LinkKind,
}
impl SessionGraph {
    pub fn derived_from(&self, id: &str) -> IndexSet<String> {
        let mut result = IndexSet::new();
        let mut queue = vec![id];
        while let Some(parent) = queue.pop() {
            for edge in &self.edges {
                if edge.parent == parent && edge.child != id && result.insert(edge.child.clone()) {
                    queue.push(&edge.child)
                }
            }
        }
        result
    }
    pub fn node(&mut self, id: &str) {
        if !self.nodes.iter().any(|n| n.id == id) {
            self.nodes.push(SessionNode { id: id.into() })
        }
    }
    pub fn observe(&mut self, r: &RawEvent) {
        self.node(&r.session_id);
        for event in r.events() {
            if let EventBody::SessionLinked { parent, child, via } = event {
                self.node(parent);
                self.node(child);
                if parent != child
                    && !self
                        .edges
                        .iter()
                        .any(|e| e.parent == *parent && e.child == *child)
                    && !self.derived_from(child).contains(parent)
                {
                    self.edges.push(SessionEdge {
                        parent: parent.clone(),
                        child: child.clone(),
                        via: *via,
                    })
                }
            }
        }
    }
}
pub fn graph_of<R: AsRef<RawEvent>>(records: &[R]) -> SessionGraph {
    let mut graph = SessionGraph::default();
    for r in records {
        graph.observe(r.as_ref())
    }
    graph
}

#[serde_with::skip_serializing_none]
#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionUsage {
    #[serialize_always]
    pub total: Option<TokenTotals>,
    pub by_agent: Option<Vec<AgentTotal>>,
    pub unattributed: Option<TokenTotals>,
    pub with_children: Option<TokenTotals>,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentTotal {
    pub agent_path: Vec<String>,
    pub tokens: TokenTotals,
}
#[derive(Default)]
struct SessionTokens {
    agents: IndexMap<Vec<String>, TokenTotals>,
    total: Option<TokenTotals>,
}
impl SessionTokens {
    fn usage(&self) -> SessionUsage {
        session_usage_from(
            self.agents
                .iter()
                .map(|(p, &tokens)| AgentTotal {
                    agent_path: p.clone(),
                    tokens,
                })
                .collect(),
            self.total,
        )
    }
}
pub fn session_usage_from(agents: Vec<AgentTotal>, reported: Option<TokenTotals>) -> SessionUsage {
    if agents.is_empty() && reported.is_none() {
        return SessionUsage::default();
    }
    let attributed = agents
        .iter()
        .fold(TokenTotals::default(), |a, b| a + b.tokens);
    let unattributed = reported
        .map(|t| t - attributed)
        .filter(|t| t.input > 0 || t.output > 0);
    let by_agent = (unattributed.is_some()
        || agents.len() > 1
        || agents.iter().any(|a| !a.agent_path.is_empty()))
    .then_some(agents);
    SessionUsage {
        total: reported.or(Some(attributed)),
        unattributed,
        by_agent,
        with_children: None,
    }
}
pub fn usage_of<R: AsRef<RawEvent>>(
    records: &[R],
    session: Option<&str>,
) -> QueryResult<SessionUsage> {
    usage_with_graph(records, session, &graph_of(records))
}
pub fn usage_with_graph<R: AsRef<RawEvent>>(
    records: &[R],
    session: Option<&str>,
    graph: &SessionGraph,
) -> QueryResult<SessionUsage> {
    let children = session.map(|s| graph.derived_from(s)).unwrap_or_default();
    let mut sessions: HashMap<&str, SessionTokens> = HashMap::new();
    let mut seq = -1;
    for r in records.iter().map(AsRef::as_ref) {
        let related = session.is_none_or(|s| s == r.session_id) || children.contains(&r.session_id);
        if related
            || r.events().iter().any(|e| {
                matches!(e, EventBody::SessionLinked { parent, child, .. }
                if children.contains(child)
                    && (Some(parent.as_str()) == session || children.contains(parent)))
            })
        {
            seq = r.seq;
        }
        if !related {
            continue;
        }
        for e in r.events() {
            if let EventBody::Usage { usage } = e {
                let st = sessions
                    .entry(if session.is_none() { "" } else { &r.session_id })
                    .or_default();
                if let Some(tokens) = usage.tokens {
                    st.agents.insert(r.agent_path.clone(), tokens);
                }
                st.total = usage.total.or(st.total);
            }
        }
    }
    let mut value = sessions
        .get(session.unwrap_or_default())
        .map(SessionTokens::usage)
        .unwrap_or_default();
    if let Some(total) = value.total {
        for t in children
            .iter()
            .filter_map(|c| sessions.get(c.as_str())?.usage().total)
        {
            value.with_children = Some(value.with_children.unwrap_or(total) + t)
        }
    }
    QueryResult { value, seq }
}
fn project<R: AsRef<RawEvent>, T: Default>(
    records: &[R],
    session: Option<&str>,
    mut fold: impl FnMut(&mut T, &EventBody),
) -> QueryResult<T> {
    let mut out = QueryResult {
        value: T::default(),
        seq: -1,
    };
    for r in records
        .iter()
        .map(AsRef::as_ref)
        .filter(|r| session.is_none_or(|s| s == r.session_id))
    {
        out.seq = r.seq;
        if r.agent_path.is_empty() {
            for e in r.events() {
                fold(&mut out.value, e)
            }
        }
    }
    out
}
pub fn model_of<R: AsRef<RawEvent>>(
    records: &[R],
    session: Option<&str>,
) -> QueryResult<Option<String>> {
    project(records, session, |v, e| {
        if let EventBody::Model { model } = e {
            *v = Some(model.clone())
        }
    })
}
pub fn effort_of<R: AsRef<RawEvent>>(
    records: &[R],
    session: Option<&str>,
) -> QueryResult<Option<String>> {
    project(records, session, |v, e| {
        if let EventBody::Effort { effort } = e {
            *v = effort.clone()
        }
    })
}
pub fn service_tier_of<R: AsRef<RawEvent>>(
    records: &[R],
    session: Option<&str>,
) -> QueryResult<Option<String>> {
    project(records, session, |v, e| {
        if let EventBody::ServiceTier { service_tier } = e {
            *v = Some(service_tier.clone())
        }
    })
}
pub fn context_usage_of<R: AsRef<RawEvent>>(
    records: &[R],
    session: Option<&str>,
) -> QueryResult<Option<ContextUsage>> {
    project(records, session, |v, e| {
        if let EventBody::Usage { usage } = e
            && usage.context.is_some()
        {
            *v = usage.context
        }
    })
}
pub fn mcp_startup_of<R: AsRef<RawEvent>>(
    records: &[R],
    session: &str,
) -> IndexMap<String, McpStartupStatus> {
    project::<_, IndexMap<String, McpStartupStatus>>(records, Some(session), |v, e| {
        if let EventBody::McpServerStartup { server, status } = e {
            v.insert(server.clone(), *status);
        }
    })
    .value
}
