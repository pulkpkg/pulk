use super::*;
use std::f32::consts::TAU;

fn sine_samples(freq_hz: f32, amp: f32, len: usize) -> Vec<f32> {
    (0..len)
        .map(|i| amp * (TAU * freq_hz * (i as f32 / 16_000.0)).sin())
        .collect()
}

#[test]
fn prosody_detects_rising_pitch_and_ignores_flat_pitch() {
    let mut rising = ProsodyTracker::new();
    rising.push(&sine_samples(140.0, 0.08, 6400));
    rising.push(&sine_samples(210.0, 0.08, 4800));
    assert!(rising.finish().rising_pitch);

    let mut flat = ProsodyTracker::new();
    flat.push(&sine_samples(160.0, 0.08, 11_200));
    assert!(!flat.finish().rising_pitch);

    // Mild pitch drift (+18%) must not trigger a prosody question.
    let mut mild = ProsodyTracker::new();
    mild.push(&sine_samples(140.0, 0.08, 6400));
    mild.push(&sine_samples(165.0, 0.08, 4800));
    assert!(!mild.finish().rising_pitch);

    // Too-short voiced tail (< 10 frames) must not trigger rising pitch.
    let mut short = ProsodyTracker::new();
    short.push(&sine_samples(140.0, 0.08, 1280));
    short.push(&sine_samples(220.0, 0.08, 1280));
    assert!(!short.finish().rising_pitch);
}

#[test]
fn commands_do_not_become_questions_while_real_questions_do() {
    let flat = ProsodyStats::default();
    let rising = ProsodyStats {
        rising_pitch: true,
        emphatic_energy: false,
        peak_rms: 0.08,
    };

    for cmd in [
        "Do a performance pass",
        "Do the build",
        "Do the thing",
        "Don't do that",
        "Have a look",
        "Status update",
        "Brainstorm in report",
        "Run the tests",
        "Change the port",
        "Continue the build",
        "Drop the cache",
        "Get the logs",
        "Hide the sidebar",
        "Launch the daemon",
        "Load the config",
        "Look at the diff",
        "Put it in ~/.pulk",
        "Replace the file",
        "Restore the backup",
        "Send the report",
        "Skip this step",
        "Take a look",
        "Try running it again",
        "Wait a second",
        "Okay, wait a second",
        "Commit all changes squash down to a single chore initial commit and force push",
    ] {
        assert!(!is_syntactic_question(cmd), "unexpected syntactic ? for: {cmd}");
        assert_eq!(polish(cmd, &flat, "en"), cmd);
        assert_eq!(polish(cmd, &rising, "en"), cmd);
    }

    // Real syntactic questions still get '?' even with flat prosody.
    assert_eq!(polish("Do you want that", &flat, "en"), "Do you want that?");
    assert_eq!(polish("Don't you want that", &flat, "en"), "Don't you want that?");
    assert_eq!(polish("Have you seen it", &flat, "en"), "Have you seen it?");
    assert_eq!(polish("Is the build green", &flat, "en"), "Is the build green?");
    assert_eq!(
        polish("Is .config commonplace, why have two separate locations", &flat, "en"),
        "Is .config commonplace, why have two separate locations?"
    );
    assert_eq!(
        polish("Config a commonplace, why have two separate locations", &flat, "en"),
        "Config a commonplace, why have two separate locations?"
    );
    assert_eq!(
        polish("I ran it, but why did it fail", &flat, "en"),
        "I ran it, but why did it fail?"
    );

    // Strong rising pitch on declarative questions still upgrades to '?'.
    assert_eq!(polish("Ready yet", &rising, "en"), "Ready yet?");
    assert_eq!(polish("You already pushed it.", &rising, "en"), "You already pushed it?");
    assert_eq!(
        polish("Wait, you already pushed it.", &rising, "en"),
        "Wait, you already pushed it?"
    );
}

#[test]
fn preserves_valid_counts_for_have_want_need_two() {
    let flat = ProsodyStats::default();
    assert_eq!(
        polish("why have two separate locations", &flat, "en"),
        "why have two separate locations?"
    );
    assert_eq!(
        polish("I want two apples and need two files.", &flat, "en"),
        "I want two apples and need two files."
    );
}

#[test]
fn prosody_detects_emphatic_energy_spike() {
    let mut tracker = ProsodyTracker::new();
    for _ in 0..6 {
        tracker.push(&sine_samples(150.0, 0.05, 1024));
    }
    tracker.push(&sine_samples(150.0, 0.32, 1024));
    let stats = tracker.finish();
    assert!(stats.emphatic_energy);
}

#[test]
fn detects_syntactic_questions_and_avoids_declarative_false_positives() {
    assert!(is_syntactic_question("Is there an option"));
    assert!(is_syntactic_question("Do we have a way"));
    assert!(is_syntactic_question("What is the status"));
    assert!(is_syntactic_question("That works, right"));
    assert!(!is_syntactic_question("When I switch tabs, it fails"));
    assert!(!is_syntactic_question("What I want is a lava lamp"));
}

#[test]
fn prosody_upgrades_declarative_question_and_emphatic_exclamation() {
    let q = polish(
        "You already pushed it.",
        &ProsodyStats {
            rising_pitch: true,
            emphatic_energy: false,
            peak_rms: 0.08,
        },
        "en",
    );
    assert_eq!(q, "You already pushed it?");

    let ex = polish(
        "Awesome.",
        &ProsodyStats {
            rising_pitch: false,
            emphatic_energy: true,
            peak_rms: 0.22,
        },
        "en",
    );
    assert_eq!(ex, "Awesome!");
}

#[test]
fn grammar_fixes_homophones_and_preserves_infinitive_option_to() {
    let flat = ProsodyStats::default();
    assert_eq!(
        polish("Is there an option to.", &flat, "en"),
        "Is there an option 2?"
    );
    assert_eq!(
        polish("We have an option to enable it.", &flat, "en"),
        "We have an option to enable it."
    );
    assert_eq!(
        polish("i'm going two test this way to fast.", &flat, "en"),
        "I'm going to test this way too fast."
    );
    assert_eq!(
        polish("their is a bug we should of caught.", &flat, "en"),
        "there is a bug we should have caught."
    );
}

#[test]
fn grammar_fixes_there_their_theyre_without_false_positives() {
    let flat = ProsodyStats::default();
    assert_eq!(
        polish("Their isn't any issue, their going two fix it.", &flat, "en"),
        "There isn't any issue, they're going to fix it."
    );
    assert_eq!(
        polish("They're was a bug on they're own branch.", &flat, "en"),
        "There was a bug on their own branch."
    );
    assert_eq!(
        polish("They did it on there own.", &flat, "en"),
        "They did it on their own."
    );
    assert_eq!(
        polish("Hey their, put it over their.", &flat, "en"),
        "Hey there, put it over there."
    );
    // Valid uses must be preserved.
    assert_eq!(
        polish("It flew over their heads.", &flat, "en"),
        "It flew over their heads."
    );
    assert_eq!(
        polish("Is there going to be a meeting.", &flat, "en"),
        "Is there going to be a meeting?"
    );
    assert_eq!(
        polish("People out there trying to help.", &flat, "en"),
        "People out there trying to help."
    );
    assert_eq!(
        polish("Check their welcome mat.", &flat, "en"),
        "Check their welcome mat."
    );
}

