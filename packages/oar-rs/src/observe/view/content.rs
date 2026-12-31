use super::*;
use ViewMessage as M;
use ViewPart as P;

impl SessionView {
    fn current_content(&mut self) -> Option<&mut Vec<ViewSection>> {
        if self.open_turn < 0 {
            if let Some(M::Activity(a)) = self.messages.last_mut() {
                return Some(&mut a.sections);
            }
            return None;
        }
        self.messages
            .get_mut(self.open_turn as usize)?
            .sections_mut()
    }
    fn lane(&mut self, e: &Event, stream: &str) -> &mut Vec<ViewPart> {
        if self.open_turn < 0 {
            let continues = self
                .messages
                .iter()
                .rev()
                .find_map(|m| match m {
                    M::Turn(t) => Some(t.outcome.is_none()),
                    m if m.boundary() => Some(false),
                    _ => None,
                })
                .unwrap_or_default();
            if continues {
                self.begin(format!("turn:{stream}:{}:{}", e.session_id, e.seq), None)
            } else if !matches!(self.messages.last(), Some(M::Activity(_))) {
                self.messages.push(M::Activity(ViewActivity {
                    id: format!("activity:{stream}:{}:{}", e.session_id, e.seq),
                    sections: vec![],
                }))
            }
        }
        let sections = self.current_content().expect("created content segment");
        if !sections.last().is_some_and(|s| s.same_lane(e)) {
            sections.push(ViewSection {
                session_id: e.session_id.clone(),
                agent_path: e.agent_path.clone(),
                parts: vec![],
            })
        }
        &mut sections.last_mut().expect("created section").parts
    }
    fn append_message(&mut self, e: &Event, stream: &str) {
        let part = match &e.body {
            E::TextDelta {
                text,
                message_id,
                phase,
            } => P::Text {
                text: text.clone(),
                message_id: message_id.clone(),
                phase: phase.clone(),
            },
            E::Reasoning {
                content,
                message_id,
            } => P::Reasoning {
                content: content.clone(),
                message_id: message_id.clone(),
            },
            _ => return,
        };
        let named = matches!(
            part,
            P::Text {
                message_id: Some(_),
                ..
            } | P::Reasoning {
                message_id: Some(_),
                ..
            }
        );
        if named && let Some(sections) = self.current_content() {
            for previous in sections
                .iter_mut()
                .rev()
                .filter(|s| s.same_lane(e))
                .flat_map(|s| s.parts.iter_mut().rev())
            {
                if append_text(previous, &part, true) {
                    return;
                }
            }
        }
        let lane = self.lane(e, stream);
        if !named
            && let Some(last) = lane.last_mut()
            && append_text(last, &part, false)
        {
            return;
        }
        lane.push(part)
    }
    fn end_tools(&mut self, session: &str, all: bool) {
        for (index, m) in self.messages.iter_mut().enumerate().rev() {
            if matches!(
                m,
                M::Notice {
                    notice: ViewNotice::Exited { .. },
                    ..
                }
            ) {
                break;
            }
            if !all {
                let M::Turn(t) = m else { continue };
                if index as isize != self.open_turn && t.outcome.is_some() {
                    break;
                }
            }
            let Some(sections) = m.sections_mut() else {
                continue;
            };
            for s in sections
                .iter_mut()
                .filter(|s| s.session_id == session && s.agent_path.is_empty())
            {
                for part in &mut s.parts {
                    if let P::Tool(t) = part
                        && t.result == ViewToolResult::Running
                    {
                        t.result = ViewToolResult::Ended;
                        t.content = None
                    }
                }
            }
            if !all && matches!(m,M::Turn(t) if t.opened_by.is_some()) {
                break;
            }
        }
    }
    fn tool(&mut self, e: &Event, stream: &str, id: &str) {
        let root = self.root(e);
        let start = matches!(e.body, E::ToolCallStarted { .. });
        let input = matches!(
            e.body,
            E::ToolCallInput { .. } | E::ToolCallInputDelta { .. }
        );
        let mut crossed = false;
        let mut active = self.open_turn >= 0;
        for m in self.messages.iter_mut().rev() {
            if m.boundary() {
                if start {
                    break;
                }
                crossed |= input;
                continue;
            }
            if let M::Turn(t) = m {
                if t.outcome.is_none() {
                    active = true
                } else if start {
                    break;
                } else if input && active {
                    crossed = true
                }
            }
            if crossed && root {
                break;
            }
            let Some(sections) = m.sections_mut() else {
                continue;
            };
            for s in sections.iter_mut().rev().filter(|s| s.same_lane(e)) {
                for part in &mut s.parts {
                    if let P::Tool(t) = part
                        && t.call_id == id
                        && (!crossed || t.result == ViewToolResult::Running)
                        && (!start || t.tool == "?")
                    {
                        t.update(e);
                        return;
                    }
                }
            }
            if matches!(m,M::Turn(t) if t.opened_by.is_some()) {
                if start {
                    break;
                }
                crossed |= input && active
            }
        }
        let mut t = ToolPart {
            call_id: id.into(),
            tool: "?".into(),
            input: None,
            input_partial: None,
            output: None,
            content: None,
            elided: None,
            result: ViewToolResult::Running,
            exit_code: None,
            file_changes: None,
            started_at: None,
            ended_at: None,
        };
        t.update(e);
        self.lane(e, stream).push(P::Tool(t))
    }
    pub(super) fn event(&mut self, e: &Event, stream: &str, opened_by: Option<String>) {
        let root = self.root(e);
        let id = |kind: &str| format!("{kind}:{stream}:{}:{}", e.session_id, e.seq);
        match &e.body {
            E::TurnStarted { request_id, .. } if root => self.begin(
                format!("turn:{stream}:{request_id}"),
                Some(request_id.clone()),
            ),
            E::TurnActive { .. } if root && self.open_turn < 0 => self.begin(id("turn"), opened_by),
            E::TextDelta { .. } | E::Reasoning { .. } => self.append_message(e, stream),
            E::ToolCallStarted { call_id, .. }
            | E::ToolCallInput { call_id, .. }
            | E::ToolCallInputDelta { call_id, .. }
            | E::ToolCallProgress { call_id, .. }
            | E::ToolCallEnded { call_id, .. } => self.tool(e, stream, call_id),
            E::TurnEnded {
                outcome,
                fork_anchor,
                ..
            } if root => {
                self.end_tools(&e.session_id, false);
                self.stamp(id("turn"), outcome.clone(), fork_anchor.clone());
                self.open_turn = -1
            }
            E::AppRequest { request_id, ty } => {
                if !self
                    .pending_requests
                    .iter()
                    .any(|p| p.request_id == *request_id)
                {
                    self.pending_requests.push(PendingRequest {
                        request_id: request_id.clone(),
                        ty: ty.clone(),
                        session_id: e.session_id.clone(),
                        agent_path: e.agent_path.clone(),
                        seq: e.seq,
                        body: None,
                    })
                }
                self.lane(e, stream).push(P::AppRequest {
                    request_id: request_id.clone(),
                    ty: ty.clone(),
                    answered: false,
                    cancelled: None,
                    body: None,
                })
            }
            E::AppAnswered { request_id } => self.update_request(request_id, Some(true), None),
            E::AppRequestCancelled { request_id } => {
                self.update_request(request_id, Some(false), None)
            }
            E::ControlRejected {
                request_id,
                action: ControlAction::Prompt,
                ..
            } => self.reject_prompt(request_id),
            E::Usage { usage } => {
                let t = self
                    .usage_by_session
                    .entry(e.session_id.clone())
                    .or_default();
                if let Some(tokens) = usage.tokens {
                    t.agents.insert(
                        serde_json::to_string(&e.agent_path).expect("agent path"),
                        AgentTotal {
                            agent_path: e.agent_path.clone(),
                            tokens,
                        },
                    );
                }
                t.total = usage.total.or(t.total);
                if root && usage.context.is_some() {
                    self.context = usage.context
                }
            }
            E::Model { model } if root => self.model = Some(model.clone()),
            E::Effort { effort } if root => self.effort.clone_from(effort),
            E::ServiceTier { service_tier } if root => {
                self.service_tier = Some(service_tier.clone())
            }
            other => {
                let Some(notice) = ViewNotice::from_event(other) else {
                    return;
                };
                let terminal = root
                    && matches!(
                        notice,
                        ViewNotice::Exited { .. } | ViewNotice::Released { .. }
                    );
                if terminal {
                    if let ViewNotice::Exited { code } = notice {
                        self.end_tools(&e.session_id, true);
                        self.exited = Some(ViewExit { code })
                    }
                    self.pending_requests.clear();
                    self.open_turn = -1;
                }
                if terminal
                    || self.open_turn < 0 && matches!(notice, ViewNotice::ControlRejected { .. })
                {
                    self.messages.push(M::Notice {
                        id: id("nt"),
                        notice,
                    })
                } else {
                    self.lane(e, stream).push(P::Notice { notice })
                }
            }
        }
    }
}
fn append_text(old: &mut P, part: &P, named: bool) -> bool {
    match (old, part) {
        (
            P::Text {
                text,
                message_id,
                phase,
            },
            P::Text {
                text: words,
                message_id: next,
                phase: p,
            },
        ) if (named && message_id == next) || (!named && phase == p) => {
            text.push_str(words);
            if p.is_some() {
                phase.clone_from(p)
            }
            true
        }
        (
            P::Reasoning {
                content: ReasoningContent::Text { text },
                message_id,
            },
            P::Reasoning {
                content: ReasoningContent::Text { text: words },
                message_id: next,
            },
        ) if !named || message_id == next => {
            text.push_str(words);
            true
        }
        _ => false,
    }
}
impl ToolPart {
    fn update(&mut self, e: &Event) {
        if e.elided {
            self.elided = Some(true)
        }
        match &e.body {
            E::ToolCallStarted { tool, input, .. } => {
                self.tool.clone_from(tool);
                self.started_at.get_or_insert(e.received_at);
                if input.is_some() {
                    self.input.clone_from(input);
                    self.input_partial = None
                }
            }
            E::ToolCallInput { input, .. } => {
                self.input = Some(input.clone());
                self.input_partial = None
            }
            E::ToolCallInputDelta { delta, .. } => {
                self.input.get_or_insert_default().push_str(delta);
                self.input_partial = Some(true)
            }
            E::ToolCallProgress {
                output,
                output_delta,
                ..
            } => {
                if output.is_some() {
                    self.output.clone_from(output)
                }
                if let Some(delta) = output_delta {
                    self.output.get_or_insert_default().push_str(delta)
                }
            }
            E::ToolCallEnded {
                content,
                result,
                exit_code,
                file_changes,
                ..
            } => {
                self.output = None;
                self.ended_at = Some(e.received_at);
                if content.is_some() {
                    self.content.clone_from(content)
                }
                if file_changes.is_some() {
                    self.file_changes.clone_from(file_changes)
                }
                self.exit_code = exit_code.or(self.exit_code);
                self.result = match result {
                    Some(ToolResult::Ok) => ViewToolResult::Ok,
                    Some(ToolResult::Failed) => ViewToolResult::Failed,
                    None => ViewToolResult::Ended,
                };
            }
            _ => {}
        }
    }
}
#[skip_serializing_none]
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ToolGroup {
    pub index: usize,
    pub parts: Vec<ViewPart>,
    pub counts: Vec<ToolCount>,
    pub failed: usize,
    pub running: Option<ViewPart>,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum ToolGroupSegment {
    Part { index: usize, part: ViewPart },
    Tools(ToolGroup),
}
pub fn group_tool_activity(runtime: &str, parts: &[ViewPart]) -> Vec<ToolGroupSegment> {
    let mut segments = Vec::new();
    let mut pos = 0;
    while pos < parts.len() {
        let start = pos;
        let mut counts = IndexMap::new();
        let mut running = None;
        let mut failed = 0;
        while let Some(p @ (P::Tool(_) | P::Reasoning { .. })) = parts.get(pos) {
            if let P::Tool(t) = p {
                *counts
                    .entry(classify_tool(runtime, &t.tool, None).kind)
                    .or_insert(0) += 1;
                if t.result == ViewToolResult::Failed {
                    failed += 1
                }
                if t.result == ViewToolResult::Running {
                    running = Some(p.clone())
                }
            }
            pos += 1
        }
        if start == pos {
            segments.push(ToolGroupSegment::Part {
                index: pos,
                part: parts[pos].clone(),
            });
            pos += 1
        } else {
            let counts = counts
                .into_iter()
                .map(|(kind, count)| ToolCount { kind, count })
                .collect();
            segments.push(ToolGroupSegment::Tools(ToolGroup {
                index: start,
                parts: parts[start..pos].to_vec(),
                counts,
                failed,
                running,
            }))
        }
    }
    segments
}
