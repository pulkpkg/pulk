//! Shared zero-alloc text rewrite, stutter, comma, and compound-split runners.

/// Configuration for adjacent repeated-word ("stutter") deduplication.
pub struct StutterRules {
    /// Alphabetically sorted lowercase word list for O(log N) binary search.
    pub words: &'static [&'static str],
    /// Optional predicate returning `true` when a single repetition is grammatically valid
    /// (e.g. English cleft `"What it is is a bug"`), keeping 2 occurrences instead of 1.
    pub keep_double: Option<fn(input: &str, word_start: usize, word_lower: &str) -> bool>,
}

/// Configuration for sentence-initial introductory-adverb comma insertion.
pub struct IntroCommaRules {
    /// Alphabetically sorted lowercase introductory adverbs.
    pub words: &'static [&'static str],
    /// Alphabetically sorted lowercase modifier-capable adverbs.
    pub modifier_capable: &'static [&'static str],
    /// Alphabetically sorted clause-starter word groups.
    pub clause_starters: &'static [&'static [&'static str]],
    /// Alphabetically sorted short-reply words.
    pub short_replies: &'static [&'static str],
    pub should_skip: Option<fn(first_lower: &str, next_word: &str, rest: &str) -> bool>,
}

/// A single comma-preceded clause break pattern for long compound-sentence splitting.
pub struct CompoundBreak {
    /// Lowercase prefix immediately after `", "` (must end with `' '`).
    pub prefix: &'static str,
    /// Leading bytes of `prefix` to drop from the start of the split-off sentence.
    pub drop_len: usize,
    /// Score bonus favoring stronger discourse transitions.
    pub bonus: usize,
    /// Alphabetically sorted word groups allowed to start the right-hand clause.
    pub starters: &'static [&'static [&'static str]],
    /// Whether an uppercase proper noun (in a mixed-case sentence) counts as a clause starter.
    pub allow_proper_noun: bool,
    /// Alphabetically sorted subjects requiring the Oxford-list guard before splitting.
    pub oxford_guarded: &'static [&'static str],
}

/// Configuration for splitting overly long compound sentences at clause boundaries.
pub struct CompoundSplitRules {
    pub min_sentence_words: usize,
    pub min_clause_words: usize,
    pub breaks: &'static [CompoundBreak],
    /// Alphabetically sorted parenthetical phrases exempt from Oxford-list guard.
    pub parentheticals: &'static [&'static str],
}

#[inline]
pub(crate) fn is_word_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'\''
}

#[inline]
pub(crate) fn is_unicode_word_char(c: char) -> bool {
    c.is_alphanumeric() || c == '_' || c == '\'' || matches!(c, '\u{0300}'..='\u{036F}')
}

#[inline]
pub(crate) fn contains_sorted(sorted: &[&str], word: &str) -> bool {
    sorted.binary_search(&word).is_ok()
}

#[inline]
pub(crate) fn sync_lower(lower: &mut String, src: &str) {
    lower.clear();
    lower.reserve(src.len());
    // Single-pass ASCII copy+lowercase (safe for valid UTF-8 since 0x41..=0x5A never occur in multi-byte sequences).
    let buf = unsafe { lower.as_mut_vec() };
    buf.extend(src.bytes().map(|b| b.to_ascii_lowercase()));
}

#[inline]
pub(crate) fn to_ascii_lower_stack<'a, const N: usize>(
    s: &str,
    buf: &'a mut [u8; N],
) -> Option<&'a str> {
    if s.len() > N || !s.is_ascii() {
        return None;
    }
    for (dst, &src) in buf.iter_mut().zip(s.as_bytes()) {
        *dst = src.to_ascii_lowercase();
    }
    std::str::from_utf8(&buf[..s.len()]).ok()
}