#[test]
fn grammar_fixes_your_youre_without_false_positives() {
    let flat = ProsodyStats::default();
    assert_eq!(
        polish("Your not ready, your going two need help.", &flat, "en"),
        "You're not ready, you're going to need help."
    );
    assert_eq!(
        polish("Your right about that, your correct.", &flat, "en"),
        "You're right about that, you're correct."
    );
    assert_eq!(
        polish("Try it on you're own, then your done.", &flat, "en"),
        "Try it on your own, then you're done."
    );
    assert_eq!(
        polish("Your welcome, your welcome to try it.", &flat, "en"),
        "You're welcome, you're welcome to try it."
    );
    // Valid uses must be preserved.
    assert_eq!(
        polish("Check your correct answer and your working directory.", &flat, "en"),
        "Check your correct answer and your working directory."
    );
    assert_eq!(
        polish("Check your welcome email and edit your welcome screen.", &flat, "en"),
        "Check your welcome email and edit your welcome screen."
    );
    assert_eq!(
        polish("Turn to your right.", &flat, "en"),
        "Turn to your right."
    );
}

#[test]
fn grammar_fixes_its_without_false_positives() {
    let flat = ProsodyStats::default();
    assert_eq!(
        polish("Its been a while, its a bug and its not ready.", &flat, "en"),
        "It's been a while, it's a bug and it's not ready."
    );
    assert_eq!(
        polish("Its an issue, its the same, its alot.", &flat, "en"),
        "It's an issue, it's the same, it's a lot."
    );
    assert_eq!(
        polish("It works on it's own, so its ready, its ok.", &flat, "en"),
        "It works on its own, so it's ready, it's ok."
    );
    assert_eq!(
        polish("Its okay to skip it.", &flat, "en"),
        "It's okay to skip it."
    );
    // Valid uses must be preserved.
    assert_eq!(
        polish("Read its fine print and check its working directory.", &flat, "en"),
        "Read its fine print and check its working directory."
    );
    assert_eq!(
        polish("The company paid its fine and clicked its OK button.", &flat, "en"),
        "The company paid its fine and clicked its OK button."
    );
    assert_eq!(
        polish("Prove its worth; this fits a box.", &flat, "en"),
        "Prove its worth; this fits a box."
    );
    // Word-boundary guard: "its a" must not match "its about".
    assert_eq!(
        polish("Its about time.", &flat, "en"),
        "Its about time."
    );
}

#[test]
fn grammar_fixes_then_than_without_false_positives() {
    let flat = ProsodyStats::default();
    assert_eq!(
        polish("More then 5 and faster then before, rather then waiting.", &flat, "en"),
        "More than 5 and faster than before, rather than waiting."
    );
    assert_eq!(
        polish("Other then that, we did it back than, and than stopped.", &flat, "en"),
        "Other than that, we did it back then, and then stopped."
    );
    assert_eq!(
        polish("Well than, it'll be ready by than.", &flat, "en"),
        "Well then, it'll be ready by then."
    );
    assert_eq!(
        polish("Every now and than, from than on, than again.", &flat, "en"),
        "Every now and then, from then on, then again."
    );
    // Valid uses must be preserved.
    assert_eq!(
        polish("I'd rather go back than stay or walk by than stop.", &flat, "en"),
        "I'd rather go back than stay or walk by than stop."
    );
    assert_eq!(
        polish("It's better to do it well than fast.", &flat, "en"),
        "It's better to do it well than fast."
    );
    assert_eq!(
        polish("We ran it earlier then stopped; I'll do it later then push.", &flat, "en"),
        "We ran it earlier then stopped; I'll do it later then push."
    );
    assert_eq!(
        polish("It was easier then because we had fewer files.", &flat, "en"),
        "It was easier then because we had fewer files."
    );
    assert_eq!(
        polish("See you later then.", &flat, "en"),
        "See you later then."
    );
    assert_eq!(
        polish("It was easier then, right.", &flat, "en"),
        "It was easier then, right?"
    );
    assert_eq!(
        polish("That's better then.", &flat, "en"),
        "That's better then."
    );
}

#[test]
fn cross_language_questions_and_tonal_guard() {
    let flat = ProsodyStats::default();
    assert_eq!(
        polish("Dónde está el archivo.", &flat, "es"),
        "¿Dónde está el archivo?"
    );
    assert_eq!(
        polish("Où est le fichier.", &flat, "fr"),
        "Où est le fichier?"
    );
    assert_eq!(
        polish("Wo ist die Datei.", &flat, "de"),
        "Wo ist die Datei?"
    );
    assert_eq!(
        polish("Dove è il file.", &flat, "it"),
        "Dove è il file?"
    );
    assert_eq!(
        polish("Onde está o arquivo.", &flat, "pt"),
        "Onde está o arquivo?"
    );

    let rising = ProsodyStats {
        rising_pitch: true,
        emphatic_energy: false,
        peak_rms: 0.08,
    };
    assert_eq!(polish("你好.", &rising, "zh"), "你好.");
    assert_eq!(polish("option to.", &flat, "es"), "option to.");
}

#[test]
fn preserves_filenames_decimals_abbreviations_and_ellipses() {
    let flat = ProsodyStats::default();
    assert_eq!(
        polish("Check Cargo.toml and macos_dictate.m.", &flat, "en"),
        "Check Cargo.toml and macos_dictate.m."
    );
    assert_eq!(polish("Set it to 3.14.", &flat, "en"), "Set it to 3.14.");
    assert_eq!(
        polish("Bump to v0.1.0.", &flat, "en"),
        "Bump to v0.1.0."
    );
    assert_eq!(polish("Use e.g. Rust.", &flat, "en"), "Use e.g. Rust.");
    assert_eq!(
        polish("Wait... what is that.", &flat, "en"),
        "Wait... what is that?"
    );
}

#[test]
fn compute_voice_bands_separates_low_and_high_tones() {
    let low = sine_samples(300.0, 0.06, 1024);
    let low_bands = compute_voice_bands(&low);
    assert!(low_bands[1] > low_bands[5]);
    assert!(low_bands[1] > 0.7);

    let high = sine_samples(2700.0, 0.06, 1024);
    let high_bands = compute_voice_bands(&high);
    assert!(high_bands[5] > high_bands[1]);
    assert!(high_bands[5] > 0.7);

    let silence = vec![0.0f32; 1024];
    assert_eq!(compute_voice_bands(&silence), [0.0; 7]);

    // Exercise scalar tail loop (2 frames = 512 samples) and odd sub_len remainder (199 samples)
    let low_tail = sine_samples(300.0, 0.06, 512);
    let low_tail_bands = compute_voice_bands(&low_tail);
    assert!(low_tail_bands[1] > low_tail_bands[5]);
    assert!(low_tail_bands[1] > 0.7);

    let high_odd = sine_samples(2700.0, 0.06, 199);
    let high_odd_bands = compute_voice_bands(&high_odd);
    assert!(high_odd_bands[5] > high_odd_bands[1]);
    assert!(high_odd_bands[5] > 0.7);
}

#[test]
fn grammar_deduplicates_stutter_words_without_false_positives() {
    let flat = ProsodyStats::default();
    assert_eq!(
        polish("The the build is is going to to take a a minute.", &flat, "en"),
        "The build is going to take a minute."
    );
    assert_eq!(
        polish("the the the bug and and or or it.", &flat, "en"),
        "the bug and or it."
    );
    assert_eq!(
        polish("I I think i i i can fix it, I'm I'm sure.", &flat, "en"),
        "I think I can fix it, I'm sure."
    );
    assert_eq!(
        polish("We're we're ready and it's it's passing (the the test).", &flat, "en"),
        "We're ready and it's passing (the test)."
    );
    assert_eq!(
        polish("Check the   the   spaces and the the.", &flat, "en"),
        "Check the spaces and the."
    );
    assert_eq!(
        polish("café the the naïve.", &flat, "en"),
        "café the naïve."
    );
    assert_eq!(
        apply_grammar_pass("What it is, is a bug."),
        "What it is, is a bug."
    );
    // Valid English double words, punctuation, hyphens, decimals, newlines, and Title Case bands must stay intact.
    for valid in [
        "I think that that is right.",
        "He had had enough.",
        "I told you you were right.",
        "When I run it it passes.",
        "When I click this this opens.",
        "The bug I was looking for for days.",
        "Log in in Safari.",
        "Turn it on on Monday.",
        "Stop by by five.",
        "The tests we have have failed.",
        "What it is, is not clear.",
        "My my, look at that.",
        "Wait wait, no no, very very good.",
        "Build a a-frame cabin at a a.m. slot.",
        "Add it to to-do list and up-to to fix.",
        "Listen to The The tonight.",
        "the\nthe",
        "Check it it's ready.",
    ] {
        assert_eq!(polish(valid, &flat, "en"), valid, "false stutter dedup on: {valid}");
    }
}

