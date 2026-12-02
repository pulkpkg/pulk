//! English grammar, homophone, contraction, question, imperative, comma, and split rules.

use super::LangRules;
use super::super::engine::{
    CompoundBreak, CompoundSplitRules, IntroCommaRules, StutterRules, apply_after_phrases,
    apply_before_phrases, apply_phrase_fixes_with_context, clause_end_ctx, clause_end_ok,
    collapse_spaces_preserve_newlines, contains_sorted, dedup_stutter_words, is_unicode_word_char,
    next_word_info, prev_word_lower, prev_word_strict, replace_with_boundary, replace_with_context,
    replace_words_with_context, strip_leading_prefixes, sync_lower, to_ascii_lower_stack,
    word_left_no_hyphen_ok, word_no_hyphen_ctx, word_right_ctx,
    word_right_no_hyphen_or_possessive_ok, word_right_ok,
};

pub static RULES: LangRules = LangRules {
    question_tags: QUESTION_TAGS,
    is_question: Some(is_syntactic_question),
    exclamations: EXCLAMATIONS,
    imperative_starters: IMPERATIVE_STARTERS,
    leading_fillers: LEADING_FILLERS,
    apply_grammar: Some(apply_grammar),
    intro_comma: Some(&INTRO_COMMA),
    compound_split: Some(&COMPOUND_SPLIT),
    ..LangRules::EMPTY
};

const EXCLAMATIONS: &[&str] = &[
    "awesome", "bingo", "boom", "damn", "great", "hell", "nice", "perfect", "sweet", "whoa",
    "yeah", "yes",
];

const LEADING_FILLERS: &[&str] = &[
    "so, ",
    "so ",
    "okay, ",
    "okay ",
    "hey, ",
    "hey ",
    "well, ",
    "well ",
    "and ",
    "but ",
    "then, ",
    "then ",
    "actually, ",
    "honestly, ",
    "however, ",
    "meanwhile, ",
    "finally, ",
    "wait... ",
    "wait, ",
];

const QUESTION_TAGS: &[&str] = &[
    ", right",
    ", isn't it",
    ", aren't they",
    ", don't you",
    ", doesn't it",
    ", can't we",
    ", won't it",
    ", wouldn't it",
    ", shouldn't we",
    ", huh",
    ", yeah",
];

pub(crate) const IMPERATIVE_STARTERS: &[&str] = &[
    "add", "brainstorm", "build", "change", "check", "clean", "close", "commit", "continue",
    "copy", "create", "delete", "disable", "do", "don't", "drop", "edit", "enable", "fix",
    "format", "get", "git", "go", "have", "help", "hide", "install", "keep", "kill", "launch",
    "let's", "list", "load", "look", "make", "merge", "move", "open", "paste", "please", "print",
    "pull", "push", "put", "rebase", "refactor", "remove", "rename", "replace", "reset",
    "restart", "restore", "revert", "review", "run", "save", "search", "send", "set", "show",
    "skip", "squash", "start", "status", "stop", "switch", "take", "test", "try", "tweak", "undo",
    "update", "use", "wait", "write",
];

// ── Shared sorted clause-starter word groups (used by intro commas & compound splits) ─

pub(crate) const CORE_SUBJECTS: &[&str] = &[
    "he", "he'd", "he'll", "he's", "i", "i'd", "i'll", "i'm", "i've", "it", "it'd", "it'll",
    "it's", "let's", "she", "she'd", "she'll", "she's", "that'll", "that's", "there", "there'll",
    "there's", "they", "they'd", "they'll", "they're", "they've", "this", "we", "we'd", "we'll",
    "we're", "we've", "you", "you'd", "you'll", "you're", "you've",
];

pub(crate) const CORE_CLAUSE_OPENERS: &[&str] = &[
    "a", "all", "an", "anybody", "anyone", "anything", "both", "don't", "each", "every",
    "everybody", "everyone", "everything", "her", "here", "here's", "his", "how", "if", "its",
    "most", "my", "no", "nobody", "none", "nothing", "once", "our", "please", "since", "some",
    "somebody", "someone", "something", "the", "their", "these", "those", "what", "when", "where",
    "while", "who", "why", "your",
];

// Excluded after ", so " to avoid splitting "so that", "so many", "so few", "so any".
pub(crate) const QUANTITY_STARTERS: &[&str] = &["any", "few", "many", "that"];

pub(crate) const DISCOURSE_ADVERB_STARTERS: &[&str] = &[
    "actually", "apparently", "basically", "fortunately", "honestly", "maybe", "now", "obviously",
    "perhaps", "unfortunately", "unless", "until",
];

pub(crate) const INTRO_AUX_STARTERS: &[&str] = &[
    "are", "can", "could", "did", "do", "does", "had", "has", "have", "is", "should", "unless",
    "until", "was", "were", "which", "whose", "will", "would",
];

pub(crate) const INTRO_COMMA: IntroCommaRules = IntroCommaRules {
    words: &[
        "accordingly", "actually", "additionally", "alternatively", "anyway", "anyways",
        "apparently", "basically", "consequently", "conversely", "essentially", "finally",
        "firstly", "fortunately", "frankly", "furthermore", "generally", "honestly", "hopefully",
        "however", "ideally", "importantly", "incidentally", "instead", "interestingly", "lastly",
        "luckily", "meanwhile", "moreover", "nevertheless", "nonetheless", "normally", "obviously",
        "otherwise", "personally", "sadly", "secondly", "similarly", "specifically",
        "surprisingly", "therefore", "thirdly", "typically", "ultimately", "unfortunately",
    ],
    // Adverbs that frequently modify an immediately following adjective or participle
    // ("Surprisingly fast", "Normally disabled", "Generally available", "Otherwise identical");
    // require a clear clause starter after them before inserting a comma.
    modifier_capable: &[
        "generally", "ideally", "normally", "otherwise", "personally", "specifically",
        "surprisingly", "typically",
    ],
    clause_starters: &[
        CORE_SUBJECTS,
        CORE_CLAUSE_OPENERS,
        QUANTITY_STARTERS,
        INTRO_AUX_STARTERS,
    ],
    short_replies: &[
        "maybe", "no", "nope", "ok", "okay", "stop", "sure", "wait", "yeah", "yes",
    ],
    should_skip: Some(skip_intro_comma),
};

