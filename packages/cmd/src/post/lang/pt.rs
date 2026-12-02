//! Portuguese punctuation, question, and exclamation rules.

use super::LangRules;

pub static RULES: LangRules = LangRules {
    question_starters: &[
        "o que", "quem", "onde", "quando", "como", "por que", "qual", "quais", "quanto", "quanta",
        "quantos", "quantas",
    ],
    question_tags: &[", né", ", não é", ", certo"],
    exclamations: &["ótimo", "genial"],
    ..LangRules::EMPTY
};
