use std::collections::HashSet;
use std::fs;
use std::path::Path;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PackageManagerKind {
    Pnpm,
    Npm,
    Other,
}

impl PackageManagerKind {
    pub fn from_command(command: &str) -> Self {
        let base = Path::new(command)
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or(command);
        let stem = base
            .strip_suffix(".exe")
            .or_else(|| base.strip_suffix(".EXE"))
            .or_else(|| base.strip_suffix(".cmd"))
            .or_else(|| base.strip_suffix(".CMD"))
            .or_else(|| base.strip_suffix(".bat"))
            .or_else(|| base.strip_suffix(".BAT"))
            .or_else(|| base.strip_suffix(".cjs"))
            .or_else(|| base.strip_suffix(".CJS"))
            .or_else(|| base.strip_suffix(".mjs"))
            .or_else(|| base.strip_suffix(".MJS"))
            .or_else(|| base.strip_suffix(".js"))
            .or_else(|| base.strip_suffix(".JS"))
            .unwrap_or(base);
        if stem.eq_ignore_ascii_case("pnpm") {
            Self::Pnpm
        } else if stem.eq_ignore_ascii_case("npm") || stem.eq_ignore_ascii_case("npm-cli") {
            Self::Npm
        } else {
            Self::Other
        }
    }
}

#[derive(Debug, Default, Clone)]
pub struct WorkspaceExcludes {
    entries: HashSet<String>,
}

impl WorkspaceExcludes {
    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    pub fn from_cwd_for_manager(manager: PackageManagerKind) -> Self {
        if manager == PackageManagerKind::Other {
            return Self::default();
        }
        #[allow(clippy::disallowed_methods)] // CLI wrapper resolves implicit workspace root from initial cwd
        let Ok(dir) = std::env::current_dir() else {
            return Self::default();
        };
        workspace_excludes_from_dir(&dir, manager)
    }

    pub fn extend(&mut self, other: Self) {
        self.entries.extend(other.entries);
    }

    pub fn parse_npmrc(content: &str) -> Self {
        let mut entries = HashSet::new();
        for raw_line in content.lines() {
            let line = raw_line.split('#').next().unwrap_or("").split(';').next().unwrap_or("").trim();
            if line.is_empty() {
                continue;
            }
            let Some((raw_key, raw_val)) = line.split_once('=') else {
                continue;
            };
            let key = raw_key.trim().trim_end_matches("[]");
            if key != "min-release-age-exclude" && key != "minimum-release-age-exclude" {
                continue;
            }
            for part in raw_val.split(',') {
                let item = part.trim();
                let unquoted = item
                    .strip_prefix('\'')
                    .and_then(|s| s.strip_suffix('\''))
                    .or_else(|| item.strip_prefix('"').and_then(|s| s.strip_suffix('"')))
                    .unwrap_or(item)
                    .trim();
                if !unquoted.is_empty() {
                    entries.insert(unquoted.to_owned());
                }
            }
        }
        Self { entries }
    }

    pub fn parse_yaml(content: &str) -> Self {
        let mut entries = HashSet::new();
        let mut in_section = false;
        for raw_line in content.lines() {
            let trimmed = raw_line.trim();
            if trimmed.is_empty() || trimmed.starts_with('#') {
                continue;
            }
            if !raw_line.starts_with(' ') && !raw_line.starts_with('\t') {
                in_section = trimmed.starts_with("minimumReleaseAgeExclude:");
                continue;
            }
            if !in_section {
                continue;
            }
            if let Some(rest) = trimmed.strip_prefix('-') {
                let item = rest.split('#').next().unwrap_or("").trim();
                let unquoted = item
                    .strip_prefix('\'')
                    .and_then(|s| s.strip_suffix('\''))
                    .or_else(|| item.strip_prefix('"').and_then(|s| s.strip_suffix('"')))
                    .unwrap_or(item)
                    .trim();
                if !unquoted.is_empty() {
                    entries.insert(unquoted.to_owned());
                }
            }
        }
        Self { entries }
    }

    pub fn matches_purl(&self, purl: &str) -> bool {
        if self.entries.is_empty() {
            return false;
        }
        let Some(rest) = purl.strip_prefix("pkg:npm/") else {
            return false;
        };
        let without_qualifiers = rest.split('?').next().unwrap_or(rest);
        let decoded = without_qualifiers
            .replace("%40", "@")
            .replace("%2F", "/")
            .replace("%2f", "/");
        if self.entries.contains(&decoded) {
            return true;
        }
        if let Some((name, _version)) = decoded.rsplit_once('@')
            && !name.is_empty()
            && self.entries.contains(name)
        {
            return true;
        }
        false
    }
}

