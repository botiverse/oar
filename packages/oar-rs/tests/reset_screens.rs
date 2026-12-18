//! Recorded screens belong to the full monorepo, not the distribution.
use oar::{LimitResetKindStatus, LimitResetStartupScreen, LimitResetState};
use std::path::Path;
#[path = "../src/account/usage/reset/screens.rs"]
#[allow(dead_code)]
mod screens;
use screens::*;
fn fixture(name: &str) -> String {
    let p = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../tests/claude/limit-reset-fixtures")
        .join(format!("{name}.txt"));
    std::fs::read_to_string(p).unwrap()
}
#[test]
fn recorded_claude_screens() {
    assert_eq!(prompt(&fixture("prompt")).as_deref(), Some(""));
    assert_eq!(trust(&fixture("trust")), Some(false));
    assert!(sign_in(&fixture("sign-in")));
    assert_eq!(
        onboarding(&fixture("onboarding-security")),
        Some(Onboarding::Security)
    );
    assert_eq!(
        onboarding(&fixture("onboarding-theme")),
        Some(Onboarding::Theme)
    );
    for kind in ALL {
        let id = kind.id();
        for prefix in ["confirm", "read-confirm"] {
            assert_eq!(
                dialog(&fixture(&format!("{prefix}-{id}"))).unwrap().kind,
                kind
            )
        }
        for (prefix, line) in [
            ("read-kept", Line::Kept),
            ("read-none", Line::None),
            ("reset", Line::Reset(kind)),
        ] {
            assert_eq!(
                command(&fixture(&format!("{prefix}-{id}")), &kind.command()),
                Screen::Result(line),
                "{prefix} {id}"
            )
        }
    }
    for name in [
        "no-count-five_hour",
        "altered-effect-five_hour",
        "relabelled-dialog",
        "picker",
    ] {
        assert!(dialog(&fixture(name)).is_none(), "{name}")
    }
}