#[test]
fn grammar_fixes_missing_apostrophes_in_contractions_without_false_positives() {
    let flat = ProsodyStats::default();
    assert_eq!(
        polish(
            "I dont think we cant fix it, it wont fail and it didnt or doesnt crash.",
            &flat,
            "en"
        ),
        "I don't think we can't fix it, it won't fail and it didn't or doesn't crash."
    );
    assert_eq!(
        polish(
            "Dont worry, theyre ready, youre set, weve tested it, and it isnt broken.",
            &flat,
            "en"
        ),
        "Don't worry, they're ready, you're set, we've tested it, and it isn't broken."
    );
    assert_eq!(
        polish("Dont you want that", &flat, "en"),
        "Don't you want that?"
    );
    assert_eq!(polish("Dont do that", &flat, "en"), "Don't do that");
    assert_eq!(
        polish(
            "Lets go, okay lets do this, so lets add a test, and lets run it.",
            &flat,
            "en"
        ),
        "Let's go, okay let's do this, so let's add a test, and let's run it."
    );
    assert_eq!(
        polish("Now lets keep it clean. First lets call the API.", &flat, "en"),
        "Now let's keep it clean. First let's call the API."
    );
    assert_eq!(
        polish("Actually lets just run it, or lets not.", &flat, "en"),
        "Actually, let's just run it, or let's not."
    );
    // Valid 3rd-person singular "lets" and word-boundary guards must stay intact.
    for valid in [
        "This lets us test it.",
        "It lets go of the lock.",
        "He lets go easily.",
        "The config lets you add words.",
        "Rust lets search run quickly.",
        "Sublets are allowed.",
        "Let's go.",
        "Jony Ive designed it.",
    ] {
        assert_eq!(polish(valid, &flat, "en"), valid, "false contraction fix on: {valid}");
    }
}

#[test]
fn grammar_fixes_whos_whose_without_false_positives() {
    let flat = ProsodyStats::default();
    assert_eq!(
        polish("Whose going to the meeting.", &flat, "en"),
        "Who's going to the meeting?"
    );
    assert_eq!(
        polish("Whose working on this and whose got the logs.", &flat, "en"),
        "Who's working on this and who's got the logs?"
    );
    assert_eq!(
        polish("Whose in charge and whose on call.", &flat, "en"),
        "Who's in charge and who's on call?"
    );
    assert_eq!(polish("Whose next.", &flat, "en"), "Who's next?");
    assert_eq!(polish("Whose this.", &flat, "en"), "Who's this?");
    assert_eq!(
        polish("Who's turn is it.", &flat, "en"),
        "Whose turn is it?"
    );
    assert_eq!(
        polish("Who's PR is this and who's branch are we on.", &flat, "en"),
        "Whose PR is this and whose branch are we on?"
    );
    assert_eq!(
        polish("I wonder who's fault that was.", &flat, "en"),
        "I wonder whose fault that was."
    );
    // Valid uses must be preserved.
    for valid in [
        "Whose turn is it?",
        "Whose working directory is that?",
        "Whose doing is this?",
        "Whose building is that?",
        "Whose going-away party is this?",
        "Whose next meeting is at 3?",
        "I don't know whose this is.",
        "I don't know whose that is.",
        "Who's ready?",
        "Who's number one?",
        "Who's key to this project?",
        "Who's bug-free?",
        "Who's home?",
    ] {
        assert_eq!(polish(valid, &flat, "en"), valid, "false who's/whose fix on: {valid}");
    }
}

#[test]
fn grammar_fixes_affect_effect_without_false_positives() {
    let flat = ProsodyStats::default();
    assert_eq!(
        polish("That has a side affect and will take affect soon.", &flat, "en"),
        "That has a side effect and will take effect soon."
    );
    assert_eq!(
        polish("No side affects took affect in affect.", &flat, "en"),
        "No side effects took effect in effect."
    );
    assert_eq!(
        polish("It had no affect on the affect of caching.", &flat, "en"),
        "It had no effect on the effect of caching."
    );
    assert_eq!(
        polish("This won't effect performance and doesn't effect latency.", &flat, "en"),
        "This won't affect performance and doesn't affect latency."
    );
    assert_eq!(
        polish("Does this effect the build, or were we effected.", &flat, "en"),
        "Does this affect the build, or were we affected?"
    );
    assert_eq!(
        polish("It is effecting users and negatively effected tests.", &flat, "en"),
        "It is affecting users and negatively affected tests."
    );
    // Valid uses must be preserved.
    for valid in [
        "Does the client side affect performance?",
        "Does client-side affect performance?",
        "Does server-side affect latency?",
        "The other side affects the result.",
        "The left side affects the right.",
        "We will effect change across the org.",
        "It could effect a change in policy.",
        "The effect is huge.",
        "It can affect users.",
        "Positive affect and flat affect are clinical terms.",
    ] {
        assert_eq!(polish(valid, &flat, "en"), valid, "false affect/effect fix on: {valid}");
    }
}

#[test]
fn grammar_fixes_lose_loose_and_might_must_of_without_false_positives() {
    let flat = ProsodyStats::default();
    assert_eq!(
        polish("Don't loose track, we're going to loose data.", &flat, "en"),
        "Don't lose track, we're going to lose data."
    );
    assert_eq!(
        polish("Dont loose focus or you'll loose progress.", &flat, "en"),
        "Don't lose focus or you'll lose progress."
    );
    assert_eq!(
        polish("We are going two loose if we keep loosing state.", &flat, "en"),
        "We are going to lose if we keep losing state."
    );
    assert_eq!(
        polish("It came lose and the fit is too lose, tie up lose ends.", &flat, "en"),
        "It came loose and the fit is too loose, tie up loose ends."
    );
    assert_eq!(
        polish("I might of missed it and we must of skipped it.", &flat, "en"),
        "I might have missed it and we must have skipped it."
    );
    assert_eq!(
        polish("They shouldnt of merged it, I might of.", &flat, "en"),
        "They shouldn't have merged it, I might have."
    );
    // Valid uses must be preserved.
    for valid in [
        "A loose screw came loose and broke loose.",
        "Keep it loose and let loose.",
        "Don't let loose of the handle.",
        "The screw is loose.",
        "We prefer loose coupling.",
        "Don't lose change in the refactor.",
        "The might of the engine is impressive.",
        "With all its might of steel.",
        "In May of last year we shipped it.",
    ] {
        assert_eq!(polish(valid, &flat, "en"), valid, "false lose/loose or of fix on: {valid}");
    }
}

