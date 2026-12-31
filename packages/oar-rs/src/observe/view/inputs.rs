use super::*;

fn hidden(input: &ConversationInput, conversation: &ConversationState) -> bool {
    let Some(latest) = input.attempts.last() else {
        return false;
    };
    let mut ids = input
        .content
        .carries
        .iter()
        .filter(|id| Some(*id) != input.content.input_id.as_ref())
        .peekable();
    ids.peek().is_some()
        && ids.all(|id| {
            let r = &latest.request;
            conversation
                .carry(&r.session_id, &r.agent_path, id, &latest.stream_id)
                .is_some_and(|i| {
                    i.attempts.iter().any(|a| {
                        a.stream_id == latest.stream_id
                            && a.request.request_id() == r.request_id()
                            && a.request.seq == r.seq
                    })
                })
        })
}
impl SessionView {
    fn remove(&mut self, index: usize) {
        self.messages.remove(index);
        if self.open_turn == index as isize {
            self.open_turn = -1
        } else if self.open_turn > index as isize {
            self.open_turn -= 1
        }
    }
    fn remove_empty_turn(&mut self, id: &str) {
        if let Some(ViewMessage::Turn(t)) = self.messages.get(self.open_turn as usize)
            && t.opened_by.as_deref() == Some(id)
            && t.sections.is_empty()
        {
            self.remove(self.open_turn as usize)
        }
    }
    pub(super) fn upsert(&mut self, input: Arc<ConversationInput>, wait: bool) {
        let id = format!("in:{}", input.id);
        let index = self.messages.iter().position(|m| m.id() == id);
        let pending = self.pending_inputs.iter().position(|m| m.id == input.id);
        if input.state == DeliveryState::Withdrawn {
            if let Some(index) = index {
                self.remove(index)
            }
            if let Some(pending) = pending {
                self.pending_inputs.remove(pending);
            }
            return;
        }
        if let Some(index) = index {
            if !wait {
                self.messages[index] = ViewMessage::Input { id, input };
                return;
            }
            self.remove(index);
            if index == self.messages.len()
                && self.open_turn < 0
                && matches!(self.messages.last(),Some(ViewMessage::Turn(t)) if t.outcome.is_none())
            {
                self.open_turn = index as isize - 1
            }
        }
        if wait {
            if let Some(index) = pending {
                self.pending_inputs[index] = input
            } else {
                self.pending_inputs.push(input)
            }
        } else {
            if let Some(index) = pending {
                self.pending_inputs.remove(index);
            }
            self.messages.push(ViewMessage::Input { id, input });
            self.open_turn = -1
        }
    }
    pub(super) fn input_update(
        &mut self,
        input: &Arc<ConversationInput>,
        conversation: &ConversationState,
    ) {
        if input.state == DeliveryState::Dropped
            && let Some(a) = input.attempts.last()
            && matches!(a.request.request(), Some(RequestBody::Prompt(_)))
        {
            self.remove_empty_turn(a.request.request_id().unwrap_or_default())
        }
        for a in &input.attempts {
            if matches!(a.request.request(), Some(RequestBody::Prompt(_)))
                && let Some(d) = &a.disposition
                && d.kind == "handled"
            {
                let turn_id = format!("turn:{}:{}", a.stream_id, d.request_id);
                let index = self.messages.iter().position(|message| {
                    matches!(message, ViewMessage::Turn(t)
                        if t.id == turn_id && t.opened_by.as_ref() == Some(&d.request_id))
                });
                if let Some(index) = index
                    && let ViewMessage::Turn(turn) = &mut self.messages[index]
                {
                    if turn.sections.is_empty() && turn.outcome.is_none() {
                        self.remove(index)
                    } else {
                        turn.opened_by = None
                    }
                }
            }
        }
        if hidden(input, conversation) {
            return;
        }
        let wait = input.awaits_echo(
            conversation
                .inputs
                .values()
                .any(|i| !i.observations.is_empty()),
        );
        let queued = input
            .turn
            .as_ref()
            .is_some_and(|t| t.state == InputTurnState::Queued);
        self.upsert(
            input.clone(),
            wait && (!queued || self.pending_inputs.iter().any(|i| i.id == input.id)),
        )
    }
    pub(super) fn defer_inputs(
        &mut self,
        e: &Event,
        conversation: &ConversationState,
    ) -> Option<String> {
        let E::TurnActive { input_id } = &e.body else {
            return None;
        };
        if !self.root(e) {
            return None;
        }
        for i in conversation.inputs.values() {
            if !i
                .turn
                .as_ref()
                .is_some_and(|t| t.state == InputTurnState::Queued)
                || i.content.input_id == *input_id
                || hidden(i, conversation)
            {
                continue;
            }
            let Some(r) = i.attempts.last().map(|a| &a.request) else {
                continue;
            };
            if !r.is_root(&e.session_id) {
                continue;
            }
            if matches!(r.request(), Some(RequestBody::Prompt(_))) {
                self.remove_empty_turn(r.request_id().unwrap_or_default())
            }
            self.open_turn = -1;
            self.upsert(Arc::new(i.clone()), true)
        }
        let input = conversation.get(&e.session_id, &e.agent_path, input_id.as_deref()?)?;
        if input.turn.as_ref()?.state != InputTurnState::Active {
            return None;
        }
        let r = &input.attempts.last()?.request;
        if matches!(r.request(), Some(RequestBody::Prompt(_))) {
            r.request_id().map(str::to_owned)
        } else {
            None
        }
    }
    pub(super) fn update_request(&mut self, id: &str, answer: Option<bool>, raw: Option<Value>) {
        if answer.is_some() {
            self.pending_requests.retain(|r| r.request_id != id)
        }
        for message in self.messages.iter_mut().rev() {
            let Some(sections) = message.sections_mut() else {
                continue;
            };
            for part in sections.iter_mut().flat_map(|s| &mut s.parts) {
                if let ViewPart::AppRequest {
                    request_id,
                    body,
                    answered,
                    cancelled,
                    ..
                } = part
                    && request_id == id
                {
                    match answer {
                        Some(true) => *answered = true,
                        Some(false) => *cancelled = Some(true),
                        None => *body = raw,
                    }
                    return;
                }
            }
        }
    }
    pub(super) fn reject_prompt(&mut self, id: &str) {
        self.remove_empty_turn(id)
    }
    pub(super) fn record_facts(&mut self, r: &RawEvent, stream: &str) {
        match &r.record {
            Record::Request {
                direction: RequestDirection::ToApp,
                id,
                body,
            } => {
                let (ty, raw) = match body {
                    RequestBody::Native { ty, native } => (ty.clone(), native.clone()),
                    other => (
                        other
                            .action()
                            .map_or_else(|| "open".to_owned(), |a| a.to_string()),
                        serde_json::to_value(other).unwrap_or_default(),
                    ),
                };
                let entry = PendingRequest {
                    request_id: id.clone(),
                    ty,
                    session_id: r.session_id.clone(),
                    agent_path: r.agent_path.clone(),
                    seq: r.seq,
                    body: Some(raw.clone()),
                };
                if let Some(prev) = self
                    .pending_requests
                    .iter_mut()
                    .find(|v| v.request_id == *id)
                {
                    *prev = entry
                } else {
                    self.pending_requests.push(entry)
                }
                self.update_request(id, None, Some(raw))
            }
            Record::Request {
                direction: RequestDirection::ToRuntime,
                id,
                body: RequestBody::Prompt(_),
            } if self.root_session_id.as_ref() == Some(&r.session_id)
                && r.agent_path.is_empty() =>
            {
                self.begin(format!("turn:{stream}:{id}"), Some(id.clone()))
            }
            Record::Response {
                request_id,
                body: ResponseBody::Rejected { .. },
            } => self.remove_empty_turn(request_id),
            _ => {}
        }
    }
}
