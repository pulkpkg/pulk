//! French punctuation, question, and exclamation rules.

use super::LangRules;

pub static RULES: LangRules = LangRules {
    question_starters: &[
        "est-ce que", "est-ce qu'", "qu'est-ce que", "qu'est-ce qu'", "qui", "quoi", "où",
        "quand", "comment", "pourquoi", "quel", "quelle", "quels", "quelles", "combien",
    ],
    question_tags: &[", n'est-ce pas", ", non", ", hein"],
    exclamations: &["génial"],
    ..LangRules::EMPTY
};