pub(crate) const COMPOUND_SPLIT: CompoundSplitRules = CompoundSplitRules {
    min_sentence_words: 18,
    min_clause_words: 5,
    breaks: &[
        CompoundBreak {
            prefix: "and then ",
            drop_len: 4, // drop "and "
            bonus: 4,
            starters: &[
                CORE_SUBJECTS,
                CORE_CLAUSE_OPENERS,
                QUANTITY_STARTERS,
                &["after", "before", "which", "whose"],
            ],
            allow_proper_noun: true,
            oxford_guarded: &[],
        },
        CompoundBreak {
            prefix: "and so ",
            drop_len: 4, // drop "and "
            bonus: 4,
            starters: &[
                CORE_SUBJECTS,
                CORE_CLAUSE_OPENERS,
                DISCOURSE_ADVERB_STARTERS,
                &["which", "whose"],
            ],
            allow_proper_noun: true,
            oxford_guarded: &[],
        },
        CompoundBreak {
            prefix: "so ",
            drop_len: 0,
            bonus: 2,
            starters: &[
                CORE_SUBJECTS,
                CORE_CLAUSE_OPENERS,
                DISCOURSE_ADVERB_STARTERS,
                &["which", "whose"],
            ],
            allow_proper_noun: true,
            oxford_guarded: &[],
        },
        CompoundBreak {
            prefix: "but ",
            drop_len: 0,
            bonus: 2,
            starters: &[
                CORE_SUBJECTS,
                CORE_CLAUSE_OPENERS,
                QUANTITY_STARTERS,
                DISCOURSE_ADVERB_STARTERS,
                &["then"],
            ],
            allow_proper_noun: true,
            oxford_guarded: &[],
        },
        CompoundBreak {
            prefix: "and ",
            drop_len: 4, // drop "and "
            bonus: 0,
            starters: &[CORE_SUBJECTS, &["that"]],
            allow_proper_noun: false,
            oxford_guarded: &["he", "i", "she", "that", "this", "you"],
        },
    ],
    parentheticals: &[
        "actually", "after all", "anyway", "anyways", "apparently", "as expected", "as usual",
        "as well", "at least", "basically", "by the way", "essentially", "for example", "for now",
        "fortunately", "honestly", "however", "in fact", "in general", "indeed", "instead",
        "luckily", "meanwhile", "obviously", "of course", "otherwise", "right now", "sadly",
        "so far", "thankfully", "though", "too", "unfortunately",
    ],
};

pub(crate) const STUTTER_RULES: StutterRules = StutterRules {
    words: &[
        "a", "am", "an", "and", "are", "be", "because", "been", "being", "between", "but",
        "could", "he", "he's", "i", "i'd", "i'll", "i'm", "i've", "if", "into", "is", "it's",
        "its", "might", "must", "of", "onto", "or", "our", "shall", "she", "she's", "should",
        "than", "that's", "the", "their", "there's", "they", "they'd", "they'll", "they're",
        "they've", "through", "to", "was", "we", "we'd", "we'll", "we're", "we've", "were",
        "while", "without", "would", "you'd", "you'll", "you're", "you've", "your",
    ],
    keep_double: Some(is_cleft_double_copula),
};

// ── Sorted word lists used inside grammar helpers (verified sorted in tests) ─

pub(crate) const NOUN_CANT_WONT_PREV: &[&str] = &[
    "a", "customary", "her", "his", "its", "my", "our", "the", "their", "thieves", "thieves'",
    "usual", "your",
];

pub(crate) const MIGHT_NOUN_PREV: &[&str] = &[
    "by", "combined", "economic", "financial", "full", "great", "her", "his", "industrial", "its",
    "military", "my", "of", "our", "pure", "raw", "sheer", "the", "their", "total", "true", "with",
    "your",
];

pub(crate) const LETS_LEFT_STARTERS: &[&str] = &[
    "actually", "alright", "and", "anyway", "anyways", "apparently", "basically", "but", "cool",
    "essentially", "finally", "fine", "first", "fortunately", "frankly", "generally", "great",
    "hello", "hey", "hi", "hmm", "honestly", "however", "ideally", "instead", "later", "luckily",
    "maybe", "meanwhile", "next", "nice", "no", "normally", "now", "obviously", "oh", "ok", "okay",
    "or", "otherwise", "perhaps", "personally", "please", "so", "soon", "specifically", "sure",
    "then", "today", "tomorrow", "tonight", "typically", "ultimately", "unfortunately", "wait",
    "well", "yeah", "yes",
];

pub(crate) const LETS_ADVERBS: &[&str] = &[
    "all", "also", "always", "both", "definitely", "first", "just", "maybe", "never", "probably",
    "quickly", "really", "still",
];

pub(crate) const LETS_VERBS: &[&str] = &[
    "add", "ask", "audit", "be", "begin", "benchmark", "break", "bring", "build", "bump", "buy",
    "call", "cancel", "catch", "change", "chat", "check", "choose", "clean", "clear", "close",
    "come", "commit", "compare", "compile", "confirm", "connect", "continue", "convert", "copy",
    "create", "cut", "debug", "decide", "delete", "demo", "deploy", "design", "disable", "discuss",
    "dive", "do", "double", "download", "draft", "drive", "drop", "eat", "edit", "enable", "end",
    "ensure", "execute", "explore", "export", "extract", "fetch", "figure", "fill", "filter",
    "find", "finish", "fix", "flush", "focus", "follow", "format", "generate", "get", "give", "go",
    "grab", "handle", "have", "head", "hear", "help", "hide", "hit", "hold", "ignore", "implement",
    "import", "improve", "include", "init", "insert", "inspect", "install", "investigate",
    "iterate", "join", "jump", "keep", "kill", "know", "land", "launch", "leave", "lint", "list",
    "listen", "load", "lock", "log", "look", "make", "measure", "meet", "merge", "migrate",
    "monitor", "move", "name", "open", "optimize", "order", "pack", "parse", "pass", "paste",
    "patch", "pause", "pay", "pick", "pin", "ping", "plan", "play", "post", "prepare", "preview",
    "print", "probe", "profile", "prune", "publish", "pull", "push", "put", "query", "quit",
    "read", "rebase", "rebuild", "record", "recover", "reduce", "refactor", "refresh", "release",
    "reload", "remember", "remove", "rename", "render", "reopen", "repair", "repeat", "replace",
    "reply", "report", "rerun", "reset", "resolve", "restart", "restore", "rethink", "retry",
    "return", "revert", "review", "rewrite", "roll", "route", "run", "save", "say", "scan",
    "schedule", "search", "see", "seed", "select", "send", "serve", "set", "share", "ship", "show",
    "shut", "sign", "simplify", "sit", "skip", "sleep", "solve", "sort", "spawn", "speak", "spend",
    "spin", "split", "squash", "stage", "start", "stash", "stay", "step", "stick", "stop", "store",
    "stream", "strip", "submit", "summarize", "swap", "switch", "sync", "tag", "tail", "take",
    "talk", "tell", "test", "think", "throw", "tie", "toggle", "trace", "track", "trigger", "trim",
    "try", "tune", "turn", "tweak", "unblock", "undo", "unify", "unpack", "update", "upgrade",
    "upload", "use", "validate", "verify", "visit", "wait", "walk", "watch", "wipe", "wire",
    "work", "wrap", "write", "zoom",
];

