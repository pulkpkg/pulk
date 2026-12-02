//! Italian punctuation, question, and exclamation rules.

use super::LangRules;

pub static RULES: LangRules = LangRules {
    question_starters: &[
        "chi", "cosa", "che cosa", "dove", "quando", "come", "perché", "quale", "quali", "quanto",
        "quanta", "quanti", "quante",
    ],
    question_tags: &[", vero", ", giusto", ", no"],
    exclamations: &["ottimo"],
    ..LangRules::EMPTY
};
