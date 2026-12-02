//! Spanish punctuation, question, and exclamation rules.

use super::LangRules;

pub static RULES: LangRules = LangRules {
    inverted_punct: Some(('¿', '¡')),
    question_starters: &[
        "qué", "quién", "quiénes", "dónde", "adónde", "cuándo", "cómo", "por qué", "cuál",
        "cuáles", "cuánto", "cuánta", "cuántos", "cuántas", "acaso",
    ],
    question_tags: &[", verdad", ", ¿verdad", ", no"],
    exclamations: &["genial", "guau", "perfecto", "súper"],
    ..LangRules::EMPTY
};