#[test]
fn grammar_fixes_brand_and_pair_ampersands_and_keeps_words() {
    let flat = ProsodyStats::default();
    assert_eq!(
        polish("We had a q and a session with the r and d team.", &flat, "en"),
        "We had a Q&A session with the R&D team."
    );
    assert_eq!(
        polish("Q and A, R and D, m and a, p and l, at and t.", &flat, "en"),
        "Q&A, R&D, M&A, P&L, AT&T."
    );
    assert_eq!(
        polish("Check johnson and johnson and barnes and noble.", &flat, "en"),
        "Check Johnson & Johnson and Barnes & Noble."
    );
    // Normal word pairs and letter variables must stay words.
    for valid in [
        "We went back and forth on it.",
        "List the pros and cons, up and down, in and out.",
        "Compare a and b, and plot x and y.",
        "Read the faq and api docs.",
        "What are you looking at and trying?",
        "I'm and a test.",
    ] {
        assert_eq!(polish(valid, &flat, "en"), valid, "false ampersand fix on: {valid}");
    }
}

#[test]
fn punctuation_adds_introductory_commas_without_false_positives() {
    let flat = ProsodyStats::default();
    assert_eq!(
        polish("However it still failed.", &flat, "en"),
        "However, it still failed."
    );
    assert_eq!(
        polish("Meanwhile we can run the tests.", &flat, "en"),
        "Meanwhile, we can run the tests."
    );
    assert_eq!(
        polish("Actually I think that works.", &flat, "en"),
        "Actually, I think that works."
    );
    assert_eq!(
        polish("Honestly it looks fine.", &flat, "en"),
        "Honestly, it looks fine."
    );
    assert_eq!(
        polish("Finally we can ship it.", &flat, "en"),
        "Finally, we can ship it."
    );
    assert_eq!(
        polish("It built. However it failed.\nMeanwhile check .config.", &flat, "en"),
        "It built. However, it failed.\nMeanwhile, check .config."
    );
    assert_eq!(
        polish("Actually .config is standard.", &flat, "en"),
        "Actually, .config is standard."
    );
    assert_eq!(
        polish("Actually is it ready", &flat, "en"),
        "Actually, is it ready?"
    );
    assert_eq!(
        polish("Instead let's reload it.", &flat, "en"),
        "Instead, let's reload it."
    );
    // Already punctuated, standalone, and non-introductory uses must stay intact.
    for valid in [
        "However, it still failed.",
        "However much you try, it fails.",
        "However fast it runs, cache it.",
        "Instead of restarting, reload it.",
        "Otherwise known as foo.",
        "Honestly speaking, it's fine.",
        "Finally.",
        "Honestly!",
        "Actually...",
        "Overall performance improved.",
        "So actually we tested it.",
    ] {
        assert_eq!(polish(valid, &flat, "en"), valid, "false intro comma on: {valid}");
    }
}

#[test]
fn punctuation_splits_long_clauses_and_keeps_short_sentences_intact() {
    let flat = ProsodyStats::default();
    // 1. Long-clause splits across all 5 clause-break kinds (18+ words).
    assert_eq!(
        polish(
            "We ran clippy and the unit tests across the whole crate, and then we rebuilt the release binary.",
            &flat,
            "en"
        ),
        "We ran clippy and the unit tests across the whole crate. Then we rebuilt the release binary."
    );
    assert_eq!(
        polish(
            "The default sandbox blocked rustup from loading edition 2024, and so we ran the cargo command outside it.",
            &flat,
            "en"
        ),
        "The default sandbox blocked rustup from loading edition 2024. So we ran the cargo command outside it."
    );
    // Exact 17-word vs 18-word threshold boundary.
    assert_eq!(
        polish(
            "The default sandbox blocked rustup from loading edition 2024, and so we ran the cargo command outside.",
            &flat,
            "en"
        ),
        "The default sandbox blocked rustup from loading edition 2024, and so we ran the cargo command outside."
    );
    assert_eq!(
        polish(
            "The local daemon was still running the older release binary, so we restarted it after the build finished.",
            &flat,
            "en"
        ),
        "The local daemon was still running the older release binary. So we restarted it after the build finished."
    );
    assert_eq!(
        polish(
            "We checked all the existing unit tests and clippy passed cleanly, but we still need to verify dictation.",
            &flat,
            "en"
        ),
        "We checked all the existing unit tests and clippy passed cleanly. But we still need to verify dictation."
    );
    assert_eq!(
        polish(
            "We updated the copyedit rules in post.rs this morning, and I added unit tests for all the guards.",
            &flat,
            "en"
        ),
        "We updated the copyedit rules in post.rs this morning. I added unit tests for all the guards."
    );
    assert_eq!(
        polish(
            "I fixed the homophone bugs in the grammar pass today, and we ran the full release build afterward.",
            &flat,
            "en"
        ),
        "I fixed the homophone bugs in the grammar pass today. We ran the full release build afterward."
    );
    assert_eq!(
        polish(
            "The daemon automatically reloads the dictionary config on save, and you can toggle copyedit in the app menu.",
            &flat,
            "en"
        ),
        "The daemon automatically reloads the dictionary config on save. You can toggle copyedit in the app menu."
    );
    assert_eq!(
        polish(
            "We built the release binary with Metal shaders enabled today, and it started up cleanly on the first try.",
            &flat,
            "en"
        ),
        "We built the release binary with Metal shaders enabled today. It started up cleanly on the first try."
    );
    assert_eq!(
        polish(
            "We added thorough false-positive guards for every single new rule, and they all passed under cargo test cleanly.",
            &flat,
            "en"
        ),
        "We added thorough false-positive guards for every single new rule. They all passed under cargo test cleanly."
    );
    assert_eq!(
        polish(
            "The stutter filter removes repeated function words before counting words, and this keeps the clause split very accurate.",
            &flat,
            "en"
        ),
        "The stutter filter removes repeated function words before counting words. This keeps the clause split very accurate."
    );
    assert_eq!(
        polish(
            "The new rule handles missing apostrophes before homophone fixes, and that catches phrases like dont loose very cleanly.",
            &flat,
            "en"
        ),
        "The new rule handles missing apostrophes before homophone fixes. That catches phrases like don't lose very cleanly."
    );
    assert_eq!(
        polish(
            "We ran clippy across all targets in the package today, and there were zero new warnings in post.rs.",
            &flat,
            "en"
        ),
        "We ran clippy across all targets in the package today. There were zero new warnings in post.rs."
    );
    assert_eq!(
        polish(
            "The release binary compiled cleanly and all tests are green, and let's restart the local dictation daemon now.",
            &flat,
            "en"
        ),
        "The release binary compiled cleanly and all tests are green. Let's restart the local dictation daemon now."
    );
    assert_eq!(
        polish(
            "We finished updating all the copyedit rules in post.rs today, and it's ready to test in the live daemon.",
            &flat,
            "en"
        ),
        "We finished updating all the copyedit rules in post.rs today. It's ready to test in the live daemon."
    );
    // Preserves missing trailing period, avoids double period after abbreviations, and splits multi-break run-ons.
    assert_eq!(
        polish(
            "We ran clippy and the unit tests across the whole crate, and then we rebuilt the release binary",
            &flat,
            "en"
        ),
        "We ran clippy and the unit tests across the whole crate. Then we rebuilt the release binary"
    );
    assert_eq!(
        polish(
            "We support homophones like their, your, its, etc., and then we also check introductory commas on every sentence.",
            &flat,
            "en"
        ),
        "We support homophones like their, your, its, etc. Then we also check introductory commas on every sentence."
    );
    assert_eq!(
        polish(
            "I checked the logs and rebuilt the binary in release mode, and then why did the daemon still crash",
            &flat,
            "en"
        ),
        "I checked the logs and rebuilt the binary in release mode. Then why did the daemon still crash?"
    );
    assert_eq!(
        polish(
            "We audited all the stutter rules in post.rs this morning, and then we added contraction and homophone fixes for voice, and so we ran the full release build and restarted the local daemon.",
            &flat,
            "en"
        ),
        "We audited all the stutter rules in post.rs this morning. Then we added contraction and homophone fixes for voice. So we ran the full release build and restarted the local daemon."
    );

    assert_eq!(
        polish(
            "We checked the naïve café parser and rebuilt the release binary today, and we ran all fifty unit tests.",
            &flat,
            "en"
        ),
        "We checked the naïve café parser and rebuilt the release binary today. We ran all fifty unit tests."
    );

    // 2. Keep short compound sentences and guarded long sentences intact.
    for intact in [
        "I ran it and it passed",
        "I ran it, and it passed.",
        "I checked the logs, and then I restarted the daemon.",
        "We built the binary, but it still needed a restart.",
        "We updated the grammar pass and tested every single rule carefully, so it is almost ready now.",
        "Okay, so we need to open the config file and check whether the daemon picked up the latest grammar rules.",
        "We support English, Spanish, French, German, Italian, Portuguese, Chinese, Japanese, Korean, Dutch, Swedish, Norwegian, and so on.",
        "We added explicit word boundary checks to the grammar pass, so that valid English phrases are never accidentally modified.",
        "We spent all afternoon debugging the Metal shader cache bug, so much that we almost forgot to run clippy.",
        "The release build succeeded on the first try with zero warnings, but failed when we ran the integration tests.",
        "I wanted to fix all the grammar rules in post.rs, but not the ones that cause false positives.",
        "We updated the copyedit rules in post.rs this morning, and added thorough unit tests for every single edge case.",
        "Yesterday morning at the coffee shop, Alice, Bob, and I went to the store to pick up snacks.",
        "We updated the copyedit rules (including homophones, stutters, and contractions, and we tested them all) before cutting the release.",
        "The user specifically wrote \"we checked the logs first, and then we restarted the daemon\" in the bug report.",
        "Can you check whether the daemon is running the latest release binary, and then let me know if it works?",
    ] {
        assert_eq!(polish(intact, &flat, "en"), intact, "unexpected split on: {intact}");
    }
}

