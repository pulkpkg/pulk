//! Drop-in per-language rule sets and language registry.

pub mod de;
pub mod en;
pub mod es;
pub mod fr;
pub mod it;
pub mod pt;

use super::engine::{
    CompoundSplitRules, IntroCommaRules, has_question_markers, strip_leading_prefixes,
};

/// Declarative per-language post-processing rules.
pub struct LangRules {
    pub tonal: bool,
    pub inverted_punct: Option<(char, char)>,
    pub question_starters: &'static [&'static str],
    pub question_tags: &'static [&'static str],
    pub is_question: Option<fn(&str) -> bool>,
    pub exclamations: &'static [&'static str],
    pub imperative_starters: &'static [&'static str],
    pub leading_fillers: &'static [&'static str],
    pub apply_grammar: Option<fn(&str) -> String>,
    pub intro_comma: Option<&'static IntroCommaRules>,
    pub compound_split: Option<&'static CompoundSplitRules>,
}

impl LangRules {
    pub const EMPTY: Self = Self {
        tonal: false,
        inverted_punct: None,
        question_starters: &[],
        question_tags: &[],
        is_question: None,
        exclamations: &[],
        imperative_starters: &[],
        leading_fillers: &[],
        apply_grammar: None,
        intro_comma: None,
        compound_split: None,
    };

    pub(crate) fn is_syntactic_question(&self, sentence: &str) -> bool {
        if let Some((inv_q, _)) = self.inverted_punct
            && let Some(pos) = sentence.rfind(inv_q)
            && !sentence[pos..].trim_end().trim_end_matches('?').contains('?')
        {
            return true;
        }
        if let Some(custom) = self.is_question {
            custom(sentence)
        } else if !self.question_starters.is_empty() || !self.question_tags.is_empty() {
            has_question_markers(sentence, self.question_starters, self.question_tags)
        } else {
            false
        }
    }

    pub(crate) fn has_unclosed_inverted_exclam(&self, sentence: &str) -> bool {
        self.inverted_punct.is_some_and(|(_, inv_ex)| {
            sentence
                .rfind(inv_ex)
                .is_some_and(|pos| !sentence[pos..].contains('!'))
        })
    }

    pub(crate) fn is_imperative_command(&self, sentence: &str) -> bool {
        if self.imperative_starters.is_empty() {
            return false;
        }
        let trimmed = strip_leading_prefixes(sentence, &[self.leading_fillers]);
        let Some(first_raw) = trimmed.split_whitespace().next() else {
            return false;
        };
        let first = first_raw.trim_matches(|c: char| !c.is_alphanumeric() && c != '\'');
        let mut buf = [0u8; 24];
        super::engine::to_ascii_lower_stack(first, &mut buf)
            .is_some_and(|w| super::engine::contains_sorted(self.imperative_starters, w))
    }

    pub(crate) fn is_exclamation_word(&self, word: &str) -> bool {
        if word.is_empty() {
            return false;
        }
        if word.is_ascii() {
            UNIVERSAL_EXCLAMATIONS
                .iter()
                .chain(self.exclamations)
                .any(|w| word.eq_ignore_ascii_case(w))
        } else if !self.exclamations.is_empty() {
            let lower = word.to_lowercase();
            self.exclamations.contains(&lower.as_str())
        } else {
            false
        }
    }
}

const UNIVERSAL_EXCLAMATIONS: &[&str] = &["wow", "hey", "oh", "bravo", "super"];

static DEFAULT: LangRules = LangRules::EMPTY;
static TONAL: LangRules = LangRules {
    tonal: true,
    ..LangRules::EMPTY
};

const REGISTRY: &[(&str, &LangRules)] = &[
    ("en", &en::RULES),
    ("es", &es::RULES),
    ("fr", &fr::RULES),
    ("de", &de::RULES),
    ("it", &it::RULES),
    ("pt", &pt::RULES),
];

const TONAL_LANGS: &[&str] = &["zh", "yue", "vi", "th", "lo", "my"];

/// Resolve the static rule set for a BCP-47 language tag or ISO-639 base code.
pub fn for_lang(lang: &str) -> &'static LangRules {
    let base = lang.trim().split(['-', '_']).next().unwrap_or("");
    if let Some(&(_, rules)) = REGISTRY
        .iter()
        .find(|&&(code, _)| base.eq_ignore_ascii_case(code))
    {
        rules
    } else if TONAL_LANGS.iter().any(|t| base.eq_ignore_ascii_case(t)) {
        &TONAL
    } else {
        &DEFAULT
    }
}
