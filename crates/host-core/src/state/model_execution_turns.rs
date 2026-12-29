//! Process-local ownership of approved executions admitted to durable turns.
use std::collections::HashMap;

#[derive(Default)]
pub(crate) struct ModelExecutionTurns {
    admissions: HashMap<String, Admission>,
}

struct Admission {
    session_id: String,
    turn_id: String,
}

impl ModelExecutionTurns {
    pub(crate) fn insert(&mut self, execution: &str, session: &str, turn: &str) {
        self.admissions.insert(
            execution.to_owned(),
            Admission {
                session_id: session.to_owned(),
                turn_id: turn.to_owned(),
            },
        );
    }

    pub(crate) fn get(&self, execution: &str) -> Option<&String> {
        self.admissions.get(execution).map(|entry| &entry.turn_id)
    }

    pub(crate) fn release_turn(&mut self, turn: &str) {
        self.admissions.retain(|_, entry| entry.turn_id != turn);
    }

    pub(crate) fn release_execution(&mut self, execution: &str) {
        self.admissions.remove(execution);
    }

    pub(crate) fn release_session(&mut self, session: &str) {
        self.admissions
            .retain(|_, entry| entry.session_id != session);
    }

    #[cfg(test)]
    pub(crate) fn is_empty(&self) -> bool {
        self.admissions.is_empty()
    }
}