pub(crate) const WHOSE_NOUNS: &[&str] = &[
    "account", "address", "app", "approval", "bag", "book", "boss", "branch", "bug", "build",
    "call", "car", "change", "changes", "code", "coffee", "comment", "commit", "computer",
    "config", "copy", "cup", "data", "decision", "desk", "diff", "doc", "docs", "draft", "email",
    "error", "face", "fault", "feature", "file", "files", "folder", "hand", "house", "idea",
    "issue", "jacket", "job", "keys", "laptop", "line", "machine", "manager", "message", "mistake",
    "module", "name", "note", "notes", "own", "package", "password", "patch", "path", "permission",
    "phone", "place", "plan", "pr", "problem", "profile", "project", "repo", "responsibility",
    "role", "room", "seat", "server", "service", "side", "signature", "spot", "stuff", "task",
    "team", "test", "tests", "thing", "things", "ticket", "token", "turn", "version", "voice",
    "work",
];

pub(crate) const SIDE_VERB_PREV: &[&str] = &[
    "back", "backend", "bottom", "bright", "buy", "client", "dark", "demand", "each", "east",
    "either", "front", "frontend", "inner", "left", "lower", "neither", "north", "other", "outer",
    "right", "sell", "server", "south", "supply", "top", "upper", "west", "wrong",
];

pub(crate) const SIDE_PLURAL_SINGULAR_DET: &[&str] = &[
    "a", "an", "another", "every", "one", "that", "this", "which",
];

pub(crate) const SIDE_POSSESSIVES: &[&str] = &["her", "his", "its", "my", "our", "their", "your"];

pub(crate) const SIDE_DIRECT_OBJ: &[&str] = &[
    "a", "an", "everyone", "everything", "her", "him", "his", "its", "latency", "me", "my", "our",
    "people", "performance", "prices", "that", "the", "their", "them", "this", "traffic", "us",
    "users", "you", "your",
];

pub(crate) const EFFECT_CHANGE_MODIFIERS: &[&str] = &[
    "a", "any", "lasting", "major", "meaningful", "positive", "real", "significant", "systemic",
    "the",
];

pub(crate) const HOWEVER_DEGREE_WORDS: &[&str] = &[
    "bad", "big", "bright", "broken", "busy", "carefully", "cheap", "clean", "clear", "close",
    "cold", "common", "complex", "dark", "deep", "different", "difficult", "early", "easily",
    "easy", "expensive", "far", "fast", "few", "good", "great", "happy", "hard", "heavy", "high",
    "hot", "huge", "important", "interesting", "large", "late", "light", "likely", "little",
    "long", "loose", "loud", "low", "major", "many", "messy", "minor", "much", "narrow", "new",
    "nice", "obvious", "often", "old", "painful", "plain", "pretty", "quickly", "quiet", "rare",
    "rough", "sad", "safe", "serious", "sharp", "short", "similar", "simple", "slowly", "small",
    "smart", "smooth", "soon", "strange", "strict", "strong", "subtle", "tall", "tight", "tiny",
    "tired", "tough", "tricky", "ugly", "unlikely", "useful", "valid", "weak", "weird", "well",
    "wide",
];

// ── English grammar pass ──────────────────────────────────────────────────────

pub fn apply_grammar(text: &str) -> String {
    let mut out = collapse_spaces_preserve_newlines(text);
    if out.is_empty() {
        return out;
    }
    let mut lower = out.to_ascii_lowercase();

    // 1. Single-pass apostrophe-less contractions (runs before stutter & homophone fixes).
    if let Some(next) = replace_words_with_context(&out, &lower, 4, 8, lookup_contraction) {
        out = next;
        sync_lower(&mut lower, &out);
    }

    // 2. First adjacent-word stutter deduplication pass.
    if let Some(next) = dedup_stutter_words(&out, &STUTTER_RULES) {
        out = next;
        sync_lower(&mut lower, &out);
    }

    let mut changed_since_stutter = false;

    if lower.contains("lets")
        && let Some(next) = fix_lets_contraction(&out, &lower)
    {
        out = next;
        sync_lower(&mut lower, &out);
        changed_since_stutter = true;
    }

    if lower.contains("option to")
        && let Some(next) = replace_with_boundary(
            &out,
            Some(&lower),
            "option to",
            "option 2",
            true,
            |bytes, rest_lower, end| {
                end == bytes.len()
                    || matches!(bytes[end], b'.' | b',' | b'?' | b'!' | b';' | b':' | b'\n')
                    || rest_lower.starts_with(" or ")
                    || rest_lower.starts_with(" and ")
            },
        )
    {
        out = next;
        sync_lower(&mut lower, &out);
        changed_since_stutter = true;
    }

    if lower.contains("two") || lower.contains(" of") || lower.contains("alot") {
        changed_since_stutter |= apply_two_and_modal_of_fixes(&mut out, &mut lower);
    }

    if lower.contains("their") || lower.contains("they're") || lower.contains("there own") {
        changed_since_stutter |= apply_there_fixes(&mut out, &mut lower);
    }

    if lower.contains("your ") || lower.contains("you're own") {
        changed_since_stutter |= apply_your_fixes(&mut out, &mut lower);
    }

    if lower.contains("its ") || lower.contains("it's own") {
        changed_since_stutter |= apply_its_fixes(&mut out, &mut lower);
    }

    if lower.contains("then") || lower.contains("than") {
        changed_since_stutter |= apply_then_than_fixes(&mut out, &mut lower);
    }

    if lower.contains("well to") || lower.contains("me to") {
        changed_since_stutter |=
            apply_after_phrases(&mut out, &mut lower, "to", "too", &["as well", "me"], clause_end_ctx);
    }

    if lower.contains("way to ") {
        const WAY_TOO_AFTER: &[&str] = &[
            "fast", "slow", "big", "small", "bright", "dark", "loud", "quiet", "much", "many",
            "long", "short", "high", "low", "close", "far", "early", "late", "hard", "easy", "hot",
            "cold", "good", "bad",
        ];
        changed_since_stutter |=
            apply_before_phrases(&mut out, &mut lower, "way to", "way too", WAY_TOO_AFTER, word_right_ctx);
    }

    // Re-run stutter dedup only if homophone fixes could have created a new double word
    // (e.g. "going two to" -> "going to to" -> "going to").
    if changed_since_stutter
        && let Some(next) = dedup_stutter_words(&out, &STUTTER_RULES)
    {
        out = next;
        sync_lower(&mut lower, &out);
    }

    if lower.contains("who") {
        apply_whose_fixes(&mut out, &mut lower);
    }

    if lower.contains("ffect") {
        apply_affect_effect_fixes(&mut out, &mut lower);
    }

    if lower.contains("loos") || lower.contains("lose") {
        apply_lose_loose_fixes(&mut out, &mut lower);
    }

    if lower.contains(" and ") {
        apply_ampersand_fixes(&mut out, &mut lower);
    }

    // Capitalize standalone lowercase "i" / "i'm" / "i've" / "i'll" / "i'd" last so earlier
    // lowercase triggers like "was i effected" / "i loose" are normalized cleanly.
    if out.contains('i') {
        if out.contains("i'") {
            for &(from, to) in &[
                ("i'm", "I'm"),
                ("i've", "I've"),
                ("i'll", "I'll"),
                ("i'd", "I'd"),
            ] {
                if let Some(next) = replace_with_boundary(&out, None, from, to, false, word_right_ok)
                {
                    out = next;
                }
            }
        }
        if let Some(next) =
            replace_with_context(&out, None, "i", "I", false, |bytes, hay, start, end| {
                let left_dot_ok = !(start >= 2
                    && bytes[start - 1] == b'.'
                    && hay[..start - 1]
                        .chars()
                        .next_back()
                        .is_some_and(char::is_alphanumeric));
                let right_dot_ok = !(hay[end..].starts_with('.')
                    && hay[end + 1..]
                        .chars()
                        .next()
                        .is_some_and(char::is_alphanumeric));
                word_no_hyphen_ctx(bytes, hay, start, end) && left_dot_ok && right_dot_ok
            })
        {
            out = next;
        }
    }

    out
}

