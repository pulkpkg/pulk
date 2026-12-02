//! Explicit dictation state machine.

use std::fmt;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DictationState {
    Idle,
    Listening,
    Transcribing,
    Injecting,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DictationEvent {
    HotkeyPressed,
    HotkeyReleased,
    TranscriptReady,
    Injected,
    Cancelled,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StateError {
    pub state: DictationState,
    pub event: DictationEvent,
}

impl fmt::Display for StateError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "invalid dictation transition: {:?} + {:?}",
            self.state, self.event
        )
    }
}

impl std::error::Error for StateError {}

pub fn transition(
    state: DictationState,
    event: DictationEvent,
) -> Result<DictationState, StateError> {
    match (state, event) {
        (DictationState::Idle, DictationEvent::HotkeyPressed) => Ok(DictationState::Listening),
        (DictationState::Listening, DictationEvent::HotkeyReleased) => {
            Ok(DictationState::Transcribing)
        }
        (DictationState::Transcribing, DictationEvent::TranscriptReady) => {
            Ok(DictationState::Injecting)
        }
        (DictationState::Injecting, DictationEvent::Injected) => Ok(DictationState::Idle),
        (_, DictationEvent::Cancelled) | (_, DictationEvent::Failed) => Ok(DictationState::Idle),
        _ => Err(StateError { state, event }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn valid_happy_path_transitions() {
        let s = DictationState::Idle;
        let s = transition(s, DictationEvent::HotkeyPressed).unwrap();
        assert_eq!(s, DictationState::Listening);
        let s = transition(s, DictationEvent::HotkeyReleased).unwrap();
        assert_eq!(s, DictationState::Transcribing);
        let s = transition(s, DictationEvent::TranscriptReady).unwrap();
        assert_eq!(s, DictationState::Injecting);
        let s = transition(s, DictationEvent::Injected).unwrap();
        assert_eq!(s, DictationState::Idle);
    }

    #[test]
    fn invalid_transitions_error_and_cancel_resets() {
        assert!(transition(DictationState::Idle, DictationEvent::Injected).is_err());
        assert!(transition(DictationState::Listening, DictationEvent::TranscriptReady).is_err());
        assert_eq!(
            transition(DictationState::Transcribing, DictationEvent::Cancelled).unwrap(),
            DictationState::Idle
        );
        assert_eq!(
            transition(DictationState::Injecting, DictationEvent::Failed).unwrap(),
            DictationState::Idle
        );
        let err = transition(DictationState::Idle, DictationEvent::Injected).unwrap_err();
        assert_eq!(
            err.to_string(),
            "invalid dictation transition: Idle + Injected"
        );
    }
}