#[test]
fn copyedit_toggles_non_english_guards_and_idempotency() {
    let flat = ProsodyStats::default();
    let sample = "However the the q and a dont loose track, and then we checked whether the daemon picked up the new binary.";

    // grammar_fixes=false, auto_punctuation=true: skips grammar pass, still does punctuation/split/intro comma.
    assert_eq!(
        polish_with_options(sample, &flat, "en", false, true),
        "However, the the q and a dont loose track. Then we checked whether the daemon picked up the new binary."
    );
    // grammar_fixes=true, auto_punctuation=false: runs grammar pass, skips intro comma and long-clause split.
    assert_eq!(
        polish_with_options(sample, &flat, "en", true, false),
        "However the Q&A don't lose track, and then we checked whether the daemon picked up the new binary."
    );
    // Both false: only collapses spaces and trims.
    assert_eq!(
        polish_with_options("  However   the the dont  ", &flat, "en", false, false),
        "However the the dont"
    );
    // Non-English skips English grammar, introductory commas, and English clause splitting.
    assert_eq!(
        polish("However the the dont loose q and a.", &flat, "es"),
        "However the the dont loose q and a."
    );
    // Idempotency: running polish twice yields the exact same output.
    for input in [
        sample,
        "Whose going to the q and a and who's turn is it.",
        "Actually dont loose sight of the side affect, lets go.",
        "Honestly we might of missed it, and then we rebuilt the whole release binary and restarted the local daemon.",
        "theyre theyre ready and going two to loose.",
        "don't   loose  the   side   affect   at   q   and   a.",
        "I ran it and it passed",
        "",
    ] {
        let once = polish(input, &flat, "en");
        let twice = polish(&once, &flat, "en");
        assert_eq!(once, twice, "polish was not idempotent on: {input}");
    }
}

#[test]
fn review_regressions_unicode_cleft_stutter_cli_flags_and_of_course() {
    let flat = ProsodyStats::default();

    // Stutter cleft guards ("What/All/Whatever <subj> is is / was was / are are / were were")
    // plus Title-Case pronoun contraction stutters and contraction/homophone stutter chains.
    assert_eq!(
        polish("We're We're ready and It's It's passing, That's That's right.", &flat, "en"),
        "We're ready and It's passing, That's right."
    );
    assert_eq!(
        polish("Theyre theyre ready, youre youre set, weve weve tested it.", &flat, "en"),
        "They're ready, you're set, we've tested it."
    );
    assert_eq!(
        polish("We are going two to loose.", &flat, "en"),
        "We are going to lose."
    );
    assert_eq!(
        polish("What it is is is a bug.", &flat, "en"),
        "What it is is a bug."
    );
    assert_eq!(
        polish("I know what. It is is broken.", &flat, "en"),
        "I know what. It is broken."
    );
    for valid in [
        "What it is is a bug.",
        "All it is is a wrapper.",
        "All this is is a test.",
        "All that is is a cache.",
        "Whatever it is is fine.",
        "All it was was a typo.",
        "All they are are mocks.",
        "What they were were stubs.",
    ] {
        assert_eq!(polish(valid, &flat, "en"), valid, "false cleft stutter dedup on: {valid}");
    }

    // Modal + "of course" must never turn into "have course", and noun "might of" stays intact.
    for valid in [
        "We should of course test it.",
        "You could of course skip it.",
        "It would of course fail.",
        "It might of course be slow.",
        "We must of course check it.",
        "I shouldn't of course mention it.",
        "The combined might of the team is huge.",
        "The economic might of the region grew.",
    ] {
        assert_eq!(polish(valid, &flat, "en"), valid, "false modal-of fix on: {valid}");
    }
    assert_eq!(
        polish("They mustnt of seen it and couldnt of known.", &flat, "en"),
        "They mustn't have seen it and couldn't have known."
    );

    // Unicode word boundaries (precomposed and macOS NFD combining marks) and CLI/hyphen guards.
    for valid in [
        "We should décant the wine.",
        "Visit Pompéi next summer.",
        "Tell iñigo it works.",
        "Check i\u{0301}s normalization.",
        "Run git rebase -i and grep -i on an i-node.",
        "Press Cmd-Q and a prompt appears.",
        "Run grep -q and a filename.",
        "Pass -r and d to the CLI.",
        "Keep foo-dont and x-cant untouched.",
        "As is his wont, he spoke in thieves' cant.",
    ] {
        assert_eq!(polish(valid, &flat, "en"), valid, "false unicode/hyphen fix on: {valid}");
    }

    // Possessive ampersand pairs and multi-space phrase matching (idempotent in 1 pass).
    assert_eq!(
        polish("Check r and d's budget, at and t's network, and barnes and noble's site.", &flat, "en"),
        "Check R&D's budget, AT&T's network, and Barnes & Noble's site."
    );
    assert_eq!(
        polish("don't   loose   the   side   affect   at   q   and   a.", &flat, "en"),
        "don't lose the side effect at Q&A."
    );
    assert_eq!(
        polish("Wait—i think thats gonna effect it, and theres no bug.", &flat, "en"),
        "Wait—I think that's gonna affect it, and there's no bug."
    );
}