#[inline]
pub(crate) fn word_left_ok(input: &str, start: usize) -> bool {
    if start == 0 {
        return true;
    }
    let prev = input.as_bytes()[start - 1];
    if prev < 0x80 {
        !is_word_char(prev)
    } else {
        !input[..start]
            .chars()
            .next_back()
            .is_some_and(is_unicode_word_char)
    }
}

#[inline]
pub(crate) fn word_left_no_hyphen_ok(bytes: &[u8], start: usize) -> bool {
    start == 0 || bytes[start - 1] != b'-'
}

#[inline]
pub(crate) fn word_right_ok(_bytes: &[u8], rest_lower: &str, _end: usize) -> bool {
    match rest_lower.as_bytes().first() {
        None => true,
        Some(&b) if b < 0x80 => !is_word_char(b),
        Some(_) => rest_lower
            .chars()
            .next()
            .is_none_or(|c| !is_unicode_word_char(c)),
    }
}

#[inline]
pub(crate) fn word_right_no_hyphen_ok(_bytes: &[u8], rest_lower: &str, _end: usize) -> bool {
    match rest_lower.as_bytes().first() {
        None => true,
        Some(&b) if b < 0x80 => !is_word_char(b) && b != b'-',
        Some(_) => rest_lower
            .chars()
            .next()
            .is_none_or(|c| !is_unicode_word_char(c) && c != '-'),
    }
}

#[inline]
pub(crate) fn word_no_hyphen_ctx(bytes: &[u8], hay: &str, start: usize, end: usize) -> bool {
    word_left_no_hyphen_ok(bytes, start) && word_right_no_hyphen_ok(bytes, &hay[end..], end)
}

#[inline]
pub(crate) fn word_right_ctx(bytes: &[u8], hay: &str, _start: usize, end: usize) -> bool {
    word_right_ok(bytes, &hay[end..], end)
}

#[inline]
pub(crate) fn word_right_no_hyphen_or_possessive_ok(
    bytes: &[u8],
    rest_lower: &str,
    end: usize,
) -> bool {
    if word_right_no_hyphen_ok(bytes, rest_lower, end) {
        return true;
    }
    if let Some(after_s) = rest_lower.strip_prefix("'s") {
        return word_right_no_hyphen_ok(bytes, after_s, end + 2);
    }
    false
}

#[inline]
pub(crate) fn clause_end_ok(bytes: &[u8], _rest_lower: &str, end: usize) -> bool {
    end == bytes.len() || matches!(bytes[end], b'.' | b',' | b'?' | b'!' | b';' | b':' | b'\n')
}

#[inline]
pub(crate) fn clause_end_ctx(bytes: &[u8], _hay: &str, _start: usize, end: usize) -> bool {
    clause_end_ok(bytes, "", end)
}

#[inline]
pub(crate) fn in_word_groups(word: &str, groups: &[&[&str]]) -> bool {
    groups.iter().any(|group| contains_sorted(group, word))
}

pub(crate) fn leading_word(s: &str) -> &str {
    let trimmed = s.trim_start();
    let end = trimmed
        .char_indices()
        .find(|&(_, ch)| !is_unicode_word_char(ch))
        .map_or(trimmed.len(), |(idx, _)| idx);
    &trimmed[..end]
}

pub(crate) fn prev_word_lower(hay_lower: &str, start: usize) -> &str {
    let trimmed = hay_lower[..start].trim_end_matches([' ', '\t']);
    let bytes = trimmed.as_bytes();
    let mut i = bytes.len();
    while i > 0 && is_word_char(bytes[i - 1]) {
        i -= 1;
    }
    if i > 0 && bytes[i - 1] >= 0x80 && trimmed[..i].chars().next_back().is_some_and(is_unicode_word_char) {
        return "";
    }
    &trimmed[i..]
}