fn lookup_contraction(word: &str, hay: &str, start: usize) -> Option<&'static str> {
    match word {
        "dont" => Some("don't"),
        "didnt" => Some("didn't"),
        "doesnt" => Some("doesn't"),
        "isnt" => Some("isn't"),
        "arent" => Some("aren't"),
        "wasnt" => Some("wasn't"),
        "werent" => Some("weren't"),
        "hasnt" => Some("hasn't"),
        "havent" => Some("haven't"),
        "hadnt" => Some("hadn't"),
        "wouldnt" => Some("wouldn't"),
        "couldnt" => Some("couldn't"),
        "shouldnt" => Some("shouldn't"),
        "mustnt" => Some("mustn't"),
        "theyre" => Some("they're"),
        "youre" => Some("you're"),
        "youve" => Some("you've"),
        "theyve" => Some("they've"),
        "weve" => Some("we've"),
        "thats" => Some("that's"),
        "theres" => Some("there's"),
        "youd" => Some("you'd"),
        "theyd" => Some("they'd"),
        "youll" => Some("you'll"),
        "theyll" => Some("they'll"),
        "cant" if !contains_sorted(NOUN_CANT_WONT_PREV, prev_word_lower(hay, start)) => {
            Some("can't")
        }
        "wont" if !contains_sorted(NOUN_CANT_WONT_PREV, prev_word_lower(hay, start)) => {
            Some("won't")
        }
        _ => None,
    }
}

fn apply_two_and_modal_of_fixes(out: &mut String, lower: &mut String) -> bool {
    let mut changed = false;
    if lower.contains("two") {
        const TWO_BEFORE: &[&str] = &[
            "going", "try", "trying", "used", "able", "how", "ready", "wanted", "needed",
        ];
        changed |= apply_after_phrases(out, lower, "two", "to", TWO_BEFORE, word_right_ctx);
    }
    if lower.contains("alot")
        && let Some(next) = replace_with_boundary(out, Some(lower), "alot", "a lot", true, word_right_ok)
    {
        *out = next;
        sync_lower(lower, out);
        changed = true;
    }
    if lower.contains(" of") {
        const MODAL_OF_BEFORE: &[&str] = &[
            "should",
            "could",
            "would",
            "must",
            "shouldn't",
            "couldn't",
            "wouldn't",
            "mustn't",
        ];
        changed |= apply_after_phrases(
            out,
            lower,
            "of",
            "have",
            MODAL_OF_BEFORE,
            |bytes, hay, start, end| {
                word_no_hyphen_ctx(bytes, hay, start, end)
                    && !matches!(next_word_info(hay, end), Some(("course", _)))
            },
        );
        if lower.contains("might of") {
            changed |= apply_after_phrases(
                out,
                lower,
                "of",
                "have",
                &["might"],
                |bytes, hay, start, end| {
                    word_no_hyphen_ctx(bytes, hay, start, end)
                        && !matches!(next_word_info(hay, end), Some(("course", _)))
                        && !contains_sorted(MIGHT_NOUN_PREV, prev_word_lower(hay, start))
                },
            );
        }
    }
    changed
}

fn apply_there_fixes(out: &mut String, lower: &mut String) -> bool {
    let mut changed = false;
    if lower.contains("their") {
        if lower.contains("their's")
            && let Some(next) =
                replace_with_boundary(out, Some(lower), "their's", "there's", true, word_right_ok)
        {
            *out = next;
            sync_lower(lower, out);
            changed = true;
        }
        const THEIR_TO_THERE: &[&str] = &[
            "is",
            "are",
            "was",
            "were",
            "isn't",
            "aren't",
            "wasn't",
            "weren't",
            "has been",
            "have been",
            "had been",
            "won't be",
            "should be",
            "could be",
            "would be",
            "shouldn't be",
            "couldn't be",
            "wouldn't be",
            "seems to be",
            "appear to be",
            "appears to be",
        ];
        const THEIR_TO_THEYRE: &[&str] = &[
            "going to",
            "gonna",
            "not",
            "trying to",
            "working on",
            "looking for",
            "waiting for",
            "ready to",
            "able to",
            "supposed to",
        ];
        changed |= apply_before_phrases(out, lower, "their", "there", THEIR_TO_THERE, word_right_ctx);
        changed |=
            apply_before_phrases(out, lower, "their", "they're", THEIR_TO_THEYRE, word_right_ctx);
        const BEFORE_THEIR: &[&str] = &[
            "over", "out", "in", "up", "down", "right", "hi", "hey", "hello",
        ];
        changed |= apply_after_phrases(out, lower, "their", "there", BEFORE_THEIR, clause_end_ctx);
    }
    if lower.contains("they're") {
        const THEYRE_TO_THERE: &[&str] = &[
            "is",
            "are",
            "was",
            "were",
            "isn't",
            "aren't",
            "wasn't",
            "weren't",
            "has been",
            "have been",
            "had been",
        ];
        changed |=
            apply_before_phrases(out, lower, "they're", "there", THEYRE_TO_THERE, word_right_ctx);
        changed |= apply_before_phrases(out, lower, "they're", "their", &["own"], word_right_ctx);
    }
    if lower.contains("there own") {
        changed |= apply_before_phrases(out, lower, "there", "their", &["own"], word_right_ctx);
    }
    changed
}

fn apply_your_fixes(out: &mut String, lower: &mut String) -> bool {
    let mut changed = false;
    if lower.contains("your ") {
        const YOUR_TO_YOURE: &[&str] = &[
            "welcome to",
            "not",
            "going to",
            "gonna",
            "trying to",
            "supposed to",
            "able to",
            "ready to",
            "right about",
            "wrong about",
            "looking for",
            "working on",
            "waiting for",
            "talking about",
            "asking for",
            "saying that",
            "doing great",
            "doing well",
            "doing good",
            "kidding",
            "joking",
            "all set",
            "good to go",
        ];
        changed |= apply_before_phrases(out, lower, "your", "you're", YOUR_TO_YOURE, word_right_ctx);
        changed |= apply_before_phrases(
            out,
            lower,
            "your",
            "you're",
            &["welcome", "here", "there", "done", "correct"],
            clause_end_ctx,
        );
    }
    if lower.contains("you're own") {
        changed |= apply_before_phrases(out, lower, "you're", "your", &["own"], word_right_ctx);
    }
    changed
}