pub fn workspace_excludes_from_dir(dir: &Path, manager: PackageManagerKind) -> WorkspaceExcludes {
    let file_name = match manager {
        PackageManagerKind::Pnpm => "pnpm-workspace.yaml",
        PackageManagerKind::Npm => ".npmrc",
        PackageManagerKind::Other => return WorkspaceExcludes::default(),
    };
    let mut current = dir.to_path_buf();
    loop {
        if let Ok(content) = fs::read_to_string(current.join(file_name)) {
            return match manager {
                PackageManagerKind::Pnpm => WorkspaceExcludes::parse_yaml(&content),
                PackageManagerKind::Npm => WorkspaceExcludes::parse_npmrc(&content),
                PackageManagerKind::Other => WorkspaceExcludes::default(),
            };
        }
        if !current.pop() {
            return WorkspaceExcludes::default();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::WorkspaceExcludes;

    #[test]
    fn parses_minimum_release_age_exclude_and_matches_purls() {
        let yaml = r#"
packages:
  - packages/*
minimumReleaseAgeExclude:
  - portless@0.19.0
  - '@8h/decoder@0.1.2'
  - '@8h/parser'
overrides:
  rolldown: 1.5.1
"#;
        let excludes = WorkspaceExcludes::parse_yaml(yaml);
        assert!(excludes.matches_purl("pkg:npm/portless@0.19.0"));
        assert!(excludes.matches_purl("pkg:npm/%408h/decoder@0.1.2"));
        assert!(excludes.matches_purl("pkg:npm/%408h/parser@0.1.2"));
        assert!(!excludes.matches_purl("pkg:npm/portless@0.20.0"));
        assert!(!excludes.matches_purl("pkg:npm/evil@1.0.0"));
        assert!(!excludes.matches_purl("pkg:pypi/portless@0.19.0"));
    }

    #[test]
    fn parses_npmrc_release_age_exclude_and_merges() {
        let npmrc = r#"
registry=https://registry.npmjs.org/
min-release-age-exclude[]=@8h/parser@0.1.2
minimum-release-age-exclude=portless@0.19.0, '@8h/wasm@0.1.3'
"#;
        let mut excludes = WorkspaceExcludes::parse_yaml("minimumReleaseAgeExclude:\n  - '@8h/decoder@0.1.2'\n");
        excludes.extend(WorkspaceExcludes::parse_npmrc(npmrc));
        assert!(excludes.matches_purl("pkg:npm/%408h/decoder@0.1.2"));
        assert!(excludes.matches_purl("pkg:npm/%408h/parser@0.1.2"));
        assert!(excludes.matches_purl("pkg:npm/portless@0.19.0"));
        assert!(excludes.matches_purl("pkg:npm/%408h/wasm@0.1.3"));
        assert!(!excludes.matches_purl("pkg:npm/evil@1.0.0"));
    }

    #[test]
    fn scopes_excludes_by_wrapped_package_manager() {
        use super::{PackageManagerKind, workspace_excludes_from_dir};
        assert_eq!(PackageManagerKind::from_command("/opt/bin/pnpm"), PackageManagerKind::Pnpm);
        assert_eq!(PackageManagerKind::from_command("npm.cmd"), PackageManagerKind::Npm);
        assert_eq!(PackageManagerKind::from_command("cargo"), PackageManagerKind::Other);

        let dir = std::env::temp_dir().join(format!("pulk-guard-mgr-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("pnpm-workspace.yaml"), "minimumReleaseAgeExclude:\n  - '@8h/decoder@0.1.2'\n").unwrap();
        std::fs::write(dir.join(".npmrc"), "min-release-age-exclude=@8h/parser@0.1.2\n").unwrap();

        let pnpm_ex = workspace_excludes_from_dir(&dir, PackageManagerKind::Pnpm);
        assert!(pnpm_ex.matches_purl("pkg:npm/%408h/decoder@0.1.2"));
        assert!(!pnpm_ex.matches_purl("pkg:npm/%408h/parser@0.1.2"));

        let npm_ex = workspace_excludes_from_dir(&dir, PackageManagerKind::Npm);
        assert!(npm_ex.matches_purl("pkg:npm/%408h/parser@0.1.2"));
        assert!(!npm_ex.matches_purl("pkg:npm/%408h/decoder@0.1.2"));

        let other_ex = workspace_excludes_from_dir(&dir, PackageManagerKind::Other);
        assert!(other_ex.is_empty());

        let _ = std::fs::remove_dir_all(&dir);
    }
}