pub(crate) fn prev_word_strict(input: &str, pos: usize) -> Option<(&str, usize)> {
    let before = &input[..pos];
    let trimmed = before.trim_end_matches([' ', '\t']);
    if trimmed.len() == before.len() || trimmed.is_empty() {
        return None;
    }
    let bytes = trimmed.as_bytes();
    let mut start = bytes.len();
    while start > 0 && is_word_char(bytes[start - 1]) {
        start -= 1;
    }
    if start == bytes.len() {
        return None;
    }
    if start > 0
        && bytes[start - 1] >= 0x80
        && trimmed[..start]
            .chars()
            .next_back()
            .is_some_and(is_unicode_word_char)
    {
        return None;
    }
    Some((&trimmed[start..], start))
}

pub(crate) fn next_word_info(hay_lower: &str, end: usize) -> Option<(&str, usize)> {
    let rest = &hay_lower[end..];
    let ws = rest.len() - rest.trim_start_matches([' ', '\t']).len();
    if ws == 0 {
        return None;
    }
    let word_start = end + ws;
    let bytes = hay_lower.as_bytes();
    let mut word_end = word_start;
    while word_end < bytes.len() && is_word_char(bytes[word_end]) {
        word_end += 1;
    }
    if word_end == word_start {
        return None;
    }
    if word_end < bytes.len()
        && bytes[word_end] >= 0x80
        && hay_lower[word_end..]
            .chars()
            .next()
            .is_some_and(is_unicode_word_char)
    {
        return None;
    }
    Some((&hay_lower[word_start..word_end], word_end))
}

fn push_capitalized(out: &mut String, s: &str) {
    let mut chars = s.chars();
    let Some(first) = chars.next() else {
        return;
    };
    for uc in first.to_uppercase() {
        out.push(uc);
    }
    out.push_str(chars.as_str());
}

fn push_matched_case(out: &mut String, matched: &str, replacement: &str) {
    if matched.chars().next().is_some_and(char::is_uppercase) {
        push_capitalized(out, replacement);
    } else {
        out.push_str(replacement);
    }
}

fn capitalize_first_char(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    push_capitalized(&mut out, s);
    out
}

pub(crate) fn replace_with_boundary<F>(
    input: &str,
    prelowered: Option<&str>,
    from: &str,
    to: &str,
    case_insensitive: bool,
    right_ok_fn: F,
) -> Option<String>
where
    F: Fn(&[u8], &str, usize) -> bool,
{
    replace_with_context(
        input,
        prelowered,
        from,
        to,
        case_insensitive,
        |bytes, hay, _start, end| right_ok_fn(bytes, &hay[end..], end),
    )
}

pub(crate) fn replace_with_context<F>(
    input: &str,
    prelowered: Option<&str>,
    from: &str,
    to: &str,
    case_insensitive: bool,
    ctx_ok: F,
) -> Option<String>
where
    F: Fn(&[u8], &str, usize, usize) -> bool,
{
    let lower_owned;
    let hay: &str = if case_insensitive {
        match prelowered {
            Some(l) => {
                debug_assert_eq!(l.len(), input.len());
                l
            }
            None => {
                lower_owned = input.to_ascii_lowercase();
                &lower_owned
            }
        }
    } else {
        input
    };
    let needle_owned;
    let needle: &str = if case_insensitive && from.bytes().any(|b| b.is_ascii_uppercase()) {
        needle_owned = from.to_ascii_lowercase();
        &needle_owned
    } else {
        from
    };
    if needle.is_empty() {
        return None;
    }
    let mut start = hay.find(needle)?;
    let bytes = input.as_bytes();
    let mut out: Option<String> = None;
    let mut copied = 0usize;
    loop {
        let end = start + needle.len();
        let next_i = if word_left_ok(input, start) && ctx_ok(bytes, hay, start, end) {
            let buf = out.get_or_insert_with(|| String::with_capacity(input.len()));
            buf.push_str(&input[copied..start]);
            if case_insensitive {
                push_matched_case(buf, &input[start..end], to);
            } else {
                buf.push_str(to);
            }
            copied = end;
            end
        } else {
            let step = input[start..].chars().next().map_or(1, char::len_utf8);
            start + step
        };
        match hay[next_i..].find(needle) {
            Some(rel) => start = next_i + rel,
            None => break,
        }
    }
    let mut buf = out?;
    buf.push_str(&input[copied..]);
    Some(buf)
}