fn apply_its_fixes(out: &mut String, lower: &mut String) -> bool {
    let mut changed = false;
    if lower.contains("its ") {
        const ITS_TO_ITS_APOST: &[&str] = &[
            "been",
            "not",
            "going to",
            "gonna",
            "gotta",
            "a",
            "an",
            "the",
            "just a",
            "just an",
            "just the",
            "okay to",
            "ok to",
            "ready to",
            "supposed to",
            "trying to",
            "hard to",
            "easy to",
            "better to",
            "easier to",
            "harder to",
            "possible to",
            "possible that",
            "likely that",
            "weird that",
            "great that",
            "good to",
            "all good",
            "up to",
        ];
        changed |=
            apply_before_phrases(out, lower, "its", "it's", ITS_TO_ITS_APOST, word_right_ctx);
        changed |= apply_before_phrases(
            out,
            lower,
            "its",
            "it's",
            &["here", "there", "done", "ready", "okay", "ok"],
            clause_end_ctx,
        );
    }
    if lower.contains("it's own") {
        changed |= apply_before_phrases(out, lower, "it's", "its", &["own"], word_right_ctx);
    }
    changed
}

fn apply_then_than_fixes(out: &mut String, lower: &mut String) -> bool {
    let mut changed = false;
    if lower.contains("then") {
        changed |=
            apply_after_phrases(out, lower, "then", "than", &["rather", "other"], word_right_ctx);
        if lower.contains(" then ") {
            const COMPARATIVES: &[&str] = &[
                "more", "less", "greater", "fewer", "better", "worse", "bigger", "smaller",
                "faster", "slower", "higher", "lower", "longer", "shorter", "older", "newer",
                "easier", "harder", "larger", "closer", "sooner", "cheaper", "simpler",
                "different",
            ];
            changed |= apply_after_phrases(
                out,
                lower,
                "then",
                "than",
                COMPARATIVES,
                |bytes, hay, _start, end| followed_by_comparison_target(bytes, &hay[end..], end),
            );
        }
    }
    if lower.contains("than") {
        changed |= apply_after_phrases(
            out,
            lower,
            "than",
            "then",
            &["and", "since", "until", "just"],
            word_right_ctx,
        );
        changed |= apply_before_phrases(out, lower, "than", "then", &["again"], word_right_ctx);
        if lower.contains("from than on") {
            changed |= apply_phrase_fixes_with_context(
                out,
                lower,
                &[("from than on", "from then on")],
                word_right_ctx,
            );
        }
        changed |= apply_after_phrases(
            out,
            lower,
            "than",
            "then",
            &["back", "by", "well", "okay"],
            clause_end_ctx,
        );
    }
    changed
}

fn is_cleft_double_copula(input: &str, w1_start: usize, w1_lower: &str) -> bool {
    let Some((prev1, p1_start)) = prev_word_strict(input, w1_start) else {
        return false;
    };
    let Some((prev2, _)) = prev_word_strict(input, p1_start) else {
        return false;
    };
    if !(prev2.eq_ignore_ascii_case("what")
        || prev2.eq_ignore_ascii_case("all")
        || prev2.eq_ignore_ascii_case("whatever"))
    {
        return false;
    }
    match w1_lower {
        "is" | "was" => {
            prev1.eq_ignore_ascii_case("it")
                || prev1.eq_ignore_ascii_case("this")
                || prev1.eq_ignore_ascii_case("that")
                || prev1.eq_ignore_ascii_case("he")
                || prev1.eq_ignore_ascii_case("she")
                || prev1.eq_ignore_ascii_case("there")
        }
        "are" | "were" => {
            prev1.eq_ignore_ascii_case("they")
                || prev1.eq_ignore_ascii_case("we")
                || prev1.eq_ignore_ascii_case("you")
                || prev1.eq_ignore_ascii_case("these")
                || prev1.eq_ignore_ascii_case("those")
        }
        _ => false,
    }
}

fn fix_lets_contraction(input: &str, lower: &str) -> Option<String> {
    const LETS_HYPHEN_VERBS: &[&str] = &[
        "double-check",
        "cross-check",
        "re-run",
        "fine-tune",
        "fast-forward",
        "pre-warm",
    ];

    replace_with_context(
        input,
        Some(lower),
        "lets",
        "let's",
        true,
        |bytes, hay, start, end| {
            if !word_no_hyphen_ctx(bytes, hay, start, end) {
                return false;
            }
            let left_trimmed = hay[..start].trim_end_matches([' ', '\t']);
            let prev = prev_word_lower(hay, start);
            if matches!(prev, "now" | "then" | "soon" | "later")
                && let Some((_, prev_start)) = prev_word_strict(hay, start)
                && let Some((prev2, _)) = prev_word_strict(hay, prev_start)
                && matches!(prev2, "it" | "this" | "that" | "he" | "she")
            {
                return false;
            }
            let left_ok = left_trimmed.is_empty()
                || matches!(
                    left_trimmed.chars().next_back(),
                    Some(
                        '\n' | '.' | ',' | '?' | '!' | ';' | ':' | '(' | '[' | '"' | '-' | '—'
                            | '–' | '“'
                    )
                )
                || contains_sorted(LETS_LEFT_STARTERS, prev);
            if !left_ok {
                return false;
            }
            let Some((next_word, next_end)) = next_word_info(hay, end) else {
                return false;
            };
            if bytes.get(next_end) == Some(&b'-') {
                let word_start = next_end - next_word.len();
                let rest = &hay[word_start..];
                return LETS_HYPHEN_VERBS.iter().any(|&hv| {
                    rest.strip_prefix(hv).is_some_and(|after| {
                        after
                            .chars()
                            .next()
                            .is_none_or(|c| !is_unicode_word_char(c) && c != '-')
                    })
                });
            }
            if next_word == "go" && matches!(next_word_info(hay, next_end), Some(("of", _))) {
                return false;
            }
            if next_word == "not" || contains_sorted(LETS_VERBS, next_word) {
                return true;
            }
            if contains_sorted(LETS_ADVERBS, next_word)
                && let Some((w2, w2_end)) = next_word_info(hay, next_end)
            {
                return bytes.get(w2_end) != Some(&b'-')
                    && (w2 == "not" || contains_sorted(LETS_VERBS, w2));
            }
            false
        },
    )
}

