//! German punctuation, question, and exclamation rules.

use super::LangRules;

pub static RULES: LangRules = LangRules {
    question_starters: &[
        "wer", "was", "wo", "wohin", "woher", "wann", "wie", "warum", "weshalb", "wieso",
        "welche", "welcher", "welches",
    ],
    question_tags: &[", oder", ", nicht wahr", ", gell"],
    exclamations: &["toll", "klasse", "genial"],
    ..LangRules::EMPTY
};