/// Single-pass replacer for disjoint single ASCII words (e.g. apostrophe-less contractions).
/// Replaces matched words preserving initial capitalization; enforces Unicode + no-hyphen boundaries.
pub(crate) fn replace_words_with_context<F>(
    input: &str,
    lower: &str,
    min_len: usize,
    max_len: usize,
    lookup: F,
) -> Option<String>
where
    F: Fn(&str, &str, usize) -> Option<&'static str>,
{
    debug_assert_eq!(lower.len(), input.len());
    let bytes = lower.as_bytes();
    let len = bytes.len();
    let mut out: Option<String> = None;
    let mut copied = 0usize;
    let mut i = 0usize;
    while i < len {
        if !bytes[i].is_ascii_alphabetic() {
            i += 1;
            continue;
        }
        let start = i;
        while i < len && is_word_char(bytes[i]) {
            i += 1;
        }
        let end = i;
        let wlen = end - start;
        if wlen < min_len || wlen > max_len {
            continue;
        }
        if !word_left_no_hyphen_ok(bytes, start)
            || !word_left_ok(input, start)
            || !word_right_no_hyphen_ok(bytes, &lower[end..], end)
        {
            continue;
        }
        if let Some(to) = lookup(&lower[start..end], lower, start) {
            let buf = out.get_or_insert_with(|| String::with_capacity(input.len() + 8));
            buf.push_str(&input[copied..start]);
            push_matched_case(buf, &input[start..end], to);
            copied = end;
        }
    }
    let mut buf = out?;
    buf.push_str(&input[copied..]);
    Some(buf)
}

/// Shared anchor-driven copy-on-write replacer: finds each occurrence of `anchor` in `lower`,
/// tests `pred(out, bytes, hay, start, anchor_end)`, and replaces `anchor` -> `to` on match.
fn apply_anchor_replace<F>(
    out: &mut String,
    lower: &mut String,
    anchor: &str,
    to: &str,
    pred: F,
) -> bool
where
    F: Fn(&str, &[u8], &str, usize, usize) -> bool,
{
    let Some(next) = replace_with_context(
        out,
        Some(lower),
        anchor,
        to,
        true,
        |bytes, hay, start, end| pred(out, bytes, hay, start, end),
    ) else {
        return false;
    };
    *out = next;
    sync_lower(lower, out);
    true
}

/// Anchor-driven replacer: finds `anchor` once per occurrence and replaces `anchor` -> `to`
/// whenever followed by `' '` + any phrase in `suffixes` satisfying `ctx_ok(bytes, hay, start, full_end)`.
pub(crate) fn apply_before_phrases<F>(
    out: &mut String,
    lower: &mut String,
    anchor: &str,
    to: &str,
    suffixes: &[&str],
    ctx_ok: F,
) -> bool
where
    F: Fn(&[u8], &str, usize, usize) -> bool,
{
    apply_anchor_replace(out, lower, anchor, to, |_src, bytes, hay, start, anchor_end| {
        if bytes.get(anchor_end) != Some(&b' ') {
            return false;
        }
        let after_space = &hay[anchor_end + 1..];
        suffixes.iter().any(|&suf| {
            after_space.starts_with(suf) && ctx_ok(bytes, hay, start, anchor_end + 1 + suf.len())
        })
    })
}