fn apply_whose_fixes(out: &mut String, lower: &mut String) {
    if lower.contains("whose ") {
        const WHOSE_TO_WHOS: &[&str] = &[
            "going",
            "gonna",
            "trying to",
            "working on",
            "looking for",
            "looking at",
            "waiting for",
            "talking about",
            "asking for",
            "doing this",
            "doing that",
            "doing it",
            "doing the",
            "coming",
            "running it",
            "running the",
            "running this",
            "running that",
            "running late",
            "been",
            "got",
            "gotten",
            "had",
            "seen",
            "done",
            "made",
            "using",
            "maintaining",
            "owning",
            "handling it",
            "handling this",
            "handling that",
            "handling the",
            "reviewing",
            "deploying",
            "testing it",
            "testing this",
            "testing that",
            "testing the",
            "fixing",
            "calling it",
            "calling this",
            "calling that",
            "calling the",
            "calling us",
            "calling me",
            "calling you",
            "calling him",
            "calling her",
            "calling them",
            "not",
            "ready",
            "able to",
            "supposed to",
            "responsible for",
            "in charge",
            "in the",
            "on call",
            "on the",
            "on it",
            "at the",
            "at fault",
            "there",
            "here",
            "up for",
            "up next",
            "the",
            "a",
            "an",
            "my",
            "your",
            "our",
            "their",
            "his",
            "her",
        ];
        apply_before_phrases(out, lower, "whose", "who's", WHOSE_TO_WHOS, word_no_hyphen_ctx);

        apply_before_phrases(
            out,
            lower,
            "whose",
            "who's",
            &["next", "this", "that", "up", "in", "calling"],
            |bytes, hay, start, end| {
                word_left_no_hyphen_ok(bytes, start) && clause_end_ok(bytes, &hay[end..], end)
            },
        );
    }

    if lower.contains("who's") {
        apply_phrase_fixes_with_context(
            out,
            lower,
            &[("who's", "whose")],
            |bytes, hay, start, end| {
                if !word_left_no_hyphen_ok(bytes, start) {
                    return false;
                }
                let Some((next_word, next_end)) = next_word_info(hay, end) else {
                    return false;
                };
                if bytes.get(next_end) == Some(&b'-') {
                    return false;
                }
                let w2 = next_word_info(hay, next_end).map(|(w, _)| w);
                if contains_sorted(WHOSE_NOUNS, next_word) {
                    return !matches!(
                        (next_word, w2),
                        ("spot", Some("on"))
                            | ("face", Some("to"))
                            | ("side", Some("by"))
                            | ("hand", Some("in"))
                            | ("line", Some("by"))
                    );
                }
                matches!(
                    (next_word, w2),
                    ("pull" | "merge", Some("request" | "requests"))
                        | ("api" | "ssh" | "private" | "public", Some("key" | "keys"))
                        | ("source", Some("code"))
                        | ("unit", Some("test" | "tests"))
                        | ("working", Some("directory"))
                )
            },
        );
    }
}

fn apply_affect_effect_fixes(out: &mut String, lower: &mut String) {
    if lower.contains("affect") {
        if lower.contains("side affect") {
            for &(from, to, is_plural) in &[
                ("side affects", "side effects", true),
                ("side affect", "side effect", false),
            ] {
                apply_phrase_fixes_with_context(
                    out,
                    lower,
                    &[(from, to)],
                    |bytes, hay, start, end| {
                        if !word_no_hyphen_ctx(bytes, hay, start, end) {
                            return false;
                        }
                        let prev = prev_word_lower(hay, start);
                        if contains_sorted(SIDE_VERB_PREV, prev) {
                            return false;
                        }
                        if is_plural {
                            if contains_sorted(SIDE_PLURAL_SINGULAR_DET, prev) {
                                return false;
                            }
                            if contains_sorted(SIDE_POSSESSIVES, prev)
                                && next_word_info(hay, end)
                                    .is_some_and(|(w, _)| contains_sorted(SIDE_DIRECT_OBJ, w))
                            {
                                return false;
                            }
                        }
                        true
                    },
                );
            }
        }

        if lower.contains("the affect") {
            apply_phrase_fixes_with_context(
                out,
                lower,
                &[
                    ("the affect of", "the effect of"),
                    ("the affects of", "the effects of"),
                    ("the affect on", "the effect on"),
                    ("the affects on", "the effects on"),
                ],
                word_no_hyphen_ctx,
            );
        }

        const AFFECT_BEFORE: &[&str] = &[
            "take",
            "takes",
            "took",
            "taken",
            "taking",
            "in",
            "into",
            "for",
            "cause and",
            "to that",
            "have an",
            "has an",
            "had an",
            "having an",
            "no",
            "any",
            "much",
            "little",
            "big",
            "huge",
            "great",
            "major",
            "minor",
            "direct",
            "indirect",
            "net",
            "full",
            "same",
            "opposite",
            "desired",
            "intended",
            "ripple",
            "domino",
            "butterfly",
            "placebo",
            "special",
            "visual",
            "after",
        ];
        apply_after_phrases(out, lower, "affect", "effect", AFFECT_BEFORE, word_no_hyphen_ctx);
        if lower.contains("affects") {
            apply_after_phrases(
                out,
                lower,
                "affects",
                "effects",
                &["special", "visual", "after"],
                word_no_hyphen_ctx,
            );
        }
    }

    if lower.contains("effect") {
        let effect_ctx = |bytes: &[u8], hay: &str, start: usize, end: usize| -> bool {
            if !word_no_hyphen_ctx(bytes, hay, start, end) {
                return false;
            }
            if let Some((w1, w1_end)) = next_word_info(hay, end) {
                if matches!(w1, "change" | "changes") {
                    return false;
                }
                if contains_sorted(EFFECT_CHANGE_MODIFIERS, w1)
                    && let Some((w2, _)) = next_word_info(hay, w1_end)
                    && matches!(w2, "change" | "changes")
                {
                    return false;
                }
            }
            true
        };

        if lower.contains("effected") {
            const EFFECTED_BEFORE: &[&str] = &[
                "be",
                "been",
                "was",
                "were",
                "wasn't",
                "weren't",
                "is",
                "are",
                "isn't",
                "aren't",
                "is it",
                "is this",
                "is that",
                "are we",
                "are you",
                "are they",
                "was it",
                "was this",
                "was that",
                "was i",
                "were we",
                "were you",
                "were they",
                "not",
                "still",
                "also",
                "heavily",
                "badly",
                "get",
                "gets",
                "got",
                "negatively",
                "directly",
                "adversely",
            ];
            apply_after_phrases(out, lower, "effected", "affected", EFFECTED_BEFORE, effect_ctx);
        }

        if lower.contains("effecting") {
            const EFFECTING_BEFORE: &[&str] = &[
                "is", "are", "isn't", "aren't", "was", "were", "wasn't", "weren't", "not", "still",
            ];
            apply_after_phrases(out, lower, "effecting", "affecting", EFFECTING_BEFORE, effect_ctx);
        }

        const EFFECT_BEFORE: &[&str] = &[
            "will",
            "won't",
            "would",
            "wouldn't",
            "could",
            "couldn't",
            "should",
            "shouldn't",
            "can",
            "can't",
            "might",
            "may",
            "going to",
            "gonna",
            "likely to",
            "doesn't",
            "don't",
            "didn't",
            "does this",
            "does it",
            "does that",
            "did this",
            "did it",
            "did that",
            "will this",
            "will it",
            "will that",
            "negatively",
            "positively",
            "directly",
            "adversely",
            "severely",
            "greatly",
        ];
        apply_after_phrases(out, lower, "effect", "affect", EFFECT_BEFORE, effect_ctx);
    }
}