#[test]
fn review_regressions_lets_whose_affect_lose_intro_commas_and_long_splits() {
    let flat = ProsodyStats::default();
    let rising = ProsodyStats {
        rising_pitch: true,
        emphatic_energy: false,
        peak_rms: 0.08,
    };

    // Contractions: lets hyphenated verbs, adverb+not, intro adverbs, and 3rd-person guards.
    assert_eq!(
        polish("Lets double-check it, lets re-run the tests, and lets just not ship it.", &flat, "en"),
        "Let's double-check it, let's re-run the tests, and let's just not ship it."
    );
    assert_eq!(
        polish("Unfortunately lets audit it and benchmark it.", &flat, "en"),
        "Unfortunately, let's audit it and benchmark it."
    );
    for valid in [
        "The latch, however, lets go of the spring.",
        "He holds on and lets go of the rope.",
        "It now lets go.",
        "He then lets go.",
    ] {
        assert_eq!(polish(valid, &flat, "en"), valid, "false lets fix on: {valid}");
    }

    // who's/whose: new positives + compound noun & idiom guards + 2-word NP question detection.
    assert_eq!(
        polish("Whose the owner and whose your manager.", &flat, "en"),
        "Who's the owner and who's your manager?"
    );
    assert_eq!(
        polish("Whose calling.", &flat, "en"),
        "Who's calling?"
    );
    assert_eq!(
        polish("Who's pull request is this.", &flat, "en"),
        "Whose pull request is this?"
    );
    for valid in [
        "Whose testing environment is broken?",
        "Whose calling convention is that?",
        "Who's spot on?",
        "Who's face to face with it?",
        "Who's side by side?",
        "Whose fault it is remains unclear.",
    ] {
        assert_eq!(polish(valid, &flat, "en"), valid, "false who's/whose fix on: {valid}");
    }

    // affect/effect & lose/loose: new positives and false-positive guards.
    assert_eq!(
        polish("This side affect isn't effected, and they weren't effected either.", &flat, "en"),
        "This side effect isn't affected, and they weren't affected either."
    );
    assert_eq!(
        polish("Our side affects are minimal, and it's going to effect latency.", &flat, "en"),
        "Our side effects are minimal, and it's going to affect latency."
    );
    assert_eq!(
        polish("You have nothing to loose, lets not loose, and it looses connection.", &flat, "en"),
        "You have nothing to lose, let's not lose, and it loses connection."
    );
    assert_eq!(
        polish("Does it loose state or did he loose access.", &flat, "en"),
        "Does it lose state or did he lose access?"
    );
    for valid in [
        "This side affects the layout.",
        "That side affects performance.",
        "One side affects the other.",
        "Which side affects performance?",
        "Our side affects their build.",
        "The supply side affects prices.",
        "The west side affects traffic.",
        "We will effect the change tomorrow.",
        "They hope to effect meaningful change across teams.",
    ] {
        assert_eq!(polish(valid, &flat, "en"), valid, "false affect/effect fix on: {valid}");
    }

    // Introductory commas: modifier-capable guards, concessive However, and question/command synergy.
    assert_eq!(
        polish("Surprisingly it worked on the first try.", &flat, "en"),
        "Surprisingly, it worked on the first try."
    );
    assert_eq!(
        polish("Normally the daemon reloads on save.", &flat, "en"),
        "Normally, the daemon reloads on save."
    );
    assert_eq!(
        polish("Otherwise we can roll back.", &flat, "en"),
        "Otherwise, we can roll back."
    );
    assert_eq!(
        polish("However you should check the logs.", &flat, "en"),
        "However, you should check the logs."
    );
    assert_eq!(
        polish("However we do have a bug.", &flat, "en"),
        "However, we do have a bug."
    );
    assert_eq!(
        polish("Actually is it ready, or not", &flat, "en"),
        "Actually, is it ready, or not?"
    );
    assert_eq!(
        polish("Actually run the tests", &rising, "en"),
        "Actually, run the tests"
    );
    assert_eq!(polish("Actually no.", &flat, "en"), "Actually, no.");
    for valid in [
        "Surprisingly fast.",
        "Surprisingly easy to fix.",
        "Obviously not.",
        "Hopefully not.",
        "Unfortunately not.",
        "Basically done.",
        "Finally done.",
        "Finally done with the refactor.",
        "Generally available in v2.",
        "Normally disabled by default.",
        "Typically used for caching.",
        "Specifically designed for macOS.",
        "Ideally suited for voice.",
        "Personally responsible for this.",
        "Otherwise identical to main.",
        "However you want to do it.",
        "However you look at it, it fails.",
        "However smart it is, test it.",
        "However loud it gets, ignore it.",
        "However we do it, it takes time.",
        "Actually actually I think so.",
    ] {
        assert_eq!(polish(valid, &flat, "en"), valid, "false intro comma on: {valid}");
    }

    // Long-clause split: block subjectless ", and then <verb>", non-clause ", so <adj>",
    // curly quotes, and allow proper-noun clause starters + parenthetical adverbs before ", and I".
    assert_eq!(
        polish(
            "We rebuilt the entire release binary from scratch, of course, and I tested it against the live daemon afterward.",
            &flat,
            "en"
        ),
        "We rebuilt the entire release binary from scratch, of course. I tested it against the live daemon afterward."
    );
    assert_eq!(
        polish(
            "We ran clippy and cargo test across the crate today, and then Cargo built the final release binary.",
            &flat,
            "en"
        ),
        "We ran clippy and cargo test across the crate today. Then Cargo built the final release binary."
    );
    assert_eq!(
        polish(
            "We built it for Apple Silicon Macs this morning, so Metal shaders compile cleanly on the first run.",
            &flat,
            "en"
        ),
        "We built it for Apple Silicon Macs this morning. So Metal shaders compile cleanly on the first run."
    );
    assert_eq!(
        polish(
            "Can you check whether the daemon is running the latest release binary, and then let me know if it works.",
            &flat,
            "en"
        ),
        "Can you check whether the daemon is running the latest release binary, and then let me know if it works?"
    );
    for intact in [
        "We rebuilt the entire release binary from scratch on Monday afternoon, and then ran all the integration tests in release mode.",
        "The voice dictation daemon was running really hot during testing, so loud that I could hear the fan spinning.",
        "We refactored the entire config parser last week in one pass, so clean and simple compared to the old one.",
        "The test suite ran across fifty different grammar edge cases today, so nice to see every single one pass.",
        "The user specifically wrote \u{201c}we checked the logs first, and then we restarted the daemon\u{201d} in the bug report.",
        "We checked the café menu and ordered espresso this morning, and iñigo went straight back to the office.",
    ] {
        assert_eq!(polish(intact, &flat, "en"), intact, "unexpected split on: {intact}");
    }

    // Multi-paragraph transcript preserves paragraph breaks while applying all rules.
    let multi_para = "However the the build failed because we might of missed a side affect.\n\nMeanwhile we checked the q and a notes and rebuilt the whole release binary, and then we restarted the local dictation daemon.";
    let multi_out = polish(multi_para, &flat, "en");
    assert_eq!(
        multi_out,
        "However, the build failed because we might have missed a side effect.\n\nMeanwhile, we checked the Q&A notes and rebuilt the whole release binary. Then we restarted the local dictation daemon."
    );
    assert_eq!(polish(&multi_out, &flat, "en"), multi_out);

    // Full pipeline test with CmdConfig::apply (strip_fillers + replacements) -> polish_with_options.
    let mut cfg = crate::dict::CmdConfig::default();
    cfg.strip_fillers = true;
    cfg.seed_defaults();
    let raw = "Um, however the uh the pulk cmd change wont effect the r and d team today, and then we rebuilt the binary in release mode.";
    let applied = cfg.apply(raw);
    let polished = polish_with_options(&applied, &flat, "en", cfg.grammar_fixes, cfg.auto_punctuation);
    assert_eq!(
        polished,
        "however, the pulk/cmd change won't affect the R&D team today. Then we rebuilt the binary in release mode."
    );
}