/// Anchor-driven replacer: finds `anchor` once per occurrence and replaces `anchor` -> `to`
/// whenever preceded by any phrase in `prefixes` + `' '` satisfying `ctx_ok(bytes, hay, full_start, end)`.
pub(crate) fn apply_after_phrases<F>(
    out: &mut String,
    lower: &mut String,
    anchor: &str,
    to: &str,
    prefixes: &[&str],
    ctx_ok: F,
) -> bool
where
    F: Fn(&[u8], &str, usize, usize) -> bool,
{
    apply_anchor_replace(out, lower, anchor, to, |src, bytes, hay, start, end| {
        if start == 0 || bytes[start - 1] != b' ' {
            return false;
        }
        let before_space = &hay[..start - 1];
        prefixes.iter().any(|&pref| {
            before_space.ends_with(pref) && {
                let full_start = start - 1 - pref.len();
                word_left_ok(src, full_start) && ctx_ok(bytes, hay, full_start, end)
            }
        })
    })
}

pub(crate) fn apply_phrase_fixes_with_context<F>(
    out: &mut String,
    lower: &mut String,
    fixes: &[(&str, &str)],
    ctx_ok: F,
) -> bool
where
    F: Fn(&[u8], &str, usize, usize) -> bool + Copy,
{
    let mut changed = false;
    for &(from, to) in fixes {
        if let Some(next) = replace_with_context(out, Some(lower), from, to, true, ctx_ok) {
            *out = next;
            sync_lower(lower, out);
            changed = true;
        }
    }
    changed
}

pub(crate) fn collapse_spaces_preserve_newlines(input: &str) -> String {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let bytes = trimmed.as_bytes();
    let mut clean = true;
    for i in 0..bytes.len() {
        let b = bytes[i];
        if b == b'\t'
            || (b == b' ' && i + 1 < bytes.len() && (bytes[i + 1] == b' ' || bytes[i + 1] == b'\n'))
            || (b == b'\n' && i + 1 < bytes.len() && bytes[i + 1] == b' ')
        {
            clean = false;
            break;
        }
    }
    if clean {
        return trimmed.to_owned();
    }
    let mut out = String::with_capacity(trimmed.len());
    let mut prev_space = false;
    for ch in trimmed.chars() {
        if ch == ' ' || ch == '\t' {
            if !prev_space && !out.is_empty() && !out.ends_with('\n') {
                out.push(' ');
            }
            prev_space = true;
        } else {
            if ch == '\n' && out.ends_with(' ') {
                out.pop();
            }
            out.push(ch);
            prev_space = false;
        }
    }
    out
}

pub(crate) fn strip_leading_prefixes<'a>(s: &'a str, prefix_groups: &[&[&str]]) -> &'a str {
    let mut cur = s.trim_start();
    loop {
        let mut matched = false;
        'outer: for &group in prefix_groups {
            for &prefix in group {
                if !prefix.is_empty()
                    && cur
                        .as_bytes()
                        .get(..prefix.len())
                        .is_some_and(|b| b.eq_ignore_ascii_case(prefix.as_bytes()))
                {
                    cur = cur[prefix.len()..].trim_start();
                    matched = true;
                    break 'outer;
                }
            }
        }
        if !matched {
            return cur;
        }
    }
}

pub(crate) fn has_question_markers(sentence: &str, starters: &[&str], tags: &[&str]) -> bool {
    let trimmed = sentence.trim();
    if trimmed.is_empty() {
        return false;
    }
    if trimmed.is_ascii() {
        let tb = trimmed.as_bytes();
        if tags.iter().any(|t| {
            t.is_ascii()
                && tb.len() >= t.len()
                && tb[tb.len() - t.len()..].eq_ignore_ascii_case(t.as_bytes())
        }) {
            return true;
        }
        return starters.iter().any(|st| {
            st.is_ascii()
                && tb.len() >= st.len()
                && tb[..st.len()].eq_ignore_ascii_case(st.as_bytes())
                && (tb.len() == st.len()
                    || matches!(tb[st.len()], b' ' | b'\t' | b',')
                    || st.ends_with('\''))
        });
    }
    let lower = trimmed.to_lowercase();
    if tags.iter().any(|t| lower.ends_with(t)) {
        return true;
    }
    starters.iter().any(|st| {
        lower.strip_prefix(st).is_some_and(|rest| {
            rest.is_empty() || rest.starts_with([' ', '\t', ',']) || st.ends_with('\'')
        })
    })
}