fn apply_lose_loose_fixes(out: &mut String, lower: &mut String) {
    if lower.contains("loos") {
        if lower.contains("loosing") {
            apply_phrase_fixes_with_context(out, lower, &[("loosing", "losing")], word_no_hyphen_ctx);
        }
        if lower.contains("looses") {
            apply_after_phrases(
                out,
                lower,
                "looses",
                "loses",
                &["he", "she", "it", "that"],
                word_no_hyphen_ctx,
            );
            const LOOSES_AFTER: &[&str] = &[
                "track",
                "focus",
                "weight",
                "sight",
                "touch",
                "control",
                "access",
                "data",
                "state",
                "context",
                "connection",
                "signal",
                "power",
                "time",
                "money",
            ];
            apply_before_phrases(out, lower, "looses", "loses", LOOSES_AFTER, word_no_hyphen_ctx);
        }
        if lower.contains("loose") {
            const LOOSE_BEFORE: &[&str] = &[
                "don't",
                "doesn't",
                "didn't",
                "won't",
                "can't",
                "couldn't",
                "wouldn't",
                "shouldn't",
                "let's not",
                "will",
                "would",
                "could",
                "should",
                "might",
                "may",
                "must",
                "going to",
                "gonna",
                "about to",
                "want to",
                "wanna",
                "trying to",
                "tried to",
                "afraid to",
                "hate to",
                "bound to",
                "likely to",
                "nothing to",
                "anything to",
                "something to",
                "afford to",
                "have to",
                "need to",
                "got to",
                "easy to",
                "hard to",
                "starting to",
                "able to",
                "not to",
                "to not",
                "never",
                "always",
                "we",
                "you",
                "they",
                "i",
                "did it",
                "did he",
                "did she",
                "does it",
                "does that",
                "you'll",
                "we'll",
                "they'll",
                "i'll",
                "he'll",
                "she'll",
                "it'll",
            ];
            const LOOSE_AFTER: &[&str] = &[
                "track",
                "focus",
                "weight",
                "sight",
                "touch",
                "control",
                "access",
                "data",
                "state",
                "context",
                "work",
                "progress",
                "money",
                "time",
                "sleep",
                "patience",
                "interest",
                "hope",
                "faith",
                "power",
                "connection",
                "signal",
                "my",
                "your",
                "our",
                "their",
                "its",
            ];
            apply_after_phrases(out, lower, "loose", "lose", LOOSE_BEFORE, word_no_hyphen_ctx);
            apply_before_phrases(out, lower, "loose", "lose", LOOSE_AFTER, word_no_hyphen_ctx);
        }
    }

    if lower.contains("lose") {
        const LOSE_BEFORE: &[&str] = &[
            "let", "break", "broke", "cut", "come", "came", "shake", "hang", "stay", "too",
        ];
        const LOSE_AFTER: &[&str] = &[
            "ends", "screw", "screws", "leaf", "fit", "cannon", "coupling",
        ];
        apply_after_phrases(out, lower, "lose", "loose", LOSE_BEFORE, word_no_hyphen_ctx);
        apply_before_phrases(out, lower, "lose", "loose", LOSE_AFTER, word_no_hyphen_ctx);
        if lower.contains("a lose end") {
            apply_phrase_fixes_with_context(
                out,
                lower,
                &[("a lose end", "a loose end")],
                word_no_hyphen_ctx,
            );
        }
    }
}

fn apply_ampersand_fixes(out: &mut String, lower: &mut String) {
    let bytes = out.as_bytes();
    let hay = lower.as_str();
    let Some(mut and_pos) = hay.find(" and ") else {
        return;
    };
    let mut next_buf: Option<String> = None;
    let mut copied = 0usize;
    loop {
        let mut replaced = false;
        let left_word = prev_word_lower(hay, and_pos);
        if !left_word.is_empty()
            && and_pos >= left_word.len()
            && &hay[and_pos - left_word.len()..and_pos] == left_word
        {
            let full_start = and_pos - left_word.len();
            let after_and = &hay[and_pos + 5..];
            let pair: Option<(&str, &str)> = match left_word {
                "q" if after_and.starts_with("a") => Some(("a", "Q&A")),
                "r" if after_and.starts_with("d") => Some(("d", "R&D")),
                "r" if after_and.starts_with("b") => Some(("b", "R&B")),
                "m" if after_and.starts_with("a") => Some(("a", "M&A")),
                "p" if after_and.starts_with("l") => Some(("l", "P&L")),
                "d" if after_and.starts_with("d") => Some(("d", "D&D")),
                "s" if after_and.starts_with("p") => Some(("p", "S&P")),
                "h" if after_and.starts_with("m") => Some(("m", "H&M")),
                "at" if after_and.starts_with("t") => Some(("t", "AT&T")),
                "johnson" if after_and.starts_with("johnson") => Some(("johnson", "Johnson & Johnson")),
                "ben" if after_and.starts_with("jerry's") => Some(("jerry's", "Ben & Jerry's")),
                "procter" if after_and.starts_with("gamble") => Some(("gamble", "Procter & Gamble")),
                "barnes" if after_and.starts_with("noble") => Some(("noble", "Barnes & Noble")),
                "crate" if after_and.starts_with("barrel") => Some(("barrel", "Crate & Barrel")),
                "arm" if after_and.starts_with("hammer") => Some(("hammer", "Arm & Hammer")),
                "ernst" if after_and.starts_with("young") => Some(("young", "Ernst & Young")),
                "bang" if after_and.starts_with("olufsen") => Some(("olufsen", "Bang & Olufsen")),
                _ => None,
            };
            if let Some((right_word, replacement)) = pair {
                let full_end = and_pos + 5 + right_word.len();
                let left_ok = full_start >= copied
                    && word_left_no_hyphen_ok(bytes, full_start)
                    && (full_start == 0
                        || !out[..full_start]
                            .chars()
                            .next_back()
                            .is_some_and(is_unicode_word_char));
                let right_ok =
                    word_right_no_hyphen_or_possessive_ok(bytes, &hay[full_end..], full_end);
                if left_ok && right_ok {
                    let buf = next_buf.get_or_insert_with(|| String::with_capacity(out.len()));
                    buf.push_str(&out[copied..full_start]);
                    buf.push_str(replacement);
                    copied = full_end;
                    replaced = true;
                    match hay[full_end..].find(" and ") {
                        Some(rel) => and_pos = full_end + rel,
                        None => break,
                    }
                }
            }
        }
        if !replaced {
            let next_i = and_pos + 5;
            match hay[next_i..].find(" and ") {
                Some(rel) => and_pos = next_i + rel,
                None => break,
            }
        }
    }
    if let Some(mut buf) = next_buf {
        buf.push_str(&out[copied..]);
        *out = buf;
        sync_lower(lower, out);
    }
}