#[test]
fn lang_registry_resolves_bcp47_tonal_and_fallback_rules() {
    assert!(!lang::for_lang("en").tonal);
    assert!(lang::for_lang("en-US").apply_grammar.is_some());
    assert!(lang::for_lang("EN_gb").compound_split.is_some());
    assert!(lang::for_lang("en").intro_comma.is_some());
    assert_eq!(lang::for_lang("es-MX").inverted_punct, Some(('¿', '¡')));
    assert_eq!(lang::for_lang("FR-ca").inverted_punct, None);
    assert!(lang::for_lang("de-DE").apply_grammar.is_none());

    for tonal in ["zh", "zh-Hans", "yue", "vi-VN", "th", "lo", "my"] {
        assert!(is_tonal_language(tonal), "expected tonal for {tonal}");
        assert!(lang::for_lang(tonal).tonal);
    }
    for non_tonal in ["en", "es", "fr", "de", "it", "pt", "ja", "ko", ""] {
        assert!(!is_tonal_language(non_tonal), "unexpected tonal for {non_tonal}");
        assert!(!lang::for_lang(non_tonal).tonal);
    }
}

#[test]
fn per_language_questions_tags_inverted_punct_and_unicode_exclamations() {
    let flat = ProsodyStats::default();
    // Emphatic energy below the 0.18 short-phrase RMS fallback so exclamation-word lookup is exercised.
    let emphatic = ProsodyStats {
        rising_pitch: false,
        emphatic_energy: true,
        peak_rms: 0.16,
    };

    // Question tags, apostrophe starters, BCP-47 tags, and Spanish inverted punctuation.
    assert_eq!(polish("Funciona bien, verdad.", &flat, "es-MX"), "¿Funciona bien, verdad?");
    assert_eq!(polish("¿Dónde está el archivo?", &flat, "es"), "¿Dónde está el archivo?");
    assert_eq!(polish("¿Dónde está el archivo.", &flat, "es"), "¿Dónde está el archivo?");
    assert_eq!(polish("Est-ce qu'il vient.", &flat, "fr-FR"), "Est-ce qu'il vient?");
    assert_eq!(polish("Ça marche, n'est-ce pas.", &flat, "fr"), "Ça marche, n'est-ce pas?");
    assert_eq!(polish("Das passt, oder.", &flat, "de-AT"), "Das passt, oder?");
    assert_eq!(polish("Funziona bene, vero.", &flat, "it-IT"), "Funziona bene, vero?");
    assert_eq!(polish("Tudo certo, né.", &flat, "pt-BR"), "Tudo certo, né?");

    // Word-boundary guards: prefixes of normal nouns must not trigger question punctuation.
    assert_eq!(polish("Commentaire ajouté.", &flat, "fr"), "Commentaire ajouté.");
    assert_eq!(polish("Chiave salvata.", &flat, "it"), "Chiave salvata.");
    assert_eq!(polish("Werte aktualisiert.", &flat, "de"), "Werte aktualisiert.");

    // Per-language exclamations including accented Unicode case-folding & Spanish ¡! guard.
    assert_eq!(polish("Genial.", &emphatic, "es"), "¡Genial!");
    assert_eq!(polish("¡Genial!", &emphatic, "es"), "¡Genial!");
    assert_eq!(polish("Génial.", &emphatic, "fr"), "Génial!");
    assert_eq!(polish("Ótimo.", &emphatic, "pt"), "Ótimo!");
    assert_eq!(polish("Toll.", &emphatic, "de"), "Toll!");
    assert_eq!(polish("Ottimo.", &emphatic, "it"), "Ottimo!");

    // Unknown/fallback language does not crash and preserves clean text.
    assert_eq!(polish("   こんにちは  世界  ", &flat, "ja"), "こんにちは 世界");
    assert_eq!(polish("", &flat, ""), "");
}

#[test]
fn engine_handles_empty_needle_and_whitespace_edges() {
    assert_eq!(
        engine::replace_with_boundary("hello", None, "", "x", true, engine::word_right_ok),
        None
    );
    assert_eq!(
        engine::strip_leading_prefixes("  hello", &[&["", "  "]]),
        "hello"
    );
    assert_eq!(
        engine::collapse_spaces_preserve_newlines("  a\t\tb \n\n  c  "),
        "a b\n\nc"
    );
    assert_eq!(engine::collapse_spaces_preserve_newlines("   \t  \n  "), "");
}

#[test]
fn review_fixes_spanish_inverted_punct_abbrevs_universal_exclam_and_unicode() {
    let flat = ProsodyStats::default();
    let rising = ProsodyStats {
        rising_pitch: true,
        emphatic_energy: false,
        peak_rms: 0.08,
    };
    let emphatic = ProsodyStats {
        rising_pitch: false,
        emphatic_energy: true,
        peak_rms: 0.16,
    };

    // Spanish mid-sentence inverted marks must never duplicate ¿ or ¡.
    assert_eq!(polish("Hola, ¿cómo estás?", &flat, "es"), "Hola, ¿cómo estás?");
    assert_eq!(polish("Funciona bien, ¿verdad.", &flat, "es"), "Funciona bien, ¿verdad?");
    assert_eq!(polish("Bueno, ¡genial!", &flat, "es"), "Bueno, ¡genial!");
    assert_eq!(
        polish("¡Genial! ¿Dónde está el archivo?", &flat, "es"),
        "¡Genial! ¿Dónde está el archivo?"
    );
    assert_eq!(polish("¡Qué pasa?", &flat, "es"), "¡Qué pasa?");

    // Unclosed Spanish ¿ and ¡ close with ? / ! (even on flat/rising prosody),
    // while already-closed ¿...? followed by a declarative sentence is not a question.
    assert_eq!(polish("¿Estás listo.", &flat, "es"), "¿Estás listo?");
    assert_eq!(polish("Hola, ¿vienes.", &flat, "es"), "Hola, ¿vienes?");
    assert_eq!(polish("¡Qué bonito.", &flat, "es"), "¡Qué bonito!");
    assert_eq!(polish("¡Qué bonito.", &rising, "es"), "¡Qué bonito!");
    assert_eq!(polish("¡Genial.", &flat, "es"), "¡Genial!");
    assert!(!is_syntactic_question_for_lang("¿Hola? Adiós.", "es"));
    assert_eq!(polish("Súper.", &emphatic, "es"), "¡Súper!");

    // Idempotency across Spanish multi-sentence and mixed-punct cases.
    for s in [
        "Hola, ¿cómo estás?",
        "Funciona bien, ¿verdad.",
        "Bueno, ¡genial!",
        "¡Genial! ¿Dónde está el archivo?",
        "¿Estás listo.",
        "¡Qué bonito.",
    ] {
        let once = polish(s, &flat, "es");
        assert_eq!(polish(&once, &flat, "es"), once, "non-idempotent on: {s}");
    }

    // French qu'est-ce que/qu' and long non-English sentences stay unsplit.
    assert_eq!(polish("Qu'est-ce que c'est.", &flat, "fr"), "Qu'est-ce que c'est?");
    assert_eq!(polish("Qu'est-ce qu'il dit.", &flat, "fr"), "Qu'est-ce qu'il dit?");
    assert_eq!(polish("Est-ce que ça marche, non.", &flat, "fr"), "Est-ce que ça marche, non?");
    let long_es = "Actualizamos todas las reglas de puntuación esta mañana en el proyecto, y entonces probamos todo con el binario nuevo.";
    assert_eq!(polish(long_es, &flat, "es"), long_es);

    // Parenthesized/quoted abbreviations must not split sentences or corrupt punctuation.
    assert_eq!(
        polish("Why did it fail (e.g. caching).", &flat, "en"),
        "Why did it fail (e.g. caching)?"
    );
    assert_eq!(
        polish("We fixed the bug (e.g. caching).", &flat, "en"),
        "We fixed the bug (e.g. caching)."
    );
    assert_eq!(
        polish("Did you see (i.e. the logs).", &flat, "en"),
        "Did you see (i.e. the logs)?"
    );
    assert_eq!(polish("Use i.e. Rust.", &flat, "en"), "Use i.e. Rust.");
    assert_eq!(polish("Check foo.i now.", &flat, "en"), "Check foo.i now.");
    assert_eq!(polish("Not i.", &flat, "en"), "Not I.");
    assert_eq!(
        polish("Check (Dr. Smith).", &flat, "en"),
        "Check (Dr. Smith)."
    );

    // Universal exclamations work for fallback/unlisted languages too, and trimmed tags resolve.
    assert_eq!(polish("Wow.", &emphatic, "nl"), "Wow!");
    assert_eq!(polish("Bravo.", &emphatic, "sv"), "Bravo!");
    assert!(lang::for_lang(" en-US ").apply_grammar.is_some());

    // Unicode proper nouns in intro commas & compound splits, plus NFD combining-mark boundary.
    assert_eq!(
        polish("Normally Émile runs the tests.", &flat, "en"),
        "Normally, Émile runs the tests."
    );
    assert_eq!(
        polish(
            "We ran clippy and cargo test across the crate today, and then Álvaro built the final release binary.",
            &flat,
            "en"
        ),
        "We ran clippy and cargo test across the crate today. Then Álvaro built the final release binary."
    );
    assert_eq!(
        polish("Lets go\u{0301}.", &flat, "en"),
        "Lets go\u{0301}."
    );

    // Word-group edge cases in en.rs: "so many"/"so few" stay intact; "and then after" splits.
    let so_many = "We tested all the copyedit rules across the entire package this morning, so many edge cases were caught right away.";
    assert_eq!(polish(so_many, &flat, "en"), so_many);
    let so_few = "We audited every single false positive in the copyedit pass today, so few warnings remained in the whole crate.";
    assert_eq!(polish(so_few, &flat, "en"), so_few);
    assert_eq!(
        polish(
            "We rebuilt the entire release binary with Metal shaders enabled today, and then after testing we restarted the daemon.",
            &flat,
            "en"
        ),
        "We rebuilt the entire release binary with Metal shaders enabled today. Then after testing we restarted the daemon."
    );
}