fn stutter_left_ok(input: &str, start: usize) -> bool {
    if start == 0 {
        return true;
    }
    let prev = input.as_bytes()[start - 1];
    if prev < 0x80 {
        matches!(prev, b' ' | b'\t' | b'\n' | b'\r' | b'(' | b'[' | b'{' | b'"')
    } else {
        matches!(input[..start].chars().next_back(), Some('“' | '‘'))
    }
}

fn stutter_right_ok(input: &str, end: usize) -> bool {
    match input.as_bytes().get(end) {
        None => true,
        Some(&b) if b < 0x80 => match b {
            b' ' | b'\t' | b'\n' | b'\r' | b',' | b';' | b':' | b'?' | b'!' | b')' | b']'
            | b'}' | b'"' => true,
            b'.' => !input[end + 1..].chars().next().is_some_and(char::is_alphanumeric),
            _ => false,
        },
        Some(_) => matches!(input[end..].chars().next(), Some('”' | '’')),
    }
}

pub(crate) fn dedup_stutter_words(input: &str, rules: &StutterRules) -> Option<String> {
    let bytes = input.as_bytes();
    let len = bytes.len();
    let mut out: Option<String> = None;
    let mut copied = 0usize;
    let mut i = 0usize;

    while i < len {
        if !bytes[i].is_ascii_alphabetic() || !stutter_left_ok(input, i) {
            let step = input[i..].chars().next().map_or(1, char::len_utf8);
            i += step;
            continue;
        }
        let w1_start = i;
        let mut w1_end = i;
        while w1_end < len && is_word_char(bytes[w1_end]) {
            w1_end += 1;
        }
        if !stutter_right_ok(input, w1_end) {
            i = w1_end;
            continue;
        }
        let w1 = &input[w1_start..w1_end];
        let mut lower_buf = [0u8; 16];
        if w1.len() > lower_buf.len()
            || !w1.bytes().all(|b| b.is_ascii_alphabetic() || b == b'\'')
        {
            i = w1_end;
            continue;
        }
        let Some(w1_lower) = to_ascii_lower_stack(w1, &mut lower_buf) else {
            i = w1_end;
            continue;
        };
        if !contains_sorted(rules.words, w1_lower) {
            i = w1_end;
            continue;
        }

        let mut scan = w1_end;
        let mut first_dup_end = w1_end;
        let mut dup_end = w1_end;
        let mut dup_count = 0usize;
        loop {
            let ws_start = scan;
            while scan < len && matches!(bytes[scan], b' ' | b'\t') {
                scan += 1;
            }
            if scan == ws_start || scan >= len || !bytes[scan].is_ascii_alphabetic() {
                break;
            }
            let w2_start = scan;
            let mut w2_end = scan;
            while w2_end < len && is_word_char(bytes[w2_end]) {
                w2_end += 1;
            }
            if !stutter_right_ok(input, w2_end) {
                break;
            }
            let w2 = &input[w2_start..w2_end];
            let case_ok = w2 == "I"
                || (w2.contains('\'')
                    && w2.as_bytes()[1..]
                        .iter()
                        .all(|&b| b.is_ascii_lowercase() || b == b'\''))
                || w2.bytes().all(|b| b.is_ascii_lowercase() || b == b'\'');
            if case_ok && w1.eq_ignore_ascii_case(w2) {
                if dup_count == 0 {
                    first_dup_end = w2_end;
                }
                dup_count += 1;
                dup_end = w2_end;
                scan = w2_end;
            } else {
                break;
            }
        }

        if dup_count > 0 {
            let keep_end = if rules
                .keep_double
                .is_some_and(|pred| pred(input, w1_start, w1_lower))
            {
                first_dup_end
            } else {
                w1_end
            };
            if dup_end > keep_end {
                let buf = out.get_or_insert_with(|| String::with_capacity(input.len()));
                buf.push_str(&input[copied..keep_end]);
                copied = dup_end;
            }
            i = dup_end;
        } else {
            i = w1_end;
        }
    }

    let mut buf = out?;
    buf.push_str(&input[copied..]);
    Some(buf)
}