fn followed_by_comparison_target(bytes: &[u8], rest_lower: &str, end: usize) -> bool {
    if bytes.get(end) != Some(&b' ') {
        return false;
    }
    let trimmed = rest_lower.trim_start_matches(' ');
    if !trimmed
        .as_bytes()
        .first()
        .is_some_and(u8::is_ascii_alphanumeric)
    {
        return false;
    }
    let next_word = trimmed
        .split(|c: char| !c.is_ascii_alphanumeric() && c != '\'')
        .next()
        .unwrap_or("");
    !matches!(
        next_word,
        "because" | "but" | "and" | "however" | "though" | "although" | "unless"
    )
}

fn skip_intro_comma(first_lower: &str, next_word: &str, rest: &str) -> bool {
    if first_lower == "however" {
        if contains_sorted(HOWEVER_DEGREE_WORDS, next_word) {
            return true;
        }
        if matches!(
            next_word,
            "you" | "we" | "they" | "it" | "he" | "she" | "i"
        ) {
            let mut v1_buf = [0u8; 16];
            let mut v2_buf = [0u8; 16];
            if let Some((v1_raw, v1_end)) = next_word_info(rest, next_word.len())
                && let Some(v1) = to_ascii_lower_stack(v1_raw, &mut v1_buf)
            {
                if matches!(
                    v1,
                    "want"
                        | "wants"
                        | "prefer"
                        | "prefers"
                        | "choose"
                        | "chooses"
                        | "slice"
                        | "slices"
                        | "look"
                        | "looks"
                        | "spin"
                        | "spins"
                        | "frame"
                        | "frames"
                        | "phrase"
                        | "phrases"
                        | "word"
                        | "words"
                ) {
                    return true;
                }
                if matches!(v1, "do" | "does")
                    && let Some((v2_raw, _)) = next_word_info(rest, v1_end)
                    && let Some(v2) = to_ascii_lower_stack(v2_raw, &mut v2_buf)
                    && matches!(v2, "it" | "this" | "that" | "them")
                {
                    return true;
                }
            }
        }
    }

    (first_lower == "instead" && next_word == "of")
        || (matches!(
            first_lower,
            "honestly" | "frankly" | "personally" | "generally"
        ) && next_word == "speaking")
        || (first_lower == "finally"
            && matches!(
                next_word,
                "done" | "fixed" | "ready" | "working" | "finished" | "here"
            ))
}

// ── English syntactic question detection ──────────────────────────────────────

fn strip_question_fillers(s: &str) -> &str {
    strip_leading_prefixes(s, &[LEADING_FILLERS, &["wait "]]).trim()
}

fn is_syntactic_question_clause_trimmed(trimmed: &str) -> bool {
    if trimmed.is_empty() {
        return false;
    }

    let mut words = trimmed
        .split_whitespace()
        .map(|w| w.trim_matches(|c: char| !c.is_alphanumeric() && c != '\''))
        .filter(|w| !w.is_empty());
    let Some(w0) = words.next() else {
        return false;
    };

    const WH_CONTRACTIONS: &[&str] = &[
        "what's", "who's", "where's", "when's", "why's", "how's", "what're", "who're", "where're",
    ];
    if WH_CONTRACTIONS.iter().any(|w| w0.eq_ignore_ascii_case(w)) {
        return true;
    }

    let Some(w1) = words.next() else {
        return false;
    };

    const WH_WORDS: &[&str] = &[
        "who", "what", "where", "when", "why", "which", "whose", "whom", "how",
    ];
    const WH_FOLLOWERS: &[&str] = &[
        "is", "are", "was", "were", "do", "does", "did", "can", "could", "will", "would",
        "should", "have", "has", "had", "might", "may", "about", "if", "else", "kind", "sort",
        "time", "color", "size", "way", "many", "much", "long", "far", "often", "old",
    ];
    if WH_WORDS.iter().any(|w| w0.eq_ignore_ascii_case(w))
        && WH_FOLLOWERS.iter().any(|w| w1.eq_ignore_ascii_case(w))
    {
        return true;
    }

    if w0.eq_ignore_ascii_case("whose")
        && let Some(w2) = words.next()
    {
        const WHOSE_AUX: &[&str] = &[
            "is", "are", "was", "were", "do", "does", "did", "can", "could", "will", "would",
            "should", "has", "have", "had", "might", "may",
        ];
        if WHOSE_AUX.iter().any(|w| w2.eq_ignore_ascii_case(w)) {
            return true;
        }
        // Also handle 2-word noun phrases like "Whose pull request is this."
        // while avoiding fronted relative clauses like "Whose fault it is remains unclear."
        const PRONOUNS: &[&str] = &["i", "you", "we", "they", "he", "she", "it"];
        let w2_is_pronoun = PRONOUNS.iter().any(|p| w2.eq_ignore_ascii_case(p));
        if !w2_is_pronoun
            && let Some(w3) = words.next()
            && WHOSE_AUX.iter().any(|w| w3.eq_ignore_ascii_case(w))
        {
            return true;
        }
    }

    // "do", "don't", and "have" frequently start imperative commands ("Do a pass",
    // "Do the build", "Don't do that", "Have a look"); require a personal/existential
    // subject rather than a determiner like "a"/"the"/"this".
    const IMPERATIVE_AUX_WORDS: &[&str] = &["do", "don't", "have"];
    const PERSONAL_SUBJECTS: &[&str] = &[
        "i", "you", "we", "they", "he", "she", "it", "there", "anyone", "anybody", "someone",
        "somebody",
    ];
    if IMPERATIVE_AUX_WORDS
        .iter()
        .any(|w| w0.eq_ignore_ascii_case(w))
    {
        return PERSONAL_SUBJECTS
            .iter()
            .any(|w| w1.eq_ignore_ascii_case(w));
    }

    const AUX_WORDS: &[&str] = &[
        "is", "are", "was", "were", "does", "did", "can", "could", "will", "would", "should",
        "has", "had", "isn't", "aren't", "wasn't", "weren't", "doesn't", "didn't", "can't",
        "couldn't", "won't", "wouldn't", "shouldn't", "haven't", "hasn't",
    ];
    const SUBJECTS: &[&str] = &[
        "i", "you", "we", "they", "he", "she", "it", "there", "this", "that", "these", "those",
        "the", "a", "an", "my", "your", "our", "any", "anyone", "anybody", "someone", "somebody",
    ];
    AUX_WORDS.iter().any(|w| w0.eq_ignore_ascii_case(w))
        && SUBJECTS.iter().any(|w| w1.eq_ignore_ascii_case(w))
}

pub fn is_syntactic_question(sentence: &str) -> bool {
    let trimmed = strip_question_fillers(sentence);
    if trimmed.is_empty() {
        return false;
    }

    let tb = trimmed.as_bytes();
    if QUESTION_TAGS.iter().any(|t| {
        tb.len() >= t.len() && tb[tb.len() - t.len()..].eq_ignore_ascii_case(t.as_bytes())
    }) {
        return true;
    }

    if is_syntactic_question_clause_trimmed(trimmed) {
        return true;
    }

    if let Some((_, tail)) = trimmed.rsplit_once(',') {
        return is_syntactic_question_clause_trimmed(strip_question_fillers(tail));
    }

    false
}