#[test]
fn all_binary_searched_word_tables_are_strictly_sorted() {
    use super::lang::en;
    let tables: &[(&str, &[&str])] = &[
        ("IMPERATIVE_STARTERS", en::IMPERATIVE_STARTERS),
        ("CORE_SUBJECTS", en::CORE_SUBJECTS),
        ("CORE_CLAUSE_OPENERS", en::CORE_CLAUSE_OPENERS),
        ("QUANTITY_STARTERS", en::QUANTITY_STARTERS),
        ("DISCOURSE_ADVERB_STARTERS", en::DISCOURSE_ADVERB_STARTERS),
        ("INTRO_AUX_STARTERS", en::INTRO_AUX_STARTERS),
        ("INTRO_COMMA.words", en::INTRO_COMMA.words),
        ("INTRO_COMMA.modifier_capable", en::INTRO_COMMA.modifier_capable),
        ("INTRO_COMMA.short_replies", en::INTRO_COMMA.short_replies),
        ("COMPOUND_SPLIT.parentheticals", en::COMPOUND_SPLIT.parentheticals),
        ("STUTTER_RULES.words", en::STUTTER_RULES.words),
        ("NOUN_CANT_WONT_PREV", en::NOUN_CANT_WONT_PREV),
        ("MIGHT_NOUN_PREV", en::MIGHT_NOUN_PREV),
        ("LETS_LEFT_STARTERS", en::LETS_LEFT_STARTERS),
        ("LETS_ADVERBS", en::LETS_ADVERBS),
        ("LETS_VERBS", en::LETS_VERBS),
        ("WHOSE_NOUNS", en::WHOSE_NOUNS),
        ("SIDE_VERB_PREV", en::SIDE_VERB_PREV),
        ("SIDE_PLURAL_SINGULAR_DET", en::SIDE_PLURAL_SINGULAR_DET),
        ("SIDE_POSSESSIVES", en::SIDE_POSSESSIVES),
        ("SIDE_DIRECT_OBJ", en::SIDE_DIRECT_OBJ),
        ("EFFECT_CHANGE_MODIFIERS", en::EFFECT_CHANGE_MODIFIERS),
        ("HOWEVER_DEGREE_WORDS", en::HOWEVER_DEGREE_WORDS),
    ];
    for &(name, slice) in tables {
        for pair in slice.windows(2) {
            assert!(
                pair[0] < pair[1],
                "table {name} is not strictly sorted: {:?} >= {:?}",
                pair[0],
                pair[1]
            );
        }
    }
    for brk in en::COMPOUND_SPLIT.breaks {
        for group in brk.starters {
            for pair in group.windows(2) {
                assert!(pair[0] < pair[1], "compound starter unsorted: {:?} >= {:?}", pair[0], pair[1]);
            }
        }
        for pair in brk.oxford_guarded.windows(2) {
            assert!(pair[0] < pair[1], "oxford_guarded unsorted: {:?} >= {:?}", pair[0], pair[1]);
        }
    }
}

#[test]
fn prosody_ring_buffer_wraparound_and_oversized_chunks() {
    // 1. Multiple wraparounds (> 2x TAIL_CAP_SAMPLES) followed by a rising tail.
    let mut tr = ProsodyTracker::new();
    assert_eq!(tr.push(&[]), 0.0);
    let prefix = sine_samples(130.0, 0.07, 25_000);
    for chunk in prefix.chunks(1024) {
        tr.push(chunk);
    }
    let mut rising = sine_samples(140.0, 0.08, 10_000);
    rising.extend(sine_samples(220.0, 0.09, 5_000));
    for chunk in rising.chunks(777) {
        tr.push(chunk);
    }
    let stats1 = tr.finish();
    assert!(stats1.rising_pitch, "expected rising pitch after ring wraparound: {stats1:?}");
    // Calling finish() twice must be idempotent after rotate_left.
    let stats2 = tr.finish();
    assert_eq!(stats1, stats2);

    // 2. Single oversized chunk (> TAIL_CAP_SAMPLES) containing flat prefix + rising tail.
    let mut big = sine_samples(130.0, 0.07, 15_000);
    big.extend(sine_samples(145.0, 0.08, 10_000));
    big.extend(sine_samples(225.0, 0.09, 5_000));
    let mut tr_big = ProsodyTracker::new();
    tr_big.push(&big);
    let big_stats = tr_big.finish();
    assert!(big_stats.rising_pitch, "expected rising pitch on oversized chunk: {big_stats:?}");

    // 3. compute_voice_bands_with_rms edge lengths (< 256, exact 256, non-multiple 600, 1024).
    for len in [0usize, 1, 128, 256, 600, 1024, 1500] {
        let s = sine_samples(440.0, 0.05, len);
        let rms = slice_rms(&s);
        let bands = compute_voice_bands_with_rms(&s, rms);
        for b in bands {
            assert!(b.is_finite() && (0.0..=1.0).contains(&b), "invalid band {b} for len={len}");
        }
    }
}

#[test]
fn ampersand_and_anchor_edge_cases() {
    let flat = ProsodyStats::default();
    assert_eq!(polish("", &flat, "en"), "");
    assert_eq!(polish("   \t  ", &flat, "en"), "");
    assert_eq!(
        polish("Check r and d and q and a on the r and b track.", &flat, "en"),
        "Check R&D and Q&A on the R&B track."
    );
    assert_eq!(
        polish("Check r and data and r and d's budget.", &flat, "en"),
        "Check r and data and R&D's budget."
    );
    assert_eq!(
        polish("Check d and d and d sessions.", &flat, "en"),
        "Check D&D and d sessions."
    );
    assert_eq!(
        polish("Whose going to the café-r and d review?", &flat, "en"),
        "Who's going to the café-r and d review?"
    );
    assert_eq!(
        polish("We might of seen a side affect before.", &flat, "en"),
        "We might have seen a side effect before."
    );
}