pub(crate) fn apply_introductory_comma(sentence: &str, rules: &IntroCommaRules) -> Option<String> {
    let bytes = sentence.as_bytes();
    let mut first_end = 0;
    while first_end < bytes.len() && bytes[first_end].is_ascii_alphabetic() {
        first_end += 1;
    }
    if first_end == 0 || first_end >= bytes.len() || bytes[first_end] != b' ' {
        return None;
    }
    let first = &sentence[..first_end];
    let mut first_buf = [0u8; 24];
    let first_lower = to_ascii_lower_stack(first, &mut first_buf)?;
    if !contains_sorted(rules.words, first_lower) {
        return None;
    }

    let rest = sentence[first_end..].trim_start_matches(' ');
    let rest_starts_word = match rest.chars().next() {
        Some(ch) if ch.is_alphanumeric() => true,
        Some('.') => rest[1..].chars().next().is_some_and(char::is_alphanumeric),
        _ => false,
    };
    if !rest_starts_word {
        return None;
    }
    let next_raw = leading_word(rest);
    let mut next_buf = [0u8; 32];
    let next_owned;
    let next_word: &str = match to_ascii_lower_stack(next_raw, &mut next_buf) {
        Some(s) => s,
        None => {
            next_owned = next_raw.to_ascii_lowercase();
            &next_owned
        }
    };
    if next_word == first_lower {
        return None;
    }

    if sentence.split_whitespace().take(3).count() <= 2
        && !contains_sorted(rules.short_replies, next_word)
    {
        return None;
    }

    if rules
        .should_skip
        .is_some_and(|pred| pred(first_lower, next_word, rest))
    {
        return None;
    }

    if contains_sorted(rules.modifier_capable, first_lower) {
        let sentence_has_lower = sentence.chars().any(char::is_lowercase);
        let starts_special = rest.starts_with('.')
            || rest.as_bytes().first().is_some_and(u8::is_ascii_digit)
            || (sentence_has_lower && rest.chars().next().is_some_and(char::is_uppercase));
        if !starts_special && !in_word_groups(next_word, rules.clause_starters) {
            return None;
        }
    }

    let mut out = String::with_capacity(sentence.len() + 1);
    out.push_str(first);
    out.push(',');
    out.push_str(&sentence[first_end..]);
    Some(out)
}

fn looks_like_oxford_list(left: &str, parentheticals: &[&str]) -> bool {
    let Some((_, tail)) = left.rsplit_once(',') else {
        return false;
    };
    let trimmed = tail.trim();
    let words = trimmed.split_whitespace().take(4).count();
    if !(1..=3).contains(&words) {
        return false;
    }
    let mut buf = [0u8; 24];
    match to_ascii_lower_stack(trimmed, &mut buf) {
        Some(lower) => !contains_sorted(parentheticals, lower),
        None => !contains_sorted(parentheticals, &trimmed.to_ascii_lowercase()),
    }
}

pub(crate) fn split_long_sentence<F>(
    body: &str,
    punct: Option<char>,
    rules: &CompoundSplitRules,
    is_question: F,
) -> Option<Vec<(String, Option<char>)>>
where
    F: Fn(&str) -> bool + Copy,
{
    if !body.contains(',')
        || body
            .split_whitespace()
            .take(rules.min_sentence_words)
            .count()
            < rules.min_sentence_words
    {
        return None;
    }

    let mut dq_count = 0usize;
    let mut lq_count = 0usize;
    let mut rq_count = 0usize;
    let mut sentence_has_lower = false;
    for ch in body.chars() {
        match ch {
            '"' => dq_count += 1,
            '“' => lq_count += 1,
            '”' => rq_count += 1,
            c if !sentence_has_lower && c.is_lowercase() => sentence_has_lower = true,
            _ => {}
        }
    }
    let track_quotes = dq_count.is_multiple_of(2);
    let track_curly_quotes = lq_count == rq_count;
    let lower = body.to_ascii_lowercase();
    let mut paren_depth = 0usize;
    let mut in_quotes = false;
    let mut curly_quote_depth = 0usize;
    let mut best: Option<(usize, usize, usize)> = None; // (score, comma_pos, right_start)

    for (idx, ch) in body.char_indices() {
        match ch {
            '(' | '[' | '{' => {
                paren_depth += 1;
                continue;
            }
            ')' | ']' | '}' => {
                paren_depth = paren_depth.saturating_sub(1);
                continue;
            }
            '"' if track_quotes => {
                in_quotes = !in_quotes;
                continue;
            }
            '“' if track_curly_quotes => {
                curly_quote_depth += 1;
                continue;
            }
            '”' if track_curly_quotes => {
                curly_quote_depth = curly_quote_depth.saturating_sub(1);
                continue;
            }
            ',' if paren_depth == 0 && !in_quotes && curly_quote_depth == 0 => {}
            _ => continue,
        }

        let after_comma_raw = &body[idx + 1..];
        let ws = after_comma_raw.len() - after_comma_raw.trim_start_matches([' ', '\t']).len();
        if ws == 0 {
            continue;
        }
        let marker_start = idx + 1 + ws;
        let after_comma = &lower[marker_start..];
        let Some(brk) = rules
            .breaks
            .iter()
            .find(|b| after_comma.starts_with(b.prefix))
        else {
            continue;
        };

        let after_prefix_lower = &after_comma[brk.prefix.len()..];
        let after_prefix_raw = &body[marker_start + brk.prefix.len()..];
        let next_w = leading_word(after_prefix_lower);
        if next_w.is_empty() {
            continue;
        }
        let starter_ok = in_word_groups(next_w, brk.starters)
            || (brk.allow_proper_noun
                && sentence_has_lower
                && after_prefix_raw
                    .trim_start()
                    .chars()
                    .next()
                    .is_some_and(char::is_uppercase));
        if !starter_ok {
            continue;
        }
        if !brk.oxford_guarded.is_empty()
            && contains_sorted(brk.oxford_guarded, next_w)
            && looks_like_oxford_list(body[..idx].trim_end(), rules.parentheticals)
        {
            continue;
        }

        let right_start = marker_start + brk.drop_len;
        let left = body[..idx].trim_end();
        let right = body[right_start..].trim_start();
        let left_words = left.split_whitespace().count();
        let right_words = right.split_whitespace().count();
        let min_clause = rules.min_clause_words.max(1);
        if left_words < min_clause || right_words < min_clause {
            continue;
        }
        if punct == Some('?') && (is_question(left) || !is_question(right)) {
            continue;
        }
        let score = left_words.abs_diff(right_words).saturating_sub(brk.bonus);
        if best.is_none_or(|(best_score, _, _)| score < best_score) {
            best = Some((score, idx, right_start));
        }
    }

    let (_, comma_pos, right_start) = best?;

    let left = body[..comma_pos].trim_end();
    let right = capitalize_first_char(body[right_start..].trim_start());
    let left_punct = if left.ends_with(['.', '?', '!']) {
        None
    } else {
        Some('.')
    };

    let mut out = split_long_sentence(left, left_punct, rules, is_question)
        .unwrap_or_else(|| vec![(left.to_owned(), left_punct)]);
    match split_long_sentence(&right, punct, rules, is_question) {
        Some(parts) => out.extend(parts),
        None => out.push((right, punct)),
    }
    Some(out)
}
